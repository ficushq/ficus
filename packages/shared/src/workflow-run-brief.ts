import type { WorkflowDecisionBrief } from './workflow-decision-brief'
import type { WorkflowRun } from './workflow-runtime'
import type { WorkflowReviewedRevision } from './workflow-result-revisions'

/**
 * The compact view of a stream's flow for clients with little memory, from
 * `GET /api/workflows/runs/:streamId/brief`: the Progress list's steps and, for one named wait, what
 * a person needs to decide its review. It never carries instructions, evidence, prompts or files; a gate
 * review does carry the decision brief, which is written for the person.
 */

export const WORKFLOW_BRIEF_NAME_MAX = 120
export const WORKFLOW_BRIEF_LABEL_MAX = 60
export const WORKFLOW_BRIEF_EFFECT_MAX = 160

/**
 * A step's state, folded from the Progress list's states (`WorkflowProgressState`): `current` is a
 * step under way or held (in progress, waiting, returned for rework, queued) and `skipped` is a step
 * that did not run, or was stopped, on a stream that has ended.
 */
export type WorkflowBriefStepState = 'done' | 'current' | 'upcoming' | 'skipped'

export interface WorkflowBriefStep {
  id: string
  name: string
  state: WorkflowBriefStepState
  /** The Progress list's words for the step, or null when they only repeat the state. */
  label: string | null
}

export interface WorkflowBriefOutcome {
  /** The outcome to send in the `complete` command. */
  key: string
  label: string
  /** What deciding it does, such as "Next: Release (Engineer)". */
  effect: string
  /** False for a send-back, which needs notes; true when the work moves forward. */
  forward: boolean
}

interface WorkflowBriefReviewBase {
  waitId: string
  /** Whether the review can be decided as the stream and its flow stand now. */
  ready: boolean
}

/** What asking for changes on a finished flow needs, beside the feedback. */
interface WorkflowBriefReworkTarget {
  /**
   * The attempt to name in the `rework` command (`workflowReworkAttempt`): the delivery agent's
   * latest completed one. Null when there is none, so changes cannot be requested this way.
   */
  reworkAttemptId: number | null
}

/** A human approval step, or a decision step waiting for a person. */
export interface WorkflowBriefGateReview extends WorkflowBriefReviewBase {
  kind: 'gate'
  attemptId: number
  /** A result under review was amended after it was first handed off. */
  revised: boolean
  /** In declared order. Empty when the gate could not be resolved. */
  outcomes: WorkflowBriefOutcome[]
  /** What to send as the decision's `reviewedRevisions`. */
  reviewedRevisions: WorkflowReviewedRevision[]
  /**
   * The decision brief the person decides from, absent when the gate has none. `carriedForward`
   * marks one prepared for an earlier step, not written for this gate.
   */
  decisionBrief?: WorkflowDecisionBrief & { carriedForward?: true }
}

/** The final approval of a review-approval flow. */
export interface WorkflowBriefDeliveryReview extends WorkflowBriefReviewBase, WorkflowBriefReworkTarget {
  kind: 'delivery'
}

/** The review before a local merge; approving names `headCommit`. */
export interface WorkflowBriefMergeReview extends WorkflowBriefReviewBase, WorkflowBriefReworkTarget {
  kind: 'merge'
  headCommit: string | null
  baseBranch: string | null
  changes: { files: number; additions: number; deletions: number } | null
}

export type WorkflowBriefReview = WorkflowBriefGateReview | WorkflowBriefDeliveryReview | WorkflowBriefMergeReview

export interface WorkflowRunBrief {
  workStreamId: string
  version: number
  status: WorkflowRun['status']
  /**
   * False when the flow has true alternatives, which the Progress list does not show as a list:
   * `steps` is then every step in definition order rather than the order the work passes through.
   */
  listed: boolean
  steps: WorkflowBriefStep[]
  /** Set only when the request named a wait that is an open flow-owned review of this stream. */
  review: WorkflowBriefReview | null
}
