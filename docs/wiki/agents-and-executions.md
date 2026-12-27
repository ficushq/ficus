# Agents & Executions

The system uses two unified primitives for all AI work: **agents** (persistent instances) and **executions** (transient work units). These replace the previous separate systems for workflow runs, manager chats, and heartbeat runs.

## Architecture

```
┌──────────────────────────────────────────────────────┐
│                     agents table                     │
│  Persistent instance — owns conversation + session   │
│  Status: live runtime states | dormant | terminated   │
│  Context: { scope } | ...                             │
└──────────────────┬───────────────────────────────────┘
                   │ 1:N
┌──────────────────▼───────────────────────────────────┐
│                  executions table                     │
│  Transient work unit — one wake-up cycle             │
│  Status: queued → running → completed/failed/...     │
│  Worker polls for queued, claims atomically          │
└──────────────────────────────────────────────────────┘
```

## Agents

An agent is a persistent instance of an agent type. It owns its identity, conversation (messages keyed by agent ID), lifecycle state, and Pi SDK session file on disk (`<HOME_DIR>/sessions/<agentId>/`). Dormant and terminated agents remain historical records; only live states may execute.

### Schema

| Column           | Type         | Description                                       |
| ---------------- | ------------ | ------------------------------------------------- |
| `id`             | UUID         | Primary key                                       |
| `agent_type_id`  | varchar(100) | FK → `agent_types`                                |
| `status`         | enum         | Runtime states plus `dormant` and `terminated`    |
| `context`        | JSONB        | Type-specific metadata (see below)                |
| `question_data`  | JSONB        | Pending questions when `waiting-input`            |
| `session_usage`  | JSONB        | Accumulated token/cost usage                      |
| `model_override` | varchar(500) | Per-agent model spec or priority list             |
| `tier_override`  | varchar(100) | Per-agent model tier slug (see below)             |
| `selected_model` | varchar(500) | The candidate in use after priority-list fallback |
| `dormant_at`     | timestamp    | Audit/cutoff time for the current dormant episode |
| `terminated_at`  | timestamp    | Audit time for irreversible final termination     |
| `created_at`     | timestamp    |                                                   |
| `updated_at`     | timestamp    |                                                   |

### Model selection

An agent's model chain resolves in this order, at every session start and turn start:

1. its **model override** (`model_override`, a spec or comma-separated priority list);
2. its **tier override** (`tier_override`, a model tier slug);
3. its workflow participant's tier, or the model frozen in the workflow binding snapshot;
4. its agent type's model;
5. its agent type's tier;
6. the instance default (`DEFAULT_MODEL`).

A subagent dispatched with `inheritModel` stores its parent's resolved chain as its model override and reports it as an inherited parent chain. `Agent.describeModel()` returns the chain and its source; `getEffectiveModelSpec()` without an argument resolves every layer, so compaction, session reset, provider auto-restart, concurrency accounting and subagent inheritance all see a workflow worker's participant tier. Runners pass their own resolved workflow or agent type chain as the base, and the agent's overrides still win over it.

Pi's catalog can remove model IDs between releases. Pi 1.8.0 no longer lists `anthropic:claude-sonnet-4-5`, `google:gemini-2.5-pro`, or `openrouter:google/gemini-2.5-pro`. A priority list skips a missing entry if another entry is known; a chain with only missing entries needs a configuration update. Ficus does not rewrite saved overrides or workflow bindings to a different model.

An agent has one override at most. `PATCH /api/agents/:id` takes `modelOverride` and `tierOverride`; setting one to a value clears the other, sending both values is a 400, and `null` (or an empty string) clears. A tier override stores the slug, not its chain, so edits to the tier apply from the agent's next turn. Unknown or disabled tiers are rejected when written. A tier that is disabled or deleted later fails the agent's next turn with the same error a workflow tier gives; it never falls back silently. An agent type's own tier keeps its older behavior of falling back to the instance default.

Overrides apply from the agent's next turn and never interrupt a running one. `POST /api/agents/:id/model/apply` (`agents:update`) makes the configured model take effect now:

- With a running turn, the API emits `agent.model-apply-requested` on the event bus rather than an `agent_control` action, because a worker that predates it treats an unknown control action as a stop and ignores an unknown event. The worker that owns the execution re-resolves the chain and calls the runner's failover coordinator (`ModelFailoverCoordinator.applyConfiguredChain`). It picks the candidate the next turn would pick, then switches the live Pi session in place with `setModel` and the model's thinking level, keeping the conversation. It also projects credentials for the new provider, records `selected_model`, moves the concurrency slot to the new provider and model, and posts a system message. Pi reads the session model on every request and checks the compaction threshold against the new model before each turn, so the turn uses the new model from its next model call and compacts first when the context is over the new model's threshold. The API waits up to 10 seconds for the worker's `agent.model-applied` acknowledgement and otherwise reports `pending`.
- Without a running turn, the API selects the candidate the next session would pick and writes `selected_model`, so the next session starts on it. Pi checks compaction against that model before the first request.

`GET /api/agents/:id` includes `modelResolution` (`chain`, `source`, an `error` when the source cannot resolve, and `nextSelectedModel`) and `canUpdate`. The web Agent info tab shows the source and, for callers with `agents:update`, a Default, Tier or Custom model control, plus a **Switch now** button while `nextSelectedModel` differs from the active model. The CLI equivalent is `ficus agent model <id> <spec> | --tier <slug> | --clear [--now]`.

### Status States

| Status          | Meaning                                                       |
| --------------- | ------------------------------------------------------------- |
| `idle`          | Not executing. Waiting for next trigger.                      |
| `active`        | Currently executing (processing a message/trigger).           |
| `waiting-input` | Blocked on human input (`ask_human` tool, checkpoint review). |
| `compacting`    | Conversation is being compacted (context window management).  |
| `resetting`     | Agent session is being reset.                                 |
| `dormant`       | Stopped and recoverable. Eligible correspondence may wake it. |
| `terminated`    | Irreversibly final and read-only. New work is rejected.       |

`status` is the sole lifecycle/liveness discriminator. `dormant_at` and `terminated_at` are audit and retention timestamps, never parallel liveness flags. Code should use the shared `isLiveAgentStatus()` helper rather than infer liveness from timestamps.

### Dormancy and final termination

- **Live → dormant:** the ordinary terminate/unspawn action stops work, monitors, and personal compute; revokes tokens; makes descendants dormant; disables automatic schedules/webhooks; and retains recoverable private storage. The transition is serialized with execution admission and may wait for active work to settle. A VM stop on a temporarily non-ready machine is recorded as `stop_unverified` and leaves dormancy completion pending. The VM convergence tick either verifies the stop when that machine returns or, after a bounded outage, detaches it into an attributable, exact machine-side retirement remnant. Only a later dormancy attempt settles; wake and re-placement happen afterward. `/private` remains on the unavailable host until it returns: remnant retirement archives it under the original agent identity, and inline sole-machine retirement restores that exact recovery archive into its fresh replacement. An ordinary fresh box never restores an unrelated historical archive. If replacement preceded host recovery, the old tree is preserved in the later archive but is not silently merged into an already-running replacement.
- **Dormant → live:** explicit eligible correspondence or an explicit wake moves the agent to `idle`, rotates its resource generation, re-ensures compute, and mints a currently valid token. Housekeeping and scheduled timer ticks are non-waking. Terminated agents can never wake.
- **Direct sends need an explicit wake:** `POST /api/inbox` (non-system senders) and `POST /api/agents/:id/message`, `/steer` and `/follow-up` refuse a dormant recipient with `409` and code `AGENT_DORMANT` unless the request sets `wake: true`, so a routine acknowledgement cannot restart a finished agent. The check runs under the recipient's row lock, so an agent that goes dormant mid-request is refused too and nothing is persisted. The CLI exposes this as `--wake` on `ficus inbox send`, `ficus agent message`, `steer` and `follow-up`. The web chat composer, question answers and voice tools send `wake: true` because a person chose to message that agent. System-authored sends and runtime deliveries (flow handoffs, schedules, integration notifications, observer updates, question answers, Assistant tasks, slot grants) do not go through this guard and keep their wake policy.
- **Dormant → terminated:** only backend retention cleanup or an explicit operator finalization performs this irreversible transition. Descendants are finalized, private data is archived, and compute/storage resources become permanently reclaimable. Channel-bound agents never take this transition; see [Channel-bound agents](#channel-bound-agents-dormant-never-terminated).

Retention uses two independent settings. `AGENT_DORMANT_RETENTION_DAYS` (whole days, 1–3650; editable in Settings → Storage) controls how long an agent remains dormant and recoverable before final termination. Settings → Storage can also queue a dormant agent for removal now (`POST /api/system/storage/dormant-agents/remove`, `system:cleanup`, 202); the CLI equivalent is `ficus agent remove-dormant <agent-id...> [--dry-run] [--yes]`, which previews each agent with the same eligibility rules and sends only the eligible ones. `ficus agent delete` (which refuses squad agents) and `ficus squad unspawn` (which refuses an already dormant agent with `AGENT_ALREADY_DORMANT`) point at it when the refused agent is dormant. The request stamps `metadata.removeNowDormantAt` with the current dormancy episode (`dormant_at` in epoch ms), and the dormant-retention sweep claims those agents on its next ticks alongside expired ones, running the same completion-then-`terminate` step. A later dormancy episode does not match the stamp, so it is never removed early. `AGENT_PRIVATE_ARCHIVE_RETENTION_DAYS` controls how long the timestamped `/private` archive remains after termination before the archive janitor purges it. A terminated consultant's scratch in its squad's shared consultant runtime is archived inside that runtime under the same retention; see [Consultant conversations](sandbox-runtimes.md#consultant-conversations).

### Channel-bound agents: dormant, never terminated

A channel-bound agent backs a Slack, Discord or Telegram conversation: a top-level `consultant` whose `context.channelInstance.id` is set (`channelBoundAgentSql` and `isChannelBoundAgent` in `entities/agent-queries.ts`). Both channel thread consultants (`ChannelInstance.queueForConsultant`) and private-chat consultants (`channels/direct-messages.ts`) qualify, including concierges that were converted in place. Ordinary web consultant chats do not qualify and keep the retention-then-terminate path, as do workers and every other type.

- **Idle → dormant:** channel consultants are created with `persist: false`, so the squad's idle-consultant setting (`consultant_idle_dormancy_days`, default `DEFAULT_CONSULTANT_IDLE_DORMANCY_DAYS` = 30) makes them dormant like any consultant. Before this, they were created with `persist: true` and never went dormant. Migration `0258_channel_agents_not_persistent` clears `persist` on existing channel-bound agents.
- **Storage reclaimed instead of termination:** when a channel-bound agent's dormancy passes `AGENT_DORMANT_RETENTION_DAYS` (or an operator queues it with "remove now"), the dormant-retention sweep (`runDormantAgentSweep`) runs the same personal-box cleanup as final termination (`stopAndArchivePersonalSandbox`). That removes its `agent_<id>` box and storage, and moves `/private` into the timestamped private archive with per-agent secrets removed. The agent stays `dormant`. The sweep stamps `metadata.dormantStorageReclaimedAt` with the episode's `dormant_at` (epoch ms) and clears any remove-now request. It then stops claiming that episode, so the cleanup runs once per dormancy. A failure leaves the agent unstamped, so the next tick retries; a remove-now request counts it like a failed removal. A later dormancy episode is reclaimed again after its own retention period.
- **Wake:** the agent is never terminated, so a channel delivery or an explicit wake always revives the same agent, with its conversation history (messages and session files are never touched). Consultants run in their squad's shared consultant runtime (`consultants_<squadId>`), and their scratch directory (`/private/conversations/<agentId>` in that runtime) is left in place: the consultant scratch prune only archives the scratch of terminated or deleted agents (see [Consultant conversations](sandbox-runtimes.md#consultant-conversations)). So wake just ensures that shared runtime as usual; no per-agent box or archive needs restoring. The archived `/private` belongs to the personal box consultants used before shared runtimes; it is not restored and is purged after `AGENT_PRIVATE_ARCHIVE_RETENTION_DAYS`, like any termination archive.
- Wake rules are unchanged: channel deliveries are wake-eligible, while routine acknowledgements to a dormant agent are refused without `wake: true`.

> **Lifecycle-migration upgrade behavior:** the supported forward upgrade applies the candidate migration (currently `0148_smooth_mantis`) while the old Core still serves, atomically flips the release, and then restarts services. The migration stamps `finalCleanupPending` on every historical terminated row. Worker startup and the minute-scale lifecycle convergence sweep repair late old-writer rows into canonical `terminated` state with pending final cleanup. Legacy repair, dormant retention, and final cleanup are intentionally capped at five roots/effects per minute, so that historical backlog drains gradually without creating an SSH/archive burst. Lightweight dormancy completion remains capped at 25 candidates per minute and can therefore attempt up to 25 box stops per tick. Rollback is asymmetric: an old Core does not understand `dormant` as non-live and can treat dormant rows as runnable. After any dormant row exists, rolling back is unsafe unless those rows are first drained and canonicalized. Prolonged mixed-version operation remains unsupported.
>
> **Runtime wake cost:** Docker may recreate legacy pre-generation containers once during this upgrade. Afterward, dormancy stops/removes the personal container while retaining `/private`, and every wake creates a new container rather than resuming the old one. VM agent wake currently cannot use the parked-box fast path after its lifecycle generation rotates: dormancy parks the personal box, but wake performs full placement/provisioning again. Do not assume Docker-style resume latency or VM performance parity.

### Guarded flex-worker cleanup

Use `ficus squad cleanup-agents --squad <id> --dry-run` to preview eligible workers in one squad,
then omit `--dry-run` to request cleanup. Both operations require `agents:terminate` on that squad;
a squad manager can use its existing permission only within its own squad. No administrator grant is needed.
Without `--squad`, the legacy command sweeps all squads and still requires instance-wide `system:cleanup`.

Cleanup considers only live, non-persistent flex workers. Managers, consultants, parented subagents,
and dormant/terminated records are excluded. Open work streams and protected transitional states
prevent dormancy through the existing guarded lifecycle checks. Mid-turn requests are deferred until
execution settlement, not force-stopped or reported as completed cleanup.

This is **dormancy, not hard deletion**: eligible workers stop/sleep while their history and worktrees
remain retained. Dormant workers can recover during `AGENT_DORMANT_RETENTION_DAYS` (default seven days);
final termination and private-archive retention are separate backend policies. This command does not
remove worktrees or purge historical agent rows.

The API equivalents are `POST /api/squads/:id/cleanup-agents` and the administrator-only
`POST /api/squads/cleanup-agents`, with optional `?dryRun=true`. JSON output preserves `checked`,
`terminated`, and `agents`: the legacy `terminated` field counts workers made **dormant** (or eligible
workers for a dry run), not irreversible final termination. `deferred` and `deferredAgents` separately
report accepted requests still awaiting execution settlement; dry runs do not create deferred requests.

### Idle-worker dormancy (automatic)

Workers normally go dormant when their last open work stream becomes terminal. A dormant worker woken
later (for example by a manager message) would otherwise stay live forever. To prevent that, the minute-scale lifecycle
convergence sweep (`runIdleWorkerDormancySweep` in `services/agents/idle-workers.ts`) is always on. It makes a
worker dormant once it has had nothing open for an hour. A worker qualifies only if all of these hold:

- its type is not exempt from automatic dormancy (`manager`, `system-manager`, `assistant`,
  `assistant-worker` and `consultant` are exempt; consultants have their own opt-in sweep). One
  Assistant is not exempt: the one behind a review's own conversation, once that review's wait is closed
  or pruned and no task of the conversation is still open. One such conversation is made per person and
  review and nothing leads back to it after the decision; a later message still wakes its Assistant
- it is non-persistent, top-level and plainly `idle`, with no wake or lifecycle request in progress
- it is not crew, assignee or owner of any `queued` or `active` work stream (a reopened stream counts)
- it has no queued or running execution, pending human message or undelivered inbox item
- it has no live subagent, active monitor, held or queued slot claim, open question, or answer still being
  delivered to it
- no user schedule aimed at it can still fire: a pending time trigger, an enabled webhook or an attempt in
  flight. Dormancy permanently disables such schedules and waking does not restore them
- `last_message_at` is more than an hour old (or `created_at`, if it was never messaged)

Workers that were never bound to a stream follow the same rules. The sweep uses `makeDormant` in idle-only
mode. All of these checks are repeated under the agent queue lock, in the transaction that writes `dormant`,
and anything that arrived since selection makes it refuse rather than stop or defer work. Each tick makes at
most 10 workers dormant and attempts at most 50. A refused or failing worker is left alone for an hour and
is not charged to that budget. Like any dormancy, this keeps history and worktrees, and a later message wakes
the worker again.

## Agent Types

Agent types are defined as YAML files in `config/agent-types/` and synced to the `agent_types` table on startup via ConfigSync (`services/config-sync/agent-type-sync.ts`).

### Current agent types

The templates under `config/agent-types/` are the current source of truth. Each type defines its system prompt, optional model override, optional tool allow/deny lists, an optional tool-search override (which tools are declared up front and which load on demand; see [tool search](tool-search.md)), and human-readable name and description. Templates are synchronized to the database and may be customized or disabled in the UI.

## Agent Context

The `context` JSONB field carries type-specific metadata without polluting the schema. The unified executor reads the context to determine which code path to run (system prompt, tools, completion handler).

### Manager Agent Context

Created by the chat route when a user starts an interactive conversation.

```json
{ "scope": { "type": "manager" } }
```

or scoped to a specific entity:

```json
{ "scope": { "type": "squad", "id": "uuid" } }
```

- `scope.type` — one of `manager` (global), `squad` (squad-scoped), `heartbeat`
- `scope.id` — entity ID for non-global scopes (required for `squad` and `heartbeat`)

Agent type: always `manager`.

### Heartbeat Agent Context

Created by the heartbeat config system for scheduled wake-up agents.

```json
{ "heartbeatConfigId": "uuid" }
```

- `heartbeatConfigId` — FK to the heartbeat configuration that owns this agent

Agent type: configured per heartbeat config.

## Executions

An execution is a single wake-up cycle — the transient work unit that the worker polls for and claims.

### Schema

| Column          | Type      | Description                                                                                                                                      |
| --------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`            | UUID      | Primary key                                                                                                                                      |
| `agent_id`      | UUID      | FK → `agents` (cascade delete)                                                                                                                   |
| `status`        | enum      | See below                                                                                                                                        |
| `message`       | text      | Triggering message (nullable)                                                                                                                    |
| `image_ids`     | UUID[]    | Attached images (nullable)                                                                                                                       |
| `wake_eligible` | boolean   | Whether this execution may wake a dormant owner; housekeeping work sets `false`                                                                  |
| `usage`         | JSONB     | Token/cost usage for this execution (unchanged; the per-call record of cost is the inference ledger, [`inference-usage.md`](inference-usage.md)) |
| `started_at`    | timestamp |                                                                                                                                                  |
| `ended_at`      | timestamp | Nullable                                                                                                                                         |

### Status States

| Status                | Meaning                                                                                        |
| --------------------- | ---------------------------------------------------------------------------------------------- |
| `queued`              | Waiting for worker pickup.                                                                     |
| `waiting-maintenance` | Durably waiting for instance maintenance to end.                                               |
| `waiting-sandbox`     | The original turn is durably waiting for recoverable sandbox capacity or control-plane health. |
| `running`             | Actively executing on a worker.                                                                |
| `stopping`            | Stop signal sent, waiting for session abort.                                                   |
| `stopped`             | Execution stopped, agent returns to idle.                                                      |
| `completed`           | Finished successfully.                                                                         |
| `failed`              | Error occurred.                                                                                |

`wake_eligible` is independent of execution status. Genuine accepted correspondence and explicit lifecycle wake APIs may create wake-eligible work. Schedules, reconciliation, and other housekeeping enqueue non-waking work so they cannot keep a dormant agent alive indefinitely.

The transitional `stopping` state preserves durable intent before the API sends a best-effort `agent_control` local-event. When the hint arrives, the worker aborts the session and finalizes the status. If it is missed, the runner observes `stopping` when the turn settles; worker startup also completes stale `stopping` rows. An operator can use force-stop when an immediate hard stop is required.

### Execution transitions

`Execution.transitionTo` in `apps/core/src/entities/Execution.ts` owns the paired execution/agent updates in a database transaction. Its `TransitionOutcome` type is the current outcome catalog, including sandbox-provisioning recovery transitions added after the original refactor. The public start/complete/fail/stop/force-stop/supersede/requeue methods delegate to this boundary.

Starting uses a queued-to-running compare-and-swap and an optional transactional start guard. A lost race or guard refusal returns false without publishing a successful start. Events and provider-slot releases happen after the committed transition; failure disposition policy lives in `services/execution/failure-routing.ts`. Agent-only compaction/reset states and the durable stop request are separate from final execution settlement.

Keep future admission/pickup consolidation work in the roadmap; do not treat the original transition refactor as proof that all follow-up consolidation has landed.

## Control Flows

### Normal Completion

1. Execution: `queued → running → completed`.
2. Agent: `idle → active → idle`.

If session setup encounters a recoverable sandbox provisioning refusal, the same execution follows `running → waiting-sandbox → queued → running`. No replacement execution or prompt is created. Messages sent while waiting remain pending on the same turn, Stop ends it directly, and sandbox retries do not consume a live provider/session slot.

### Steer and Follow-Up

1. The client calls `POST /api/agents/:id/message` with `deliveryMode: 'steer' | 'follow-up'`.
2. The API transactionally persists a pending human-message row and its delivery mode.
3. `message.created` over `app_events` nudges the running worker but is not the authority.
4. `PendingInterventionQueue` drains at runner start and on `message.created`, claims the durable row, then invokes `session.pi.steer()` or `session.pi.followUp()`.
5. The execution remains `running`.

Both the initial prompt batch and live interventions carry an opaque, server-generated delivery claim ID. The patched Pi SDK retains that identity outside the model message and appends it to the session entry. Only a matching claim ID, runner generation, and execution may acknowledge a pending row; text equality, missing content, and FIFO position are never consumption evidence. The acknowledgment retains the SDK entry ID and its response group. Text-block arrays, image attachments, and decorated prompts use the same identity path.

A missed nudge does not lose the row. Settlement makes bounded requeue attempts while pending human messages remain. After that retry budget is exhausted, rows stay pending until another message wakes the agent. The `/steer` and `/follow-up` routes are deprecated compatibility surfaces; they use this same path, and neither delivery mode travels over `agent_control`.

#### Composer suggestion

While an agent works, the web composer suggests the mode by whether the draft should reach the agent now. A draft about the current work (same task, files, feature or goal, including follow-on steps) interrupts, and so does one that needs the agent now though it shares no topic with the work: a status question ("how's it going?", "are you stuck?"), "stop" or "wait". Separate work that can wait follows up. About 400ms after typing pauses it calls `POST /api/agents/:id/delivery-suggestion` with `{draft}` (at most 4,000 characters), authorized like `/message`. Core answers `{suggestion: null}` without a model call when the agent has no queued, sandbox-waiting or running turn, is waiting for input, the **Composer interrupt or follow-up** decision feature is off, the draft is under three words, or it is only an acknowledgement ("ok, sounds good"). Otherwise it builds a short, deterministic state from the database (the execution's starting message, the work stream title, the execution's last three tool calls with a short target, the tail of the agent's latest text, and the draft; about 800 tokens) and asks two yes/no questions in one `composer-delivery` decision with a 1.5s budget: `related` (about the current work) and `now` (should reach the agent now rather than wait). Either at 0.7 or more is `steer`; `related` at most 0.3 with `now` at most 0.5 is `follow-up`; anything else, or no answer, is `null`. Both answers come back as `related` and `now`. The composer pre-selects a suggestion and marks it "Auto"; a manual choice wins for the rest of the draft, and clearing or sending returns to Interrupt. Sending never waits for a suggestion.

### Stop / Continue

1. **Stop:** persist `running → stopping`, then send a best-effort `agent_control` hint. The worker aborts on receipt. If the hint is missed, the runner detects the stored intent when the turn settles, worker startup completes stale stopping rows, and force-stop remains available for an immediate hard stop.
2. **Continue:** a later normal message creates a fresh queued execution on the same agent/session.
3. The agent remains available for future work.

Stop remains quiet: after draining in-flight queue admission and persistence, the runner reconciles its claims with persisted session entries and releases unappended inputs without creating another execution. The next authorized wake opens the persisted history in a fresh SDK session and reconciles abandoned claims before claiming new work. Normal settlement uses the same reconciliation before deciding whether to retry pending work. This also repairs the crash gap between session append and DB acknowledgment, including a later SDK rejection that released the claim before acknowledgment. Reconciliation reads verified, complete JSONL entries from disk, including entries omitted from compacted model context—not the SDK's in-memory context view, which can contain failed filesystem appends. Incomplete host-identified tails are not acknowledgment receipts, even on fresh SDK reopen. Claim release uses the unique identity fence for modern claims and a lossless database timestamp snapshot for legacy claims, preserving PostgreSQL microseconds and concurrent successor claims. Healthy turns and legacy-only recovery skip the receipt file entirely. When identity claims need recovery, an asynchronous scan retains only matching receipt IDs, not transcript bodies. Settlement rechecks exact session ownership before teardown, so a delayed old runner cannot dispose a replacement after a stop timeout. Explicit queue cancellation deletes the pending rows and is never undone by recovery; late old-session events cannot acknowledge successor claims.

Delivery is **at least once**, not exactly-once model execution. An append receipt proves durable session history, not that the model completed that input. Legacy claims lacking an identity, or claims whose original session file is no longer available after reset/rotation, are conservatively retried rather than acknowledged by guessing.

### Worker restart

A deploy or restart stops the worker in this order:

1. **Drain.** The worker starts no new turns: queued executions stay queued for its successor. It also refuses new sandbox commands ("Command not started: the Ficus worker is restarting…").
2. **Grace window.** Running sandbox commands get up to 10 seconds to finish. Whatever is still running is then stopped. Its tool call fails with "Command canceled: the Ficus worker is restarting…", which tells the agent to check what the command changed and run it again. If Ficus could not confirm the command stopped, the message says so.
3. **Handoff.** Active sessions are aborted and their executions requeued, with "Paused for a restart; it will resume automatically." in the chat. The next worker resumes them and prepends the restart notice, with its restart id, to the agent's prompt ([restart-recovery.md](restart-recovery.md)).

### Failure

Before a model prompt is dispatched, recognized transient database connection failures
(including PostgreSQL `53300`, too many connections) requeue the same execution after
5, 15, and 45 seconds. The retry count and deadline are stored on the execution, so a
worker restart preserves the budget. Queued retries retain the original request and
release runtime capacity; user stops and newer runner claims take precedence.

After three retries, or for an ineligible error, the execution follows normal failure
handling. Provider errors, unknown setup bugs, and failures after model dispatch are
excluded from startup retries. Pi's provider retry policy remains enabled with five
retries, followed by Ficus's existing provider failover handling.

1. Execution: `running → failed`
2. Agent: `active → waiting-input` (or `idle`, depending on context)

#### Exhausted startup retries

Every startup retry code (`startupRetryCode` in
`apps/core/src/services/execution/startup-retry.ts`) has its own bounded schedule.
When a code runs out of retries, the execution fails, and `Execution.fail` always
hands the failure to execution recovery ([restart-recovery.md](restart-recovery.md)),
so a stream is never left admitted and idle. `startupRetryExhaustion` decides per
code what recovery does, and its typed table must name every code; the failing
error refines that decision only for `machine_capacity`:

- **Bounded retry wake** (`recovery-retry`): database connection codes, machine
  readiness (`machine_registered`, `machine_bootstrapping`, `machine_unreachable`),
  `box_lock_timeout`, `box_host_memory_pressure`, `box_bash_busy`,
  `box_stop_unverified`, `sandbox_readiness_pending`, `sandbox_provision_backoff`,
  `sandbox_ssh_timeout`, and a `machine_capacity` refusal whose capacity could not be
  determined (reason `unknown`, including a capacity read that threw). That refusal
  fails at once without the capacity wait, so it is retried like a dropped database
  connection. Recovery wakes the agent with the retained startup request, and the new
  execution gets the code's schedule again. After three counted failures (the
  recovery attempt budget) recovery opens a visible hold.
- **Visible hold at once** (`recovery-hold`): `machine_capacity` after its thirty-minute
  wait for host capacity, and `box_port_busy` (a port still held after about five
  minutes has a squatter). Another wake would only repeat the same wait, so recovery
  opens the hold on the first failure.

The owner notice for a platform refusal says which of the two happened, and asks for
park and re-admit only for refusals recovery does not take.

#### How a model reply ended

`apps/core/src/services/agent/provider-stop.ts` reads the end of a run's last reply. The
Anthropic API path (pi) and a Claude Code account (the bridge's `stopReasonFrom`) give the
same result for the same raw stop reason:

- **Safety stop** (`refusal`, `sensitive`): the execution fails as `provider_model` with
  reason `provider_safety_stop` and the error `Provider stopped the reply (refusal): …`,
  carrying the provider's explanation when there is one. The conversation shows it and the
  work stream's owner gets a notice. It is final: no provider retry, no overflow
  compaction, no move to another model or account (agent turns, light completions and
  fit-compaction summaries alike), no re-queue at shutdown and no continuation prompt. The
  fixed prefix is what every classifier checks, because the explanation is free text that
  may mention a "limit" or a "server error"; the pi-ai patch writes and checks the same
  prefix. Claude Code would by default ask the model again after a refusal, and can switch
  models, so every `claude` starts with `CLAUDE_CODE_DISABLE_REFUSAL_RETRY` and
  `CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK` set, and the bridge closes the process.
- **Unknown reason**: the execution fails with `Unhandled stop reason: …`.
- **`pause_turn`**: Claude Code ends its own turn there, so the bridge asks the model to
  carry on within the same pi turn, at most three times. A reply that still ends paused
  completes with a note.
- **No text and no tool call**, for any other reason: the execution completes and the
  conversation gets a `[System]` note naming the stop reason. It does not fail, because an
  agent may end silently after a finishing action or with nothing to say, and a failed
  execution would also lose its one automatic continuation.

Claude Code has its own answer to an empty reply: it asks the model again in the same process
("Your previous response had no visible output"), up to once in a row, or up to three times
when the reply hit the token limit. The bridge handles that in two parts:

- Once any agent tool call has succeeded in the current user turn, the question is off for the
  rest of that turn, even after a later call fails, because an agent often ends silently once it
  has acted. The bridge names every agent tool in `CLAUDE_CODE_TERMINAL_MCP_TOOLS`, and Ficus's
  own continuation decides whether the agent carries on, as on the API path. The variable is
  undocumented (checked with Claude Code 2.1.352); a version that ignores it asks again.
- While no agent tool call has succeeded in the user turn, there is no switch, so Claude Code
  asks again and the pi turn stays open after an empty reply for that. The next response joins the same pi message, tool calls and
  tokens included; if Claude Code sends its result instead, the turn ends as empty. An abort or
  a process exit ends the turn as usual, and five minutes without any message from Claude Code
  end it as empty and close the process. A refusal is never held open.

A pi message made of several responses reports the sum of their tokens, except `totalTokens`,
which is the last response's alone: pi reads it as the size of the context.

Each settled run logs one line with the normalized and raw stop reasons, and the usage
ledger keeps `source.rawStopReason`. Neither holds prompt, reply or explanation text.

### Waiting for Human Input (`ask_human`)

1. Agent calls `ask_human` tool → execution completes, agent goes to `waiting-input`
2. Human answers → new execution queued with answer as message, agent goes to `idle → active`

Each question has an `id`, a `type` (`text`, `select`, or `multi-select`), the `question`, and optional
`context`, `options`, `default`, and `optional` fields. Questions are usually answered from the Feed, a
notification, or a phone rather than the agent's conversation, so `context` (Markdown, up to 2,000
characters) carries the background shown beneath the question. On `text` questions, `options` are
suggested answers: the answer form shows them as chips that fill the editable answer.

An option may set `recommended: true` with a one-line plain-text `reason` (at most 200 characters; the
guidance asks for one, but it is optional) to
mark the agent's recommendation; the tool guidance asks agents to use these fields instead of writing
the recommendation into the question or context. The web answer form and the Farm's question cards
label each recommended option "Recommended" and show its reason, but never preselect it: the person
still chooses. A `multi-select` question may recommend any number of options, each with its own
reason; `select` and `text` questions recommend at most one, since only one answer can be picked, and
`ask_human` rejects a second one there with an error that says only multi-select may recommend several.
It also rejects a `reason` on an option that is not recommended. Both fields are optional, so questions
without them render as before. A Linear agent session adds a `Recommended: <label>. <reason>` line to
the question's elicitation (`Recommended: A and B.` followed by one `- <label>: <reason>` line per
reason when several are recommended), and the voice assistant reads every recommended option out. The
mobile app does not show the marker yet. The DB-free browser check renders the real card in every built-in theme at 1280 and
390 pixels: from `apps/web`, run `CHROMIUM_PATH=/path/to/chromium bun scripts/check-question-recommended.ts`
(optional `THEMES` runs only some themes and `SCREENSHOT_DIR` saves screenshots).

The stored answer is unchanged: the chosen option value for one question (multi-select values joined by
`, `, free "Other" text verbatim), a JSON object of question id to that string for several questions,
and `(empty)` when every optional question was skipped. The answer delivered back to the agent is
readable instead: each question with `**Answer:** Label (value)` per chosen option, free text verbatim,
or `(skipped)`; several questions are numbered with their id. Answers that cannot be attributed to the
questions (for example a non-JSON answer to several questions) keep the earlier
`**Question:** ...\n\n**Answer:** <stored answer>` body, and delivery reconciliation accepts both
bodies, so rows delivered before this format still reconcile. The answer inbox row also carries a
structured `questionAnswer` (question text and chosen labels) that the web chat renders as an
"Answered by" card in place of the generic inbox card. Relayed answers (`answerSource`) are never
delivered back to the agent, so they never produce this card.

## How Each Use Case Works

### Editing a pending message

Each accepted queued chat message has Cancel and Switch to Interrupt/Follow up controls. The API is `POST /api/agents/:id/messages/:messageId/queue` with `{ "operation": "cancel" | "steer" | "follow-up" }`, protected by `agents:run` and the agent's owner/squad scope. The client SDK exposes `agents.updatePendingMessage`. Inbox deliveries accept only `steer` and `follow-up`: their inbox items are already claimed, so deleting the row would lose them. Question-answer deliveries and monitor deliveries accept no operation: answers are always delivered as interrupts, and answer delivery recovery binds the row only while it is still `steer`. Both refusals return `409` with `code: "not_allowed"`.

One rule decides what counts as queued input, for chat's `queued` flag, per-message edits and bulk clear: a pending human message is queued unless it is the opening message of a turn that is still active. That turn already holds the message, and its execution keeps the text as a fallback prompt, so deleting the row would not cancel it. A turn stopped before it starts leaves its opening message as ordinary queued input, which can be edited or cleared and otherwise rides with the next turn.

`POST /api/agents/:id/clear-queue` removes only queued user-sent messages. A running worker cancels the ones its session holds one at a time through the SDK queue edit, so inbox and monitor deliveries already handed to the session stay queued, then deletes the unclaimed rows.

`POST /api/agents/:id/send-now` (`agents:run`; client `agents.sendQueuedNow`) delivers queued interrupts immediately. It stops a running turn, waits up to 15 seconds for it to settle, then queues a turn with no new message, whose opening prompt claims every queued interrupt; follow-ups stay queued. With no running turn it only queues that turn, so a retry after an interrupted wait still delivers. It answers `409 nothing_queued` without interrupts and `503 stop_timeout` when the stop has not settled.

Unclaimed rows are edited under the agent admission lock and a row lock. Claimed inputs are routed to the exact owning execution, with a request ID and deadline; other workers cannot acknowledge the operation. The patched Pi queue waits for the database commit before consuming or changing the selected message. A rollback leaves it queued. Once Pi has drained it, edits return a conflict instead of re-enqueuing it. Cancellation keeps the accepted-send receipt tombstone so retrying the same client ID cannot resurrect it.

Switching keeps the original database FIFO key (full PostgreSQL creation timestamp, including microseconds, plus enqueue order), delivery identity, and image objects. The ordering key is selected in SQL rather than reconstructed from a JavaScript Date. Send retries are validated against the immutable receipt hash, so a mode edit does not invalidate an accepted request or revert the edit. Interrupts still run before follow-ups by design; switching away and back does not move a message behind later messages of the same mode. Controls appear after server acceptance, and failures remain visible without hiding the pending row.

### Editing the latest message

A person can edit the latest message they sent to an agent, and the agent answers the edited text as if the original had never been sent. The API is `POST /api/agents/:id/messages/:messageId/edit` with `{ "content", "imageIds"?, "clientId"?, "pagePath"? }`, protected by `agents:run` and the agent's owner/squad scope, like `/message`. The client SDK exposes `agents.editMessage`; `useAgentConversation` exposes `editableMessageIdFor(userId, agentStatus)` and `editMessage`, and `client-core` holds the shared composer edit state (`beginComposerMessageEdit`, `cancelComposerMessageEdit`) that web and mobile use.

**What may be edited.** Only the caller's own message, sent in this chat (`metadata.source` is `user_chat` and `metadata.sender.userId` is the caller). It must have reached the agent: it is consumed and has a session entry, so a queued message is refused (it has its own controls, above). The one exception is a message Stop cut off before it got there (see "Editing after Stop" below). It must have reached the agent on its own: a turn's opening claim delivers every queued interrupt in one session entry, and rewinding past that entry would drop the others too (another person's message, or interrupts that joined an earlier edit), so a message that shares its session entry with another row is refused. It must be the latest input: no other human row reached or is reaching the session after it (another person's message, an inbox or monitor delivery, an answer), and no agent-side row outside its reply was written after it (a restart notice and resumed turn, a session reset, a compaction outside the turn). The reply's own notices count as the reply: the runner keys its compaction notice (`compaction:<group>`) and its stop notice (`interrupted:<group>`) to the reply group. A notice keyed to any other group (another turn, or another run of the same execution) still blocks. No turn other than the one the message opened may be active (a scheduled or continued turn, or one a newer message started): that is refused with `409 agent_busy` before anything is stopped. Queued rows behind it are fine. Anything else is refused with `409 not_editable`; another person's message with `403 not_sender`, which is checked before anything else, so nobody else learns that an edit is under way. The web shows the pencil only on the message `editableMessageIdFor` returns, and the server rechecks everything. It returns nothing while the agent's status is unknown, dormant or terminated (client-core `editableMessageId`), so the pencil is hidden then: a new message wakes a dormant agent, but an edit never does.

**What an edit does.**

1. Under the agent admission lock, every rule above is checked and the original row is claimed for this edit (`metadata.editInProgress`). A second edit while the first is applied is refused with `409 edit_in_progress`, not merged. Everything the new turn's acceptance would refuse is refused here too, before the reply is stopped: a paused work stream (`409`), a dormant agent (`409 agent_dormant`, "This agent is dormant, so its messages can't be edited. Send a new message to wake it."), an agent that is going dormant or terminated (`409`), a `clientId` already used for another request (`409` conflict) or for another message (`409 not_editable`), and images the person may not attach (`400`; they are claimed for the agent here, as a send claims them). File attachment references in the text are checked next (`400`), still before anything is stopped.
2. If the turn the message opened is still active it is stopped, and the edit waits up to 15 seconds for it to settle, as Send now does. Like Send now, the stop first takes queued interrupts back out of the SDK queue (`releaseQueuedInterrupts`), so it does not deliver them into the turn being replaced. If the turn does not settle in time the edit answers `503 stop_timeout`: the reply is stopped but the edit was not saved, and it can be retried.
3. In one transaction, again under the admission lock, it rechecks the rules, refuses with `409 agent_busy` if another turn started meanwhile, queues a new turn whose opening message is the edited text (`metadata.editOf` names the original message, its session entry and execution), and marks the original and every row of its reply replaced. A refusal at this point (something changed while the reply stopped) says that the reply was already stopped, whatever its cause: a refusal of the edit, the work being paused or the agent going away, an attachment deleted meanwhile, or an unexpected error.
4. When the runner claims that opening message it rewinds the Pi session before prompting: `AgentSession.navigateTree(<original entry>)` moves the leaf to the entry just before the original message (or the root), and a `ficus-message-edit` custom entry records the edit so a retried turn does not rewind twice. The edited text is then appended in the original's place. Nothing is deleted: the original turn stays in the session file on an abandoned branch. If the original is no longer on the active path (the session was reset) or other input follows it, the session is left alone and the edited text arrives as an ordinary new message; the runner logs which.

**Editing after Stop.** A stopped message stays editable, so a person can send a message, press Stop before the agent acts on a typo, and edit and resend it. The "Agent was interrupted." notice never removes the pencil from the message it cut off, whenever Stop lands:

- _After the message reached the session._ The notice is keyed to the message's reply group (`interrupted:<execution>:session:<entry>:<n>`), and the edit works as above: rewind, replace the message, its partial reply and the notice, and answer the edited text in a new turn. This includes a stop that lands after the session file holds the message but before the runner recorded its entry: settling the run's deliveries acknowledges it from the session file (`reconcileSessionDeliveries` returns those rows), in session order, and `handleStop` keys the notice to the newest of them (`<execution>:session:<entry>:0`) instead of the run's own group.
- _Before the message reached the session_ (the turn was still queued, the runner had not claimed it, or the stop released its claim). Stop keeps pending rows, so the message is still pending and the chat shows it as queued, after the notice. It is the opening message of a turn that ended without delivering it, identified like the queue rules identify an active turn's opening message (`isHeldBackOpening` in `services/chat/queued-messages.ts`): the turn's `turn` receipt names it, or, for sends without a receipt, it is the turn's first human row and carries the turn's text. A turn queued without a message (a continuation, a resume, Send now) has no opening message, so input queued into it is never taken for one. Chat reads mark such a row `heldBack: { queuedBefore }`, and `editableMessageId` relies on that mark rather than guessing. It is editable when it is the caller's latest message, no claim is outstanding (`injectedAt` is null on it and on every other pending row: a claimed row may already be in the session until the stopping run settles it), no other queued input comes before it (`queuedBefore`, which the server computes over the whole conversation, not just the loaded page), and only that turn's own rows follow it (the notice, keyed `interrupted:<execution>:<run>:<n>` because nothing of the turn reached the session). The edit marks the pending row replaced and takes it out of the queue (`pending: false`) in the same transaction that queues the new turn, so the original never reaches the agent. `metadata.editOf` has no `sessionEntryId` and the runner rewinds nothing (`not-delivered`): the agent receives only the edited text and images, in a new turn. If the held-back message is itself an edit that never ran (edit, Stop, edit again), the session was never rewound past what that edit replaced, so the new edit carries its `editOf.sessionEntryId` and execution on and the runner rewinds as for the first edit (or leaves the session alone if the first edit's run had already rewound it). Interrupts queued into the stopped turn stay queued and follow the edited message, as above; they are not editable themselves.

While a message held back by Stop is the latest message (even another person's, or a claimed one that is not editable), no older message is editable: the server refuses it and `editableMessageId` offers nothing older. The web shows the pencil on the queued row the same way as on a delivered one. While the composer edits it, that row hides its Cancel button and its delivery switch (the mode still shows as text), and its pencil is hidden while a cancel or delivery change of that row is in flight; other queued rows keep their controls. Cancelling another queued row mid-edit adds its text to the draft the edit puts back, not to the message being edited.

If the message under edit goes anyway (cancelled or edited from another client, or dropped by a refresh), client-core's `composerMessageEditGone` reports it: it is neither a delivered row nor a queued row the server accepted. The composer then leaves the edit, puts back the draft it held before the edit and says so (`MESSAGE_EDIT_GONE_NOTICE`). It does not check while the history loads or while its own save is in flight, because a saved edit replaces the row before the save returns; a save refused because the message went is settled the same way once it returns.

No summary of the replaced reply is written. **An edit does not undo anything the agent did in the replaced turn**: files it changed, commands it ran, messages it sent and work streams it created stay as they are. A question it asked with `ask_human` or a wait it opened also stays open; answering it later delivers the answer to a session that no longer holds the question. Only the conversation is rewound.

A retry with the same `clientId` (for example after a dropped connection) returns the accepted edit instead of being refused; the same `clientId` with different text or images is a `409` conflict.

**Queued messages** are not cleared, reordered or canceled. The edited message leads the new turn's opening batch (the claim orders rows with `editOf` first, and the batch's `consumedAt` stamps follow the same order, so chat shows the edit first), so interrupts that were waiting behind the original follow it in the same batch, and follow-ups stay queued for after the turn, as they would have after the original. Interrupts that join the edit's batch share its session entry, so the edited message cannot then be edited again.

**Display.** Replaced rows keep their content and are marked with `metadata.replacedAt` and `metadata.replacedByMessageId`. A metadata marker needs no migration, matches how delivery state (`consumedAt`, `sessionEntryId`) is already recorded on messages, and leaves the rows in place for a future branch view. Every reader of the conversation leaves them out through `notReplacedMessageSql` (`entities/message-time.ts`; `visibleMessageSql` includes it): history reads (`GET /messages`, `Agent.listMessages` unless `includeReplaced`), conversation and squad search, the activity preview, memory thread ingestion, reply suggestions, Assistant routing context and the composer's delivery suggestion. The partial index `idx_messages_agent_visible` keeps the first page's count an index-only scan. A query that looks for a few rows of a history (the human messages, one turn's reply) uses `fewNotReplacedMessagesSql` instead: it keeps the same rows, but Postgres takes the first form to be rare and would read the whole history through that index. A read by ID still returns them with the marker. The edit emits `message.updated` for each replaced row and `message.created` for the edited one. Clients drop rows that carry the marker and retire the replaced reply's stream groups (the response also lists them in `replacedStreamGroupIds`), so a reply that was still streaming, a reconnect replay or a second open tab cannot show it again.

**Attachments.** Messages with images can be edited. The composer loads the original's stored images back (no re-upload); the person can remove any and add new ones, and the edit is sent with the resulting set. The original keeps its own `imageIds`. Chat file attachments are references in the text, so they follow the edited text.

**Claude Code.** An agent running through Claude Code needs nothing extra. After the rewind, pi's conversation no longer ends with the response Claude Code last gave, so the bridge cannot continue or resume its session and seeds a fresh one from pi's transcript, which no longer holds the original turn. This holds after a worker restart too.

### Chat queue display

The chat send response and public message reads expose a derived `queued` boolean.
The existing send receipt determines whether a message started its own turn or joined
an existing execution. First prompts are `queued: false`; unconsumed interventions
are `queued: true`. The database `pending` flag continues to track runner consumption
and can still be true for an accepted first prompt. No additional disposition is
stored on the message and no schema migration is required.

The shared conversation engine keeps first prompts above their response and working
indicator. Each optimistic send has its own queue placement; a later intervention
cannot reclassify it. Saved echoes retire optimistic entries, and a confirmed queue
clear also retires point-read overlays and rejects their older in-flight updates.
Submission errors leave an existing execution's state intact. On older backends,
the hook supplies queue placement for locally submitted messages until the server
exposes the explicit field; history loaded in a fresh session retains the legacy
fallback until Core is updated.

Clearing pending input detaches the message from its accepted send receipt and
deletes it in one transaction. The receipt's client ID, request hash, and execution
remain as an idempotency tombstone: a delayed retry acknowledges the original send
without recreating canceled input. An explicit resend from the composer uses a new
client ID. Clear failures remain visible and do not restore text to the composer
as though cancellation succeeded.

### Manager Chat (Interactive)

1. User sends a message via `POST /api/chat`
2. Route finds or creates a manager agent (type `manager`, context `{ scope }`)
3. Creates an execution with the user's message
4. Worker picks up execution, streams response
5. Agent persists across messages — each message is a new execution on the same agent

### Squad Work (Autonomous)

1. Squad agents are spawned with specific context based on their purpose
2. Agent gets an execution queued with initial instructions
3. Worker executes → agent processes the work and responds
4. Agent persists across work sessions, maintaining conversation continuity

### Heartbeat (Scheduled)

1. Heartbeat config points to an agent (type varies, context `{ heartbeatConfigId }`)
2. Scheduler creates an execution on the agent at the scheduled time
3. Worker executes → agent decides next beat time
4. Same agent persists across beats, maintaining session continuity

## Unified Streaming

One stream endpoint per agent:

```
GET /api/agents/:id/stream
```

The worker creates one `StreamBuffer` per agent. Same SSE protocol and event types (`thinking`, `text`, `tool_start`, `tool_end`, `done`). WebSocket broadcasts go to `agents:{agentId}` topic.

## Unified Dispatch

One executor, one queue, and bounded control/intervention paths.

- The worker polls `executions WHERE status = 'queued'`.
- Authenticated HTTP `agent_control` carries only `stop`, `abort-tool`, `compact`, `reset`, `clear-queue`, and `update-pending-message`.
- Steer/follow-up use durable pending-message rows plus an `app_events` nudge.
- One `activeSessions` map tracks the current session, buffer, and collector per agent.

### Queue watchdog

The worker also runs a `queue-watchdog` periodic runner every 30 seconds. It re-emits `execution.queued` for executions queued longer than 60 seconds, so missed wake notifications do not leave work idle forever. It recovers agents stuck in `compacting` or `resetting` for more than 3 minutes by calling the normal `finishCompaction()` / `finishReset()` paths, but skips agents with an in-process compact/reset operation currently tracked in session state. Operators should look for `queue-watchdog` warnings such as `Stalled queued execution ... re-emitting wake`, `Recovering agent ... stuck in compacting`, or `Session leak suspected` when diagnosing queue stalls.

The worker runner (`services/worker/`):

1. Claims execution atomically (`queued → running`)
2. Sets agent `idle → active`
3. Loads agent type config (system prompt, tools, model)
4. Loads context-specific setup from `agent.context`
5. Opens/resumes Pi SDK session (keyed by agent ID)
6. Streams events to buffer
7. On completion: marks execution `completed`, sets agent to `idle`

## Work-stream continuation recovery

The worker runs a durable `work-stream-continuation` sweep every 30 seconds, including immediately after startup. It recovers a stream only when the stream is still `active` with NO open wait, its exact current assignee is idle and live (neither dormant nor terminated), the squad is active, and the agent has no queued, running, or stopping execution. The newest execution must have completed or stopped after the current assignment cycle began, except that a narrowly classified canonical provider-transport failure with trusted work-stream provenance is also eligible. Other failed/provider-halted turns, waiting-input/compacting/resetting agents, other bound agents or owners, queued/done/canceled streams, and streams with any open wait (review, question, dependency, manual) are excluded.

A persisted ledger supplies assignment generations, expiring delivery claims, deterministic client IDs, and restart-safe retries. The existing SQL `attempt_count` column is reused as the transport-attempt counter during rolling upgrades, while the separately added normal-attempt counter defaults to zero for legacy rows. Completed or stopped evidence receives at most one contextual normal nudge per generation. If that nudge also ends normally and no work or lifecycle state changes, the owner (or squad manager fallback) receives one record-only informational notice after at least 60 seconds. This normal path leaves the stream active, opens no wait, does not park it, and requires no unblock action. The notice carries its own inbox source, `work-stream-idle`, so the recipient's next turn treats it as ordinary mail: it is never claimed as workflow work for the stream, and it cannot hold the recipient's inbox batch behind a manual wait on that stream.

Trusted provider-transport failures have a separate budget of up to three jittered exponential-backoff continuations, with provenance rechecked at delivery. Independently started substantive progress resets only this transport streak; watchdog-created completions reset neither logical budget. Enqueue failures retain their own five-attempt delivery retry budget and open a system MANUAL WAIT only after exhaustion. Immediately before transport or delivery escalation, the worker serializes a final current-assignee execution check against execution start. An execution that starts after a watchdog wait opens silently clears that exact wait and transactionally starts a fresh generation. The worker registers this execution-start cleanup handler before queued-execution pickup and starts the periodic sweep afterward. Operators can filter logs for the `work-stream-continuation` runner name.

## Session persistence

Chat and agent conversations use file-based Pi SDK sessions stored under
`<HOME_DIR>/sessions/<agentId>/` (`~/.ficus/sessions/…` by default). Session files
are the canonical conversation state (what the LLM sees), while database
messages serve as a read cache for the web UI. The Pi SDK handles context
window management and auto-compaction automatically.

Pi compacts once `contextTokens > contextWindow - reserveTokens`, with a default
reserve of 16,384 tokens. On large windows Ficus caps this at an instance-wide
hard compaction ceiling, the `COMPACTION_CEILING_TOKENS` setting (800,000 by
default, 100,000 to 10,000,000), edited under Settings → Work → Agents → Config.
`installCompactionCeiling` (`services/agent/compaction-ceiling.ts`) wraps each
session's `getCompactionSettings(model)` so the reserve becomes
`max(16,384, contextWindow - ceiling)`: a 1M-token window compacts past 800,000
tokens instead of about 983,616, and windows at or below ceiling + 16,384 are
unchanged. The setting is read on every call and broadcast to the worker, so a
change applies to running sessions at their next compaction check. Ficus's
background precompaction reads the same model-aware settings, so its early bake
(about 775,424 on a 1M window at the default) and in-flight trigger (about
791,808) follow the ceiling with their margins unchanged. The summarize request
budget in `precompaction/context-fit.ts` is sized from pi's default reserve, not
the raised one.

An agent on the Claude Code bridge reports Claude Code's own context size as its
usage, and Claude Code keeps its own transcript. A compaction keeps the latest
response, so the bridge recognises it by the changed first message of pi's
conversation (recorded in the bridge's resume anchor) and seeds a fresh Claude
Code session from the compacted conversation. Without that, usage stayed above
the ceiling after every compaction.

The bridge closes a Claude Code process after 10 minutes idle. The next turn
resumes that Claude Code session by id when pi's conversation still continues
it (the same check as after a worker restart, so a compaction in between still
seeds a fresh session), instead of re-seeding from the transcript. A process
that exited or was closed under a live turn is seeded again.

The compaction summary itself, on a Claude Code account, is a separate call.
pi sends every summary (compaction and branch summaries) with
`cacheRetention: 'none'` and its own routing session id, a fresh uuid unless
the caller passes one; agent turns never ask for that. The bridge treats such a
call as one-off: it runs under its own key, whatever session id it carries, so
it cannot touch the agent's session; its Claude Code process is closed once the
call settles (answered, failed or aborted), and it is never saved to the
bridge's `sessions.json`. Each entry there records when it was last saved, and
an entry not saved for 30 days (Claude Code's default retention for its own
session transcripts) is dropped when the file is loaded. Entries earlier
versions wrote have no date, and summaries were saved under uuids that look
like agent session ids, so an undated entry is dated on the first load and gets
the full 30 days; a live agent session saves its entry again on its next turn.

Every `Precompaction failed` and `Precompaction rejected` log line names a
reason: `no-model`, `nothing-to-compact` and `no-auth` are rejections (nothing
was summarized); `aborted`, `internal-error`, `provider-error`,
`failover-stopped`, `compact-error`, `timeout`, `thrown` and `empty-result` are
failures, followed by the error message when there is one. A cheap check runs
before a bake starts, so a bake that would find nothing to cut is logged as
rejected without a "Precompaction started" message. After `nothing-to-compact`
the controller does not try again until pi compacts again or the context grows
by `keepRecentTokens`. The block survives the rebind at the start of each
execution, so the stuck message below is not repeated per execution; a session
with a different latest compaction entry lifts it. `no-auth` and
`no-model` can clear by themselves, so they retry after the 30 second cooldown
that failures use. If the context is above pi's trigger with nothing to cut,
the chat shows one message saying so, whether or not a bake had started.

`HOME_DIR` is set in
[configuration.md](configuration.md#environment-variables-env).

### Responses tool names and replay recovery

Core's `responses-tool-names.ts` adapter wraps both streaming entry points of the
agent-session runtime and the shared model runtime. Pi converts tool definitions
into Responses declarations not only from the current `Context.tools`, but also
from historical system-message `toolsAdded` entries. Depending on provider
capabilities, those entries become `tool_search_output` or `additional_tools`.
An invalid historical name can therefore reject every new execution that replays
that session, even when current top-level declarations are valid.

For Codex, OpenAI Responses (including compatible providers), and Azure Responses,
Core translates names outside `[a-zA-Z0-9_.-]+` into deterministic, bounded aliases
before Pi serializes the request. For example, a synthetic MCP-style name such as
`mcp:example/read tool` needs an alias; `mcp.example-read` does not. All current and
historical valid names are reserved before aliases are assigned, so aliases cannot
shadow a valid tool or one another. The same translation covers additions,
removals, historical tool calls, and tool-result names. Streamed calls are
translated back before dispatch or persistence, without changing namespaces,
arguments, result bodies, call IDs, or stored session entries. No tools or results
are discarded. Other provider APIs pass through unchanged.

When the adapter assigns an alias, it emits a `responses-tool-names` warning with
only the original tool name and the provider API that first encountered it (for
example, `openai-codex-responses`). It does not log arguments, prompts, request
bodies, results, session content, credentials, aliases, or agent/session IDs.
Names are JSON-quoted, with controls and non-ASCII characters escaped so they
cannot forge log lines or terminal output. The normal logger's content-safety
redaction and log-level filtering still apply.

Diagnostics are deduplicated by a SHA-256 fingerprint of the **full original
name**, across runtime instances, APIs, repeated stream events, and replays in
one process. Only the first API is reported for a name. To bound memory and log
volume without eviction-driven replay spam, each process warns for at most 1,024
names; after that it suppresses diagnostics for new names until restart. Names
longer than 256 UTF-16 code units are shown as a prefix followed by
` [truncated]`, bounding each diagnostic's payload to less than 1,700 characters
after escaping. These limits do not change alias assignment or routing. Valid
names and non-Responses APIs produce no warnings.

A warning identifies a name seen at the serialization boundary, not where it was
registered or whether it caused a specific incident. Truncation, redaction,
log-level filtering, or the process cap can prevent full identification; no
warning is not proof that all names are valid. Diagnosing the registration source
and confirming recovery on an affected session remain separate, authorized work.

Safe recovery for a session already rejected by this class of validation error:

1. Stop repeated retries of the unchanged request. Preserve the existing edits,
   messages, session, and failed-execution evidence; do not reset or compact away
   the conversation as a repair.
2. Coordinate with the owner before live recovery. Installing or activating a
   fixed version requires the normal deployment authorization; this repair does
   not itself authorize a deployment or session mutation.
3. Once the fixed runtime is active, resume the **same agent and session** with
   one ordinary continuation, respecting all existing workflow gates. The adapter
   translates the old names on read; no session-file migration is needed.
4. If validation still fails, stop and investigate through authorized diagnostics.
   Share only the necessary names and item types, not complete prompts, request
   bodies, session files, or credentials. A similar error alone does not establish
   which exact historical name caused an incident.

Provider request-validation failures currently classify as `provider_model` and
are excluded from unexplained-failure recovery accounting. Unless another provider
policy recognizes the error, failure routing records the execution failure and
leaves the agent idle; it does not create a bounded-recovery hold after three such
failures. This name adapter repairs the serialization path, not that separate
failure-routing policy.

## Key Files

| File                                                    | Purpose                                            |
| ------------------------------------------------------- | -------------------------------------------------- |
| `apps/core/src/db/schema.ts`                            | `agents` and `executions` table definitions        |
| `apps/core/src/services/agents/`                        | Agent CRUD and actions                             |
| `apps/core/src/services/execution/`                     | Execution CRUD, control signals, session state     |
| `apps/core/src/services/worker/`                        | Worker: polls executions, streams, control signals |
| `apps/core/src/services/config-sync/agent-type-sync.ts` | Syncs agent types from YAML templates to DB        |
| `apps/core/src/routes/agents.ts`                        | Agent HTTP routes                                  |
| `apps/core/src/routes/agent-types.ts`                   | Agent type HTTP routes                             |
| `packages/shared/src/types.ts`                          | `Agent`, `Execution`, context type definitions     |
| `config/agent-types/*.yaml`                             | Agent type template definitions                    |

## Events

All event payloads are typed in `EventMap` in `packages/shared/src/events.ts`. WebSocket topic mappings live in `packages/shared/src/ws-topics.ts`; do not maintain a duplicate partial event inventory here.

## API Endpoints

```
GET    /api/agents                     — List agents (filter by type, status)
GET    /api/agents/:id                 — Get agent details, with its model resolution and canUpdate
PATCH  /api/agents/:id                 — Update name, persist, modelOverride or tierOverride, machineId
POST   /api/agents/:id/model/apply     — Switch to the configured model now instead of from the next turn
GET    /api/agents/:id/stream          — SSE stream (proxy from worker)
GET    /api/agents/:id/active          — Get active execution
GET    /api/agents/:id/executions      — List executions
POST   /api/agents/:id/message         — Send a durable message; choose deliveryMode for steer/follow-up
POST   /api/agents/:id/delivery-suggestion — Suggest steer or follow-up for a draft while the agent works
POST   /api/agents/:id/steer           — Deprecated compatibility route for a steering message
POST   /api/agents/:id/follow-up       — Deprecated compatibility route for a follow-up message
POST   /api/agents/:id/messages/:messageId/edit — Edit the caller's latest message (see "Editing the latest message")
POST   /api/agents/:id/stop            — Stop active execution
POST   /api/agents/:id/abort-tool      — Abort the running tools; reports what was aborted, or that none is running
GET    /api/agents/:id/messages        — Page through the conversation history (newest first, opaque cursor)
GET    /api/agents/:id/messages/search — Search this conversation's full history (see below)
GET    /api/squads/:id/messages/search — Search the history of a squad's live and dormant agents (see below)
```

### Conversation history search

`GET /api/agents/:id/messages/search?q=<text>` searches one conversation's whole history, not just
what a client has loaded. It uses exactly the authorization of reading that conversation's messages
(`agents:read` in the agent's squad; owner only for private agents and Assistant conversations, even
against other administrators), so it never reveals a message the caller could not page to anyway, and
it never searches across conversations.

`GET /api/squads/:id/messages/search?q=<text>` searches the conversations of a squad's live and dormant
agents together, with the same parameters, matching and paging. Each result also has
`agent: { id, name, agentTypeId }`. It needs `agents:read` in that squad, the rule for reading any one of
those conversations, so a worker can search its own squad and no other. Terminated agents and subagents
are not included, nor are personal Assistant agents, which have no squad; an agent that has both a squad
and an owner is included only for that owner. A request without `in` gets the plain array of messages that
CLIs from before this contract expect, or a 422 with code `message_search_incomplete` when the search ran
out of time, which an array cannot say.

There is one implementation of message search (`apps/core/src/services/agent/message-search.ts`). The web
chat's history search and `ficus agent search` call the first endpoint, `ficus squad search-messages` the
second, and the `search` filter of `GET /api/agents/:id/messages` (`ficus agent messages --search`,
`ficus agent worker-log --search`) uses the same matching rule, so they cannot drift apart.

- A match is a case-insensitive, literal substring: `%`, `_` and `\` in the query match themselves.
  `q` is trimmed, limited to 200 characters and may not contain control characters other than tab and
  line breaks (a NUL is a 400).
- `in` chooses where to look. `text` (the default, and what the web chat uses) is the visible message
  text (`messages.content`): what people wrote and the agent's reply text. The chat view collapses tool
  calls, so a jump could not show a match inside one. `tools` is every tool call's name, arguments and
  result (`tool_use` blocks in `metadata.content`). `all` is both. Thinking is never searched. Tool
  arguments are stored as JSON text, so they also match the query in its JSON-escaped form: `-m "fix"`
  finds `git commit -m "fix"`, which is stored as `-m \"fix\"`.
- `role` (`human` or `assistant`), `before` and `after` (ISO timestamps) filter the messages.
- Results are newest first, 20 per page by default and at most 50, with a `nextCursor` bound to the
  agent or squad, query, scope and filters. A page that ran out of time (see
  [Search limits](#search-limits)) also has `searchedBackTo`: only messages from that time on have been
  searched, so an empty page does not mean there is no match. `nextCursor` continues from there.
- Each result carries the message `id`, `createdAt`, `role`, the recorded `sender` or delivery `source`,
  `match` (`{ field: 'text' }`, or `tool_name`, `tool_args` or `tool_result` with the `toolName` and
  `toolCallId`), a short single-line `snippet` of the matching field with highlight ranges, and
  `newerCount`: how many messages in the whole conversation are newer. The web chat uses it to load
  enough history to reach the message; the CLI uses it as the list offset for `--context`.
- On `GET /api/agents/:id/messages`, `search` follows the same limits as `q` and takes the same `in`
  (default `text`). `totalCount` on the first page counts the messages matching every active filter
  (role, time range, search), not the whole conversation; `count=false` skips that query (it is then
  0, as on later pages).
- Every search logs its duration, scope and result count (never the query text) under
  `message-search`, so slow tool searches show up.

There is no dedicated index, and no migration. Text matching scans the agents' rows through the
`(agent_id, created_at)` index, in slices of time (below); tool matching is a jsonpath filter
(`metadata @? '$.content[*] ? (@.type == "tool_use").toolCall ? (@.args like_regex "…" flag "iq" …)'`)
over the same rows. Measured on PostgreSQL 18 with 225,000 synthetic messages (513 MB), searching one
25,000-message conversation whose tool text averages 2.2 KB per assistant message (about 2.7 times the
volume of a real manager history of 23,000 messages), for a query with no match (a full scan, the worst
case), warm cache:

| Approach                                               | Time       |
| ------------------------------------------------------ | ---------- |
| Text only (`content ILIKE`)                            | 92 ms      |
| Tools by `jsonb_array_elements` and `ILIKE`            | 1,093 ms   |
| Tools by a flattened tool-text column, no index        | 740 ms     |
| Tools by jsonpath `like_regex` (chosen)                | 433–455 ms |
| Tools by a flattened column with a `pg_trgm` GIN index | 1.5–5 ms   |

The trigram index is about 100 to 300 times faster to query but was rejected for now: on that sample it was
276 MB for 322 MB of tool text, took about five minutes to build, needs a backfill of every message, a
column kept in step with every metadata write, and a `pg_trgm` extension migration, and it made updates
of a message's tool text about 20 times slower (13.5 s against 0.6 s for 2,000 rows). Messages are
rewritten repeatedly while an agent streams tool calls, so that cost lands on the hottest write path,
while search is an occasional, interactive read. If conversations grow to where a tool search takes
more than a couple of seconds (the `message-search` log lines show it), a trigram index over a
flattened tool-text column is the next step.

#### Search limits

An unindexed search costs a database CPU and a server connection for as long as it runs, so both are
bounded (`message-search.ts`, `message-search-limit.ts`):

- **Each statement is short.** A search lists the timestamps in its range from the index, cuts them into
  slices of about 5,000 messages and scans one slice per statement, newest first, until the page is full.
  Each statement is its own transaction with a 2 second `statement_timeout` and no parallel workers, and
  the connection goes back to the pool between statements. A slice that times out is retried in smaller
  ones.
- **Each search is short.** After 5 seconds it answers with what it found and `searchedBackTo`. If the
  database could not finish even one slice in that time, the answer is a 503 with code
  `message_search_timeout` and `Retry-After`.
- **A list with `search` is bounded too**, more simply. The page and its count each match the whole
  conversation in one statement, so each gets 5 seconds instead of 2, again without parallel workers. There
  is no cursor to continue from: past that the answer is the same 503, and a shorter time range (`before`,
  `after`) or the search endpoint is the way on. Listing without `search` is unchanged.
- **Few searches run at once**, counted over both endpoints and the list's `search` filter: one per agent
  or system token, two for all of them together, and three per person. People are counted apart from
  agents, so agents searching never make a person's search wait for a turn. Up to four more searches of an
  identity wait in line for up to 10 seconds, holding no connection. Beyond that the answer is a 429 with
  code `message_search_busy` and `Retry-After`. The counts are kept in the API process.

Measured with 275,600 synthetic messages (532 MB) of 2,507 agents in one squad, PostgreSQL 18 behind
PgBouncer with its default 4 + 2 server connections. A person's page made three ordinary reads every 250 ms
while agents searched one 25,000-message conversation for a string that is not there:

| Searches in parallel | Database CPUs | Page read p95 before | Page read p95 with the limits |
| -------------------- | ------------- | -------------------- | ----------------------------- |
| none                 | 4             | 63 ms                | 43 ms                         |
| 12, from 4 agents    | 4             | 1,044 ms             | 91 ms                         |
| 30, from 6 agents    | 4             | 3,565 ms             | 50 ms                         |
| none                 | 1             | 48 ms                | 72 ms                         |
| 12, from 4 agents    | 1             | 4,267 ms             | 132 ms                        |
| 30, from 6 agents    | 1             | 9,089 ms             | 128 ms                        |

What ran out was database CPU and the pooler's server connections; the API process stayed under 20% of a
CPU with little event loop delay. On the same data a squad search that finds nothing took about 4.6 s for
`tools`, 5.9 s for `all` (so two pages) and 3.1 s for `text`, in about 56 statements. A term found in the newest
slice took about 0.25 s, most of it listing the timestamps.

The web chat view opens the search from a button in the composer controls (in the options sheet on
phones; in the chat header when the chat has no composer) or with Cmd/Ctrl+Shift+F (Cmd/Ctrl+F stays
the browser's, or Ficus Desktop's, find in page). Choosing a result loads older history in larger pages
(up to 500 messages per request), then scrolls to and highlights the message. Because the transcript
is not virtualized, a jump reaches at most 5,000 messages back; beyond that the result says it is too
far back. `apps/web/scripts/check-history-search-placement.ts` checks the button's placement in
Chromium (desktop and phone widths, with and without a composer).

From the CLI (and so from agents, which use the CLI rather than a dedicated tool):

- `ficus agent search <id> <query> [--in all|text|tools] [--role human|assistant] [--before <ts>] [--after <ts>] [--context <n>] [--limit <n>] [--cursor <c>]`
  searches message text and tool calls by default (`--in all`). Each hit is one line: message id,
  timestamp, who wrote it (with the sender's name or delivery source) and, for a tool hit, the tool and
  whether the match is in its `args`, `result` or name (`call`), then the snippet. A last line gives the
  `--cursor` for the next page. `--context <n>` (up to 20) prints the n messages before and after each
  hit in conversation order, fetched from the list endpoint at the hit's `newerCount` offset; it
  tolerates up to 10 messages arriving between the search and that request, and otherwise says the
  context is unavailable rather than showing a shortened window. Put `--` before a query that starts
  with a dash (`ficus agent search <id> -- --force`). `--json` prints the full
  results (with `context.before` and `context.after` when asked).
- `ficus squad search-messages <squad-id> <query>` (alias `grep`) takes the same `--in`, `--role`,
  `--before`, `--after`, `--limit` and `--cursor`, and adds the agent's name and short id to each line. Use
  it instead of looping over agents. `--raw` or `--json` prints the full response.
- `ficus agent messages <id> --search <text>` keeps its output (full messages; with `--raw`, the
  metadata including `metadata.sender`) and its `--role`, `--before` and `--after` filters, so
  `--role human --search <text>` still finds who sent a message. It searches the message text unless
  `--in tools` or `--in all` is given, and reports how many messages match.
- `ficus agent worker-log <id> --search <text>` searches text and tool calls, since it shows tool calls,
  and skips the count it never shows.

## Chat file attachments

Direct agent chats can upload ordinary files into the agent's tool-visible private workspace. Ficus generates references in the exact form `@/private/chat-attachments/<uuid>/<safe-name>`; these references remain editable message text and are never silently re-appended after deletion.

The private copy is available to the agent's filesystem tools and may subsequently be changed by the agent. Chat-history downloads instead serve the immutable originally uploaded bytes through an authenticated agent route. A descendant may use and download an ancestor's attachment only while both still resolve to the same sandbox. The reverse direction, siblings, and co-located system-manager agents do not receive logical API access merely because the underlying `/private` directory is physically shared. A changed sandbox binding returns a conflict rather than copying an old attachment into a new private workspace.

This feature does not provide rich document previews, directory uploads, or physical isolation between agents that intentionally share a sandbox.
