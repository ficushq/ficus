# Work Stream CLI Commands

The `ficus workstream` (or `ficus ws`) command provides functionality for managing work streams - units of work that can be assigned to agents within squads.

## Workflows

New work can use a squad default, `--workflow PRESET_ID`, or `--flow-content '<JSON source>'` / `--flow-stdin` (or optional `--flow` for saved files) for a saved/customized or inline source. Flow participants are created lazily. Read [Workflows, flows, and squads](../workflows.md) for authoring, parallel joins, scoped waits, pause/resume, and delivery policies. Use `ficus workstream flow/advance/finish` for flow-controlled handoffs and completion; the legacy direct assignment commands below apply to non-flow streams.

### Inspect and advance an active flow

```bash
ficus workstream flow STREAM_ID
ficus workstream advance STREAM_ID --content '{"expectedVersion":1,"attemptId":1,"action":"complete","outcome":"completed","evidence":"Tests passed"}' --request-id REQUEST_UUID
ficus workstream finish STREAM_ID --version CURRENT_VERSION
```

`flow` returns the stream's current steps, attempts, incoming handoff sources,
evidence, return requests, and version. `advance` submits an outcome or an
authorized return, amendment, delegation, or revision. `finish` checks the completion policy
once the graph is complete. A `reviewed-merge` or `auto-merge` stream that merges locally and needs a person is refused at
`finish` until a person has approved the exact head commit in its merge review, and again when the
head moved after that approval (see [review changes](../review-changes.md)). All three take a **work stream ID**; `ficus ws` is an
alias for `ficus workstream`. `ficus workflow` manages reusable presets/templates.

When an **agent** completion's effective outcome or authorized explicit return sends its result into human approval, include `decisionBrief` alongside `evidence` (complete) or `feedback` (return). Its fields are `decision` (500 characters), `recommendation` (1,000), `approvalEffect` (2,400), `risks` (1,600), and `changesSinceLastReview` (2,000; required after an earlier decision on that gate). All fields use readable prose. Non-agent routing does not acquire an authoring requirement. See the [decision brief contract](../workflow-decision-briefs.md) for a complete command, validation, source/round provenance and carry-forward behavior. The CLI preflights running completions and explicit returns before posting, and before uploading completion attachments; the server remains authoritative.

`action: amend` lets an agent revise its own completed attempt while the human approval gate it feeds is open: send `expectedVersion`, `attemptId`, the complete revised `decisionBrief` and `evidence` (naming the commit SHAs of any changes), optional `removeAttachmentPaths`, and `--attach` for files to add or replace (the CLI names them in `attachmentPaths`; only named files are published). Each amend is a new result revision of the same attempt; the gate stays open and it is not a review round. A person's decision on a gate sends `reviewedRevisions`; a decision on a revision that is no longer the latest is refused with 409 `WORKFLOW_REVIEW_REVISED` and **This was revised since you opened it. Review the latest revision.** Once the work was amended, a decision that omits `reviewedRevisions` is refused with the same code (with that exact message when the amend came after its `expectedVersion`). See [amend and revision-aware decisions](../workflow-decision-briefs.md#the-amend-action) for every refusal message.

`advance --attach PATH` (repeatable, `complete` and `amend`) uploads each file to the
attempt named in the command before the command is sent, so the next review gate
opens with them; if any upload fails the attempt is not advanced. Files are keyed by
attempt and path: re-sending the same bytes returns the stored file, and new bytes
replace it without using another slot. When the attempt has already closed (a
`--request-id` retry of a sent handoff) the uploads are skipped and the command is
sent as-is; when the run's version no longer matches, the CLI stops before uploading. For `amend`, files are
staged for the attempt's next revision and become current only when the amend lands; a revision that can no
longer land stages nothing. Core stores a
snapshot (at most 10 files per attempt, each within `INBOX_MAX_ATTACHMENT_BYTES`,
10 MB by default), lists them per attempt as `attachments` in `flow`, and serves
them at `GET /api/workflows/runs/STREAM_ID/attachments/ATTACHMENT_ID` to anyone
who can read the work stream. Brief-present reviews open the Decision brief tab first, with files in neighboring peer tabs. Only the internal handoff is collapsed beneath the brief; legacy reviews keep their existing handoff-first tabs.
PDFs are drawn page by page with pdf.js from the downloaded bytes (loaded on demand,
with no network fetches of its own). Attachments are kept for the life of the work
stream, including after it is done or canceled, as a record of what was reviewed; they
are removed only when the work stream is deleted. Their bytes count toward the
instance-wide `INBOX_MAX_TOTAL_STORAGE_BYTES` quota shared with inbox and chat files.

### Report a Dependabot blocker

Only the active reviewer of an opted-in `dependabot-batch-review` stream may
report. Read the batch flow version and attempt ID and publish the factual review
on the exact head first. Use one report per stored PR; do not include any PR text,
logs, commands, or checkout settings. The SHAs and IDs below are examples:

```sh
ficus workstream report-dependabot-blocker BATCH_ID --dry-run --stdin <<'REPORT'
{
  "expectedVersion": 1,
  "attemptId": 1,
  "prNumber": 1341,
  "headSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "baseSha": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "reviewId": 300,
  "kind": "compatibility",
  "scope": "prerequisite",
  "location": { "path": "apps/core/src/integration.test.ts", "line": 32 },
  "evidence": { "type": "ci", "runId": 900, "jobId": 901 }
}
REPORT
```

Omit `--dry-run` to route the verified report. `--content` and `--file` also
accept the same JSON or YAML. `kind` is `compatibility`, `pin-integrity`, or
`patch-port`; `scope` is `prerequisite` or `equivalent-adoption`. On the configured
Ficus repository, `{ "type": "ficus-ntn-pin" }` and
`{ "type": "ficus-pi-patch" }` can replace CI evidence for those specific proofs.
Responses contain `status`, the verified `headSha` when relevant, an optional
`repair` reference (`id` and `number`), and a bounded skip `reason`. Record the
result with the ordinary batch verdict. This command does not advance the batch
or grant general stream creation. See the
[setup and result table](../github-integrations.md#reviewed-dependabot-version-bump-repairs).

### Raise an attempt limit

When a flow pauses at its attempt limit, raise or remove the limit and start the
held attempt in one step:

```bash
ficus workstream raise-limit STREAM_ID --max-step-attempts 6 -m "Allow more review rounds"
ficus workstream raise-limit STREAM_ID --remove
```

The command reads the current flow version (or takes `--version`), refuses a flow
that is not paused at an attempt limit, and sends
`{"action":"raise-limit","expectedVersion":N,"maxStepAttempts":N|null}` through
`advance`. The new limit must exceed the attempts the step has already used. People
with review permission on the stream, flow managers, the stream owner agent and the
squad manager agent may use it; the agent that ran the paused step may not. The
change and its actor are recorded in the flow revision history. Attempt limits are
usually unnecessary; prefer leaving `maxStepAttempts` unset.

### Stored images and files

Chat images, chat files and inbox attachments Ficus already stores are attached by
ID, with no workspace copy: `ficus workstream attachment add STREAM_ID --image IMAGE_ID`
(or `--agent-file FILE_ATTACHMENT_ID`, or `--inbox-attachment INBOX_ATTACHMENT_ID`)
shares one as a stream input, with an optional `--label 'short name'` shown instead of
the filename. `ficus workstream create ... --image IMAGE_ID` (or `--agent-file`,
`--inbox-attachment`) does so before the first assignment, and `advance` with
`--attach-image IMAGE_ID`, `--attach-agent-file FILE_ATTACHMENT_ID` or
`--attach-inbox-attachment INBOX_ATTACHMENT_ID` (repeatable, `complete` only) attaches
one to the completing attempt alongside any `--attach` uploads, within the same limit
of 10. `attachment list`, `label STREAM_ID ATTACHMENT_ID 'new label'` (or `--clear`),
`get --out PATH` and `remove` manage them; agents view them, and handoff files, with
the `read_attachment` tool. A file that exists only in the shared workspace is
recorded by path with `ficus workstream update STREAM_ID -f PATH`, which replaces the
stream's whole path list. See [Stored images and files in work streams](../work-stream-assets.md)
for sharing rules, retention and the API.

When a transition immediately assigns work to the calling agent, its response
includes `assignments` with the attempt ID, version, and full handoff content.
Continue that assignment directly; no duplicate inbox notification is sent.
The handoff is recorded on the attempt and returned on retries of the same request
ID. Other agents, fresh sessions, and assignments deferred by waits or capacity
still receive inbox notifications when they can run.

### Rework after delivery becomes ready

CI failures, requested changes, or merge conflicts can arrive after the graph reaches
`completion-ready`. Verify that the feedback still applies to the current PR head,
then read `ficus workstream flow STREAM_ID` and submit:

```bash
ficus workstream advance STREAM_ID --stdin --request-id REQUEST_UUID <<'FICUS_COMMAND'
{
  "action": "rework",
  "expectedVersion": 4,
  "attemptId": 3,
  "feedback": "Current CI failure and the correction required"
}
FICUS_COMMAND
```

Use the current version and the latest completed attempt ID for `completion.changeEventsTo.step`
when configured, otherwise the last completed **agent** attempt. Use single-quoted
`--content` JSON for short payloads, or the quoted heredoc above for longer JSON/YAML.
Saved commands can still use `--file`; no temporary file is required.
The delivery participant (the `deliveryParticipant` that `ficus workstream flow` reports),
the agent that owns the referenced attempt (the engineer when `changeEventsTo` names its step,
as in the reviewed built-in workflows), or a flow manager may request rework. The delivery
participant may reference that attempt even when another agent owns it, so an approving
reviewer can send a post-approval CI failure or base-branch merge back to the engineer's
implement attempt without a manager relaying it. No other agent may request rework. A refused
request names who may request it and the attempt ID and step it must reference. While final delivery
approval is open, a person who may approve delivery (`workstreams:respond` or
`workstreams:update`) may also send it back this way; the web app's **Send back** does this. It creates a tracked
attempt at that delivery step; normal outcomes can return corrections to an engineer
and repeat review. A terminal parallel branch restarts its outer fork to preserve
sibling checks and joins. History, evidence, and attempt limits remain intact.

Final delivery approval is sent back when rework starts and must be requested again.
An explicit human-approval step, a decision step waiting for a person, manual pause, question, or unrelated wait is not
bypassed. Code-host notifications are retained behind unrelated waits and pauses,
then retried after resolution/resume; final delivery review itself does not block
CI/review feedback. For parked work, the owner receives the event and can request rework;
execution waits for normal capacity admission. There is no need to add a manual wait for native CI or PR-merge
delivery. Reuse the request ID when retrying a command; do not recreate the stream.

## Repository setup

For code-changing work, `--repository` prepares a worktree in the squad's runtime
before any workflow participant starts and attaches `metadata.git` and detected
`metadata.codeHost` together with the work stream.

```bash
ficus workstream create 'Fix configuration loading' --squad <squad-id> \
  --repository llmctl --base-branch main --workflow reviewed-coding
```

The repository must already be cloned inside the squad workspace. Paths are in
that workspace, including on remote/container runtimes. Defaults are branch
`work/<stream-id>`, path `worktrees/<stream-id>`, and remote `origin`.
`--branch`, `--worktree`, and `--git-remote` override these defaults. Missing worktree
parent directories are created inside the squad workspace. A path nested inside the
repository must be Git-ignored to keep its contents out of commits. The base is taken from the
selected remote's local default-branch ref; supply `--base-branch` if unknown.
For a **new branch**, setup fetches that base from the selected remote, resolves it
to an exact commit OID, and passes that OID to worktree creation. For an HTTPS
GitHub remote, the fetch authenticates with the squad's default GitHub integration
account (the same one agents' `git` and `gh` use), so private repositories work.
The credential is offered only to `github.com`, only for that one fetch, and is never
written to argv, Git config, remote URLs, logs, or metadata. Other remotes fetch
with the squad box's existing Git environment. It does not update local branches,
remote-tracking refs, `FETCH_HEAD`, or existing checkouts. The starting OID and
source are recorded in `metadata.git.baseCommit` / `baseSource` and the immutable
server ownership receipt, atomically with the stream metadata.

Fetch, authentication, network, or missing-remote-branch failures stop setup;
there is no silent fallback to cached refs or local branches. For a deliberate
local or initiative base, supply `--base-source local --base-branch <local-branch>`
(API: `baseSource: "local"`). This explicitly pins the local branch without a
fetch, even if a same-named remote branch exists. Setup does not clone.

**Repositories without a remote.** When the repository has no remote at all, or
the selected remote (`origin` by default, or `--git-remote`) does not exist, setup
uses a local base automatically and records `baseSource: local` with no
`metadata.git.remote`. The base is `--base-branch` when given; otherwise the source
checkout's current branch, or, when it is detached, its default branch
(`init.defaultBranch`, then `main`, then `master`), whichever has a commit. Nothing
is fetched. An explicit `--base-source remote` for a missing remote is refused
rather than faked, and a repository whose remote exists but cannot be fetched
still fails as above: there is no silent fallback when a remote exists.

**A workspace that is itself the repository.** A squad created on an existing
folder (for example on Ficus Desktop in host mode) may be a folder of repositories
or a repository itself, often the user's own working copy. In the second layout
pass `--repository .`. Because the default `worktrees/<stream-id>` path would sit
inside that repository, the default becomes `.ficus/worktrees/<stream-id>`, and
setup adds `/.ficus/` to the repository's local `.git/info/exclude` once. That
keeps worktrees and Ficus's own files (the squad environment in `.ficus/`) out of
commits, merges and `git status`. The tracked `.gitignore` is never edited, nothing
is committed, and the user's checkout is never switched or reset. A folder of
repositories keeps the `worktrees/<stream-id>` default beside them and touches no
exclude file.

GitHub HTTPS and SSH remotes are detected automatically. This records repository
identity; authentication still uses the squad-authorized integration connection.
It does not connect an account, grant permissions, create a PR, or fall back to
personal credentials. Existing matching code-host metadata and account selection
are preserved; conflicting identities are rejected. Unsupported hosts need an
explicit supported adapter binding. `--from-url` is a source citation and does not
select a repository.

The same options work with `workstream update` for queued or paused streams whose
agents have never started. Setup never resets an existing branch or switches an
existing checkout. Reusing an existing worktree requires the matching repository,
path and branch. Prepared worktrees are retained if a later database operation
fails; they are never force-deleted. Git fields without `--repository` retain
their existing metadata-only behavior.

API create/update bodies accept `repository`, `gitRemote`, `worktree`, `branch`,
`baseBranch`, and `baseSource` (`remote` by default when the remote exists, `local`
otherwise) with the same behavior. No schema migration is required.

Repository setup also settles how a `reviewed-merge` or `auto-merge` stream merges.
When the squad has no GitHub account at all, or setup finds no remote or one that is
clearly not GitHub (a local path or another domain), the stream merges locally
instead of through a pull request; create and update return a warning saying so, the
stream records `metadata.completion.merge` (`{ method: 'local', reason, resolvedAt }`)
and reports `mergeMethod: local`. Such a remote is also recorded as
`metadata.git.remoteCodeHost: none`. An unrecognised GitHub-like URL, such as an
SSH host alias, keeps pull request delivery, and so does an account that exists but
is unhealthy. The setup's base branch is part of the worktree's ownership receipt,
which local merge verifies against. See
[Workflows: local merge](../workflows.md#local-merge-and-github-free-delivery).

## Overview

```bash
ficus workstream|ws [command] [options]
```

## Commands

### list

List open work streams (queued and active) with optional filters. Done and canceled
streams are included only with `--status` or `--all`.

```bash
ficus workstream list [options]
```

**Options:**

| Option                  | Description                                                                    |
| ----------------------- | ------------------------------------------------------------------------------ |
| `-q, --squad <squadId>` | Filter by squad ID                                                             |
| `-t, --task <taskId>`   | Legacy option; not supported with pagination                                   |
| `-s, --status <status>` | Only this status: `queued`, `active`, `done` or `canceled` (wins over `--all`) |
| `--all`                 | Include done and canceled streams, fetched page by page                        |
| `--limit <n>`           | Return one page of 1–200 rows instead of fetching the whole list               |
| `--cursor <token>`      | Continue with the same filters; page size defaults to 50 if omitted            |

With either pagination flag, `--json` returns `{ items, hasMore, nextCursor, totalCount }` instead
of the usual array. Open streams come first in scheduler order; history follows newest completion
first, not newest creation first. To read only finished work, select a terminal status.

A squad's history grows without bound: on a squad with about a thousand done streams, the
whole history is megabytes and seconds of server time, against a fraction of a second for
the default. Core answers one request with at most 50 done and canceled streams and links
the next page; `--all` and `--status done` follow those links, so the history arrives in
bounded requests but still takes one request per 50 streams. Use them only when you need
the history, and
`ficus workstream get <id>` to check one stream (see
[Reading work streams under load](../work-streams.md#reading-work-streams-under-load)).

**Examples:**

```bash
# List open work streams you can see
ficus workstream list

# List open work streams for a specific squad
ficus workstream list --squad abc123

# Include done and canceled work streams
ficus workstream list --squad abc123 --all

# List only done work streams
ficus ws list --squad abc123 --status done

# Read at most 100 done streams and request another page only if one exists
page=$(ficus ws list --squad abc123 --status done --limit 100 --json)
if cursor=$(jq -er '.nextCursor // empty' <<<"$page"); then
  ficus ws list --squad abc123 --status done --limit 100 --cursor "$cursor" --json
fi
```

---

### create

Create a new work stream using an explicit workflow or the squad default. Every new stream has a flow; legacy manual staffing flags are rejected.

Creating requires `workstreams:create` on the squad, which squad managers and consultants hold and squad workers do not. A refused agent gets `403` with `Forbidden: this agent cannot create work streams. Send the proposed title, description and repository settings to your manager (notify_contact or inbox).` Squad workers' prompts omit this and other commands their permissions do not allow.

```bash
ficus workstream create|new [options] <title>
```

**Arguments:**

| Argument | Description              |
| -------- | ------------------------ |
| `title`  | Title of the work stream |

**Options:**

| Option                            | Description                                                                                                                                                                                                                                                                                                                                       |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-q, --squad <squadId>`           | Squad ID to associate with                                                                                                                                                                                                                                                                                                                        |
| `-t, --task <taskId>`             | Associated task ID                                                                                                                                                                                                                                                                                                                                |
| `-d, --description <desc>`        | Description of the work stream                                                                                                                                                                                                                                                                                                                    |
| `--workflow <id>`                 | Saved workflow preset                                                                                                                                                                                                                                                                                                                             |
| `--flow-content <text>`           | Inline JSON/YAML workflow source or definition                                                                                                                                                                                                                                                                                                    |
| `--flow-stdin`                    | Read the source/definition from a pipe or quoted heredoc                                                                                                                                                                                                                                                                                          |
| `--flow <file>`                   | Read a saved JSON/YAML workflow source or definition                                                                                                                                                                                                                                                                                              |
| `-m, --message <msg>`             | Handoff message (included in assignment notifications)                                                                                                                                                                                                                                                                                            |
| `--depends-on <wsId[:condition]>` | Dependency work stream (can be repeated). `<wsId>` or `<wsId>:done` waits until the dependency is done; `<wsId>:ready` unlocks when its work is implemented and its pull request is open, stacks this stream on its branch and holds delivery until it merges. See [Dependencies and stacked work](../workflows.md#dependencies-and-stacked-work) |
| `--from-event <eventId>`          | Create idempotently from an integration event's issue/PR; a replayed event returns the existing stream (`reusedFromEvent: true`) instead of a duplicate                                                                                                                                                                                           |
| `--idempotency-key <key>`         | Reuse the key a timed-out create printed. A repeat with the same key and the same arguments returns the stream the first attempt created (`reusedFromIdempotencyKey: true`). Default: a new key for each run                                                                                                                                      |
| `--timeout <seconds>`             | Total time to wait, retries included (default 150)                                                                                                                                                                                                                                                                                                |

**Examples:**

```bash
# Create a basic work stream
ficus workstream create "Implement user authentication"

# Create with full details
ficus workstream create "Build login API" \
  --squad squad-123 \
  --task task-456 \
  --description "Implement JWT-based authentication endpoints"

# Choose an explicit flow; workers start only when their steps are reached
ficus workstream create "Build feature X" \
  --squad squad-123 --workflow planned-coding \
  -m "Start with high-level design"

# Customize a preset for this task without a temporary file
ficus workstream create "Fix bug Y" --squad squad-123 --flow-content '{"kind":"preset","id":"solo-coding","customizations":[{"op":"set-name","name":"Fix bug Y"}]}'

# Create with dependencies
ficus workstream create "Integration tests" \
  --depends-on ws-api \
  --depends-on ws-database

# Start once the dependency's pull request is open, stacked on its branch
ficus workstream create "Use the new parser" --squad squad-123 --depends-on ws-parser:ready

# Create idempotently from an integration event (e.g. an issue-assignment
# notification carrying "Event reference: <id>"); replays reuse the stream
ficus workstream create "Fix reported bug" --squad squad-123 --from-event b2b7c1d0-...
```

**Timeouts and safe retries:**

Creating a stream with `--repository` provisions a worktree in the squad box before
the command answers, which usually takes 8 to 15 seconds and can take minutes when
the squad is busy. Each run sends an `Idempotency-Key` header with a fresh key (or the
one given with `--idempotency-key`), so a repeat of the same request can never create
a second stream or worktree.

- When the connection drops, the server answers 502, 503 or 504, or another request
  with the same key is still creating the stream (`409 create_in_progress`), the CLI
  retries up to three times with the same key, printing a note to stderr.
- Any other error, including an answer whose body cannot be read, is reported at once and
  is not retried.
- A re-run with the same key and the same arguments matches even when it restamps source
  links (`--from-url`, `--from-slack`, `--from-memory`, `--source-link`), because the server
  ignores their `addedAt` time. Changing anything else answers `idempotency_key_conflict`.
- Servers older than this release ignore the `Idempotency-Key` header. Against one of them,
  a retry after a dropped connection or a 502, 503 or 504 can create a second stream; check
  with `ficus workstream list --squad <squad-id>` after a retried create.
- When `--timeout` (150 seconds by default) runs out, the CLI stops with a message
  that the server may still finish the create, and prints the key. Re-run the same
  command with `--idempotency-key <key>` to collect the stream once it exists, or look
  for it with `ficus workstream list --squad <squad-id>`.

```bash
# Collect a create that timed out, without creating a duplicate
ficus workstream create "Build login API" --squad squad-123 --repository app \
  --idempotency-key 3f1c2a9e-7d0b-4c55-9b7e-1a2b3c4d5e6f
```

---

### get

Get detailed information about a work stream.

```bash
ficus workstream get|info <id>
```

**Arguments:**

| Argument | Description    |
| -------- | -------------- |
| `id`     | Work stream ID |

**Examples:**

```bash
# Get work stream details
ficus workstream get ws-123

# Using alias
ficus ws info ws-123
```

When the stream tracks any issue or pull request, `get` prints a `Tracked:`
section listing each one as `[kind] reference (label)`, where `reference` is
`owner/repo#12` for GitHub or `KEY-123` for Linear, and `label` is
`delivery PR` for the primary `codeHost.changeRequest`, `delivery` for a
tracked pull request flagged `--delivery`, or `tracked` otherwise, followed by
the observed merge state when one exists (e.g. `(delivery, merged)`). Merge
state only ever appears for pull requests — Linear has none.

---

### update

Update an existing work stream.

```bash
ficus workstream update|edit [options] <id>
```

**Arguments:**

| Argument | Description              |
| -------- | ------------------------ |
| `id`     | Work stream ID to update |

**Options:**

| Option                                         | Description                                                                                                                       |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `-s, --status <status>`                        | New status                                                                                                                        |
| `--depends-on <wsId[:condition]>`              | Replace dependencies with these work streams (can be repeated); same `<wsId>`, `<wsId>:done` and `<wsId>:ready` forms as `create` |
| `--clear-dependencies` / `--remove-dependency` | Clear all dependencies (removes every dependency; cannot be combined with `--depends-on`)                                         |
| `--title <title>`                              | New title                                                                                                                         |
| `--description <desc>`                         | New description                                                                                                                   |
| `--assign <agentId>`                           | Assign to a specific agent                                                                                                        |
| `--unassign`                                   | Remove current assignee                                                                                                           |

**Examples:**

```bash
# Update title
ficus workstream update ws-123 --title "Updated title"

# Assign to an agent
ficus ws update ws-123 --assign agent-456

# Unassign current agent
ficus ws update ws-123 --unassign

# Replace the dependency list
ficus ws update ws-123 --depends-on ws-api --depends-on ws-database

# Clear all dependencies (both spellings are equivalent)
ficus ws update ws-123 --clear-dependencies
ficus ws update ws-123 --remove-dependency

# Multiple updates
ficus ws update ws-123 --title "New title" --description "Updated description"
```

---

### request-input

Open a manual wait: the work stream cannot proceed until the named actor acts.

```bash
ficus workstream request-input [options] <id>
```

**Arguments:**

| Argument | Description    |
| -------- | -------------- |
| `id`     | Work stream ID |

**Options:**

| Option                | Description                                                             |
| --------------------- | ----------------------------------------------------------------------- |
| `-m, --message <msg>` | What input/action is needed, and from whom (required; the wait message) |
| `--actor <actor>`     | Who must act: `human` (default) or `owner`                              |
| `-f, --file <path>`   | File to include for context (can be repeated)                           |

**Examples:**

```bash
ficus workstream request-input ws-123 -m "Need the API key for X"
ficus workstream request-input ws-123 --actor owner -m "Hold launch until #353 passes review and the owner updates the launch source"
ficus workstream request-input ws-123 --actor owner -m "Waiting for the provider to restore the sandbox quota"
```

The actor decides who is asked to act, never whether the stream is blocked:

| Actor   | Who must act                                     | Presented as     | Needs you / human notices           |
| ------- | ------------------------------------------------ | ---------------- | ----------------------------------- |
| `human` | The user/operator                                | Blocked          | Yes (Action Center, push, watchers) |
| `owner` | The stream's owner agent (squad manager if none) | Waiting on Owner | No; the owner agent is woken        |

Questions for a human use `ask_human`; waiting on another work stream's deliverable uses a `dependsOn` dependency, not a manual wait. Provider or third-party events use `owner`, with the message saying what the wait is for. Older servers ignore `--actor` and open a human wait.

For flow agents, this defaults to their active attempt. `--scope stream` blocks the whole stream; `--scope attempt --attempt ID` selects an active attempt explicitly. Human/operator requests default to the whole stream. Sibling attempts may continue while one is waiting.

The request is resolved with `unblock`; the resolution note goes to the current attempt that requested it, or to the legacy assignee for non-flow streams. A resolution is input, not step approval.

---

### wait-actor

Correct who must act on an open manual wait. The wait stays open and keeps blocking; nothing is closed, reopened or re-dispatched.

```bash
ficus workstream wait-actor [options] <id> <actor>
```

**Options:**

| Option                 | Description                                                          |
| ---------------------- | -------------------------------------------------------------------- |
| `--wait <waitId>`      | Manual wait to relabel (required when several manual waits are open) |
| `-m, --message <note>` | Why the actor changed                                                |

```bash
ficus workstream wait-actor ws-123 owner --wait 1a2b3c4d -m "Held for the owner, not the user"
```

Only users with `workstreams:update` on the squad, the stream's owner agent or the squad manager may relabel; assigned workers cannot. Workflow-owned approval waits are not relabelable. Every change is appended to the wait's `actorChanges` audit trail (from, to, who, when, note). Relabeling to `human` sends the normal blocked notice.

---

### unblock

Resolve the work stream's open input request (manual wait).

```bash
ficus workstream unblock [options] <id>
```

**Options:**

| Option                 | Description                                                                |
| ---------------------- | -------------------------------------------------------------------------- |
| `-m, --message <note>` | Resolution note recorded on the cleared wait and delivered to the assignee |
| `--wait <waitId>`      | Wait ID to clear (required when several manual waits are open)             |

**Examples:**

```bash
ficus workstream unblock ws-123 -m "API key added to the squad secrets as X_API_KEY"
```

When more than one manual wait is open, `unblock` refuses to guess — list the
waits with `ficus workstream get ws-123` and pass `--wait <waitId>`. If `--wait`
names a wait that is already closed (for example the system cleared it when
the assignee's execution started), the command fails with a non-zero exit and
names that wait, its recorded resolution, and that the `-m` note was not
recorded — the note is never silently dropped.

---

> **Legacy commands.** `request-review`, `approve`, `send-back`, `handoff`,
> `done`, `add-agent` and `remove-agent` serve only work streams without a flow,
> and `ficus workstream --help` marks them "Legacy". A flow refuses each of
> them (the API answers 409) with a message that names the replacement:
> `ficus workstream advance` for step outcomes, returns, rework and participant
> revisions, and `ficus workstream finish` for delivery. `approve` and
> `send-back` find no review wait on a flow stream, and their error says the
> same. One exception: `send-back` still closes a review wait that was opened
> on a flow stream before these refusals existed, so that stream is not left
> blocked.

### request-review

Open the review wait: the work is ready for someone to review. Approving the
review completes the stream by default.

```bash
ficus workstream request-review [options] <id>
```

**Options:**

| Option                | Description                                                                        |
| --------------------- | ---------------------------------------------------------------------------------- |
| `-m, --message <msg>` | What to review (required; stored on the review wait)                               |
| `-f, --file <path>`   | Artifact file to review (can be repeated)                                          |
| `--no-complete`       | Mid-work checkpoint gate: approval resolves the wait only and the stream continues |

**Examples:**

```bash
# Ready for final review — approval completes the stream
ficus workstream request-review ws-123 -m "API implementation complete, ready for review"

# Mid-work checkpoint gate — approval resolves the gate, work continues
ficus workstream request-review ws-123 -m "checkpoint: schema design" --no-complete
```

Idempotent while a review wait is already open.

---

### approve

Approve the open review wait. For a default review this completes the stream
in the same transaction; for a `--no-complete` checkpoint review it resolves
the wait only and the stream continues.

```bash
ficus workstream approve [options] <id>
```

**Options:**

| Option                 | Description                                                                                           |
| ---------------------- | ----------------------------------------------------------------------------------------------------- |
| `-m, --message <note>` | Approval note recorded on the wait and delivered with the outcome notification (`--note` is an alias) |
| `--wait <waitId>`      | Review wait ID to approve (required when several review waits are open)                               |

**Examples:**

```bash
ficus workstream approve ws-123

# Approval notes are the durable home for completion-time findings
ficus workstream approve ws-123 -m "Approved. Follow-ups for a future stream: tighten rate limits, add metrics"
```

---

### send-back

Close the open review wait with required feedback; the stream stays
schedulable and the closed wait counts as a review round. Alias: `reject`.

```bash
ficus workstream send-back [options] <id>
```

**Options:**

| Option                     | Description                                                               |
| -------------------------- | ------------------------------------------------------------------------- |
| `-m, --message <feedback>` | Send-back feedback (required; `--note` and `-r/--reason` are aliases)     |
| `--wait <waitId>`          | Review wait ID to send back (required when several review waits are open) |

**Examples:**

```bash
ficus workstream send-back ws-123 -m "Missing error handling in edge cases"
```

---

### handoff

Hand off (reassign) a work stream to another agent. Reassignment only —
opening a review is `request-review`.

```bash
ficus workstream handoff [options] <id>
```

**Options:**

| Option                | Description                                                 |
| --------------------- | ----------------------------------------------------------- |
| `--to <agentId>`      | Agent to hand off to (required)                             |
| `-m, --message <msg>` | Message explaining what was done and what's next (required) |
| `-f, --file <path>`   | File to include for context (can be repeated)               |

**Examples:**

```bash
ficus workstream handoff ws-123 --to agent-456 -m "Implementation complete, ready for review"
```

Message-only handoff (no `--to`) is an error — use
`ficus workstream request-review <id> -m "<msg>"` to ask for review.

---

### park

Park an admitted work stream (release its concurrency slot). Park's only
purpose is priority preemption under a full cap: free the slot of a
LOWER-priority healthy stream so a critical arrival can run. Never park a
stream because it is waiting — the scheduler's auto-park owns that.

```bash
ficus workstream park [options] <id>
```

**Options:**

| Option              | Description                                                                                                                   |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `--preempt-running` | Discard a running turn only when genuinely abandonable; normally ask the agent to stop safely and wait for confirmation first |

---

### reopen

Reopen a done or canceled work stream: it re-enters admission (active if a
slot is free, else queued), completion is cleared, and dependency waits are
re-synced.

```bash
ficus workstream reopen <id>
```

---

### done

Mark a work stream as complete. Completing is rejected while ANY wait is open
("resolve or cancel the open waits first") — approve the review or `unblock`
the input request first.

```bash
ficus workstream done <id>
```

**Arguments:**

| Argument | Description                    |
| -------- | ------------------------------ |
| `id`     | Work stream ID to mark as done |

**Examples:**

```bash
ficus workstream done ws-123

# Rejected while a wait is open:
#   Error: Cannot mark this work stream done — resolve or cancel the open waits first (review:wait-abc)
# Fix: resolve the wait, then complete
ficus workstream approve ws-123        # a completing review approval also marks the stream done
```

---

### delete

Delete a work stream.

```bash
ficus workstream delete|rm <id>
```

**Arguments:**

| Argument | Description              |
| -------- | ------------------------ |
| `id`     | Work stream ID to delete |

**Examples:**

```bash
# Delete a work stream
ficus workstream delete ws-123

# Using alias
ficus ws rm ws-123
```

---

### tracked

List the issues and pull requests a work stream tracks, alongside its delivery PR.

```bash
ficus workstream tracked <id>
```

**Arguments:**

| Argument | Description    |
| -------- | -------------- |
| `id`     | Work stream ID |

**Aliases:** `links`

**Examples:**

```bash
ficus workstream tracked ws-123

# Table columns: Kind | Resource | Source | Delivery | Merge | Subscribed | URL
# Resource is owner/repo#12 for GitHub, KEY-123 for a Linear issue
# Source is one of: delivery, tracked
# Delivery is "primary" for the codeHost PR, "yes" for a tracked PR flagged
# --delivery, otherwise "-"; Merge shows the observed merge state (open,
# merged, closed) or "-" for anything without one, including every Linear
# issue (Linear has no pull requests)
# Followed by a "Subscriptions: active|no-flow|not-following|ended" footer,
# then a "Delivery: m/n pull requests merged" line when the stream has at
# least one delivery pull request, suffixed with " (complete)" once every one
# of them is merged
```

---

### track

Track an issue or pull request alongside a work stream's delivery. Identity
resolves atomically and is authorized against the squad's own integration
connection; it never grants access from the link itself.

```bash
ficus workstream track <id> [options]
```

**Arguments:**

| Argument | Description    |
| -------- | -------------- |
| `id`     | Work stream ID |

**Options (choose exactly one of `--event`, `--url`, `--issue`, `--pr`):**

| Option                         | Description                                                                          |
| ------------------------------ | ------------------------------------------------------------------------------------ |
| `--event <eventId>`            | Track the resource observed by an integration event                                  |
| `--url <url>`                  | Track by code-host resource URL                                                      |
| `--issue <ref>`                | Track a GitHub issue (`owner/repo#12`) or a Linear issue (`KEY-123`)                 |
| `--pr <ref>`                   | Track a GitHub pull request, e.g. `owner/repo#12`                                    |
| `--connection <connection-id>` | Integration connection ID (`--issue`/`--pr` only)                                    |
| `--delivery`                   | Count this pull request toward the work stream's delivery (only with `--url`/`--pr`) |

**Examples:**

```bash
# From the event an integration notification referenced
ficus workstream track ws-123 --event b2b7c1d0-...

# By explicit reference
ficus workstream track ws-123 --issue owner/repo#12
ficus workstream track ws-123 --issue KEY-123
ficus workstream track ws-123 --pr owner/repo#34 --connection conn-abc

# By resource URL
ficus workstream track ws-123 --url https://github.com/owner/repo/pull/34
ficus workstream track ws-123 --url https://linear.app/workspace/issue/KEY-123/slug

# Flag an additional pull request as a delivery change request: it must also
# be merged before the stream can finish
ficus workstream track ws-123 --pr owner/repo#35 --delivery
ficus workstream track ws-123 --url https://github.com/owner/repo/pull/35 --delivery
```

Tracking a PR this way never changes the work stream's primary delivery PR
(`metadata.codeHost.changeRequest`); it adds a followed resource without
affecting `reviewed-merge`/`auto-merge` completion, unless `--delivery` flags it,
in which case `ficus workstream finish` additionally requires it to be merged.
`--delivery` combined with `--issue` or `--event` is rejected — an issue is
never a delivery change request, and an event's resource kind isn't known
until the server resolves it. Likewise, `--connection` combined with `--url`
or `--event` is rejected with `--connection applies to --issue and --pr
only` — it only ever applied to a resolved `--issue`/`--pr` reference, so
silently dropping it there would let a mistyped combination look like it
took effect. Linear has no pull requests: `--pr KEY-123` and `--delivery`
against a Linear reference or URL are both rejected with an error, and
`--issue KEY-123` resolves the issue live through the squad's Linear
connection (`409` if that connection needs revalidation, `404` if the issue
is unreadable or unknown).

---

### untrack

Stop tracking an issue or pull request on a work stream.

```bash
ficus workstream untrack <id> [options]
```

**Arguments:**

| Argument | Description    |
| -------- | -------------- |
| `id`     | Work stream ID |

**Options (choose exactly one of `--url`, `--issue`, `--pr`):**

| Option                         | Description                                                            |
| ------------------------------ | ---------------------------------------------------------------------- |
| `--url <url>`                  | Untrack by code-host resource URL                                      |
| `--issue <ref>`                | Untrack a GitHub issue (`owner/repo#12`) or a Linear issue (`KEY-123`) |
| `--pr <ref>`                   | Untrack a GitHub pull request, e.g. `owner/repo#12`                    |
| `--connection <connection-id>` | Integration connection ID (`--issue`/`--pr` only)                      |

**Examples:**

```bash
ficus workstream untrack ws-123 --issue owner/repo#12
ficus workstream untrack ws-123 --issue KEY-123
```

Untracking the delivery PR is rejected — edit `metadata.codeHost.changeRequest`
instead of untracking it.

Untracking a Linear issue also releases the Linear agent session on it that is
bound to the stream: the session gets the final response "Ficus stopped tracking
this work." and no further progress.

---

## Attention (watch)

A work stream inherits its squad's attention levels until you set its own. `decisions` covers its reviews and blockers; `progress` covers its presence in the feed and its completion notice. Levels are `mute`, `show`, or `notify`.

```bash
ficus workstream subscription STREAM_ID            # levels + whether they are inherited
ficus workstream watch STREAM_ID                   # both kinds at notify (alias of subscribe)
ficus workstream watch STREAM_ID --progress mute   # reviews still reach you, completions do not
ficus workstream unwatch STREAM_ID                 # drop the row; inherit the squad again
```

An omitted flag keeps the kind at its current EFFECTIVE level — the level stored on this stream's own row, otherwise the level inherited from the squad, otherwise the default `show`. Changing one kind never turns the other one up, so setting one flag on an inheriting stream writes a row that preserves what the other kind already did.

## Work Stream Statuses

Stored statuses are deliberately small:

| Status     | Description                                                       |
| ---------- | ----------------------------------------------------------------- |
| `queued`   | Not admitted under the squad concurrency cap (or parked); no slot |
| `active`   | Admitted; holds a concurrency slot                                |
| `done`     | Work stream is complete                                           |
| `canceled` | Work stream was canceled                                          |

Everything richer is a typed OPEN WAIT record plus a derived display state
(`ws list`/`ws get` show it): `in_progress` (live execution), `in_review`,
`waiting_on_answer`, `waiting_on_dependency` (an open dependency wait on another
stream), `awaiting_delivery` (completion-ready and waiting on its own delivery
pull request at the code host), `blocked` (open manual wait), and `idle` (active with no execution and no wait — the alarming one). Legacy
status filters (`pending`, `in_progress`, `blocked`, `review`) still map for
one release with a deprecation note.

## Common Workflows

### Basic Task Execution Flow

```bash
# 1. Create work stream for a task
ficus ws create "Implement feature X" --squad squad-123 --task task-456

# 2. Agent picks up and works on it
# (the derived state shows in_progress while an execution runs)

# 3. If stuck, agent requests input (opens a manual wait)
ficus ws request-input ws-123 -m "Need API credentials"

# 4. Manager resolves the input request (note delivered to the assignee)
ficus ws unblock ws-123 -m "API key: abc123xyz"

# 5. Agent completes and requests review
ficus ws request-review ws-123 -m "Implementation complete"

# 6. Manager approves — completes the stream in one transaction
ficus ws approve ws-123 -m "Approved. Follow-ups for a future stream: add rate-limit metrics"
```

### Managing metadata

```bash
ficus workstream set-meta <id> ledger.current.sequence 7
ficus workstream get-meta <id> ledger.current.sequence
ficus workstream get-meta <id>                          # all metadata
ficus workstream unset-meta <id> ledger.current.sequence
```

`set-meta` and `unset-meta` send only the requested dot-path delta. The server recursively merges objects, deletes keys set to `null`, and serializes concurrent updates so unrelated keys are preserved. Arrays replace the whole array; changing one element requires `get-meta`, local modification, and `set-meta` of the entire array key. Concurrent writers to the same key are last-serialized-writer-wins. Empty path segments and `__proto__`, `prototype`, or `constructor` segments are rejected. `get-meta` uses one entity GET, extracts the value client-side, and reports missing paths as errors.

`set-meta <id> tracked '[...]'` is schema-validated shape-for-shape against the
[canonical tracked-resource entry](../work-streams.md#tracked-issues-and-pull-requests),
and any newly introduced entry is authorized exactly like `ficus workstream track`.
`origin` is server-managed — a hand-written `origin` on a new entry is rejected
with `400`. Prefer `ficus workstream track`/`untrack`, which resolve identity and
stamp `origin` for you instead of requiring the whole array to be rewritten.

### Code Review Workflow

```bash
# Engineer submits for review
ficus ws request-review ws-123 \
  -m "PR ready for review" \
  --file src/feature.js

# Reviewer approves (completes the stream) or sends back
ficus ws approve ws-123
# or
ficus ws send-back ws-123 -m "Need more test coverage"

# Mid-work gate that should NOT complete the stream on approval
ficus ws request-review ws-123 -m "checkpoint: schema design" --no-complete
```

### Managing Dependencies

```bash
# Create dependent work streams
ficus ws create "Design database schema" --squad s1
# Returns: ws-schema

ficus ws create "Implement data layer" --depends-on ws-schema --squad s1
# This work stream won't start until ws-schema is done
```

### Agent Coordination

```bash
# Manager creates work stream and spawns agent
ficus squad spawn engineer squad-123 --workstream ws-feature

# Agent hands off to the reviewer when done
ficus ws handoff ws-feature --to agent-reviewer -m "Feature complete, ready for review"
```

## Pause and resume

`ficus workstream pause ID --reason "Hold for review"` stops current/queued work and suppresses automatic continuation until `ficus workstream resume ID`. Pause retains the slot unless separately parked or auto-parked. Parking a paused stream does not resume it. See [the workflow guide](../workflows.md#pause-park-and-resume).

## Agent terminal observation

Agent observation is separate from **user** `subscribe` / `unsubscribe` and does not
change the owner, participants, access, or workflow authority. Only the authenticated
calling agent can register itself, for a stream in its own squad with read access.

```bash
ficus workstream create "Deliver result" --squad <squad-id> --observe terminal
ficus workstream observe <id>                     # defaults to terminal
ficus workstream observe <id> --events terminal
ficus workstream observation <id>                 # caller's observing state
ficus workstream unobserve <id>
```

Creation registers atomically before dispatch. Repeated registration and removal
are idempotent; owner handoff does not change an observation. `get` also reports
`observing` for agent callers. No arbitrary recipient or other event set is supported.

The registration is consumed on the first **delivered done** or **cancellation**,
not a finished step, PR, passed CI, completion-ready, pause, or transient failure.
Observing an already terminal stream returns a conflict and creates no watch or
retrospective notice. Reopening does not restore a consumed watch; register again
after reopening. Removal cannot recall a terminal notice already persisted.

Updates are informational inbox messages with the outcome, owner and available
result link/notes. They are context for reporting back, **not assignments or
management instructions**. The owner continues execution, blocker handling,
reconciliation and delivery. No polling or parallel orchestration is needed.
Observers who are also owners get the existing owner notice rather than a duplicate.
A watch expires even when its recipient is unavailable: deleted, dormant, stopped,
error-halted or access-revoked conversations are not revived. Eligible idle
conversations may report back. Inbox receipts provide deduplication and delivery
retries without blocking completion on a delivery failure.
