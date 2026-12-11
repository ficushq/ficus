import type { WorkflowAttempt, WorkflowRun } from './workflow-runtime'
import {
  workflowDecisionBriefValue,
  workflowDecisionBriefWithCompatibilityAliases,
  type WorkflowDecisionBrief,
} from './workflow-decision-brief'

export interface WorkflowBriefInterruption {
  executionId: string
  attemptId: number
  status: 'failed' | 'stopped'
  failureClass?: string | null
  endedAt: string
}
export interface WorkflowBriefContext {
  gateStepId: string
  previousDecisionAttemptId?: number
  returnIds: number[]
  revisionVersions: number[]
  interruptedExecutions: WorkflowBriefInterruption[]
}
export interface WorkflowBriefSubmission {
  value: WorkflowDecisionBrief
  submittedVersion: number
  contexts: WorkflowBriefContext[]
}
export type WorkflowReviewBriefBinding =
  | { kind: 'authored'; sourceAttemptIds: number[]; carriedSourceAttemptIds?: number[] }
  | { kind: 'carried-forward'; sourceAttemptId: number }
  | { kind: 'none' }
  | { kind: 'legacy' }

/** Resolve historical kind without letting today's definition rewrite a recorded round. */
export function workflowHistoricalStep(run: WorkflowRun, attempt: WorkflowAttempt) {
  return (
    attempt.step ??
    run.revisions?.[attempt.revision ?? 0]?.definition.steps.find((s) => s.id === attempt.stepId) ??
    run.definition.steps.find((s) => s.id === attempt.stepId)
  )
}
export function workflowEarlierHumanDecisions(
  run: WorkflowRun,
  gateStepId: string,
  versions: Record<number, number> = {}
) {
  return run.attempts
    .filter(
      (a) =>
        a.stepId === gateStepId &&
        workflowHistoricalStep(run, a)?.kind === 'human-approval' &&
        (a.status === 'completed' || a.status === 'returned') &&
        (a.outcome !== undefined || (a.status === 'returned' && !!a.feedback))
    )
    .sort((a, b) => (b.settledVersion ?? versions[b.id] ?? b.id) - (a.settledVersion ?? versions[a.id] ?? a.id))
}
/** Causal sources only. An agent is a boundary, not a bridge to an older producer's brief. */
export function workflowCausalAttempts(run: WorkflowRun, attempt: WorkflowAttempt): WorkflowAttempt[] {
  const found = new Map<number, WorkflowAttempt>()
  const pending = [...(attempt.sourceAttemptIds ?? [])]
  while (pending.length) {
    const id = pending.pop()!
    const source = run.attempts.find((a) => a.id === id)
    if (!source || found.has(id)) continue
    found.set(id, source)
    pending.push(...(source.sourceAttemptIds ?? []))
  }
  return [...found.values()].sort((a, b) => a.id - b.id)
}
function workflowBriefProducerSources(run: WorkflowRun, sourceIds: number[]): WorkflowAttempt[] {
  const found = new Map<number, WorkflowAttempt>()
  const pending = [...sourceIds]
  const visited = new Set<number>()
  while (pending.length) {
    const id = pending.pop()!
    if (visited.has(id) || id <= (run.attemptEpoch ?? 0)) continue
    visited.add(id)
    const source = run.attempts.find((a) => a.id === id)
    if (!source || !['completed', 'returned'].includes(source.status)) continue
    if (workflowHistoricalStep(run, source)?.kind === 'agent') {
      if (source.status === 'completed') found.set(id, source)
      continue
    }
    if (source.freshSession) continue
    // A fresh, explicitly bound return-to-human submission may be carried, never traversed.
    const bound = source.reviewBrief
    if (bound?.kind === 'authored')
      for (const sourceId of bound.sourceAttemptIds) {
        const producer = run.attempts.find((a) => a.id === sourceId)
        if (producer?.status === 'returned' && producer.id > (run.attemptEpoch ?? 0) && producer.decisionBrief)
          found.set(producer.id, producer)
      }
    pending.push(...(source.sourceAttemptIds ?? []))
  }
  return [...found.values()]
}
export function workflowCarryForwardSources(run: WorkflowRun, sourceIds: number[]): WorkflowAttempt[] {
  return workflowBriefProducerSources(run, sourceIds)
    .filter((a) => a.decisionBrief)
    .sort((a, b) => b.decisionBrief!.submittedVersion - a.decisionBrief!.submittedVersion || b.id - a.id)
}
/** Old settled agents have neither brief nor settledVersion (both were introduced together).
 * Infer presentation only along the same causal boundaries as carry-forward; never backfill history.
 */
export function workflowHasLegacyBriefSource(run: WorkflowRun, sourceIds: number[]): boolean {
  return workflowBriefProducerSources(run, sourceIds).some((a) => !a.decisionBrief && a.settledVersion === undefined)
}
export function workflowReviewBriefForAttempt(
  run: WorkflowRun,
  attempt: WorkflowAttempt
): {
  kind: 'authored' | 'carried-forward' | 'none' | 'legacy'
  sources: WorkflowAttempt[]
  carriedSources?: WorkflowAttempt[]
} {
  if (attempt.reviewBrief?.kind === 'legacy') return { kind: 'legacy', sources: [] }
  const kind = workflowHistoricalStep(run, attempt)?.kind
  if (attempt.freshSession && (kind === 'human-approval' || kind === 'decision')) return { kind: 'none', sources: [] }
  const binding = attempt.reviewBrief
  if (binding?.kind === 'authored')
    return {
      kind: 'authored',
      sources: run.attempts.filter((a) => binding.sourceAttemptIds.includes(a.id) && !!a.decisionBrief),
      ...(binding.carriedSourceAttemptIds?.length
        ? {
            carriedSources: run.attempts.filter(
              (a) => binding.carriedSourceAttemptIds!.includes(a.id) && !!a.decisionBrief
            ),
          }
        : {}),
    }
  if (binding?.kind === 'none') return { kind: 'none', sources: [] }
  // Historical bound rounds retain their original provenance after reopen; they do not donate to the new epoch.
  const scope = binding && attempt.id <= (run.attemptEpoch ?? 0) ? { ...run, attemptEpoch: 0 } : run
  const eligible = workflowCarryForwardSources(scope, attempt.sourceAttemptIds ?? [])
  if (binding?.kind === 'carried-forward') {
    const source = eligible.find((a) => a.id === binding.sourceAttemptId)
    return source ? { kind: 'carried-forward', sources: [source] } : { kind: 'none', sources: [] }
  }
  if (kind === 'decision')
    return eligible[0] ? { kind: 'carried-forward', sources: [eligible[0]] } : { kind: 'none', sources: [] }
  const direct = run.attempts.filter((a) => attempt.sourceAttemptIds?.includes(a.id))
  if (!direct.length || direct.some((a) => workflowHistoricalStep(run, a)?.kind === 'agent'))
    return { kind: 'legacy', sources: [] }
  return eligible[0] ? { kind: 'carried-forward', sources: [eligible[0]] } : { kind: 'none', sources: [] }
}
export interface WorkflowProducerReviewContext {
  gateStepId: string
  outcomes: string[]
  viaResume: boolean
  viaReturn?: boolean
  previousDecisions: Array<{
    attemptId: number
    version?: number
    kind: 'outcome' | 'return'
    outcome?: string
    notes?: string
  }>
  returns: Array<{
    id: number
    requestedByAttemptId: number
    targetStepId: string
    resumeAt: string
    feedback: string
    status: 'open' | 'resolved' | 'superseded'
  }>
  revisions: Array<{ version: number; reason: string }>
  interruptedExecutions: WorkflowBriefInterruption[]
}

/**
 * A copy of a run whose recorded briefs use the current field names, for showing a run as data (such as
 * `ficus workstream flow`). Stored runs are never rewritten, so briefs recorded before the rename keep
 * their earlier names there. Anything that is not a run's state is returned unchanged.
 */
export function workflowRunWithCurrentBriefNames<T>(state: T): T {
  return mapWorkflowRunBriefValues(state, workflowDecisionBriefValue)
}

/**
 * Serialize the run for both current and installed older clients without rewriting stored briefs.
 * Keep the API field aliases until a mobile release that reads the current names has shipped and
 * older installed versions that still read the aliases have aged out.
 */
export function workflowRunWithCompatibleBriefNames(state: WorkflowRun): WorkflowRun {
  return mapWorkflowRunBriefValues(state, workflowDecisionBriefWithCompatibilityAliases)
}

function mapWorkflowRunBriefValues<T>(state: T, mapValue: (value: unknown) => unknown): T {
  const run = state as { attempts?: unknown }
  if (!run || typeof run !== 'object' || !Array.isArray(run.attempts)) return state
  const withValue = <B>(submission: B): B => {
    const brief = submission as { value?: unknown } | undefined
    return brief && typeof brief === 'object' && brief.value !== undefined
      ? ({ ...brief, value: mapValue(brief.value) } as B)
      : submission
  }
  return {
    ...run,
    attempts: (run.attempts as WorkflowAttempt[]).map((attempt) =>
      !attempt || typeof attempt !== 'object'
        ? attempt
        : {
            ...attempt,
            ...(attempt.decisionBrief ? { decisionBrief: withValue(attempt.decisionBrief) } : {}),
            ...(Array.isArray(attempt.earlierResults)
              ? {
                  earlierResults: attempt.earlierResults.map((result) =>
                    result?.decisionBrief ? { ...result, decisionBrief: withValue(result.decisionBrief) } : result
                  ),
                }
              : {}),
          }
    ),
  } as T
}
