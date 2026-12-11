# Review changes and the reviewed local merge

Every human review on a stream with a repository shows the changes Core computed itself, in a **Changes** tab beside the handoff (or decision brief) and the attached files. A `reviewed-merge` stream that merges locally, or an `auto-merge` one while `allowAutoMerge` is not true, additionally needs a person to approve the exact commit before anything is merged, and finish enforces it.

## Which reviews get a Changes snapshot

One snapshot belongs to one review wait (`isReviewWait` in `apps/core/src/services/workflows/wait-policy.ts`):

- a `human-approval` step, or a decision step waiting for a person;
- the final delivery approval: a `review-approval` completion, or the merge review below;
- a review wait on a stream without a flow (`request-review`, including `--no-complete` checkpoints).

A stream has a repository when its ownership receipt names one, or, for a stream set up by hand, when `metadata.git` names `repository` and `baseBranch`. Streams without either get no snapshot and no tab.

## How Core computes it

`apps/core/src/services/work-streams/review-changes.ts` runs git in the squad runtime (`squadRepositoryExec`, the same path the local merge proof uses). There is no route, CLI option or command field that accepts a diff from anyone; attachments stay what they were (test reports, specs, screenshots).

- **Target.** Repository, branch, base branch, worktree and setup commit come from the ownership receipt; editable metadata is consulted only for a stream set up by hand. The repository must resolve inside the squad workspace.
- **Head.** `refs/heads/<branch>`, else the worktree's `HEAD`.
- **Base** (`chooseReviewBase`). The commit recorded at setup, moved forward to the merge base only when the stream's branch has itself merged a newer base, so other people's merged work never shows as this stream's changes. Without a recorded commit the merge base with the base branch is used. When the head is already contained in the base and no setup commit is recorded, the snapshot is unavailable (`base-missing`) but still records the head. The snapshot stores the commit used and which rule chose it (`setup` or `merge-base`); the tab shows both.
- **Safety.** The repository's refs, config and attributes belong to the agent working in it, so nothing they can change alters what the snapshot shows for a commit. Every git call runs without replace refs or grafts (`--no-replace-objects`, `GIT_NO_REPLACE_OBJECTS`, `GIT_GRAFT_FILE=/dev/null`, with git's `advice.graftFileDeprecated` hint switched off at command-line scope because the vm and k8s runtimes return stderr in the same output as stdout; a commit is read only from a whole output line that is a full SHA), and every diff pins on the command line what config could change: `--no-ext-diff --no-textconv` (no external drivers or filters run), `--ignore-submodules=none`, `--no-relative`, fixed `a/` and `b/` prefixes, `core.bigFileThreshold` and literal pathspecs. When reading listings, totals, patches or binary flags, redirect git's stderr to `/dev/null` so warnings never reach the parser. A file git reports as binary although neither side has a NUL byte in its first 8000 bytes (git's own test), as `-diff` in the repository's attributes would make it, is read with `--text` and shown. Listings use `-z`, so paths with spaces, quotes, newlines, tabs or non-ASCII characters survive exactly; each file's patch travels base64 on its own line, so no byte inside a patch can move text onto another file, and a batch whose line count does not match its files makes the snapshot unavailable. A path that is not valid UTF-8 is listed as `unreadable` rather than unchanged. Output is capped inside the box before it reaches Core, and the whole computation has a 30 second budget. Git's own error text is never stored or shown.
- **Limits** (`REVIEW_CHANGES_LIMITS` in `packages/shared/src/review-changes.ts`): at most 500 files listed (the rest counted as `filesOmitted`, totals stay exact), files over 3,000 changed lines or 100 KiB of patch summarized as `too-large`, binary files and submodules summarized, and at most 1 MiB of stored patch text (later files become `over-limit` and the snapshot is `truncated`). Every omission is a typed value the screen names.
- **States.** `pending` while the first computation runs, `ready`, or `unavailable` with a reason (`repository-missing`, `branch-missing`, `base-missing`, `runtime-unavailable`, `timed-out`, `git-error`) and a fixed sentence. The review itself never waits for the snapshot.
- **Uncommitted work.** When the worktree has uncommitted paths, the tab says they are not part of the review.

## When it is computed and refreshed

`ensureReviewChanges` (`review-changes-store.ts`) runs outside every transaction after a flow command, a dispatch pass, `request-review`, the merge review approval and finish refusals, and in the background when a review screen reads the snapshot (at most one live head read per review every 15 seconds). A head that moved replaces the snapshot, records `previousHeadCommit`, adds one to `revision` and emits `workStream.updated`; the screen then says the changes were updated. A closed review's snapshot is frozen as the record of what was decided.

## API

| Route                                                       | Permission                                                  | Behaviour                                                                                                                                              |
| ----------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/workstreams/:id/reviews/:waitId/changes`          | `workstreams:read` on the stream's squad, as for the review | The stored snapshot with patches, or `null` when the wait is not a review of this stream or the stream has no repository. Never waits for the runtime. |
| `POST /api/workstreams/:id/reviews/:waitId/changes/refresh` | same                                                        | "Try again": recomputes an open review now, at most once per 5 seconds.                                                                                |
| `POST /api/workflows/runs/:streamId/merge-review/approve`   | a person who may decide the merge review                    | Approves the merge review for `headCommit`.                                                                                                            |

`GET /api/workflows/runs/:streamId` includes `mergeReview: { required, waitId?, approval? }` while a person's approval is needed.

`GET /api/workflows/runs/:streamId/brief?wait=<waitId>` (`workstreams:read`, as for the run) is the small answer for clients that cannot hold the run or the patches, such as an e-paper device. It returns `{ workStreamId, version, status, listed, steps, review }`, or `null` without an activated flow:

- `steps` are the Progress list's steps (`workflowStepProgress` in `packages/shared/src/workflow-progress.ts`, the rule the web app shows), each `{ id, name, state, label }` with `state` one of `done`, `current`, `upcoming` or `skipped`. `listed` is `false` for a flow with true alternatives; the steps are then in definition order.
- `review` is set only when `wait` names an open flow-owned review of the stream. `kind: "gate"` carries `attemptId`, `outcomes` (`key`, `label`, `effect`, `forward`), `reviewedRevisions`, `revised` and, when the gate has one, `decisionBrief` (the brief's fields, with `carriedForward: true` when it was prepared for an earlier step); `kind: "delivery"` is a review-approval flow's final approval; `kind: "merge"` carries `headCommit`, `baseBranch` and `changes` (the snapshot's totals), read without its file list or patches. Both carry `reworkAttemptId`, the attempt a request for changes names in the `rework` command (`workflowReworkAttempt`), or `null` when there is none. `ready` says whether the review can be decided now: parked work can be, paused or ended work cannot.

Beside a gate's decision brief, which is written for the person, it carries no instructions, evidence, prompts or files (`buildWorkflowRunBrief` in `apps/core/src/services/workflows/run-brief.ts`).

## The reviewed local merge

`localMergeNeedsReview` in `packages/shared/src/local-merge.ts` is the one rule:

- a `reviewed-merge` stream that merges locally always needs the review;
- an `auto-merge` stream that merges locally needs it unless the squad's `metadata.policies.allowAutoMerge` is explicitly `true`, read live at dispatch and at finish (`mergeRequiresPerson` states this policy once);
- every other mode is unchanged. A flow that used to select `local-merge` is now `auto-merge`; streams already running on it when it was converted (`merge.reason: 'flow-selected-local-merge'`) need no review until they finish (see [Workflows: former names](workflows.md#former-names)).

**Opening.** At completion-ready, while no current approval exists, Core opens the delivery approval wait with "This work is ready to merge into `<base>` with a local merge" and computes its Changes snapshot. The delivery instructions tell the delivering agent to commit, attach no diff and end its turn without merging. The Action Center marks it `mergeReview` ("review before merge"), and the stream's delivery fact carries `mergeReview: true`, so its row in the work list reads **Review Before Merge** too; Farm shows it read-only with a link to the web review.

**Once opened, only a person closes it.** Binding a pull request in `codeHost` after the review opened turns the stream back into pull request delivery, but the review stays open and finish still needs an approval, now of the pull request's head: metadata alone cannot remove a review (except for an `auto-merge` flow once the squad allows auto-merge).

**Deciding.** The review screen shows the delivering attempt's handoff, the Changes tab and the attempt's files. Approving needs a person who may decide an approval gate limited to assigned reviewers (review permission, an assigned reviewer when the stream has any, with the owner or admin fallback). The approve command carries the run version and the head commit on screen; Core refuses a head other than the snapshot's with the error code `REVIEW_CHANGES_UPDATED`, which the web screen matches by code (the transport keeps it on `HttpResponseError.code`) to reload the changes, confirms the live head in the squad runtime (failing closed when it cannot be read), records the approval on the snapshot, closes the wait as approved and wakes the delivery participant once with the exact commit to merge. The run version does not change. A parked stream's review is decided the same way: the open review is the wait that parked it (admission parks a stream as `queued` once a wait outlasts the squad's blocked grace), so approving it closes that wait, asks admission to promote the stream at once, and holds the wake until the stream is admitted, when it reaches the delivery participant (at once with a free slot, otherwise when the admission reconciler promotes it). A paused stream is refused (409 `Work stream is paused; resume before deciding`), and so is a done or canceled one. When the Changes tab could not compute the diff, the screen asks the person to confirm they are approving the commit without seeing it. Request changes is the existing `rework` action, which returns the work to the delivering step and supersedes any approval; the next completion opens a new review. While the review is open, a refused `rework` names its reviewers among those who may request it.

**Finish.** For such a stream `finish` refuses, before the merge proof, when no current approval exists, and when the live branch head is not the approved commit (the approval is superseded and a new review opened). A recorded `git.commit` other than the approved commit is refused with the approval kept, since the branch is still the approved commit. After the proof it also refuses when the worktree head is not the approved commit. The verified record gains `metadata.delivery.localMerge.review`. Ficus merges nothing itself, so it cannot stop an agent running `git merge` in its box; such a stream can never be finished without an approval of the exact commit, and the reopened review says when the head is already in the base. Reopening a stream supersedes its approval.

## Verification

- `apps/core/src/services/work-streams/review-changes.git.test.ts`: the computation against real git (counts, renames, binary and large files, limits, odd paths, base selection, typed failures, drivers never run, the time budget).
- `apps/core/src/services/work-streams/review-changes-store.test.ts`: snapshots per review kind, refresh, freeze, the read route's permission.
- `apps/core/src/services/workflows/merge-review.test.ts`: the rule, both auto-merge cases, finish refusals and approval, including the approval of a parked stream and its wake on admission.
- `apps/web/src/components/ReviewChanges.test.tsx` and `apps/web/scripts/check-review-changes.ts` (rendered: ready, empty, truncated, unavailable, merge and updated-head states at 390 and 1280 px in both appearances).
