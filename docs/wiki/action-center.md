# Needs you

Needs you is the per-user list of work that currently needs attention, shown at the top of the Feed. It replaced the separate Action Center page, and some code and API names (`ActionCenterContent`, `broadcastActionCenterInvalidation`) still use the old name. `GET /api/actions/pending` is authoritative for action identity, visibility, response capability, priority, and order. Clients display the returned order rather than reconstructing or re-sorting actions.

## Data flow

Question history and question attention are two different flows with different authorization:

```text
agent conversation/context
  -> canonical current-agent agents:read authorization
  -> GET /api/agent-questions/by-agent/:agentId
  -> all requested-lifecycle questions for that agent

squad chat list (pending-question markers)
  -> agents:read on the squad
  -> GET /api/agent-questions/by-squad/:squadId/open-counts
  -> { [agentId]: openCount } for agents currently in the squad (one request, no per-agent fan-out)

agent-question lifecycle event
  -> durable direct attention recipients + compatible owner + authorized readers
  |
  +-> attention applied (kind not mute -> Needs you; kind = notify -> push)
  |
  +-> permission-shaped audience only, attention NOT applied
        -> targeted actions.invalidated WebSocket frame with data: {}
        -> actions + exact-question cache invalidation
        -> authoritative REST refetch
```

`PendingAction` and its action-data types live in `packages/shared/src/types.ts`. Each action has a full `id`, numeric `priority`, ISO-string `createdAt`, type-specific `data`, and `canRespond`. A visible action with `canRespond: false` remains visible and is explicitly read-only.

The `actions.invalidated` frame is only a content-free reconciliation hint. It contains no action, question, answer, agent, squad, work-stream, or recipient identifier. Core targets it to currently subscribed authenticated user sockets in the wider, permission-shaped invalidation audience described below. REST remains authoritative.

## Attention, visibility, and capability

Needs you items and push derive recipients from durable direct-attention records (consumed execution participants and attributable work-stream requesters), a compatible squadless personal owner, and every authorized reader whose ATTENTION has not silenced that source. Attention is two independent kinds per squad and per work stream — `decisions` (questions, review waits, manual waits, halted agents) and `progress` (active work in the feed, completions) — each at `mute`, `show`, or `notify`. A work stream's own levels override its squad's; with no row anywhere the effective levels are `show`/`show`, so everything a user is permitted to see is listed and nothing interrupts. An item is VISIBLE when the viewer holds `actions:read` and the relevant kind is not `mute`; it is PUSHED only when that kind is `notify`. A subscription is no longer required for visibility. Disabled and unauthorized users are filtered. `agents:read` alone never adds an Action Center item, push, or socket invalidation, and merely opening an agent's chat never subscribes anyone.

Targeted `actions.invalidated` frames use a wider, permission-shaped audience: every enabled user with `actions:read` on the affected squad, plus the question's direct recipients and compatible personal owner. Attention levels are deliberately not applied there — the frame carries no content, so over-targeting costs one refetch while under-targeting would leave a real recipient's list stale.

Chat/history visibility is deliberately separate: anyone with canonical `agents:read` on the current agent sees that agent's open questions and answered/dismissed history through the by-agent API, regardless of attention routing. Conversely, a direct attention recipient without `agents:read` receives the Needs you item but cannot read the agent's chat history. The physical `audience_resolution`/`agent_question_recipients` schema names are legacy-compatible storage for this attention-routing state.

Read permission and attention determine visibility; mutation permission determines `canRespond`. `canRespond` for `agent-question` follows canonical current-agent `agents:run` plus the addressable lifecycle/scope transaction fence. Visibility does not imply response capability. Clients consume `canRespond` rather than applying a contradictory standalone permission gate. Counts, badges, and cards therefore remain scoped to the current user.

## Action matrix

Lower priority numbers appear first. Within a priority, newer actions appear first. The server returns this final order.

| Wire type             | Priority | Exact ID                                             | Source and operation                                                                                                                                                                                            |
| --------------------- | -------: | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent-error`         |        0 | `agent-error:<agentId>`                              | A halted agent. Continue only the visible action with `continueHaltedActions([action.id])`.                                                                                                                     |
| `squad-question`      |        1 | `squad-question:<agentId>`                           | Legacy blocking agent question. Send the answer with `sendMessage(agentId, answer)`.                                                                                                                            |
| `agent-question`      |        1 | `agent-question:<questionId>`                        | Durable asynchronous question. Answer `questionId`, retry the saved answer when terminal delivery status is `failed`, or `DELETE /agent-questions/:id` to dismiss without answering.                            |
| `workstream-review`   |        2 | `workstream-review:<workStreamId>:<waitId>`          | Open review wait. Resolve that exact wait as `approved`, or `sent_back` with nonblank feedback.                                                                                                                 |
| `workstream-delivery` |        2 | `workstream-delivery:<workStreamId>:<review\|merge>` | A pull request awaiting a human review or merge on the code host. View-only (`canRespond: false`); the person acts on the code host. See [Work stream status presentation](work-stream-status-presentation.md). |
| `workstream-blocked`  |        3 | `workstream-blocked:<workStreamId>:<waitId>`         | Open manual wait. Resolve that exact wait as `cleared` with the response.                                                                                                                                       |

The route returns every action type by default. `?types=a,b` or the repeated `?types=a&types=b` (client-core `listPendingActions({ types })`) narrows the response to the listed types; an unknown type is rejected with `400` and code `invalid_action_type`, listing the accepted values in `validTypes`, so a typo never reads as an empty list. The retired `?include=` parameter is ignored. Clients must therefore render a type they do not know, for example with a generic fallback.

Answering, retrying, and open-question dismissal require `canRespond: true`. A visible failed-delivery notice may be acknowledged by the acting user even without response authority; Retry additionally requires `answerDelivery.canRetry`. Clients carry the full action ID and structured question or work-stream/wait fields; they do not reconstruct identities by splitting action IDs.

## Durable questions and delivery

`agent-question` represents the durable question record, not an ephemeral agent status. Answering stores the answer and its delivery generation before background delivery proceeds. A delivery that reaches terminal `failed` remains an actionable card. Retry delivers the saved answer; it does not submit a second answer.

Delivery here means **accepted agent send**, evidenced by an `accepted` chat-send receipt with message and execution identities **bound to the prepared saved-answer payload** (canonical/legacy request hash and persisted message), plus the matching question inbox row. A receipt with the same predictable client ID but a different payload must not reconcile as delivered. Inbox persistence, unread/read state, and a saved answer alone do not establish acceptance. Periodic sweeps inspect bounded, UUID-keyset pages and continue past rejected receipts on later sweeps, wrapping at the end; targeted Retry does not move the sweep cursor. A sweep reconciles failed rows with that evidence without sending again; explicit Retry checks for the receipt first, then uses the stable send client ID so repeated sends cannot create another agent message/execution. A failed status means confirmation may be missing, not that the agent certainly did not receive the answer. Check the conversation before Retry. The exception is a refused answer, reported as `answerDelivery.refusal`: `stream-done` or `stream-canceled` when its work stream had already finished or been canceled when the answer arrived, and `no-recipient` when the asking step had ended and no live agent was left to receive the answer (see below). A refused answer certainly did not reach the agent and a retry would fail the same way, so the card says so and `canRetry` is false; the operator's delivery-failure alert gives the same cause (see [Fleet stall alerts](fleet-stall-alerts.md#answer-delivery-lifecycle)). `attempt-replaced` marks answers refused, before answers were passed on, because the workflow attempt they were asked from had been replaced. Those are retryable (`canRetry` is true): a retry routes the saved answer as described below.

**Answers to an attempt that is no longer running.** New questions record the attempt they were asked from (`flowAttempt`; columns `flow_work_stream_id` and `flow_attempt_id`). When an answer arrives after that attempt stopped running, and the stream is still live, delivery passes the answer on instead of dropping it (`resolveQuestionAnswerRoute` in `apps/core/src/services/agents/question-answer-routing.ts`). The asking attempt is never reopened or re-run.

- **Finished** (the attempt completed, or returned work to an earlier step): the answer goes to the agents running the attempts that the asker's result started, or to every running attempt when none of those runs. At `completion-ready` it goes to the delivery participant, and with no live agent on running work, to the stream's owner agent. The successor receives it rather than the idle asker because the asker's step is closed, while the running step is where the answer can still change the work. When the asker itself runs one of those attempts, it is one of the recipients.
- **Replaced** (a rework, restart or revision canceled it): the answer goes to the running attempt of the same step, or of the same agent.
- When nobody else can take it, the asker receives it as an ordinary follow-up message. If the asker has stopped too (terminated or terminating), the squad's manager (`squads.manager_agent_id`) receives it. With no live manager either, the answer is not recorded as delivered: it is refused as `no-recipient`, the card says nobody was left to receive it and offers no Retry, and the operator alert gives the same cause.

Only live agents (not terminated, no pending termination) are ever chosen as recipients. Messages to anyone other than the asker tell the recipient that it did not ask the question and should first decide whether the answer still applies before changing course.

Each recipient gets an ordinary inbox message (`metadata.source` `agent-question-answer-forward`, idempotency key `agent-question-answer:v1:<questionId>:forward:<agentId>`) that says who asked, during which step, why the answer came to them, and the answer itself. The question settles as `delivered` with `answerDelivery.forwarded` naming the reason (`attempt-finished` or `attempt-replaced`) and the recipients, and the question card says so, for example "The agent had already finished that step; the answer was passed to <agent>." If the asker is later given another attempt in the same stream, that assignment lists the answers passed on since its step ended, once. A finished or canceled stream still refuses the answer and wakes nobody.

`POST /api/agent-questions/:id/dismiss-delivery-failure` with `{ "generation": number }` acknowledges only the current failed generation for the acting user after question-attention authorization. The durable `(question_id, user_id)` acknowledgement is generation-fenced: a later failed retry generation becomes visible again to that user; other users still see their own actionable notice. Duplicate acknowledgement of the same generation is idempotent. It does **not** resend, change the question's `answered` status or history, or close/open any work-stream wait. This is separate from `DELETE` on an open question. The `0190_nostalgic_nemesis` migration creates the acknowledgement table; no historical answer/receipt backfill or live repair is needed. Existing failed rows with trustworthy accepted receipts converge on the next sweep after migration.

Dismissal (`DELETE /api/agent-questions/:id`, optional `reason`) marks an open question no-longer-relevant instead of answering it: the row transitions to `dismissed`, its `question` waits close `cleared`, and the dismissal is audited (`dismissedByUserId`/`dismissedByAgentId`, `dismissalReason`). Dismissal delivers no reply, inbox message, or new notification to the asking agent. It emits the existing `agent-question.dismissed` generic lifecycle event on the established agent topics; the bridge separately sends content-free `actions.invalidated` hints to the canonical human audience, with polling as fallback. Dismissal requires canonical `agents:run` resource permission, like answering, but ignores the asking agent's termination state. A squad-bound stored owner without that permission cannot dismiss. Dismissed questions leave pending/open feeds and appear read-only in the `status=answered` terminal history bucket.

Relayed resolution (`POST /api/agent-questions/:id/resolve` with required `{ answer, source }`, CLI `ficus agent-question resolve`) lets the **asking agent itself** close its own open question when a human already answered it in another channel (a PR comment reply, chat, or inbox). Only an agent identity whose id equals the question's `agentId` may call it; humans and every other agent get 403, and a non-open question returns 409. The row becomes `answered` with `answer`, `answerSource`, `answerRelayedByAgentId` and `answeredAt`, while `answeredByUserId` stays null, so history and the web card show it as "Answered elsewhere · relayed by the agent" rather than a direct human answer. Only that question's own `question` waits close (`answered`, with a resolution note naming the relay and source); review, manual, approval and other questions' waits are untouched. No answer delivery is scheduled, so the agent is not woken with its own relay. It emits `agent-question.answered` for invalidation.

A work-stream `question` wait references this durable question. It closes through the question-answer lifecycle and has no separate caller resolution control. `squad-question` is the compatibility path for older blocking `questionData` stored on an agent.

## Work-stream wait semantics

Open waits are typed records in `work_stream_waits`; review and blocked states are not stored work-stream statuses.

| Wait type    | Meaning                                                    | Caller behavior                                                                 |
| ------------ | ---------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `review`     | A verdict is required.                                     | Approve or send back the exact `workStreamId` + `waitId`.                       |
| `manual`     | Operator input or an external action is required.          | Clear the exact wait with a response.                                           |
| `question`   | A durable agent question is awaiting its answer lifecycle. | Read-only in work-stream detail; answer or dismiss its `agent-question` action. |
| `dependency` | Another work stream must finish, or reach `ready`.         | Read-only; the system satisfies it.                                             |

For checkpoint approval, review send-back, or manual clear, the wait closure and continuation-cycle reset/invalidation are durable transaction state. A completing approval durably records the terminal transition and invalidates the active continuation cycle.

Async agent-question answer delivery has its own durable generation and retry path. The later `notifyWorkStreamResponded` call used for checkpoint, send-back, and manual responses runs after the wait transaction and is **not** protected by the question-answer delivery outbox/retry contract. A separate work-stream response outbox is outside this feature and remains backlog work.

A review wait's `completesOnApproval` is part of its identity:

- `false`: a checkpoint; approval resolves the wait and work continues.
- `true`: a completing review; approval resolves the wait and completes the stream.

A workflow's final delivery approval arrives as a `workstream-blocked` action with `deliveryApproval: true`. When it is a merge review (a `reviewed-merge` or `auto-merge` stream that merges locally, see [review changes](review-changes.md)) it also carries `mergeReview: true`, reads **review before merge**, and Review opens the delivery review screen with the Changes tab; it is decided there, never in place. Who may decide it follows the approval-gate rule for assigned reviewers.

Concurrent waits are not interchangeable. Exact stale or contradictory targets do not fall back to sibling waits. HTTP 404/409 settlement is presented as no longer pending and triggers reconciliation.

## Mounted client surfaces and exact focus

### Web

Mounted web surfaces are:

- the Feed's Needs you (`/`), through `FeedPage` and `ActionCenterContent`;
- the desktop and bottom-navigation badge in `AppNav`.

There is no separate Action Center page. Every web link to one pending action (in-app notices, inbox messages, push notifications and the farm) opens the Feed with `?action=<encoded action ID>` (`feedActionPath` in `apps/web/src/lib/feedActionPath.ts`). The retired `/actions` and `/actions/:encodedActionId` routes only redirect there (`ActionsRedirect`), so older links keep working.

An exact action ID focuses the exact card: Needs you reopens if it was collapsed, and the card expands, scrolls into view and is highlighted. When the Feed's squad filter would hide the focused card, the filter is kept and that card alone is shown anyway. A focused ID that is no longer pending focuses nothing and the Feed shows normally. A structured `waitId` is passed into work-stream detail and never falls back to a sibling wait.

### Expo

Mounted Expo surfaces are Feed cards, the Feed tab badge, squad/conversation question badges, the agent-chat pending-question indicator, and the exact work-stream detail sheet.

Expo route identity is conjunctive across `actionId`, `questionId`, `workStreamId`, and `waitId`. The Feed scrolls to and highlights the exact action without reordering server results, and reports a target stale only after authoritative reconciliation. Cross-server notification navigation first completes and verifies the paired-server switch; a failed or superseded switch aborts exact navigation.

## Refresh, realtime, and mutation behavior

React Query keys are centralized in `packages/client-core/src/queryKeys.ts`.

- Web and Expo subscribe globally to the bare `actions` WebSocket topic. An empty `actions.invalidated` frame invalidates both `actions.all` and `agentQuestions.all`.
- Every successful authenticated socket open, including reconnect, queues the same reconciliation.
- Existing `agent-question.*`, agent, and work-stream events remain compatible hints for old servers and clients. On the web, an agent status tick (`agent.updated`) or an execution event is only such a backstop, so it refetches the list at most once every five seconds; a question, an agent waiting on a person, and an agent being created or ended still refetch at once.
- Both web and Expo poll pending actions every 30 seconds while mounted and foregrounded. Screen focus and pull-to-refresh are additive fallbacks.
- Bursts coalesce. Refetches use `cancelRefetch: false`, and a trailing retry preserves the final authoritative state when a hint arrives during an in-flight request.
- Background refetch retains cached cards and counts; it never renders a transient zero or empty success.
- Counts and badges share the pending-action result and preserve error markers rather than presenting failures as zero.
- Successful mutations invalidate or remove the affected authoritative caches. Failure does not optimistically remove the keyed card or clear its input/error state. Expo may refetch on settlement to recognize a stale 404/409, while a genuine server failure retains the action and form for retry.

## Compatibility

The new topic and event are additive. Older clients do not subscribe and continue using existing agent/work-stream hints and polling. New clients connected to an older Core may receive an invalid-topic response, but focus, pull-to-refresh, and the foreground poll bound staleness. Existing agent-topic broadcasts and payloads remain unchanged. `packages/client-core/src/ws.ts` automatically resubscribes after reconnect; no new client API is required.

## Key files and routes

| Path                                                     | Purpose                                                             |
| -------------------------------------------------------- | ------------------------------------------------------------------- |
| `packages/shared/src/types.ts`                           | Pending actions, action data, typed waits, and resolution contracts |
| `packages/shared/src/events.ts`                          | Content-free `actions.invalidated` event contract                   |
| `packages/shared/src/ws-topics.ts`                       | Strict bare `actions` collection topic                              |
| `apps/core/src/services/agents/actions.ts`               | Aggregation, exact IDs, priority, and server order                  |
| `apps/core/src/services/agents/questions.ts`             | Question history and attention-recipient resolution                 |
| `apps/core/src/services/agents/pending-action-policy.ts` | Per-identity attention visibility and `canRespond`                  |
| `apps/core/src/services/ws/bridge.ts`                    | Question lifecycle attention resolution                             |
| `apps/core/src/services/ws/manager.ts`                   | User-only subscription and targeted empty invalidation              |
| `apps/core/src/routes/actions.ts`                        | `GET /api/actions/pending`                                          |
| `apps/core/src/routes/work-streams.ts`                   | Exact wait resolution                                               |
| `packages/client-core/src/resources/actions.ts`          | Typed pending-action query                                          |
| `packages/client-core/src/ws.ts`                         | Socket reconnect and automatic topic resubscription                 |
| `apps/web/src/components/QueryInvalidator.tsx`           | Web action/question signal and reconnect reconciliation             |
| `apps/web/src/hooks/usePendingActions.ts`                | Web authoritative pending query and polling                         |

## Feed Updates and exposure

The web Feed separates pending actions from informational updates:

- **Needs you** is the only home for questions and review requests,
  regardless of when they arrived. Seeing an action never resolves or dismisses it.
- **Updates** lists missed and live work-stream completions in one section. Rows
  stay for the current visit, including after their seen state is saved. New arrivals
  append without reordering existing rows. An offscreen arrival offers **New updates ↑**;
  only clicking it scrolls and opens the section. The control is sticky inside the Feed
  scroll pane, not fixed over global navigation or Assistant controls. Completed history remains unchanged.
- Assistant rows remain pointers to **unread Assistant updates**. Exposing a Feed row
  does not read the conversation or its messages. These pointers can remain after a
  refresh until their domain unread state changes; they are not labeled new completions.

Automatic acknowledgement requires exposure: at least half the completion row intersects the viewport in the
visible browser tab and its section is open. Hidden tabs, collapsed sections,
filtered squads, offscreen rows, and unfetched pages are not acknowledged. Returning
from a hidden tab requires a fresh intersection observation. If observation is not
supported, the Feed conservatively leaves updates unseen. Failed persistence keeps
**New** visible and offers Retry; it never claims that seen state was saved. A 409
completion-revision conflict instead asks to refresh the Feed and stops retrying the
stale revision. The row drops **New** and displays the server's refresh message without
claiming a persisted receipt; that terminal state survives section filtering within
the visit. When more pages remain, the header uses the first page's server
`totalCount`, not the number of loaded rows.

**Dismiss** is an explicit acknowledgement, separate from exposure. It snapshots all
completion rows currently loaded in the displayed list (including every fetched page,
offscreen rows and a collapsed section), saves their exact-revision receipts, then
hides Updates for the visit. Unfetched pages, filtered-out rows, Needs you items,
and Assistant unread state are untouched. Assistant pointers shown at Dismiss are
hidden for the rest of the visit, not marked read: each is kept with the tab's visit
(session storage) at the latest update sequence it had, so it stays hidden across a
refresh or navigation and shows again only after a newer update, or in a new visit.
Writes are sequential and share in-flight receipts with
automatic exposure; switching accounts cancels the remaining queue. A failure keeps
the section visible with its error, and retry skips successful or terminal-conflict
revisions rather than falsely claiming the whole dismissal succeeded.

The hidden section reopens when a completion newer than its newest loaded completion
arrives, including a new completion revision of a reopened stream, and then shows only
the completions newer than that frontier: rows dismissed earlier stay hidden, and
dismissing again moves the frontier to the newest loaded row. This frontier is
only visit-local presentation state, never a server seen watermark: older or equal-time
unfetched rows pulled into a refetch are not shown or acknowledged, and **Show more
updates** is dropped once the loaded pages reach it. While a frontier is set the header
counts only the rows it shows. A newer completion arriving while Dismiss is saving is
not part of that snapshot and keeps the section visible. A remounted Feed leaves
dismissed rows out because their receipts are saved; a fresh visit still fetches all
remaining unseen completions.

The optional **New** indicator for Needs you actions is deferred. Those actions
retain their existing pending counts and response semantics; this completion-receipt
pipeline must not be reused to resolve actions or consume Assistant unread state.

Focused verification lives in `FeedVisitSummary.test.tsx`, `FeedPage.test.tsx`, and
Core's `routes/feed-updates.test.ts`. For a DB-free real-browser check, run
`bun scripts/check-feed-updates.ts` from `apps/web` (optionally set `CHROMIUM_PATH`
and `SCREENSHOT_DIR`). It renders the real Feed/Updates, mobile dock and fixed
screenshot controls with synthetic data at 320, 390 and 768 pixels in both themes.
It checks two loaded pages, dismissal, unfetched refresh, live arrivals (only the new
completion shows after a dismissal), layout
separation, timestamps and browser errors. Action content and active work rows are
fixtures; it is not a full authenticated end-to-end or native-app test.

### Completion exposure API

`GET /api/workstreams?statuses=done&limit=20&feedUpdates=true` returns only unacknowledged
completions for the authenticated user, using the existing terminal keyset cursor
and squad filters. Authorization and effective `progress` attention (stream override,
then squad, then default) apply before paging and counting. Ordinary completed-history
queries do not exclude acknowledged rows. Undated/invalid legacy completion records
remain in history rather than creating an unacknowledgeable Update. Feed receipts
never use the mutable `updated_at` fallback used by legacy completed history. Receipt
revisions stay `timestamptz` during comparison and insertion, independent of session
timezone.

`POST /api/workstreams/:id/feed-seen` accepts `{ "completedAt": "<ISO timestamp>" }`.
It checks read access and atomically records only the exact current done revision.
A stale completion returns 409. Receipts in `feed_completion_views` are unique by
user, work stream, and completion timestamp; concurrent tabs/retries are idempotent.
A later completion of a reopened stream is a different revision. No broad watermark
advances past unseen holes, and no domain action or Assistant unread state is mutated.

On upgrade, `users.feed_updates_after` copies the legacy visit watermark **once**,
falling back to the account creation time when there was no old Feed visit, to avoid
replaying pre-account or previously suppressed history. New accounts also use their
creation time whenever this column is null; no first-visit/fresh-now cutoff is created. It is never advanced by either new
exposure or legacy clients. Earlier versions did not record row exposure, so their
seen/unseen distinctions cannot be reconstructed. Accounts without a legacy boundary
can page through accessible unacknowledged completions **after account creation**.

The web query cache is scoped to account and visit. A fresh mount fetches authoritative
unseen data; it cannot briefly replay another visit's cached acknowledgements. During
one visit, loaded rows are retained and deduplicated by completion revision. Existing
work-stream websocket invalidation, foreground/reconnect refetch, and pull-to-refresh
retrieve live completions; events themselves never acknowledge anything. Timestamps
use the existing compact Assistant formatting, with full local date/time in the title
and visually hidden exact-time text (not a prohibited `aria-label`), plus a
machine-readable `time` value.
