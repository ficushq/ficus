import { and, eq } from 'drizzle-orm'
import { isLiveAgentStatus, RECOVERY_ATTEMPT_BUDGET } from '@ficus/shared'
import { agents, executions, workStreamFlowRuns, workStreams } from '../../db'
import { workStreamTargetForExecution } from '../workflows/current-routing'
import { currentRoutingFor } from '../workflows/current-routing-store'
import type { DbHandle } from '../work-streams/waits'
import type { RecoveryRecord } from './store'

/**
 * Whether something current still owns this record, so that Continue can resume it. A stream hold for
 * which this is false has no decision left to make: Ficus clears it (`cleared-holds.ts`).
 */
export async function recoveryAttemptIsCurrent(tx: DbHandle, record: RecoveryRecord): Promise<boolean> {
  if (record.state.legacyImportUnbound) return false
  if (!record.workStreamId) return record.flowAttemptId == null
  if (record.state.withoutAttempt) {
    // The agent itself owns it, or the attempt it had when its budget ran out.
    if (record.flowAttemptId != null) return !!(await agentTarget(tx, record, record.flowAttemptId))
    const [agent] = await tx.select({ status: agents.status }).from(agents).where(eq(agents.id, record.agentId))
    return !!agent && isLiveAgentStatus(agent.status) && !(await recoveryStreamEnded(tx, record))
  }
  // A stream diagnostic without a captured attempt cannot acquire one later.
  if (record.flowAttemptId == null) return false
  const routing = await currentRoutingFor(record.workStreamId, tx)
  const [execution] = record.executionId
    ? await tx
        .select({ context: executions.flowContext })
        .from(executions)
        .where(and(eq(executions.id, record.executionId), eq(executions.agentId, record.agentId)))
    : []
  // A record's attempt number isn't sufficient proof: the execution may
  // have been rebound inline, or the captured step or delivery pass may be
  // stale. Keep the episode and its counters, but do not make it retryable.
  return (
    execution?.context?.attemptId === record.flowAttemptId &&
    !!workStreamTargetForExecution(routing, record.workStreamId, record.agentId, execution.context)
  )
}

/** The attempt or delivery pass this agent has now in the record's stream; `attemptId` asks for that one. */
export async function agentTarget(
  tx: DbHandle,
  record: Pick<RecoveryRecord, 'workStreamId' | 'agentId'>,
  attemptId?: number
): Promise<{ attemptId: number; deliveryVersion?: number } | undefined> {
  const routing = record.workStreamId ? await currentRoutingFor(record.workStreamId, tx) : null
  const targets: Array<{ agentId: string | null; attemptId: number; deliveryVersion?: number }> = [
    ...(routing?.attempts ?? []).map(({ agentId, attemptId }) => ({ agentId, attemptId })),
  ]
  if (routing?.delivery) {
    const { agentId, attemptId, version } = routing.delivery
    targets.push({ agentId, attemptId, deliveryVersion: version })
  }
  return targets.find(
    (target) => target.agentId === record.agentId && (attemptId === undefined || target.attemptId === attemptId)
  )
}

/** A finished or canceled stream has no work to continue, so its records are left as they are. */
export async function recoveryStreamEnded(
  tx: DbHandle,
  record: Pick<RecoveryRecord, 'workStreamId'>
): Promise<boolean> {
  if (!record.workStreamId) return false
  const [stream] = await tx
    .select({ status: workStreams.status })
    .from(workStreams)
    .where(eq(workStreams.id, record.workStreamId))
  return !stream || ['done', 'canceled'].includes(stream.status)
}

/**
 * Whether an attempt of the same lineage may take the record over; `adoptRecovery` does it on its next
 * run. Not a hold from before its cycle was exhausted, which only older versions wrote: an attempt that
 * adopted one would be held on a budget it never spent.
 */
export function recoveryIsAdoptable({ state }: RecoveryRecord): boolean {
  const heldEarly =
    state.state !== 'recovering' && state.cycleFailures < RECOVERY_ATTEMPT_BUDGET && !state.requestValidation
  return !state.legacyImportUnbound && !state.withoutAttempt && !heldEarly
}

/**
 * The current attempts that will take over this exhausted hold when they run: one of the same agent, or
 * those of the same participant. Clearing it instead would hand them a fresh budget unasked.
 */
export async function recoverySuccessors(tx: DbHandle, record: RecoveryRecord): Promise<number[]> {
  if (!record.workStreamId || record.flowAttemptId == null || !recoveryIsAdoptable(record)) return []
  const target = await agentTarget(tx, record)
  if (target) return target.attemptId === record.flowAttemptId ? [] : [target.attemptId]
  const [run] = await tx
    .select({ state: workStreamFlowRuns.state })
    .from(workStreamFlowRuns)
    .where(eq(workStreamFlowRuns.workStreamId, record.workStreamId))
  const participantOf = (id: number) => {
    const step = run?.state.attempts.find((attempt) => attempt.id === id)?.step
    return step?.kind === 'agent' ? step.participant : undefined
  }
  const participant = participantOf(record.flowAttemptId)
  if (!participant) return []
  const routing = await currentRoutingFor(record.workStreamId, tx)
  return (routing?.attempts ?? [])
    .map(({ attemptId }) => attemptId)
    .filter((attemptId) => attemptId !== record.flowAttemptId && participantOf(attemptId) === participant)
}

export async function recoveryAwaitsSuccessor(tx: DbHandle, record: RecoveryRecord): Promise<boolean> {
  return (await recoverySuccessors(tx, record)).length > 0
}
