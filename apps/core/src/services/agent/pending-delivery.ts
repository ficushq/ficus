/**
 * DB state machine for pending human/steer/follow-up message delivery — the
 * durable at-least-once queue behind both the initial-prompt claim and the
 * live-session intervention drain.
 */
import { and, asc, eq, getTableColumns, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm'
import { db, messages, chatSendReceipts } from '../../db'
import { acquireAgentQueueLock } from '../execution/agent-admission'
import { personTurnIsolationSql } from '../work-streams/parked-crew'
import { jsonbObjectRecovered } from '../../db/jsonb'
import { Message, MessageMetadata } from '@ficus/shared'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { mapMessage, messageDeliveryOrder } from '../../entities/message-mapper'
import { isQueuedIntervention } from '../chat/queued-messages'
import { messageEventData } from '../../entities/message-event'
import { Image } from '../../entities/Image'
import { createLogger } from '../../lib/infra/logger'
import { prepareWorkflowInputClaim, workflowInputFence, type WorkflowOpeningDisposition } from './workflow-input-claim'

const log = createLogger('pending-delivery')

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type DbExecutor = typeof db | DbTransaction

/** Advisory-lock namespace serializing same-agent initial claims. Exported so
 * tests can contend for the identical lock rather than approximate it. */
export const PENDING_CLAIM_LOCK_NAMESPACE = 421_101

/**
 * Which pending rows the agent's turn may take in. Two fences for parked or scoped held work
 * (services/work-streams/parked-crew.ts), both on server-owned data:
 *
 * - A row bound to a set-aside execution waits for that turn: a person's chat with a parked agent runs
 *   its own turn while the held one is set aside, and no other turn takes what the held one carries.
 * - An isolated person's chat turn takes in only what a person sent in a direct chat
 *   (`messages.from_person_chat`). Anything else pending, wherever it is bound (a held turn that was
 *   superseded or stopped, an agent's steer into the chat turn), waits for a turn that is not a
 *   person's, which pickup holds until admission.
 */
export const notBoundToSetAsideTurn = sql`NOT EXISTS (
  SELECT 1 FROM executions AS aside
  WHERE aside.agent_id = ${messages.agentId}
    AND aside.status = 'set-aside'
    AND aside.id::text = ${messages.metadata}->>'executionId'
)`

const notHeldFromPersonChatTurn = sql`(${messages.fromPersonChat} OR NOT EXISTS (
  SELECT 1 FROM executions AS chat_turn
  WHERE chat_turn.agent_id = ${messages.agentId}
    AND chat_turn.started_by_person_chat
    AND chat_turn.status IN ('queued', 'waiting-maintenance', 'waiting-sandbox', 'running', 'stopping')
) OR NOT ${personTurnIsolationSql(sql`${messages.agentId}`)})`

// A current control may respond through another wait. That permission must not
// soak up workflow work stranded on another execution (or a legacy mixed row).
const notAssignmentInControlTurn = sql`NOT EXISTS (
  SELECT 1 FROM executions AS control
  WHERE control.agent_id = ${messages.agentId} AND control.flow_context->>'scopedControlWake' = 'true'
    AND control.status IN ('queued', 'waiting-maintenance', 'waiting-sandbox', 'running', 'stopping')
    AND (EXISTS (SELECT 1 FROM executions AS assignment_turn
      WHERE assignment_turn.agent_id = control.agent_id
        AND assignment_turn.id::text = ${messages.activityExecutionId}
        AND assignment_turn.id <> control.id
        AND (assignment_turn.flow_context->>'scopedAutomaticWake' = 'true'
          OR assignment_turn.flow_context->>'borrowedLegacyAssignment' = 'true'))
    OR EXISTS (
      SELECT 1 FROM inbox receipt WHERE ${messages.metadata}->'inboxMessageIds' @> jsonb_build_array(receipt.id)
        AND receipt.recipient_type = 'agent' AND receipt.recipient_id = control.agent_id::text AND receipt.sender_type = 'system'
        AND receipt.metadata->>'event' IS DISTINCT FROM 'idle'
        AND (receipt.metadata->>'event' = 'assigned'
          OR receipt.metadata->>'source' IN ('workflow', 'work-stream-continuation',
            'workflow-legacy-assignment', 'workflow-legacy-resume', 'recovery-retry', 'recovery-decision')
          OR (receipt.metadata->>'source' = 'work-stream-stack' AND NOT (
            receipt.metadata->>'event' IS NOT DISTINCT FROM 'dependency_merged' AND receipt.metadata->>'deliveryVersion' IS NOT NULL))
          OR (receipt.metadata->>'source' = 'workflow-wait-resolution' AND receipt.metadata->>'recoveryId' IS NOT NULL))
    ))
)`

/** The rows the agent's current turn may take in; see {@link notBoundToSetAsideTurn}. */
export const claimableByCurrentTurn = sql`(${notBoundToSetAsideTurn} AND ${notHeldFromPersonChatTurn} AND ${notAssignmentInControlTurn})`

/**
 * Whether pending rows wait because the agent's current turn is a person's chat turn on a parked
 * stream and they are not the person's. The turn's end queues a turn for them, which pickup holds.
 */
export async function hasPendingMessagesHeldFromChatTurn(agentId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.agentId, agentId),
        eq(messages.role, 'human'),
        eq(messages.pending, true),
        notBoundToSetAsideTurn,
        sql`NOT ${notHeldFromPersonChatTurn}`
      )
    )
    .limit(1)
  return Boolean(row)
}

/**
 * Whether a person's own chat message waits as a queued interrupt (not a follow-up) that a turn of
 * the agent may take in. A person's Send now runs as their chat turn only for such a message, so it
 * never opens a chat turn with nothing of the person's to answer.
 */
export async function hasPendingPersonChatInterrupt(agentId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.agentId, agentId),
        eq(messages.role, 'human'),
        eq(messages.pending, true),
        isNull(messages.injectedAt),
        eq(messages.fromPersonChat, true),
        sql`${messages.metadata}->>'deliveryMode' IS DISTINCT FROM 'follow-up'`,
        notBoundToSetAsideTurn
      )
    )
    .limit(1)
  return Boolean(row)
}

function messageFifoOrder() {
  return [asc(messages.createdAt), asc(messages.enqueueOrder)] as const
}

function pendingSessionDeliveryOrder() {
  return [
    sql`CASE ${messages.metadata}->>'deliveryMode' WHEN 'follow-up' THEN 1 ELSE 0 END`,
    ...messageFifoOrder(),
  ] as const
}

/** Identity of the response owning this consumption. */
export interface ResponseGroupIdentity {
  executionId: string
  streamGroupId: string
}

export interface SessionDeliveryOwner {
  generation: string
  executionId: string
}

/** Content is not evidence of source identity, even when it is an exact match. */
export async function tryConfirmPendingMessage(
  _agentId: string,
  _content?: string,
  _identity?: ResponseGroupIdentity
): Promise<Message | null> {
  return null
}

export function sessionDeliveryStreamGroup(executionId: string, entryId: string, rotation = 0): string {
  return `${executionId}:session:${entryId}:${rotation}`
}

function claimFence(deliveryId: string, owner: SessionDeliveryOwner) {
  return and(
    sql`${jsonbObjectRecovered(messages.metadata)}->'sessionDelivery'->>'id' = ${deliveryId}`,
    sql`${jsonbObjectRecovered(messages.metadata)}->'sessionDelivery'->>'generation' = ${owner.generation}`,
    sql`${jsonbObjectRecovered(messages.metadata)}->'sessionDelivery'->>'executionId' = ${owner.executionId}`
  )
}

/** A persisted SDK entry can acknowledge only the exact host claim, in its generation. */
export async function confirmSessionDelivery(
  agentId: string,
  deliveryId: string,
  owner: SessionDeliveryOwner,
  entryId: string,
  identity: ResponseGroupIdentity
): Promise<Message[]> {
  return acknowledgeSessionDelivery(agentId, deliveryId, owner, entryId, identity, false)
}

/** Recovery may acknowledge a released claim only from the durable entry witness.
 * Live events cannot: release revoked their right to confirm, even before a new claim.
 */
async function acknowledgeSessionDelivery(
  agentId: string,
  deliveryId: string,
  owner: SessionDeliveryOwner,
  entryId: string,
  identity: ResponseGroupIdentity,
  recovering: boolean
): Promise<Message[]> {
  if (!deliveryId || !entryId || identity.executionId !== owner.executionId) return []
  const acknowledged = and(
    eq(messages.agentId, agentId),
    eq(messages.role, 'human'),
    eq(messages.pending, true),
    recovering ? undefined : isNotNull(messages.injectedAt),
    claimFence(deliveryId, owner)
  )
  // One delivery can carry several messages (a turn's opening prompt claims every queued
  // interrupt). Chat orders delivered messages by consumedAt at millisecond precision, so one
  // shared stamp would leave their order to random ids: space them a millisecond apart in FIFO order.
  const batch = db
    .select({
      id: messages.id,
      // An edited message leads the batch it was claimed in (see the initial claim), so it is stamped first.
      position:
        sql<number>`row_number() OVER (ORDER BY (${messages.metadata} ? 'editOf') DESC, ${messages.createdAt}, ${messages.enqueueOrder}) - 1`.as(
          'position'
        ),
    })
    .from(messages)
    .where(acknowledged)
    .as('batch')
  const updated = await db
    .update(messages)
    .set({
      pending: false,
      metadata: sql<MessageMetadata>`${jsonbObjectRecovered(messages.metadata)} || ${JSON.stringify({
        executionId: identity.executionId,
        streamGroupId: identity.streamGroupId,
        sessionEntryId: entryId,
      })}::jsonb || jsonb_build_object('consumedAt', statement_timestamp() + ${batch.position} * interval '1 millisecond')`,
    })
    .from(batch)
    .where(and(eq(messages.id, batch.id), acknowledged))
    .returning(getTableColumns(messages))
  const confirmed = updated.map(mapMessage)
  for (const message of confirmed) eventEmitter.emit('message.updated', messageEventData(message))
  await markDeliveredImagesUsed(agentId, confirmed)
  return confirmed
}

/**
 * The session now holds these messages, so their images were sent: mark them used here rather than
 * when the turn ends, so the agent can share or re-read them during the turn that received them.
 */
async function markDeliveredImagesUsed(agentId: string, confirmed: Message[]): Promise<void> {
  const imageIds = [
    ...new Set(
      confirmed.flatMap((message) => {
        const ids = message.metadata?.imageIds
        return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []
      })
    ),
  ]
  if (!imageIds.length) return
  await Image.markManyUsed(imageIds).catch((error) => {
    log.error(`Failed to mark delivered images used for agent ${agentId}:`, error)
  })
}

export interface PersistedDeliveryEntry {
  type: string
  id: string
  deliveryId?: string
  message?: { role: string }
}

export type SessionDeliveryReceipts =
  readonly PersistedDeliveryEntry[] | ((deliveryIds: ReadonlySet<string>) => Promise<readonly PersistedDeliveryEntry[]>)

/** Call only after obtaining exclusive runner ownership, or settling this exact session.
 * Supply verified disk receipts or a lazy reader, never the live getEntries()
 * context view. A reader receives only IDs that still need recovery; it must
 * search the full history, not just the compacted branch.
 * Legacy claims have no durable identity; conservatively release them, never guess an ack.
 * Returns the messages acknowledged from the session file (the session holds them, but no live
 * event recorded them), in session order, so a stopping runner can tie its notice to the newest entry.
 */
export async function reconcileSessionDeliveries(
  agentId: string,
  receipts: SessionDeliveryReceipts,
  generation?: string
): Promise<Message[]> {
  const claimed = await db
    .select({
      id: messages.id,
      metadata: messages.metadata,
      injectedAt: messages.injectedAt,
      // timestamptz -> Date discards PostgreSQL microseconds. Keep a lossless,
      // timezone-independent SQL epoch snapshot for legacy claims without IDs.
      injectedEpoch: sql<string>`extract(epoch FROM ${messages.injectedAt})::text`,
    })
    .from(messages)
    .where(
      and(
        eq(messages.agentId, agentId),
        eq(messages.role, 'human'),
        eq(messages.pending, true),
        or(
          isNotNull(messages.injectedAt),
          sql`${jsonbObjectRecovered(messages.metadata)}->'sessionDelivery'->>'id' IS NOT NULL`
        )
      )
    )
  const owned = claimed
    .map((row) => ({ ...row, claim: (row.metadata as MessageMetadata | null)?.sessionDelivery }))
    .filter((row) => !generation || row.claim?.generation === generation)
  const deliveryIds = new Set(owned.flatMap((row) => (row.claim ? [row.claim.id] : [])))
  // Most turns have already acknowledged everything. Legacy claims have no
  // receipt identity either: neither case needs to touch the session file.
  const entries = deliveryIds.size === 0 ? [] : typeof receipts === 'function' ? await receipts(deliveryIds) : receipts
  const persisted = new Map(
    entries
      .filter((e) => e.type === 'message' && e.message?.role === 'user' && e.deliveryId)
      .map((e) => [e.deliveryId!, e.id])
  )
  const acknowledged: Message[] = []
  for (const row of owned) {
    const { claim } = row
    const entryId = claim && persisted.get(claim.id)
    if (claim && entryId) {
      const confirmed = await acknowledgeSessionDelivery(
        agentId,
        claim.id,
        claim,
        entryId,
        {
          executionId: claim.executionId,
          streamGroupId: sessionDeliveryStreamGroup(claim.executionId, entryId),
        },
        true
      )
      acknowledged.push(...confirmed)
    } else {
      if (!row.injectedAt) continue // Already released and no append witness: leave available.
      // New claims have a unique token fence; legacy claims need the lossless DB
      // snapshot. Neither fence may round-trip a PostgreSQL timestamp through Date.
      const updated = await db
        .update(messages)
        .set({ injectedAt: null })
        .where(
          and(
            eq(messages.id, row.id),
            eq(messages.agentId, agentId),
            eq(messages.role, 'human'),
            eq(messages.pending, true),
            isNotNull(messages.injectedAt),
            claim
              ? claimFence(claim.id, claim)
              : and(
                  sql`extract(epoch FROM ${messages.injectedAt}) = ${row.injectedEpoch}::numeric`,
                  sql`${jsonbObjectRecovered(messages.metadata)}->'sessionDelivery' IS NULL`
                )
          )
        )
        .returning()
      if (updated[0]) eventEmitter.emit('message.updated', messageEventData(mapMessage(updated[0])))
    }
  }
  // In session order, so the last one is the newest input the session holds.
  const position = new Map(entries.map((entry, index) => [entry.id, index]))
  return acknowledged.sort(
    (a, b) =>
      (position.get(a.metadata?.sessionEntryId ?? '') ?? -1) - (position.get(b.metadata?.sessionEntryId ?? '') ?? -1)
  )
}

/**
 * Confirm a specific pending human message for this agent.
 * Explicit non-SDK consumption only. SDK events must use confirmSessionDelivery
 * so stale generation callbacks cannot bypass claim ownership.
 * Returns the confirmed message, or null if the message is not pending for this agent.
 * @param messageId - The pending message id to confirm.
 * @param executor - Optional caller-owned transaction for composing the state transition.
 * @returns The confirmed message, or null if none was confirmed.
 */
export async function confirmPendingMessage(
  agentId: string,
  messageId: string,
  executor: DbExecutor = db,
  identity?: ResponseGroupIdentity
): Promise<Message | null> {
  // Creation time is immutable. Consumption is stamped by PostgreSQL so it has
  // the same clock authority and precision as the row's DB-authored createdAt.
  // Keeping every eligibility predicate on this update makes confirmation an
  // atomic compare-and-set: concurrent/idempotent callers cannot both win.
  const [updated] = await executor
    .update(messages)
    .set({
      pending: false,
      metadata: identity
        ? sql<MessageMetadata>`jsonb_set(
            jsonb_set(
              jsonb_set(
                ${jsonbObjectRecovered(messages.metadata)},
                '{consumedAt}',
                to_jsonb(statement_timestamp()),
                true
              ),
              '{executionId}',
              to_jsonb(${identity.executionId}::text),
              true
            ),
            '{streamGroupId}',
            to_jsonb(${identity.streamGroupId}::text),
            true
          )`
        : sql<MessageMetadata>`jsonb_set(
            ${jsonbObjectRecovered(messages.metadata)},
            '{consumedAt}',
            to_jsonb(statement_timestamp()),
            true
          )`,
    })
    .where(
      and(
        eq(messages.id, messageId),
        eq(messages.agentId, agentId),
        eq(messages.role, 'human'),
        eq(messages.pending, true)
      )
    )

    .returning()

  if (!updated) return null

  const message = mapMessage(updated)
  // A caller-owned transaction may still roll back, so its owner is responsible
  // for publishing after commit. Standalone confirmations publish immediately.
  if (executor === db) {
    eventEmitter.emit('message.updated', messageEventData(message))
  }
  return message
}

/**
 * Confirm all pending human messages for the agent.
 * @deprecated Explicit legacy bulk consumption only; never call from SDK delivery.
 * @returns The number of messages confirmed.
 */
export async function confirmAllPendingMessages(agentId: string): Promise<number> {
  const pending = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.agentId, agentId),
        eq(messages.role, 'human'),
        eq(messages.pending, true),
        // Follow-up messages are queued for a future turn and must stay
        // pending until session_message_persisted confirms the specific row
        // the SDK actually consumed. Stranded-retried follow-ups are confirmed
        // here because the retry is being processed in a new execution.
        or(
          sql`(${messages.metadata}->>'deliveryMode') IS DISTINCT FROM 'follow-up'`,
          sql`COALESCE((${messages.metadata}->>'strandedPendingRetryCount')::int, 0) > 0`
        )
      )
    )
    .orderBy(...messageFifoOrder())

  let count = 0
  for (const row of pending) {
    if (await confirmPendingMessage(agentId, row.id)) count++
  }

  return count
}

/**
 * List pending human messages for the agent that a turn could still take in: not those bound to a
 * turn set aside for a person's chat, which wait for that turn.
 * Used as a defensive guard when a running turn settles without consuming a
 * steer/follow-up that was persisted in the DB.
 */
export async function listPendingHumanMessages(agentId: string): Promise<Message[]> {
  const rows = await db
    .select({ ...getTableColumns(messages), deliveryOrder: messageDeliveryOrder })
    .from(messages)
    .where(
      and(eq(messages.agentId, agentId), eq(messages.role, 'human'), eq(messages.pending, true), claimableByCurrentTurn)
    )
    .orderBy(...messageFifoOrder())

  return rows.map(mapMessage)
}

/**
 * Atomically claim the pending human rows that should start a fresh SDK turn.
 *
 * Selection follows the SDK queue semantics: claim every immediate/steer row
 * first (including normal user rows without an explicit deliveryMode). If no
 * such rows are available, claim exactly the first follow-up row. An edited
 * message (metadata.editOf) leads its batch: it takes the place of the message it
 * replaces, so interrupts queued meanwhile still follow it. The CTE uses
 * row locks plus the injectedAt CAS marker so two workers cannot deliver the
 * same pending row.
 */
export async function claimInitialPendingMessagesForSessionDelivery(
  agentId: string,
  owner?: SessionDeliveryOwner,
  onWorkflowOpeningBlocked?: (disposition: Exclude<WorkflowOpeningDisposition, 'ready'>) => void
): Promise<Message[]> {
  const claim = owner ? { id: crypto.randomUUID(), ...owner } : undefined
  let blockedOpening: Exclude<WorkflowOpeningDisposition, 'ready'> | undefined
  const rows = await db.transaction(async (tx) => {
    const { allowed, opening } = await prepareWorkflowInputClaim(tx, agentId, { executionId: owner?.executionId })
    if (opening !== 'ready') blockedOpening = opening
    if (opening === 'deferred') return []
    return (await tx.execute(sql`
    WITH agent_lock AS MATERIALIZED (
      SELECT pg_advisory_xact_lock(${PENDING_CLAIM_LOCK_NAMESPACE}, hashtext(${agentId}))
    ),
    steer_rows AS (
      SELECT id, created_at, enqueue_order, 0 AS delivery_priority,
        CASE WHEN ${messages.metadata} ? 'editOf' THEN 0 ELSE 1 END AS edit_priority
      FROM ${messages}, agent_lock
      WHERE ${messages.agentId} = ${agentId}
        AND ${messages.role} = 'human'
        AND ${messages.pending} = true
        AND ${messages.injectedAt} IS NULL
        AND COALESCE(${messages.metadata}->>'deliveryMode', 'steer') <> 'follow-up'
        AND ${claimableByCurrentTurn}
        AND ${workflowInputFence(allowed)}
      ORDER BY edit_priority ASC, created_at ASC, enqueue_order ASC
      FOR UPDATE SKIP LOCKED
    ),
    follow_up_row AS (
      SELECT id, created_at, enqueue_order, 1 AS delivery_priority, 1 AS edit_priority
      FROM ${messages}
      WHERE ${messages.agentId} = ${agentId}
        AND ${messages.role} = 'human'
        AND ${messages.pending} = true
        AND ${messages.injectedAt} IS NULL
        AND ${messages.metadata}->>'deliveryMode' = 'follow-up'
        AND ${claimableByCurrentTurn}
        AND ${workflowInputFence(allowed)}
        AND NOT EXISTS (SELECT 1 FROM steer_rows)
      ORDER BY created_at ASC, enqueue_order ASC
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    ),
    selected AS (
      SELECT * FROM steer_rows
      UNION ALL
      SELECT * FROM follow_up_row
    ),
    updated AS (
      UPDATE ${messages} m
      SET injected_at = NOW(), metadata = CASE WHEN ${!!claim} THEN
        ${jsonbObjectRecovered(sql`m.metadata`)} || jsonb_build_object('sessionDelivery', ${JSON.stringify(claim ?? null)}::jsonb)
        ELSE m.metadata END
      FROM selected
      WHERE m.id = selected.id
        AND m.agent_id = ${agentId}
        AND m.role = 'human'
        AND m.pending = true
        AND m.injected_at IS NULL
      RETURNING m.id, m.agent_id, m.role, m.content, m.metadata, m.pending, m.injected_at, m.created_at, m.enqueue_order
    )
    SELECT
      updated.id,
      updated.agent_id AS "agentId",
      updated.role,
      updated.content,
      updated.metadata,
      updated.pending,
      updated.injected_at AS "injectedAt",
      updated.created_at AS "createdAt",
      updated.enqueue_order AS "enqueueOrder",
      to_char(updated.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.US') || ':' ||
        lpad(COALESCE(updated.enqueue_order, 0)::text, 20, '0') AS "deliveryOrder"
    FROM updated
    JOIN selected ON selected.id = updated.id
    ORDER BY selected.delivery_priority ASC, selected.edit_priority ASC, selected.created_at ASC, selected.enqueue_order ASC
  `)) as unknown as Array<typeof messages.$inferSelect & { deliveryOrder: string }>
  })

  if (blockedOpening && rows.length === 0) onWorkflowOpeningBlocked?.(blockedOpening)
  const claimed = rows.map((row) =>
    mapMessage({
      ...row,
      injectedAt: row.injectedAt ? new Date(row.injectedAt) : null,
      createdAt: new Date(row.createdAt),
    })
  )
  for (const message of claimed) {
    eventEmitter.emit('message.updated', messageEventData(message))
  }
  return claimed
}

/**
 * List pending human rows that have not yet been accepted by a live SDK
 * session. These rows are the durable queue for the runner-local
 * pending-message drain instead of treating the control signal as source of truth.
 */
export async function listPendingInterventionsForSessionDelivery(agentId: string): Promise<Message[]> {
  const rows = await db
    .select({ ...getTableColumns(messages), deliveryOrder: messageDeliveryOrder })
    .from(messages)
    .where(
      and(
        eq(messages.agentId, agentId),
        eq(messages.role, 'human'),
        eq(messages.pending, true),
        isNull(messages.injectedAt),
        claimableByCurrentTurn
      )
    )
    .orderBy(...pendingSessionDeliveryOrder())

  return rows.map(mapMessage)
}

/**
 * Atomically claim a pending human message for delivery to a live SDK session.
 * Returns null if another consumer already claimed/confirmed it.
 */
export async function claimPendingInterventionForSessionDelivery(
  agentId: string,
  messageId: string,
  owner?: SessionDeliveryOwner
): Promise<Message | null> {
  const [updated] = await db.transaction(async (tx) => {
    const { allowed } = await prepareWorkflowInputClaim(tx, agentId, { executionId: owner?.executionId, messageId })
    return tx
      .update(messages)
      .set({
        injectedAt: new Date(),
        ...(owner
          ? {
              metadata: sql<MessageMetadata>`${jsonbObjectRecovered(messages.metadata)} || ${JSON.stringify({ sessionDelivery: { id: crypto.randomUUID(), ...owner } })}::jsonb`,
            }
          : {}),
      })
      .where(
        and(
          eq(messages.id, messageId),
          eq(messages.agentId, agentId),
          eq(messages.role, 'human'),
          eq(messages.pending, true),
          isNull(messages.injectedAt),
          claimableByCurrentTurn,
          workflowInputFence(allowed)
        )
      )
      .returning({ ...getTableColumns(messages), deliveryOrder: messageDeliveryOrder })
  })

  if (!updated) return null

  const message = mapMessage(updated)
  eventEmitter.emit('message.updated', messageEventData(message))
  return message
}

/**
 * SDK session entry ids of the human rows this execution has acknowledged.
 * acknowledgeSessionDelivery stamps the consuming executionId on every row it
 * acknowledges (the row that queued the execution, with the same text as
 * executions.message, and any steers or follow-ups), so a non-empty result means
 * the session received this execution's conversation. This is only a DB record:
 * the caller must check that an entry still exists in the live session (the file
 * can be lost, emptied or left behind on a host move) before it skips re-sending
 * executions.message. A released, never-appended row stays pending and is
 * re-claimed instead.
 */
export async function sessionDeliveredExecutionPromptEntryIds(agentId: string, executionId: string): Promise<string[]> {
  const rows = await db
    .select({ entryId: sql<string>`${jsonbObjectRecovered(messages.metadata)}->>'sessionEntryId'` })
    .from(messages)
    .where(
      and(
        eq(messages.agentId, agentId),
        eq(messages.role, 'human'),
        eq(messages.pending, false),
        sql`${jsonbObjectRecovered(messages.metadata)}->>'executionId' = ${executionId}`,
        sql`${jsonbObjectRecovered(messages.metadata)}->>'sessionEntryId' IS NOT NULL`
      )
    )
  return rows.map((row) => row.entryId)
}

/**
 * Reset a claimed pending message so a future queue drain can retry it.
 * Used when the SDK rejects delivery after the injectedAt CAS claim.
 */
export async function resetPendingInterventionSessionDelivery(
  agentId: string,
  messageId: string,
  claim?: MessageMetadata['sessionDelivery']
): Promise<void> {
  const updated = await db
    .update(messages)
    .set({ injectedAt: null })
    .where(
      and(
        eq(messages.id, messageId),
        eq(messages.agentId, agentId),
        eq(messages.role, 'human'),
        eq(messages.pending, true),
        claim ? claimFence(claim.id, claim) : undefined
      )
    )
    .returning()

  if (updated[0]) {
    eventEmitter.emit('message.updated', messageEventData(mapMessage(updated[0])))
  }
}

/**
 * Mark pending human messages as having received a stranded-pending retry.
 * This provides explicit loop-guard provenance for runner-created retries and
 * clears injectedAt so the retry is visible to the DB-backed delivery queue.
 */
export async function markPendingHumanMessagesStrandedRetry(agentId: string, messageIds: string[]): Promise<void> {
  if (messageIds.length === 0) return

  const pending = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.agentId, agentId),
        eq(messages.role, 'human'),
        eq(messages.pending, true),
        inArray(messages.id, messageIds)
      )
    )

  for (const row of pending) {
    const metadata = ((row.metadata as MessageMetadata | null) ?? {}) as MessageMetadata
    const retryCount = metadata.strandedPendingRetryCount ?? 0
    const [updated] = await db
      .update(messages)
      .set({ metadata: { ...metadata, strandedPendingRetryCount: retryCount + 1 }, injectedAt: null })
      .where(eq(messages.id, row.id))
      .returning()
    if (updated) eventEmitter.emit('message.updated', messageEventData(mapMessage(updated)))
  }
}

/** Rows a person sent through chat. Inbox and monitor deliveries are never bulk-cleared. */
export const userSentMessage = sql`COALESCE(${messages.metadata}->>'source', '') NOT IN ('inbox', 'monitor')`

/**
 * Delete the agent's queued user-sent messages when clearing the steer/follow-up queue.
 * Inbox and monitor deliveries, and the active turn's opening message, stay. `unclaimedOnly` leaves rows a live session
 * holds, which the worker cancels through its SDK queue instead.
 * @returns The number of messages deleted.
 */
export async function deletePendingMessages(
  agentId: string,
  options: { unclaimedOnly?: boolean } = {}
): Promise<number> {
  return db.transaction(async (tx) => {
    await acquireAgentQueueLock(tx, agentId)
    const candidates = await tx
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.agentId, agentId),
          eq(messages.role, 'human'),
          eq(messages.pending, true),
          userSentMessage,
          options.unclaimedOnly ? isNull(messages.injectedAt) : undefined
        )
      )
      .for('update')
    // Clear exactly what chat shows as queued: never the active turn's opening message, which that
    // turn would still send from its own copy of the text.
    const ids: string[] = []
    for (const row of candidates) if (await isQueuedIntervention(tx, mapMessage(row))) ids.push(row.id)
    if (!ids.length) return 0
    // Keep accepted receipts as tombstones so a delayed HTTP retry cannot send
    // canceled input again. Detach their restrictive FK in the same transaction
    // as deletion; never erase the idempotency key or request hash.
    await tx.update(chatSendReceipts).set({ messageId: null }).where(inArray(chatSendReceipts.messageId, ids))
    const removed = await tx.delete(messages).where(inArray(messages.id, ids)).returning({ id: messages.id })
    return removed.length
  })
}
