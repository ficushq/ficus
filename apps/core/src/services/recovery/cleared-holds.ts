import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { workStreamTitle } from '@ficus/shared'
import {
  agents,
  db,
  executions,
  inbox,
  recoveryDecisions,
  recoveryEpisodes,
  squads,
  workStreams,
  workStreamWaits,
  type DbTx,
} from '../../db'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { createLogger } from '../../lib/infra/logger'
import { SAFETY_STOP_FAILURE } from '../execution/failure-classification'
import { runnableWorkStreamTargets } from '../workflows/current-routing'
import { currentRoutingFor } from '../workflows/current-routing-store'
import { announceWaitsClosed, WAIT_SUPERSEDED_NOTE, type WorkStreamWaitRow } from '../work-streams/waits'
import { recoveryAttemptIsCurrent, recoveryAwaitsSuccessor, recoveryStreamEnded } from './ownership'
import type { RecoveryActor, RecoveryRecord } from './store'

const log = createLogger('recovery-cleared-holds')

/** The `recovery_decisions.action` that only Ficus itself writes, with a reason and without an actor. */
export const SYSTEM_CLEAR_ACTION = 'system-clear'
const CLEARED_NOTE = 'The step that owned this recovery hold ended, so Ficus cleared the hold.'
const HELD = sql`${recoveryEpisodes.state}->>'state' IN ('waiting-manager', 'waiting-owner', 'stopped')`

/** A decision arrived after the step ended. Nothing is left to decide, so it is not a failure to retry. */
export class RecoveryClearedError extends Error {
  readonly code = 'recovery_cleared'
  constructor() {
    super('This step has already ended, so Ficus cleared the hold. There is nothing left to decide.')
  }
}

/** Why a closed recovery wait takes no decision. */
export function closedRecoveryWaitError(wait: WorkStreamWaitRow): Error {
  return [CLEARED_NOTE, WAIT_SUPERSEDED_NOTE].includes(wait.resolutionNote ?? '')
    ? new RecoveryClearedError()
    : new Error('Input wait is already closed')
}

/**
 * Clear a held stream recovery that nothing current owns: the record is resolved with its counts kept,
 * its wait closes, and the decision is on record. A hold that a current attempt will adopt only loses
 * its card, because that attempt must not get a fresh budget.
 *
 * The caller holds the stream and record locks, has checked that nothing owns the record, and calls
 * {@link finishClearedHolds} after commit.
 */
export async function clearUnownedHold(
  tx: DbTx,
  record: RecoveryRecord,
  afterCommit: Array<() => void>,
  /** The person or manager whose Stop met the ended step; the system otherwise. */
  actor?: RecoveryActor
): Promise<RecoveryRecord> {
  const adopted = await recoveryAwaitsSuccessor(tx, record)
  if (record.waitId) {
    const closed = await tx
      .update(workStreamWaits)
      .set({
        closedAt: new Date(),
        resolution: 'cleared',
        resolutionNote: CLEARED_NOTE,
        ...(actor?.userId
          ? { resolvedByUserId: actor.userId }
          : actor?.agentId
            ? { resolvedByAgentId: actor.agentId }
            : {}),
      })
      .where(and(eq(workStreamWaits.id, record.waitId), isNull(workStreamWaits.closedAt)))
      .returning({ id: workStreamWaits.id })
    announceWaitsClosed(closed.map((wait) => wait.id))
  }
  if (adopted) {
    if (!record.waitId) return record
    const [kept] = await tx
      .update(recoveryEpisodes)
      .set({ waitId: null, version: record.version + 1, updatedAt: new Date() })
      .where(eq(recoveryEpisodes.id, record.id))
      .returning()
    return kept!
  }
  await tx.insert(recoveryDecisions).values({
    recoveryId: record.id,
    version: record.version,
    action: actor ? 'stop' : SYSTEM_CLEAR_ACTION,
    agentId: actor?.agentId,
    userId: actor?.userId,
    reason: await clearReason(tx, record),
  })
  const [cleared] = await tx
    .update(recoveryEpisodes)
    .set({
      state: { ...record.state, state: 'resolved', nextRetryAt: null, retired: true },
      version: record.version + 1,
      waitId: null,
      updatedAt: new Date(),
    })
    .where(eq(recoveryEpisodes.id, record.id))
    .returning()
  await informAboutClearedHold(tx, cleared!, afterCommit)
  await tellCurrentStep(tx, cleared!, afterCommit)
  return cleared!
}

async function clearReason(tx: DbTx, record: RecoveryRecord): Promise<string> {
  if (record.flowAttemptId != null)
    return `Flow attempt ${record.flowAttemptId}, which owned the hold, is no longer current.`
  if (!record.state.withoutAttempt) return 'No flow attempt owned the hold.'
  const [agent] = await tx.select({ status: agents.status }).from(agents).where(eq(agents.id, record.agentId))
  return `The held agent is no longer available (${agent?.status ?? 'removed'}).`
}

/** One short notice each for the squad manager and the stream's owner agent. It asks for nothing. */
async function informAboutClearedHold(tx: DbTx, record: RecoveryRecord, afterCommit: Array<() => void>) {
  const [row] = await tx
    .select({ stream: workStreams, managerAgentId: squads.managerAgentId })
    .from(workStreams)
    .innerJoin(squads, eq(squads.id, workStreams.squadId))
    .where(eq(workStreams.id, record.workStreamId!))
  if (!row) return
  const recipients = new Set([row.managerAgentId, row.stream.ownerAgentId].filter((id): id is string => Boolean(id)))
  recipients.delete(record.agentId)
  const count = record.state.failures
  const { InboxMessage } = await import('../../entities/InboxMessage')
  for (const recipientId of recipients)
    await InboxMessage.persistSystemAgentOnceInTransaction(
      tx,
      {
        recipientId,
        subject: `Recovery hold cleared on work stream ${workStreamTitle(row.stream)}`,
        content: `For information only; there is nothing to decide. Agent ${record.agentId} was held in work stream ${row.stream.id} after ${count} unexplained failure${count === 1 ? '' : 's'}. No current step owns that hold any more, so Ficus cleared it and the stream goes on. The failure count is kept.`,
        deliveryMode: 'follow-up',
        metadata: {
          source: 'recovery-hold-cleared',
          recoveryId: record.id,
          agentId: record.agentId,
          squadId: row.stream.squadId,
          workStreamId: row.stream.id,
        },
        wakeEligible: false,
      },
      `recovery-cleared:${record.id}:${recipientId}`,
      afterCommit
    )
}

/**
 * Tell the agents of the steps that can go on now that an earlier operation failed with an unknown
 * outcome. For an idle agent this is also the one wake that continues the stream; the key makes it one
 * per occasion and attempt. An agent that its provider stopped for safety, or that waits for someone,
 * is left alone.
 */
export async function tellCurrentStep(
  tx: DbTx,
  record: RecoveryRecord,
  afterCommit: Array<() => void>,
  { onlyAgentId, occasion = 'cleared' }: { onlyAgentId?: string; occasion?: string } = {}
): Promise<void> {
  const workStreamId = record.workStreamId!
  const { InboxMessage } = await import('../../entities/InboxMessage')
  for (const target of runnableWorkStreamTargets(await currentRoutingFor(workStreamId, tx))) {
    if (onlyAgentId && target.agentId !== onlyAgentId) continue
    if (!(await mayWake(tx, target.agentId))) continue
    await InboxMessage.persistSystemAgentOnceInTransaction(
      tx,
      {
        recipientId: target.agentId,
        subject: 'Check the state after an earlier failure',
        content: `Work stream ${workStreamId}, step ${target.stepId} (attempt ${target.attemptId}): an earlier operation of agent ${record.agentId} in this work stream failed without a confirmed result (attempted: ${record.state.attempted}). It may still have had effects. Check the affected state before you repeat it, and never repeat an unknown external side effect. Nobody has to decide about it, so continue your current step. Other waits, approvals, pauses and provider gates still apply.`,
        metadata: {
          source: 'workflow-wait-resolution',
          clearedRecoveryId: record.id,
          workStreamId,
          attemptId: target.attemptId,
          ...(target.kind === 'delivery' ? { delivery: true, deliveryVersion: target.version } : {}),
        },
        wakeEligible: true,
      },
      `recovery-${occasion}-step:${record.id}:${target.attemptId}:${target.agentId}`,
      afterCommit
    )
  }
}

/** Ficus never continues an agent whose provider stopped it for safety, or one that waits for someone. */
async function mayWake(tx: DbTx, agentId: string): Promise<boolean> {
  const [agent] = await tx.select({ status: agents.status }).from(agents).where(eq(agents.id, agentId))
  if (!agent || ['waiting-input', 'terminated'].includes(agent.status)) return false
  const [latest] = await tx
    .select({ status: executions.status, reason: executions.failureReason })
    .from(executions)
    .where(eq(executions.agentId, agentId))
    .orderBy(desc(executions.startedAt), desc(executions.id))
    .limit(1)
  return !(latest?.status === 'failed' && latest.reason === SAFETY_STOP_FAILURE.failureReason)
}

/** Clear every held recovery of a stream that nothing current owns. Call under the stream lock. */
export async function clearUnownedStreamHolds(
  tx: DbTx,
  workStreamId: string,
  afterCommit: Array<() => void>
): Promise<RecoveryRecord[]> {
  if (await recoveryStreamEnded(tx, { workStreamId })) return []
  const records = await tx
    .select()
    .from(recoveryEpisodes)
    .where(and(eq(recoveryEpisodes.workStreamId, workStreamId), HELD))
    .orderBy(recoveryEpisodes.createdAt)
    .for('update')
  const cleared: RecoveryRecord[] = []
  for (const record of records) {
    if (await recoveryAttemptIsCurrent(tx, record)) continue
    const next = await clearUnownedHold(tx, record, afterCommit)
    if (next.version !== record.version) cleared.push(next)
  }
  return cleared
}

/** After commit: withdraw what asked for a decision, and let the stream and its agents go on. */
export async function finishClearedHolds(records: RecoveryRecord[]): Promise<void> {
  for (const record of records) {
    try {
      await withdrawDecisionNotices(record.id)
    } catch (error) {
      log.warn(`Could not withdraw the notices of cleared recovery ${record.id}`, error)
    }
  }
  for (const workStreamId of new Set(records.map((record) => record.workStreamId!))) {
    try {
      const ofStream = records.filter((record) => record.workStreamId === workStreamId)
      await continueStream(workStreamId, ofStream)
    } catch (error) {
      // The holds are cleared; the flow reconciler dispatches again.
      log.warn(`Could not continue work stream ${workStreamId} after clearing its recovery holds`, error)
    }
  }
}

async function continueStream(workStreamId: string, cleared: RecoveryRecord[]): Promise<void> {
  const { WorkStream } = await import('../../entities/WorkStream')
  const stream = await WorkStream.find(workStreamId)
  if (!stream) return
  eventEmitter.emit('workStream.updated', { workStreamId, squadId: stream.squadId })
  const { promoteEligibleQueuedStreams } = await import('../work-streams/admission')
  await promoteEligibleQueuedStreams(stream.squadId)
  const { ensureFlowDispatch } = await import('../workflows/execution')
  await ensureFlowDispatch(workStreamId)
  // A whole-stream wait can have kept a step from starting: its agent exists only now.
  const afterCommit: Array<() => void> = []
  await db.transaction(async (tx) => {
    await tx.select({ id: workStreams.id }).from(workStreams).where(eq(workStreams.id, workStreamId)).for('update')
    for (const record of cleared) if (record.state.retired) await tellCurrentStep(tx, record, afterCommit)
  })
  afterCommit.forEach((callback) => callback())
}

async function withdrawDecisionNotices(recoveryId: string): Promise<void> {
  const { InboxMessage } = await import('../../entities/InboxMessage')
  const rows = await db
    .select()
    .from(inbox)
    .where(
      and(
        inArray(inbox.recipientType, ['agent', 'user']),
        isNull(inbox.readAt),
        sql`${inbox.metadata}->>'recoveryId' = ${recoveryId}`,
        sql`${inbox.metadata}->>'source' IN ('recovery-hold-opened', 'recovery-unroutable', 'recovery-decision-required')`
      )
    )
  for (const row of rows) await new InboxMessage(row).markAsRead()
}

/** The flow reconciler's backstop: holds an older version opened, or whose step ended some other way. */
export async function reconcileUnownedHolds(): Promise<void> {
  const streams = await db
    .selectDistinct({ id: recoveryEpisodes.workStreamId })
    .from(recoveryEpisodes)
    .innerJoin(workStreams, eq(workStreams.id, recoveryEpisodes.workStreamId))
    .where(and(HELD, inArray(workStreams.status, ['active', 'queued'])))
  for (const { id } of streams) {
    try {
      const afterCommit: Array<() => void> = []
      const cleared = await db.transaction(async (tx) => {
        await tx.select({ id: workStreams.id }).from(workStreams).where(eq(workStreams.id, id!)).for('update')
        return clearUnownedStreamHolds(tx, id!, afterCommit)
      })
      afterCommit.forEach((callback) => callback())
      if (cleared.length) await finishClearedHolds(cleared)
    } catch (error) {
      log.warn(`Could not clear unowned recovery holds of work stream ${id}`, error)
    }
  }
}
