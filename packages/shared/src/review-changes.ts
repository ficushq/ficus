/**
 * The Changes snapshot of a human review: the diff Core computes itself, in the squad runtime,
 * between a stream's recorded base and its head when a review opens. There is no way for an agent
 * to supply it. One snapshot belongs to one review wait.
 */

/** Storage and display bounds. Everything beyond them is summarized and named, never cut silently. */
export const REVIEW_CHANGES_LIMITS = {
  /** Files listed; the rest are counted, not listed. */
  maxFiles: 500,
  /** Above this many changed lines a file is summarized by its counts. */
  maxFileChangedLines: 3000,
  /** Above this much patch text a file is summarized. */
  maxFilePatchBytes: 100 * 1024,
  /** Stored patch text for the whole snapshot. */
  maxTotalPatchBytes: 1024 * 1024,
} as const

export type ReviewChangesLimits = { [K in keyof typeof REVIEW_CHANGES_LIMITS]: number }

export const REVIEW_CHANGES_UNAVAILABLE_REASONS = [
  'repository-missing',
  'branch-missing',
  'base-missing',
  'runtime-unavailable',
  'timed-out',
  'git-error',
] as const
export type ReviewChangesUnavailableReason = (typeof REVIEW_CHANGES_UNAVAILABLE_REASONS)[number]

export type ReviewChangesFileStatus = 'added' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'type-changed'

/** Whether a file's patch text is stored, and when it is not, why. */
export type ReviewChangesPatchState =
  | 'included'
  | 'binary'
  | 'too-large'
  | 'over-limit'
  | 'no-content-change'
  | 'submodule'
  /** Git could not show this file's diff, for example a path that is not valid UTF-8. */
  | 'unreadable'

export interface ReviewChangesFile {
  path: string
  /** Renames and copies. */
  previousPath?: string
  status: ReviewChangesFileStatus
  /** Null for a binary file. */
  additions: number | null
  deletions: number | null
  patch: ReviewChangesPatchState
}

export interface ReviewChangesMergeApproval {
  headCommit: string
  approvedAt: string
  approvedByUserId: string | null
  superseded: boolean
}

export interface ReviewChanges {
  waitId: string
  workStreamId: string
  status: 'pending' | 'ready' | 'unavailable'
  reason?: ReviewChangesUnavailableReason
  /** A complete sentence from Core for `reason`; never raw git output. */
  message?: string
  base?: { commit: string; branch?: string; source: 'setup' | 'merge-base' }
  head?: { commit: string; branch?: string }
  /** The head the previous snapshot showed, when the changes were updated while the review was open. */
  previousHeadCommit?: string
  /** One more each time the base or head changed. */
  revision: number
  computedAt?: string
  totals?: { files: number; additions: number; deletions: number }
  /** Files beyond the listed ones. */
  filesOmitted?: number
  /** Some file is over-limit, or files were omitted. */
  truncated?: boolean
  /** The head is already contained in the base branch. */
  headContainedInBase?: boolean
  /** Paths `git status --porcelain` reports in the worktree: uncommitted, so not part of the review. */
  uncommittedPaths?: number
  /** Whether the review is still open; a closed review's snapshot is the record of what was decided. */
  open: boolean
  files?: ReviewChangesFile[]
  /** Patch text by index into `files`. */
  patches?: Record<number, string>
  /** Present on a merge review. */
  mergeApproval?: ReviewChangesMergeApproval
}

/** A stream's merge review as the run API reports it: present only when a person must approve the merge. */
export interface WorkflowMergeReview {
  required: boolean
  /** The open merge review wait, while one is open. */
  waitId?: string
  approval?: { headCommit: string; approvedAt: string; approvedByUserId: string | null; approvedByName?: string }
}

/** Error code for an approval whose reviewed head is no longer the snapshot's head. */
export const REVIEW_CHANGES_UPDATED_CODE = 'REVIEW_CHANGES_UPDATED'

const REASON_TEXT: Record<ReviewChangesUnavailableReason, string> = {
  'repository-missing':
    "The stream's repository is not available in the squad workspace, so its changes cannot be shown.",
  'branch-missing': "The stream's branch no longer exists in the repository, so its changes cannot be shown.",
  'base-missing': 'The base this stream was set up from could not be found, so its changes cannot be shown.',
  'runtime-unavailable': "The squad's runtime could not be reached, so the changes could not be computed. Try again.",
  'timed-out': 'Computing the changes took too long and was stopped. Try again.',
  'git-error': 'Git could not compute the changes for this stream. Try again.',
}

/** The fixed sentence for an unavailable reason. Git's own error text is never shown. */
export function reviewChangesReasonText(reason: ReviewChangesUnavailableReason): string {
  return REASON_TEXT[reason]
}
