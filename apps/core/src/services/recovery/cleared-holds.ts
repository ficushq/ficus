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
import { announceWaitsClosed, WAIT_SUPERSEDED_NOTE, type DbHandle, type WorkStreamWaitRow } from '../work-streams/waits'
import { recoveryAttemptIsCurrent, recoveryAwaitsSuccessor, recoveryStreamEnded, recoverySuccessors } from './ownership'
import type { RecoveryActor, RecoveryRecord } from './store'

const log = createLogger('recovery-cleared-holds')

/** The `recovery_decisions.action` that only Ficus itself writes, with a reason and without an actor. */
export const SYSTEM_CLEAR_ACTION = 'system-clear'
const CLEARED_NOTE = 'The step that owned this recovery hold ended, so Ficus cleared the hold.'
const TAKEN_OVER_NOTE = 'The step that owned this recovery hold ended, and its next attempt takes the hold over.'
const HELD = sql`${recoveryEpisodes.state}->>'state' IN ('waiting-manager', 'waiting-owner', 'stopped')`

/** A decision arrived after the step ended. Nothing is left to decide, so it is not a failure to retry. */
export class RecoveryClearedError extends Error {
  readonly code = 'recovery_cleared'
  constructor() {
    super('This step has already ended, so Ficus cleared the hold. There is nothing left to decide.')
  }
}

/** A decision arrived after the step ended, but the hold goes on: the next attempt takes it over. */
export class RecoveryTakenOverError extends Error {
  readonly code = 'recovery_taken_over'
  constructor() {
    super(
      'This step has already ended, and its next attempt takes the hold over. Nothing was decided. If a decision is still needed, Ficus asks again when that attempt runs.'
    )
  }
}

/** Why a closed recovery wait takes no decision. */
export async function closedRecoveryWaitError(dbx: DbHandle, wait: WorkStreamWaitRow): Promise<Error> {
  if (![CLEARED_NOTE, TAKEN_OVER_NOTE, WAIT_SUPERSEDED_NOTE].includes(wait.resolutionNote ?? ''))
    return new Error('Input wait is already closed')
  const request = wait.structured?.request
  const [record] =
    request?.kind === 'continue'
      ? await dbx.select().from(recoveryEpisodes).where(eq(recoveryEpisodes.id, request.recoveryId))
      : []
  const goesOn =
    !!record &&
    record.state.state !== 'resolved' &&
    // The next attempt has taken it over already, or will.
    (record.flowAttemptId !== wait.flowAttemptId || (await recoveryAwaitsSuccessor(dbx, record)))
  return goesOn ? new RecoveryTakenOverError() : new RecoveryClearedError()
}

/** A stream hold nothing current owns or will take over. Nobody can decide it, so Ficus clears it. */
export async function recoveryIsClearable(dbx: DbHandle, record: RecoveryRecord): Promise<boolean> {
  return (
    record.workStreamId !== null &&
    !(await recoveryStreamEnded(dbx, record)) &&
    !(await recoveryAttemptIsCurrent(dbx, record)) &&
    !(await recoveryAwaitsSuccessor(dbx, record))
  )
}

/**
 * Whether {@link clearUnownedHold} has something to do: a hold to clear or, for one that stays, its old
 * card or a next attempt that can be told and has not been.
 */
async function holdNeedsClearing(dbx: DbHandle, record: RecoveryRecord): Promise<boolean> {
  if (await recoveryAttemptIsCurrent(dbx, record)) return false
  const takenOverBy = await recoverySuccessors(dbx, record)
  if (record.waitId || !takenOverBy.length) return true
  for (const target of runnableWorkStreamTargets(await currentRoutingFor(record.workStreamId!, dbx))) {
    if (!takenOverBy.includes(target.attemptId) || !(await mayWake(dbx, target.agentId))) continue
    const [told] = await dbx
      .select({ id: inbox.id })
      .from(inbox)
      .where(eq(inbox.idempotencyKey, stepNoticeKey(record, target, TAKEN_OVER)))
    if (!told) return true
  }
  return false
}

/**
 * Clear a held stream recovery that nothing current owns: the record is resolved with its counts kept,
 * its wait closes, and the decision is on record. A hold that a current attempt will adopt only loses
 * its card, because that attempt must not get a fresh budget; `resolved` is then false, and that
 * attempt is told once.
 *
 * The caller holds the stream and record locks, has checked that nothing owns the record, and calls
 * {@link finishClearedHolds} after commit.
 */
export async function clearUnownedHold(
  tx: DbTx,
  record: RecoveryRecord,
  afterCommit: Array<() => void>,
  /** The person or manager whose Stop met the ended step; the system otherwise. Not used for a hold that stays. */
  actor?: RecoveryActor
): Promise<{ record: RecoveryRecord; resolved: boolean }> {
  const adopted = await recoveryAwaitsSuccessor(tx, record)
  if (record.waitId) {
    const closed = await tx
      .update(workStreamWaits)
      .set({
        closedAt: new Date(),
        resolution: 'cleared',
        resolutionNote: adopted ? TAKEN_OVER_NOTE : CLEARED_NOTE,
        ...(adopted
          ? {}
          : actor?.userId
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
    if (record.waitId)
      record = (
        await tx
          .update(recoveryEpisodes)
          .set({ waitId: null, version: record.version + 1, updatedAt: new Date() })
          .where(eq(recoveryEpisodes.id, record.id))
          .returning()
      )[0]!
    await tellSuccessor(tx, record, afterCommit)
    return { record, resolved: false }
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
  return { record: cleared!, resolved: true }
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

const TAKEN_OVER = 'taken-over'
const stepNoticeKey = (record: RecoveryRecord, target: { attemptId: number; agentId: string }, occasion: string) =>
  `recovery-${occasion}-step:${record.id}:${target.attemptId}:${target.agentId}`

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
  {
    onlyAgentId,
    takenOverBy,
    occasion = takenOverBy ? TAKEN_OVER : 'cleared',
  }: {
    onlyAgentId?: string
    /** The hold stays: tell only these attempts, which take it over. */
    takenOverBy?: number[]
    occasion?: string
  } = {}
): Promise<void> {
  const workStreamId = record.workStreamId!
  const next = takenOverBy
    ? 'This attempt takes over the recovery hold that followed. An authorized decision is needed before it can use tools; do not resolve the hold yourself. Continue your current step after that decision.'
    : 'Nobody has to decide about it, so continue your current step.'
  const { InboxMessage } = await import('../../entities/InboxMessage')
  for (const target of runnableWorkStreamTargets(await currentRoutingFor(workStreamId, tx))) {
    if (onlyAgentId && target.agentId !== onlyAgentId) continue
    if (takenOverBy && !takenOverBy.includes(target.attemptId)) continue
    if (!(await mayWake(tx, target.agentId))) continue
    await InboxMessage.persistSystemAgentOnceInTransaction(
      tx,
      {
        recipientId: target.agentId,
        subject: 'Check the state after an earlier failure',
        content: `Work stream ${workStreamId}, step ${target.stepId} (attempt ${target.attemptId}): an earlier operation of agent ${record.agentId} in this work stream failed without a confirmed result (attempted: ${record.state.attempted}). It may still have had effects. Check the affected state before you repeat it, and never repeat an unknown external side effect. ${next} Other waits, approvals, pauses and provider gates still apply.`,
        metadata: {
          source: 'workflow-wait-resolution',
          ...(takenOverBy ? { heldRecoveryId: record.id } : { clearedRecoveryId: record.id }),
          workStreamId,
          attemptId: target.attemptId,
          ...(target.kind === 'delivery' ? { delivery: true, deliveryVersion: target.version } : {}),
        },
        wakeEligible: true,
      },
      stepNoticeKey(record, target, occasion),
      afterCommit
    )
  }
}

/** Wake the attempt that takes this hold over, so that the decision is asked for there. */
async function tellSuccessor(tx: DbTx, record: RecoveryRecord, afterCommit: Array<() => void>): Promise<void> {
  const takenOverBy = await recoverySuccessors(tx, record)
  if (takenOverBy.length) await tellCurrentStep(tx, record, afterCommit, { takenOverBy })
}

/** Ficus never continues an agent whose provider stopped it for safety, or one that waits for someone. */
async function mayWake(tx: DbHandle, agentId: string): Promise<boolean> {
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

/**
 * Clear every held recovery of a stream that nothing current owns. Call under the stream lock. Returns
 * the records it acted on, including holds that stay for their next attempt.
 */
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
    if (await holdNeedsClearing(tx, record)) cleared.push((await clearUnownedHold(tx, record, afterCommit)).record)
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
    for (const record of cleared)
      await (record.state.retired ? tellCurrentStep : tellSuccessor)(tx, record, afterCommit)
  })
  afterCommit.forEach((callback) => callback())
}

/** Not the notices of a card that is open: the next attempt can already have taken the hold over. */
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
        sql`${inbox.metadata}->>'source' IN ('recovery-hold-opened', 'recovery-unroutable', 'recovery-decision-required')`,
        sql`NOT EXISTS (SELECT 1 FROM ${workStreamWaits}
          WHERE ${workStreamWaits.id}::text = ${inbox.metadata}->>'waitId' AND ${workStreamWaits.closedAt} IS NULL)`
      )
    )
  for (const row of rows) await new InboxMessage(row).markAsRead()
}

/**
 * The flow reconciler's backstop: holds an older version opened, or whose step ended some other way.
 * Ownership is read without a lock, so that a hold which stays never locks its stream; the clearing
 * checks it again under the lock.
 */
export async function reconcileUnownedHolds(): Promise<void> {
  const held = await db
    .select({ record: recoveryEpisodes })
    .from(recoveryEpisodes)
    .innerJoin(workStreams, eq(workStreams.id, recoveryEpisodes.workStreamId))
    .where(and(HELD, inArray(workStreams.status, ['active', 'queued'])))
  const done = new Set<string>()
  for (const { record } of held) {
    const id = record.workStreamId!
    if (done.has(id)) continue
    try {
      if (!(await holdNeedsClearing(db, record))) continue
      // One pass clears every hold of the stream.
      done.add(id)
      const afterCommit: Array<() => void> = []
      const cleared = await db.transaction(async (tx) => {
        await tx.select({ id: workStreams.id }).from(workStreams).where(eq(workStreams.id, id)).for('update')
        return clearUnownedStreamHolds(tx, id, afterCommit)
      })
      afterCommit.forEach((callback) => callback())
      if (cleared.length) await finishClearedHolds(cleared)
    } catch (error) {
      log.warn(`Could not clear unowned recovery holds of work stream ${id}`, error)
    }
  }
}
