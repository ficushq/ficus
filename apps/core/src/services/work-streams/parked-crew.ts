import { SYSTEM_RECIPIENT_ID, workStreamRef, type ParkedWorkStreamChat } from '@ficus/shared'
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm'
import { db, executions, workStreams, type DbTx } from '../../db'
import { createLogger } from '../../lib/infra/logger'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { acquireAgentQueueLock, releaseExactAdmission, restoreQueueOwnedAdmission } from '../execution/agent-admission'
import { ACTIVE_EXECUTION_STATUSES } from '../execution/status'

/**
 * Nothing automatic runs the agent of a parked work stream (docs/wiki/workflows.md, "Pause, park,
 * and resume"). The invariant: an agent bound to a parked started flow has a running execution only
 * if a person started that turn by chatting with it directly. Two places keep it:
 *
 * - Execution pickup refuses a queued execution of such an agent unless the chat routes marked it as
 *   started by a person (`executions.started_by_person_chat`). Whatever created it waits for admission.
 *   A person's chat never joins or consumes such a held turn: the held turn is set aside (status
 *   `set-aside`, neither active nor ended) while the chat runs a turn of its own, and goes back to the
 *   queue, unchanged, when that chat turn ends. Pending rows bound to a set-aside turn are claimed by
 *   no other turn (services/agent/pending-delivery.ts).
 * - The single delivery rule: mail for such an agent is not accepted yet. It stays pending (never
 *   superseded) and reaches the agent in the admission batch. Its job is freshness, not containment.
 *
 * The admission reconciler checks the invariant on every pass and raises an alert if it ever breaks.
 */

const log = createLogger('parked-crew')

type DbHandle = DbTx | typeof db

/**
 * SQL condition: the agent named by `agentId` is bound by its flow to a parked started flow, meaning
 * a queued, unpaused stream whose activated flow is not paused and has dispatched at least one attempt.
 * The same shape as `isParkedStartedFlow` for integration deliveries.
 */
export function boundToParkedFlowSql(agentId: SQL): SQL {
  return sql`EXISTS (
    SELECT 1 FROM workflow_bindings AS parked_binding
    JOIN work_streams AS parked_stream ON parked_stream.id = parked_binding.work_stream_id
    JOIN work_stream_flow_runs AS parked_run ON parked_run.work_stream_id = parked_stream.id
    WHERE parked_binding.agent_id = ${agentId}
      AND parked_stream.status = 'queued'
      AND parked_stream.pause IS NULL
      AND parked_run.activated
      AND parked_run.state->>'status' IS DISTINCT FROM 'paused'
      AND parked_run.attempt_agents <> '{}'::jsonb
  )`
}

/** The parked started flow this agent is bound to, or null. Pass the transaction to read under its locks. */
export async function parkedFlowStreamForAgent(agentId: string, store: DbHandle = db): Promise<string | null> {
  const [row] = await store.execute<{ id: string }>(sql`
    SELECT parked_stream.id
    FROM workflow_bindings AS parked_binding
    JOIN work_streams AS parked_stream ON parked_stream.id = parked_binding.work_stream_id
    JOIN work_stream_flow_runs AS parked_run ON parked_run.work_stream_id = parked_stream.id
    WHERE parked_binding.agent_id = ${agentId}
      AND parked_stream.status = 'queued'
      AND parked_stream.pause IS NULL
      AND parked_run.activated
      AND parked_run.state->>'status' IS DISTINCT FROM 'paused'
      AND parked_run.attempt_agents <> '{}'::jsonb`)
  return row?.id ?? null
}

/**
 * SQL condition: the turn named by the execution columns is a person's chat turn. Either a chat route
 * marked it, or the agent has a pending, unclaimed message a person sent in a direct chat, which the
 * turn opens with (Send now, the requeue of a message that landed as a chat turn settled, a retry).
 * Both marks are server-owned columns; nothing is read from message metadata.
 */
export function personChatTurnSql(execution: { startedByPersonChat: SQL; agentId: SQL }): SQL {
  return sql`(${execution.startedByPersonChat} OR EXISTS (
    SELECT 1 FROM messages AS person_message
    WHERE person_message.agent_id = ${execution.agentId}
      AND person_message.role = 'human'
      AND person_message.pending
      AND person_message.injected_at IS NULL
      AND person_message.from_person_chat
      AND NOT EXISTS (
        SELECT 1 FROM executions AS aside
        WHERE aside.agent_id = person_message.agent_id AND aside.status = 'set-aside'
          AND aside.id::text = person_message.metadata->>'executionId'
      )
  ))`
}

/** SQL condition: pickup holds this execution until its stream is admitted. */
export function heldByParkedStreamSql(execution: { startedByPersonChat: SQL; agentId: SQL }): SQL {
  return sql`(NOT ${personChatTurnSql(execution)} AND ${boundToParkedFlowSql(execution.agentId)})`
}

/**
 * Whether pickup must hold this execution until its stream is admitted: its agent is bound to a
 * parked started flow and the turn is not a person's chat turn (see {@link personChatTurnSql}). Reads
 * the row and the pending messages, so a chat that joined after the execution was loaded is seen.
 */
export async function executionHeldByParkedStream(
  executionId: string,
  agentId: string,
  store: DbHandle = db
): Promise<boolean> {
  const [row] = await store.execute<{ held: boolean }>(sql`
    SELECT ${heldByParkedStreamSql({
      startedByPersonChat: sql`execution.started_by_person_chat`,
      agentId: sql`${agentId}::uuid`,
    })} AS held
    FROM executions AS execution
    WHERE execution.id = ${executionId}`)
  return row?.held === true
}

/**
 * In the claim transaction, after the hold check passed: a turn of a parked crew agent that starts
 * because it opens with a person's pending chat message is a person's chat turn, so it is marked as
 * one. The invariant check then sees it as allowed.
 */
export async function markPersonChatTurnIfParked(tx: DbTx, executionId: string, agentId: string): Promise<void> {
  await tx.execute(sql`
    UPDATE executions SET started_by_person_chat = true
    WHERE id = ${executionId} AND NOT started_by_person_chat
      AND ${boundToParkedFlowSql(sql`${agentId}::uuid`)}`)
}

/**
 * SQL condition on `executions`: a turn a person's chat sets aside rather than joins (queued or
 * waiting for maintenance, not marked as a person's chat turn, its agent bound to a parked started
 * flow). Unlike {@link heldByParkedStreamSql} it ignores pending person messages on purpose: a held
 * turn that a pending person message would release still carries automatic work, so a person's chat
 * must not join it either. Message edit uses the same condition, so it never refuses as busy for a
 * turn its own edit would set aside.
 */
export function setAsideCandidateSql(): SQL {
  return sql`(${executions.status} IN ('queued', 'waiting-maintenance') AND NOT ${executions.startedByPersonChat} AND ${boundToParkedFlowSql(sql`${executions.agentId}`)})`
}

/**
 * SQL condition on `messages`: a pending, unclaimed message a person sent in a direct chat that a turn
 * of its own should answer (not one bound to a set-aside turn, which never happens for a person's row
 * but is excluded so a held turn can never be released by one).
 */
function claimablePersonMessageSql(agentId: SQL): SQL {
  return sql`EXISTS (
    SELECT 1 FROM messages AS person_message
    WHERE person_message.agent_id = ${agentId}
      AND person_message.role = 'human'
      AND person_message.pending
      AND person_message.injected_at IS NULL
      AND person_message.from_person_chat
      AND NOT EXISTS (
        SELECT 1 FROM executions AS aside
        WHERE aside.agent_id = person_message.agent_id AND aside.status = 'set-aside'
          AND aside.id::text = person_message.metadata->>'executionId'
      )
  )`
}

/**
 * A person's chat found the agent's only active execution to be a turn it must not join (see
 * {@link setAsideCandidateSql}): set that turn aside so the chat runs a turn of its own. The held turn
 * keeps its message, its pending rows and its receipts; only its status changes and its admission
 * reservation is released, so the chat's turn can take the agent's one reservation. The caller holds
 * the agent queue lock (pickup and demotion take it too). Returns false when it is not such a turn.
 */
export async function setAsideHeldExecution(tx: DbTx, agentId: string, active: { id: string }): Promise<boolean> {
  const [aside] = await tx
    .update(executions)
    .set({ status: 'set-aside', maintenanceGeneration: null, maintenanceQueuedAt: null })
    .where(and(eq(executions.id, active.id), eq(executions.agentId, agentId), setAsideCandidateSql()))
    .returning({ id: executions.id })
  if (!aside) return false
  if (!(await releaseExactAdmission(tx, agentId, active.id)))
    throw new Error(`Held execution ${active.id} did not own the admission of agent ${agentId}`)
  return true
}

export interface SetAsideSettlement {
  /** Put back in the queue: emit `execution.queued` after commit. */
  restored: string | null
  /** Stopped because its stream was paused, canceled or finished: emit `execution.stopped` after commit. */
  stopped: string | null
}

/**
 * Settle the agent's set-aside turn once nothing of the agent is active. The caller holds the agent
 * queue lock.
 *
 * - If the agent's stream was paused, canceled or finished meanwhile, the turn is stopped, as those
 *   paths stop a held turn that is queued.
 * - While the stream is parked and a person's message is still pending (a follow-up the chat turn did
 *   not take in, interrupts Send now released), the turn stays aside: a pending person message lets
 *   pickup start a turn as the person's, so a held turn put back now would run with everything it
 *   carries. The person's own turn (the stranded requeue, Send now, the next chat) answers the
 *   message and puts the held turn back when it ends; admission puts it back too.
 * - Otherwise it goes back to the queue with its admission reservation. Pickup holds it again while
 *   the stream is parked, or starts it if the stream was admitted meanwhile.
 */
export async function restoreSetAsideExecution(tx: DbTx, agentId: string): Promise<SetAsideSettlement> {
  const none = { restored: null, stopped: null }
  const [active] = await tx
    .select({ id: executions.id })
    .from(executions)
    .where(and(eq(executions.agentId, agentId), inArray(executions.status, [...ACTIVE_EXECUTION_STATUSES])))
    .limit(1)
  if (active) return none
  const [aside] = await tx
    .select({ id: executions.id })
    .from(executions)
    .where(and(eq(executions.agentId, agentId), eq(executions.status, 'set-aside')))
    .orderBy(executions.startedAt, executions.id)
    .limit(1)
    .for('update')
  if (!aside) return none
  const [state] = await tx.execute<{ open: boolean; wait_for_person: boolean }>(sql`
    SELECT EXISTS (
        SELECT 1 FROM workflow_bindings AS binding
        JOIN work_streams AS stream ON stream.id = binding.work_stream_id
        WHERE binding.agent_id = ${agentId} AND stream.status IN ('queued', 'active') AND stream.pause IS NULL
      ) AS open,
      (${boundToParkedFlowSql(sql`${agentId}::uuid`)} AND ${claimablePersonMessageSql(sql`${agentId}::uuid`)}) AS wait_for_person`)
  if (!state?.open) {
    const [stopped] = await tx
      .update(executions)
      .set({ status: 'stopped', endedAt: sql`clock_timestamp()` })
      .where(and(eq(executions.id, aside.id), eq(executions.status, 'set-aside')))
      .returning({ id: executions.id })
    return { restored: null, stopped: stopped?.id ?? null }
  }
  if (state.wait_for_person) return none
  await tx
    .update(executions)
    .set({ status: 'queued' })
    .where(and(eq(executions.id, aside.id), eq(executions.status, 'set-aside')))
  if (!(await restoreQueueOwnedAdmission(tx, { agentId, executionId: aside.id })))
    throw new Error(`Set-aside execution ${aside.id} could not take back the admission of agent ${agentId}`)
  return { restored: aside.id, stopped: null }
}

/** Announce what {@link restoreSetAsideExecution} did, after its transaction committed. */
export function emitSetAsideSettlement(agentId: string, settlement: SetAsideSettlement): void {
  if (settlement.restored)
    eventEmitter.emit('execution.queued', { executionId: settlement.restored, agentId, status: 'queued' })
  if (settlement.stopped)
    eventEmitter.emit('execution.stopped', { executionId: settlement.stopped, agentId, status: 'stopped' })
}

/**
 * Backstop for chat turns that ended without `Execution.transitionTo` putting the held turn back
 * (orphan settlement, dead-owner recovery, sandbox-recovery endings), and for turns kept aside while a
 * person's message was pending: settle every set-aside turn whose agent has nothing active, optionally
 * only for some agents or the agents bound to one work stream. Each agent is settled on its own, so
 * one failure does not stop the rest. Returns the restored execution ids. Never throws.
 */
export async function restoreStrandedSetAsideExecutions(
  options: { workStreamId?: string; agentIds?: string[] } = {}
): Promise<string[]> {
  const restored: string[] = []
  if (options.agentIds && !options.agentIds.length) return restored
  let agentIds: string[]
  try {
    const activeStatuses = sql.join(
      ACTIVE_EXECUTION_STATUSES.map((status) => sql`${status}`),
      sql`, `
    )
    const rows = await db.execute<{ agent_id: string }>(sql`
      SELECT DISTINCT aside.agent_id
      FROM executions AS aside
      WHERE aside.status = 'set-aside'
        AND NOT EXISTS (
          SELECT 1 FROM executions AS active
          WHERE active.agent_id = aside.agent_id AND active.status::text IN (${activeStatuses})
        )
        ${
          options.workStreamId
            ? sql`AND aside.agent_id IN (SELECT agent_id FROM workflow_bindings WHERE work_stream_id = ${options.workStreamId})`
            : sql``
        }
        ${
          options.agentIds
            ? sql`AND aside.agent_id IN (${sql.join(
                options.agentIds.map((id) => sql`${id}::uuid`),
                sql`, `
              )})`
            : sql``
        }`)
    agentIds = [...rows].map((row) => row.agent_id)
  } catch (error) {
    log.warn('Could not list set-aside executions', error)
    return restored
  }
  for (const agentId of agentIds) {
    try {
      const settlement = await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM instance_maintenance_state WHERE id = 'global' FOR SHARE`)
        await acquireAgentQueueLock(tx, agentId)
        return restoreSetAsideExecution(tx, agentId)
      })
      emitSetAsideSettlement(agentId, settlement)
      if (settlement.restored) restored.push(settlement.restored)
    } catch (error) {
      log.warn(`Could not settle the set-aside execution of agent ${agentId}`, error)
    }
  }
  return restored
}

/**
 * Mail for an agent of a parked started flow is not accepted yet. Thrown from the acceptance
 * transaction; callers leave the mail pending for the admission batch. It is never a supersession.
 */
export class WorkStreamParkedDeliveryError extends Error {
  readonly code = 'WORK_STREAM_PARKED'
  constructor(readonly workStreamId: string) {
    super(`Work stream ${workStreamId} is waiting for capacity; this is delivered when it is admitted`)
    this.name = 'WorkStreamParkedDeliveryError'
  }
}

/**
 * Admission releases what pickup held: nudge the queued executions of the stream's bound agents so
 * they start now instead of at the next poll.
 */
export async function releaseHeldExecutions(workStreamId: string): Promise<void> {
  await restoreStrandedSetAsideExecutions({ workStreamId })
  try {
    const rows = await db.execute<{ id: string; agent_id: string }>(sql`
      SELECT execution.id, execution.agent_id
      FROM executions AS execution
      JOIN workflow_bindings AS binding ON binding.agent_id = execution.agent_id
      WHERE binding.work_stream_id = ${workStreamId} AND execution.status = 'queued'`)
    for (const row of rows)
      eventEmitter.emit('execution.queued', { executionId: row.id, agentId: row.agent_id, status: 'queued' })
  } catch (error) {
    log.warn(`Could not release held executions of work stream ${workStreamId}`, error)
  }
}

export interface ParkedExecutionViolation {
  executionId: string
  agentId: string
  workStreamId: string
  squadId: string
  status: string
}

/**
 * The invariant check: running executions of agents bound to a parked started flow that a person's
 * chat did not start. Empty when the invariant holds.
 */
export async function findParkedExecutionViolations(): Promise<ParkedExecutionViolation[]> {
  const rows = await db.execute<{
    execution_id: string
    agent_id: string
    work_stream_id: string
    squad_id: string
    status: string
  }>(sql`
    SELECT execution.id AS execution_id, execution.agent_id, stream.id AS work_stream_id,
      stream.squad_id, execution.status
    FROM executions AS execution
    JOIN workflow_bindings AS binding ON binding.agent_id = execution.agent_id
    JOIN work_streams AS stream ON stream.id = binding.work_stream_id
    JOIN work_stream_flow_runs AS run ON run.work_stream_id = stream.id
    WHERE execution.status = 'running'
      AND NOT execution.started_by_person_chat
      AND stream.status = 'queued'
      AND stream.pause IS NULL
      AND run.activated
      AND run.state->>'status' IS DISTINCT FROM 'paused'
      AND run.attempt_agents <> '{}'::jsonb`)
  return [...rows].map((row) => ({
    executionId: row.execution_id,
    agentId: row.agent_id,
    workStreamId: row.work_stream_id,
    squadId: row.squad_id,
    status: row.status,
  }))
}

/** How many person-chat turns on parked started flows are running now: work outside the cap. */
export async function countParkedChatTurns(): Promise<number> {
  const [row] = await db.execute<{ count: number }>(sql`
    SELECT count(*)::int AS count
    FROM executions AS execution
    WHERE execution.status = 'running'
      AND execution.started_by_person_chat
      AND ${boundToParkedFlowSql(sql`execution.agent_id`)}`)
  return Number(row?.count ?? 0)
}

/**
 * Run the invariant check and raise one operator alert per violating execution. A violation means a
 * path started an agent of a parked stream that pickup should have held; it names the stream and the
 * execution so the path can be found. Never throws.
 */
export async function checkParkedExecutionInvariant(): Promise<ParkedExecutionViolation[]> {
  try {
    const violations = await findParkedExecutionViolations()
    if (!violations.length) return violations
    const { InboxMessage } = await import('../../entities/InboxMessage')
    for (const violation of violations) {
      log.error(
        `Parked work stream invariant violated: execution ${violation.executionId} of agent ${violation.agentId} is running on parked work stream ${violation.workStreamId} without a person's chat`
      )
      await InboxMessage.sendOnce(
        {
          recipientType: 'system',
          recipientId: SYSTEM_RECIPIENT_ID,
          senderType: 'system',
          wakeEligible: false,
          subject: 'An agent of a parked work stream is running',
          content:
            `Execution ${violation.executionId} of agent ${violation.agentId} is running while its work stream ` +
            `${violation.workStreamId} is parked, and no person started it by chatting with the agent. Nothing ` +
            `automatic should run a parked agent: execution pickup holds such turns until the stream is admitted. ` +
            `Some path started it anyway; find which one created the execution. The turn is not stopped.`,
          metadata: {
            source: 'parked-execution-invariant',
            executionId: violation.executionId,
            agentId: violation.agentId,
            workStreamId: violation.workStreamId,
            squadId: violation.squadId,
          },
        },
        `parked-execution-invariant:v1:${violation.executionId}`
      )
    }
    return violations
  } catch (error) {
    log.warn('Could not check the parked work stream invariant', error)
    return []
  }
}

/**
 * The server-owned stamp for a person's chat with the agent of a parked started flow (the model copy
 * carries `parkedChatNote`). Null when the agent is not bound to one. Read outside any transaction.
 */
export async function parkedChatContext(agentId: string): Promise<ParkedWorkStreamChat | null> {
  try {
    const workStreamId = await parkedFlowStreamForAgent(agentId)
    if (!workStreamId) return null
    const [stream] = await db
      .select({ id: workStreams.id, number: workStreams.number, squadId: workStreams.squadId })
      .from(workStreams)
      .where(eq(workStreams.id, workStreamId))
    if (!stream) return null
    const { computeWorkStreamCapacity } = await import('./capacity')
    const capacity = (await computeWorkStreamCapacity([stream])).get(stream.id)
    return {
      workStreamRef: workStreamRef(stream),
      waitingFor: capacity?.state === 'waiting_on_someone' ? 'someone' : 'capacity',
    }
  } catch (error) {
    log.warn(`Could not read the parked work stream of agent ${agentId}`, error)
    return null
  }
}
