import { randomUUID } from 'crypto'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { db, type DbTx } from '../../db'
import { agents, executions } from '../../db/schema'
import { Agent } from '../../entities/Agent'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { acquireAgentQueueLock, createQueuedAdmission } from '../execution/agent-admission'
import { ACTIVE_EXECUTION_STATUSES } from '../execution/status'
import { maintenanceStore } from '../maintenance/store'

/**
 * `questionData.questions[0].id` values that `Execution.fail` sets when an agent halts on provider
 * exhaustion or a rate limit (vs. a genuine `ask_human` question). These are "error halts" that can
 * be resumed (individually or in bulk) once the provider recovers.
 */
export const ERROR_HALT_QUESTION_IDS = new Set(['all_providers_exhausted', 'rate_limit'])

function isErrorHaltState(status: string, questionData: unknown): boolean {
  if (status !== 'waiting-input') return false
  const data = questionData as { questions?: Array<{ id?: string }> } | null
  const id = data?.questions?.[0]?.id
  return !!id && ERROR_HALT_QUESTION_IDS.has(id)
}

export function isErrorHalted(agent: Agent): boolean {
  return isErrorHaltState(agent.status, agent.questionData)
}

/** Human-readable reason an agent is halted (the exhaustion/rate-limit message). */
export function errorHaltReason(agent: Agent): string {
  return agent.questionData?.questions?.[0]?.question ?? 'Halted by a provider error.'
}

/** All agents currently halted by a provider/rate-limit error (squad-bound and squad-less). */
export async function listErrorHaltedAgents(): Promise<Agent[]> {
  const agents = await Agent.list({ status: 'waiting-input' })
  return agents.filter(isErrorHalted)
}

/**
 * `resumed-held`: resumed, but the agent's work stream is parked, so its turn waits for admission (it
 * shows as held in the agent's chat).
 */
export type ResumeHaltedResult = 'resumed' | 'resumed-held' | 'stale' | 'forbidden'

let beforeAuthoritativeLockHook: ((agentId: string) => Promise<void>) | undefined
export function setResumeHaltedBeforeAuthoritativeLockHookForTests(
  hook: ((agentId: string) => Promise<void>) | undefined
): void {
  beforeAuthoritativeLockHook = hook
}

/**
 * Atomically authorize and resume the current authoritative halt generation.
 * The maintenance lock and per-agent queue lock serialize every execution producer; the
 * authoritative agent row then fences termination, reassignment, duplicate replay, and stale cards.
 */
export async function resumeHaltedAgentAuthoritatively(
  agentId: string,
  authorize: (
    target: { ownerUserId: string | null; squadId: string | null },
    tx: DbTx
  ) => Promise<boolean> = async () => true
): Promise<ResumeHaltedResult> {
  const result = await db.transaction(async (tx) => {
    const { state: maintenance, databaseNow } = await maintenanceStore.readLocked(tx)
    await acquireAgentQueueLock(tx, agentId)
    await beforeAuthoritativeLockHook?.(agentId)
    const [target] = await tx.select().from(agents).where(eq(agents.id, agentId)).for('update')
    if (
      !target ||
      target.status !== 'waiting-input' ||
      target.pendingDormancyAt ||
      !isErrorHaltState(target.status, target.questionData)
    ) {
      return { outcome: 'stale' as const }
    }
    if (!(await authorize({ ownerUserId: target.ownerUserId, squadId: target.squadId }, tx))) {
      return { outcome: 'forbidden' as const }
    }

    const [previous] = await tx
      .select({ id: executions.id, status: executions.status, startedByPersonChat: executions.startedByPersonChat })
      .from(executions)
      .where(eq(executions.agentId, agentId))
      .orderBy(desc(executions.startedAt), desc(executions.id))
      .limit(1)
    // On a parked stream the agent may already have a turn held for admission: one pickup holds, or one
    // set aside while a person's chat ran. That turn resumes the step when the stream is admitted, so
    // Continue clears the halt and reports it as held rather than starting a second turn. Continuing a
    // person's chat turn that halted is a retry of that turn instead: it runs now, as its own turn, and
    // a queued held turn is set aside for it as for any person's chat.
    const { parkedFlowStreamForAgent, setAsideCandidateSql, setAsideHeldExecution } =
      await import('../work-streams/parked-crew')
    const [heldTurn] = await tx
      .select({ id: executions.id, status: executions.status })
      .from(executions)
      .where(
        and(eq(executions.agentId, agentId), sql`(${executions.status} = 'set-aside' OR ${setAsideCandidateSql()})`)
      )
      .limit(1)
    const [active] = await tx
      .select({ id: executions.id })
      .from(executions)
      .where(and(eq(executions.agentId, agentId), inArray(executions.status, [...ACTIVE_EXECUTION_STATUSES])))
      .limit(1)
    if (active && !heldTurn) return { outcome: 'stale' as const }
    const personRetry = previous?.startedByPersonChat === true && previous.id !== heldTurn?.id
    if (personRetry && active) {
      // Only a queued held turn may be in the way; it is set aside, unchanged, for the person's retry.
      if (active.id !== heldTurn?.id || !(await setAsideHeldExecution(tx, agentId, active)))
        return { outcome: 'stale' as const }
    }
    if (previous?.status === 'failed') {
      await tx
        .update(executions)
        .set({ status: 'completed', endedAt: databaseNow })
        .where(and(eq(executions.id, previous.id), eq(executions.status, 'failed')))
    }

    const metadata = (target.metadata ?? {}) as Record<string, unknown>
    await tx
      .update(agents)
      .set({
        status: 'idle',
        questionData: null,
        metadata:
          metadata.autoRestartCount || metadata.lastAutoRestartAt
            ? { ...metadata, autoRestartCount: 0, lastAutoRestartAt: 0 }
            : metadata,
        updatedAt: databaseNow,
      })
      .where(eq(agents.id, agentId))

    if (heldTurn && !personRetry) {
      const heldWorkStreamId = await parkedFlowStreamForAgent(agentId, tx)
      return {
        outcome: 'resumed' as const,
        heldWorkStreamId,
        executionId: null,
        executionStatus: null,
        previousExecutionId: previous?.status === 'failed' ? previous.id : null,
        squadId: target.squadId,
      }
    }

    const executionId = randomUUID()
    const status = maintenance.effective ? ('waiting-maintenance' as const) : ('queued' as const)
    const { executionFlowContext } = await import('../workflows/usage')
    const { assertAgentWorkStreamNotPaused } = await import('../work-streams/pause')
    await assertAgentWorkStreamNotPaused(agentId, tx)
    const flowContext = await executionFlowContext(agentId, tx)
    await tx.insert(executions).values({
      flowContext,
      id: executionId,
      agentId,
      status,
      // Continuing a person's chat turn that halted is a retry of that turn, as auto-restart is: it keeps
      // the mark that lets it run on a parked stream.
      startedByPersonChat: previous?.startedByPersonChat === true,
      maintenanceGeneration: maintenance.effective ? maintenance.generation : null,
      maintenanceQueuedAt: maintenance.effective ? databaseNow : null,
    })
    await createQueuedAdmission(tx, { agentId, executionId, state: status })
    // Continuing step work on a parked stream waits for admission like everything that is not a person's
    // chat; the caller is told so, and the agent's chat lists the turn as held.
    const heldWorkStreamId = previous?.startedByPersonChat ? null : await parkedFlowStreamForAgent(agentId, tx)
    return {
      outcome: 'resumed' as const,
      heldWorkStreamId,
      executionId,
      executionStatus: status,
      previousExecutionId: previous?.status === 'failed' ? previous.id : null,
      squadId: target.squadId,
    }
  })

  if (result.outcome === 'resumed') {
    eventEmitter.emit('agent.updated', { agentId, squadId: result.squadId })
    if (result.heldWorkStreamId && result.squadId) {
      const { emitArrivalsChanged } = await import('../work-streams/arrivals')
      emitArrivalsChanged([
        { workStreamId: result.heldWorkStreamId, squadId: result.squadId, agentIds: [agentId], parked: true },
      ])
    }
    if (result.previousExecutionId) {
      eventEmitter.emit('execution.updated', {
        executionId: result.previousExecutionId,
        agentId,
        status: 'completed',
      })
      eventEmitter.emit('execution.completed', {
        executionId: result.previousExecutionId,
        agentId,
        status: 'completed',
      })
    }
    if (result.executionId && result.executionStatus) {
      const payload = { executionId: result.executionId, agentId, status: result.executionStatus }
      eventEmitter.emit('execution.created', payload)
      if (result.executionStatus === 'queued') eventEmitter.emit('execution.queued', payload)
    }
  }
  return result.outcome === 'resumed' && result.heldWorkStreamId ? 'resumed-held' : result.outcome
}

/** Backward-compatible boolean wrapper for internal callers. */
export async function resumeHaltedAgent(agent: Agent): Promise<boolean> {
  const outcome = await resumeHaltedAgentAuthoritatively(agent.id)
  return outcome === 'resumed' || outcome === 'resumed-held'
}
