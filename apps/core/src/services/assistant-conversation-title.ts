import { assistantInboxRecipientId } from '@ficus/shared'
import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { assistantConversations, db } from '../db'
import { eventEmitter } from '../lib/infra/event-emitter'

type Conversation = typeof assistantConversations.$inferSelect

/** The legacy title stays visible. Only a newly created, untitled chat can take an automatic topic. */
export function canSetAssistantTopic(conversation: Pick<Conversation, 'kind' | 'reviewWaitId' | 'titleSource'>) {
  return (
    conversation.kind === 'assistant' &&
    !conversation.reviewWaitId &&
    (conversation.titleSource === 'untitled' || conversation.titleSource === 'first-message')
  )
}

export function firstMessageTitle(row: Pick<Conversation, 'titleSource'>, text: string) {
  // The old default string could also have been a user-chosen title. Only recorded provenance can
  // identify an untitled conversation; keep saved legacy titles, including the literal default.
  if (row.titleSource !== 'untitled') return undefined
  const title = text.trim().slice(0, 120)
  return title ? { title, titleSource: 'first-message' as const } : undefined
}

export function publishAssistantTitleChange(conversationId: string) {
  eventEmitter.emit('assistant.activityChanged', {
    conversationId,
    recipientId: assistantInboxRecipientId(conversationId),
    titleChanged: true,
  })
}

/** Record a new owner message inside its acceptance transaction, never on a receipt replay. */
export async function recordAssistantMessageActivity(
  tx: Pick<typeof db, 'select' | 'update'>,
  agentId: string,
  ownerId: string,
  text: string
): Promise<string | undefined> {
  const scope = and(eq(assistantConversations.agentId, agentId), eq(assistantConversations.ownerUserId, ownerId))
  const [row] = await tx
    .select({
      id: assistantConversations.id,
      title: assistantConversations.title,
      titleSource: assistantConversations.titleSource,
    })
    .from(assistantConversations)
    .where(scope)
    .for('no key update')
  if (!row) return
  const fallback = firstMessageTitle(row, text)
  await tx
    .update(assistantConversations)
    .set({ updatedAt: sql`greatest(${assistantConversations.updatedAt}, clock_timestamp())`, ...fallback })
    .where(scope)
  if (fallback && fallback.title !== row.title) return row.id
}

const titleInput = z.strictObject({
  title: z
    .string()
    .max(80)
    .transform((value) => value.replace(/\s+/g, ' ').trim())
    .pipe(z.string().min(1)),
})

/** Recheck the owner and exact agent binding under the write lock; first successful topic wins. */
export async function setAssistantConversationTitle(
  binding: { conversationId: string; agentId: string; ownerId: string },
  input: unknown
) {
  const { title } = titleInput.parse(input)
  const result = await db.transaction(async (tx) => {
    const scope = and(
      eq(assistantConversations.id, binding.conversationId),
      eq(assistantConversations.ownerUserId, binding.ownerId),
      eq(assistantConversations.agentId, binding.agentId)
    )
    const [row] = await tx.select().from(assistantConversations).where(scope).for('update')
    if (!row) throw new Error('Conversation not found')
    if (!canSetAssistantTopic(row)) return { title: row.title, changed: false }
    await tx.update(assistantConversations).set({ title, titleSource: 'assistant' }).where(scope)
    return { title, changed: title !== row.title }
  })
  if (result.changed) publishAssistantTitleChange(binding.conversationId)
  return result
}
