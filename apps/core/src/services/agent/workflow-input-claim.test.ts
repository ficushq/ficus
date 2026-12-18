import { afterEach, beforeEach, expect, it } from 'bun:test'
import { eq, inArray } from 'drizzle-orm'
import { agents, agentTypes, db, inbox, messages, squads, workStreams, workStreamWaits } from '../../db'
import { Agent } from '../../entities/Agent'
import { AgentType } from '../../entities/AgentType'
import { InboxMessage } from '../../entities/InboxMessage'
import { Squad } from '../../entities/Squad'
import { storedLegacyWorkStream } from '../../test-utils/stored-legacy-work-stream'
import { prepareInboxDelivery } from '../inbox/inboxDelivery'
import { notifyWorkStreamPersistentIdle } from '../squad/work-stream-notifications'
import { prepareWorkflowInputClaim } from './workflow-input-claim'

let typeId: string
let squadId: string
let manager: Agent
let worker: Agent

beforeEach(async () => {
  typeId = `held-batch-${crypto.randomUUID()}`
  await AgentType.create({
    id: typeId,
    name: 'Held batch test',
    model: 'anthropic:claude-sonnet-4-5',
    systemPrompt: 'Test',
  })
  const squad = await Squad.create({ name: typeId, purpose: typeId })
  squadId = squad.id
  manager = await Agent.create({ agentTypeId: typeId, name: 'Cascade' })
  worker = await Agent.create({ agentTypeId: typeId })
})

afterEach(async () => {
  const ids = [manager.id, worker.id]
  await db.delete(messages).where(inArray(messages.agentId, ids))
  await db.delete(inbox).where(inArray(inbox.recipientId, ids))
  await db.delete(workStreams).where(eq(workStreams.squadId, squadId))
  await db.delete(squads).where(eq(squads.id, squadId))
  await db.delete(agents).where(eq(agents.agentTypeId, typeId))
  await db.delete(agentTypes).where(eq(agentTypes.id, typeId))
})

async function ownedStream() {
  return storedLegacyWorkStream({
    squadId,
    title: `${typeId} owned stream`,
    ownerAgentId: manager.id,
    assigneeAgentId: worker.id,
    agentIds: [worker.id],
  })
}

async function reviewerNote() {
  const [row] = await db
    .insert(inbox)
    .values({
      recipientType: 'agent',
      recipientId: manager.id,
      senderType: 'agent',
      senderId: worker.id,
      subject: 'Stream approved, waiting on re-review',
      content: 'I approved the PR at the current head.',
    })
    .returning()
  return row!
}

/** Accept the inbox rows as one batch in the manager's conversation, as inbox delivery does. */
async function acceptBatch(ids: string[]) {
  const rows = await db.select().from(inbox).where(inArray(inbox.id, ids))
  const batch = ids.map((id) => new InboxMessage(rows.find((row) => row.id === id)!))
  const delivery = prepareInboxDelivery(batch, 'steer', 'steer', manager.agentTypeId)
  return manager.recordMessage({ role: 'human', content: delivery.prompt, pending: true, metadata: delivery.metadata })
}

const claim = () => db.transaction((tx) => prepareWorkflowInputClaim(tx, manager.id))
const readWaits = (workStreamId: string) =>
  db.select().from(workStreamWaits).where(eq(workStreamWaits.workStreamId, workStreamId))

it.each(['current', 'stored before the fix'] as const)(
  "an idle notice (%s) batched into the owner's inbox opens no hold on the stream",
  async (shape) => {
    const stream = await ownedStream()
    expect(
      await notifyWorkStreamPersistentIdle(stream, {
        generation: 1,
        normalExecutionId: crypto.randomUUID(),
        endedAt: new Date(),
      })
    ).toBe(true)
    const [idle] = await db.select().from(inbox).where(eq(inbox.recipientId, manager.id))
    expect(idle!.metadata).toMatchObject({ event: 'idle', source: 'work-stream-idle', workStreamId: stream.id })
    // Notices persisted by an earlier release carry the continuation delivery source.
    if (shape === 'stored before the fix')
      await db
        .update(inbox)
        .set({ metadata: { ...idle!.metadata, source: 'work-stream-continuation' } })
        .where(eq(inbox.id, idle!.id))
    const note = await reviewerNote()
    const batch = await acceptBatch([note.id, idle!.id])

    expect(await claim()).toEqual({ allowed: [], opening: 'ready' })

    expect(await readWaits(stream.id)).toEqual([])
    // The batch stays ordinary pending input for the manager's next turn.
    const [row] = await db.select().from(messages).where(eq(messages.id, batch.id))
    expect(row).toMatchObject({ pending: true, injectedAt: null })
    expect(row!.metadata).not.toHaveProperty('legacyAutomaticWakeHeld')
  }
)

it('a batch with workflow work that cannot be attributed opens a hold that shows its evidence', async () => {
  const stream = await ownedStream()
  // A workflow receipt that names the stream but no attempt: no single obligation can be proven.
  const [unattributed] = await db
    .insert(inbox)
    .values({
      recipientType: 'agent',
      recipientId: manager.id,
      senderType: 'system',
      subject: 'Continue the implement step',
      content: 'Continue the implement step.',
      metadata: { source: 'workflow', workStreamId: stream.id },
    })
    .returning()
  const note = await reviewerNote()
  const batch = await acceptBatch([unattributed!.id, note.id])

  expect(await claim()).toEqual({ allowed: [], opening: 'ready' })

  const [row] = await db.select().from(messages).where(eq(messages.id, batch.id))
  expect(row).toMatchObject({ pending: false, injectedAt: null, metadata: { legacyAutomaticWakeHeld: true } })
  const [wait] = await readWaits(stream.id)
  expect(wait).toMatchObject({ type: 'manual', actor: 'owner', referenceId: batch.id, closedAt: null })
  // The wait names whose conversation holds the batch and what the batch contained.
  expect(wait!.message).toContain(`Cascade [${manager.id}]`)
  expect(wait!.message).toContain(`The held message is ${batch.id} in Cascade [${manager.id}]'s conversation`)
  expect(wait!.message).toContain(`- Continue the implement step from system (inbox ${unattributed!.id})`)
  // The reviewer note is not linked to the stream, so it is only counted.
  expect(wait!.message).toContain('- and 1 other item not linked to this stream')
  expect(wait!.message).not.toContain('Stream approved')
  expect(wait!.message).not.toContain(note.id)
  expect(wait!.message).toContain('Clearing this hold does not replay the batch.')
  // The referenced message is the stored batch and still holds its full content.
  expect(row!.content).toContain('I approved the PR at the current head.')
  expect(row!.content).toContain('Continue the implement step.')
})

it("a held batch's wait lists only this stream's items and copies no message content", async () => {
  const stream = await ownedStream()
  const other = await ownedStream()
  const [unattributed, noSubject, otherStream] = await db
    .insert(inbox)
    .values([
      {
        recipientType: 'agent',
        recipientId: manager.id,
        senderType: 'system',
        subject: 'Continue the implement step',
        content: 'Continue the implement step.',
        metadata: { source: 'workflow', workStreamId: stream.id },
      },
      {
        recipientType: 'agent',
        recipientId: manager.id,
        senderType: 'system',
        content: 'Body text for this stream that must stay in the conversation.',
        metadata: { source: 'workflow', workStreamId: stream.id },
      },
      {
        recipientType: 'agent',
        recipientId: manager.id,
        senderType: 'system',
        subject: 'Other stream subject',
        content: 'Other stream body.',
        metadata: { source: 'workflow', workStreamId: other.id },
      },
    ])
    .returning()
  // A private note in the owner's conversation, unrelated to either stream.
  const [privateNote] = await db
    .insert(inbox)
    .values({
      recipientType: 'agent',
      recipientId: manager.id,
      senderType: 'agent',
      senderId: worker.id,
      content: 'Private conversation detail.',
    })
    .returning()
  const batch = await acceptBatch([unattributed!.id, noSubject!.id, otherStream!.id, privateNote!.id])

  await claim()

  const [wait] = await readWaits(stream.id)
  expect(wait!.message).toContain(`- Continue the implement step from system (inbox ${unattributed!.id})`)
  expect(wait!.message).toContain(`- (no subject) from system (inbox ${noSubject!.id})`)
  expect(wait!.message).toContain('- and 2 other items not linked to this stream')
  for (const hidden of [
    'Body text for this stream',
    'Other stream',
    otherStream!.id,
    'Private conversation detail',
    privateNote!.id,
  ])
    expect(wait!.message).not.toContain(hidden)
  // The other stream's wait lists only its own item.
  const [otherWait] = await readWaits(other.id)
  expect(otherWait!.message).toContain(`- Other stream subject from system (inbox ${otherStream!.id})`)
  expect(otherWait!.message).toContain('- and 3 other items not linked to this stream')
  expect(otherWait!.message).not.toContain(unattributed!.id)
  expect(otherWait!.referenceId).toBe(batch.id)
})
