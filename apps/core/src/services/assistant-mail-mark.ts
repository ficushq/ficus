import type { Identity } from './rbac/permissions'

/**
 * Inbox metadata the server sets on mail an Assistant sends an agent for its person: the person
 * asked, or the conversation's own Assistant acted in its turn. A background delegate that reaches
 * the same routes with its token acts for itself, and its mail carries no mark. The inbox route
 * refuses the key from clients.
 */
export const ASSISTANT_FOR_PERSON_KEY = 'assistantForPerson'

/** The idempotency key the Assistant's message tool stores a plain message under. */
export const ASSISTANT_MESSAGE_KEY_PREFIX = 'assistant-message:'

/** Whether the caller is the person, or the Assistant agent of this conversation. */
export function speaksForPerson(identity: Identity | undefined, conversation: { agentId: string | null }): boolean {
  if (identity?.type === 'user' || identity?.type === 'legacy') return true
  return identity?.type === 'agent' && conversation.agentId !== null && identity.agentId === conversation.agentId
}
