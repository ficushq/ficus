import { and, eq, inArray } from 'drizzle-orm'
import {
  effectiveWorkflowStep,
  WORKFLOW_BRIEF_EFFECT_MAX,
  WORKFLOW_BRIEF_LABEL_MAX,
  WORKFLOW_BRIEF_NAME_MAX,
  workflowDecisionBriefValue,
  type WorkflowDecisionBrief,
  workflowGateRevisions,
  workflowOutcomeActionLabel,
  workflowOutcomeEffect,
  workflowOutcomeRequiresEvidence,
  workflowReviewBriefForAttempt,
  workflowStepProgress,
  type WorkflowAgentTypeName,
  type WorkflowBriefGateReview,
  type WorkflowBriefReview,
  type WorkflowBriefStep,
  type WorkflowBriefStepState,
  type WorkflowMergeReview,
  type WorkflowProgressState,
  type WorkflowRun,
  type WorkflowRunBrief,
  type WorkflowStep,
  type WorkStreamSlotWait,
  type WorkStreamWait,
  workflowReworkAttempt,
} from '@ficus/shared'
import { agentTypes, db, workStreamFlowRuns, type workStreams } from '../../db'
import {
  ensureReviewChangesInBackground,
  readReviewChangesBrief,
  REVIEW_CHANGES_CHECK_INTERVAL_MS,
  type ReviewChangesBrief,
} from '../work-streams/review-changes-store'
import { loadStreamSlotWaits } from '../work-streams/slot-waits'
import { listOpenWaits, type WorkStreamWaitRow } from '../work-streams/waits'
import { mergeReviewState } from './merge-review'
import { isDeliveryApprovalWait, isHumanFlowWait } from './wait-policy'

/**
 * The compact run view for clients with little memory (`GET /api/workflows/runs/:streamId/brief`):
 * the Progress list's steps and, for one named wait, what a person needs to decide its review.
 */

const SHA = /^[a-f0-9]{40}$/

function capped(value: string, max: number): string {
  const line = value.replace(/\s+/g, ' ').trim()
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line
}

const BRIEF_STATE: Record<WorkflowProgressState, WorkflowBriefStepState> = {
  done: 'done',
  active: 'current',
  waiting: 'current',
  rework: 'current',
  queued: 'current',
  upcoming: 'upcoming',
  'not-run': 'skipped',
}
/** Progress labels that say no more than the brief state does. */
const REDUNDANT_LABELS = new Set(['done:Done', 'upcoming:Upcoming'])

export interface WorkflowRunBriefInput {
  stream: { id: string; status: string; paused: boolean }
  run: { state: WorkflowRun; version: number }
  /** Every open wait of the stream. */
  openWaits: WorkStreamWaitRow[]
  slotWait?: WorkStreamSlotWait
  /** The wait whose review the caller is about to decide. */
  waitId?: string
  /** The stream's merge review, when the named wait is its final delivery wait. */
  mergeReview?: Pick<WorkflowMergeReview, 'required' | 'waitId'>
  /** The merge review's stored changes, when it has a snapshot. */
  changes?: ReviewChangesBrief | null
  /** The configured agent type names; without them an outcome's effect title-cases the type id. */
  typeName?: WorkflowAgentTypeName
}

function gateReview(
  input: WorkflowRunBriefInput,
  wait: WorkStreamWaitRow,
  decidable: boolean
): WorkflowBriefGateReview {
  const { state } = input.run
  const attemptId = wait.flowAttemptId!
  const unresolved: WorkflowBriefGateReview = {
    waitId: wait.id,
    kind: 'gate',
    ready: false,
    attemptId,
    revised: false,
    outcomes: [],
    reviewedRevisions: [],
  }
  const attempt = state.attempts.find((entry) => entry.id === attemptId && entry.status === 'running')
  if (!attempt) return unresolved
  let step: WorkflowStep
  try {
    step = effectiveWorkflowStep(state, attempt)
  } catch {
    // The attempt names a step the definition no longer has and pinned none of its own.
    return unresolved
  }
  const personDecides =
    step.kind === 'human-approval' || (step.kind === 'decision' && !!attempt.decision?.awaitingPerson)
  if (!personDecides) return unresolved
  const reviewedRevisions = workflowGateRevisions(state, attempt).map(({ attemptId, revision }) => ({
    attemptId,
    revision,
  }))
  // The brief the person decides from: the one written for this gate, or the one carried to it. A brief
  // recorded before the fields were renamed is sent with the current names.
  const reviewBrief = workflowReviewBriefForAttempt(state, attempt)
  const stored =
    reviewBrief.kind === 'authored' || reviewBrief.kind === 'carried-forward'
      ? reviewBrief.sources[0]?.decisionBrief?.value
      : undefined
  const decisionBrief = stored ? (workflowDecisionBriefValue(stored) as WorkflowDecisionBrief) : undefined
  return {
    ...unresolved,
    ready: decidable && state.status === 'running',
    revised: reviewedRevisions.some((source) => source.revision > 1),
    outcomes: Object.entries(step.outcomes).map(([key, transition]) => ({
      key,
      label: capped(workflowOutcomeActionLabel(key), WORKFLOW_BRIEF_LABEL_MAX),
      effect: capped(
        workflowOutcomeEffect(state, transition, attempt, key, { typeName: input.typeName }),
        WORKFLOW_BRIEF_EFFECT_MAX
      ),
      forward: !workflowOutcomeRequiresEvidence(step, transition),
    })),
    reviewedRevisions,
    ...(decisionBrief
      ? {
          decisionBrief: {
            ...decisionBrief,
            ...(reviewBrief.kind === 'carried-forward' ? { carriedForward: true as const } : {}),
          },
        }
      : {}),
  }
}

function briefReview(input: WorkflowRunBriefInput): WorkflowBriefReview | null {
  const { stream, run } = input
  const wait = input.waitId ? input.openWaits.find((entry) => entry.id === input.waitId) : undefined
  if (!wait || wait.workStreamId !== stream.id) return null
  // Core refuses every review decision on a paused or ended stream. A queued one still takes a gate decision.
  const decidable = !stream.paused && !['done', 'canceled'].includes(stream.status)
  if (isHumanFlowWait(wait)) return gateReview(input, wait, decidable)
  if (!isDeliveryApprovalWait(stream.id, wait)) return null
  const completionReady = decidable && run.state.status === 'completion-ready'
  const reworkAttemptId = workflowReworkAttempt(run.state)?.id ?? null
  if (input.mergeReview?.required && input.mergeReview.waitId === wait.id) {
    const head = input.changes?.headCommit
    const headCommit = head && SHA.test(head) ? head : null
    return {
      waitId: wait.id,
      kind: 'merge',
      // A merge is approved for the exact head the review shows. Parked work (queued) counts:
      // the review is the wait that parked it. `decidable` already rules out paused and ended work.
      ready: completionReady && !!headCommit,
      headCommit,
      baseBranch: input.changes?.baseBranch ?? null,
      changes: input.changes?.totals ?? null,
      reworkAttemptId,
    }
  }
  return {
    waitId: wait.id,
    kind: 'delivery',
    ready: completionReady && run.state.definition.completion.mode === 'review-approval',
    reworkAttemptId,
  }
}

export interface WorkflowBriefStepsInput {
  stream: { status: string; paused: boolean }
  state: WorkflowRun
  /** Every open wait of the stream. */
  openWaits: Array<Pick<WorkStreamWait, 'flowAttemptId'>>
  slotWait?: WorkStreamSlotWait
}

/** Pure: the Progress list's steps, as the brief and the Activity presence cards (`?steps=1`) send them. */
export function workflowBriefSteps(input: WorkflowBriefStepsInput): { listed: boolean; steps: WorkflowBriefStep[] } {
  const progress = workflowStepProgress(input.state, {
    status: input.stream.status,
    openWaits: input.openWaits,
    attemptAgents: {},
    paused: input.stream.paused,
    slotWait: input.slotWait,
  })
  return {
    listed: progress.listed,
    steps: progress.steps.map((step): WorkflowBriefStep => ({
      id: step.id,
      name: capped(step.name, WORKFLOW_BRIEF_NAME_MAX),
      state: BRIEF_STATE[step.state],
      label: REDUNDANT_LABELS.has(`${step.state}:${step.label}`) ? null : capped(step.label, WORKFLOW_BRIEF_LABEL_MAX),
    })),
  }
}

/** Pure: the brief from a run, its stream's facts and (for a merge review) the stored changes. */
export function buildWorkflowRunBrief(input: WorkflowRunBriefInput): WorkflowRunBrief {
  const { stream, run } = input
  const { listed, steps } = workflowBriefSteps({
    stream,
    state: run.state,
    openWaits: input.openWaits,
    slotWait: input.slotWait,
  })
  return {
    workStreamId: stream.id,
    version: run.version,
    status: run.state.status,
    listed,
    steps,
    review: briefReview(input),
  }
}

/**
 * The brief steps of many streams in one read, for the Activity presence cards. A stream whose
 * flow has not started has no entry, as its brief is null.
 */
export async function loadWorkflowBriefSteps(
  streams: Array<
    WorkflowBriefStepsInput['stream'] & Pick<WorkflowBriefStepsInput, 'openWaits' | 'slotWait'> & { id: string }
  >
): Promise<Map<string, WorkflowBriefStep[]>> {
  const result = new Map<string, WorkflowBriefStep[]>()
  if (!streams.length) return result
  const runs = await db
    .select({ workStreamId: workStreamFlowRuns.workStreamId, state: workStreamFlowRuns.state })
    .from(workStreamFlowRuns)
    .where(
      and(
        inArray(
          workStreamFlowRuns.workStreamId,
          streams.map((stream) => stream.id)
        ),
        eq(workStreamFlowRuns.activated, true)
      )
    )
  const byId = new Map(streams.map((stream) => [stream.id, stream]))
  for (const run of runs) {
    const stream = byId.get(run.workStreamId)!
    result.set(
      run.workStreamId,
      workflowBriefSteps({
        stream: { status: stream.status, paused: stream.paused },
        state: run.state,
        openWaits: stream.openWaits,
        slotWait: stream.slotWait,
      }).steps
    )
  }
  return result
}

/** The squad's names for the agent types a flow's participants run as. */
async function participantTypeNames(state: WorkflowRun): Promise<WorkflowAgentTypeName> {
  const ids = [...new Set(Object.values(state.definition.participants).map((entry) => entry.agentTypeId))]
  if (!ids.length) return () => undefined
  const rows = await db
    .select({ id: agentTypes.id, name: agentTypes.name })
    .from(agentTypes)
    .where(inArray(agentTypes.id, ids))
  const names = new Map(rows.map((row) => [row.id, row.name]))
  return (id) => names.get(id)
}

/** Reads what {@link buildWorkflowRunBrief} needs; the merge review and type names only for the wait that uses them. */
export async function loadWorkflowRunBrief(
  stream: Pick<typeof workStreams.$inferSelect, 'id' | 'squadId' | 'metadata' | 'status' | 'pause'>,
  run: Pick<typeof workStreamFlowRuns.$inferSelect, 'state' | 'version'>,
  waitId?: string
): Promise<WorkflowRunBrief> {
  const paused = !!stream.pause
  const [openWaits, slotWaits] = await Promise.all([
    listOpenWaits(db, stream.id),
    // As the stream list does: only an active, unpaused stream can be waiting for a slot.
    stream.status === 'active' && !paused ? loadStreamSlotWaits([stream.id]) : undefined,
  ])
  const wait = waitId ? openWaits.find((entry) => entry.id === waitId) : undefined
  const gate = !!wait && isHumanFlowWait(wait)
  const delivery = !!wait && !gate && isDeliveryApprovalWait(stream.id, wait)
  const [typeName, mergeReview] = await Promise.all([
    gate ? participantTypeNames(run.state) : undefined,
    delivery ? mergeReviewState(db, stream, run) : undefined,
  ])
  const merge = !!wait && !!mergeReview?.required && mergeReview.waitId === wait.id
  const changes = merge ? await readReviewChangesBrief(wait.id) : undefined
  // Like reading the review's changes: keep the head it will be approved for current, off the request.
  if (merge)
    ensureReviewChangesInBackground(stream.id, {
      waitId: wait.id,
      minCheckIntervalMs: REVIEW_CHANGES_CHECK_INTERVAL_MS,
    })
  return buildWorkflowRunBrief({
    stream: { id: stream.id, status: stream.status, paused },
    run,
    openWaits,
    slotWait: slotWaits?.get(stream.id),
    waitId,
    mergeReview,
    changes,
    typeName,
  })
}
