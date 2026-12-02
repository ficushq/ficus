import { afterAll, expect, test } from 'bun:test'
import { randomUUID } from 'crypto'
import { inArray } from 'drizzle-orm'
import { assistantConversations, assistantTasks, db } from '../../db'
import { cleanupTestRbac, createTestUser } from '../../test-utils'
import { assistantTaskLabel, toAssistantActivityUpdate } from './read'

type Row = Parameters<typeof toAssistantActivityUpdate>[0]

function updateFrom(sender: Record<string, unknown> | undefined) {
  const at = new Date('2026-11-27T00:00:00Z')
  return toAssistantActivityUpdate({
    update: {
      messageId: 'm1',
      taskId: 't1',
      requestId: 'r1',
      sequence: 1,
      reportedStatus: null,
      processedAt: null,
      summarizedMessageId: null,
      seenAt: null,
      createdAt: at,
    } as unknown as Row['update'],
    message: { content: 'done', subject: null, metadata: sender ? { sender } : {} } as unknown as Row['message'],
  })
}

test('names an agent sender type first, by its configured type name', () => {
  expect(updateFrom({ agentTypeId: 'engineer', agentTypeName: 'Builder', name: 'Riley' }).senderName).toBe('Builder')
  expect(updateFrom({ agentTypeId: 'engineer', name: 'Riley' }).senderName).toBe('Engineer')
})

test('never adds a purpose recorded with the sender', () => {
  const update = updateFrom({
    agentTypeId: 'engineer',
    agentTypeName: 'Engineer',
    purpose: 'Secret project',
    name: 'R',
  })
  expect(update.senderName).toBe('Engineer')
})

test('falls back to the recorded name for a sender without a type', () => {
  expect(updateFrom({ name: 'noah' }).senderName).toBe('noah')
  expect(updateFrom(undefined).senderName).toBe('Agent')
})

const labelPrefix = `assistant-task-label-${randomUUID()}`
const labelConversations: string[] = []
afterAll(async () => {
  if (labelConversations.length)
    await db.delete(assistantConversations).where(inArray(assistantConversations.id, labelConversations))
  await cleanupTestRbac(labelPrefix)
})

test('a task label resolves only within its own conversation', async () => {
  const user = await createTestUser({ prefix: labelPrefix })
  const [own, other] = await db
    .insert(assistantConversations)
    .values([{ ownerUserId: user.id }, { ownerUserId: user.id }])
    .returning()
  labelConversations.push(own!.id, other!.id)
  const taskId = randomUUID()
  await db.insert(assistantTasks).values({
    id: taskId,
    conversationId: own!.id,
    currentRequestId: randomUUID(),
    kind: 'background',
    label: '  Refund order 4417 ',
    status: 'working',
  })

  expect(await assistantTaskLabel(own!.id, taskId)).toBe('Refund order 4417')
  // Another conversation's task never names this conversation's push.
  expect(await assistantTaskLabel(other!.id, taskId)).toBeNull()
  expect(await assistantTaskLabel(own!.id, randomUUID())).toBeNull()
})
