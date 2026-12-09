import { SYSTEM_RECIPIENT_ID, workStreamRef, type ParkedWorkStreamChat } from '@ficus/shared'
import { eq, sql, type SQL } from 'drizzle-orm'
import { db, workStreams, type DbTx } from '../../db'
import { createLogger } from '../../lib/infra/logger'
import { eventEmitter } from '../../lib/infra/event-emitter'

/**
 * Nothing automatic runs the agent of a parked work stream (docs/wiki/workflows.md, "Pause, park,
 * and resume"). The invariant: an agent bound to a parked started flow has a running execution only
 * if a person started that turn by chatting with it directly. Two places keep it:
 *
 * - Execution pickup refuses a queued execution of such an agent unless the chat routes marked it as
 *   started by a person (`executions.started_by_person_chat`). Whatever created it waits for admission.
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

/** The execution columns the person-turn rule reads. */
export interface ExecutionTurnRef {
  id: SQL
  startedByPersonChat: SQL
  agentId: SQL
}

/**
 * SQL condition: the turn is a person's chat turn. Either a chat route marked it, or it opens with a
 * message a person sent in a direct chat (Send now, the requeue of a message that landed as a chat
 * turn settled). "Opens with" mirrors the opening claim (`claimInitialPendingMessagesForSessionDelivery`):
 * every pending steer row, or, only when there is none, the oldest pending follow-up. So the turn is a
 * person's only when that claim takes a person's message, and only when the turn has no opening message
 * of its own from anyone else (a monitor notice, a schedule prompt, another agent's message). A person's
 * follow-up waiting behind automatic steer rows marks nothing. Both marks are server-owned columns.
 */
export function personChatTurnSql(execution: ExecutionTurnRef): SQL {
  const pendingRow = (alias: string) => {
    const row = sql.raw(alias)
    return sql`${row}.agent_id = ${execution.agentId} AND ${row}.role = 'human' AND ${row}.pending AND ${row}.injected_at IS NULL`
  }
  const steer = (alias: string) => sql`COALESCE(${sql.raw(alias)}.metadata->>'deliveryMode', 'steer') <> 'follow-up'`
  return sql`(${execution.startedByPersonChat} OR (
    NOT EXISTS (
      SELECT 1 FROM messages AS own_message
      WHERE ${pendingRow('own_message')}
        AND own_message.metadata->>'executionId' = ${execution.id}::text
        AND NOT own_message.from_person_chat
    )
    AND (
      EXISTS (
        SELECT 1 FROM messages AS person_message
        WHERE ${pendingRow('person_message')} AND ${steer('person_message')} AND person_message.from_person_chat
      )
      OR (
        NOT EXISTS (SELECT 1 FROM messages AS steer_message WHERE ${pendingRow('steer_message')} AND ${steer('steer_message')})
        AND (
          SELECT follow_up.from_person_chat FROM messages AS follow_up
          WHERE ${pendingRow('follow_up')} AND follow_up.metadata->>'deliveryMode' = 'follow-up'
          ORDER BY follow_up.created_at ASC, follow_up.enqueue_order ASC
          LIMIT 1
        ) IS TRUE
      )
    )
  ))`
}

/** SQL condition: pickup holds this execution until its stream is admitted. */
export function heldByParkedStreamSql(execution: ExecutionTurnRef): SQL {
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
      id: sql`execution.id`,
      startedByPersonChat: sql`execution.started_by_person_chat`,
      agentId: sql`${agentId}::uuid`,
    })} AS held
    FROM executions AS execution
    WHERE execution.id = ${executionId}`)
  return row?.held === true
}

/**
 * In the claim transaction, once the turn has started: a turn of a parked crew agent that passed the
 * hold check because it opens with a person's pending chat message is a person's chat turn, so it is
 * marked as one (and only a turn that really starts is). The invariant check then sees it as allowed.
 */
export async function markPersonChatTurnIfParked(tx: DbTx, executionId: string, agentId: string): Promise<void> {
  await tx.execute(sql`
    UPDATE executions SET started_by_person_chat = true
    WHERE id = ${executionId} AND NOT started_by_person_chat
      AND ${boundToParkedFlowSql(sql`${agentId}::uuid`)}`)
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
