# Assistant tasks and updates

Work delegated from a saved Assistant conversation keeps running after the browser closes, and what
the delegate reports back is stored so the user can catch up later. This page describes the tracked
task lifecycle, the reporting protocol agents use, and how unread and processed state behave.

## Saved conversation titles

A saved title names the discussion, not an individual task. For a new conversation, omit `title`
when calling `POST /api/assistant` unless the user chose it. The first non-blank human message
provides the fallback (up to 120 characters). After the Assistant understands the subject, its
conversation-bound `set_conversation_title` tool can replace that fallback once with a short
single-line topic. Explicit user titles and legacy titles without recorded provenance are preserved,
even when the saved title is literally `New conversation`.

History and activity detail expose the same persisted `conversation.title`; list and entity search
match the persisted title. A visible title change emits the existing owner-private inbox event
`assistant.activityChanged` with `titleChanged: true`. Clients may refresh saved list and search
caches on that flag without doing so on ordinary task activity. A title change is not an unread
update and does not move an older conversation ahead of newer activity. Accepting a new owner
message advances history; replaying an already accepted send does not.

## What a task is

A task is one delegated request within an Assistant conversation. It is a tracking record around an
inbox request chain: it is not a work stream, an execution, or another coordinator. The existing
delegate (the conversation's general User Assistant, its owned squad consultant, or an explicitly
targeted agent) owns execution and follow-through through existing agents, work streams, waits, and
integrations. A new update can wake the conversation’s Assistant to summarize it; it never implies that the delegated task completed.

- The task ID is the first outgoing inbox request ID; the current request advances when the user
  answers a question (`inReplyTo` on the answer), continues, retries, or cancels it.
- An independent request without `inReplyTo` is a new task, even when it reuses the same helper.
- The label comes from the delegation label, falling back to the request's first line (80 chars).

Statuses:

| Status        | Meaning                                                                        |
| ------------- | ------------------------------------------------------------------------------ |
| `working`     | Accepted and in progress. Does not assert the agent is executing right now.    |
| `waiting`     | The delegate reports waiting on another agent, integration, or external event. |
| `needs-input` | The delegate needs the user's answer before dependent work continues.          |
| `completed`   | The delegate explicitly reported the task complete.                            |
| `failed`      | The delegate explicitly reported it could not complete the task.               |
| `cancelled`   | Cancellation was requested, or the delegate reported it.                       |
| `unknown`     | Historical task imported at upgrade time without lifecycle evidence.           |

Rules: an update without a status changes nothing; a report against a superseded request stays
visible but cannot change status; a terminal status is never reopened by a later `working`,
`waiting`, or `needs-input` report (a new user follow-up reopens it explicitly); idle or dormant
helpers never imply completion; a missing or terminated helper on an unfinished task is shown as
`unavailable` without rewriting its status.

## Asking an agent versus sending as the user

When the user wants the Assistant to get an answer from a particular agent, it calls `delegate_task`
with that agent's full `agentId` instead of `squadId`. This sends a tracked request from
`assistant:<conversation UUID>` to the named agent, including a squad manager or an eligible agent
that is not a conversation helper. It checks the owner's current `chat:send` access to the target
and uses the ordinary inbox availability checks. It does not create a consultant or confer new
permissions. For example, "Find out from Alex whether the build is green and tell me here" uses this
route. The recipient sees the Assistant as the sender and gets the reporting command with the exact
task and request IDs. An Assistant-authored relay is not direct user authorization or approval.

"Send Alex this message from me: ‘Is the build green?’" is a direct send, even though it is a
question. For explicit send-as-user requests (typed or dictated), `message_agent` requires
`sendAsUser: true` and sends ordinary inbox mail under the user's identity. It neither creates a
task nor routes an agent's chat answer back to the saved conversation. Use the task commands to
continue a tracked request rather than sending an untracked message to the same agent.

## Choosing a squad

When a decision model is set up and **Assistant squad routing** is on (Settings → Decision
Providers → Features), Core may ask one decision before the Assistant reads a user chat message.
It is not asked at all (no call, no cost) for a short acknowledgement ("ok", "thanks!", "sounds
good", "👍": at most four words, all from a small acknowledgement vocabulary). A reply to the
Assistant's own question is still asked about: the `kind` question, which sees the Assistant's
latest reply, decides whether it is a new request or conversation.

The one call asks two questions:

- `kind`: `new_request` (asks for work not already under way, even as a reply to the Assistant,
  including redoing earlier work somewhere else), `follow_up` (about work or a request already in
  this conversation), or `conversation` (a confirmation or thanks, answering the Assistant's
  question or brainstorming with it without asking for new work, or a question to the Assistant
  itself).
- `scope`: `instance` (Ficus itself: settings, admin, the instance), `general` (not tied to one
  squad's project), or one `squad_<short id>` option per active squad the user can read,
  described by the squad's name and purpose. Above 30 squads, the purpose heuristic from the
  squad suggester keeps the likeliest.

The user's message goes only in the decision's state, with the user's last four chat messages and
the Assistant's latest reply (300 characters each). The question waits at most 1.5 seconds; no
answer means no hint.

- A confident `follow_up` (at least 60%) carries the conversation's latest routing (the newest
  message with a hint, or the user's correction of it) to the model, unsaved and with no chip.
- Otherwise a scope at least 60% confident, whatever the kind, is saved on the message
  (`metadata.assistantRouting`) and added to the model's copy of it as a routing hint. The
  conversation shows it as a chip under the message ("Chlea", "Not about a squad"). A "general"
  hint shows no chip, and chips show no confidence.
- Anything less confident gets nothing.

While the user writes, the composer asks the same decision about the draft
(`POST /api/assistant/:conversationId/routing/preview`, `{ draft }`). It asks after an 800ms pause
in typing, for drafts of three words or more, with the conversation so far as context. A confident
squad or "Ficus itself" shows as a pill by the composer, where the user can pick another squad
before sending. The message is sent with `assistantRouting` (`AssistantRoutingSend`): the preview's
pick if it was for exactly the sent text, and the user's pick as its correction. Core checks both
against the squads the sender can see, and the turn then reads that routing without asking again.
A message sent before the preview answers is routed by the turn as usual. Page editors are never
routed.

On the user's latest message, choosing another squad, or No squad, from the chip
(`POST /api/assistant/:conversationId/routing`) saves the correction on the message. It also sends
the Assistant a short system message that carries it and quotes the start of the message. Older
messages can't be corrected in place (409): nothing ties a message to the tasks it led to. Their
chip instead puts a request quoting the message in the composer ("Please move "…" to Billing."),
for the user to edit and send. The Assistant's `suggest_squad` tool asks the scope question for
any phrasing, and falls back to the purpose heuristic without a decision model.

## Forwarding images

The Assistant sees the images the user sent it as ordinary image input. `list_conversation_images`
returns their IDs (images bound to the conversation's own agent, with the message each came with),
and `delegate_task` and `message_agent` take up to 10 of them as `imageIds`. Each forwarded image is
copied: a new `images` row and blob bound to the recipient (its squad, when it has one), uploaded by
the same user, with `forwarded_from_image_id` naming the original. The copy rows are inserted in the
same transaction as the inbox message, whose `metadata.imageIds` lists the copies, so ordinary inbox
delivery sends them as image blocks. A replayed request adopts its first delivery's copies.

This leaves the attachment scope rule alone: a squad consultant has no parent link to the Assistant
and still cannot read the Assistant's images directly. Only images this conversation received can be
forwarded (not another user's, nor another conversation's), the recipient must be one the request
could reach anyway, its model must accept images, and the images together stay within the 10 MB
per-message limit.

Screenshot filing uses this, in two steps so that nothing reaches the Assistant before the user has
checked it. Both need `chat:send` and only accept the user's own staged upload (pending, not bound to
an agent or squad).

`POST /api/screenshots/guess` (`{ imageId }`) asks one `screenshot-filing` decision (what it is,
which visible squad, what to do) about a small JPEG copy of the image (at most 1024px and 180 KB, a
GIF's first frame; see `DECISION_IMAGE_MAX_SIDE` in `packages/shared/src/decisions.ts`). When the
guessed squad has open (active or queued) work streams the user may read, a second decision asks
which one it is about. The streams' titles and descriptions go in its `state` as data, and the
options only point at them. A pick at 60% or more (`SCREENSHOT_GUESS_MIN_PROBABILITY`) becomes "add
it to that work stream", and "none" rules out adding to one. A pick under 60% never sets or changes
the action. It is returned separately as `guess.workStreamSuggestion` (with `guess.workStream`
null), and its only effect on the guess is that an action the first decision already answered as
"add it to an existing work stream" is kept instead of falling back to the next likeliest one. The
same threshold marks a weaker kind, squad or action as "not sure" on the review card; it is still
returned as the best guess. The call returns `{ guess }` and creates nothing: no conversation, no
message. With the feature off, no
decision model that reads images answering, or an image that cannot be prepared, `guess` is null.
`GET /api/screenshots/work-streams?squadId=` lists a visible squad's open work streams for the
card's picker (empty without `workstreams:read` there), so changing the squad never asks the
decision model again.

`POST /api/screenshots/file` (`{ imageId, note?, kind?, squadId?, action?, workStreamId?, guessed? }`)
is the user's confirmation. A field left out is left to the Assistant; `squadId: null` is the
explicit "No squad". The squad must be visible to the user and not archived, and the work stream
(only with `action: existing_work_stream`) must be an open one in that squad that the user may read;
otherwise it answers 404 before creating anything. When the Assistant's model cannot read images it
answers 400, also before creating anything, so a refused confirmation leaves no empty conversation
(a conversation that already exists for the image is judged by its own Assistant and is never
removed). Then it creates a new Assistant conversation whose
first message carries the image, the user's note first, the confirmed choices stated as the user's
own (with the squad ID and work stream ID), and the image ID to forward. The conversation and
message IDs are derived from the user and image, so a retried confirmation lands on the same
conversation and sends nothing twice. `guessed` is what the guess filled the card in with (a weak
work stream suggestion only when the card showed it pre-selected): every
field the user changed from it is saved as a candidate eval case through `captureCorrection` (kind,
squad and action for `screenshot-filing`, the work stream for `screenshot-work-stream`), with the
request rebuilt to include the note. Filing asks no decision model.

`DELETE /api/images/:id` discards a staged upload that will not be filed: the review card calls it
when a card closes without filing. It needs the permission the upload took (`agents:write`) and only
deletes the caller's own staged upload, the row and the stored bytes. The conditions are part of the
delete itself, so an image that was bound or sent in the meantime is left alone. Anything else (an
unknown image, another user's, one bound to an agent or squad, one already sent) answers the same
404 and changes nothing. No job sweeps old pending images, and one could not go by `status` alone:
an image stays `pending` after it is bound to an agent, until its message is delivered.

## Continuing, recovering, and cancelling

The owner can use `POST /api/assistant/:conversationId/tasks/:taskId/commands` with a durable
`clientId`, the task's `expectedRequestId`, and one operation:

- `continue`: provide a `request` and optional `mode` (`steer` by default, or `follow-up`).
- `retry`: provide a `request` describing what to retry. An unavailable owned helper can be
  replaced while the task ID, label, and prior updates remain intact. An explicitly selected
  agent is never silently replaced with a different one.
- `cancel`: provide an optional `reason`. This records cancellation and tells an available
  delegate to stop only that scope. It does not terminate a shared agent or assert that an
  external action already in flight has stopped. It does not wake dormant or terminated helpers.

Each command advances the request generation atomically with its inbox record. A stale command
receives HTTP 409 and must be reviewed against the current task; it is never silently applied to
newer work. Reusing the same `clientId` and exact input recovers the accepted receipt, even after
subsequent updates or a lost response. Reusing the ID with different input conflicts.

Independent tasks may share a delegate and steer it while it is running. Their labels and states
remain separate; continuing or cancelling one cannot finish or cancel another. Task creation,
commands, and receipt replay recheck the owner's permissions and the relevant private-agent or
squad consultant access.

## Reporting protocol

The delegate reports directly on the task it owns; the request it received names the task ID:

```bash
ficus assistant-task status TASK_UUID --request-id REQUEST_UUID --status completed -m "The comparison is finished."
ficus assistant-task get TASK_UUID
```

`POST /api/assistant-tasks/:taskId/status` accepts only the agent currently bound to the task and is
sugar over an inbox reply on the specified `requestId`, so it shares the validation, projection,
activity events, and push policy below. A report that would change a finished task is refused with
HTTP 409 (and the current task state) rather than recorded as a no-op; only a new user follow-up
reopens a task. Always pass the request ID that came with the work being reported. A stale request
ID is refused with HTTP 409; do not replace it with the newest ID to report old work. Older clients
may omit it for the original request only. The equivalent inbox form carries a validated status flag:

```bash
ficus inbox send assistant:CONVERSATION_UUID \
  "The comparison is finished. The recommended option is described below." \
  --recipient-type voice_assistant \
  --in-reply-to REQUEST_MESSAGE_UUID \
  --assistant-task-status completed
```

`--assistant-task-status` accepts `working`, `waiting`, `needs-input`, `completed`, `failed`, or
`cancelled`. It is accepted only from the agent that received the request, only for a local reply
to that saved Assistant mailbox, and is rejected (HTTP 400) for federated sends, other recipients,
and attempts to smuggle `assistantTaskStatus` or `assistantTaskId` through generic metadata. A
reply without the flag is still delivered and shown; it just leaves the tracked status unchanged.
The inbox delivery includes the reporting command for any recipient, including managers. The
standing guidance in `config/agent-types/shared/assistant-task-reporting.md` is also included by
the User Assistant, Assistant worker, and consultant types. Guidance on authorship and explicit
send-as-user intent lives in `config/agent-types/shared/assistant-agent-messages.md`.

## Processed versus seen

Updates retain separate delivery, summary, and visibility facts:

- `forwarded_message_id` identifies the durable inbox delivery to the conversation’s agent.
- `summarized_message_id` identifies the saved Assistant response in the exact execution and
  response group that confirmed consuming the update. Core stores this binding before publishing
  completion; a periodic reconciliation repairs interrupted attribution. `processed_at` retains
  legacy compatibility and is also set when the durable response is linked.
- `seen_at` records human acknowledgment through a visible original-update card or an explicit
  mark-read action. Summarization and speech alone never mark an update seen.

Routine progress (`working` or `waiting` on a tracked task) is not forwarded: it never wakes the
Assistant for a summary, in text or Realtime. It is marked processed as it arrives, so neither the
forwarding outbox nor the Realtime mailbox retries it, and its unread (`seen_at`) state is unchanged.
The conversation shows it at its time as a compact chip, one per task between two transcript rows,
showing the latest update with a one-line preview and expanding to each report. A reply that is
still live (streaming, or finished but not yet swapped to its saved rows) counts as a transcript
row: it takes the time of the row before it and wins the tie, so progress reported since the prompt
sits under the reply, never between the prompt and the reply. A live reply also shows each
delegated task's "View task" row once that tool call finishes; summary sources come from saved rows
only, and every row moves to the saved reply when it swaps. `needs-input`,
`completed`, `failed`, `cancelled`, untracked, and status-less updates are still forwarded. A
forwarded update names the task's routine updates since its last forwarded one (count, latest
preview, and IDs for `read_task_update`); `list_task_updates` lists any conversation update.

Forwarding is recoverable without a browser lease. Report context is bounded to 12,000 characters
per delivery batch; longer reports remain available through `read_task_update`. Original reports
are never truncated in storage. Source cards load by their exact IDs, independently of the latest
activity page. Every fragment of a grouped response contributes source IDs. Under the reply each
source is a single muted chip (task, status, time, unread dot) that expands to the full report.

The Assistant sees a forwarded update under the ID of its own agent-inbox row
(`forwarded_message_id`). Inbox prompts for Assistant agents leave out the generic "mark as read"
footer: linking the summarizing response marks the forwarded row read. Its `mark_read` tool still
accepts that ID as well as messages in the owner's user inbox; every other recipient's message is
reported as not found. Marking the forwarded row read changes neither `seen_at` nor the original
report, and the conversation hides `mark_read` calls as bookkeeping.

## Needs you

A task in `needs-input` appears in the Action Center (`GET /api/actions/pending`, type
`assistant-needs-input`) for the conversation owner only, carrying the task label, the latest needs-input report for the current request
as the question, and the conversation to answer in. It clears when the task leaves `needs-input`,
normally because the owner's answer advanced the current request. The Action Center is nudged
through the existing `actions.invalidated` frame whenever a conversation's activity changes.

“Answer in Assistant” opens the exact task's answer form in the conversation. Unanswered task
questions remain available after their updates are read or processed, including questions older
than the newest update page. Submitting replies to that task's question; it does not start an
unrelated background task. Failed sends retain the answer for retry. Ordinary `ask_human`
questions from active task agents use the same pending-question form as normal agent chats.

## Discovery and notifications

`GET /api/assistant/activity` returns owner-scoped totals plus the conversations with unread
updates or unfinished tasks, ordered by needs-input, then unread, then recency; `GET
/api/assistant/:id/activity` returns a conversation's tasks and its newest 50 updates with
pagination by sequence, plus `pendingInputs` for current unanswered task questions independent of that page. It also returns `taskMessages`: per task, the Assistant's reply from the turn that started it (`started`) and its latest summary of the task's updates (`summary`), so a small client can show the Assistant's own words beside the delegate's reports without reading the conversation's messages. The reply of a turn that acted on tasks (`delegate_task`, `continue_task`, `retry_task`, `cancel_task`) is stamped `assistantActedTaskIds` when the turn completes (older replies carry the earlier name, `assistantStartedTaskIds`, which readers still accept); a task's `started` message is the first reply that acted on it; summaries carry `assistantTaskIds`. Reads never lease a mailbox, create agents, or run models. The
`assistant.activityChanged` WebSocket event (identifiers only) is delivered to the conversation
owner alone, including on the collection topic. Push notifications go only to the owner and only
for status-changing `needs-input`, `completed`, and `failed` reports on the current request; routine
progress refreshes badges without a push. Direct APNs pushes carry a typed destination with the
conversation ID, update message ID, and task ID when available. Managed and self-hosted relay
pushes still carry the update message ID without the typed destination. See
[Assistant push destination](notifications.md#assistant-push-destination).

## Upgrade behavior

Existing conversations are preserved. The migration reconstructs tasks from outgoing requests and
their `inReplyTo` chains (distinct roots stay distinct), imports incoming messages as updates in
`(created_at, id)` order, and marks every reconstructed task `unknown`. Previously read messages
become both processed and seen so the rollout does not resurrect old notifications; previously
unread ones stay unread. Historical read state cannot distinguish machine consumption from human
viewing — only updates created after the upgrade carry the precise processed/seen semantics.

## Conversation execution and upgrades

`POST /api/assistant/:conversationId/agent` resolves one owner-private `assistant` agent, even
when text and voice open concurrently. Subsequent text and speech use the ordinary agent chat
API and its idempotent send, queue, retry, and maintenance semantics. The Assistant uses the fast
model tier and in-process tools; it does not provision a sandbox for conversational inference.
General `assistant-worker` delegates use the owner’s current permissions and existing sandbox
storage. Creating an owned squad consultant requires the same access as normal consultant creation.
Consultants retain their normal squad authority; read-only squad work can use the general worker.

The migration is additive: conversation IDs, legacy entries, task request generations, mailbox
identities and existing helpers remain intact. Old `system-manager` helpers and internal sandbox
names are retained for compatibility. No boxes or personal storage are deleted as part of this
upgrade. Legacy mailbox and task endpoints remain available to existing clients; the web panel
uses the new agent binding. Native mobile action links continue opening the exact web question.

The Assistant's read tools cover the same state as the UI: `read_inbox` with `view=actions` returns
the Needs you list (`GET /api/actions/pending`), `get_work` reads work streams across readable
squads with the feed's needs-human rule, and `read_activity` reads the activity feed. `list_tasks`
lists only the conversation's own delegated tasks.

Quick tools recheck current ownership and permissions. Agent/thread tools accept full UUIDs from
visible search results, so hidden candidates cannot affect prefix ambiguity. Page editors get
only `read` and `edit`; they cannot delegate or mutate catalog entries outside their draft.

## Reviews

An Assistant conversation can belong to one review of a flow: `POST /api/assistant` with `review: { workStreamId, waitId }` returns the caller's conversation for that review, creating it on first use (one per person and review, found again whatever id is sent). The wait must be a flow's human approval on a work stream the caller can read, open or decided; anything else answers 404 `Review not found`. Such a conversation stays out of the conversation list, search and the app-wide Assistant activity; it is reached from its review. Its Assistant is told which review it serves, and that the person decides it themselves.

`read_review` reads a review in the Assistant's own turn: the decision brief, the agent results under review (step, revision, agent, evidence cut at 4,000 characters) and their current files. Both ids default to the conversation's own review. `read_attachment` opens those files (`workflow-attachment`) as the Assistant's agent, which holds its owner's access. Neither starts a task. To change a brief the Assistant asks the producing agent with an ordinary tracked task (`delegate_task` with the agent's `agentId`); it never decides, approves or advances a review.

`GET /api/assistant/review-threads?waits=<id>,…` (one to eight wait ids) answers, for the caller's own review conversations among those waits, `{ [waitId]: { conversationId, agentId, working, unread, updatedAt } }`. `working` is true while a turn of the conversation's Assistant is running or waiting to run, or a task it started is still working. `unread` counts the Assistant's replies since the person last read the conversation, to at most 99; `POST /api/assistant/:id/seen` records that they have (404 for any conversation that is not the caller's review conversation). `GET /api/device/home` carries the same answer as its `threads` part, keyed `<workStreamId>:<waitId>` like `briefs`.
