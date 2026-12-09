import { and, asc, eq, inArray, lt, ne, sql } from 'drizzle-orm'
import type { Message } from '@ficus/shared'
import { db, chatSendReceipts, executions, messages, type DbTx } from '../../db'
import { isActiveExecutionStatus } from '../execution/status'

/**
 * The one queue rule. A pending human row is queued input (shown as an interrupt or follow-up, editable and
 * clearable) unless it is the opening message of a turn that is still active: that turn already holds the
 * message, and its execution keeps the text as a fallback prompt, so deleting the row would not cancel it.
 * A turn that ends without consuming its opening message (stopped before it started) leaves ordinary queued
 * input that the next turn delivers. Legacy rows with neither a receipt nor a delivery mode are never queued.
 */
function queuedFor(
  row: Pick<Message, 'id' | 'role' | 'pending' | 'metadata'>,
  disposition: string | null | undefined,
  activeOpening: () => Promise<ActiveOpening>
): Promise<boolean> | boolean {
  if (row.role !== 'human' || !row.pending) return false
  if (disposition === 'intervention') return true
  if (!disposition && !row.metadata?.deliveryMode) return false
  if (!row.metadata?.executionId) return true
  // A `turn` receipt already names this row as the turn's opening message; legacy rows match by content.
  return activeOpening().then(({ active, openingId }) =>
    disposition === 'turn' ? !active : !active || openingId !== row.id
  )
}

interface ActiveOpening {
  active: boolean
  openingId?: string
  /** The turn was queued with a message of its own; a continuation, resume or Send now turn was not. */
  hasMessage?: boolean
}

/** Whether an execution is still active, and its opening message: its first bound human row, when that
 * row still carries the execution's text (legacy sends without receipts match this way). One read of each
 * table per turn; a turn that ended without a message of its own needs no opening. */
async function activeOpening(tx: typeof db | DbTx, agentId: string, executionId: string): Promise<ActiveOpening> {
  const [execution] = await tx
    .select({ status: executions.status, message: executions.message })
    .from(executions)
    .where(and(eq(executions.id, executionId), eq(executions.agentId, agentId)))
  if (!execution) return { active: false }
  // A turn set aside for a person's chat is still to run: its opening message is not queued input.
  const active = isActiveExecutionStatus(execution.status) || execution.status === 'set-aside'
  const hasMessage = execution.message != null
  if (!active && !hasMessage) return { active, hasMessage }
  const [first] = await tx
    .select({ id: messages.id, content: messages.content })
    .from(messages)
    .where(
      and(
        eq(messages.agentId, agentId),
        eq(messages.role, 'human'),
        sql`${messages.metadata}->>'executionId' = ${executionId}`
      )
    )
    .orderBy(asc(messages.createdAt), asc(messages.enqueueOrder))
    .limit(1)
  return {
    active,
    hasMessage,
    openingId: first && first.content === (execution.message ?? '') ? first.id : undefined,
  }
}

/** {@link isHeldBackOpening} once the row's turn is known. */
function heldBackIn(
  row: Pick<Message, 'id' | 'role' | 'pending'>,
  disposition: string | null | undefined,
  turn: ActiveOpening
): boolean {
  if (row.role !== 'human' || !row.pending || disposition === 'intervention') return false
  if (turn.active || !turn.hasMessage) return false
  return disposition === 'turn' || turn.openingId === row.id
}

/**
 * Whether a pending row is the opening message of a turn that ended without delivering it: Stop held it
 * back. Identified like {@link activeOpening}: the turn's `turn` receipt names it, or (sends without a
 * receipt) it is the turn's first human row and carries the turn's text. A turn queued without a message
 * (a continuation, a resume, Send now) has no opening message, so input queued into it never qualifies.
 */
export async function isHeldBackOpening(
  tx: typeof db | DbTx,
  row: Pick<Message, 'id' | 'agentId' | 'role' | 'pending' | 'metadata'>,
  disposition: string | null | undefined
): Promise<boolean> {
  const executionId = row.metadata?.executionId
  if (!executionId || row.role !== 'human' || !row.pending || disposition === 'intervention') return false
  return heldBackIn(row, disposition, await activeOpening(tx, row.agentId, executionId))
}

/** Whether queued input sent before `row` is waiting: it would reach the agent ahead of an edit of `row`. */
export async function hasQueuedInputBefore(
  tx: typeof db | DbTx,
  row: Pick<Message, 'id' | 'agentId' | 'createdAt'>
): Promise<boolean> {
  const [earlier] = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.agentId, row.agentId),
        eq(messages.role, 'human'),
        eq(messages.pending, true),
        ne(messages.id, row.id),
        lt(messages.createdAt, new Date(row.createdAt))
      )
    )
    .limit(1)
  return Boolean(earlier)
}

/** The accepted send receipt's disposition for a message, if it has one. */
export async function receiptDisposition(tx: typeof db | DbTx, agentId: string, messageId: string) {
  const [receipt] = await tx
    .select({ disposition: chatSendReceipts.disposition })
    .from(chatSendReceipts)
    .where(
      and(
        eq(chatSendReceipts.agentId, agentId),
        eq(chatSendReceipts.messageId, messageId),
        eq(chatSendReceipts.state, 'accepted')
      )
    )
  return receipt?.disposition
}

/** Whether one pending row is queued input, by the same rule chat history uses. */
export async function isQueuedIntervention(
  tx: typeof db | DbTx,
  row: Pick<Message, 'id' | 'agentId' | 'role' | 'pending' | 'metadata'>
): Promise<boolean> {
  const [receipt] = await tx
    .select({ disposition: chatSendReceipts.disposition })
    .from(chatSendReceipts)
    .where(
      and(
        eq(chatSendReceipts.agentId, row.agentId),
        eq(chatSendReceipts.messageId, row.id),
        eq(chatSendReceipts.state, 'accepted')
      )
    )
  return queuedFor(row, receipt?.disposition, () => activeOpening(tx, row.agentId, row.metadata!.executionId!))
}

/**
 * Derive chat queue placement from acceptance receipts and the active turn. pending remains the internal
 * consumption flag, which is also true for a turn's opening message.
 */
export async function withChatQueueState(agentId: string, history: Message[]): Promise<Message[]> {
  const pendingIds = history.flatMap((message) => (message.role === 'human' && message.pending ? [message.id] : []))
  const receipts = pendingIds.length
    ? await db
        .select({ messageId: chatSendReceipts.messageId, disposition: chatSendReceipts.disposition })
        .from(chatSendReceipts)
        .where(
          and(
            eq(chatSendReceipts.agentId, agentId),
            eq(chatSendReceipts.state, 'accepted'),
            inArray(chatSendReceipts.messageId, pendingIds)
          )
        )
    : []
  const dispositions = new Map(receipts.map((receipt) => [receipt.messageId, receipt.disposition]))
  // Share in-flight reads within this history refresh, never across refreshes or
  // mutation transactions. Many inputs can share one execution.
  const openings = new Map<string, Promise<ActiveOpening>>()
  return Promise.all(
    history.map(async (message) => {
      if (message.role !== 'human') return message
      const turn = () => {
        const executionId = message.metadata!.executionId!
        let opening = openings.get(executionId)
        if (!opening) {
          opening = activeOpening(db, message.agentId, executionId)
          openings.set(executionId, opening)
        }
        return opening
      }
      const disposition = dispositions.get(message.id)
      const queued = await queuedFor(message, disposition, turn)
      if (
        !queued ||
        disposition === 'intervention' ||
        !message.metadata?.executionId ||
        !heldBackIn(message, disposition, await turn())
      )
        return { ...message, queued }
      return { ...message, queued, heldBack: { queuedBefore: await hasQueuedInputBefore(db, message) } }
    })
  )
}
