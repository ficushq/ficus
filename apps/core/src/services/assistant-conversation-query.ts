import { sql } from 'drizzle-orm'
import { assistantConversations, assistantEntries, assistantTasks, messages } from '../db'

/**
 * Shared list/search visibility: editor sessions, a review's own conversation and unused bindings
 * are not recent chats.
 */
export function listedAssistantConversation() {
  return sql`${assistantConversations.kind} = 'assistant' AND ${assistantConversations.reviewWaitId} IS NULL AND (
    EXISTS (SELECT 1 FROM ${assistantEntries} WHERE ${assistantEntries.conversationId} = ${assistantConversations.id})
    OR EXISTS (SELECT 1 FROM ${messages} WHERE ${messages.agentId} = ${assistantConversations.agentId})
    OR EXISTS (SELECT 1 FROM ${assistantTasks} WHERE ${assistantTasks.conversationId} = ${assistantConversations.id})
  )`
}

/** The review a conversation is about, or null. */
export function reviewOfConversation(conversation: {
  reviewWorkStreamId: string | null
  reviewWaitId: string | null
}): { workStreamId: string; waitId: string } | null {
  return conversation.reviewWorkStreamId && conversation.reviewWaitId
    ? { workStreamId: conversation.reviewWorkStreamId, waitId: conversation.reviewWaitId }
    : null
}
