# Human decision briefs and queued reviews

A decision brief is the producing agent's round-specific explanation for a person making a decision. It does not replace `evidence`, grant permissions, clear sequencing holds, or change the gate's instructions. Managers keep instructions about the **kind** of gate; durable constraints belong in the stream description.

## Completion contract

`ficus workstream advance` accepts `decisionBrief` on `action: complete` alongside the independent `evidence` string, and on `action: return` alongside the independent `feedback` string. The object is required for an **agent-produced** completion whose effective chosen route enters human approval, including authorized explicit returns, completion return/resume overrides, immediate parallel destinations, early arrivals at a human join, and queued gate starts. It is optional otherwise. Producer kind comes from the pinned step, not the caller's identity. An operator completing or returning an agent step has the same obligation. Explicit returns retain their existing declared/flexible path authorization and `resumeAt` semantics; neither human/model returns nor agent-to-agent returns gain a mandatory brief. `--attach` is available on `complete` and `amend`.

```json
{
  "action": "complete",
  "expectedVersion": 3,
  "attemptId": 4,
  "outcome": "ready",
  "evidence": "The design and fallback verification are attached in staging-design.md.",
  "decisionBrief": {
    "what": "The staging migration design, which keeps the existing reader during rollback.",
    "why": "The fallback preserves existing readers, and the staging rehearsal passed with both read paths.",
    "risks": "Two temporary read paths increase maintenance work.",
    "limits": "Approval covers implementation for `cache-stage-example` only, not production deployment or deletion. Sequencing holds must still clear before execution."
  }
}
```

On a later round of the same gate (after an earlier decision), the brief also carries `changes`, for example `"changes": "The earlier review requested a retained staging reader. This revision preserves it during rollback; production scope is unchanged."`

| Field     | Required                                   | Maximum characters | Screen label                        | Meaning                                                                                                                                                                           |
| --------- | ------------------------------------------ | -----------------: | ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `what`    | Yes                                        |                500 | What you're approving               | One or two plain, history-independent sentences: the change and what it does.                                                                                                     |
| `why`     | Yes                                        |              1,000 | Why                                 | The reasoning and supporting evidence only, with no verdict. An agent sends work to a gate only when it recommends proceeding, so "Approve." adds nothing.                        |
| `risks`   | Yes                                        |              1,600 | Risks and tradeoffs                 | Principal risks, costs and tradeoffs being accepted.                                                                                                                              |
| `limits`  | No                                         |              2,400 | Limits                              | What approval does not allow beyond the gate's normal effect, or exact resource IDs when the scope is not obvious. Omit it when there is nothing to add.                          |
| `changes` | Only after an earlier decision on the gate |              2,000 | What changed since your last review | Last decision, why work returned or an execution failed/stopped, and what changed. Required after an earlier decision on the same gate in this stream; refused on a first review. |

All values are strings, trimmed only at their outer edges, with at least one character. Length limits use JavaScript UTF-16 length after trimming. Nulls, arrays, scalar coercion, empty optional fields and unknown keys are rejected. A supplied optional brief is validated too.

Briefs written with the field names used before this schema (by an older CLI or an agent mid-step, or stored in runs recorded earlier) are still accepted and shown under the labels above. Submissions are recorded with the current names, and `ficus workstream flow` shows recorded briefs with them too; stored runs are never rewritten. The mapping lives in `packages/shared/src/workflow-decision-brief.ts`. An earlier-named `changes` on a first review is dropped rather than refused, because older prompts asked for it on every review.

An earlier decision includes an empty-note approval and a human return for rework. Canceled gates, model decisions and merely opening/clearing a wait do not count. Historical pinned step kind and the exact gate step ID determine identity, not today's title. Earlier decisions remain relevant after reopening the stream. New decisions store their settlement version; legacy ordering can use stored transition receipts without rewriting history.

### Readable prose

Write every text field in normal, readable prose with normal spacing and complete words. Never remove spaces, run words together, invent abbreviations, or use telegraphic shorthand to save tokens or length. When material is long, use headings, bullets, or a linked file instead of compressing it. Preserve exact identifiers, code, URLs, paths, and quoted source material; the rule governs authored prose, not literal data.

The deterministic linter applies **only to these new fields**, not every existing write. It masks code, link destinations, URLs, paths, UUIDs, hashes and explicitly quoted source spans. It requires explanatory prose (at least three Unicode word segments for `what`, two for other fields), rejects control characters other than tab/newline/CR and the invisible separators U+200B/U+2060/U+FEFF, and rejects high-confidence compression outside literals:

- Sentence punctuation followed immediately by a Latin word without spacing (normal abbreviations and decimal/version numbers are preserved).
- An ASCII alphabetic run longer than 32 characters, or a lower/camel-case token with at least three word boundaries, such as `approveTheExactRetryPacket`.
- The shorthand tokens `pls`, `plz`, `thx`, `apprv`, `reqd`, `rdy`, `b4`, `w/`, `w/o`, and `b/c`.

`what` additionally rejects headings, lists and fenced blocks, and uses Unicode sentence segmentation to reject more than two sentences. Terminal punctuation is optional. Technical acronyms such as API, SQL, CI, PR, GB and GiB are allowed. Delimit exact identifiers with backticks if they resemble compressed prose. Literal bytes are never repaired or rewritten. This conservative linter is not a grammar, factual-accuracy or authorization judge; the full prose rule still governs authoring and review.

Literal detection deliberately tolerates ambiguous lowercase dotted words: `Approve the retry.proceed with staging now.` and `Approve the change.then deploy it to staging.` still pass. Private hostnames and resource suffixes need not be public TLDs. A capitalized continuation followed by an imperative in `Approve the change to main.ts.Then deploy it now.` is flagged, while explicit file/host/resource contexts, paths, URLs, emails and inline code remain literal. For short prose such as `Approve this.then deploy.`, the existing minimum-word refusal names the likely run-on token; genuinely short ordinary prose still asks for an explanatory sentence. This is a contextual backstop, not a domain allowlist or a suffix blacklist.

Shape/length/prose errors are HTTP 400 issues at `command.decisionBrief.<field>`. The field messages name readable prose, `1–<limit> characters`, or the one/two-sentence requirement for `what`. Conditional failures are HTTP 409:

- `A decisionBrief is required for outcome '<outcome>' because it sends this agent's result to human approval '<gate-id>'.`
- `A decisionBrief is required for return to '<gate-id>' because it sends this agent's result to human approval '<gate-id>'.`
- `decisionBrief.changes is required because human approval '<gate-id>' has an earlier decision (attempt <id>).`
- `decisionBrief.changes is only for a gate with an earlier decision. Remove it on a first review.`

All effective target gates are checked, not just the first or an obsolete definition. Validation rejects before persistent state, waits, receipts, participants or dispatch writes. CLI contextual preflight checks both complete and explicit return commands before posting, and runs before completion attachment uploads; exact closed-attempt request-ID retries still reach the server receipt. Existing identity, version, permission and wait authorization remain authoritative.

## History, provenance and non-agent arrivals

The producing source attempt stores `decisionBrief: { value, submittedVersion, contexts }` in existing run JSONB. Contexts retain the target gate ID, previous decision attempt, return IDs, revision versions and bounded interruption facts. The destination round stores an immutable `reviewBrief` reference: gate-specific authored source IDs with optional separate `carriedSourceAttemptIds`, one carried-forward source ID, explicit `none`, or a legacy marker. Context target IDs classify join sources independently of branch arrival order. Queued starts preserve the binding; pre-deploy queued targets without one retain legacy rendering when admitted. When an agent settled before briefs existed and a human branch closes its join afterward, the new gate also retains legacy presentation if no eligible authored or carried brief exists. This uses the absence of both brief and settlement-version metadata on the nearest completed agent, within the same causal/epoch/restart boundaries; it does not search unrelated sources. No migration or backfill rewrites existing gates, evidence, instructions or decisions.

Flow inspection includes `reviewContexts`, keyed by active producer attempt ID: target outcomes, optional `viaReturn: true` for an authorized explicit return target, previous decision notes, causal return feedback, revision reasons and exactly attributed failed/stopped execution facts. Producers receive this context on both inbox and inline assignments and must refresh `workstream flow` immediately before submission to see same-attempt retries. Receipt timestamps bound the interruption interval after the latest decision, even when a parallel producer started earlier; return history uses settlement versions rather than creation order when available. Execution reads use the existing agent/status/start-time index, the exact stream ID and the flow creation time as a lower bound, returning at most 200 newest failed/stopped executions from causal agents. Only the structural `failureClass` is exposed; `failureReason`, raw errors, logs, transcripts and unrelated executions are not included. An application-level safe abort in a successfully completed execution remains described by its evidence, not invented as a failed execution.

Human-to-human and automatic-model routing have **no new authoring requirement**. For their human gate destination, the most recent eligible brief is displayed read-only with **Carried forward from an earlier step** and **Prepared for an earlier step; this is not a new decision brief for this gate.** Original source step/attempt and scope remain visible. If none exists, the screen says **No decision brief for this gate** with the gate's own message.

The runtime has no separate global multi-step flow-attempt ID: the boundary is the current causal producing-attempt lineage inside the authorized stream's run. Selection walks backward from actual source IDs through completed non-agent steps and stops at the nearest agent on each path. A newer agent without a brief does not borrow an older agent's brief. Reopen epoch boundaries, canceled sources, ordinary returned agent boundaries, and fresh-session non-agent restarts do not donate older briefs. Returned non-agent steps remain lineage bridges. A fresh agent return-to-human submission explicitly bound to that round can be carried through subsequent non-agent steps, without walking beyond it. Joined non-agent arrivals select the eligible source with greatest submission version, then attempt ID. Historical bound rounds retain their recorded provenance after reopening; they cannot lend it to the new pass. A restarted human-approval destination itself also starts a fresh boundary: inherited source IDs never make its previous brief eligible. It records `none` and shows its new own message; the same read-only rule protects already-stored restarted gates without rewriting history. A restarted agent can still author a genuinely new brief for a later gate. No stream-wide latest-brief query or cross-stream search is used.

## Review screen

A brief-present review starts with **Human approval · <gate-kind summary>**, then **Decision brief**, **Prepared by <who> · <step> · Attempt <n>**, and these fields in order:

1. **What you're approving**
2. **Why**
3. **Risks and tradeoffs**
4. **Limits**, when supplied and not already shown above the outcomes
5. **What changed since your last review**, when supplied

The gate-kind subtitle uses the first plain-text sentence, clamped at a word boundary to 160 characters with an ellipsis. The first and default document tab is **Decision brief**. Attachments are neighboring peer tabs and load only when selected; returning to the first tab restores the brief. Only the internal agent handoff is initially collapsed beneath the brief, labeled **Internal handoff**. Legacy reviews keep their handoff-first layout. Web and Farm show the same brief fields, separate carried-source labels, explicit missing-brief messages and blockers. Actual contributing join briefs retain their individual provenance; only submissions whose contexts name this gate and have not already fed a settled round are authored for it, while the most recent other eligible source is labeled carried forward. **Earlier decisions (<n>)** preserves previous notes and round-bound briefs. All brief fields are read-only. Outcome captions use effective completion routing, so an open return destination can override an ordinary finish edge.

The web review screen and the Farm decision card name people and effects in plain words. Both read the same helpers in `packages/shared/src/workflow-review-labels.ts` (`workflowAttemptAuthor`, `workflowAttemptSummary`, `workflowOutcomeEffect`, `workflowOutcomeActionLabel`, `workflowDecisionNotesHint`, `workflowApprovalStatement`, `workflowWaitingLabel`), so they say the same thing:

- **Who prepared it leads.** An attempt is named by its agent's type with the agent's purpose when it has one, such as **Engineer (Payments)**, and the step, attempt and outcome follow as secondary text (**Engineer (Payments) · implement · Attempt 1 · Ready**). The brief's byline reads **Prepared by Engineer (Payments) · implement · Attempt 1**. The type comes from the squad's agent list and its names for agent types; when either is unavailable, the participant type the attempt ran as still names it. An attempt no agent ran keeps the step name.
- **Limits show whole, once.** When the brief authored for this gate has `limits` and the gate has exactly one forward outcome, the decision area shows them under **Limits** word for word (as markdown on web, as wrapped text on Farm, which has no markdown renderer) right above the outcomes (on web: the rail, the pinned decision, the phone sheet and the read-only view; on Farm: above the decision notes and outcomes, and in the read-only view beside each outcome's caption). The brief itself then leaves its **Limits** field out on both surfaces, so the text appears once. It is never shortened, clamped or left to a tooltip, because a first sentence, the first step of a list, or a sentence without the code block it refers to can read as the whole promise, and touch screens show no tooltips. A carried-forward brief, join briefs that disagree, or a gate with several forward outcomes show no statement, and the brief shows its **Limits** field instead.
- **Outcome captions say what happens.** A send-back says who gets the notes (**Returns to the Engineer with your notes**), a forward outcome names the next step and who gets it (**Next: Release (Engineer)**, **Next: check (Reviewer) and Product sign-off**), and finishing says **Completes the work stream**. Agents are named with the shared type-first label (`typeFirstAgentLabel`), using the squad's names for agent types when they load; the built-in general type reads **General Purpose agent** either way.
- **Buttons say what they do now.** Decision buttons, their busy text, the read-only outcome list and the notes hint use the present tense (**Approve**, **Request changes**; custom outcomes keep their own words), while records of what already happened keep the past tense (**Approved**, **Changes requested**).
- **Notes are needed only to send work back.** As in Core (`workflowOutcomeRequiresEvidence`), moving work forward needs no notes and a send-back does, because the notes are the returned step's rework feedback. The hint says so, for example **Optional for Approve; required for Request changes.**
- **Waiting time is relative.** The summary (on Farm, the line under the gate's subtitle) says **Waiting 7 days** (minutes, hours or days), with the exact time in the tooltip.
- **The ask box is light (web).** The chat composer keeps only its input, the More controls trigger and Send in view; attach, file, voice, auto-scroll, raw text and search stay in the More controls menu (see the chat composer in [web-ui.md](web-ui.md)). Stop, Interrupt / Follow up and a state word such as **Queued** show only while the agent has a turn queued, starting or running, as everywhere else.

An older agent-origin gate with no brief retains its existing instructions, handoff and attachment layout. Missing older source links also retain legacy rendering rather than guessing provenance. Known non-agent arrivals use the explicit carry-forward/none behavior above. Reads never mutate an existing gate.

### Changes tab

On a stream with a repository, every review screen (approval gates, the final delivery review and the merge review before a local merge) has a **Changes** tab right after the primary tab, showing the diff Core computed from the stream's branch: the base and head commits, totals, and a per-file diff, with binary and large files summarized and truncation named. The final delivery review opens its own screen (`DeliveryReviewModal`) with the delivering attempt's handoff, the Changes tab and that attempt's files. Agents never attach a diff. See [Review changes and the reviewed local merge](review-changes.md).

## Chatting with the producing agent and amending while a gate is open

The review screen shows the conversation of the **producing agent**: the agent bound to each agent attempt that feeds the open gate (decision steps pass through, as for the brief). It is the same agent and session as **Open chat**; no agent is created, and the first message wakes a dormant agent in its existing session. A gate fed by several agents (a join) shows a picker. Gates with no producing agent keep the layout without chat.

- **Wide screens (1024 px and wider):** the document (brief and attachment tabs) on the left; on the right the work stream summary, the chat, and the decision controls pinned below the chat. The chat scrolls on its own and never pushes notes, **Approve** or **Request changes** out of reach.
- **Narrower screens, including phones below 768 px:** a **Brief / Chat** switch above two panes that both stay mounted, so scroll position, drafts and in-flight sends survive switching. The decision sheet stays pinned below both panes.

A message sent from the review screen by a person who may decide the gate carries `reviewConsultation: { workStreamId, gateAttemptId }`. `POST /api/agents/:id/message` validates it (the gate is open, the sender may decide it, and the recipient is its producing agent) and stamps server-owned message metadata; otherwise it refuses with 409 `REVIEW_NOT_OPEN` (**This review is no longer open, so the message was not sent.**) or 403 `REVIEW_CONSULTATION_FORBIDDEN`, and nothing is sent. Only the model copy of a stamped message carries a bracketed context: the gate and attempt under review and their revision, that a person is deciding now, to answer and cite evidence, to use `amend` for refinements the person asks for, and to say plainly when a request is too big for a refinement (a new approach, a security change, a material change of scope) and recommend **Changes requested**. When amending is not possible for that gate, the context says why. Ordinary chats, inbox messages and readers without decision rights never carry it, and a client cannot set the stamp itself.

### The `amend` action

An agent may revise its own completed attempt while the human approval gate it feeds is open:

```sh
ficus workstream advance STREAM_ID --stdin --attach docs/design.md <<'FICUS_COMMAND'
{
  "action": "amend",
  "expectedVersion": 9,
  "attemptId": 12,
  "evidence": "Added the rollback note the reviewer asked for in commit 5d6e7f8.",
  "decisionBrief": { "what": "…", "why": "…", "risks": "…" },
  "attachmentPaths": ["docs/design.md"],
  "removeAttachmentPaths": ["docs/old-notes.md"]
}
FICUS_COMMAND
```

The command carries the complete revised `decisionBrief` and `evidence`, with the same schema, prose validation and `changes` rule as completing the step. Code and file changes go on the stream's branch, and the evidence names them (for example the commit SHAs). Files are uploaded (staged) for the next revision before the command is sent, and `attachmentPaths` names the staged files this amend publishes; they add or replace files by path. The CLI uploads each `--attach` file and adds its path to `attachmentPaths`. `removeAttachmentPaths` drops files; every other file carries over unchanged. An attempt revision holds at most 10 files, counting the attempt's active stored chat images and files attached by ID (see [work stream assets](work-stream-assets.md)); files of superseded revisions do not count, so amending never uses up the attempt's slots. Uploads staged for one amend are limited the same way. Stored bytes stay bounded: each revision adds at most 10 files, an attempt has at most 20 revisions, and every upload counts toward the instance storage quota. Stored references are not revisioned: they attach to and detach from a running attempt only (`--attach-image` and `--attach-agent-file` are complete-only), and carry unchanged into every revision. The next step's assignment lists only the decided revision's files. Naming a path that was not uploaded (and is not already current) is refused with `No file was uploaded for '<path>' for this amend of attempt <n>; attach it, then amend again`. A file staged for an amend that was refused is never published unless a later amend names it again. Uploading a file's current bytes again keeps the current file and its ID, and discards a different file staged earlier for that path.

`amend` is refused, before anything is written, when:

| Condition                                                                                | Response                                                                                                               |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| The caller is not the agent bound to that attempt (another agent, a person, an operator) | 403 `Only the agent that completed attempt <n> can amend it.`                                                          |
| The version is stale                                                                     | 409 `Stale flow version`                                                                                               |
| The attempt is not a completed agent attempt                                             | 409 `Only a completed attempt can be amended; attempt <n> is <status>.`                                                |
| The gate it fed has been decided                                                         | 409 `Human approval '<gate>' is no longer open, so attempt <n> can no longer be amended.`                              |
| It feeds no open gate (nothing, a queued start or an open join)                          | 409 `Attempt <n> does not feed an open human approval gate.`                                                           |
| Another step already used the result (an agent, an automatic decision)                   | 409 `Attempt <n>'s result was already used by '<step>' (attempt <m>); …`                                               |
| The gate did not open with this attempt's own brief (legacy, carried forward, restarted) | 409 `… did not open with this attempt's decision brief, so it cannot be amended; recommend Changes requested instead.` |
| The attempt already has 20 revisions                                                     | 409 `Attempt <n> has reached 20 revisions; recommend Changes requested instead.`                                       |

Paused and terminal streams refuse as for any advance (409 `Work stream is paused; resume before advancing`), including a stream parked by a pause. A queued stream that is not paused accepts an amend: an open gate is a blocking wait, so once the stream has been idle for the squad's blocked grace (30 minutes by default, measured from the latest of the gate opening, the stream's last admission and its last crew turn ending, and never while a crew execution is live) admission parks the stream as queued. While the gate stays open it is re-admitted only when something arrives that the gate would not hold on an admitted stream, such as CI or review feedback on the delivery pull request (see [arrivals and capacity](workflows.md#arrivals-and-capacity)). An amend dispatches nothing and uses no capacity, so it neither needs nor causes re-admission, and the review consultation offers it in that state. A person may also complete or return any step of parked (queued, not paused) work; the next attempt waits for a slot. The agent of the attempt may complete or return its own step while the stream is parked too: the result is recorded, nothing is dispatched, and the response's `parkedNotice` says the next step starts when the stream is admitted. This is the usual way a person chatting with a parked agent asks it to submit what it has. Waits on the gate do not block an amend: they block decisions, not the refinement the reviewer asked for.

Each amendment is a new **result revision** of the same attempt. Revision 1 is the original completion; amendments are 2, 3 and so on. The attempt's `evidence`, `decisionBrief` and `attachmentIds` always hold the latest revision, so every existing reader shows it; superseded revisions move unchanged to `earlierResults` (`revision`, `version`, `recordedAt`, `evidence`, `decisionBrief`, `attachmentIds`). Attempts that predate this read as revision 1. Attachment rows carry the revision they were uploaded for, and files staged for an amend never replace or delete a recorded revision's file; an unchanged re-upload keeps the current file's ID. Flow inspection returns `attachments` (each attempt's current files) and `earlierAttachments` (files only an earlier revision used); every file stays downloadable by ID.

An amend bumps the run version and records a transition receipt (request-ID retries return it), and changes nothing else: the gate stays open with its wait, no attempt starts or settles, and joins, returns, queued starts, definition revisions and earlier decisions are untouched. It is not a review round, so a later amend after an earlier decision still needs `changes`, and an amend on a first review still refuses it. Parallel siblings simply see the new version and re-read. Because only a result waiting at an open gate can be amended and every decision is fenced to the latest revision, a brief carried forward after the decision is always the revision that was decided.

### Decisions follow revisions

The review screen always shows the latest revision. A revision that arrives after the reviewer opened the review (or after the revision they last looked at, remembered for the browser session) is marked on the source line (**Revision 2 · Revised 2 min ago**) and a **What changed since you last looked** section lists each changed brief field as **Before** and **Now**, the unchanged fields, whether the internal handoff changed, and the files **Added**, **Removed** and **Changed**. Until the reviewer presses **Mark as reviewed**, the decision controls stay visible but disabled, with **This was revised since you opened it. Review the latest revision.**

Only the sources on screen when the review opened count as seen, at the revisions shown then. A source that was not on screen at opening (for example one that started feeding the gate after a join, or appeared when the screen refetched) is unseen: its source line is marked **New since you opened**, **What changed since you last looked** says it is new and lists its files as **Added**, and the decision controls stay disabled until **Mark as reviewed**, with **New work was added since you opened it. Review it before deciding.** (or the revised message above when a seen source was also revised). The rule lives in `@ficus/shared` (`workflowSeenRevisionsAtOpen`, `workflowReviewSeenState`, `workflowMarkRevisionsSeen`, `workflowReviewUnseenMessage`, `workflowUnseenLabel` and `workflowChangesSinceSeen`) so the web app, Farm and mobile apply it the same way. A decision names each source at the revision the reviewer saw and leaves out sources they never saw, so Core refuses it as below until every current source has been looked at.

Human `complete` and `return` commands on a gate accept `reviewedRevisions: [{ attemptId, revision }]`, the source revisions the person reviewed. Core checks them before the version: the named set must match the gate's current sources exactly, so if any is no longer current, or a current source is missing, it refuses with 409, code `WORKFLOW_REVIEW_REVISED` and the exact message above, and nothing is decided (no wait closes, no receipt is written, and the notes stay in the browser). A decision that names no revisions is checked by version instead: if an amendment landed after its `expectedVersion`, it gets the same refusal and exact message. At the current version such a client cannot prove what the person read (it may have refetched quietly), so once any source of the gate has been amended (revision 2 or later) the decision fails closed with the same code and **This was revised. A decision on revised work must name the revision you reviewed: decide from a review screen that shows the latest revision, such as the Ficus web app.** Retrying from the same client does not help. Decisions on gates whose work was never amended keep working for older clients and API callers. A person deciding through the API or CLI after an amendment sends `reviewedRevisions`. Every human decision records the server-computed `reviewedRevisions` on its gate attempt, and the next step's incoming results name it, even without notes, for example `approval (attempt 13): Approved revision 3 of design attempt 12. Notes: …` or `Changes requested on revision 2 of design attempt 12. No decision notes.` A human approval's first forward outcome reads as `Approved`; any other forward choice reads as `Chose '<outcome>' on revision …`. When the notes are also the reworked step's rework request, the line says `The notes are the rework request above.` instead of repeating them. Earlier decisions in the review screen show the same sentence. Farm sends the reviewed revisions, shows the marker and the change list, and keeps its **Open chat** link instead of an inline chat.

## Blocked review eligibility

A canonical human gate is actionable only when no other applicable wait blocks its decision. Only that exact gate wait is exempt; another workflow-owned wait on the same attempt remains a blocker. Stream-wide waits and waits pinned to this gate apply; sibling-attempt waits do not. The backend still makes the final authorization decision.

Blocked gates remain readable. They are omitted as actionable reviews from Feed **Needs you**, not hidden from the stream. Status presents the actual blocker, including **Waiting on Owner** or **Waiting on Manager**, with quiet secondary **Review queued** text. Other actionable questions, human input and sibling gates remain visible. Farm keeps a question badge for independently actionable questions even when a failure or sequencing state controls the plant; badge classification does not clear or reinterpret review blockers. The callout opens **Read review** instead of **Review and decide**. Decision controls are disabled and explain, before the buttons:

> This review is queued. You can read it now, but you cannot decide until the following blockers are cleared.

Each applicable wait shows its message under **Waiting on owner:**, **Waiting on manager:**, **Waiting for an answer:**, **Waiting on a dependency:**, **Waiting on input:**, or **Waiting on another review:**. Missing messages say **No details were provided.** Permission restrictions remain separate. Once blockers clear, normal invalidation makes the same unchanged gate actionable again; no gate rewrite or artificial approval is needed. Terminal/pause precedence and legacy delivery behavior remain unchanged.

## Focused verification

Shared schema/runtime/history/wait tests, Core transaction/API/action tests, CLI preflight tests and web DOM tests cover this contract. The isolated synthetic browser runner uses the real modal and styles without a backend:

```sh
cd apps/web
CHROMIUM_PATH=/path/to/chromium SCREENSHOT_DIR=/path/outside/repository bun scripts/check-workflow-review-brief.ts
```

It checks first/repeat/blocked/carry-forward/none/legacy, explicit agent return and restarted-human cases at narrow/wide sizes in both appearances, attachment access, long-ID wrapping, disabled controls and clearance. It closes its browser and server in `finally`. Do not use private live gates or customer content for fixtures.

`bun scripts/check-review-changes.ts` (same environment variables) checks the Changes tab: a normal diff, an empty and a truncated one, an unavailable snapshot, and the merge review screen including changes updated while it is open, at 390 px and 1280 px in both appearances.

`bun scripts/check-workflow-review-chat.ts` (same environment variables) checks the inline chat at 390 px and 1280 px in both appearances: the chat scrolls on its own while the notes, outcomes and composer stay on screen, review messages carry the consultation, the phone **Brief / Chat** switch, and an amendment's marker, change list and **Mark as reviewed**.

Human-waiting decision-model steps retain their existing routing and authoring contract. A voluntary eligible brief is displayed read-only as carried forward; otherwise they show **No decision brief for this gate** and their own message. Returned human steps remain lineage bridges, unlike returned agent boundaries. Missing-brief diagnostics explain the required JSON fields and their placement beside evidence or return feedback, including the conditional change summary, so already-running agents can correct their submission without a new prompt. Technical literals such as domains, file names, bare paths, email addresses, versions and inline code are preserved; compression diagnostics identify the offending token.

Attachment selection follows the same decision-transparent incoming sources as the handoff, unioned with authored and carried brief sources. An optional brief is never required to preserve an upstream file tab, including legacy reviews. The destination fresh-session boundary also applies to a restarted decision step when it falls back to a person: show **No decision brief for this gate** and its replacement message, not the previous session’s brief. Historical sources remain unchanged.
