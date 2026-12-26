import {
  parseAssistantInboxConversationId,
  SYSTEM_RECIPIENT_ID,
  workStreamRef,
  type ParkedWorkStreamChat,
} from '@ficus/shared'
import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import {
  db,
  executionAdmissionReservations,
  executions,
  messages,
  workStreams,
  type DbTx,
  type WorkStreamExecutionContext,
} from '../../db'
import { createLogger } from '../../lib/infra/logger'
import { eventEmitter } from '../../lib/infra/event-emitter'
import {
  acquireAgentQueueLock,
  createQueuedAdmission,
  releaseExactAdmission,
  restoreQueueOwnedAdmission,
} from '../execution/agent-admission'
import { ACTIVE_EXECUTION_STATUSES } from '../execution/status'
import { ASSISTANT_FOR_PERSON_KEY, ASSISTANT_MESSAGE_KEY_PREFIX } from '../assistant-mail-mark'
import type { FlowMessage } from '../workflows/flow-message'
import { retireScopedWakeMessages, scopedWakeContext, scopedWakeGate } from './scoped-wake'

/**
 * Nothing automatic runs the agent of a parked work stream (docs/wiki/workflows.md, "Pause, park,
 * and resume"). The invariant: an agent bound to a parked started flow has a running execution only
 * if a person started that turn by chatting with it directly, or their Assistant did by messaging it
 * for them. A delegate working a task the Assistant handed it counts as that Assistant, in chat and
 * in mail (`speaksAsPerson`, services/assistant-mail-mark.ts). Two places keep it:
 *
 * - Execution pickup refuses a queued execution of such an agent unless it is marked as started by a
 *   person (`executions.started_by_person_chat`): by the chat routes, or by inbox delivery for mail
 *   the person's Assistant sent ({@link isOwnersAssistantMail}). Whatever created it waits for
 *   admission. A person's turn never joins or consumes such a held turn: the held turn is set aside
 *   (status `set-aside`, neither active nor ended) while the person's turn runs, and goes back to the
 *   queue, unchanged, when that turn ends. Pending rows bound to a set-aside turn are claimed by
 *   no other turn (services/agent/pending-delivery.ts).
 * - The single delivery rule: mail for such an agent is not accepted yet. It stays pending (never
 *   superseded) and reaches the agent in the admission batch. Its job is freshness, not containment.
 *   The one exception is the Assistant's own mail, which is the person speaking through it: it is
 *   accepted at once, alone, as a person's turn.
 *
 * The admission reconciler checks the invariant on every pass and raises an alert if it ever breaks.
 */

const log = createLogger('parked-crew')

type DbHandle = DbTx | typeof db

/**
 * Whether an inbox row is mail sent to an agent for a person through their Assistant. It must carry
 * the server's mark (`assistantForPerson`; see services/assistant-mail-mark.ts), and come from one of
 * the three senders the server marks: a tracked task request (`voice_assistant` at an Assistant
 * conversation's mailbox, `assistant:<id>`; the inbox route's own voice sender is `workspace:<user>`),
 * the Assistant's message tool (`user`, idempotency key `assistant-message:…`; a key a client
 * supplies is always stored under `inbox-send:`), or a delegate working a task the Assistant handed
 * it (`agent`, marked by the inbox route when it accepted the mail).
 */
export function isOwnersAssistantMail(row: FlowMessage): boolean {
  if (row.metadata?.[ASSISTANT_FOR_PERSON_KEY] !== true) return false
  if (row.senderType === 'agent') return true
  if (row.senderType === 'voice_assistant') return parseAssistantInboxConversationId(row.senderId) !== null
  return (
    row.senderType === 'user' &&
    typeof row.idempotencyKey === 'string' &&
    row.idempotencyKey.startsWith(ASSISTANT_MESSAGE_KEY_PREFIX)
  )
}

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

/** Also isolate a person answering separately from a held, exact obligation on an active stream. */
export function hasScopedSetAsideSql(agentId: SQL): SQL {
  return sql`EXISTS (SELECT 1 FROM executions isolated
    WHERE isolated.agent_id = ${agentId} AND isolated.status = 'set-aside'
      AND (isolated.flow_context->>'scopedAutomaticWake' = 'true'
        OR isolated.flow_context->>'borrowedLegacyAssignment' = 'true'
        OR isolated.flow_context->>'scopedControlWake' = 'true'))`
}

export function personTurnIsolationSql(agentId: SQL): SQL {
  return sql`(${boundToParkedFlowSql(agentId)} OR ${hasScopedSetAsideSql(agentId)})`
}

/** The parked started flow this agent is bound to, or null. Pass the transaction to read under its locks. */
export async function parkedFlowStreamForAgent(agentId: string, store: DbHandle = db): Promise<string | null> {
  const [workStreamId] = (await parkedFlowStreamsForAgents([agentId], store)).values()
  return workStreamId ?? null
}

/** {@link parkedFlowStreamForAgent} for many agents in one statement: agent ID to stream ID, parked ones only. */
export async function parkedFlowStreamsForAgents(
  agentIds: string[],
  store: DbHandle = db
): Promise<Map<string, string>> {
  if (!agentIds.length) return new Map()
  const rows = await store.execute<{ agent_id: string; id: string }>(sql`
    SELECT parked_binding.agent_id, parked_stream.id
    FROM workflow_bindings AS parked_binding
    JOIN work_streams AS parked_stream ON parked_stream.id = parked_binding.work_stream_id
    JOIN work_stream_flow_runs AS parked_run ON parked_run.work_stream_id = parked_stream.id
    WHERE parked_binding.agent_id IN (${sql.join(
      agentIds.map((id) => sql`${id}::uuid`),
      sql`, `
    )})
      AND parked_stream.status = 'queued'
      AND parked_stream.pause IS NULL
      AND parked_run.activated
      AND parked_run.state->>'status' IS DISTINCT FROM 'paused'
      AND parked_run.attempt_agents <> '{}'::jsonb`)
  return new Map([...rows].map((row) => [row.agent_id, row.id]))
}

/** The execution columns the person-turn rule reads. */
export interface ExecutionTurnRef {
  id: SQL
  startedByPersonChat: SQL
  agentId: SQL
  flowContext?: SQL
  /**
   * {@link boundToParkedFlowSql} for the agent, already answered by the query. For one that reads many
   * turns: Postgres answers the condition per turn or from all queued streams, as its statistics suggest.
   */
  boundToParkedFlow?: SQL
}

/**
 * The agents {@link boundToParkedFlowSql} holds for, as one read. It starts from the queued streams and
 * looks up everything else by ID (`OFFSET 0`), so it never reads the bindings of finished streams.
 */
export function agentsOfParkedFlowsSql(): SQL {
  return sql`SELECT binding.agent_id AS id
    FROM work_streams AS stream
    CROSS JOIN LATERAL (
      SELECT 1 FROM work_stream_flow_runs AS run
      WHERE run.work_stream_id = stream.id AND run.activated
        AND run.state->>'status' IS DISTINCT FROM 'paused'
        AND run.attempt_agents <> '{}'::jsonb
      OFFSET 0
    ) AS flow
    CROSS JOIN LATERAL (
      SELECT agent_id FROM workflow_bindings WHERE work_stream_id = stream.id OFFSET 0
    ) AS binding
    WHERE stream.status = 'queued' AND stream.pause IS NULL`
}

/**
 * SQL condition: the turn is a person's chat turn. Either a chat route marked it, or it opens with a
 * message a person sent in a direct chat (Send now, the requeue of a message that landed as a chat
 * turn settled). "Opens with" mirrors the opening claim (`claimInitialPendingMessagesForSessionDelivery`):
 * every pending steer row, or, only when there is none, the oldest pending follow-up. So the turn is a
 * person's only when that claim takes a person's message, and only when the turn has no opening message
 * of its own from anyone else (a monitor notice, a schedule prompt, another agent's message). A person's
 * follow-up waiting behind automatic steer rows marks nothing. Rows bound to a set-aside turn are left out,
 * as the opening claim leaves them out. Both marks are server-owned columns.
 */
export function personChatTurnSql(execution: ExecutionTurnRef): SQL {
  const pendingRow = (alias: string) => {
    const row = sql.raw(alias)
    // A row bound to a set-aside turn waits for that turn: no other turn's opening claim takes it
    // (services/agent/pending-delivery.ts), so it neither makes a turn a person's nor keeps a person's
    // follow-up from opening one.
    return sql`${row}.agent_id = ${execution.agentId} AND ${row}.role = 'human' AND ${row}.pending AND ${row}.injected_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM executions AS aside
        WHERE aside.agent_id = ${row}.agent_id AND aside.status = 'set-aside'
          AND aside.id::text = ${row}.metadata->>'executionId'
      )`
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
  const origin = execution.flowContext ?? sql`(SELECT e.flow_context FROM executions e WHERE e.id = ${execution.id})`
  return sql`(CASE WHEN ${origin}->>'borrowedLegacyAssignment' = 'true' THEN NOT EXISTS (
    SELECT 1 FROM work_streams borrowed_stream WHERE borrowed_stream.id = (${origin}->>'workStreamId')::uuid
      AND borrowed_stream.status = 'active' AND borrowed_stream.pause IS NULL
  ) ELSE (NOT ${personChatTurnSql(execution)} AND ${execution.boundToParkedFlow ?? boundToParkedFlowSql(execution.agentId)}) END)`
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
      flowContext: sql`execution.flow_context`,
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
 * SQL condition on `executions`: a turn a person's chat sets aside rather than joins (queued or
 * waiting for maintenance, not marked as a person's chat turn, its agent bound to a parked started
 * flow). Unlike {@link heldByParkedStreamSql} it ignores pending person messages on purpose: a held
 * turn that a pending person message would release still carries automatic work, so a person's chat
 * must not join it either. Message edit uses the same condition, so it never refuses as busy for a
 * turn its own edit would set aside.
 */
export function setAsideCandidateSql(scopedHeld = false): SQL {
  return sql`(${executions.status} IN ('queued', 'waiting-maintenance') AND NOT ${executions.startedByPersonChat}
    AND (${scopedHeld} OR ${boundToParkedFlowSql(sql`${executions.agentId}`)}))`
}

/**
 * A person's chat found the agent's only active execution to be a turn it must not join (see
 * {@link setAsideCandidateSql}): set that turn aside so the chat runs a turn of its own. The held turn
 * keeps its message, its pending rows and its receipts; only its status changes and its admission
 * reservation is released, so the chat's turn can take the agent's one reservation. The caller holds
 * the agent queue lock (pickup and demotion take it too). Returns false when it is not such a turn.
 */
export async function setAsideHeldExecution(tx: DbTx, agentId: string, active: { id: string }): Promise<boolean> {
  const [turn] = await tx
    .select({ flowContext: executions.flowContext, startedByPersonChat: executions.startedByPersonChat })
    .from(executions)
    .where(
      and(
        eq(executions.id, active.id),
        eq(executions.agentId, agentId),
        inArray(executions.status, ['queued', 'waiting-maintenance'])
      )
    )
  if (!turn) return false
  const scope = scopedWakeContext(turn)
  // The acceptance path already owns the captured stream lock for a person
  // send. This transition only sets work aside; final pickup still grants start.
  const scopedHeld = !!scope && (await scopedWakeGate(tx, agentId, scope)) !== 'ready'
  const [aside] = await tx
    .update(executions)
    .set({ status: 'set-aside', maintenanceGeneration: null, maintenanceQueuedAt: null })
    .where(and(eq(executions.id, active.id), eq(executions.agentId, agentId), setAsideCandidateSql(scopedHeld)))
    .returning({ id: executions.id })
  if (!aside) return false
  // The held turn should own the agent's one current reservation. If stale state says otherwise, the
  // held turn was the agent's only active execution, so any other current reservation is stale too:
  // revoke it, as the send path's repair does, so the chat's own turn can take the reservation.
  if (!(await releaseExactAdmission(tx, agentId, active.id))) await revokeStaleAdmissions(tx, agentId)
  return true
}

/** Split only independently accepted, not-yet-injected legacy input. Pickup holds both scope and queue locks. */
export async function separateHeldLegacyInterventions(
  tx: DbTx,
  agentId: string,
  heldId: string,
  scope: WorkStreamExecutionContext
): Promise<string | null> {
  const ids = scope.legacyIndependentInterventionIds
  if (!ids?.length) return null
  const [held] = await tx
    .select({
      imageIds: executions.imageIds,
      runStartedAt: executions.runStartedAt,
      personOnly: sql<boolean>`${boundToParkedFlowSql(sql`${agentId}::uuid`)} OR ${workStreams.status} = 'queued'`,
    })
    .from(executions)
    .innerJoin(workStreams, eq(workStreams.id, scope.workStreamId))
    .where(
      and(
        eq(executions.id, heldId),
        sql`NOT EXISTS (
      SELECT 1 FROM executions other WHERE other.agent_id = ${agentId}::uuid
        AND other.id <> ${heldId}::uuid AND other.status IN (${sql.join(
          ACTIVE_EXECUTION_STATUSES.map((status) => sql`${status}::execution_status`),
          sql`, `
        )})
    )`
      )
    )
  // Do not move material that may already be present in a runner or share an attachment manifest.
  if (!held || held.runStartedAt || held.imageIds?.length) return null
  const movable = and(
    eq(messages.agentId, agentId),
    eq(messages.activityExecutionId, heldId),
    eq(messages.role, 'human'),
    eq(messages.pending, true),
    isNull(messages.injectedAt),
    inArray(messages.id, ids),
    held.personOnly ? eq(messages.fromPersonChat, true) : undefined,
    sql`NOT (${messages.metadata} ? 'imageIds')`,
    sql`${messages.metadata}->>'legacyAutomaticWakeHeld' IS DISTINCT FROM 'true'`
  )
  const input = await tx.select({ id: messages.id, personal: messages.fromPersonChat }).from(messages).where(movable)
  if (!input.length || !(await setAsideHeldExecution(tx, agentId, { id: heldId }))) return null
  const [next] = await tx
    .insert(executions)
    .values({ agentId, startedByPersonChat: input.some(({ personal }) => personal) })
    .returning({ id: executions.id })
  await createQueuedAdmission(tx, { agentId, executionId: next!.id, state: 'queued' })
  // Leave the original acceptance receipt unchanged. Only the pending message's delivery target moves.
  await tx
    .update(messages)
    .set({ metadata: sql`${messages.metadata} || jsonb_build_object('executionId', ${next!.id}::uuid)` })
    .where(movable)
  return next!.id
}

/** Revoke the agent's current admission reservations not owned by `keep`; the caller has checked they are stale. */
async function revokeStaleAdmissions(tx: DbTx, agentId: string, keep?: string): Promise<void> {
  await tx
    .update(executionAdmissionReservations)
    .set({ state: 'revoked', updatedAt: new Date() })
    .where(
      and(
        eq(executionAdmissionReservations.agentId, agentId),
        sql`${executionAdmissionReservations.state} NOT IN ('released', 'revoked')`,
        ...(keep ? [sql`${executionAdmissionReservations.executionId} <> ${keep}::uuid`] : [])
      )
    )
}

export interface SetAsideSettlement {
  /** Put back in the queue: emit `execution.queued` after commit. */
  restored: string | null
  /** A new ordinary turn carries independently preserved inbox input. */
  created?: true
  /** Stopped because its obligation became obsolete or its stream paused. */
  stopped: string | null
}

/**
 * Settle the agent's set-aside turn once nothing of the agent is active. The caller holds the agent
 * queue lock.
 *
 * - If the agent's stream was paused, canceled or finished meanwhile, the turn is stopped, as those
 *   paths stop a held turn that is queued.
 * - While isolated from held work and a person's message is waiting for a turn of its own (by pickup's
 *   own rule, {@link personChatTurnSql}: a new turn's opening claim would take it, such as a follow-up
 *   the chat turn did not take in or interrupts Send now released), the turn stays aside. Put back, it
 *   would either take that message in and keep it until admission, or be started by pickup as the
 *   person's with everything it carries. The person's own turn (the stranded requeue, Send now, the
 *   next chat) answers the message and puts the held turn back when it ends; admission puts it back
 *   too. Rows bound to the set-aside turn do not count, so a person's follow-up behind the held turn's
 *   own steer rows is answered first; a follow-up behind other automatic steer rows is not a person's
 *   turn, so it does not keep the held turn aside.
 * - Otherwise it goes back to the queue with its admission reservation. Pickup holds it again while
 *   its exact obligation still waits, or starts it if its gates have cleared.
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
    .select({
      id: executions.id,
      agentId: executions.agentId,
      flowContext: executions.flowContext,
      startedByPersonChat: executions.startedByPersonChat,
      message: executions.message,
      runStartedAt: executions.runStartedAt,
    })
    .from(executions)
    .where(and(eq(executions.agentId, agentId), eq(executions.status, 'set-aside')))
    .orderBy(executions.startedAt, executions.id)
    .limit(1)
    .for('update')
  if (!aside) return none
  const scope = scopedWakeContext(aside)
  const gate = scope ? await scopedWakeGate(tx, agentId, scope) : null
  const open = scope
    ? gate !== 'paused' && gate !== 'obsolete'
    : (
        await tx.execute<{ open: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM workflow_bindings AS binding
      JOIN work_streams AS stream ON stream.id = binding.work_stream_id
      WHERE binding.agent_id = ${agentId} AND stream.status IN ('queued', 'active') AND stream.pause IS NULL
    ) AS open`)
      )[0]?.open
  if (!open) {
    if (scope) {
      // Retirement can record an owner disposition on this stream. Restoration
      // already holds the agent queue lock, so never wait for a flow transaction
      // that may own the stream lock and be about to take the queue lock.
      const [stream] = await tx
        .select({ id: workStreams.id })
        .from(workStreams)
        .where(eq(workStreams.id, scope.workStreamId))
        .for('key share', { skipLocked: true })
      if (
        !stream &&
        (await tx.select({ id: workStreams.id }).from(workStreams).where(eq(workStreams.id, scope.workStreamId))).length
      )
        return none
    }
    const [stopped] = await tx
      .update(executions)
      .set({
        status: 'stopped',
        endedAt: sql`clock_timestamp()`,
        executionVersion: sql`${executions.executionVersion} + 1`,
      })
      .where(and(eq(executions.id, aside.id), eq(executions.status, 'set-aside')))
      .returning({ id: executions.id })
    const next = stopped && scope ? await retireScopedWakeMessages(tx, aside) : null
    return { restored: next, stopped: stopped?.id ?? null, ...(next ? { created: true as const } : {}) }
  }
  // While still aside, would a new turn of the agent be a person's by pickup's own rule (its opening
  // claim would take a person's pending message)? Then the person's own turn answers it first: put
  // back now, the held turn would take that message in and keep it until admission.
  const [waiting] = await tx.execute<{ for_person: boolean }>(sql`
    SELECT ((${gate === 'held'} OR ${boundToParkedFlowSql(sql`${agentId}::uuid`)}) AND ${personChatTurnSql({
      id: sql`NULL::uuid`,
      startedByPersonChat: sql`false`,
      agentId: sql`${agentId}::uuid`,
    })}) AS for_person`)
  if (waiting?.for_person) return none
  await tx
    .update(executions)
    .set({ status: 'queued' })
    .where(and(eq(executions.id, aside.id), eq(executions.status, 'set-aside')))
  // Nothing of the agent is active (checked above), so a reservation still current is stale.
  await revokeStaleAdmissions(tx, agentId, aside.id)
  if (!(await restoreQueueOwnedAdmission(tx, { agentId, executionId: aside.id })))
    throw new Error(`Set-aside execution ${aside.id} could not take back the admission of agent ${agentId}`)
  return { restored: aside.id, stopped: null }
}

/** Announce what {@link restoreSetAsideExecution} did, after its transaction committed. */
export function emitSetAsideSettlement(agentId: string, settlement: SetAsideSettlement): void {
  if (settlement.restored) {
    const turn = { executionId: settlement.restored, agentId, status: 'queued' as const }
    if (settlement.created) eventEmitter.emit('execution.created', turn)
    eventEmitter.emit('execution.queued', turn)
  }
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
            ? sql`AND (aside.flow_context->>'workStreamId' = ${options.workStreamId}
              OR (aside.flow_context IS NULL AND aside.agent_id IN (SELECT agent_id FROM workflow_bindings WHERE work_stream_id = ${options.workStreamId})))`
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

/** Whether this marked chat turn should only claim personal messages. */
export async function executionIsIsolatedPersonTurn(executionId: string, agentId: string): Promise<boolean> {
  if (!z.uuid().safeParse(executionId).success || !z.uuid().safeParse(agentId).success) return false
  try {
    const [row] = await db.execute<{ yes: boolean }>(sql`
      SELECT (execution.started_by_person_chat AND ${personTurnIsolationSql(sql`${agentId}::uuid`)}) AS yes
      FROM executions AS execution WHERE execution.id = ${executionId}::uuid`)
    return row?.yes === true
  } catch (error) {
    // Unknown: keep the runner's usual prompt rather than fail the turn.
    log.warn(`Could not read whether execution ${executionId} is an isolated personal turn`, error)
    return false
  }
}

/**
 * After a person's turn on a parked stream ends, however it ends (completed, stopped, failed): pending
 * rows it was not allowed to take in (not a person's, not bound to a set-aside turn) need a turn of
 * their own, which pickup holds until admission and which the stream lists as held and asks capacity
 * for. Queues an empty turn for them when nothing of the agent is active or set aside and no person's
 * message is waiting for a turn of its own. Never throws.
 */
export async function queueTurnForRowsWaitingOnAdmission(agentId: string): Promise<void> {
  try {
    const [row] = await db.execute<{ needed: boolean }>(sql`
      SELECT (${boundToParkedFlowSql(sql`${agentId}::uuid`)}
        AND NOT EXISTS (SELECT 1 FROM executions AS other WHERE other.agent_id = ${agentId}::uuid
          AND other.status IN ('queued', 'waiting-maintenance', 'waiting-sandbox', 'running', 'stopping', 'set-aside'))
        AND EXISTS (SELECT 1 FROM messages AS waiting WHERE waiting.agent_id = ${agentId}::uuid
          AND waiting.role = 'human' AND waiting.pending AND waiting.injected_at IS NULL
          AND NOT waiting.from_person_chat)
        -- A person's message still waiting gets its own turn first (Send now, the stranded requeue,
        -- Continue); that turn's end queues this one.
        AND NOT ${personChatTurnSql({ id: sql`NULL::uuid`, startedByPersonChat: sql`false`, agentId: sql`${agentId}::uuid` })}) AS needed`)
    if (!row?.needed) return
    const { Agent, AgentAlreadyActiveError } = await import('../../entities/Agent')
    const agent = await Agent.find(agentId)
    if (!agent || agent.status === 'terminated') return
    await agent.queueExecution({}).catch((error) => {
      if (!(error instanceof AgentAlreadyActiveError)) throw error
    })
  } catch (error) {
    log.warn(`Could not queue a turn for the waiting messages of agent ${agentId}`, error)
  }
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
