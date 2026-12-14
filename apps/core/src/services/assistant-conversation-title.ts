import { assistantInboxRecipientId } from '@ficus/shared'
import { and, eq } from 'drizzle-orm'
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

export function firstMessageTitle(row: Pick<Conversation, 'title' | 'titleSource'>, text: string) {
  const title = text.trim().slice(0, 120)
  if (!title || (row.titleSource !== 'untitled' && !(row.titleSource === null && row.title === 'New conversation')))
    return undefined
  // Keep legacy rows ineligible for automatic retitling even if they had no first message yet.
  return { title, titleSource: row.titleSource === null ? null : ('first-message' as const) }
}

export function publishAssistantTitleChange(conversationId: string) {
  eventEmitter.emit('assistant.activityChanged', {
    conversationId,
    recipientId: assistantInboxRecipientId(conversationId),
    titleChanged: true,
  })
}

/** First human turn via the regular chat engine, shared by text and transcribed speech. */
export async function recordAssistantMessageActivity(agentId: string, ownerId: string, text: string) {
  const changedId = await db.transaction(async (tx) => {
    const scope = and(eq(assistantConversations.agentId, agentId), eq(assistantConversations.ownerUserId, ownerId))
    const [row] = await tx
      .select({
        id: assistantConversations.id,
        title: assistantConversations.title,
        titleSource: assistantConversations.titleSource,
      })
      .from(assistantConversations)
      .where(scope)
      .for('update')
    if (!row) return
    const fallback = firstMessageTitle(row, text)
    await tx
      .update(assistantConversations)
      .set({ updatedAt: new Date(), ...fallback })
      .where(scope)
    if (fallback && fallback.title !== row.title) return row.id
  })
  if (changedId) publishAssistantTitleChange(changedId)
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
