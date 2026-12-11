import { and, eq, inArray } from 'drizzle-orm'
import { assistantConversationAgents, assistantTasks, db } from '../db'
import type { Identity } from './rbac/permissions'

/**
 * Inbox metadata the server sets on mail sent to an agent for a person through their Assistant: the
 * person asked, the conversation's own Assistant acted in its turn, or a delegate sent it while
 * working a task that Assistant handed it ({@link isAssistantTaskDelegate}). The inbox route refuses
 * the key from clients.
 */
export const ASSISTANT_FOR_PERSON_KEY = 'assistantForPerson'

/** The idempotency key the Assistant's message tool stores a plain message under. */
export const ASSISTANT_MESSAGE_KEY_PREFIX = 'assistant-message:'

/** Whether the caller is the person, the Assistant agent of this conversation, or a delegate working one of its tasks. */
export async function speaksForPerson(
  identity: Identity | undefined,
  conversation: { agentId: string | null }
): Promise<boolean> {
  if (identity?.type === 'user' || identity?.type === 'legacy') return true
  if (identity?.type !== 'agent') return false
  if (conversation.agentId !== null && identity.agentId === conversation.agentId) return true
  return isAssistantTaskDelegate(identity.agentId)
}

/** Task states in which a delegate is still working for the Assistant. */
const OPEN_TASK = ['working', 'waiting', 'needs-input'] as const

/**
 * Whether an agent is a delegate of a person's Assistant with work in hand: registered as a
 * conversation's delegate (a general worker or a squad consultant) and holding a task of that
 * conversation that has not ended. An agent the Assistant asked directly is not a delegate, and a
 * delegate whose task is over no longer counts.
 */
export async function isAssistantTaskDelegate(agentId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: assistantTasks.id })
    .from(assistantTasks)
    .innerJoin(
      assistantConversationAgents,
      and(
        eq(assistantConversationAgents.conversationId, assistantTasks.conversationId),
        eq(assistantConversationAgents.agentId, assistantTasks.agentId)
      )
    )
    .where(and(eq(assistantTasks.agentId, agentId), inArray(assistantTasks.status, [...OPEN_TASK])))
    .limit(1)
  return Boolean(row)
}

/**
 * Whether a request speaks for a person where a parked work stream is concerned: a signed-in person,
 * or a delegate working a task their Assistant handed it. Any other agent, and a system token, does not.
 */
export async function speaksAsPerson(identity: Identity | undefined | null): Promise<boolean> {
  if (identity?.type === 'user' || identity?.type === 'legacy') return true
  return identity?.type === 'agent' && !identity.monitorId && (await isAssistantTaskDelegate(identity.agentId))
}
