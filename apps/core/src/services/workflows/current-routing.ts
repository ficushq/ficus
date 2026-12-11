import type { WorkStreamExecutionContext } from '../../db/schema'
import { canonicalCompletionMode, type WorkflowRun, type WorkStreamRouting } from '@ficus/shared'
import { completionDeliveryOwner, type RoutingAttemptFact } from '../integrations/outputs/routing-audience'

interface RoutingStream {
  id: string
  status: string
  pause?: unknown
}

export interface RoutingRun {
  activated: boolean
  version: number
  state: Pick<WorkflowRun, 'status' | 'definition' | 'settledDeliveries'> & { attempts: RoutingAttemptFact[] }
  attemptAgents: Record<string, string>
}

interface RoutingWait {
  id: string
  flowAttemptId: number | null
}

/**
 * The current binding and holds are different facts. Keep the actor visible
 * while held, but never let the view of a held actor produce a wake target.
 * Callers making a delivery decision must evaluate external delivery and check
 * these facts again under the stream lock before accepting a wake.
 */
export function currentWorkStreamRouting(
  stream: RoutingStream,
  run: RoutingRun | undefined,
  waits: readonly RoutingWait[],
  options: { awaitsExternalDelivery: boolean } = { awaitsExternalDelivery: false }
): WorkStreamRouting | null {
  if (!run?.activated) return null
  const routing: WorkStreamRouting = { version: run.version, waitIds: [], attempts: [], delivery: null }
  if (stream.status === 'canceled' || stream.status === 'done') return routing
  const paused = stream.pause || run.state.status === 'paused'
  const queued = stream.status === 'queued'
  const waitIdsFor = (attemptId?: number) =>
    waits.filter((wait) => wait.flowAttemptId === null || wait.flowAttemptId === attemptId).map((wait) => wait.id)

  routing.waitIds = waitIdsFor()
  const delivery = completionDeliveryOwner(run)
  if (delivery) {
    const waitIds = waitIdsFor(delivery.attemptId)
    routing.delivery = {
      attemptId: delivery.attemptId,
      stepId: delivery.stepId,
      agentId: delivery.agentId,
      version: run.version,
      waitIds,
      state: paused
        ? 'paused'
        : waitIds.length || canonicalCompletionMode(run.state.definition.completion.mode) === 'review-approval'
          ? 'waiting'
          : options.awaitsExternalDelivery
            ? 'external'
            : queued
              ? 'queued'
              : 'actionable',
    }
  }

  if (!['running', 'paused'].includes(run.state.status)) return routing
  for (const attempt of run.state.attempts) {
    if (attempt.status !== 'running') continue
    const step = attempt.step ?? run.state.definition.steps.find((entry) => entry.id === attempt.stepId)
    const actor =
      step?.kind === 'agent'
        ? 'agent'
        : step?.kind === 'human-approval' || attempt.decision?.awaitingPerson
          ? 'human'
          : 'system'
    const agentId = actor === 'agent' ? (run.attemptAgents[String(attempt.id)] ?? null) : null
    const waitIds = waitIdsFor(attempt.id)
    routing.attempts.push({
      attemptId: attempt.id,
      stepId: attempt.stepId,
      actor,
      agentId,
      waitIds,
      state: paused
        ? 'paused'
        : waitIds.length || actor === 'human'
          ? 'waiting'
          : queued
            ? 'queued'
            : actor === 'agent' && !agentId
              ? 'unbound'
              : 'actionable',
    })
  }
  return routing
}

export type WorkStreamWakeTarget = { attemptId: number; stepId: string; agentId: string } & (
  { kind: 'attempt' } | { kind: 'delivery'; version: number }
)

export function runnableWorkStreamTargets(routing: WorkStreamRouting | null): WorkStreamWakeTarget[] {
  const targets: WorkStreamWakeTarget[] = []
  for (const { attemptId, stepId, agentId, state } of routing?.attempts ?? []) {
    if (agentId && state === 'actionable') targets.push({ kind: 'attempt', attemptId, stepId, agentId })
  }
  if (routing?.delivery?.state === 'actionable') {
    const { attemptId, stepId, agentId, version } = routing.delivery
    targets.push({ kind: 'delivery', attemptId, stepId, agentId, version })
  }
  return targets
}

/** Match only the server-captured binding for this execution, without inferring the agent's next task. */
export function workStreamTargetForExecution(
  routing: WorkStreamRouting | null | undefined,
  workStreamId: string,
  agentId: string,
  context: WorkStreamExecutionContext | null | undefined
) {
  if (!routing || context?.workStreamId !== workStreamId) return undefined
  if (context.deliveryVersion !== undefined) {
    const target = routing.delivery
    return target?.version === context.deliveryVersion &&
      target.attemptId === context.attemptId &&
      target.stepId === context.stepId &&
      target.agentId === agentId
      ? target
      : undefined
  }
  return routing.attempts.find(
    (target) => target.attemptId === context.attemptId && target.stepId === context.stepId && target.agentId === agentId
  )
}

export function workflowContinuationKey(target: { attemptId: number; version?: number }): string {
  return target.version === undefined ? `attempt:${target.attemptId}` : `delivery:${target.attemptId}:${target.version}`
}
