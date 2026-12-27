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
import { and, eq, gt, gte, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm'
import type { Message, MessageMetadata } from '@ficus/shared'
import { agents, chatSendReceipts, db, executions, messages } from '../../db'
import { publicErrorMessage } from '../../db/errors'
import { jsonbObjectRecovered } from '../../db/jsonb'
import { AgentTargetUnavailableError, AgentTerminatedError, type Agent } from '../../entities/Agent'
import { Image } from '../../entities/Image'
import { mapMessage } from '../../entities/message-mapper'
import { fewNotReplacedMessagesSql, notReplacedMessageSql } from '../../entities/message-time'
import { messageEventData } from '../../entities/message-event'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { createLogger } from '../../lib/infra/logger'
import { acquireAgentQueueLock } from '../execution/agent-admission'
import { ACTIVE_EXECUTION_STATUSES } from '../execution/status'
import { setAsideCandidateSql } from '../work-streams/parked-crew'
import { maintenanceStore } from '../maintenance/store'
import {
  AttachmentsTooLargeError,
  InvalidAttachmentError,
  resolveAttachmentScope,
  type AttachmentScope,
} from '../attachments/agent-scope'
import { ChatIdempotencyConflictError } from '../chat/consultant-idempotency'
import { chatSendRequestHashes } from '../agents/chat-send-request-hash'
import { pausedWorkStreamForAgent, WorkStreamPausedError } from '../work-streams/pause'
import { hasQueuedInputBefore, isHeldBackOpening, receiptDisposition } from '../chat/queued-messages'
import { sessionDeliveryStreamGroup } from './pending-delivery'

const log = createLogger('message-edit')

/**
 * A turn pickup holds for a parked stream does not count as other work: a person's edit opens its own
 * turn and sets the held one aside (services/work-streams/parked-crew.ts).
 */
function notHeldForParkedStream() {
  return sql`NOT ${setAsideCandidateSql()}`
}

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type DbExecutor = typeof db | DbTransaction

/** A second edit of the same message within this window is refused while the first is applied. */
export const MESSAGE_EDIT_IN_PROGRESS_MS = 60_000

export type MessageEditErrorCode =
  'not_found' | 'not_sender' | 'not_editable' | 'agent_dormant' | 'edit_in_progress' | 'stop_timeout' | 'agent_busy'

const STATUS: Record<MessageEditErrorCode, 400 | 403 | 404 | 409 | 503> = {
  not_found: 404,
  not_sender: 403,
  not_editable: 409,
  agent_dormant: 409,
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

// Plain metadata accessors, so the planner can use the message indexes. The edit writes its markers
// with `||`, which stores an object, so no legacy string-encoded row ever carries them.
const notReplaced = notReplacedMessageSql

/** Notices the runner keys to the reply group they belong to: a compaction, or the stop notice. */
const REPLY_NOTICE_KINDS = ['compaction', 'interrupted'] as const

/** Same-agent rows whose metadata places them in a reply group, or a notice keyed to it. */
function inReplyGroup(prefix: string) {
  return or(
    sql`(${messages.metadata}->>'streamGroupId') LIKE ${likePrefix(prefix)}`,
    ...REPLY_NOTICE_KINDS.map(
      (kind) => sql`(${messages.metadata}->>'systemMessageKey') LIKE ${likePrefix(`${kind}:${prefix}`)}`
    )
  )!
}

/**
 * A message sent after `row` that Stop held back: the pending opening message of another turn that
 * ended (see `isHeldBackOpening`). It is the latest message then, so `row` is no longer editable.
 */
async function laterStoppedMessage(executor: DbExecutor, agentId: string, row: Message, executionId: string) {
  const candidates = await executor
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.agentId, agentId),
        eq(messages.role, 'human'),
        eq(messages.pending, true),
        ne(messages.id, row.id),
        gt(messages.createdAt, new Date(row.createdAt)),
        isNotNull(messages.activityExecutionId),
        ne(messages.activityExecutionId, executionId)
      )
    )
  for (const candidate of candidates.map(mapMessage)) {
    if (!(await isHeldBackOpening(executor, candidate, await receiptDisposition(executor, agentId, candidate.id))))
      continue
    throw new MessageEditError(
      'not_editable',
      'Only the latest message can be edited, and only before anything else reaches the agent.'
    )
  }
}

interface EditTarget {
  row: Message
  executionId: string
  /** Where the message entered the session; absent when Stop came before it got there. */
  sessionEntryId?: string
  /** The rows of the original turn that the edit hides with the message. */
  replyPrefix: string
  /** The turn the session entry belongs to, when it is not `executionId` (an edit carried on). */
  editOfExecutionId?: string
}

/**
 * Why `row` cannot be edited by `userId` now, or the facts the edit needs.
 * Editable means: the caller's own chat message, received by the agent (not queued), not already
 * replaced, delivered on its own (not in one session entry with other messages), and nothing but the
 * agent's own reply entered the session after it. No turn other than the one it opened may be active.
 */
async function checkEditable(executor: DbExecutor, agentId: string, row: Message, userId: string): Promise<EditTarget> {
  const metadata = (row.metadata ?? {}) as MessageMetadata
  if (row.agentId !== agentId || row.role !== 'human') throw new MessageEditError('not_found', 'Message not found')
  if (metadata.replacedAt) throw new MessageEditError('not_editable', 'This message was already replaced by an edit.')
  if (metadata.source !== 'user_chat' || !metadata.sender?.userId)
    throw new MessageEditError('not_editable', 'Only messages a person sent in this chat can be edited.')
  if (metadata.sender.userId !== userId)
    throw new MessageEditError('not_sender', 'Only the person who sent this message can edit it.')
  if (row.pending) return checkStoppedBeforeDelivery(executor, agentId, row)
  const { executionId, sessionEntryId, consumedAt } = metadata
  if (!executionId || !sessionEntryId || !consumedAt)
    throw new MessageEditError(
      'not_editable',
      'This message has not reached the agent yet. Queued messages can be canceled or switched instead.'
    )

  // Messages delivered in one batch share a session entry: rewinding to before it would drop the
  // others from the agent's session (another person's message, or interrupts that joined an edit).
  const [sharedEntry] = await executor
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.agentId, agentId),
        eq(messages.role, 'human'),
        ne(messages.id, row.id),
        fewNotReplacedMessagesSql(),
        sql`(${messages.metadata}->>'sessionEntryId') = ${sessionEntryId}`
      )
    )
    .limit(1)
  if (sharedEntry)
    throw new MessageEditError(
      'not_editable',
      'This message reached the agent together with other messages, so editing it would remove them too.'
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
        fewNotReplacedMessagesSql(),
        or(
          and(eq(messages.pending, false), gt(messages.createdAt, new Date(row.createdAt))),
          and(
            eq(messages.pending, false),
            sql`(${messages.metadata}->>'consumedAt')::timestamptz > ${consumedAt}::timestamptz`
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
  await laterStoppedMessage(executor, agentId, row, executionId)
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
        // Everything after its delivery was also written after it was sent: lets the index bound the scan.
        gte(messages.createdAt, new Date(row.createdAt)),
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
  // Only the turn this message opened (or was delivered into) may be stopped for the edit. Another
  // active turn (a scheduled or continued one, or one a newer message started) is not the edit's to stop.
  const [otherTurn] = await executor
    .select({ id: executions.id })
    .from(executions)
    .where(
      and(
        eq(executions.agentId, agentId),
        inArray(executions.status, [...ACTIVE_EXECUTION_STATUSES]),
        ne(executions.id, executionId),
        notHeldForParkedStream()
      )
    )
    .limit(1)
  if (otherTurn)
    throw new MessageEditError(
      'agent_busy',
      'The agent has started other work since this message, so it can no longer be edited.'
    )
  return { row, executionId, sessionEntryId, replyPrefix: prefix }
}

/**
 * A message Stop cut off before it reached the agent's session: the opening message of a turn that
 * ended without delivering it. It stays pending (stop keeps pending rows), so it would otherwise be
 * ordinary queued input. It is editable on the same terms as a delivered message, except that there is
 * no reply to replace: only this turn's own notices (the interrupt notice) may follow it.
 * The edit replaces the row itself, so the original never reaches the agent. When the held-back row is
 * itself an edit that never ran, the edit carries its rewind on (`editOf` of the row).
 */
async function checkStoppedBeforeDelivery(executor: DbExecutor, agentId: string, row: Message): Promise<EditTarget> {
  const executionId = row.metadata?.executionId
  const notDelivered = () =>
    new MessageEditError(
      'not_editable',
      'This message has not reached the agent yet. Queued messages can be canceled or switched instead.'
    )
  // Claimed rows may already be in the session; only a released or never-claimed row is certain not to be.
  if (!executionId || row.injectedAt) throw notDelivered()
  // Only the opening message of an ended turn: input queued into a turn is ordinary queued input, and so
  // is everything queued into a turn that had no message of its own.
  if (!(await isHeldBackOpening(executor, row, await receiptDisposition(executor, agentId, row.id))))
    throw notDelivered()
  // Queued input from before it would reach the agent ahead of the edited text.
  if (await hasQueuedInputBefore(executor, row)) throw notDelivered()
  const sentAt = new Date(row.createdAt)
  // Anything that reached the agent after it was sent: a delivered message, or input being delivered.
  const [laterInput] = await executor
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.agentId, agentId),
        eq(messages.role, 'human'),
        ne(messages.id, row.id),
        fewNotReplacedMessagesSql(),
        or(
          and(eq(messages.pending, false), gt(messages.createdAt, sentAt)),
          and(
            eq(messages.pending, false),
            sql`(${messages.metadata}->>'consumedAt')::timestamptz > ${sentAt.toISOString()}::timestamptz`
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
  await laterStoppedMessage(executor, agentId, row, executionId)
  // Nothing of this turn reached the session, so its own rows (the interrupt notice) are all it may have.
  const prefix = `${executionId}:`
  const [laterOther] = await executor
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.agentId, agentId),
        eq(messages.role, 'assistant'),
        notReplaced,
        gt(messages.createdAt, sentAt),
        sql`NOT COALESCE(${inReplyGroup(prefix)}, false)`
      )
    )
    .limit(1)
  if (laterOther)
    throw new MessageEditError(
      'not_editable',
      'Something else reached the agent after this message, so it can no longer be edited.'
    )
  const [otherTurn] = await executor
    .select({ id: executions.id })
    .from(executions)
    .where(
      and(
        eq(executions.agentId, agentId),
        inArray(executions.status, [...ACTIVE_EXECUTION_STATUSES]),
        notHeldForParkedStream()
      )
    )
    .limit(1)
  if (otherTurn)
    throw new MessageEditError(
      'agent_busy',
      'The agent has started other work since this message, so it can no longer be edited.'
    )
  const carried = row.metadata?.editOf
  return {
    row,
    executionId,
    replyPrefix: prefix,
    // An edit that Stop held back never rewound the session: the new edit rewinds past what it replaced.
    ...(carried?.sessionEntryId
      ? { sessionEntryId: carried.sessionEntryId, editOfExecutionId: carried.executionId }
      : {}),
  }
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
        // Matches idx_messages_agent_client_id_unique.
        sql`(${messages.metadata}->>'clientId') = ${clientId}`,
        sql`(${messages.metadata}->'editOf'->>'messageId') = ${messageId}`
      )
    )
    .limit(1)
  const executionId = (edited?.metadata as MessageMetadata | null)?.executionId
  if (!edited || !executionId) return null
  // The edit replaced the original and the reply rows written after it, so the original's time bounds
  // the scan exactly, however long ago it was sent.
  const [original] = await db
    .select({ createdAt: messages.createdAt })
    .from(messages)
    .where(and(eq(messages.id, messageId), eq(messages.agentId, agentId)))
    .limit(1)
  const replaced = original
    ? (
        await db
          .select()
          .from(messages)
          .where(
            and(
              eq(messages.agentId, agentId),
              gte(messages.createdAt, original.createdAt),
              sql`(${messages.metadata}->>'replacedByMessageId') = ${edited.id}`
            )
          )
      ).map(mapMessage)
    : []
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

/**
 * Refuse now what the new turn's acceptance would refuse later, after the reply was stopped: a paused
 * work stream, an agent that is dormant, going dormant or gone, a client ID already used for something else,
 * and images the person may not attach. The images are claimed (bound to this agent) for real, which
 * the new turn's acceptance repeats; a claim that outlives a refused edit stays claimable by its sender.
 */
async function refuseUnacceptableEdit(
  tx: DbTransaction,
  agent: Agent,
  input: EditLatestMessageInput,
  attachmentScope: AttachmentScope | undefined
): Promise<void> {
  // queueExecutionInTransaction refuses each of these. The edit passes no dormancy episode, so it
  // would refuse a dormant agent too, but only after the reply was stopped and with a message that
  // does not say what to do. An edit never wakes the agent; a new message does.
  const pausedStreamId = await pausedWorkStreamForAgent(agent.id, tx)
  if (pausedStreamId) throw new WorkStreamPausedError(pausedStreamId)
  const [lifecycle] = await tx
    .select({ status: agents.status, pendingDormancyAt: agents.pendingDormancyAt })
    .from(agents)
    .where(eq(agents.id, agent.id))
    .limit(1)
  if (!lifecycle || lifecycle.status === 'terminated') throw new AgentTerminatedError(agent.id)
  if (lifecycle.status === 'dormant')
    throw new MessageEditError(
      'agent_dormant',
      "This agent is dormant, so its messages can't be edited. Send a new message to wake it."
    )
  if (lifecycle.pendingDormancyAt) throw new AgentTargetUnavailableError(agent.id)

  // A retry of an accepted edit of this message was answered before this. Any other earlier use of the
  // client ID would be a conflict (different request) or a replay of something that is not this edit.
  const clientId = input.clientId
  if (clientId) {
    const hashes = chatSendRequestHashes({
      agentId: agent.id,
      clientId,
      content: input.content,
      imageIds: input.imageIds,
      deliveryMode: 'steer',
    })
    const [receipt] = await tx
      .select({ requestHash: chatSendReceipts.requestHash, state: chatSendReceipts.state })
      .from(chatSendReceipts)
      .where(and(eq(chatSendReceipts.agentId, agent.id), eq(chatSendReceipts.clientId, clientId)))
      .limit(1)
    if (receipt && receipt.requestHash !== hashes.current && receipt.requestHash !== hashes.legacy)
      throw new ChatIdempotencyConflictError()
    const [earlier] = await tx
      .select({ content: messages.content, metadata: messages.metadata })
      .from(messages)
      .where(
        and(
          eq(messages.agentId, agent.id),
          eq(messages.role, 'human'),
          // Matches idx_messages_agent_client_id_unique.
          sql`(${messages.metadata}->>'clientId') = ${clientId}`
        )
      )
      .limit(1)
    if (earlier) {
      const earlierImages = (earlier.metadata as MessageMetadata | null)?.imageIds ?? []
      if (earlier.content !== input.content || JSON.stringify(earlierImages) !== JSON.stringify(input.imageIds ?? []))
        throw new ChatIdempotencyConflictError()
    }
    if (earlier || receipt?.state === 'accepted')
      throw new MessageEditError('not_editable', 'This client ID was already used for a different message.')
  }

  if (input.imageIds?.length)
    await Image.claimForTargetInTransaction(tx, input.imageIds, agent, input.userId, attachmentScope!)
}

/** Claim the edit on the target row, or refuse a second edit still being applied. */
async function beginEdit(
  agent: Agent,
  messageId: string,
  input: EditLatestMessageInput,
  token: string,
  attachmentScope: AttachmentScope | undefined
): Promise<EditTarget> {
  return db.transaction(async (tx) => {
    await acquireAgentQueueLock(tx, agent.id)
    const row = await loadTarget(tx, agent.id, messageId, true)
    // Every refusal that can be decided now is decided before anything is stopped. The sender check
    // comes first, so nobody else learns that an edit is under way.
    const target = await checkEditable(tx, agent.id, row, input.userId)
    const inProgress = (row.metadata as MessageMetadata | null)?.editInProgress
    if (inProgress && Date.now() - Date.parse(inProgress.startedAt) < MESSAGE_EDIT_IN_PROGRESS_MS)
      throw new MessageEditError('edit_in_progress', 'This message is already being edited. Try again in a moment.')
    await refuseUnacceptableEdit(tx, agent, input, attachmentScope)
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

/**
 * Stop the turn the message opened, if it is still active, and wait for it to settle, as Send now
 * does. Queued interrupts are taken back first, so the stop does not deliver them into the turn being
 * replaced. Returns whether a turn was stopped. Any other active turn was refused before this.
 */
async function settleTargetTurn(
  agent: Agent,
  executionId: string,
  settleTimeoutMs: number,
  pollMs: number
): Promise<boolean> {
  const active = await agent.getActiveExecution()
  if (!active || active.id !== executionId) return false
  // The turn finished on its own after it was read: nothing was stopped and nothing to wait for.
  if (!(await active.requestStopWithSignal({ releaseQueuedInterrupts: true }))) return false
  const deadline = Date.now() + settleTimeoutMs
  await active.reload()
  while (!active.isTerminal) {
    if (Date.now() >= deadline)
      throw new MessageEditError(
        'stop_timeout',
        'The reply was stopped, but the agent has not finished stopping yet, so the edit was not saved. Try the edit again in a moment.'
      )
    await new Promise((resolve) => setTimeout(resolve, pollMs))
    await active.reload()
  }
  return true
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
      const sameImages =
        JSON.stringify(replay.message.metadata?.imageIds ?? []) === JSON.stringify(input.imageIds ?? [])
      // A retry must repeat the accepted request; different text under the same client ID is a conflict.
      if (replay.message.content !== input.content || !sameImages) throw new ChatIdempotencyConflictError()
      return replay
    }
  }
  const token = crypto.randomUUID()
  // Pool reads (agent ancestry) happen before the claim's transaction opens.
  const attachmentScope = input.imageIds?.length ? await resolveAttachmentScope(agent) : undefined
  const claimed = await beginEdit(agent, messageId, input, token, attachmentScope)
  let stopped = false
  try {
    await agent.validateFileAttachmentReferences(input.content)
    stopped = await settleTargetTurn(
      agent,
      claimed.executionId,
      options.settleTimeoutMs ?? 15_000,
      options.pollMs ?? 250
    )
    const afterCommit: Array<() => void | Promise<void>> = []

    const result = await db.transaction(async (tx) => {
      await maintenanceStore.readLocked(tx)
      await acquireAgentQueueLock(tx, agent.id)
      const row = await loadTarget(tx, agent.id, messageId, true)
      if ((row.metadata as MessageMetadata | null)?.editInProgress?.token !== token)
        throw new MessageEditError('edit_in_progress', 'This message is already being edited. Try again in a moment.')
      const target = await checkEditable(tx, agent.id, row, input.userId)
      // A turn pickup holds for a parked stream is not the person's: the edit's turn sets it aside.
      const [active] = await tx
        .select({ id: executions.id })
        .from(executions)
        .where(
          and(
            eq(executions.agentId, agent.id),
            inArray(executions.status, [...ACTIVE_EXECUTION_STATUSES]),
            notHeldForParkedStream()
          )
        )
        .limit(1)
      if (active) throw new MessageEditError('agent_busy', 'The agent started another turn, so the edit was not saved.')

      const editOf = {
        messageId: row.id,
        ...(target.sessionEntryId ? { sessionEntryId: target.sessionEntryId } : {}),
        executionId: target.editOfExecutionId ?? target.executionId,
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
          // Editing a person's own chat message is a person chatting: it may start on a parked stream.
          personChat: true,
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
            // The new turn's opening row is pending and unclaimed: idx_messages_pending_uninjected.
            eq(messages.pending, true),
            isNull(messages.injectedAt),
            sql`(${messages.metadata}->>'executionId') = ${execution.id}`
          )
        )
        .limit(1)
      if (!edited) throw new Error(`Edited message for execution ${execution.id} was not recorded`)
      const edit = (edited.metadata as MessageMetadata | null)?.editOf
      if (edit?.messageId !== row.id)
        // An accepted retry of an earlier edit with this client ID: report it, change nothing.
        throw new MessageEditError('not_editable', 'This client ID was already used for a different message.')

      const prefix = target.replyPrefix
      const replacement = JSON.stringify({ replacedAt: new Date().toISOString(), replacedByMessageId: edited.id })
      const replaced = await tx
        .update(messages)
        .set({
          metadata: sql<MessageMetadata>`(${jsonbObjectRecovered(messages.metadata)} - 'editInProgress') || ${replacement}::jsonb`,
          // A message stopped before delivery is still pending: taking it out of the queue is what
          // keeps the original from ever reaching the agent. Delivered rows are not pending already.
          pending: false,
        })
        .where(
          and(
            eq(messages.agentId, agent.id),
            notReplaced,
            // Bounds the scan to the message and what came after it, whatever index is used.
            gte(messages.createdAt, new Date(row.createdAt)),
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
    throw stopped ? stoppedEditError(error) : error
  }
}

const REPLY_STOPPED = 'The reply was stopped, but the edit was not saved.'

/**
 * A failure after the reply was stopped says so. Refusals decided up front can still happen here when
 * something changed while the reply stopped (the work was paused, an attachment was deleted, the client
 * ID was used meanwhile): they become edit refusals that name the stop.
 */
function stoppedEditError(error: unknown): Error {
  if (error instanceof MessageEditError)
    return error.code === 'stop_timeout' ? error : new MessageEditError(error.code, `${REPLY_STOPPED} ${error.message}`)
  if (error instanceof AttachmentsTooLargeError)
    return new MessageEditError('not_editable', `${REPLY_STOPPED} ${error.message}`)
  if (error instanceof InvalidAttachmentError)
    return new MessageEditError('not_editable', `${REPLY_STOPPED} An attachment is no longer available.`)
  if (
    error instanceof ChatIdempotencyConflictError ||
    error instanceof AgentTargetUnavailableError ||
    error instanceof WorkStreamPausedError
  )
    return new MessageEditError('not_editable', `${REPLY_STOPPED} ${error.message}`)
  return new Error(`${REPLY_STOPPED} ${publicErrorMessage(error)}`, { cause: error })
}
