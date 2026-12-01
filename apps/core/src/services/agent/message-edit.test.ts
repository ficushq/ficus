import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq, inArray } from 'drizzle-orm'
import type { MessageMetadata } from '@ficus/shared'
import { db } from '../../db'
import {
  agents,
  agentTypes,
  chatSendReceipts,
  executionAdmissionReservations,
  executions,
  images,
  messages,
  users,
} from '../../db/schema'
import { Agent } from '../../entities/Agent'
import { AgentType } from '../../entities/AgentType'
import { Image } from '../../entities/Image'
import type { Execution } from '../../entities/Execution'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { editLatestMessage, MessageEditError } from './message-edit'
import { sessionDeliveryStreamGroup } from './pending-delivery'

const alice = { userId: crypto.randomUUID(), name: 'Alice' }
const bob = { userId: crypto.randomUUID(), name: 'Bob' }

let typeId: string
let agent: Agent

beforeEach(async () => {
  typeId = `message-edit-${crypto.randomUUID()}`
  await AgentType.create({ id: typeId, name: 'Message edit', model: 'test:model', systemPrompt: 'test' })
  agent = await Agent.create({ agentTypeId: typeId })
})

afterEach(async () => {
  await db.delete(chatSendReceipts).where(eq(chatSendReceipts.agentId, agent.id))
  await db.delete(messages).where(eq(messages.agentId, agent.id))
  await db.delete(images).where(eq(images.uploadedByUserId, alice.userId))
  const ids = (await db.select({ id: executions.id }).from(executions).where(eq(executions.agentId, agent.id))).map(
    (row) => row.id
  )
  if (ids.length)
    await db.delete(executionAdmissionReservations).where(inArray(executionAdmissionReservations.executionId, ids))
  await db.delete(executions).where(eq(executions.agentId, agent.id))
  await db.delete(agents).where(eq(agents.agentTypeId, typeId))
  await db.delete(agentTypes).where(eq(agentTypes.id, typeId))
  await db.delete(users).where(eq(users.id, alice.userId))
})

/**
 * What the runner does for a turn: claim the opening message, acknowledge its session entry and
 * persist the reply in the delivery's response group. Leaves the execution running.
 */
async function deliveredTurn(
  text: string,
  sender = alice,
  options: { imageIds?: string[]; reply?: string } = {}
): Promise<{ execution: Execution; messageId: string; entryId: string; group: string; replyIds: string[] }> {
  const execution = await agent.queueExecution({
    message: text,
    imageIds: options.imageIds,
    attachmentActorUserId: sender.userId,
    metadata: { source: 'user_chat', sender, deliveryMode: 'steer' },
  })
  await execution.start()
  const owner = { generation: crypto.randomUUID(), executionId: execution.id }
  const [claimed] = await agent.claimInitialPendingMessagesForSessionDelivery(owner)
  const entryId = crypto.randomUUID().slice(0, 8)
  const group = sessionDeliveryStreamGroup(execution.id, entryId, 1)
  await agent.confirmSessionDelivery(claimed!.metadata!.sessionDelivery!.id, owner, entryId, {
    executionId: execution.id,
    streamGroupId: sessionDeliveryStreamGroup(execution.id, entryId),
  })
  const replyIds: string[] = []
  for (const content of [`thinking about ${text}`, options.reply ?? `answer to ${text}`]) {
    const reply = await agent.recordMessage({
      role: 'assistant',
      content,
      metadata: { executionId: execution.id, streamGroupId: group },
    })
    replyIds.push(reply.id)
  }
  return { execution, messageId: claimed!.id, entryId, group, replyIds }
}

async function finished<T extends { execution: Execution }>(turn: T): Promise<T> {
  await turn.execution.stop()
  return turn
}

async function row(id: string) {
  const [found] = await db.select().from(messages).where(eq(messages.id, id))
  return { ...found!, metadata: found!.metadata as MessageMetadata }
}

async function historyIds() {
  return (await agent.listMessages()).messages.map((message) => message.id)
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    if (error instanceof MessageEditError) return error.code
    throw error
  }
  throw new Error('expected the edit to be refused')
}

const edit = (messageId: string, content: string, extra: Partial<Parameters<typeof editLatestMessage>[2]> = {}) =>
  editLatestMessage(
    agent,
    messageId,
    { userId: alice.userId, senderName: alice.name, content, ...extra },
    { pollMs: 10 }
  )

describe('editLatestMessage', () => {
  it('replaces the latest message and its reply, and answers the edited text in a new turn', async () => {
    const first = await finished(await deliveredTurn('first question'))
    const latest = await finished(await deliveredTurn('original question'))

    const updated: string[] = []
    const unsubscribe = eventEmitter.on('message.updated', (data) => updated.push(data.messageId))
    const result = await edit(latest.messageId, 'edited question', { clientId: 'edit-1' })
    unsubscribe()

    expect(result.message.content).toBe('edited question')
    expect(result.message.metadata?.editOf).toEqual({
      messageId: latest.messageId,
      sessionEntryId: latest.entryId,
      executionId: latest.execution.id,
    })
    expect(result.message.metadata?.sender).toEqual(alice)
    expect(result.replacedMessageIds.sort()).toEqual([latest.messageId, ...latest.replyIds].sort())
    expect(result.replacedStreamGroupIds).toContain(latest.group)
    expect(updated.sort()).toEqual([latest.messageId, ...latest.replyIds].sort())

    // Kept in the database, marked replaced, hidden from history.
    const original = await row(latest.messageId)
    expect(original.metadata.replacedByMessageId).toBe(result.message.id)
    expect(original.metadata.editInProgress).toBeUndefined()
    expect((await row(latest.replyIds[1]!)).metadata.replacedAt).toBeString()
    expect(await historyIds()).toEqual([first.messageId, ...first.replyIds, result.message.id])
    expect((await agent.listMessages({ includeReplaced: true })).messages).toHaveLength(7)

    const next = await agent.getActiveExecution()
    expect(next?.id).toBe(result.executionId)
    expect(next?.status).toBe('queued')
  })

  it('stops a reply that is still running and answers the edited text', async () => {
    const latest = await deliveredTurn('original question')
    const pending = edit(latest.messageId, 'edited question')
    await new Promise((resolve) => setTimeout(resolve, 40))
    await latest.execution.reload()
    expect(latest.execution.status).toBe('stopping')
    // The worker settles the stop.
    await latest.execution.stop()

    const result = await pending
    expect(result.executionId).not.toBe(latest.execution.id)
    expect(await historyIds()).toEqual([result.message.id])
  })

  it('leaves queued messages in place and delivers them after the edited message', async () => {
    const latest = await deliveredTurn('original question')
    const steer = await agent.sendMessage('queued interrupt', {
      metadata: { source: 'user_chat', sender: alice },
      deliveryMode: 'steer',
    })
    const followUp = await agent.sendMessage('queued follow-up', {
      metadata: { source: 'user_chat', sender: alice },
      deliveryMode: 'follow-up',
    })
    expect(steer.queued && followUp.queued).toBe(true)
    const queuedBefore = await agent.listPendingHumanMessages()

    const pending = edit(latest.messageId, 'edited question')
    await new Promise((resolve) => setTimeout(resolve, 40))
    await latest.execution.stop()
    const result = await pending

    const queuedAfter = await agent.listPendingHumanMessages()
    for (const message of queuedBefore)
      expect(queuedAfter.find((candidate) => candidate.id === message.id)?.content).toBe(message.content)
    // The new turn opens with the edited message, then the interrupt that was waiting behind the original.
    const claimed = await agent.claimInitialPendingMessagesForSessionDelivery({
      generation: crypto.randomUUID(),
      executionId: result.executionId,
    })
    expect(claimed.map((message) => message.content)).toEqual(['edited question', 'queued interrupt'])
    expect((await agent.listPendingHumanMessages()).some((message) => message.content === 'queued follow-up')).toBe(
      true
    )
  })

  it('refuses older messages, queued messages and other senders', async () => {
    const older = await finished(await deliveredTurn('older question'))
    const latest = await deliveredTurn('latest question')
    await agent.sendMessage('still queued', { metadata: { source: 'user_chat', sender: alice } })
    const queued = (await agent.listPendingHumanMessages()).find((message) => message.content === 'still queued')!

    expect(await refusal(edit(older.messageId, 'nope'))).toBe('not_editable')
    expect(await refusal(edit(queued.id, 'nope'))).toBe('not_editable')
    expect(
      await refusal(
        editLatestMessage(agent, latest.messageId, { userId: bob.userId, senderName: bob.name, content: 'nope' })
      )
    ).toBe('not_sender')
    // Nothing changed and nothing was stopped.
    await latest.execution.reload()
    expect(latest.execution.status).toBe('running')
    expect((await row(latest.messageId)).metadata.editInProgress).toBeUndefined()
  })

  it('refuses a message followed by other input in the session', async () => {
    const latest = await finished(await deliveredTurn('question'))
    // An inbox delivery reached the agent after it.
    await db.insert(messages).values({
      agentId: agent.id,
      role: 'human',
      content: 'inbox delivery',
      pending: false,
      metadata: { source: 'inbox', consumedAt: new Date(Date.now() + 1000).toISOString() },
    })
    expect(await refusal(edit(latest.messageId, 'nope'))).toBe('not_editable')
  })

  it('refuses a message followed by a system notice outside its reply', async () => {
    const latest = await finished(await deliveredTurn('question'))
    await agent.recordMessage({
      role: 'assistant',
      content: '[System] Session history reset.',
      metadata: { isSystem: true },
    })
    expect(await refusal(edit(latest.messageId, 'nope'))).toBe('not_editable')
  })

  it('refuses a second edit while the first is being applied, and a replaced message', async () => {
    const latest = await deliveredTurn('question')
    const first = edit(latest.messageId, 'first edit')
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(await refusal(edit(latest.messageId, 'second edit'))).toBe('edit_in_progress')
    await latest.execution.stop()
    await first
    expect(await refusal(edit(latest.messageId, 'third edit'))).toBe('not_editable')
  })

  it('answers a retry of an accepted edit with the same result instead of refusing it', async () => {
    const latest = await finished(await deliveredTurn('question'))
    const first = await edit(latest.messageId, 'edited', { clientId: 'edit-retry' })
    const retry = await edit(latest.messageId, 'edited', { clientId: 'edit-retry' })
    expect(retry.message.id).toBe(first.message.id)
    expect(retry.executionId).toBe(first.executionId)
    expect(retry.replacedMessageIds.sort()).toEqual(first.replacedMessageIds.sort())
    expect((await agent.listMessages()).messages.map((message) => message.id)).toEqual([first.message.id])
    // A new client ID is a new edit of a replaced message.
    expect(await refusal(edit(latest.messageId, 'edited', { clientId: 'edit-new' }))).toBe('not_editable')
  })

  it('reports a reply that does not stop in time and changes nothing', async () => {
    const latest = await deliveredTurn('question')
    const result = editLatestMessage(
      agent,
      latest.messageId,
      { userId: alice.userId, senderName: alice.name, content: 'edited' },
      { settleTimeoutMs: 40, pollMs: 10 }
    )
    expect(await refusal(result)).toBe('stop_timeout')
    const original = await row(latest.messageId)
    expect(original.metadata.replacedAt).toBeUndefined()
    expect(original.metadata.editInProgress).toBeUndefined()
    await latest.execution.stop()
    // The person can try again once the reply has stopped.
    expect((await edit(latest.messageId, 'edited')).message.content).toBe('edited')
  })

  it('carries over kept images and adds new ones without re-uploading', async () => {
    await db
      .insert(users)
      .values({ id: alice.userId, email: `${alice.userId}@example.com` })
      .onConflictDoNothing()
    const png = { type: 'image' as const, mimeType: 'image/png', data: Buffer.from('fixture').toString('base64') }
    const [kept, dropped] = await Image.createMany([png, png], { uploadedByUserId: alice.userId })
    const latest = await finished(await deliveredTurn('look at these', alice, { imageIds: [kept!.id, dropped!.id] }))
    const [added] = await Image.createMany([png], { uploadedByUserId: alice.userId })

    const result = await edit(latest.messageId, 'look at this one', { imageIds: [kept!.id, added!.id] })
    expect(result.message.metadata?.imageIds).toEqual([kept!.id, added!.id])
    // The original keeps its attachments.
    expect((await row(latest.messageId)).metadata.imageIds).toEqual([kept!.id, dropped!.id])
  })
})
