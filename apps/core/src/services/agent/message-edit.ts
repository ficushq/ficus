/**
 * Editing the latest message a person sent in an agent chat.
 *
 * The edit replaces the original turn: the reply is stopped if it is still running, the original
 * message and every row of its reply are marked replaced (kept, but hidden from history), and the
 * edited text starts a new turn. The runner rewinds the agent's session to just before the
 * original message before it delivers the edited text (`message-edit-session.ts`), so the
 * agent answers the edited text as if the original had never been sent. Queued messages are not
 * touched: they keep their place and are delivered after the edited message.
 */
import { and, eq, gt, inArray, isNotNull, ne, or, sql } from 'drizzle-orm'
import type { Message, MessageMetadata } from '@ficus/shared'
import { db, executions, messages } from '../../db'
import { jsonbObjectRecovered } from '../../db/jsonb'
import type { Agent } from '../../entities/Agent'
import { mapMessage } from '../../entities/message-mapper'
import { messageEventData } from '../../entities/message-event'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { createLogger } from '../../lib/infra/logger'
import { acquireAgentQueueLock } from '../execution/agent-admission'
import { ACTIVE_EXECUTION_STATUSES } from '../execution/status'
import { maintenanceStore } from '../maintenance/store'
import { resolveAttachmentScope } from '../attachments/agent-scope'
import { sessionDeliveryStreamGroup } from './pending-delivery'

const log = createLogger('message-edit')

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type DbExecutor = typeof db | DbTransaction

/** A second edit of the same message within this window is refused while the first is applied. */
export const MESSAGE_EDIT_IN_PROGRESS_MS = 60_000

export type MessageEditErrorCode =
  'not_found' | 'not_sender' | 'not_editable' | 'edit_in_progress' | 'stop_timeout' | 'agent_busy'

const STATUS: Record<MessageEditErrorCode, 400 | 403 | 404 | 409 | 503> = {
  not_found: 404,
  not_sender: 403,
  not_editable: 409,
  edit_in_progress: 409,
  stop_timeout: 503,
  agent_busy: 409,
}

export class MessageEditError extends Error {
  readonly status: 400 | 403 | 404 | 409 | 503
  constructor(
    readonly code: MessageEditErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'MessageEditError'
    this.status = STATUS[code]
  }
}

export interface EditLatestMessageInput {
  /** The person editing; only the original sender may edit. */
  userId: string
  content: string
  /** The edited message's images: kept originals plus new uploads. Omitted means none. */
  imageIds?: string[]
  /** Optimistic-send idempotency key for the edited message. */
  clientId?: string
  /** Display name stamped as the sender, as on a normal send. */
  senderName: string
  pagePath?: string
}

export interface EditLatestMessageResult {
  /** The edited message that replaces the original. */
  message: Message
  executionId: string
  /** The original message and every reply row of its turn, now hidden. */
  replacedMessageIds: string[]
  /** Stream groups of the replaced reply, so clients can retire anything still on screen. */
  replacedStreamGroupIds: string[]
}

/** The response groups a turn delivered through `sessionEntryId` uses: `<execution>:session:<entry>:<n>`. */
function replyGroupPrefix(executionId: string, sessionEntryId: string): string {
  return sessionDeliveryStreamGroup(executionId, sessionEntryId, 0).replace(/0$/, '')
}

function likePrefix(prefix: string): string {
  return `${prefix.replace(/[\\%_]/g, (match) => `\\${match}`)}%`
}

const notReplaced = sql`(${jsonbObjectRecovered(messages.metadata)}->>'replacedAt') IS NULL`

/** Same-agent rows whose metadata places them in a reply group (or its compaction notice). */
function inReplyGroup(prefix: string) {
  return or(
    sql`(${jsonbObjectRecovered(messages.metadata)}->>'streamGroupId') LIKE ${likePrefix(prefix)}`,
    sql`(${jsonbObjectRecovered(messages.metadata)}->>'systemMessageKey') LIKE ${likePrefix(`compaction:${prefix}`)}`
  )!
}

interface EditTarget {
  row: Message
  executionId: string
  sessionEntryId: string
  consumedAt: string
}

/**
 * Why `row` cannot be edited by `userId` now, or the facts the edit needs.
 * Editable means: the caller's own chat message, received by the agent (not queued), not already
 * replaced, and nothing but the agent's own reply entered the session after it.
 */
async function checkEditable(executor: DbExecutor, agentId: string, row: Message, userId: string): Promise<EditTarget> {
  const metadata = (row.metadata ?? {}) as MessageMetadata
  if (row.agentId !== agentId || row.role !== 'human') throw new MessageEditError('not_found', 'Message not found')
  if (metadata.replacedAt) throw new MessageEditError('not_editable', 'This message was already replaced by an edit.')
  if (metadata.source !== 'user_chat' || !metadata.sender?.userId)
    throw new MessageEditError('not_editable', 'Only messages a person sent in this chat can be edited.')
  if (metadata.sender.userId !== userId)
    throw new MessageEditError('not_sender', 'Only the person who sent this message can edit it.')
  const { executionId, sessionEntryId, consumedAt } = metadata
  if (row.pending || !executionId || !sessionEntryId || !consumedAt)
    throw new MessageEditError(
      'not_editable',
      'This message has not reached the agent yet. Queued messages can be canceled or switched instead.'
    )

  const prefix = replyGroupPrefix(executionId, sessionEntryId)
  // Any other input that reached (or is reaching) the session after this message: a later message of
  // anyone's, an inbox or monitor delivery, or a system notice. Queued rows (pending, unclaimed) are fine.
  const [laterInput] = await executor
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.agentId, agentId),
        eq(messages.role, 'human'),
        ne(messages.id, row.id),
        notReplaced,
        or(
          and(eq(messages.pending, false), gt(messages.createdAt, new Date(row.createdAt))),
          and(
            eq(messages.pending, false),
            sql`(${jsonbObjectRecovered(messages.metadata)}->>'consumedAt')::timestamptz > ${consumedAt}::timestamptz`
          ),
          and(eq(messages.pending, true), isNotNull(messages.injectedAt))
        )
      )
    )
    .limit(1)
  if (laterInput)
    throw new MessageEditError(
      'not_editable',
      'Only the latest message can be edited, and only before anything else reaches the agent.'
    )
  // Agent-side rows after this message that are not part of its reply (a restart notice and the
  // resumed turn, a reset, a compaction outside the turn) mean the session holds more than the reply.
  const [laterOther] = await executor
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.agentId, agentId),
        eq(messages.role, 'assistant'),
        notReplaced,
        sql`${messages.createdAt}::timestamptz > ${consumedAt}::timestamptz`,
        // Ungrouped rows have NULL group metadata; without COALESCE the NOT would hide them.
        sql`NOT COALESCE(${inReplyGroup(prefix)}, false)`
      )
    )
    .limit(1)
  if (laterOther)
    throw new MessageEditError(
      'not_editable',
      'Something else reached the agent after this message, so it can no longer be edited.'
    )
  return { row, executionId, sessionEntryId, consumedAt }
}

async function loadTarget(executor: DbExecutor, agentId: string, messageId: string, lock = false) {
  const query = executor
    .select()
    .from(messages)
    .where(and(eq(messages.id, messageId), eq(messages.agentId, agentId)))
    .limit(1)
  const [row] = lock ? await query.for('update') : await query
  if (!row) throw new MessageEditError('not_found', 'Message not found')
  return mapMessage(row)
}

/**
 * The result of an edit of `messageId` already accepted with `clientId`, so a retry after a lost
 * response (a reconnect mid-edit) reports it instead of being refused as an edit of a replaced row.
 */
async function acceptedEdit(
  agentId: string,
  messageId: string,
  clientId: string
): Promise<EditLatestMessageResult | null> {
  const [edited] = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.agentId, agentId),
        eq(messages.role, 'human'),
        sql`${jsonbObjectRecovered(messages.metadata)}->>'clientId' = ${clientId}`,
        sql`${jsonbObjectRecovered(messages.metadata)}->'editOf'->>'messageId' = ${messageId}`
      )
    )
    .limit(1)
  const executionId = (edited?.metadata as MessageMetadata | null)?.executionId
  if (!edited || !executionId) return null
  const replaced = (
    await db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.agentId, agentId),
          sql`${jsonbObjectRecovered(messages.metadata)}->>'replacedByMessageId' = ${edited.id}`
        )
      )
  ).map(mapMessage)
  return {
    message: mapMessage(edited),
    executionId,
    replacedMessageIds: replaced.map((message) => message.id),
    replacedStreamGroupIds: [
      ...new Set(
        replaced.flatMap((message) => (message.metadata?.streamGroupId ? [message.metadata.streamGroupId] : []))
      ),
    ],
  }
}

/** Claim the edit on the target row, or refuse a second edit still being applied. */
async function beginEdit(agent: Agent, messageId: string, userId: string, token: string): Promise<EditTarget> {
  return db.transaction(async (tx) => {
    await acquireAgentQueueLock(tx, agent.id)
    const row = await loadTarget(tx, agent.id, messageId, true)
    const inProgress = (row.metadata as MessageMetadata | null)?.editInProgress
    if (inProgress && Date.now() - Date.parse(inProgress.startedAt) < MESSAGE_EDIT_IN_PROGRESS_MS)
      throw new MessageEditError('edit_in_progress', 'This message is already being edited. Try again in a moment.')
    const target = await checkEditable(tx, agent.id, row, userId)
    await tx
      .update(messages)
      .set({
        metadata: sql<MessageMetadata>`${jsonbObjectRecovered(messages.metadata)} || ${JSON.stringify({
          editInProgress: { token, startedAt: new Date().toISOString() },
        })}::jsonb`,
      })
      .where(eq(messages.id, row.id))
    return target
  })
}

async function abandonEdit(agentId: string, messageId: string, token: string): Promise<void> {
  await db
    .update(messages)
    .set({ metadata: sql<MessageMetadata>`${jsonbObjectRecovered(messages.metadata)} - 'editInProgress'` })
    .where(
      and(
        eq(messages.id, messageId),
        eq(messages.agentId, agentId),
        sql`${jsonbObjectRecovered(messages.metadata)}->'editInProgress'->>'token' = ${token}`
      )
    )
    .catch((error) => log.warn(`Could not release the edit claim on message ${messageId}`, error))
}

/** Stop whatever turn is active and wait for it to settle, as Send now does. */
async function settleActiveTurn(agent: Agent, settleTimeoutMs: number, pollMs: number): Promise<void> {
  const active = await agent.getActiveExecution()
  if (!active) return
  await active.requestStopWithSignal()
  const deadline = Date.now() + settleTimeoutMs
  await active.reload()
  while (!active.isTerminal) {
    if (Date.now() >= deadline)
      throw new MessageEditError(
        'stop_timeout',
        'The agent is still stopping its reply. Your message was not changed; try the edit again in a moment.'
      )
    await new Promise((resolve) => setTimeout(resolve, pollMs))
    await active.reload()
  }
}

/**
 * Edit the latest message `input.userId` sent to `agent`.
 * Serialized with execution admission: the edit is claimed under the agent's queue lock, the
 * running reply is stopped, and the replacement commits under the same lock together with the new
 * turn, so it cannot race a new execution, a queued delivery or a stop.
 */
export async function editLatestMessage(
  agent: Agent,
  messageId: string,
  input: EditLatestMessageInput,
  options: { settleTimeoutMs?: number; pollMs?: number } = {}
): Promise<EditLatestMessageResult> {
  if (input.clientId) {
    const replay = await acceptedEdit(agent.id, messageId, input.clientId)
    if (replay) {
      if (replay.message.metadata?.sender?.userId !== input.userId)
        throw new MessageEditError('not_sender', 'Only the person who sent this message can edit it.')
      return replay
    }
  }
  const token = crypto.randomUUID()
  await beginEdit(agent, messageId, input.userId, token)
  try {
    await settleActiveTurn(agent, options.settleTimeoutMs ?? 15_000, options.pollMs ?? 250)
    await agent.validateFileAttachmentReferences(input.content)
    const attachmentScope = input.imageIds?.length ? await resolveAttachmentScope(agent) : undefined
    const afterCommit: Array<() => void | Promise<void>> = []

    const result = await db.transaction(async (tx) => {
      await maintenanceStore.readLocked(tx)
      await acquireAgentQueueLock(tx, agent.id)
      const row = await loadTarget(tx, agent.id, messageId, true)
      if ((row.metadata as MessageMetadata | null)?.editInProgress?.token !== token)
        throw new MessageEditError('edit_in_progress', 'This message is already being edited. Try again in a moment.')
      const target = await checkEditable(tx, agent.id, row, input.userId)
      const [active] = await tx
        .select({ id: executions.id })
        .from(executions)
        .where(and(eq(executions.agentId, agent.id), inArray(executions.status, [...ACTIVE_EXECUTION_STATUSES])))
        .limit(1)
      if (active)
        throw new MessageEditError(
          'agent_busy',
          'The agent started another turn while the edit was applied. Your message was not changed.'
        )

      const editOf = {
        messageId: row.id,
        sessionEntryId: target.sessionEntryId,
        executionId: target.executionId,
      }
      const execution = await agent.queueExecutionInTransaction(
        tx,
        {
          message: input.content,
          imageIds: input.imageIds?.length ? input.imageIds : undefined,
          metadata: {
            source: 'user_chat',
            sender: { userId: input.userId, name: input.senderName },
            deliveryMode: 'steer',
            editOf,
            ...(input.clientId ? { clientId: input.clientId } : {}),
            ...(input.pagePath ? { pagePath: input.pagePath } : {}),
          },
          attachmentActorUserId: input.userId,
          attachmentScope,
        },
        afterCommit
      )
      const [edited] = await tx
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.agentId, agent.id),
            eq(messages.role, 'human'),
            sql`${jsonbObjectRecovered(messages.metadata)}->>'executionId' = ${execution.id}`
          )
        )
        .limit(1)
      if (!edited) throw new Error(`Edited message for execution ${execution.id} was not recorded`)
      const edit = (edited.metadata as MessageMetadata | null)?.editOf
      if (edit?.messageId !== row.id)
        // An accepted retry of an earlier edit with this client ID: report it, change nothing.
        throw new MessageEditError('not_editable', 'This client ID was already used for a different message.')

      const prefix = replyGroupPrefix(target.executionId, target.sessionEntryId)
      const replacement = JSON.stringify({ replacedAt: new Date().toISOString(), replacedByMessageId: edited.id })
      const replaced = await tx
        .update(messages)
        .set({
          metadata: sql<MessageMetadata>`(${jsonbObjectRecovered(messages.metadata)} - 'editInProgress') || ${replacement}::jsonb`,
        })
        .where(
          and(
            eq(messages.agentId, agent.id),
            notReplaced,
            or(eq(messages.id, row.id), and(eq(messages.role, 'assistant'), inReplyGroup(prefix)))
          )
        )
        .returning()
      const replacedMessages = replaced.map(mapMessage)
      afterCommit.push(() => {
        for (const message of replacedMessages) eventEmitter.emit('message.updated', messageEventData(message))
      })
      const groups = new Set<string>()
      for (const message of replacedMessages) {
        const group = (message.metadata as MessageMetadata | null)?.streamGroupId
        if (message.role === 'assistant' && group) groups.add(group)
      }
      if (target.row.metadata?.streamGroupId) groups.add(target.row.metadata.streamGroupId)
      return {
        message: mapMessage(edited),
        executionId: execution.id,
        replacedMessageIds: replacedMessages.map((message) => message.id),
        replacedStreamGroupIds: [...groups],
      }
    })
    for (const emit of afterCommit) await emit()
    return result
  } catch (error) {
    await abandonEdit(agent.id, messageId, token)
    throw error
  }
}

/** Whether `message` is replaced by an edit and so hidden from chat history. */
export function isReplacedMessage(message: Pick<Message, 'metadata'>): boolean {
  return Boolean((message.metadata as MessageMetadata | null)?.replacedAt)
}

/** SQL filter for history reads: rows not replaced by an edit. */
export const visibleMessageCondition = notReplaced
