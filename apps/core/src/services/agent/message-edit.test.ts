import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { and, eq, inArray } from 'drizzle-orm'
import { messageSortAt, type MessageMetadata } from '@ficus/shared'
import { db } from '../../db'
import {
  agents,
  agentTypes,
  chatSendReceipts,
  executionAdmissionReservations,
  executions,
  images,
  messages,
  squads,
  users,
  workStreams,
} from '../../db/schema'
import { Agent, AgentTargetUnavailableError } from '../../entities/Agent'
import { AgentType } from '../../entities/AgentType'
import { Image } from '../../entities/Image'
import { Execution } from '../../entities/Execution'
import { InvalidAttachmentError } from '../attachments/agent-scope'
import { ChatIdempotencyConflictError } from '../chat/consultant-idempotency'
import { WorkStreamPausedError } from '../work-streams/pause'
import { withChatQueueState } from '../chat/queued-messages'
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

/**
 * Stand in for the runner's stop signal: mark the turn stopping, then record the request. `stopped`
 * resolves only after the status change has committed, so a test that awaits it never reads the
 * turn before the edit's stop has landed.
 */
function interceptStop(): { requests: unknown[]; stopped: Promise<void>; restore: () => void } {
  const requests: unknown[] = []
  let signal!: () => void
  const stopped = new Promise<void>((resolve) => (signal = resolve))
  const spy = spyOn(Execution.prototype, 'requestStopWithSignal').mockImplementation(async function (
    this: Execution,
    options?: unknown
  ) {
    await this.update({ status: 'stopping' })
    requests.push(options)
    signal()
    return true
  })
  return { requests, stopped, restore: () => spy.mockRestore() }
}

/**
 * Wait until the edit has stopped `execution` (the runner's real stop signal marks it stopping). The
 * edit claims the message before it stops the turn, so the claim is in place once this returns.
 */
async function untilStopping(execution: Execution): Promise<void> {
  for (const deadline = Date.now() + 5_000; Date.now() < deadline;) {
    if ((await Execution.find(execution.id))?.status === 'stopping') return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`execution ${execution.id} was never asked to stop`)
}

type EditInput = Parameters<typeof editLatestMessage>[2]

const edit = (messageId: string, content: string, extra: Partial<EditInput> = {}) =>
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

  it('stops a reply that is still running, the way the runner stops it, and answers the edited text', async () => {
    const latest = await deliveredTurn('original question')
    const stop = interceptStop()
    const pending = edit(latest.messageId, 'edited question')
    await stop.stopped
    stop.restore()
    await latest.execution.reload()
    expect(latest.execution.status).toBe('stopping')
    // Queued interrupts are taken back first, so the stop does not deliver them into the old turn.
    expect(stop.requests).toEqual([{ releaseQueuedInterrupts: true }])
    // The runner's stop handler: the interrupt notice, keyed to the reply it cut off, then settle.
    const notice = await agent.recordMessage({
      role: 'assistant',
      content: '[System] Agent was interrupted.',
      metadata: { systemMessageKey: `interrupted:${latest.group}` },
    })
    await latest.execution.stop()

    const result = await pending
    expect(result.executionId).not.toBe(latest.execution.id)
    expect(result.replacedMessageIds).toContain(notice.id)
    expect(await historyIds()).toEqual([result.message.id])
  })

  it('refuses before stopping anything when another turn is active', async () => {
    const latest = await finished(await deliveredTurn('question'))
    // A scheduled or continued turn with no message of its own.
    const other = await agent.queueExecution({})
    expect(await refusal(edit(latest.messageId, 'edited'))).toBe('agent_busy')
    await other.reload()
    expect(other.status).toBe('queued')
    expect((await row(latest.messageId)).metadata.editInProgress).toBeUndefined()
  })

  it("refuses a message delivered in one batch with another person's message", async () => {
    // Bob's message opened a turn; Alice's arrived before it started, so the turn's opening claim
    // delivered both in one session entry. Rewinding past it would drop Bob's message too.
    const execution = await agent.queueExecution({
      message: 'bob asks',
      metadata: { source: 'user_chat', sender: bob, deliveryMode: 'steer' },
    })
    const alices = await agent.recordMessage({
      role: 'human',
      content: 'alice adds',
      pending: true,
      metadata: { source: 'user_chat', sender: alice, deliveryMode: 'steer', executionId: execution.id },
    })
    await execution.start()
    const owner = { generation: crypto.randomUUID(), executionId: execution.id }
    const claimed = await agent.claimInitialPendingMessagesForSessionDelivery(owner)
    expect(claimed).toHaveLength(2)
    await agent.confirmSessionDelivery(claimed[0]!.metadata!.sessionDelivery!.id, owner, 'shared-entry', {
      executionId: execution.id,
      streamGroupId: sessionDeliveryStreamGroup(execution.id, 'shared-entry'),
    })
    await execution.stop()
    expect((await row(alices.id)).metadata.sessionEntryId).toBe('shared-entry')
    expect(await refusal(edit(alices.id, 'alice changes her mind'))).toBe('not_editable')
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
    await untilStopping(latest.execution)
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
    // Chat shows them in the order the agent received them: the edited message first.
    const owner = { generation: claimed[0]!.metadata!.sessionDelivery!.generation, executionId: result.executionId }
    await agent.confirmSessionDelivery(claimed[0]!.metadata!.sessionDelivery!.id, owner, 'edit-entry', {
      executionId: result.executionId,
      streamGroupId: sessionDeliveryStreamGroup(result.executionId, 'edit-entry'),
    })
    const delivered = await Promise.all(claimed.map((message) => row(message.id)))
    const chatOrder = delivered
      .map((message) => ({ content: message.content, at: messageSortAt(message) }))
      .sort((a, b) => a.at - b.at)
    expect(chatOrder.map((message) => message.content)).toEqual(['edited question', 'queued interrupt'])
    // The interrupt that joined the edit's delivery shares its session entry, so the edit is final.
    expect(await refusal(edit(result.message.id, 'edited again'))).toBe('not_editable')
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
    await untilStopping(latest.execution)
    expect(await refusal(edit(latest.messageId, 'second edit'))).toBe('edit_in_progress')
    await latest.execution.stop()
    await first
    expect(await refusal(edit(latest.messageId, 'third edit'))).toBe('not_editable')
  })

  it('tells someone else that the message is not theirs, not that an edit is under way', async () => {
    const latest = await deliveredTurn('question')
    const first = edit(latest.messageId, 'first edit')
    await untilStopping(latest.execution)
    expect(
      await refusal(
        editLatestMessage(agent, latest.messageId, { userId: bob.userId, senderName: bob.name, content: 'x' })
      )
    ).toBe('not_sender')
    await latest.execution.stop()
    await first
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
    // The same client ID with different text is a conflict, not a replay.
    await expect(edit(latest.messageId, 'something else', { clientId: 'edit-retry' })).rejects.toBeInstanceOf(
      ChatIdempotencyConflictError
    )
  })

  it('answers a retry of an edit of an old message with everything it replaced', async () => {
    const latest = await finished(await deliveredTurn('question'))
    const first = await edit(latest.messageId, 'edited', { clientId: 'edit-old' })
    // The original and its reply were written two days before the edit.
    await db
      .update(messages)
      .set({ createdAt: new Date(Date.now() - 2 * 24 * 60 * 60_000) })
      .where(inArray(messages.id, [latest.messageId, ...latest.replyIds]))
    const retry = await edit(latest.messageId, 'edited', { clientId: 'edit-old' })
    expect(retry.replacedMessageIds.sort()).toEqual([latest.messageId, ...latest.replyIds].sort())
    expect(retry.replacedMessageIds.sort()).toEqual(first.replacedMessageIds.sort())
    expect(retry.replacedStreamGroupIds).toContain(latest.group)
  })

  describe('refuses before stopping the reply', () => {
    // A short settle window: an edit that stopped the reply first would end in stop_timeout instead.
    const editRunning = (messageId: string, content: string, extra: Partial<EditInput> = {}) =>
      editLatestMessage(
        agent,
        messageId,
        { userId: alice.userId, senderName: alice.name, content, ...extra },
        { settleTimeoutMs: 200, pollMs: 10 }
      )

    async function expectUntouched(turn: { execution: Execution; messageId: string }) {
      await turn.execution.reload()
      expect(turn.execution.status).toBe('running')
      const original = await row(turn.messageId)
      expect(original.metadata.editInProgress).toBeUndefined()
      expect(original.metadata.replacedAt).toBeUndefined()
    }

    it('a file attachment that does not exist', async () => {
      const latest = await deliveredTurn('question')
      const reference = `@/private/chat-attachments/${crypto.randomUUID()}/notes.txt`
      await expect(editRunning(latest.messageId, `see ${reference}`)).rejects.toBeInstanceOf(InvalidAttachmentError)
      await expectUntouched(latest)
    })

    it('an image the person may not attach', async () => {
      const latest = await deliveredTurn('question')
      await expect(editRunning(latest.messageId, 'edited', { imageIds: [crypto.randomUUID()] })).rejects.toBeInstanceOf(
        InvalidAttachmentError
      )
      await expectUntouched(latest)
    })

    it('a client ID already used for another message', async () => {
      const latest = await deliveredTurn('question')
      const queued = await agent.sendMessage('queued interrupt', {
        metadata: { source: 'user_chat', sender: alice, clientId: 'used-client-id' },
      })
      expect(queued.queued).toBe(true)
      // Different text under that client ID is a conflict; the same text would replay the other message.
      await expect(editRunning(latest.messageId, 'edited', { clientId: 'used-client-id' })).rejects.toBeInstanceOf(
        ChatIdempotencyConflictError
      )
      expect(await refusal(editRunning(latest.messageId, 'queued interrupt', { clientId: 'used-client-id' }))).toBe(
        'not_editable'
      )
      await expectUntouched(latest)
    })

    it('a dormant agent, with a refusal that says how to wake it, and does not wake it', async () => {
      const latest = await deliveredTurn('question')
      await db.update(agents).set({ status: 'dormant', dormantAt: new Date() }).where(eq(agents.id, agent.id))
      const error = await editRunning(latest.messageId, 'edited').then(
        () => null,
        (caught: unknown) => caught
      )
      expect(error).toBeInstanceOf(MessageEditError)
      expect((error as MessageEditError).code).toBe('agent_dormant')
      expect((error as MessageEditError).status).toBe(409)
      expect((error as MessageEditError).message).toBe(
        "This agent is dormant, so its messages can't be edited. Send a new message to wake it."
      )
      await expectUntouched(latest)
      const [lifecycle] = await db.select({ status: agents.status }).from(agents).where(eq(agents.id, agent.id))
      expect(lifecycle!.status).toBe('dormant')
      // No new turn was queued for the edited text.
      const turns = await db.select({ id: executions.id }).from(executions).where(eq(executions.agentId, agent.id))
      expect(turns.map((turn) => turn.id)).toEqual([latest.execution.id])
    })

    it('an agent that is going dormant', async () => {
      const latest = await deliveredTurn('question')
      await db.update(agents).set({ pendingDormancyAt: new Date() }).where(eq(agents.id, agent.id))
      await expect(editRunning(latest.messageId, 'edited')).rejects.toBeInstanceOf(AgentTargetUnavailableError)
      await expectUntouched(latest)
    })

    it('a paused work stream', async () => {
      const latest = await deliveredTurn('question')
      const [squad] = await db
        .insert(squads)
        .values({ name: `edit-${agent.id}`, purpose: 'Message edit' })
        .returning()
      try {
        await db.insert(workStreams).values({
          squadId: squad!.id,
          title: 'Paused work',
          status: 'active',
          assigneeAgentId: agent.id,
          pause: {
            id: crypto.randomUUID(),
            pausedAt: new Date().toISOString(),
            reason: null,
            parkAt: null,
            agentIds: [agent.id],
          },
        })
        await expect(editRunning(latest.messageId, 'edited')).rejects.toBeInstanceOf(WorkStreamPausedError)
        await expectUntouched(latest)
      } finally {
        await db.delete(workStreams).where(eq(workStreams.squadId, squad!.id))
        await db.delete(squads).where(eq(squads.id, squad!.id))
      }
    })
  })

  it('says the reply was stopped when the edit fails after stopping it', async () => {
    const latest = await deliveredTurn('question')
    const stop = interceptStop()
    const pending = edit(latest.messageId, 'edited')
    await stop.stopped
    stop.restore()
    // While the reply stops, the agent starts going dormant, so the new turn cannot be accepted.
    await db.update(agents).set({ pendingDormancyAt: new Date() }).where(eq(agents.id, agent.id))
    await latest.execution.stop()

    const error = await pending.then(
      () => null,
      (caught: unknown) => caught
    )
    expect(error).toBeInstanceOf(MessageEditError)
    expect((error as MessageEditError).code).toBe('not_editable')
    expect((error as MessageEditError).message).toStartWith('The reply was stopped, but the edit was not saved.')
    const original = await row(latest.messageId)
    expect(original.metadata.editInProgress).toBeUndefined()
    expect(original.metadata.replacedAt).toBeUndefined()
  })

  it('edits without waiting when the reply finishes between the read and the stop request', async () => {
    const latest = await deliveredTurn('question')
    const requestStop = Execution.prototype.requestStopWithSignal
    const spy = spyOn(Execution.prototype, 'requestStopWithSignal').mockImplementation(async function (
      this: Execution,
      options?: { releaseQueuedInterrupts?: boolean }
    ) {
      // The runner settles the turn after the edit read it as running, before the stop lands.
      await (await Execution.mustFind(this.id)).stop()
      return requestStop.call(this, options)
    })
    try {
      // A short settle window: a stop that moved the finished turn back to stopping would time out.
      const result = await editLatestMessage(
        agent,
        latest.messageId,
        { userId: alice.userId, senderName: alice.name, content: 'edited' },
        { settleTimeoutMs: 40, pollMs: 10 }
      )
      expect(result.message.content).toBe('edited')
    } finally {
      spy.mockRestore()
    }
    await latest.execution.reload()
    expect(latest.execution.status).toBe('stopped')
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

  describe('after Stop', () => {
    /** A turn opened by `text` that has not delivered it yet: queued, or started but not past its claim. */
    async function undeliveredTurn(text: string, options: { start?: boolean; imageIds?: string[] } = {}) {
      const execution = await agent.queueExecution({
        message: text,
        imageIds: options.imageIds,
        attachmentActorUserId: alice.userId,
        metadata: { source: 'user_chat', sender: alice, deliveryMode: 'steer' },
      })
      if (options.start) await execution.start()
      const [opening] = await db
        .select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.agentId, agent.id), eq(messages.role, 'human'), eq(messages.content, text)))
      return { execution, messageId: opening!.id }
    }

    /** What the runner's stop handler records: the interrupt notice, keyed to the group it was writing. */
    const interruptNotice = (group: string) =>
      agent.recordMessage({
        role: 'assistant',
        content: '[System] Agent was interrupted.',
        metadata: { systemMessageKey: `interrupted:${group}` },
      })

    /** The new turn's opening claim: what the agent receives. */
    const delivered = async (executionId: string) =>
      (await agent.claimInitialPendingMessagesForSessionDelivery({ generation: crypto.randomUUID(), executionId })).map(
        (message) => message.content
      )

    it('edits a message stopped while its turn was still queued, and the agent receives only the edited text', async () => {
      const earlier = await finished(await deliveredTurn('earlier question'))
      const stopped = await undeliveredTurn('typo question')
      // A queued turn is stopped directly: no runner, no notice, and the message stays pending.
      expect(await stopped.execution.requestStopWithSignal()).toBe(true)
      expect((await row(stopped.messageId)).pending).toBe(true)

      const result = await edit(stopped.messageId, 'fixed question', { clientId: 'edit-stopped' })

      expect(result.message.metadata?.editOf).toEqual({
        messageId: stopped.messageId,
        executionId: stopped.execution.id,
      })
      expect(result.replacedMessageIds).toEqual([stopped.messageId])
      // The original leaves the queue, so it can never be delivered.
      const original = await row(stopped.messageId)
      expect(original.pending).toBe(false)
      expect(original.metadata.replacedByMessageId).toBe(result.message.id)
      expect(await historyIds()).toEqual([earlier.messageId, ...earlier.replyIds, result.message.id])
      expect(await delivered(result.executionId)).toEqual(['fixed question'])
      // A retry reports the accepted edit.
      expect((await edit(stopped.messageId, 'fixed question', { clientId: 'edit-stopped' })).message.id).toBe(
        result.message.id
      )
    })

    it('edits a message stopped after its turn started but before the claim, and replaces the notice', async () => {
      const stopped = await undeliveredTurn('typo question', { start: true })
      // handleStop before any user entry: the notice carries the runner's own group for this execution.
      const notice = await interruptNotice(`${stopped.execution.id}:${crypto.randomUUID()}:1`)
      await stopped.execution.stop()

      const result = await edit(stopped.messageId, 'fixed question')

      expect(result.replacedMessageIds.sort()).toEqual([stopped.messageId, notice.id].sort())
      expect(await historyIds()).toEqual([result.message.id])
      expect(await delivered(result.executionId)).toEqual(['fixed question'])
    })

    it('edits a message whose claim the stop released before it reached the session', async () => {
      const stopped = await undeliveredTurn('typo question', { start: true })
      const owner = { generation: crypto.randomUUID(), executionId: stopped.execution.id }
      expect(await agent.claimInitialPendingMessagesForSessionDelivery(owner)).toHaveLength(1)
      // Claimed but not in the session yet: while the claim stands, nobody can be sure it was not delivered.
      await interruptNotice(`${stopped.execution.id}:${crypto.randomUUID()}:1`)
      await stopped.execution.stop()
      expect(await refusal(edit(stopped.messageId, 'fixed question'))).toBe('not_editable')
      // The stopping runner finds no session entry for it and releases the claim.
      expect(await agent.reconcileSessionDeliveries([], owner.generation)).toEqual([])
      expect((await row(stopped.messageId)).injectedAt).toBeNull()

      const result = await edit(stopped.messageId, 'fixed question')
      expect(await delivered(result.executionId)).toEqual(['fixed question'])
    })

    it('edits a message that reached the session only as the stop settled', async () => {
      const stopped = await undeliveredTurn('typo question', { start: true })
      const owner = { generation: crypto.randomUUID(), executionId: stopped.execution.id }
      const [claimed] = await agent.claimInitialPendingMessagesForSessionDelivery(owner)
      // The session file holds the entry, but the runner never recorded it: the stop acknowledges it.
      const recovered = await agent.reconcileSessionDeliveries(
        [
          {
            type: 'message',
            id: 'late-entry',
            deliveryId: claimed!.metadata!.sessionDelivery!.id,
            message: { role: 'user' },
          },
        ],
        owner.generation
      )
      expect(recovered.map((message) => [message.id, message.metadata?.sessionEntryId])).toEqual([
        [stopped.messageId, 'late-entry'],
      ])
      // The runner keys its notice to that entry (see the runner's stop test).
      const notice = await interruptNotice(sessionDeliveryStreamGroup(stopped.execution.id, 'late-entry'))
      await stopped.execution.stop()

      const result = await edit(stopped.messageId, 'fixed question')
      expect(result.message.metadata?.editOf?.sessionEntryId).toBe('late-entry')
      expect(result.replacedMessageIds.sort()).toEqual([stopped.messageId, notice.id].sort())
    })

    it('still refuses a delivered message when a notice from another run follows it', async () => {
      const latest = await deliveredTurn('question')
      // A notice that names this execution but not this message's entry: another run of the turn.
      await interruptNotice(`${latest.execution.id}:${crypto.randomUUID()}:1`)
      await latest.execution.stop()
      expect(await refusal(edit(latest.messageId, 'nope'))).toBe('not_editable')
    })

    it('refuses a stopped message when a notice from another turn follows it', async () => {
      const stopped = await undeliveredTurn('typo question')
      await stopped.execution.requestStopWithSignal()
      await interruptNotice(`${crypto.randomUUID()}:${crypto.randomUUID()}:1`)
      expect(await refusal(edit(stopped.messageId, 'nope'))).toBe('not_editable')
    })

    it('keeps queued interrupts in place, and refuses editing them', async () => {
      const stopped = await undeliveredTurn('typo question', { start: true })
      const interrupt = await agent.sendMessage('queued interrupt', {
        metadata: { source: 'user_chat', sender: alice },
        deliveryMode: 'steer',
      })
      expect(interrupt.queued).toBe(true)
      await interruptNotice(`${stopped.execution.id}:${crypto.randomUUID()}:1`)
      await stopped.execution.stop()
      const interruptRow = (await agent.listPendingHumanMessages()).find((m) => m.content === 'queued interrupt')!
      // Only the turn's opening message is editable; an interrupt is ordinary queued input.
      expect(await refusal(edit(interruptRow.id, 'nope'))).toBe('not_editable')

      const result = await edit(stopped.messageId, 'fixed question')
      expect((await row(interruptRow.id)).pending).toBe(true)
      expect(await delivered(result.executionId)).toEqual(['fixed question', 'queued interrupt'])
    })

    it('refuses a stopped message when older queued input would reach the agent first', async () => {
      const first = await undeliveredTurn('first')
      await first.execution.requestStopWithSignal()
      const second = await undeliveredTurn('second')
      await second.execution.requestStopWithSignal()
      // The second turn's claim would carry both: rewriting the later one would reorder them.
      expect(await refusal(edit(second.messageId, 'nope'))).toBe('not_editable')
      // And the first is no longer the latest message.
      expect(await refusal(edit(first.messageId, 'nope'))).toBe('not_editable')
    })

    it('refuses the delivered message before one that Stop held back', async () => {
      const older = await finished(await deliveredTurn('older question'))
      const stopped = await undeliveredTurn('typo question')
      await stopped.execution.requestStopWithSignal()
      expect(await refusal(edit(older.messageId, 'nope'))).toBe('not_editable')
      expect((await edit(stopped.messageId, 'fixed question')).message.content).toBe('fixed question')
    })

    it('carries the rewind of an edit that Stop held back into the next edit', async () => {
      // Fix a typo, stop before the edit runs, fix it again.
      const original = await finished(await deliveredTurn('typo question'))
      const firstEdit = await edit(original.messageId, 'fixed question')
      const firstTurn = await Execution.find(firstEdit.executionId)
      expect(await firstTurn!.requestStopWithSignal()).toBe(true)

      const secondEdit = await edit(firstEdit.message.id, 'fixed question, again')

      // The session never left the original turn, so the second edit still rewinds past it.
      expect(secondEdit.message.metadata?.editOf).toEqual({
        messageId: firstEdit.message.id,
        sessionEntryId: original.entryId,
        executionId: original.execution.id,
      })
      expect(secondEdit.replacedMessageIds).toEqual([firstEdit.message.id])
      expect(await historyIds()).toEqual([secondEdit.message.id])
      const claimed = await agent.claimInitialPendingMessagesForSessionDelivery({
        generation: crypto.randomUUID(),
        executionId: secondEdit.executionId,
      })
      expect(claimed.map((message) => [message.content, message.metadata?.editOf?.sessionEntryId])).toEqual([
        ['fixed question, again', original.entryId],
      ])
    })

    it('never takes input queued into a turn without a message of its own for its opening message', async () => {
      const earlier = await finished(await deliveredTurn('earlier question'))
      // A continuation: no message, but it works and writes output.
      const continuation = await agent.queueExecution({})
      await continuation.start()
      const before = await agent.recordMessage({
        role: 'assistant',
        content: 'continuing',
        metadata: { executionId: continuation.id, streamGroupId: `${continuation.id}:run:1` },
      })
      const interrupt = await agent.sendMessage('queued interrupt', {
        metadata: { source: 'user_chat', sender: alice },
        deliveryMode: 'steer',
      })
      expect(interrupt.queued).toBe(true)
      const after = await agent.recordMessage({
        role: 'assistant',
        content: 'still continuing',
        metadata: { executionId: continuation.id, streamGroupId: `${continuation.id}:run:1` },
      })
      await interruptNotice(`${continuation.id}:run:1`)
      await continuation.stop()
      const interruptRow = (await agent.listPendingHumanMessages()).find((m) => m.content === 'queued interrupt')!

      expect(await refusal(edit(interruptRow.id, 'nope'))).toBe('not_editable')
      // Nothing it wrote was hidden, and the chat does not mark the interrupt as held back.
      for (const id of [before.id, after.id]) expect((await row(id)).metadata.replacedAt).toBeUndefined()
      const [shown] = await withChatQueueState(agent.id, [interruptRow])
      expect(shown!.queued).toBe(true)
      expect(shown!.heldBack).toBeUndefined()
      // The older delivered message stays refused: the continuation's output followed it.
      expect(await refusal(edit(earlier.messageId, 'nope'))).toBe('not_editable')
    })

    it('marks a held-back opening message on chat reads, and whether queued input is ahead of it', async () => {
      const first = await undeliveredTurn('first')
      await first.execution.requestStopWithSignal()
      const second = await undeliveredTurn('second')
      await second.execution.requestStopWithSignal()
      const shown = await withChatQueueState(agent.id, (await agent.listMessages()).messages)
      expect(shown.map((message) => [message.content, message.queued, message.heldBack])).toEqual([
        ['first', true, { queuedBefore: false }],
        ['second', true, { queuedBefore: true }],
      ])
    })

    it('refuses a message whose turn is still active', async () => {
      const turn = await undeliveredTurn('typo question', { start: true })
      expect(await refusal(edit(turn.messageId, 'nope'))).toBe('not_editable')
      await turn.execution.stop()
    })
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
