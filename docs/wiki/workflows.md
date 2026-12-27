# Workflows, flows, and squads

For user and agent authoring instructions, complete YAML examples, and the field reference, see [Build a workflow](../../apps/docs/src/content/docs/reference/workflow-definition.mdx) in the public documentation. This wiki page covers runtime behavior and repository integration.

GitHub account setup, account selection, and credential lifecycle are described in [GitHub integrations](github-integrations.md).

A squad defines a purpose, shared workspace, permissions, integrations, and optional persistent members. A workflow defines how one work stream gets done. The Engineering squad preset is a domain preset; it does not require architect, engineer, and reviewer agents. You can use Solo for a small change, Planned Coding for a larger change, and a custom research or editorial process in the same squad.

## Choose a starting point

Use the squad manager conversation and the `setup-workflows` skill to describe recurring work, cost preferences, approval needs, and delivery expectations. The manager can configure a default and alternatives without creating workers. Squad settings also expose these choices. Manage reusable definitions in **Administration → Workflows**, with search, previews, and an edit modal. Squad settings select workflows and usage guidance; they do not edit the shared definitions. New squads created through the UI start with **Solo** unless their selected squad preset specifies a default (Engineering selects **Solo Coding**). Solo uses one general-purpose worker without delegation. Every new stream resolves its explicit source, then the saved squad default, and finally Solo. Squad presets are copied once at creation. The upgrade snapshots defaults for older squads so they no longer inherit live preset changes. Invalid or disabled defaults produce a setup error, not an unstyled stream.

```sh
ficus workflow list
ficus workflow get solo
ficus workstream create "Investigate the issue" --squad SQUAD_ID --workflow solo
ficus workstream create "Build the feature" --squad SQUAD_ID --workflow engineering
```

A squad's `metadata.workflow` is its default source for new streams. `metadata.workflowSetup` contains human-readable selection guidance and alternatives. The manager uses that guidance; it is not an automatic classifier.

The upgrade preserves existing activated flows. It converts supported pre-flow assignments into workflow attempts without replaying old work. If attribution or an existing gate makes the import ambiguous, the owner gets a hold to inspect the retained work and decide how to proceed. Clearing the hold cannot replay a disputed assignment. Use a workflow transition or authorized revision for changes; manual assignment is no longer available.

## Reading current actors from a work stream response

Work stream list, detail, and mutation responses include `routing`. A client
can read current actors without fetching the full workflow history per row:

```typescript
routing: null | {
  version: number;
  waitIds: string[];
  attempts: Array<{
    attemptId: number;
    stepId: string;
    actor: 'agent' | 'human' | 'system';
    agentId: string | null;
    state: 'actionable' | 'waiting' | 'queued' | 'paused' | 'unbound';
    waitIds: string[];
  }>;
  delivery: null | {
    attemptId: number;
    stepId: string;
    agentId: string;
    version: number;
    state: 'actionable' | 'waiting' | 'queued' | 'paused' | 'external';
    waitIds: string[];
  };
}
```

- `routing: null` means no activated flow. An activated terminal flow has no
  current attempts or delivery participant. Absence of the field means the
  server predates this wire contract; for display only, clients can fall back
  to the older `assigneeAgentId: string | null` field.
- `attempts` lists current steps in workflow attempt order, including parallel
  steps and steps requiring a person. `agentId` is a binding, not an idle or
  presence check; a waiting or paused step keeps its binding. The top-level
  `waitIds` are whole-stream holds. Each attempt includes its own and any
  whole-stream hold IDs. Match these IDs to `openWaits` for details.
- `delivery` exists only on completion-ready flows with a bound delivery
  participant. It names the finishing obligation, not a running attempt.
  `external` means the flow is waiting on the linked pull request, not that a
  participant should act or that any merge is authorized. `version` is the flow
  version to refresh before making versioned commands. `actionable` means the
  workflow has no relevant hold in this snapshot; it is not an authorization,
  live provider readiness proof, or sandbox, slot or execution reservation.
- `ownerAgentId` and `agentIds` still mean the stable owner and crew. Neither
  means an actor can take the next step. New clients should render `routing`
  when present even if `assigneeAgentId` is also present. Older clients can
  continue reading `assigneeAgentId`; it does not describe all parallel work. The
  compatibility field picks the first bound attempt without a relevant wait,
  in workflow attempt order. It is `null` when there is no such actor or the
  underlying run is paused by a workflow limit. For delivery and terminal
  history it preserves the observed primary, including `null`, for that pass;
  it never names a delivery participant by inference from that history. It is
  read-only and does not grant access or authorize a wake. A PATCH containing
  `assigneeAgentId`, including `null`, returns HTTP 409 without applying any
  part of the patch. Use a workflow transition or revision instead of the
  retired CLI `handoff`, `--assign`, and `--unassign` commands.

Needs You wait actions are a separate contract. Their existing `assigneeAgentId`,
`assigneeName`, and `assigneeAgentTypeId` describe who asked, not who can act.
An attempt-scoped wait names the bound attempt agent or its recorded creator.
A whole-stream wait names the creator, otherwise the only runnable worker if
there is exactly one, ignoring the wait being displayed. Unknown requester ID
and name are `null`; an unknown type is omitted.

## Disputed legacy assignments and retry budgets

If an older assignment or retry could not be attributed safely, the owner
sees a workflow-owned wait. Clearing the wait or restarting a process does not
resume the old work. Its retained receipts, counters and history stay intact.
A flow manager can explicitly retire one disputed running attempt with a
versioned `revise` command: set `active: restart` and
`retireLegacyImport: true`, name the attempt, and explain the replacement in
`reason`. This starts a different attempt, not a replay of the original. The
accepted command records the decision. A whole-stream hold can be retired
this way only if there is exactly one active attempt. If the scope cannot be
isolated, or there is no running attempt to replace, cancel the held stream
and plan any replacement work explicitly; do not infer a retry target.

## Visual and conversational editing

Open **Administration → Workflows**, then create, edit, or duplicate a workflow. Describe the flow you want or the changes you need in the conversation. The interactive graph is the main editor, with the assistant alongside it. Manual changes, selection, and preset details are included in the next assistant message. Both editors share Undo/Redo history. The graph represents steps, with the participant shown inside each agent step. Drag step cards to arrange the canvas; drag an outcome handle to a destination card to rewire it, or click both handles. Select a node or connection to open its inspector. The inspector shows only that selection; **Flow settings** opens workflow configuration. Selecting an arrow highlights it, and **Delete** or **Backspace** removes that connection rather than its source step. A selected parallel branch can be removed independently of its siblings. Warnings float inside the canvas. Card positions and zoom stay unchanged through deletion; **Auto arrange** explicitly resets the layout. Canvas positions are local to the editor; connections are saved in the definition. Add an agent step, human approval, or decision step, connect an outcome by selecting its destination on the graph, and configure branches, return paths, participant settings, session reuse, prompts, and results in the inspector. Flow settings contain limits, completion policy, and integration-event subscriptions. The complete JSON definition remains available for advanced editing.

The assistant is the main editing surface. Brainstorm before making changes, describe a whole process, or ask about the selected step. Realtime supports typed messages and voice. Connection failures retry in the same conversation and offer Reconnect; they do not switch to a different assistant or enable the microphone. When Realtime is disabled, the user assistant handles text. The first delegated request starts that assistant; merely opening the editor does not start workers or a manager. The backend assistant has access only to the conversation's draft tools.

Valid assistant edits apply directly to the draft — there is no separate Apply step. The graph's own **Undo**/**Redo** buttons cover both assistant and manual changes, sharing one history; the assistant can also undo or redo through the same tool call (`edit` with `historyAction`), which uses that exact history rather than rewriting an earlier document. Edits based on an earlier revision cannot overwrite a newer edit. A pending edit must be acknowledged by the page before another is accepted, so voice and fallback text use the same revision boundaries. Save validates and publishes the preset separately. Running work streams retain their original snapshots.

## Presets and ad hoc flows

A saved preset has an ID, visibility scope, revision, and definition. Scopes are instance, squad, or private user. Presets participate in configuration synchronization and explicit overrides. Editing a preset does not rewrite a running stream: creation resolves a durable snapshot of the definition and participant settings.

An inline source contains `{ kind: inline, definition: ... }`. It is durable within its stream but does not add a catalog preset. Managers can author one for a single job, inspect it with `ficus workflow resolve --content '<JSON source>' --squad SQUAD_ID`, then use `ficus workstream create "Title" --squad SQUAD_ID --flow-content '<JSON source>'`. For longer JSON/YAML, prefer `--stdin` on resolve and `--flow-stdin` on create with quoted heredocs; no temporary file is required. Saved presets can also be customized at creation. The web and mobile interfaces support selecting presets and supplying inline definitions; web includes structured editing and a graph preview.

```sh
ficus workflow create --content '<JSON preset>'
ficus workflow update PRESET_ID --content '<JSON preset>' --revision REVISION_FROM_GET
ficus workflow export PRESET_ID
ficus workflow schema human-approval   # step kinds and their fields, generated from the schema
ficus workflow template-diff PRESET_ID
ficus workflow revert-preview PRESET_ID [--path PATH ...]
ficus workflow revert PRESET_ID --revision REVISION_FROM_GET [--path PATH ...] [--accept-squad-impact]
ficus workflow disable PRESET_ID --revision REVISION_FROM_GET
```

### Edits to shared presets and code updates

Shipped presets come from `config/workflows/*.yaml`, and `WorkflowSync` applies changes to them on every Core start. A shared preset can also be edited in the web editor or through the API. Those local edits and later code updates are merged part by part (`apps/core/src/services/workflows/template-merge.ts`):

- Each row keeps the code template it was last reconciled with (`yamlTemplate`). On the next start that template is the base of a three-way merge between the local row and the new YAML.
- The merge compares objects key by key, steps by step ID (with the step order kept separately) and participants by participant ID. Other arrays, such as `subscriptions`, are compared whole.
- A part changed only in code takes the code value; a part changed only locally keeps the local value. So a tier change on one participant no longer stops renamed steps or new instructions from arriving.
- A part changed on both sides keeps the local value. The sync logs it as a conflict, and it shows as a difference from the code template. A part both sides added under the same ID (for example a new step `qa`) with different content keeps the local part whole, with one conflict at its path; fields from the code version are not mixed into it.
- When the merged result is not a valid workflow, the definition update is held back (the local definition is kept unchanged) and the sync logs why.
- When the update would rename or remove a step or participant that a squad's saved default workflow, recorded workflow choices or integration triggers customize by ID, the definition update is held back (the current definition is kept) and the sync logs the affected squads. Applying it would make those squads' stream creation fail with errors such as `Unknown step 'execute'`. Squad metadata is validated against the current preset (`validateSquadWorkflows`), so a squad cannot adopt the new IDs while the update is held back. Resolve it in one of two orders: remove or adjust the affected customizations first and then wait for the next sync (or restore now), or restore with `acknowledgeSquadImpact` and then update the squads to the new IDs.
- A held-back update is not lost. `yamlTemplate` moves to the new template (so the diff and restore use the code version), and `yamlTemplateHold` keeps the merge base: the new template's description with the old definition, plus `heldAt` (`apps/core/src/services/workflows/template-hold.ts`). Every later sync retries the merge from that base. Once nothing blocks it, the update applies through the normal merge and the hold is cleared. Until then, a later code change to a held part replaces it rather than counting as a local edit, and local edits still win. A restore moves the base forward for the restored parts, and a restore that leaves no held part (or a full restore) clears the hold.

`yamlFieldOverrides` still lists the top-level fields (`description`, `definition`) that differ from the template. `GET /api/workflows/:id/template-diff` also returns `revision` and `differences`: one entry per differing part, with its `path` (for example `definition/participants/engineer/tier` or `definition/steps/implement/instructions`), a readable `label`, and the `current` and `template` values. A missing value means only one side has that part. `heldBack` is null unless a definition update is held back; then it gives `heldAt`, `blockedBy` (`squad-customizations`, `invalid-workflow`, or null when nothing blocks it any more and it applies on the next sync), `invalidReason`, `affectedSquads` and `hiddenSquadCount` (rechecked against the squads as they are now, with the same visibility rule as the restore preview) and `parts`, the definition parts the update would change. Catalog entries carry `templateHeldBack`. `ficus workflow template-diff` prints the same as text, or the full response with `--json`.

`POST /api/workflows/:id/revert` takes `{ revision, paths?, acknowledgeSquadImpact? }`. Without `paths` it restores the whole preset; with `paths` (from `differences`) it restores only those parts, and refuses when the result would not be a valid workflow (restoring a renamed step usually needs its participant, entry and outcomes too). It refuses with `409` and code `WORKFLOW_RESTORE_BREAKS_SQUADS` when the restore would break saved squad customizations, unless `acknowledgeSquadImpact` is true. `POST /api/workflows/:id/revert/preview` takes `{ paths? }` and reports `affectedSquads` and `hiddenSquadCount` without changing anything. Both need `workflows:update` on the preset, so agents still cannot restore instance-scope presets. Affected squads are named only to callers who can read them; others are counted.

The web catalog (**Administration → Workflows**) marks such presets **Differs from code template**, and **Code update held back** when an update is held; the comparison then names the blocking squads and their unknown step or participant IDs. **Compare with code template** lists each differing part with both values, and people with update permission can **Restore selected** or **Restore everything**. A warning names the affected squads before a restore that would break them. The editor shows the same list, without restore controls.

Rows that were frozen before this merge existed already have the latest template stored as their base, so their stale parts count as local edits and stay. Review them with the template diff and restore them; nothing is discarded automatically.

## Structured CLI input

Choose **one** explicit source. Prefer single-quoted `--content` JSON for short
payloads and a quoted heredoc or pipe for longer JSON/YAML. YAML is a shell
string, not a native shell object; quote it rather than letting the shell expand
it. Do not create a temporary file just to pass a payload.

| Commands                                                           | Inline                         | Stdin          | Optional saved file              |
| ------------------------------------------------------------------ | ------------------------------ | -------------- | -------------------------------- |
| `workflow create`, `workflow update ID`, `workflow resolve`        | `--content '<JSON/YAML>'`      | `--stdin`      | positional file or `--file FILE` |
| `workstream advance ID`                                            | `--content '<JSON/YAML>'`      | `--stdin`      | `--file FILE`                    |
| `workstream create TITLE`, `schedule create`, `schedule update ID` | `--flow-content '<JSON/YAML>'` | `--flow-stdin` | `--flow FILE`                    |

Creation/scheduling also accept `--workflow ID` instead of a structured source;
omitting all workflow selectors preserves inheritance (or leaves an update's
workflow unchanged). `resolve` accepts a source envelope; workstream/schedule
inputs additionally accept a raw definition. Create/update presets use an envelope
with `id` and `definition`, not a source. Update still requires the inspected
`--revision`; advance still requires the inspected version/attempt and unchanged
retry `--request-id`. Inside an agent's `bash` or `squad_bash` call the request ID
defaults to one derived from that tool call and the full command, so re-running
the same command in the same call is the same request (see "Exactly-once
creating tools" in `restart-recovery.md`). `--json` only controls output.

```bash
ficus workflow resolve --squad SQUAD_ID --content '{"kind":"preset","id":"solo"}'
ficus workflow resolve --squad SQUAD_ID --stdin <<'FICUS_FLOW'
kind: preset
id: solo
customizations:
  - op: set-name
    name: Daily audit
FICUS_FLOW

printf '%s\n' '{"kind":"preset","id":"solo"}' | ficus schedule update SCHEDULE_ID --flow-stdin
```

All sources are bounded to 1 MiB of UTF-8 and must contain one JSON/YAML object.
Empty input, conflicting/repeated sources, duplicate or non-string mapping keys,
unsupported tags/fields, malformed documents, cyclic aliases, and excessive
nesting/alias expansion fail locally without sending an API request. Parsing is
bounded to 100 levels, 100,000 expanded values, and an alias expansion factor of 100. Diagnostics omit source values. `--stdin`/`--flow-stdin` require a pipe or
redirection and reject interactive terminals rather than waiting for typing.
File arguments are always filenames, including `-`; stdin is never selected
implicitly. Saved files remain useful for reusable or large authored definitions
within the same bounds.

## Participants, steps, and handoffs

The Inspector, Participants, and Settings header toggles open their respective panels; clicking the active toggle closes it. Selecting a card or arrow switches to its inspector. Participants lists usage counts and the affected steps. Make separate copies shared agent configuration for one step without changing other assignments. Step display names are independent of their stable connection IDs; the inspector keeps ID editing under Advanced. A step’s Agent work / Human approval / Decision switch chooses whether an agent acts, a person approves, or a decision model routes the work (see [Decision steps](#decision-steps)). Agent steps select a participant; human approvals select an approver. The default is **Assigned reviewers** (`assigned-reviewers`): a human with `workstreams:review` in the squad who is listed in the work stream’s `assignedReviewerIds`. If nobody is assigned, any reviewer is allowed; if none of the assigned reviewers is still active, an admin or the stream's owner with squad review permission can decide instead (see [Assigning reviewers](#assigning-reviewers)). **Any reviewer** (`reviewers`) allows anyone with that review permission, regardless of assignment. Any one assigned reviewer can decide. Work-stream editors can assign eligible users before or during an approval; an empty assignment allows any human with review permission. Assigning reviewers requires `workstreams:update`; reviewing alone does not permit self-assignment. Squad settings permissions do not authorize workflow reviews. Instructions, expected results, and outcomes belong to each step. Agent type, model tier override, and session policy belong to the participant; its editor lists every step affected by a change. Participants name the agent roles needed by the process. Agent participants choose an agent type, optional model tier overrides, and session reuse policy. Two participants can use the same agent type. With reuse enabled, sequential steps on the same track reuse the participant’s session and context. Parallel branches have separate sessions; after a join, work continues in the main track’s session with the branch results handed back. Fresh-per-attempt starts a new session each time a step runs, including revisions. Both policies receive the same activation handoff with step instructions, expected output, up to eight recent recorded results/feedback entries, and open return requests. Reuse additionally retains that session’s conversation history. Workers are created only when their steps become active, including when a parallel branch receives capacity. Saving a preset, configuring a squad, waiting in the queue, and future steps create no workers.

A participant can keep `agentTypeId: engineer` while selecting `tier: deep` or `tier: exhaustive`. The editor lists enabled tiers configured on the instance. With no tier override, the agent type’s model settings apply. The workflow saves the tier choice and resolves its current model chain when each execution starts. Tier edits affect queued work and the next execution of a reused participant, while an execution already running keeps its resolved chain. Missing or disabled selected tiers block execution instead of silently falling back. A model or tier override set on the worker agent itself (from its Agent info tab, `PATCH /api/agents/:id` or `ficus agent model`) wins over the participant's tier.

Steps define instructions, expected output, outcomes, and whether they are required. Outcomes can move to another step, fork parallel branches, or reach delivery. Routing policies govern explicit returns and tracked delegation. Agents advance using the current run version and attempt ID; stale commands fail rather than silently advancing a different attempt.

Tracked delegation (`action: delegate`) adds a `delegation-N` step and participant whose result returns to the requesting step; `limits.maxDelegations` caps it across the whole flow. An optional `routing.delegates` allow-list restricts it: each entry names an `agentTypeId` and, optionally, `tiers`, the tier overrides a delegation may request (without `tiers`, no override is allowed). A delegation outside the list is rejected with an error that names the permitted delegates. Without the list, any worker agent type and tier is allowed, as before. Each assignment tells the worker when to delegate (after about three failed attempts at the same problem, or before asking the owner a technical question a delegate could answer), how to brief (the failure, what was tried and the evidence; diagnose and recommend without editing files, since the delegate shares the worktree), and that the requester stays responsible for the result. The delegate's own assignment says it advises the requesting step and returns findings as evidence. Because the requester completes after the delegate, the delegate never becomes the delivery participant. Each delegation runs once: the requester's `delegation-N` outcome stays for history but completing it again, or returning to that step, is refused, so the budget bounds every delegate run. In an adaptive flow, a worker without flow-management permission cannot remove the allow-list or widen it.

### Decision steps

A decision step (`kind: decision`) routes work without an agent or a person. When the run reaches it, the worker asks the decision models configured for **Workflow decisions** (Settings → Decision Providers) typed questions about the work so far, and follows an outcome automatically. Models answer with probabilities, options, or levels, never free text.

```yaml
- id: triage
  kind: decision
  instructions: Decide whether the change can ship without a human review.
  input: [title, description, incoming-results] # also: handoff
  questions:
    ready: { type: yesno, instructions: The change is complete and its tests pass. }
    risk:
      type: score
      instructions: How risky is the change to production?
      levels: [{ label: Low }, { label: Medium }, { label: High }]
    area:
      type: choice
      instructions: Which part of the product does the change touch?
      options:
        billing: Payments, invoices or refunds.
        other: Anything else.
  routes: # checked in order; the first match wins
    - when: { type: score, question: risk, op: at-least, level: High }
      outcome: review
    - when: { type: choice, question: area, equals: billing, minConfidence: 0.7 }
      outcome: review
    - when: { type: yesno, question: ready, op: at-least, probability: 0.8 }
      outcome: ship
  otherwise: review # no route matched
  unavailable: review # no provider set up or answering in time, or a refusal
  outcomes:
    ship: { next: finish }
    review: { next: human-review }
```

- `input` chooses what the model sees, as data: the work stream `title`, `description`, the owner's `handoff`, and `incoming-results` (the results or feedback of the steps that handed off to this one).
- `questions` uses the decision-model question format: `yesno`, `choice` with `options`, or `score` with `levels` (lowest first).
- A route's `when` tests one answer: a yes/no probability `at-least`/`at-most` a threshold from 0 to 1, a choice that `equals` an option (optionally with `minConfidence`), or a score whose level is `at-least`/`at-most` a level. `question` names the question it reads; a step that asks only one question may omit it (the editor always writes it).
- Every route, `otherwise`, and `unavailable` outcome must be declared in `outcomes`. A decision step has no participant or expected output, and it cannot be the target of a `returnTo`.
- Saving a preset, resolving a source, creating a work stream, or editing a draft in the Assistant with decision steps while no decision model is set up for Workflow decisions returns a `warnings` entry naming the steps, so whoever saves it can tell the user.
- When `otherwise` or `unavailable` is omitted, the step waits for a person instead of guessing: it opens the same decision wait as a human approval, and any reviewer chooses an outcome from the review controls (or `ficus workstream advance` as a user). The step's instructions and the model's answers are shown with it.

Each decision is recorded on its attempt (`state.attempts[].decision`: status, answers, matched route, provider, model, and latency) and as the attempt's result, which the next step receives with the result decided on. Its transition receipt uses the actor `workflow:decision-model` and a request ID derived from the attempt, so a retry or restart never advances it twice. A deliverable flow that a decision finishes completes on its own.

A return records feedback and where work must resume. Earlier reviews remain in history; Ficus does not automatically invalidate every downstream check. Request re-review explicitly when the changes need it. Parallel branches have independent attempts and sessions, but share the stream workspace, so agents must coordinate file ownership. Convergence is inferred from forward connections: the first shared destination waits for its active branches and runs once. Its card shows a small wait indicator; there is no separate join card. A second output connection creates parallel branches, while removing all but one restores an ordinary handoff. Tracks with no shared step run separately until Delivery. Internally `join` stores the inferred boundary for durable execution. A concurrency limit queues branch starts without creating their agents early.

An assignment does not restate what the receiving session already has. When a `reuse-within-stream` agent is assigned again (after Changes requested, a rework return, or any later step for the same participant), its message omits the work stream description, the owner's handoff and the standing guidance if they are unchanged since that agent's last assignment. It points to `ficus workstream get` instead. Each attempt records a digest of the brief it relied on and the agent's session-reset count (`state.attempts[].briefContext`), so a changed description or handoff, a session reset, a restart or a fresh-per-attempt session gets the full brief again. A rework request appears once, not also as an incoming result.

```sh
ficus workstream flow STREAM_ID
ficus workstream advance STREAM_ID --content '{"expectedVersion":1,"attemptId":1,"action":"complete","outcome":"completed","evidence":"Tests passed"}' --request-id REQUEST_UUID
```

Commands can complete, return, delegate, request completion-ready rework, or revise according to the flow and caller's permission. Retrying the same command uses the same request ID. Do not use legacy assignee/status edits to bypass a flow.

### Human review decision briefs

Agent-produced completions and authorized explicit returns whose effective route enters human approval require a structured `decisionBrief`, separate from `evidence` or return `feedback`. It says what the person is approving, why, the risks, any limits on approval and, on a later round of the same gate, what changed. Gate instructions describe the kind of gate; managers do not rewrite them each round. Non-agent arrivals preserve routing and show a same-lineage carried brief read-only or an explicit missing-brief notice. See [Human decision briefs and queued reviews](workflow-decision-briefs.md) for fields, limits, prose validation, provenance, history and errors.

While a gate is open, the reviewer can chat with the agent that produced the work from the review screen, and that agent can refine its completed attempt in place with `action: amend` (a new result revision of the same attempt; the gate stays open and it is not a review round). Decisions record the revision they were made on and are refused with **This was revised since you opened it. Review the latest revision.** when the screen is behind. **Request changes** remains the path for bigger rework. See [Chatting with the producing agent and amending](workflow-decision-briefs.md#chatting-with-the-producing-agent-and-amending-while-a-gate-is-open).

Blocked human gates remain readable but are not actionable reviews in Feed Needs you. Shared status names the applicable blocker with **Review queued**; sibling-attempt waits do not block an otherwise actionable gate. Clearing blockers restores the same gate without rewriting it.

### Keep outcomes live; restart only for fresh context

An authorized manager can use `action: revise`, customization `operations`, `reason`, and `active: keep` to add, change, or remove outcomes on running work without resetting its conversation. Each affected kept running attempt, including parallel branches sharing the changed step, receives the revised outcome map. Completion at the new `expectedVersion` uses those routes; removed outcomes and old versions fail. Limited adaptive workers may revise permitted future work, but changing live outcomes requires flow-management permission.

Keep preserves the attempt ID, **initial instructions and expected output**, all other step fields, participant/agent snapshots, session binding, branch, incoming evidence, returns, and waits. Revised instructions and participant settings apply to future attempts, not the old brief. Existing human gates, joins, return destinations, limits, and delivery requirements still apply; outcome changes do not approve a gate, clear a blocker, or authorize merge/deploy.

Flow inspection exposes `activeOutcomes` (attempt ID, agent ID, binding version, routes) separately from the original `state.attempts[].step` snapshot. An affected attempt records `effectiveOutcomes: {version, outcomes}`; revision history records `affectedAttemptIds` and the immutable Core acceptance receipt `outcomeUpdates` alongside the definition, version, and reason. The receipt freezes agent identities at acceptance, including `agentId: null` for an unbound queued attempt; later admission changes live inspection, not the historical receipt. Completed/canceled snapshots are never retroactively changed. The revision response's `outcomeUpdates` identifies affected running attempts and agents and remains stable on request-ID retries, even after later revisions. Record scope in the stream description first, then steer every affected active agent with the new version/outcomes. Do not automatically dispatch new workers or fabricate approval to fit an old outcome.

Use `active: restart` only when a fresh context is intended: it cancels the selected attempt, creates a new snapshot/attempt, and starts a **fresh session even for reuse-within-stream**. Old attempt tokens fail, and superseded attempt-scoped waits are retired. Other kept branches retain their sessions (and receive any affected outcome changes). Restart behavior and explicit session policies are unchanged.

### Attempt limits and Raise limit

Attempts are unlimited by default, and that is the recommended setting: attempt limits are usually unnecessary blockers. If a workflow sets `limits.maxStepAttempts`, prefer a generous value. When a step uses its last attempt, the flow pauses (`state.status: paused`, `pauseReason.type: attempt-limit`, no active attempt) and keeps the held start and any open return request. The stream presents as **Blocked** on a person, with a whole-stream wait (`workflowAttemptLimit: true`) that says which step stopped and how to continue. It is not the Resume-only stream pause.

Unblock it in one step with **Raise limit** on the Action Center card, the work stream page or the Farm: choose a higher limit or **Remove limit**. Agents use `ficus workstream raise-limit STREAM --max-step-attempts N` (or `--remove`), or the advance command `{"action":"raise-limit","expectedVersion":N,"maxStepAttempts":N}` with `null` to remove it. Ficus clears the wait, starts the held attempt and records the change, with who made it, in the revision history and the transition log. Allowed: people with review permission on the stream (an assigned reviewer when reviewers are assigned) or flow management permission, the stream's owner agent, the squad manager agent and other agents with flow management permission. The agent that ran the paused step cannot raise its own limit. Generic `unblock` and `resolve-input` refuse this wait and point here.

A `revise` command may also change limits; with no attempt active, omit `attemptId` or send `null`. A stale attempt ID fails with a message naming the active attempt, or saying that none is active.

Every step must stay reachable from the entry. To route an outcome away from a step that is no longer needed, change the outcome and remove that step in the same revision (`update-step` or `put-step` plus `remove-step`); the whole result is validated once. A step that is active, queued (including the step held by an attempt-limit pause), or referenced by an open return or join cannot be removed yet, so rerouting away from it still needs a temporary edge to it.

## Questions and scoped waits

An ordinary agent question is nonblocking. With `blocking: true`, a question from a flow execution opens a wait on that exact attempt by default. An agent's manual `request-input` similarly targets its current attempt. A security reviewer waiting for a threat-model answer does not prevent QA from continuing, but the join remains held until security finishes.

A relevant open wait prevents advancement and automatic continuance nudges for that attempt. It does not forcibly interrupt the agent's current execution; the agent is instructed to end its turn and await input. Incoming answers can still be delivered. Integration notifications are retained behind unrelated waits and retried after resolution. At completion-ready, final delivery review allows code-host CI/review feedback through; the delivery participant can request [tracked rework](cli/workstream-commands.md#rework-after-delivery-becomes-ready) before making corrections. Answering resumes the same current attempt and is not step approval. Replacing an attempt retires its scoped waits; late answers remain in history and must not wake a replacement session. The attempt the delivery participant delivers from is completed once the flow is completion-ready, but it is not replaced: a question that agent asked from it (for example whether to merge) is still answered to it, and a blocking question it asks then holds the whole stream. A rework replaces that attempt like any other.

A personal or provider turn does not grant permission to deliver a workflow assignment alongside it. Pending assignment input keeps its own attempt or delivery-pass scope. It waits for that same obligation to become actionable and does not replay into a replacement. Separately accepted ordinary input can still be delivered on its own turn; a current wait-resolution notice can report the change without carrying blocked assignment work with it.

Use a whole-stream wait for shared blockers. The async question tool accepts `waitScope: stream`; a manual request accepts `--scope stream`. Human/operator manual requests default to whole-stream unless an attempt is selected explicitly.

```sh
ficus workstream request-input STREAM_ID -m "Confirm the threat model" --scope attempt --attempt ATTEMPT_ID
ficus workstream request-input STREAM_ID -m "Wait for the release freeze to end" --scope stream
ficus workstream unblock STREAM_ID --wait WAIT_ID -m "Use the published threat model"
```

Resolve questions through their question-answer interface. Dependency waits remain whole-stream and are system-resolved. Human-approval flow steps own their decision waits: use the flow's decision controls, not generic unblock. In the web app these controls sit at the top of the work stream detail, with the step's instructions, the handoff being reviewed, and the pull request. Each outcome shows where it sends the work. Decision notes are optional for outcomes that move work forward (`next` or `parallel`) and required for outcomes that send it back (`returnTo`), because they become the returned step's rework feedback; the server enforces this by transition shape, not outcome name. Agent steps still require evidence for every outcome. Final delivery approval offers **Approve and complete** and **Send back**, which requests tracked rework with your feedback. An open human-approval gate shows the stream as **In Review**, not Blocked. In parallel flows a human gate holds its branch while unrelated branches continue.

Automatic parking applies only when the whole stream is idle: either a whole-stream wait exists or all active attempts are waiting, and no crew execution is live. The full grace period runs from the latest of when the last runnable branch became blocked, when the stream was last admitted and when its last crew execution ended, so a stream admitted to handle an event past an old wait is not parked again mid-turn, and an agent that is working is never parked from under itself. The parking pass finds candidates from lock-free reads and locks only those, every stream row before any crew queue, so a stream that cannot park blocks no sends. Promotion then runs in its own transaction, after those queue locks are released. A single waiting branch does not park its runnable siblings.

A completion-ready stream that waits only for its pull request rests and parks the same way, with no wait open. That is a `reviewed-merge`, `auto-merge` or `pr-review` flow at completion-ready with its delivery pull request bound and the code host's delivery events reaching the stream (`apps/core/src/services/work-streams/pull-request-rest.ts`). Its grace runs from the latest of when the flow last changed (reaching completion-ready), when the stream was last admitted and when its last crew execution ended, and it is not parked while something recorded for it still asks for its agent, or while its delivery agent's last turn failed: an admitted stream shows that failure as `execution_failed`, and a newer turn that ends normally lets it park. The admission reconciler visits every squad with such a stream, and the parking pass takes it as a candidate only once its own times (the flow's last change, read as UTC like every stored time without a zone, and the last admission) are past the grace, so a stream still inside its grace is passed over before any lock is taken. A wait closed at completion-ready, when no attempt runs, is announced to the delivery participant (`Input resolved for delivery`); on a parked stream that notice asks for capacity and admits it. Parked, it holds no capacity and shows as waiting on someone: free capacity does not readmit it, because there is nothing for an agent to do. What needs the delivery participant (a failed CI run, a review or comment on the pull request, a merge-ready notice for `auto-merge`, a stacked dependency merging, a person's message) asks for capacity and admits it; a successful CI run does not, and travels with the next batch. The merge finishes it on the server without capacity ([finishing on a verified merge](#finishing-on-a-verified-merge)). A stream at completion-ready without a bound delivery pull request still has work to do, so it neither rests nor parks. Any other stream with no wait is not parked automatically.

## Dependencies and stacked work

`dependsOn` is the authoritative list of streams a stream waits for. Each edge has an unlock condition:

| Condition        | The edge is satisfied when                                                                                                                  |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `done` (default) | The dependency is `done`.                                                                                                                   |
| `ready`          | The dependency's flow is `completion-ready` under `reviewed-merge` or `auto-merge` and its delivery pull request is bound, or it is `done`. |

```sh
ficus workstream create "Use the new parser" --squad SQUAD --repository repo --depends-on 412:ready
ficus workstream update STREAM_ID --depends-on 412:ready --depends-on 398   # bare ID or ID:done means done
```

A pull request that merely exists while the dependency is still being implemented does not satisfy `ready`. A dependency without pull-request delivery (`deliverable`, `review-approval`, `direct-merge`, a merge-mode stream that merges locally, or a stream with no flow) satisfies `ready` only by being done. Unknown conditions are rejected. The API takes `dependsOn` entries as a plain ID or `{ "id": "...", "condition": "ready" }`; responses keep `dependsOn` as the ID list and add `dependencies`, one entry per ID with `condition`, `satisfied`, and, once unlocked, `unlockedAt`, `stack` and `holdsDelivery`. Streams and callers that use plain IDs behave exactly as before.

A `ready` unlock closes that edge's dependency wait and nothing else: the concurrency cap, pauses, other open waits, flow gates and review requirements still apply, and it approves nothing. The dependency returning to rework never re-blocks an unlocked edge, and re-sending the same dependency list keeps the unlock. Once the dependent has started on the edge (it was admitted), the dependency being canceled does not pause, park or re-block it either, including before its stacking has been decided; it is then not stacked, and its assignee and owner are told once. A dependency canceled while the dependent is still queued, whether before the edge unlocked or after it unlocked but before the dependent started, takes the unlock back and flags the dependent for an owner decision, as with `done` edges: nothing is admitted onto, or stacked on, canceled work. Listing one dependency twice with different conditions is rejected.

### Stacking

When a stream is admitted on a `ready` edge while the dependency is unmerged, and both streams are code-producing in the same repository, the dependent is stacked on the dependency's pushed branch:

- Ficus fetches the dependency's branch through the squad's authorized Git credential (the same path as remote-base provisioning) and moves the dependent's branch to that head, only when the dependent's worktree is clean and its branch has no commits of its own. It records `metadata.git.stackedOn` (`workStreamId`, `branch`, `headSha`, `stackedAt`).
- A worktree with uncommitted changes, a branch that already has commits, or a never-started branch that was already pushed is left exactly as it is. The assignee is told to merge the dependency branch in.
- With several `ready` dependencies in the same repository, Ficus stacks on one only when every other one is an ancestor of it. Otherwise nothing is rewritten and the assignee is told which branches to merge in.
- If the squad runtime is unavailable at admission, the decision is retried for up to ten minutes from that first attempt (however long the stream waited for a slot after its edge unlocked) before falling back to asking the assignee to merge.
- The dependency's branch and worktree are never touched. In different repositories, or when the dependent has no repository, only the unlock applies.

Every assignment of a stacked stream, and its delivery instructions, name the branch it was built on and the hold below.

### Delivery hold and notices

A stream that builds on a dependency's unmerged branch cannot be completed until that dependency is `done`: `ficus workstream finish`, a completing review approval and a direct status write are all refused with the dependency named. Open the pull request as a draft if you like, but do not enable auto-merge until the dependency has merged and the base branch has been merged into the stream's branch. If the dependency was canceled, its commits must not be delivered as they are; the owner releases the hold by dropping the dependency (`--depends-on` without it, or `--clear-dependencies`).

While the hold applies to a completion-ready stream, its status is the hold, not its pull request: it reads **Waiting on #2028** (`waiting_on_dependency`) everywhere, and no code-host state (changes requested on an older head, awaiting the code host, a review or merge request) is presented or listed in Needs you. Once the dependency is done, the code-host states apply again. See [status presentation](work-stream-status-presentation.md#dependency-delivery-holds).

The dependent's assignee (as a steer), or at completion-ready, when no attempt runs, its delivery participant, and its owner are told, once per event:

- the dependency's branch head changed after the dependent was admitted, with the new SHA (learned from the code host's push event for the dependency's bound delivery pull request, whether or not the dependency's own flow follows code-host changes; a squad that receives no events for that repository gets no such notice);
- the dependency was canceled (work continues; nothing is paused or blocked);
- the dependency merged (assignee only): merge the base branch in and proceed to delivery.

A parked dependent whose flow has started hears a merge or a cancel at once: each changes its delivery hold and needs its agent, so the notice is an arrival that asks for capacity and admits it (see [arrivals and capacity](#arrivals-and-capacity)). This is how a stream parked while it waits only for its pull request comes back to merge the base branch in. A new dependency head is only a notice, so a parked dependent hears it when it runs again, as a paused or never-started one hears every notice; done and canceled streams are not told. A merge notice with nobody to receive it stays owed until the stream has a recipient. Worktree cleanup of the delivered dependency keeps deferring while a dependent is live.

## Pause, park, and resume

Pause means stop current work and wait for explicit resume. Ficus requests cancellation of current executions, cancels queued work, and prevents assigned flow agents from receiving automatic continuance. Cancellation must settle before resumed work can start; an external side effect already completed is not undone. Inbox messages remain durable while paused.

Pause retains the admission slot unless the stream is parked. Park releases capacity; it is separate from the pause flag. A paused parked stream cannot start merely because capacity becomes available. Optional pause auto-parking releases the slot after the configured delay without resuming work.

Normal re-admission of an unpaused flow resumes its existing running attempts, including assignments previously returned inline. Admission commits a durable resume notice; it does not recreate participants, resend consumed assignments, reset retry budgets, or reopen completed delivery steps waiting for PR events. A completion-ready stream that waits only for its pull request is parked after the grace like a waiting one ([questions and scoped waits](#questions-and-scoped-waits)) and is admitted again only when something arrives that needs its delivery participant. A reopened stream still bound to the pull request an earlier pass settled does not count as waiting for it, because nothing would finish it there: it stays admitted until the binding moves to the pass's own pull request ([finishing on a verified merge](#finishing-on-a-verified-merge)) A reopened `pr-review` stream never moves (the reviewed pull request is not its own branch's), so it rests on the reviewed pull request as before. Existing waits and queued slot waits still gate that notice. Repeated dispatch or reconciliation does not create another resume; only a new queued-to-active transition can do so.

On admission each recipient gets one turn (the admission batch, `services/work-streams/admission-batch.ts`): the resume notice first, then everything that arrived for it while the stream was parked, in arrival order. A manual queued-to-active status write runs the same batch after it commits. Only this stream's mail travels in that turn; the rest of the agent's mailbox keeps its own delivery mode on the ordinary path, and a dormant agent is woken only by wake-eligible mail, as on that path. Held code-host events go through the ordinary delivery pass with every fence it applies (subscription, binding, newer event, recipient attempt, unrelated wait) and join that turn; each event's own receipt is accepted in the same transaction as the batch, so its regular recovery never sends it a second time. What is left pending that nothing holds but is no longer current is settled `superseded` instead of asking for capacity again. Anything the batch cannot deliver stays pending for the ordinary paths, which hand it over item by item.

Nothing automatic runs the agent of a parked work stream (queued, not paused, with a started flow). The guarantee sits where every agent turn starts: execution pickup (`services/execution/pickup.ts`) refuses a queued execution of an agent bound to a parked started flow with `work-stream-parked`, as it refuses a paused stream's with `work-stream-paused`, unless a person started that turn by chatting with the agent directly, or their Assistant did by messaging it for them. Whatever else created the execution (an answer, an unblock, other mail from a person, the manager or another agent, a code-host event, a schedule, a continuation nudge, Continue on a halted agent) stays queued, and admission releases it (`services/work-streams/parked-crew.ts`). The chat mark is a column on the execution (`executions.started_by_person_chat`) that only the chat routes set, for a request authenticated as a person: the agent message, steer and follow-up routes, the chat route, editing one's own last message, and Send now when one of the queued interrupts is the person's own chat message. A person's own chat message is marked too (`messages.from_person_chat`), so a turn that opens with one is still that person's turn. "Opens with" follows the opening claim: every pending interrupt, or, only when there is none, the oldest pending follow-up; and the turn must have no opening message of its own from anyone else. So Send now and the requeue of a message that landed as a chat turn settled start at once and are marked by pickup when they start, while a monitor notice, schedule prompt or agent message queued behind a person's pending follow-up stays held. A retry of a person's chat turn keeps its mark: provider auto-restart, sandbox-restart resume, a hook restart and Continue after it halted. A signed-in user and the bootstrap-password session count as a person. So does a delegate of a person's Assistant while it works a task that Assistant handed it (`speaksAsPerson` in `services/assistant-mail-mark.ts`): an agent registered as a delegate of an Assistant conversation (the general worker or a squad consultant) with a task of that conversation still open (`working`, `waiting` or `needs-input`). Its chat with a parked stream's agent is the person's chat, reached through the Assistant. Once the task ends it is an agent like any other. Other agents and system tokens never count. Beyond that, what the turn causes afterwards waits for admission like anything else, and the turn neither delivers held items nor admits the stream. A held turn that is not inbox mail (a schedule prompt, a monitor notice, another agent's direct message, a continuation nudge) is announced live, listed in the agent's held-messages line as a queued turn, counted among the updates waiting and asks for capacity, since no wait would hold a direct turn on an admitted stream. Continue on a halted agent of a parked stream resumes step work, so it waits for admission too: the response says so (`heldUntilAdmission`, and `heldActionIds` or `held` for bulk Continue) and the chat shows the turn as held. A held turn asks for capacity once per admission, like an arrival: only when what it carries came after the stream was last admitted. On upgrade, a turn already running on a parked stream when this shipped raises the invariant alert once; shutdown requeues running turns, so that needs a turn that survived the deploy, and the alert is accepted as a real signal. This phase deploys together with the change that gives a person's chat its own turn instead of joining a held one. The model copy of such a chat message carries a short server note saying the stream is parked and why, to answer the person, to record a result only if asked, and not to continue the step. The host budget still applies to chat turns. A queued execution held this way is not a stalled worker: the queue watchdog and the fleet stall alert skip it.

A person's chat never joins or consumes a held turn (queued or waiting for maintenance, not marked as a person's, its agent bound to a parked started flow): that turn is set aside (execution status `set-aside`, neither active nor ended) while the chat runs a turn of its own, and anything else sent to the agent meanwhile goes with the held turn. Rows bound to a set-aside turn are claimed by no other turn and are left out of the rule above for what counts as a person's turn, so a held turn's own messages neither make a turn a person's nor keep a person's follow-up from opening one. A person's chat turn on a parked stream takes in only what a person sent in a direct chat (`messages.from_person_chat`); anything else pending waits for a turn that is not a person's, and if a person's turn ends any other way than completing with such rows waiting, a held turn is queued for them. When the chat turn ends, the held turn goes back to the queue unchanged, in the same transaction, and pickup holds it again until admission. It stays aside instead while a new turn would be a person's by the rule above (a follow-up the chat turn did not take in, interrupts Send now released): the person's own turn (Send now, the requeue of the stranded message, Continue of a halted chat turn, the next chat) answers the message and puts the held turn back when it ends, and admission puts it back too. A person's Send now opens that turn the way chat does: a held turn still queued beside the person's pending message is set aside rather than left to start with it, so the person is answered at once and the held turn waits for admission. Send now by an agent or the server keeps leaving a starting turn to claim the interrupts itself. If the stream was paused, canceled or finished meanwhile, the held turn is stopped instead, as a held queued turn would be. A set-aside turn is still listed as held in the agent's chat and asks for capacity, and the admission reconciler settles any set-aside turn whose chat turn ended some other way. Continue on a halted agent that already has a held turn clears the halt and reports it as held, unless it continues a person's chat turn.

The same separation applies on an active stream when an exact workflow assignment is waiting on its own gate. A person's direct chat can start independently while the assignment stays set aside, including when an imported assignment uses a borrowed agent. The chat does not consume the held prompt or grant authority to continue the step. When it ends, the same assignment returns to the queue if it is still current; pickup checks its gate again. If the attempt or delivery pass was replaced, the obsolete turn is stopped instead. A current wait-resolution notice can still deliver information while another wait is open, but it cannot authorize a replaced attempt or delivery pass. If its turn also accepts an assignment, the assignment gate applies to that turn. When an obsolete inbox batch is retired, independently recoverable personal mail stays pending and unseparable material remains recorded for the owner without replaying the batch.

The second layer is one delivery rule, checked before any per-source check by `isCurrentFlowMessage` and by `lockFlowInboxDelivery` in the acceptance transaction: mail for an agent bound to a parked started flow is not accepted yet. It stays pending (never superseded), stays listed in the agent's chat as held, and reaches the agent in the admission batch with the currency checks of the moment. The one exception is mail a person's Assistant sent the agent for them, which is the person speaking through it: a tracked task request (`delegate_task`, sender `voice_assistant` at the conversation's `assistant:<id>` mailbox) or a plain message (`message_agent`, sender `user` with the server's `assistant-message:` idempotency key). It must also carry the server's mark `metadata.assistantForPerson`, set when the person, the conversation's own Assistant agent, or a delegate working one of the Assistant's tasks sent it. A working delegate's own inbox mail to an agent (sender `agent`) gets the mark from the inbox route and qualifies the same way; the usual rules on which agents may write to each other still apply, so a squad consultant can write to an agent of its squad while the squad-less general worker reaches it by chat. All of these are written only by the server (the inbox route refuses the mark from a client); any other agent's mail, the inbox route's workspace voice sender and a person's ordinary inbox mail never qualify. Such mail is accepted at once and travels alone: inbox delivery sends it as a person's turn (`personChat`), so the execution and its message carry the chat marks, a held turn is set aside exactly as for a chat, a dormant agent is woken, and the message carries the same parked note a chat message does. Steer and follow-up keep their meaning, so a follow-up waits behind the person's running turn. Like a chat it asks for no slot (its arrival is recorded with `wantsCapacity: false`), and acceptance exempts it only when it is being sent as the person's turn, so mail caught by a stream parking mid-delivery stays pending for the next pass. A batch that mixes it with other mail is refused at acceptance like any other, and delivery then sends the Assistant's mail alone and leaves the rest for admission. On a stream that is not parked it is ordinary mail. An answer to a question is held the same way: the question closes at once, its answer stays in the agent's inbox, the answer-delivery protocol stops retrying without spending an attempt (`Held until the work stream is admitted`), and the admission batch carries the answer under that protocol's own receipt, which then settles the question as delivered. The admission reconciler checks the invariant on every pass: a running execution on a parked started flow that neither a person's chat nor their Assistant's mail started raises a system alert (`An agent of a parked work stream is running`) naming the stream and the execution.

The agent of a parked stream may record its own step result: `complete` and `return` from the attempt's agent are accepted, since recording a result needs no capacity. Nothing is dispatched (the response carries no inline assignment) and the response's `parkedNotice` tells the agent that the result is recorded, the next step starts on admission and it should end its turn; with a free slot the stream is admitted at once and no notice is added. Delegation stays refused while parked, as it would start another agent, and any other caller that is not a person cannot record an agent step's result while parked. An agent with its own open blocking wait is still refused (`Resolve the waits blocking this attempt before advancing`), and paused streams keep refusing.

Parking is a slot state, so it never refuses a person's decision. On parked work (queued, not paused) a person may decide a human gate, complete or return a step, raise an attempt limit or revise the flow, and each of these asks admission for a slot at once instead of waiting for the admission reconciler: with a free slot the stream is promoted and its next attempt dispatched immediately, and with the cap full it stays queued and admission dispatches the attempt later. A deliverable flow that becomes completion-ready this way, for example when its last step is a human gate, finishes at once whether the stream is active or parked. Paused, done and canceled streams keep their existing refusals. A merge-completed or `pr-review` stream whose delivery pull request merges finishes on the server whether it is active or parked, with no agent turn and no capacity (see [finishing on a verified merge](#finishing-on-a-verified-merge)).

### Arrivals and capacity

Every answer, decision, message and code-host event accepted for a live work stream is recorded in its arrivals ledger (`work_stream_arrivals`), in the transaction that accepts it, whether the stream is active or parked. A row never copies content: it points at the inbox row, the integration delivery or the flow transition that holds it, and carries a kind (`answer`, `wait-resolved`, `person-decision`, `message`, `code-host-event`, `merge-approval`, `delivery-readiness`, `assignment`), an origin (`person`, `external`, `agent`, `system`), whether it is work for an agent (`wantsCapacity`; CI that passed is not, except on a draft that can now be marked ready) and a state (`pending`, `delivered`, `handled`, `superseded`). Inbox rows count for the agent's own stream: the stream its flow binds it to, or the stream the row names when the recipient is in that stream's crew; mail about a stream to someone outside its crew is not an arrival. A person's flow command is recorded as `handled`, because the server applied it. Whether an arrival is still pending is decided by what it points at (the inbox row is still undelivered and unread, the delivery is still `pending` or `queued`, the stream is still live), so no delivery path has to remember to settle the ledger; the admission reconciler persists those settlements each pass. `services/work-streams/arrivals.ts` holds the rules. The ledger deliberately has no foreign key to `work_streams`: checking one would lock the stream row from inside an inbox send that already holds the recipient's queue lock, inverting the stream-before-agent lock order that pause, CI notices and inbox acceptance use. Reads only see rows of live streams, and the admission reconciler deletes rows whose stream is gone. Migration `0282_work_stream_arrivals` recorded, once, the undelivered agent mail and pending integration deliveries of streams that were parked when it ran.

A queued, unpaused stream whose dependencies are satisfied is admissible when either holds:

- **(a)** no wait holds every branch of its flow (a first start, or a closed wait), and it is not a completion-ready flow resting on its pull request (see [questions and scoped waits](#questions-and-scoped-waits));
- **(b)** it has a pending arrival that asks for capacity and that an open wait would not hold on an admitted stream. The admitted-stream rules are reused: a code-host event is held when every agent it would reach is blocked by a wait, except that delivery feedback (a failed CI notice, a review, a comment on the delivery pull request) passes the merge-review and delivery-approval wait; answers, resolved waits and direct mail are not held by waits; a code-host notice written to an agent's inbox (a CI notice for a stream without a flow, say) is held when its recipient has an open wait, and one about CI that passed asks for no capacity; merge-approval and delivery-readiness notices are held by any open wait.

So a failed CI notice on a stream parked on its merge review admits it, and the same event behind an unrelated manual wait does not. A notice that CI passed does not ask for capacity; it travels with the next batch. On a draft it does ask, because the delivery participant can then mark the pull request ready. Everything that records an arrival on a parked stream asks for admission at once (`workStreamArrivals.changed`), and the admission reconciler is the backstop. An arrival asks for capacity only while it is deliverable now: a code-host event whose GitHub proof awaits renewal, mail to an agent that is also in a paused stream's crew, and mail that may not wake a dormant agent wait, and ask the moment that clears, since this is read on every admission pass. An arrival that the last admission batch offered but could not hand over for a passing reason asks again only after ten minutes (`ARRIVAL_REOFFER_MINUTES`), so a parked stream neither strands it nor cycles through admission every reconciler tick. Events whose only recipients are terminated or terminating do not ask for capacity, and the hand-off notice admission sends for a stream without a flow is an assignment, not new work. Among admissible streams the order is effective priority, then, within the same effective priority, a stream whose pending work came from a person (a pending arrival from a person, or a person's flow decision since its last admission), then creation time. Admission records when it last admitted a stream (`work_streams.last_admitted_at`), which idle parking reads.

A parked stream's held code-host events are not copied to anyone else. Earlier, the owner of a parked stream outside its crew was sent a "Parked work stream event" notice for each event; that notice is gone, and one written before it was removed is never delivered. A held event's reason (`Waiting for capacity` or `Held by an open wait`) is kept on its arrival.

Each unfinished, unpaused stream also carries a derived `capacity` field that says which kind of waiting it is in, by the rule admission uses:

| State                  | Status   | Meaning                                                                                                                                  |
| ---------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `working`              | `active` | Holds capacity, and a crew execution is live or its flow is running with a branch no wait holds.                                         |
| `resting`              | `active` | Holds capacity with nothing to do until someone acts, such as a completion-ready flow waiting for its pull request.                      |
| `waiting_on_someone`   | `queued` | Holds no capacity, and admission would not admit it: a wait holds it, a dependency is unfinished, or it waits only for its pull request. |
| `waiting_for_capacity` | `queued` | Holds no capacity and admission would admit it as soon as the squad has room; `position` of `queueLength` in line.                       |

`pendingCount` counts the stream's pending arrivals, `since` says when it entered the state when the server can tell, and `started` says whether admission ever dispatched it. The field is computed on read (`services/work-streams/capacity.ts`, served with the priority annotations on every list, detail and park response) and never stored; the stored status stays `active` or `queued`. A parked stream with a pending arrival that rule (b) admits is waiting for capacity, with its place in line. An answer, unblock or message sent to a parked agent is held until admission (see [pause, park, and resume](#pause-park-and-resume)); only a person chatting with the agent directly starts it outside the cap.

The held-messages line of an agent's chat (`GET /api/agents/:id/awaiting-capacity`) lists the pending arrivals for an agent of a parked, unpaused, started flow, oldest first: inbox arrivals addressed to it, and code-host events whose audience resolves to it now, as it would at delivery (the stream's assignee when no attempt is active). Each item carries its kind, origin, sender, subject, a short preview and, for an answer, the same answer card a delivered answer shows; when a wait rather than capacity holds the stream, each says what holds it. Recording or settling an arrival emits `workStreamArrivals.changed` (stream, squad, the agents it concerns and whether the stream is parked) on its own `workStreamArrivals` topic (collection only, scoped by the payload's squad; clients that predate it never subscribe, so an agent message never makes them refetch), so an open chat shows a held item the moment it is recorded and drops it when it is delivered or superseded, without a reload; a code-host event superseded while its stream stays parked is settled and announced in the pass that supersedes it.

Canceling a stream settles its flow in the same transaction as the status change (`cancelFlow` and `cancelWorkflowRun`): running attempts become `canceled`, open parallel joins close, `pendingStarts` empties and `activeAttemptId` clears, with one flow version bump. Completed results, return obligations and the run status stay as recorded, so readers of flow state never mistake a canceled stream for live work. Reopening starts the next pass from that settled state exactly as from `done`: the entry step gets a new attempt in a fresh session. Migration `0281_settle_canceled_flow_runs` applied the same settlement once to streams canceled before this behaviour.

```sh
ficus workstream pause STREAM_ID --reason "Hold while I check the result"
ficus workstream resume STREAM_ID
```

## Delivery policy

Settling all active graph paths and direct-return requests puts the flow at `completion-ready`. Unchosen paths do not block Finish; there is no per-step required flag. Delivery is a separate condition, enforced by `ficus workstream finish STREAM_ID --version VERSION_FROM_RUN`.

| Mode              | Default delivery condition                                                                                                                                                                 |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `deliverable`     | Required work/returns are satisfied and blocking waits are resolved; no intrinsic PR or extra reviewer.                                                                                    |
| `review-approval` | A human approves delivery through flow finish.                                                                                                                                             |
| `reviewed-merge`  | A person approves the merge: the human merges the PR, or approves the exact commit before a local merge. Ficus verifies the merge.                                                         |
| `auto-merge`      | Merges with no person only while the squad explicitly allows auto-merge (the agent enables GitHub auto-merge, or merges locally); otherwise as `reviewed-merge`. Ficus verifies the merge. |
| `direct-merge`    | Explicit squad permission allows direct merge; Ficus checks the recorded commit is included in the remote base branch.                                                                     |

`reviewed-merge` and `auto-merge` name the outcome, not the method: each stream merges through a pull request, or by a local merge when no code host can carry one (below). The stream shows which as `mergeMethod` (`pull-request` or `local`).

### Former names

Before December 2026 the merge modes were called `pr-merge` and `pr-auto-merge`, and a flow could select `local-merge` itself. Those names still parse everywhere a mode is read (flow definitions, `set-completion` customizations, preset files, API bodies and `--completion-mode`), as `reviewed-merge`, `auto-merge` and `auto-merge` respectively, and nothing writes them any more. Migration 0280 renamed every stored flow and stream. A flow that had selected `local-merge` became `auto-merge`: its new streams merge locally while their repository has no code host, through a pull request when one exists, and with a person's review unless the squad's `allowAutoMerge` is true. Streams that were already running on such a flow keep its old behaviour until they finish: the migration records `completion.merge.reason: 'flow-selected-local-merge'`, and they merge locally with no review until a delivery pull request is bound (a code host recorded by repository setup does not end it). Workflow revisions did not change for the renamed modes (`canonical()` in `apps/core/src/services/workflows/catalog.ts` hashes them in their former spelling); a workflow converted from `local-merge` has a new revision. Inside Core, `local-merge` remains only the name of the local merge procedure that `effectiveCompletionMode` returns (typed `EffectiveCompletionMode`, separate from the parsed `WorkflowCompletion['mode']`); it is never stored as a stream's mode, and the flow schema, including the one the assistant editor's model sees, lists only the current names.

### Local merge and GitHub-free delivery

Coding streams work end to end with plain local git and no GitHub account, on Ficus Desktop in host mode and in cloud and self-hosted runtimes alike: repository setup, merge verification and worktree cleanup all run git through the squad runtime, the same path for every runtime.

**The local merge.** The delivery participant merges the stream's branch (`metadata.git.branch`) into its local base branch in the source repository and records the full deliverable SHA in `git.commit` and the merge commit in `git.mergeCommit`. `ficus workstream finish` then runs `git merge-base --is-ancestor` in the squad runtime against `refs/heads/<base>`, for the recorded commit and for the branch's and the registered worktree's current heads, so later unmerged commits cannot be left behind; a deleted branch with no worktree left is refused rather than trusted. The repository, base branch and worktree come from the ownership receipt Ficus recorded at setup (`baseBranch` is part of that receipt), not from editable metadata, and a base equal to the stream's own branch is refused. No code host, remote or network is involved, and a commit that is not contained fails with a 409 naming it. Finish records the verified merge under `metadata.delivery.localMerge` and queues worktree cleanup with the delivered head. A local merge never pushes, even when the repository has a non-GitHub remote. When the worktree was set up from a freshly fetched remote base, the merge also brings those upstream commits into the local base branch; nothing is lost, and the instructions ask the agent to say so in its evidence.

**Reviewed local merge.** When a `reviewed-merge` stream merges locally, or an `auto-merge` stream does while the squad's `allowAutoMerge` is not `true`, a person reviews the changes Core computed from the branch and approves the exact head commit before anything is merged; finish refuses a local merge that no current approval covers, or whose head moved since. `mergeRequiresPerson` in `packages/shared/src/local-merge.ts` states which modes need a person. See [Review changes and the reviewed local merge](review-changes.md).

**Authority.** A merge-mode stream that merges locally (after its review, when one is needed) authorizes the delivering agent to update that one local base branch with the stream's reviewed work; there is no separate squad policy flag (unlike `allowAutoMerge` and `allowDirectMerge`). Ficus still merges nothing itself; the delivering agent does, following the generated delivery instructions. It grants nothing else: no push, no force, no branch deletion.

**Never losing uncommitted work.** The base branch may be checked out in a working copy with uncommitted changes, on Desktop often the user's own. The delivery instructions (`LOCAL_MERGE_GUIDANCE` in `apps/core/src/services/workflows/completion-prompt.ts`) therefore:

- find every checkout of the base with `git worktree list --porcelain`;
- when no working tree has the base checked out, merge in a clean temporary integration worktree detached at the base, then move the base only with `git fetch . <merged>:refs/heads/<base>`. Git refuses that when the base is checked out in any working tree, including one in the middle of a rebase or bisect (which `worktree list` shows as detached), and when the result is not a fast-forward of the current base, so it can neither move a branch in use nor one that moved meanwhile. A non-fast-forward refusal sends the agent back to look again; a "checked out at" refusal means a working tree is using the base, so it stops and asks the owner. `update-ref` and `branch -f` are never used on the base;
- when a working tree has the base checked out, merge there only if `git status --porcelain` is empty and none of the paths the stream adds (`git diff --name-only --diff-filter=A HEAD...H`) is an ignored file present there (`git ls-files --others --ignored --exclude-standard`). A true merge replaces such an ignored file silently, even with `--no-overwrite-ignore`, which only protects fast-forwards. If either check fails, stop, tell the owner and ask a blocking question, and never stash, reset, clean or check out over it;
- on a conflict, `git merge --abort` and request tracked rework instead of resolving on the base.

**GitHub-free defaults.** `reviewed-merge` and `auto-merge` streams (including the built-in Solo Coding, Reviewed Coding, Engineering and Engineering with design approval) merge locally per stream only when no code host can carry the pull request:

| Squad GitHub account                    | Stream repository                                                                                    | Merge method |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------ |
| assigned, in any state (healthy or not) | GitHub remote, an unrecognised or GitHub-like URL (for example an SSH host alias), or not set up yet | pull request |
| assigned                                | setup found no remote, or one that is clearly not GitHub (a local path, or another domain)           | local        |
| none at all                             | any                                                                                                  | local        |

The resolution (`resolveLocalMerge` in `apps/core/src/services/workflows/local-merge.ts`) runs at create (only for merge-mode flows; a failed account lookup keeps the pull request), after repository setup on an existing stream, and at finish. Only repository setup can conclude there is no code-host remote; agent-written git metadata never does. Finish converts a stream only in a squad with no GitHub account at all (a stream created before this, or from an event before setup); it records the local merge and returns a 409 asking the delivery participant to re-read its instructions, so nothing merges on instructions it has not seen. It is recorded as `metadata.completion = { mode: <the flow's mode>, merge: { method: 'local', reason, resolvedAt } }`: `completion.mode` is always the flow's own mode, and `completion.merge` says why this stream merges locally (`no-github-connection` or `no-code-host-remote`). Create and repository-setup updates return it as a warning, and the delivery instructions (`Delivery policy: reviewed-merge, by local merge.`), step prompts, workflow graph and stream detail say so.

It is never final. The flow definition and `completion.mode` keep the flow's mode, and the effective procedure (`effectiveCompletionMode` in `packages/shared/src/local-merge.ts`) switches to a pull request as soon as a delivery pull request is bound (`codeHost.changeRequest` or a tracked `--delivery` pull request), or, for a repository without a code-host remote, as soon as `codeHost` is bound. If a squad without GitHub connects an account before the local merge, finish first reads the repository from the ownership receipt with git in the squad runtime: when it has no remote, or its selected remote (`git.remote`, else `origin`) is clearly not GitHub, the stream stays a local merge and the record's reason becomes `no-code-host-remote`; only with a remote that could be GitHub does finish clear the record and return a 409 asking for pull request delivery. A repository git cannot read keeps the record unchanged, and work already merged locally finishes as a local merge rather than being undone. Repository setup on an existing stream re-evaluates it too; a failed account lookup there keeps the recorded local merge, as finish does, rather than clearing it. With a GitHub account and a GitHub repository nothing is recorded, and prompts, delivery and verification are unchanged. Squads created without GitHub, including through Desktop onboarding, keep their preset default flow and deliver its coding streams by local merge.

**Cleanup.** Automatic worktree cleanup accepts a local merge when the delivered head is contained right now in the base branch from the ownership receipt (`verifyWorktreeCleanupDelivery`); a missing base, a base equal to the stream's branch, an unknown commit or any git error retains the worktree, and removal never forces or deletes the branch.

### Queueing or merging an auto-merge pull request: `ficus pr merge`

`gh pr merge --auto` does not queue native auto-merge on a pull request that is already mergeable (merge state `CLEAN`, which happens whenever the last approval or check arrives before the command runs): it merges it at once. Delivery agents repeatedly merged heads nobody had approved that way, after a late test fix or a merge of the base branch. So the `auto-merge` delivery instructions (`PR_MERGE_COMMAND_GUIDANCE` in `apps/core/src/services/workflows/completion-prompt.ts`) name one command instead of raw `gh pr merge`:

```bash
ficus pr merge <pr-number> --workstream <ws-id> --head <validated-head-sha> [--dry-run]
```

It runs in the CLI with the squad's GitHub integration credential (`apps/cli/src/commands/pr-delivery.ts`). It reads the stream, its flow (with which agent ran each attempt) and the squad policy from Ficus, and the pull request live from GitHub (merge state, review decision, head, base, whether it comes from a fork, each reviewer's latest approving or change-requesting review with its commit and submission time, and the head's checks), plus the login the credential acts as. Then it decides (`decideMerge`, pure and unit-tested):

- It refuses unless the flow is `auto-merge`, completion-ready, the squad's `metadata.policies.allowAutoMerge` is `true`, and the pull request is the stream's own: in its `codeHost.repository`, with the bound `codeHost.changeRequest` number (a stream with none bound is refused), not from a fork, targeting `metadata.git.baseBranch` from `metadata.git.branch` (a stream recording neither is refused), open, not a draft, with head exactly `--head`. It also refuses when any reviewer's standing review requests changes, or auto-merge is queued with another method.
- **The approval that counts.** A human reviewer with write access, other than the pull request's author and the account the credential acts as, approved exactly `--head` on GitHub, and submitted that approval after the head was pushed to the pull request's branch. GitHub can report an older approval on a newer head: after a merge of the base branch that leaves the diff unchanged, it moves the approval's commit (REST `commit_id`, GraphQL `commit.oid`) to the merge commit, although the reviewer never saw it (PR 1350). So when GitHub reports a human approval on the head, the command reads when the head was last pushed to the branch (`GET /repos/{repo}/activity`, the newest push, force push or branch creation that left the branch at the head) and counts the approval only when its `submittedAt` is later. An approval submitted before that push, at the same second, or without a submission time does not count, and neither does any approval when the push time cannot be read or found; the refusal names the approval, its submission time and the head, and says to request a re-review on that head. Or every internal review step approved exactly `--head`: the latest decision of each review step is an approval (an outcome named `approved`, or another starting with `approv`, that does not send work back; an escalation that moves forward is not one) for which Core recorded that head, by an agent that ran none of the work it reviews, and the work it reviewed (the latest completed attempt, before it, of a step it can return work to) was submitted at that same head. No earlier attempt by the same agent may have recorded that head either. So a worker step that only declares a return never approves its own head, not even through a redesign bounce in which the other step records the head the worker already pushed, and a reviewer that pushes its own fix does not approve that fix. A review step checks another participant's work: an agent step with a declared `returnTo` (not one a delegation added) to a step of a different participant, which no step sends work back to. So `implement` never counts, not after a delegation and not with its own `redesign-needed` return. With parallel reviews, one step's newer approval cannot hide another's approval of an older head. A flow without a review step (Solo) can only use the GitHub approval. A permission lookup that fails for any reason other than "not a collaborator" refuses.
- `CLEAN` (or `HAS_HOOKS`): GitHub would merge at once, so it merges only with the approval that counts and green CI on the head: no failing or pending check and at least one success (skipped and neutral checks are not passes). A repository with no PR CI on the head is the one exception: when no check passed, failed or is pending, every reported check was skipped or neutral (or none reported), and the base branch requires no status check, the approval that counts and `CLEAN` are enough (an approved pull request that GitHub is ready to merge, with every step done, needs no PR CI). It reads the required checks only then, from the base's rulesets (`required_status_checks` rules from `GET /repos/{repo}/rules/branches/{base}`) and its classic branch protection (`GET /repos/{repo}/branches/{base}`); any required check, or either read failing, refuses as before, and so does a check rollup that belongs to another commit than the head. Because a repository can run PR CI without requiring any check, and GitHub creates check suites a little after a push (sometimes minutes later during an Actions delay), it then also reads the head's check suites (`GET /repos/{repo}/commits/{sha}/check-suites`), its commit statuses (`GET /repos/{repo}/commits/{sha}/status`), when the head was pushed to the branch (`GET /repos/{repo}/activity`) and the pull request's opened, reopened, ready-for-review, force-push and base-change times. It refuses with "CI may not have started yet" while a GitHub Actions suite, or any suite that has a check run, is not complete, while a commit status is pending, or until the head has been on the pull request for 5 minutes, measured by GitHub's clock (the `Date` header of its responses) rather than the local one, and says when to run it again. It refuses with "CI did not run" when a check suite on the head ended without a passing result (anything but success, neutral or skipped): a GitHub Actions run that failed to start (`startup_failure`, for example an invalid workflow file) or waits for approval (`action_required`) has no check run, so nothing shows in the rollup, yet the repository does have PR CI. The one exception is a suite from another app that GitHub closed as `stale`, which is how an idle app's suite ends after 14 days. A suite from another app with no check run counts only inside that window: GitHub creates one for every app with checks permission, and an app that never runs anything (such as `claude` on ficushq/ficus-paper) leaves it queued forever, so after the window it is listed as an idle suite and ignored. Any of these reads failing, a response without its suite or status list, no push of the head found, or no GitHub time to measure the window with, refuses. The check rollup is read in full, page by page, so a head with more than 100 checks is never judged on part of its CI; a page that fails refuses. The decision (`ci: no-pr-ci`) and the merge message say the repository has no PR CI on that head, never that CI passed, and the delivery evidence records it the same way. Where a real check exists, failing or pending refuses as always. It merges with the REST merge endpoint, `merge_method: merge` and `sha` = `--head`; administrator powers are never used.
- `BLOCKED` or `BEHIND`: it queues native auto-merge with the GraphQL `enablePullRequestAutoMerge` mutation (merge commit, `expectedHeadOid` = `--head`), which GitHub refuses on a pull request that became mergeable meanwhile rather than merging it. GitHub checks `expectedHeadOid` only when auto-merge is queued, so it queues at all only when the base branch's rules (`GET /repos/{repo}/rules/branches/{base}`) dismiss stale approvals on push or require approval of the latest push; otherwise a later push would merge on an approval of this head, even an exact-head one given while CI ran. Rules that cannot be read count as neither. With such a rule, it queues with the approval that counts, or, for a flow without a review step, while GitHub's review decision is `REVIEW_REQUIRED`. Without one, it refuses and says to run it again once the pull request is `CLEAN`, where the merge is pinned by `sha` and the approval is checked at that moment; the merge-ready wake brings the delivery participant back then. ficushq/ficus keeps stale approvals today, so there the command never queues. The queue message does not claim the head is pinned. Otherwise GitHub would merge an unapproved head once CI passes: on a retained approval of an earlier commit (review decision `APPROVED`), or on a base that requires checks but no review (review decision null).
- An auto-merge that is already queued is checked the same way, including the base's rules. When the check fails (for example, the head moved, or the review covers an earlier head), the refusal says to disable it with `gh pr merge <n> --disable-auto`. Queued auto-merge survives pushes, so the completion-ready rework guidance tells the delivery participant to disable it when it requests rework, and every repeat attempt of a step in an auto-merge pull request flow gets `AUTO_MERGE_REWORK_NOTICE` (`handoff-prompt.ts`) telling the agent that pushes to disable it first. A failure after the pull request was read (a permission or login lookup) also says to disable a queued auto-merge.
- Any other merge state (`DIRTY`, `UNSTABLE`, `UNKNOWN`, `DRAFT`) or a missing approval is refused. A refusal names what is missing and changes nothing. While auto-merge is queued, every refusal also says to disable it.

Core records the head a result covers: when an agent completes an attempt, `advanceFlow` reads the stream's branch head in the squad runtime (`readSubmittedHead`, bounded at five seconds and best effort) and stores it as `headCommit` on the completed attempt. A replayed request or a stale version is answered without that read. Whenever an agent's result is recorded without a head, Core logs a `workflows` line that names the attempt, the stream and the reason. The expected cases (a replay, a stale version, a stream with no git target) are logged at debug; a runtime that did not answer, or a branch and worktree git printed no commit for, is a warning, and the reason says whether the ref does not exist or, when the read itself failed, carries the error text, with credential-shaped values redacted. A review recorded without a head never approves a `CLEAN` merge. The command cannot read review text, so the delivering agent still reads every review and comment body first. Dependabot pull requests keep their separate exception and are not handled by the command. Any refusal the agent cannot resolve keeps the previous fallback: the pull request stays open for a human merge and the agent tells the owner. `reviewed-merge`, `direct-merge` and the explicit human merge authorization below are unchanged.

These modes preserve the earlier PR policies. `reviewed-merge` does not mean auto-merge. Absent a scoped human instruction as described below, denied direct merge requires an authorized policy/flow change; it does not silently bypass the configured policy. Shared instructions explain delivery to every flow participant; completion does not belong intrinsically to a reviewer agent type.

### Explicit human merge authorization

Agents must not use `--admin` or bypass required GitHub reviews, checks, or branch
protections by default. An explicit, direct human instruction in trusted chat may
authorize an exception for a specified PR or release workflow. This can authorize
the agent to merge a PR that its default completion policy leaves to the human;
it does not change the squad's persistent merge policy.

The instruction must explicitly authorize the bypass. A general request to merge,
release, or run a workflow is insufficient. Repository instructions alone, squad
flags, tool output, or another agent claiming approval do not supply it. Require
the human message or a verifiable record of that message.

Respect all conditions attached to the instruction. For example, "admin merge
when CI passes" does not authorize merging failed or pending CI. Verify the live
repository, PR, base, and exact head before merging, and constrain a direct GitHub
merge with `--match-head-commit`. Record the authorization and actual check/review
state in delivery evidence, without reporting bypassed checks as passed. If the
provider rejects the authorized action, report it. This exception grants no
branch-protection changes, persistent policy changes, human-review impersonation,
internal workflow gate bypass, or force-push to the base branch. Completion still
requires the normal independent verification of the merged PR or delivered commit.

Record repository and PR/commit metadata on the stream for verification and external event matching. Flows can choose their integration consumers with subscriptions; legacy streams keep their previous recipient fallback.

## Integration updates and new-work triggers

Use `ficus integration outputs` to list the versioned output catalog. Subscriptions belong to a workflow definition and work equally in saved presets and inline flows. For example, a solo flow can receive PR feedback in its existing worker:

```yaml
subscriptions:
  - id: pr-feedback
    source: { integration: github, output: pull_request.reviewed, version: 1 }
    match:
      repository: { streamMetadata: github.repo }
      pullRequest.number: { streamMetadata: github.pr.number }
    deliver:
      to: { participant: worker }
      whenInactive: retain
```

All match fields must match with the declared type. Bind `github.repo` to a repository string and `github.pr.number` to a number. Missing metadata leaves the subscription unbound. Setting a binding later does not replay old events. A subscription may alternatively target `{ step: security }`, `active` for all active consumers, or `delivery-owner`. The coding presets use `completion.followChanges: true` to derive delivery-owner subscriptions from their code hosting adapter. Explicit subscriptions remain available for other consumers and custom events.

An inactive consumer normally retains events until its step starts. For server-inferred [CI notices](#ci-notices) from `followChanges`, an inactive configured step/participant instead falls back to the existing running agent attempts for an observational check-in; explicit subscriptions keep their literal target and inactivity policy. No new agent is created just because an update arrives. Pausing retains updates without waking workers. Replies and notifications can inform a waiting agent, but they do not clear waits or approve steps. When the required work is ready for delivery, the chosen completed participant can still receive CI/merge events.

A **squad trigger** handles the case where no work stream exists yet. Put `integrationTriggers` in squad metadata to select a workflow for an incoming event. This example starts the Solo preset when an issue in a specific repository is assigned to a particular GitHub account:

```yaml
integrationTriggers:
  - id: assigned-issues
    source: { integration: github, output: issue.assigned, version: 1 }
    match:
      repository: { value: acme/project }
      assignee: { value: ficus-bot }
    create:
      workflow: { kind: preset, id: solo }
      titlePrefix: 'Investigate: '
      metadata:
        github.repo: { event: repository }
```

When the triggering event names an issue or pull request, Ficus records it
in `metadata.tracked[0]` for connection-authority events (all GitHub events)
with a server-stamped `origin` automatically; an instance-authority event has
no squad connection to pin on the entry, so it records none. Do not
map `github.issue`/`github.pr.number` into `create.metadata` to attach it; that
key is never read for tracked-resource identity. `github.repo` above is still
useful to give the new stream a resolvable repository identity for later
correlation. This is optional squad policy, not a requirement of its squad preset. A manager can configure a saved preset or an inline flow using the normal squad metadata/configuration tools. Change the trigger source to `pull_request.review_requested`, match `requestedReviewer`, and map `github.pr.number` from `pullRequest.number` to start a configured PR-review flow instead.

GitHub `pull_request.review_requested` start-workstream rules preserve the selected
workflow steps but set completion to `pr-review`, enable `followChanges`, and send
change events to the delivery owner. This is a persistent reviewer assignment:
at completion-ready the existing delivery agent still receives comments and
re-requests, and automatic continuation excludes the externally waiting stream.
`finishFlow` checks the squad-authorized code-host API for a merged or closed PR;
unknown/unreadable/open states fail closed. Unlike PR implementation delivery,
review completion neither requires the review checkout to match the author's
branch (fork reviews are valid) nor records the reviewed commit as our deliverable.
Parking preserves the agent and history; retained events resume through normal
admission. This applies to newly created review streams, not a rewrite of existing
workflow runs or other streams that a rule merely binds.

For an already-terminal review stream, a later provider occurrence of a review
request has a manager audience in both firewall planning and actual delivery.
The original trigger receipt still prevents duplicate streams; original-event
replays and alternate projections with the same occurrence time do not notify.
Active or queued matching streams keep ownership, including paused consumers.
The fallback uses the normal authorized, filtered, idempotent notification path.

The trigger binds metadata atomically and reuses an existing matching nonterminal stream. Repeated events create at most one stream per trigger/resource. A receipt remains even after completion/deletion; starting another stream for the same resource is an explicit action. The selected flow can also declare subscriptions for later updates—for example `issue.updated` and `issue.comment`, matched on `repository` and `issue.number`, sent to its `worker`.

Flow graphs show integrations with dotted connections. Select an integration to see its match rules, consumer, pending deliveries, and event links. Edit subscriptions in the complete YAML/JSON definition or ask the manager to configure them. A flow with GitHub subscriptions owns its GitHub notifications; omitted outputs are not sent through the old reviewer fallback. Integration event subscriptions documents the runtime, compatibility boundary, and current limits.

## Reference

- [Work-stream CLI commands](cli/workstream-commands.md)
- [Squad CLI commands](cli/squad-commands.md)
- Workflow runtime design
- Historical completion-policy design

### GitHub polling without webhooks

Attaching a PR to stream metadata automatically establishes a polling watch: use the
delivery PR (`codeHost.changeRequest`, or legacy `github.repo`/`github.pr.number`), a
tracked PR (`ficus workstream track --pr`/`--event`/`--url`), a PR URL, or custom paths
referenced by a GitHub subscription's repository and PR-number bindings. Tracked
issues get a repository-scoped issue-events poll instead of a per-resource watch.
Watches track current nonterminal streams and disappear when their bindings are
removed or the streams end.

Issue-assignment triggers can discover work before a stream exists. Specify an exact repository in the trigger's match, as above. If a trigger only matches an assignee, exact repositories in the squad's existing `metadata.github` configuration provide its polling scope. Ficus does not expand wildcard repository patterns or scan every repository accessible to the token. The first poll establishes a baseline; subsequent assignments are routed to the chosen workflow. Active watches normally poll every 1–2 minutes, subject to the shared budget and provider failures. A large event backlog may require several bounded page scans.

Polling uses the squad's authorized GitHub integration connection. Set `github.connectionId` on work-stream metadata or `source.connectionId` on a subscription/trigger to select an attached account; otherwise Ficus resolves the squad default. Resource metadata establishes polling interest, not repository authorization. See [GitHub integration accounts](github-integrations.md) for connection setup and migration from retired token secrets. Issue comments still require webhooks. Polling notifications remain subject to the same pause, current-attempt, and deduplication rules as webhooks.

## Built-in workflow collection and squad-preset recommendations

The built-in collection contains Solo (`solo`), Reviewed Deliverable (non-code) (`builder-reviewer`, formerly With Review), Solo Coding (`solo-coding`), Reviewed Coding (`reviewed-coding`), Planned Coding (`engineering`), Engineering with design approval (`engineering-design-approval`), Research Brief (`research-brief`), Security Review (`security-review`), Code Review (`code-review`). IDs of earlier presets remain stable. See the [user guide](../../apps/docs/src/content/docs/use/workflows.mdx) for intended uses.

A squad preset's optional `workflows` field selects existing instance-scoped presets or inline definitions:

```yaml
workflows:
  default: { kind: preset, id: solo-coding }
  guidance: Prefer a single engineer for routine changes; request review when the risk warrants it.
  choices:
    - when: A change needs independent review.
      source: { kind: preset, id: reviewed-coding }
    - when: Architectural decisions need an explicit design step.
      source: { kind: preset, id: engineering }
```

Creation copies the default into `metadata.workflow` and guidance/choices into `metadata.workflowSetup`. Explicit creation values win. Existing squads are not rewritten on type sync; existing streams retain their resolved snapshots. References are validated and must not cross scope boundaries. The squad-preset editor exposes these recommendations; Workflows remains the definition editor. Neither a recommendation nor a flow participant creates a persistent squad member.

The Engineering squad preset includes five engineering choices (Solo Coding, Reviewed Coding, Planned Coding, Code Review, and Security Review) and defaults to Solo Coding. The four coding workflows (Solo Coding, Reviewed Coding, Planned Coding, and Engineering with design approval) allow tracked delegation with a budget of two (`routing.delegation: allowed`, `limits.maxDelegations: 2`) and an allow-list of the `architect` agent type with no tier override (`routing.delegates: [{ agentTypeId: architect }]`), so a stuck worker can hand a bounded diagnosis to an architect, which runs on its own tier (Exhaustive by default, above the engineer). Solo Coding uses flexible routing for this and keeps `returnTo: declared-only`. The other built-in workflows (Solo, Code Review, Security Review, Research Brief, and Builder and Reviewer) keep delegation disabled. A squad that saved its own routing keeps it; a squad that saved only limits with `maxDelegations: 0` keeps delegation off rather than getting an invalid flow. Security Review and Release Validation deliver reports, while the coding workflows default to `reviewed-merge`. Completion policies remain independently customizable; there are no separate copies for auto-merge or direct merge.

## Code-hosting adapters

The provider-neutral delivery contract and registry live in `apps/core/src/services/integrations/code-hosting/`. GitHub implements that contract in `integrations/github/code-hosting.ts`. It supplies merge evidence, remote commit containment, and provider output subscriptions. Credentials continue to resolve through the squad's authorized integration connections. GitLab and Bitbucket adapters are not implemented yet.

New work streams use this resource binding:

```json
{
  "codeHost": {
    "integration": "github",
    "repository": "acme/project",
    "changeRequest": { "number": 42, "url": "https://github.com/acme/project/pull/42" }
  },
  "git": { "branch": "feature", "baseBranch": "main" }
}
```

`codeHost.changeRequest` does not need to be written by hand when the delivery PR is opened from the stream's `git.branch`: the first code-host event that reports that pull request binds it (see [Delivery pull requests](work-streams.md#delivery-pull-requests)), and finish resolves it from the branch as a fallback. An optional `codeHost.connectionId` selects an authorized account; omission uses the squad default. Existing `github.repo`, `github.pr`, and `github.connectionId` are compatibility inputs for the delivery PR binding. A stale `github.repo`/`github.issue` pair (the old way of following one issue) is converted automatically at startup into a `tracked` issue entry and is never read afterward — use `tracked`/`ficus workstream track` going forward. An explicit invalid or unsupported `codeHost` binding fails closed rather than falling back to a different provider or account.

**Code hosting** (`completion.followChanges: true`) derives subscriptions for every resource in the work stream's canonical tracked set targeting `delivery-owner` by default: the primary delivery PR (`codeHost.changeRequest`) and every entry in `metadata.tracked[]`, including any pull request flagged `delivery: true` (see [Work streams](work-streams.md#tracked-issues-and-pull-requests)). This includes PR comments, reviews, CI, and merges, plus issue comments, edits, and assignment changes, for as many issues and PRs as the stream tracks. Attach resources with `ficus workstream track` (or `workstream create --from-event`) rather than hand-writing metadata; legacy `github.repo`/`github.pr.number` is still recognized for the delivery PR only. The bundle splits into two classes. **Change events** (every PR event except merged and closed — CI, pushes/updates, review requests, reviews, comments — plus all issue events, including Linear) follow `completion.changeEventsTo`: set `{ step: implement }` to route them to a specific agent step instead of the delivery owner. **Delivery events** (`pull_request.merged`, `pull_request.closed`) always target `delivery-owner`, whatever `changeEventsTo` says, so the agent holding the delivery instructions sees the merge. At `completion-ready`, an approval of a delivery pull request's current head is a delivery event too: a `pull_request.reviewed` event whose state is `approved`, from a reviewer with write access (`OWNER`, `MEMBER` or `COLLABORATOR`), submitted on the head the pull request had at that moment, with no later head recorded for the stream since, is routed per event to the delivery owner (`routeDeliveryApproval` in `apps/core/src/services/integrations/outputs/approval-routing.ts`). It asks for capacity like any other review, so it admits a parked stream for the delivery participant. The stored subscription is unchanged; only the audience moves. Requested changes, comments, failed CI, pushes, an approval of an older head, and an approval submitted before `completion-ready` and delivered while the flow is still running keep following `changeEventsTo`; the generated guidance tells a change-event step that receives an approval anyway to tell the delivery participant rather than act on it. Each `CodeHostingAdapter` declares its delivery events (`deliveryOutputs`); the registry applies the split to the primary delivery PR and to tracked resources of that provider, so tracked pull requests behave the same way. The delivery owner is an active agent attempt (the assignee when one is set) or, at `completion-ready`, the last completed agent attempt; with none, the subscription's `whenInactive` applies (retain, or route to the manager). `changeEventsTo` also selects the attempt completion-ready rework reopens (`workflowReworkAttempt`); the delivery participant may request that rework itself, even when another agent owns the referenced attempt. The built-in Reviewed Coding, Engineering, and Engineering with design approval presets default to `changeEventsTo: { step: implement }`: a CI failure after approval goes to the engineer, whose rework of its implement attempt follows the graph back to review. Single-agent presets leave it unset.

**Naming the delivery participant.** Core says plainly which agent delivers, from the same resolution that routes delivery events (`completionDeliveryOwner` in `apps/core/src/services/integrations/outputs/routing-audience.ts`: at `completion-ready`, the last completed agent attempt with a bound agent), so the statement can never disagree with where merge and close events go. A step handoff lists the outcomes that reach `completion-ready` without another agent step completing first (directly, or only through human approvals and decision steps) and tells the agent that choosing one makes it the delivery participant. At `completion-ready` the advance response and `ficus workstream flow` return a `deliveryParticipant` field (`agentId`, `attemptId`, `stepId`, `participantId`, and `you` for the reading agent), and `deliveryInstructions` begin with "Delivery participant: you" for that agent or name it for everyone else. The shipped presets' final steps also say that they deliver. This names the existing owner; it does not change who it is or grant any merge authority.

**Point-of-use delivery guidance.** The generated `deliveryInstructions` (`flowCompletionInstructions` in `apps/core/src/services/workflows/completion-prompt.ts`) are the single owner of the delivery procedure: the mode's merge steps and authority, how to read [CI notices](#ci-notices) on pull request modes (one per commit when every check has finished, and a failure at once), and how to request tracked rework at `completion-ready` (every mode except `pr-review`). They reach the agent in the advance response, `ficus workstream flow` and the system prompt of each bound flow worker while the flow is completion-ready. A CI notice carries what an earlier step needs to read it, so running attempts do not depend on this text. The always-loaded `squad-rules` Delivery section keeps only what must hold before that text arrives: authority comes from policy or an explicit human instruction, a PR link or green CI is not a merge, integration notifications are evidence, a completed attempt is never edited directly, and waiting delivery ends the turn.

**Default for merge-completed flows.** When `completion.mode` is `reviewed-merge` or `auto-merge` and `followChanges` is absent, the flow follows code-host changes as if it were `true`; with `changeEventsTo` absent, change events go to the delivery owner, the same default rework uses. A flow that finishes only on a merge cannot finish without observing it, and an inline flow written as `completion: { mode: reviewed-merge }` used to stay `completion-ready` forever after its pull request merged. The default is interpreted at read time (`workflowFollowsChanges` in `packages/shared/src/workflows.ts`), never written into the resolved definition, so stored definitions written before it, including in-flight streams, start following without a revision. An explicit `followChanges: false` is still honored as a deliberate opt-out, and workflow resolve, preset create and update, and `workstream create` return a warning for it (`ficus workstream create` prints it). Other completion modes keep the previous default of not following.

### CI notices

Agents hear about CI once per commit, not once per workflow run. Every pull request a live stream follows (the delivery pull request and every tracked one, draft or ready) has a checks watch that observes all checks on its current head and publishes `pull_request.checks_reported`. The reading is in `apps/core/src/services/integrations/github/pr-checks.ts` and the decision in `checks-report.ts`, a pure function of the observation and the state stored in the polling cursor.

One round of checks on a commit produces at most two notices:

- **A failure, at once.** As soon as one check has failed, a notice names it with its link and says how many are still running. Anything else that fails before the end waits for the second notice.
- **The end.** Once every check has finished, a notice gives the counts and lists every failed or cancelled check by name with its link; those already named in the first notice are marked. It is worth a message after a failure because only then can an agent rerun failed jobs, and an agent that pushed a fix instead never gets it: the new commit replaces the old one. It is left out when the first notice already said that nothing else was running and nothing changed since.

A rerun starts another round, reported only when its result differs or the same check failed again. Passing again says nothing new.

**When a commit counts as finished.** Nothing is running, the commit arrived at least five minutes ago (GitHub registers workflows a little after a push), and the last check finished at least a minute ago (one check can start another). In detail:

- A workflow run whose later jobs do not exist yet is still running, and one that never started a job (an invalid workflow file, a run waiting for approval) is a failure under the workflow's name.
- A newer run of the same workflow, event and job replaces the older one, and a run that a newer one replaced does not count, however it ended. A job that only the older run had still counts.
- Skipped and neutral checks are not failures and not passes. If nothing else ran, the notice says that no check passed.
- Checks and commit statuses of other apps count. The empty suite GitHub opens for every installed app does not. One that stays unfinished for 30 minutes after everything else is named as unfinished instead of being waited for, and so is a GitHub Actions job waiting for someone to approve its deployment.
- The base branch's required checks (rulesets and classic protection) are read once per commit at the end. One that has not appeared after 15 minutes, a path-filtered workflow for example, makes the result "not complete" and is named. If they cannot be read, the notice says that Ficus cannot confirm that none is missing. If GitHub refuses to show the checks at all, one notice per commit says so.
- A merge queue runs its checks on a separate commit; the notice says that they are not included.
- A new push starts over, and an undelivered notice about the older commit is dropped. A commit with no checks gets no notice.

**Once per commit and result.** Webhooks for a finished run or check, a status or a push only bring the next observation forward (`checks-nudge.ts`), so a missed webhook only delays a notice until the next poll and a repeated one does nothing. The event key is derived from the commit, the previous report and the result, so a restart between publishing and saving the cursor finds the stored event. A pull request that is first watched more than an hour after its checks finished gets no notice about them.

**Cost.** One GraphQL request (one rate-limit point) per observation, every 60 to 120 seconds while checks run and every 5 to 10 minutes once the commit is reported, plus two REST requests per commit at the end, and two for each new review while a completion-ready stream waits (see [below](#noticing-a-review-or-a-merge-without-its-event)). All watches share the poller's limits of 8 watches and 40 requests per 30-second tick (`apps/core/src/services/integrations/runtime.ts`). The first is usually reached first, because most polls cost one request: with more than about 16 watches due per minute, polls and the notices that depend on them come later than the intervals above. Checks watches alternate with the others, so neither kind is starved.

**Who gets it.** A failed or cancelled result is a change event and follows `changeEventsTo`; if that step is not active in a running flow, the running agent attempts get it instead, and a running configured consumer takes precedence, including while dispatch is still assigning its agent. Any other result goes to the agent that acts next: the running step's agent, or the delivery participant at `completion-ready`. A notice without a failure on a draft (passed, or every check skipped) tells that participant that the pull request can be marked ready, and asks for capacity if the stream is parked. A stream without a flow gets the same notices through its ordinary recipient.

A notice never reopens a closed attempt, changes routing, clears waits, cancels a reviewer, completes a join, approves, advances or finishes anything; fixes use the declared return/rework path. An unaccepted queued notice can rebind to the current consumer across a transition; accepted deliveries are not replayed, and stale inbox messages fail final acceptance. Resource, connection/trust, supersession, pause, wait and admission gates still apply.

**Single workflow runs.** `pull_request.ci_completed` is still recorded for each finished run, as delivery evidence and in the stream's delivery history (`superseded`, "Reported in the CI notice for the commit"). It is sent only to a flow with an explicit subscription to it, with the workflow's name and the caveat that one run is not the overall result. One successful run is never read as all checks passed.

The effective subscriptions are used by matching, durable delivery validation, polling discovery, and hosted relay interests. Resource/account changes invalidate queued deliveries. The `code-host-` and `tracked-` subscription ID prefixes are reserved for generated subscriptions; there is no `code-host-issue-` prefix. No binding means no automatic subscription; adding one manually does not replay historical events, while the automatic binding of a pull request opened from the stream's branch also routes that pull request's earlier events. Existing definitions without this option keep their explicit subscriptions. Only the primary delivery PR's merge/completion evidence sets the delivered head for `reviewed-merge`/`auto-merge`, though every flagged delivery PR must also be verified merged before finish succeeds; activity on any other tracked resource, including an issue closing, never finishes the stream, clears a wait, or bypasses admission and pauses.

`reviewed-merge` and `auto-merge` verify normalized change-request evidence through the selected adapter when they merge through a pull request. `direct-merge` verifies the full `git.commit` SHA is contained in `git.baseBranch`. A local merge verifies containment in the local base branch with local git and uses no adapter. GitHub-specific link displays and activity rendering can remain provider-specific; the flow engine does not choose credentials or call GitHub directly.

### Noticing a review or a merge without its event

GitHub announces a review once. If that one event is lost, nothing else tells the delivery participant, who ended its turn to wait for it. So while a flow is `completion-ready` and waits for its pull request, the checks watch of that pull request (`pr-checks.ts`, `delivery-read-back.ts`) also reads, in the same GraphQL request:

- each reviewer's latest approval of the current head, or request for changes on any commit;
- whether the pull request was merged or closed.

What the watch has not seen before, and is more than two minutes old, is read in full and published as an event that was [read back](webhooks.md#deliveries-during-an-outage-a-restart-or-an-upgrade). If a delivery had brought the same review, it is dropped there, and if the delivery still comes afterwards, that one is dropped, so nobody hears twice. Otherwise it takes the path of the event it replaces: the author filter applies, an approval of the current head reaches the delivery participant, and requested changes follow `changeEventsTo`. It approves, merges and finishes nothing by itself; a merge goes through [finishing on a verified merge](#finishing-on-a-verified-merge) as usual.

Reviews from more than an hour before the pull request was first watched are not news. Dismissed reviews and review comments without a verdict are not read back this way.

**Cost and delay.** Seeing the verdicts costs no extra request. A new one costs one REST request for the pull request and one for the review, once, also when its event did arrive. The watch keeps its intervals, but a change of the review decision or state in the delivery snapshot brings it forward, so a lost approval is normally noticed within about five minutes. Where the base branch requires no review, GitHub reports no review decision, and it can take ten minutes or a little more.

### Delivery readiness wake

An `auto-merge` delivery participant deliberately does not enable auto-merge before an approval exists on the exact current head, because GitHub retains approvals of earlier heads. It ends its turn at `completion-ready` and waits. Change events (reviews, CI, PR updates) may route to another step through `changeEventsTo`, and GitHub sends no webhook when mergeability turns clean, so without help nothing would wake it once the pull request becomes actionable.

After code-host evidence is recorded for a completion-ready stream (a routed delivery event, or a changed presentation snapshot from the delivery poller), Core re-evaluates its local delivery evidence (`deliveryMergeReadiness` in `apps/core/src/services/workflows/delivery-readiness.ts`). The delivery is actionable only when all of the following hold:

- the flow is `completion-ready` with completion mode `auto-merge`, and the squad policy allows auto-merge;
- the shared delivery classifier reports every designated pull request merge-ready (`external` with `codeHostReason: awaiting-merge`: fresh clean mergeability on the current head, no pending or failed check, no requested changes, no pending human review);
- every open designated pull request has an approving review whose review commit is its current head, from a reviewer whose GitHub `author_association` (recorded on the review event as `authorAssociation` when it is ingested) is `OWNER`, `MEMBER` or `COLLABORATOR`. When the squad's GitHub author filter is on (the default), the review event routed to the stream carries only the reviewed content projection, which omits the review commit and association; `loadDeliveryEvidence` (`apps/core/src/services/workflows/delivery-state.ts`) restores just those two facts from the server-normalized raw source events of the same feedback revision and authority, and proves nothing when those sources disagree. Before this, an author-filtered approval could never count, so the wake never fired. On a public repository anyone can submit an approval, and GitHub keeps a stale approval of an earlier head, so it would still report the pull request approved and clean. An approval from any other association, or with the association missing or unrecognised, therefore never counts (it fails closed). An approval on an older commit (stale), one without a recorded commit, one without a named reviewer, or one later dismissed or replaced by requested changes from the same reviewer does not count either;
- at least one of them does not already show native auto-merge enabled on its current head (from the `autoMerge` fact projected from GitHub pull request payloads).

The stream must also be live (`active`, or parked while it waits for its pull request), unpaused, activated and free of open waits. On a parked stream the wake is recorded as a `delivery-readiness` arrival that asks for capacity; the participant receives it on admission. The recipient is the agent that merged and closed events reach (the `delivery-owner` target, at `completion-ready` the last completed agent attempt), bound to the current flow version. Core sends it one system inbox message (`metadata.source: delivery-readiness`) naming each pull request, its head, the approval commit, the approver and their write-access association, and the check and mergeability state. The message is deduplicated per stream, flow version and set of heads, so repeated events never send a second wake for the same head, while a new head that becomes ready again sends a new one. At delivery the inbox re-checks that the stream, flow version, recipient and readiness are unchanged, so a wake queued before a merge, a new push or a new wait is dropped.

The wake is a hint and grants nothing. Ficus never merges or enables auto-merge itself, and it finishes the flow only once the merge has happened (see [finishing on a verified merge](#finishing-on-a-verified-merge)); the participant re-verifies the live head, the effective approval and all applicable checks (skipped checks are not passes), or that the repository has no PR CI on that head, before acting under its delivery instructions. A pull request the wake reports is usually already mergeable, so `gh pr merge --auto` would merge it at once; the wake text points the participant to [`ficus pr merge`](#queueing-or-merging-an-auto-merge-pull-request-ficus-pr-merge), which merges it only under the approval policy. A merged event no longer needs the delivery participant: the server finishes the stream, and the participant hears about the merge only when that finish is refused. `reviewed-merge` (human merge) deliveries never receive this wake.

### Missed merge reconciliation

A merge can happen while nothing routes it to the flow: the stream did not follow code-host changes at the time (an inline flow stored before the merge-completed default), or the webhook was missed. The delivery poller still watches every followed stream's designated delivery pull requests, and its snapshot reports a merged state read live through the squad's authorized connection; the first poll after a stream starts following reads it too. The same re-evaluation that drives the readiness wake (`deliveryMissedMerge` in `delivery-readiness.ts`) then checks for a missed merge. It applies when all of the following hold:

- the flow is `completion-ready` with completion mode `reviewed-merge` or `auto-merge`;
- the shared delivery classifier reports every designated delivery pull request merged (`external` with `codeHostReason: merged`); a pull request closed without merging is a delivery failure and never counts;
- at least one designated pull request has no routed `pull_request.merged` event, so the delivery participant was never told.

The same evaluation first runs the server's finish ([finishing on a verified merge](#finishing-on-a-verified-merge)), so a merge observed this way finishes the stream like a merged event does, active or parked. The older wake remains only as a fallback for a stream the server's evaluation did not take, for example because its flow version moved between reads: under the readiness wake's eligibility rules (live, unpaused, activated, no open waits, current flow version), Core sends one system inbox message (`metadata.source: delivery-readiness`, `metadata.reason: merged`) per stream, flow version and set of pull requests to the delivery participant, or the squad manager when the flow has none, naming the pull requests and the exact `ficus workstream finish` command. At delivery the inbox re-checks the flow version, recipient and merge evidence, so a wake for a stream that already finished is dropped. No new polling loop is added; the only provider call beyond the poller's budget is the finish's own live verification, made once a merge is observed.

A flow that explicitly sets `followChanges: false` is not polled for delivery. If a merge of all its designated delivery pull requests is still known locally (a recorded delivery state, or a snapshot another stream's poll produced), its `setup` presentation carries `codeHostReason: merged`: the row label reads "PR already merged — finish delivery", and the web delivery setup callout says the pull request is already merged and offers a Check delivery button (the same verified finish as the manual delivery check, for people who may finish the stream) instead of asking for a merge.

### Finishing on a verified merge

The server finishes a stream when its delivery pull request is verifiably merged; no agent turn and no capacity are needed, and it does so for active and parked streams alike (`apps/core/src/services/workflows/merge-finish.ts`). It applies to a completion-ready `reviewed-merge` or `auto-merge` stream that delivers through a pull request, when every designated delivery pull request is observed merged, and to a `pr-review` stream when the reviewed pull request is observed merged or closed. A local merge, `direct-merge` (the agent merges and finishes in the same turn), `review-approval` (a person finishes) and `deliverable` (already automatic) are untouched, as is a paused stream. A pull request closed without merging in a merge mode is a delivery failure for the participant, not a finish.

The observation is a trigger, never the authority. Triggers are a routed merged or closed event, the delivery poller observing a merge no event reported, a hold closing, and the flow reconciler every 15 seconds as the backstop. Each runs the same verification `ficus workstream finish` runs, as the system: every designated delivery pull request merged according to the code host, base and head branch matching the stream (or its head commit proven to be the stream's work), a required merge review approving the merged head, and no stacked dependency holding delivery. Local evidence is read first; the code host is asked only once a merge is observed. A reopened stream keeps its binding and the merged state of its earlier delivery, so reopening records on the flow run every delivery pull request that had already merged or closed (`settledDeliveries`) and the time of the reopen by the database clock (`reopenedAt`). A merged settlement is permanent; a closed one ends when the pull request is seen open or merged again (reopened on the code host), so it can deliver the new pass. A pull request delivered an earlier pass when it was settled at the reopen, or when the code host says it merged before the reopen (a stream canceled with its pull request open, merged anyway and then reopened settles nothing at the reopen; finish records it as settled when it finds this). The code host reports merge times in whole seconds, so the reopen is compared at that resolution and a merge in the same second counts as the new pass's. The server never finishes a pass on a primary delivery pull request an earlier pass delivered, and the missed-merge wake never tells the participant to finish on one. When the pass opens a new pull request from the stream's branch, the binding moves to it (see [Work streams](work-streams.md#delivery-pull-requests)) and the server finishes the pass when it merges. An agent's `finish` on the old pull request first looks for that new pull request, and otherwise accepts the old merge only while the stream's branch head (read in the squad runtime, or on the code host when that fails) is the merged head or is contained in the base branch, so a pass that changed nothing can still finish, including after its branch was fast-forwarded to the base. Another designated delivery pull request an earlier pass merged (a docs pull request, for example) stays merged and does not block a later pass.

A delivery pull request can be designated while a finish is asking the code host. The finish, the server's or an agent's, compares the pull requests it verified with those designated when it records the result, and the transaction that marks the stream done checks, under the stream's row lock, that nothing changed since. A pull request designated in between leaves the stream open: an agent is told to finish again, and the server tries again once every designated pull request is observed merged. Designating one on a stream that is already done is refused with `409`. Because a primary pull request may merge before the last step completes, and the server then finishes as soon as the flow is completion-ready, the last agent step's assignment tells it to designate any other delivery pull request before it submits its outcome.

A hold closing is noticed at once on every path that closes one: a manual wait, review or input request resolved, a question answered, dismissed or re-scoped away, a dependency edge removed or satisfied by an edit, a reopen (all announced by `workStream.updated` after they commit), a question closed because its asker terminated, a dependency finishing or being canceled, and admission unlocking a `ready` dependency because its pull request is open. Each tries the stream in the background, never inside the request that closed the hold, and one attempt runs per stream at a time. Any path not listed here is picked up by the reconciler.

Open waits at the moment of the merge follow one rule, the same for active and parked streams:

- **Waits the crew opened for itself close with the finish**, in the transaction that marks the stream done: questions asked by the flow's agents, attempt-scoped waits, recovery waits and flow-owned waits such as the delivery approval. Each closes as `cleared` with the note "Delivery pull request merged". A question is closed, not answered: it is dismissed with the reason `delivery-merged` and stays in history marked that way.
- **A hold from outside the crew, or a crew request a person must settle, keeps the stream open**: a wait a person, the manager, an operator or an agent outside the crew opened, a question asked by such an agent, any dependency wait, a system wait no crew member opened, and a review handoff or typed decide or provide request the crew addressed to a person. A merge, especially an auto-merge, is no evidence that the person saw such a request. The stream stays at completion-ready showing its wait with **Merged; held by ...** beside it, naming who holds it (a person or agent by name, the manager, an operator, or a dependency as `#1870`; a question is named by the agent that asked it). The names come from the delivery presentation's `explanation.heldBy` (see [work stream status presentation](work-stream-status-presentation.md)). The owner is told once which holds keep it open. What happens when the last one closes depends on how it closed (see below).
- The owner (the stream's owner agent when it is not in the crew, otherwise the squad manager) is told once which of the crew's waits the merge closed, so a question about follow-up work is not lost silently. These notices use `metadata.source: merge-finish`.

**How the last hold from outside the crew closed decides who finishes.** The server finishes a merged stream on a hold closing only when every hold from outside the crew that closed since the merge was observed (or, without a merge time, since the flow reached its current version) was an approved review gate. Any other close is a decision the server does not act on: a review sent back, an input request decided with any option, a question answered or dismissed (or re-scoped away), a manual hold cleared. Then the stream stays at completion-ready, and the delivery participant, or the squad manager when the flow has none, gets one system message (`metadata.source: merge-finish`, `metadata.reason: decided`) naming the merge, each decision and its note, and the finish command; it decides whether to finish or propose follow-up work. The message is sent once per flow version and set of decided holds (its idempotency key), so event bursts and reconciler passes neither repeat it nor finish the stream, and they make no code-host request. A later approval does not undo an earlier decision. On a parked stream the message waits for admission, like a refusal. While any hold is still open the stream shows **Merged; held by ...**; once none is and a decision was made it shows **Merged; delivery participant decides** (`explanation.mergeDecided`), not "finalizing delivery".

A dependency closing is not a decision about this delivery: its work finished, its pull request opened (a `ready` edge), or someone removed the edge. A merged stream whose only closed holds are dependencies finishes at once. On a flow stream a review wait is approved through the flow, not through `resolveWait` (which refuses to approve one), so in practice the approval that finishes is a review wait closed as `approved` by the flow or a merge review.

When verification refuses for a reason that needs judgement (the pull request does not match the stream, the merged head is not the approved one, a required merge review was never approved, another designated delivery pull request the code host reports open although it was observed merged), the delivery participant, or the squad manager when the flow has none, gets one system message (`metadata.source: merge-finish`, `metadata.reason: refused`) with the refusal and the finish command, and the crew's waits stay as they were. It is sent once per flow version and observed delivery state, so the same refusal is not verified again on every pass, while a new observation earns a new check. On a parked stream the message waits for admission and is handed over then. Only refusals that verification marks as judgement (`FINISH_REFUSED`) are sent. Anything else is not a judgement about the delivery: when another finish already completed the stream or its flow moved on, the server leaves it; otherwise (the code host could not confirm the merge, a stacked dependency still holds delivery, an unexpected error) it tries again. Those retries back off on the reconciler, from 15 seconds doubling to at most 30 minutes, while a new event or a hold closing still tries at once. The schedule is stored (`merge_finish_retries`, one row per stream, counting one flow version), so a worker restart neither retries at once nor resets the count, and a row goes when the stream finishes, leaves the candidates or is no longer observed merged. After six consecutive deferrals in a flow version that are not a stacked hold, the owner is told once per flow version (`metadata.reason: unverified`), for example to restore the squad's code-host connection.

### Assigning reviewers

In a work stream, use **Assigned reviewers** to choose eligible people. Each person needs `workstreams:review` for the squad. Any one assigned reviewer can decide. With no one assigned, the filter allows any user with review permission.

```bash
ficus workstream reviewers --squad <squad-id>
ficus workstream update <stream-id> --reviewer <user-id> --reviewer <another-user-id>
ficus workstream update <stream-id> --clear-reviewers
```

`--reviewer` replaces the list on update and can also be passed to `workstream create`. Assignment requires `workstreams:update` on existing streams. Admin and Operator roles have this permission; custom roles can grant it separately from reviewing.

#### When no assigned reviewer is active

An assigned reviewer is **active** while their account exists and is not deactivated, and they hold `workstreams:review` in the stream's squad. Someone removed from the squad (their squad role taken away) or whose role lost `workstreams:review` is inactive, the same as a deactivated or deleted account.

When a stream names assigned reviewers and every one of them is inactive, its assigned-reviewers approvals would otherwise be stuck. They fall back to:

- the stream's **owner**: the person who requested it (`requestingUserId`), if they have review permission in the squad;
- **admins**: anyone holding every permission (`*`) in the squad.

Other reviewers still cannot decide, and while even one assigned reviewer is active there is no fallback. The fallback ends as soon as an active reviewer is assigned or an inactive one becomes active again. Gates that take any reviewer (`reviewers`) and decision steps are unaffected.

The rule is the shared `mayDecideWorkflowGate` / `workflowGateDecisionBasis` in `@ficus/shared`, which Core enforces on every decision (the advance command, review consultations and Action Center items) and every client uses. Core sends the inactive reviewers on list and detail work stream responses as `inactiveAssignedReviewerIds` (omitted while all are active); clients that do not read it, or servers that do not send it, behave as before. While the fallback applies:

- the review screen (on the web and in Farm) tells the owner or admin why they may decide ("No active assigned reviewer; you can decide as the owner") and asks them to assign an active reviewer, and tells anyone else that only an admin or the owner with squad review permission can decide;
- the gate shows as "Waiting on you" for an eligible owner or admin. The Action Center card also tells them why they can decide and asks them to assign an active reviewer. Progress names the approver as "Admin or owner with review permission";
- a work stream with an assigned-reviewer gate shows a warning. Editors with `workstreams:update` see where to assign an active reviewer; other viewers are asked to contact an editor. The reviewer list marks inactive reviewers "no longer active", and the warning clears once an active reviewer is assigned or becomes active again.

Editor tool revisions increase after every graph edit, including Undo and Redo. Applied edits return the confirmed revision and history availability, so the assistant can chain edits without an extra read. A queued backend edit must still be acknowledged by the open page. Routine reads contain the current draft and revision; the assistant can request the editing contract, agent types, or integration output catalog with `include`, filtering outputs by `integration` when needed.

## Automatic worktree cleanup

New work streams default to `autoCleanupWorktree: true`. The API accepts only a
boolean; CLI create/update accept `--auto-cleanup-worktree true|false`. The web
stream detail shows the effective setting and cleanup status, with changes
restricted to users who can update the stream. Set false to retain the worktree,
including after delivery while no removal is in flight. No-worktree streams are harmless no-ops.
Historical rows default false; explicit later opt-in does not invent ownership
or missing delivery proof.

**Agent guidance.** The always-loaded `squad-rules` Git Worktrees section keeps
only what must hold before an agent looks anything up: confirm the assigned tree,
request the typed `git.worktree` input instead of working on the base branch,
never recreate or reuse a path the platform is removing or has removed, and
`ficus workstream cleanup retain` keeps a tree. Ownership diagnosis (`owned`
versus `current`, a null cleanup job, retain-first manual removal checks, uncertain
removals) is owned by `ficus workstream cleanup --help` and the guidance lines
printed by `cleanup inspect` and `cleanup retain`. `scripts/worktree-guidance.test.ts`
checks the composed prompts.

Successful committed delivery creates a durable cleanup intent. A separate
startup/periodic worker attempts prompt asynchronous cleanup after associated
executions settle, with bounded retries. This does not delay or undo delivered
`done`. Dependencies protect the tree while a dependent is nonterminal (including
paused, parked, queued, or externally waiting work), while a `done` dependent's
flow attempts or pending starts have not settled, or while any dependent's
associated executions have not settled. Cancel leaves flow attempts as they
were, so a `canceled` dependent's leftover running attempt does not block
cleanup; its executions are still fenced. While a dependent holds the tree, each
retry reads the dependents from the database first and defers for a minute without
contacting the sandbox or the code host; delivery is verified only once none is
found, and the removal claim checks the dependents again under its locks. The
tradeoff is that a problem only verification or the claim finds, such as a
delivery that can never be proven, unresolved evidence or another stream attached
to the tree, is not reported until the dependents clear; binding mismatches are
still checked first. Nothing can be removed meanwhile, so this only delays the
notice; verifying once when a dependent wait begins would surface it sooner if
that ever matters. A settled `done` or `canceled`
dependent's old dependency link no longer blocks retries; the link remains in
history. Explicit worktree/source-repository attachments still block
cleanup even on terminal streams. During uncertain removal, dependent restarts
and mutations are fenced too. Unrelated executions continue. Undeclared cross-stream shell access is outside this
cooperative model: register shared use and do not interfere with cleanup paths.
Metadata-only worktree and source-repository attachments are resolved read-only,
including symlink aliases. Unresolved or concurrently changed identities defer
removal. A new binding during an uncertain/completed cleanup may require the
runtime to be available to prove its identity; otherwise it returns a conflict
without changing the binding. Unchanged retention settings remain editable
without this runtime check.

For pull request delivery, cleanup re-reads the merged pull request and its exact
head ref (`refs/pull/<n>/head`, which survives deletion of the head branch) through
the squad's code-host connection, and both must name the delivered head. Refusal
reasons name what was observed: the pull request's merged state, head and base
against what cleanup expects, or which ref had no commit or a different one. When
the code host could not answer at all (no usable credential, rate limit, network
or 5xx), the reason says so with a short code such as `http_502` instead of
reporting the delivery as disproven. Every refusal keeps the worktree and retries.

Only a newly platform-provisioned dedicated worktree qualifies. Metadata-only or
manually created paths are not ownership evidence. Before removal, the platform
revalidates canonical Git identity, authoritative delivered head, live merge
status and remote recoverability (including squash merges). A delivery PR whose
head branch has another name qualifies only through the commit match finish
recorded for that exact head, and only while the stream's branch still points at
it (see "A delivery PR from a differently named branch" in work-streams.md).

Legacy work-stream `files` records are preserved, not detached or moved by cleanup.
A nonempty list no longer blocks cleanup merely because it exists: each entry must
be an accessible, existing regular file verified outside both the exact candidate
worktree and its private Git directory, within the owned squad workspace. Absolute
paths and paths relative to that workspace are supported. This verification runs
in the squad sandbox that performs removal, not on the Core host. Missing paths,
malformed records (including object-shaped legacy entries), parent traversal,
symlinks anywhere in the resolved path, and nested workspace mount points along
the evidence path fail closed. A mount point at or beneath either deletion root
(the worktree or its private Git directory) also retains the tree: Git could
otherwise unlink external evidence through that mount even when its ordinary
external path crosses no mount. These mount checks run at observation and both
runner rechecks. Prefix-collision siblings are not treated as children of the worktree.
The external-evidence correction currently requires Linux with readable
`/proc/self/mountinfo`; unsupported or inaccessible mount identity keeps the tree.
Observation is bounded to 1,000 paths, 4,096 characters per path and 65,536
characters of serialized records; larger lists also retain the tree.

The final lifecycle transaction compares the complete `files` list with its
runtime observation under the existing squad/stream locks. A changed list defers
cleanup, and supported updates to that stream remain fenced once removal is
claimed. The exact operation persists file and ancestry identities, then checks
them on runner entry and immediately before Git removal. Changes, inaccessible
files or newly introduced aliases retain the worktree. Evidence records, Git
bindings, delivered state and recovery metadata remain unchanged. This does not
change separate uploaded workflow-attachment storage or add cross-stream file
sharing registration; shared tree use still requires a registered binding.

These are cooperative lifecycle fences, not an atomic filesystem transaction:
path-based `git worktree remove` cannot exclude arbitrary unmanaged filesystem or
mount mutations after its final check. Do not modify cleanup-owned paths outside
supported lifecycle operations. No guarantee is made against hostile concurrent
writers, a remote storage provider's hidden aliases, or a changing mount namespace.
Uncertain operations and immutable failed receipts keep their existing fences and
recovery behavior; external evidence is not a recovery override.

Two kinds of Git data block removal:

- **Uncommitted changes:** modified or staged tracked files, untracked files that
  Git does not ignore, tracked files hidden by `assume-unchanged`/`skip-worktree`
  index flags, and in-progress Git operations (merge, rebase, cherry-pick, revert,
  bisect) or worktree-local refs and reflogs.
- **Unpushed commits that cannot be archived:** any commit reachable from the
  worktree's HEAD reflog, `ORIG_HEAD` or a leftover `REBASE_HEAD` that no surviving
  local branch, tag, remote-tracking or archive ref contains.

Rebased, force-pushed or abandoned history (for example pre-rebase commits of a
squash-merged branch whose remote was deleted) exists only in that reflog, which
removal destroys. Instead of blocking cleanup forever, the runner first archives
the independent tips of that history as shared, content-addressed refs
`refs/ficus-archive/<worktree directory name>/<commit>` in the main repository
(a stable hash of the worktree path replaces a directory name Git rejects in refs)
(outside `refs/heads`, so branch lists stay clean). All tips are created in one
atomic `git update-ref` transaction, verified, and the reachability check is then
repeated with the archive included; removal proceeds only if it passes. Retries
reuse a matching archive ref and never overwrite a different one. Any write or
verification failure keeps the worktree, as before. The success reason recorded
in `ficus workstream cleanup inspect` names the archive prefix. List archived
commits with `git for-each-ref refs/ficus-archive/`; delete one with
`git update-ref -d <ref>` once it is no longer needed.

Files Git ignores (`node_modules`, `dist`, `*.tsbuildinfo`, `.test-db-port`, caches)
do not themselves block cleanup; they are deleted with the worktree unless
protected by the declared-evidence checks above. Leftover Git scratch
files (`COMMIT_EDITMSG`, `FETCH_HEAD`, `AUTO_MERGE`) are also discarded. Separate
correctness guards still defer removal: a primary checkout, a changed directory
identity or registration, a locked worktree or Git lock file, a changed delivered
head or branch, and committed submodules.

If the worktree's project-scoped test database is still running (the Compose
project `ficus-test-<hash of the worktree path>`, recorded by `.test-db-port`), cleanup
stops it with `docker compose -p <project> down --volumes` right before removal.
Only containers carrying both that project name and this worktree's
`dev.ficus.test-db.repo-root` label are touched. If Docker cannot confirm the
project state, the label belongs to another path, or the teardown fails, cleanup
defers with that reason and retries. Cleanup never deletes branches, remote refs,
caches, other Docker resources, or arbitrary directories.

Deferred jobs retry automatically with capped backoff (at most hourly), so a
worktree that was previously deferred only for ignored files becomes eligible on
its next retry without manual action.

`worktreeCleanup` exposes status, actionable reason, retry timing and operation
ID, without private removal inputs. Exceptional blockers are deduplicated owner
notifications, not approval requests for every cleanup. A durable operation
marker and terminal receipt make non-destructive reconciliation safe after restarts or lost responses.
Unknown/partial removal keeps the same-worktree reuse fence: a missing directory
alone is **not** proof that a late command cannot arrive. Never reset that fence
or delete its marker to force reuse. Reopening after successful removal is
explicitly blocked; provision a new stream instead. Git and delivery metadata
remain available after reclamation. Reopening before removal invalidates old cleanup
decisions; a fresh delivered transition captures fresh proof and re-arms the intent.
Retention changes also invalidate stale reconciliation snapshots. No reclaimed-byte estimate is reported,
because hardlinked dependencies can make summed sizes misleading.

The owner (or the squad manager when the stream has none) gets a "Worktree cleanup
retained" inbox notice only when someone needs to act or investigate, once per
distinct reason. `classifyCleanupHold` in `worktree-cleanup-notice.ts` sorts each
held job by the fixed reasons in `worktree-cleanup-reasons.ts`, which the store,
reconciler and delivery check also write:

- **Actionable, notified at once:** status `retained` or `error`, any reason
  starting `Automatic reconciliation stopped:`, binding or attachment conflicts,
  worktree state that must be retained, every delivery refusal except a code host
  that did not answer, and any reason it does not recognize.
- **Dependent waits, notified once they last:** a live dependent (`Another live
work stream depends on this worktree`) after 72 hours, since stacked work often
  runs for days, and a done dependent whose flow attempts or pending starts have
  not settled after 24 hours, since those normally settle in minutes. The notice
  names each dependent stream holding the worktree, so the recipient knows what to
  finish, cancel or retain; a different set of dependents is a new notice.
- **Transient, notified once they last 24 hours:** unresolved attachment or
  evidence identities, unavailable verification, a code host that did not answer,
  and a `removing` job without a terminal receipt. A `removing` job without the
  stop marker always counts as an in-flight removal, whatever the runner reported;
  after `MAX_CLEANUP_RECOVERY_ATTEMPTS` it stops and is notified as actionable.
- **Expected, never notified:** unsettled associated executions and a fresh
  removal claim.

Waits are timed from when the current hold began, in the job's `holdClocks`, which
only the notice reads. The transient clock restarts after any non-transient
reason, so time behind a dependent never counts toward a later transient hold. The
dependent clock is kept per reason and restarts after any other reason. Cleanup
reads the dependents before it verifies delivery, so a code host blip cannot
interrupt a long dependent wait. Because the clock is per reason rather than per
dependent, a dependent wait notice says how long the worktree has been held and
notes that a named dependent may have joined later. Redelivery, reopening and
retention changes clear both clocks. The job's status, reason and `cleanup
inspect` output are unchanged.

### Inspecting and recovering mismatched worktrees

`ficus workstream cleanup inspect <id> --json` (GET
`/api/workstreams/:id/worktree-cleanup`, requiring squad `workstreams:read`)
returns the original `owned` creation receipt, `current` Git bindings,
`bindingsMatch`, cleanup status, and a snapshot `recovery` state. It performs
only database reads; it does not start a sandbox. `owned: null` means no
platform-created ownership was recorded. `cleanup: null` only means no cleanup
job exists yet. Work stream JSON stores Git configuration under `metadata.git`,
not a top-level `git` field.

Normal updates reject changes to a platform-owned repository, worktree or branch,
including `set-meta` writes. Unrelated metadata and retention updates still work
for historical mismatches. New work needing another checkout belongs in a new
work stream; the original ownership receipt is never silently transferred.

For a historical duplicate-folder mismatch:

1. Inspect original ownership and current bindings for each affected stream.
2. Run `ficus workstream cleanup retain <id>`. This uses the existing permission-checked
   PATCH with `autoCleanupWorktree: false`. The lifecycle transaction invalidates
   stale cleanup claims, including after delivery. If removal already started, it
   returns a conflict instead; never clear that operation's markers manually.
3. Verify the response and inspect again. `retained` means automatic removal is stopped,
   not that the folders are disposable. Keep automation disabled during manual work.
4. An authorized operator may remove only exact unused paths after fresh checks for
   live users, registered sharing, uncommitted changes, and unpushed
   commits. Retain active/open-PR working trees and branches. Keep any uncertain data.

No ownership or delivery records need to be rewritten to stop automatic cleanup.
Retention itself deletes nothing. It cannot undo successful reclamation or make
an uncertain removal safe. Do not re-enable automatic cleanup for a divergent or
manually removed tree: its original identity and delivered-head checks still apply.

### Reconciling fenced removal operations

Only a fresh transactional claim dispatches `git worktree remove`. Recovery of a
persisted operation never redelivers deletion. The original ownership, operation
ID, input digest and terminal receipt are not rewritten by reconciliation.

Automatic recovery uses capped backoff and stops at five total claim/recovery
observations with status `error` and the durable reason prefix `Automatic reconciliation stopped:`. The historical `attempts` counter also includes
preflight deferrals, failed runtime calls and receipt replays: it is **not** a
count of destructive commands. An older operation already above the limit gets
one non-destructive observation before blocking. This error state stops automatic retries,
not the ownership, execution, dependent or attachment fences. Its retry timestamp
is historical scheduling information, not a scheduled retry. An incomplete legacy
`removing` row without an operation ID remains `removing` with the same stop
prefix; missing identity must not release its fence. Owners receive a
deduplicated notification with the reason and supported commands.

An authorized operator can perform another observation with
`ficus workstream cleanup reconcile <id>` (POST
`/api/workstreams/:id/worktree-cleanup/reconcile`, requiring squad
`workstreams:update`). This does not start an unclaimed job or reset a retry
budget. It may write durable cancellation or reconciliation proof; it is not a
read-only inspection. It never dispatches a new `git worktree remove`; the only
files it can delete are the leftovers of a removal that already ran, and only
after proving them regenerable (rows below).

| Runtime evidence                                                                                                                         | Reconciliation result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No operation marker exists                                                                                                               | Atomically acquire the **same** exclusive marker and seal a terminal cancellation receipt. A delayed removal request can only replay that receipt. Retain the directory; do not delete it. The cancellation uses the legacy `failed` receipt status so even an older dispatcher keeps its fence; separate reconciliation proof records retention.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| The recorded repository path is now a compatibility symlink to another checkout, and the real repository has no marker for the operation | The operation never started: every runner refuses a non-canonical path before writing its marker. Once no live holder remains (see the no-receipt row), seal it in the real repository with a tombstone marked as an alias seal and record retention with a reason naming both paths. The worktree is not touched; ownership is unproven, so an operator decides what to do with it. Any other marker behind an alias stays uncertain.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| A success or retention receipt exists with the exact operation ID and input digest                                                       | Recover that terminal outcome.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| A failed terminal receipt exists; the original directory identity and linked Git registration are intact                                 | Write a separate immutable `reconciliation.json` proving retention. Do not modify the failed receipt or delete dirty, unpublished or attached work.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| A failed terminal receipt exists; both the owned directory and private Git directory are absent and no worktree registration remains     | Record separate terminal removal proof. Do not infer success from directory absence alone. A concurrent reconcile may have just renamed the leftovers to `<worktree>.reclaim-<operationId>` and can still rename them back if its final proof fails, so while another runner for this operation is alive (Linux only; elsewhere nothing renames) or that reclaim directory exists, stay uncertain; the next reconcile restores the reclaim directory and proves everything again.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| A failed terminal receipt exists; the owned directory (same identity) remains but its private Git directory and registration are gone    | If this operation's own removal never began (no `removal-started` record, written immediately before `git worktree remove`, and the failed receipt is reconcile's own tombstone), something else removed the Git records, for example a manual prune: record retention and leave the directory untouched. Otherwise, while any other runner for this operation is alive (a concurrent reconcile or a delayed original request, both visible by the operation ID in their command line), stay uncertain and rename or delete nothing, so one runner never undoes another's proof. Otherwise Git's deletion pass ran and stopped part-way (it stops at the first file it cannot delete, then still deletes the private directory). Finish it only when every leftover is provably regenerable. First: the delivered head is still on a surviving branch, tag, remote or archive ref; no mount is inside; no process of the runtime user has a working directory, open file or mapping there; and Docker answers every question (the test database has no containers and no running container mounts the directory). Docker missing or failing refuses. Then rename the directory to `<worktree>.reclaim-<operationId>` so nothing reaches it by its old path, and on that name prove its identity, that no mount or live user appeared, and that each leftover is an unchanged tracked file or ignored output compared with the head (ignore rules from already-deleted `.gitignore` files are read from a private index built from that head). Only then delete it and record terminal removal proof. On any refusal, rename it back and stay uncertain with the specific reason (for example the first modified or untracked path). A reconcile interrupted after the rename restores the directory first and proves everything again. Ignored files are deleted exactly as a normal removal deletes them, so ignored but valuable data (an `.env`, a local database) is not protected by either. |
| The owned directory remains with its Git registration but without its `.git` file                                                        | Removal was interrupted before Git deleted its private directory. Stay uncertain and ask an operator to check the leftovers, run `git worktree prune` in the repository, and reconcile again.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| An exclusive marker exists without a terminal receipt                                                                                    | Remain uncertain while any process of the runtime user carries the operation ID or the worktree or private Git directory path in its command line (an orphaned `git worktree remove` outlives its runner), or uses either directory; age and a missing process reply do not prove it stopped. A path matches only when it ends on a component boundary, so `/w/73` is not named by `/w/738`; anything may precede it (`-C/w/73`, `file:///w/73`), which errs toward refusing. An unreadable process of that user refuses, except zombies (which hold no files) and the user's systemd manager and its `(sd-pam)` helper, recognised by systemd having placed them in `user@<uid>.service/init.scope` (the manager parented to pid 1), never by process name. Because `user@<uid>.service` is delegated to the user, a user service could move itself into that scope and make itself non-dumpable to pass as the helper; that takes deliberate action by the runtime user, who can already change the leftovers directly, so it is accepted rather than guarded by a name or start-time heuristic. These process-table checks exist only on Linux; elsewhere the take-over and the rename or delete paths stay uncertain, while outcomes that leave the tree alone (sealing an undispatched claim, retaining an intact tree, recording proven absence) still settle. Once no holder remains, seal the operation with the same immutable `failed` tombstone and settle from runtime state with the rows above.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Runtime unavailable, mismatched identity/bindings, a replacement directory, or any other residual                                        | Keep the fence with the specific reason; after the automatic limit, remain fenced with automatic reconciliation stopped.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

`retained` is a settled recovery status, distinct from `deferred`. It stops
future automatic removal while preserving the operation ID and original removal
input. Re-enabling the stream's automatic-cleanup preference cannot re-arm that
settled operation. A retained resource may be inspected and explicitly opted out
with `cleanup retain`; its folders are not thereby disposable. Source branches,
archive refs and delivery history remain untouched by recovery.

Safe operator sequence:

1. Use `cleanup inspect` to read original ownership, current bindings and the
   operation ID. Do not change bindings to match a different checkout.
2. If there is an unverified operation, obtain authorization for reconciliation
   of that exact resource, then use `cleanup reconcile` and inspect the result.
   Repeated commands are safe but cannot manufacture missing proof.
3. For stopped-error or `in-flight` results, exclude the resource from all manual
   cleanup, retention overrides and path reuse. Preserve markers, receipts,
   branches, security archives and recovery bundles. Escalate the missing proof;
   do not clear database fields, force removal, or expire the operation by age.
4. For settled retention, disable the automatic-cleanup preference and use the
   fresh live-use, dependency, attachment, dirty/unpushed-work and exact-path
   checks above before any separately authorized manual cleanup.

Compatibility symlinks for renamed repositories still fail closed. The existing
ownership receipt records the worktree inode, but not an inode for the primary
repository or common Git directory. Resolving an old repository path through a
new symlink is not independent proof that the same original repository was
renamed. Recovery does not rewrite the receipt or trust a different tree merely
because its path or copied operation records look familiar. A missing legacy
terminal receipt, partial deletion, or an unproven repository rename remains a
blocker requiring separately authorized investigation. Merging this source change
does not deploy it or authorize reconciliation/deletion of any existing resource.
