/**
 * Editing the latest message, shared by web and mobile: which message may be edited, how replaced
 * rows are recognized, and the composer's edit state.
 *
 * The server is the authority (`POST /api/agents/:id/messages/:messageId/edit` refuses anything
 * else); these helpers decide only where the edit control is shown.
 */
import {
  isLiveAgentStatus,
  messageSortAt,
  type AgentStatus,
  type Message,
  type MessageEditRequest,
} from '@ficus/shared'
import type { RenderItem } from './types'

/** Whether an edit replaced `message`. Replaced rows stay stored but are hidden from chat history. */
export function isReplacedMessage(message: Pick<Message, 'metadata'>): boolean {
  return Boolean(message.metadata?.replacedAt)
}

/** The response groups of the turn `message` opened: `<execution>:session:<entry>:<n>`. */
function replyGroupPrefix(message: Pick<Message, 'metadata'>): string | null {
  const executionId = message.metadata?.executionId
  const entryId = message.metadata?.sessionEntryId
  return executionId && entryId ? `${executionId}:session:${entryId}:` : null
}

/** Notices the runner keys to the reply group they belong to: a compaction, or the stop notice. */
const REPLY_NOTICE_KINDS = ['compaction', 'interrupted']

function inReply(message: Pick<Message, 'metadata'>, prefix: string): boolean {
  const key = message.metadata?.systemMessageKey
  return Boolean(
    message.metadata?.streamGroupId?.startsWith(prefix) ||
    (key && REPLY_NOTICE_KINDS.some((kind) => key.startsWith(`${kind}:${prefix}`)))
  )
}

function sentAt(message: Pick<Message, 'createdAt'>): number {
  return new Date(message.createdAt).getTime()
}

/**
 * Whether `message` is one Stop held back before it reached the agent: the server marks the opening
 * message of a turn that ended without delivering it (`heldBack`). Input queued into a turn never is.
 */
function stoppedBeforeDelivery(message: Message): boolean {
  return message.pending && Boolean(message.heldBack)
}

/** Input claimed for delivery but not confirmed: it may already be in the agent's session. */
function claimedInput(messages: readonly Message[], except: string): boolean {
  return messages.some(
    (message) => message.id !== except && message.role === 'human' && message.pending && Boolean(message.injectedAt)
  )
}

/**
 * The ID of the message `userId` may edit in this conversation, or null.
 *
 * Nothing is editable until the agent's status is known, or while the agent is dormant or terminated:
 * the server refuses an edit then (a new message wakes a dormant agent; an edit does not).
 *
 * Editable is the latest message the agent has received (queued messages do not count), when the
 * user sent it in this chat, it reached the agent on its own (not in one delivery with other
 * messages), and nothing but the agent's own reply followed it: no other person's message, inbox or
 * monitor delivery, or system notice. `messages` is the loaded history in any order; replaced rows
 * are ignored. Mirrors the server's rules, which decide.
 *
 * A message Stop cut off before it reached the agent stays queued, but it is still the latest message:
 * it is editable when no queued input comes before it and only its own turn's stop notice followed it,
 * and nothing older is editable instead.
 */
export function editableMessageId(
  messages: readonly Message[],
  userId: string | null | undefined,
  agentStatus: AgentStatus | null | undefined
): string | null {
  if (!userId || !agentStatus || !isLiveAgentStatus(agentStatus)) return null
  const visible = messages
    .filter((message) => !isReplacedMessage(message))
    // Chat order: delivered messages sort by when the agent received them.
    .sort((a, b) => messageSortAt(a) - messageSortAt(b))
  let latest: Message | undefined
  let stopped = false
  for (let index = visible.length - 1; index >= 0; index--) {
    const message = visible[index]!
    if (message.role !== 'human') continue
    if (message.queued) {
      // Held back by Stop: this is the latest message, whether or not it can be edited.
      if (stoppedBeforeDelivery(message)) {
        latest = message
        stopped = true
        break
      }
      // Queued input follows whatever is edited, so it does not block an edit.
      continue
    }
    // The opening message of a turn that has not reached the agent yet: nothing is editable until it does.
    if (message.pending) return null
    latest = message
    break
  }
  if (!latest) return null
  if (latest.metadata?.source !== 'user_chat' || latest.metadata.sender?.userId !== userId) return null
  // Like the server: nothing may be on its way into the session.
  if (claimedInput(visible, latest.id)) return null
  if (stopped) {
    // A claimed row may already be in the agent's session; the stopping run settles that.
    if (latest.injectedAt) return null
    // Queued input from before it (the server checks all of it, loaded or not) would reach the agent first.
    if (latest.heldBack?.queuedBefore) return null
    const sent = sentAt(latest)
    // Nothing of its turn reached the agent, so only that turn's own rows (the stop notice) may follow.
    const prefix = `${latest.metadata.executionId}:`
    const otherOutput = visible.some(
      (message) => message.role === 'assistant' && sentAt(message) > sent && !inReply(message, prefix)
    )
    return otherOutput ? null : latest.id
  }
  const consumedAt = latest.metadata.consumedAt
  if (!consumedAt) return null
  const prefix = replyGroupPrefix(latest)
  if (!prefix) return null
  const entry = latest.metadata.sessionEntryId
  const sharedEntry = visible.some(
    (message) => message.id !== latest.id && message.role === 'human' && message.metadata?.sessionEntryId === entry
  )
  if (sharedEntry) return null
  // Like the server: anything the agent wrote after it received the message that is not its reply.
  const after = Date.parse(consumedAt)
  const otherOutput = visible.some(
    (message) => message.role === 'assistant' && sentAt(message) > after && !inReply(message, prefix)
  )
  return otherOutput ? null : latest.id
}

/** The image IDs stored on a message, in order. */
export function messageImageIds(message: Pick<Message, 'metadata'>): string[] {
  const ids = message.metadata?.imageIds
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []
}

/** What the composer holds: text and attachments in the app's own attachment shape. */
export interface ComposerDraft<Attachment> {
  text: string
  attachments: Attachment[]
}

/**
 * The composer while it edits a message: which message, and the draft it held before, which
 * cancelling restores.
 */
export interface ComposerMessageEdit<Attachment> {
  messageId: string
  /** The original text, to tell whether anything changed. */
  originalText: string
  /** The original image IDs, to tell whether anything changed. */
  originalImageIds: string[]
  previousDraft: ComposerDraft<Attachment>
}

/**
 * Start editing `message`: the composer is filled with its text and its stored attachments (no
 * re-upload; `toAttachment` turns each stored image ID into the app's attachment shape) and keeps
 * the draft it held so cancel can put it back.
 */
export function beginComposerMessageEdit<Attachment>(
  current: ComposerDraft<Attachment>,
  message: Pick<Message, 'id' | 'content' | 'metadata'>,
  toAttachment: (imageId: string) => Attachment
): { edit: ComposerMessageEdit<Attachment>; draft: ComposerDraft<Attachment> } {
  const imageIds = messageImageIds(message)
  return {
    edit: {
      messageId: message.id,
      originalText: message.content,
      originalImageIds: imageIds,
      previousDraft: { text: current.text, attachments: [...current.attachments] },
    },
    draft: { text: message.content, attachments: imageIds.map(toAttachment) },
  }
}

/** Cancel the edit: the draft the composer held before it started. */
export function cancelComposerMessageEdit<Attachment>(
  edit: ComposerMessageEdit<Attachment>
): ComposerDraft<Attachment> {
  return { text: edit.previousDraft.text, attachments: [...edit.previousDraft.attachments] }
}

/** What the composer says after it left an edit because the message was gone. */
export const MESSAGE_EDIT_GONE_NOTICE =
  'The message you were editing is no longer there, so your earlier draft is back.'

/**
 * Whether the message `edit` changes is gone from the chat: cancelled or edited from another client,
 * or dropped by a refresh. Saving would only be refused then, so the composer leaves the edit, puts
 * the draft from before it back (`cancelComposerMessageEdit`) and says so (`MESSAGE_EDIT_GONE_NOTICE`).
 *
 * A message counts as shown as a delivered row (alone or merged into one) or as a queued row the
 * server has accepted. A held-back message that gets delivered moves from one to the other within
 * the same history, so it is never briefly gone. Callers skip this while the history is loading and
 * while their own save is in flight: a saved edit replaces the row before the save returns.
 */
export function composerMessageEditGone(
  edit: Pick<ComposerMessageEdit<unknown>, 'messageId'>,
  items: readonly RenderItem[]
): boolean {
  return !items.some((item) =>
    item.kind === 'persisted'
      ? item.message.id === edit.messageId || Boolean(item.mergedFrom?.some((row) => row.id === edit.messageId))
      : item.kind === 'pending' && item.messageId === edit.messageId
  )
}

/** Whether the edited text or image set differs from the original. */
export function composerMessageEditChanged(
  edit: Pick<ComposerMessageEdit<unknown>, 'originalText' | 'originalImageIds'>,
  text: string,
  imageIds: readonly string[]
): boolean {
  return (
    text.trim() !== edit.originalText.trim() ||
    imageIds.length !== edit.originalImageIds.length ||
    imageIds.some((id, index) => id !== edit.originalImageIds[index])
  )
}

/** The request body that saves the edit. `imageIds` is the full resulting set. */
export function composerMessageEditRequest(
  text: string,
  imageIds: readonly string[],
  clientId?: string
): MessageEditRequest {
  return {
    content: text,
    ...(imageIds.length ? { imageIds: [...imageIds] } : {}),
    ...(clientId ? { clientId } : {}),
  }
}
