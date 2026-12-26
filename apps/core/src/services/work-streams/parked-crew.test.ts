// Phase 4 of the parked-streams design: nothing automatic runs the agent of a parked work stream.
// Pickup holds every turn a person's chat did not start, mail is not accepted until admission, an
// answer is held and shown as waiting, the reconciler checks the invariant, and admission releases it.
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { and, asc, eq, inArray, like, sql, type SQL } from 'drizzle-orm'
import {
  SYSTEM_RECIPIENT_ID,
  workflowDefinitionSchema,
  type MessageMetadata,
  type WorkflowDefinition,
} from '@ficus/shared'
import {
  db,
  agentQuestions,
  agents,
  agentTypes,
  assistantConversationAgents,
  assistantConversations,
  assistantTasks,
  setDatabaseQueryObserverForTest,
  executionAdmissionReservations,
  executions,
  inbox,
  messages,
  squads,
  workStreamArrivals,
  workStreams,
} from '../../db'
import { Agent } from '../../entities/Agent'
import { Execution } from '../../entities/Execution'
import { InboxMessage } from '../../entities/InboxMessage'
import { WorkStream } from '../../entities/WorkStream'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { identityMiddleware } from '../../middleware/identity'
import { agentsRouter } from '../../routes/agents'
import {
  authHeaders,
  cleanupTestRbac,
  createTestAdmin,
  createTestAgentToken,
  type TestUser,
} from '../../test-utils/rbac'
import {
  attemptPickup,
  setBoxMigratingLockedCheckForTests,
  setPickupExecutionLockedHookForTests,
} from '../execution/pickup'
import {
  attachFlow,
  currentFlowMessages,
  dispatchFlow,
  ensureFlowDispatch,
  getFlow,
  isCurrentFlowMessage,
} from '../workflows/execution'
import { promoteEligibleQueuedStreams } from './admission'
import { listPendingArrivals } from './arrivals'
import {
  agentsOfParkedFlowsSql,
  boundToParkedFlowSql,
  checkParkedExecutionInvariant,
  executionHeldByParkedStream,
  restoreStrandedSetAsideExecutions,
  isOwnersAssistantMail,
  parkedFlowStreamForAgent,
  WorkStreamParkedDeliveryError,
} from './parked-crew'
import { pauseWorkStream } from './pause'
import { FlowWaitSupersededError, lockFlowInboxDelivery } from './wait-scope'
import { messageTextForModel } from '../chat/message-context'
import {
  claimInitialPendingMessagesForSessionDelivery,
  listPendingInterventionsForSessionDelivery,
} from '../agent/pending-delivery'

const app = new Hono().use('*', identityMiddleware).route('/api/agents', agentsRouter)
const prefix = `parked-crew-${randomUUID()}`
const profile = `${prefix}-profile`
const runnerProfile = `${prefix}-runner`
let admin: TestUser
let squadId: string
let competitorId: string

const flow = workflowDefinitionSchema.parse({
  schemaVersion: 1,
  name: 'Parked crew',
  participants: { worker: { agentTypeId: profile, session: 'reuse-within-stream' } },
  entry: 'build',
  routing: { mode: 'flexible', returnTo: 'earlier-steps', delegation: 'disabled' },
  limits: { maxDelegations: 0, onLimit: 'request-owner-input' },
  steps: [
    {
      id: 'build',
      participant: 'worker',
      instructions: 'Build.',
      output: 'Change.',
      outcomes: { completed: { next: 'finish' } },
    },
  ],
  completion: { mode: 'deliverable' },
}) as WorkflowDefinition

beforeAll(async () => {
  admin = await createTestAdmin({ prefix, canonicalAdmin: true })
  await db.insert(agentTypes).values([
    { id: profile, name: 'Parked crew worker', model: 'x', systemPrompt: 'Test.' },
    // An agent that may run other agents: its requests are still not a person's.
    { id: runnerProfile, name: 'Runner', model: 'x', systemPrompt: 'Test.', extraScopes: ['agents:run'] },
  ])
  const [squad] = await db
    .insert(squads)
    .values({ name: prefix, purpose: 'Parked crew tests', maxConcurrentWorkStreams: 1 })
    .returning()
  squadId = squad!.id
})
beforeEach(async () => {
  await db.update(workStreams).set({ status: 'done' }).where(eq(workStreams.squadId, squadId))
  const [competitor] = await db
    .insert(workStreams)
    .values({ squadId, title: `${prefix} competitor`, status: 'active' })
    .returning()
  competitorId = competitor!.id
})
afterAll(async () => {
  const owned = await db.select({ id: agents.id }).from(agents).where(eq(agents.squadId, squadId))
  const ids = owned.map((agent) => agent.id)
  if (ids.length) await db.delete(inbox).where(inArray(inbox.recipientId, ids))
  await db.delete(inbox).where(sql`${inbox.metadata}->>'source' = 'parked-execution-invariant'`)
  await db.delete(workStreams).where(eq(workStreams.squadId, squadId))
  await db.delete(agents).where(eq(agents.squadId, squadId))
  await cleanupTestRbac(prefix)
  await db.delete(squads).where(eq(squads.id, squadId))
  await db.delete(agentTypes).where(like(agentTypes.id, `${prefix}%`))
})

/**
 * A started flow whose worker got its assignment as a queued turn, then parked behind the competitor
 * (cap 1). The assignment turn was never picked up: it is exactly what pickup must now hold.
 */
async function parkedStream() {
  await db.update(workStreams).set({ status: 'queued' }).where(eq(workStreams.id, competitorId))
  const id = await db.transaction(async (tx) => {
    const [stream] = await tx.insert(workStreams).values({ squadId, title: prefix, status: 'active' }).returning()
    const run = await attachFlow(tx, stream!, { kind: 'inline', definition: flow })
    await dispatchFlow(tx, stream!, run, [])
    return stream!.id
  })
  await ensureFlowDispatch(id)
  const agentId = (await getFlow(id))!.attemptAgents['1']!
  await db.update(workStreams).set({ status: 'queued' }).where(eq(workStreams.id, id))
  await db.update(workStreams).set({ status: 'active' }).where(eq(workStreams.id, competitorId))
  const [queued] = await db
    .select()
    .from(executions)
    .where(and(eq(executions.agentId, agentId), eq(executions.status, 'queued')))
  return { id, agentId, execution: new Execution(queued!) }
}

async function freeSlot() {
  await db.update(workStreams).set({ status: 'done' }).where(eq(workStreams.id, competitorId))
}

function captureQueued() {
  const seen: string[] = []
  const off = eventEmitter.on('execution.queued', (data) => {
    seen.push(data.executionId)
  })
  return { seen, off }
}

/** The turn a person's chat opened for the agent: queued and marked as started by a person. */
async function openChatTurn(agentId: string) {
  const rows = await db
    .select()
    .from(executions)
    .where(
      and(eq(executions.agentId, agentId), eq(executions.startedByPersonChat, true), eq(executions.status, 'queued'))
    )
  expect(rows).toHaveLength(1)
  return new Execution(rows[0]!)
}

async function chatAsPerson(agentId: string, content: string, extra: Record<string, unknown> = {}) {
  const response = await app.request(`/api/agents/${agentId}/message`, {
    method: 'POST',
    headers: { ...authHeaders(admin.token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, ...extra }),
  })
  expect(response.status).toBe(200)
}

/** Pending human rows bound to an execution, oldest first. */
async function pendingRowsOf(executionId: string) {
  return db
    .select()
    .from(messages)
    .where(and(eq(messages.pending, true), sql`${messages.metadata}->>'executionId' = ${executionId}`))
    .orderBy(asc(messages.createdAt), asc(messages.enqueueOrder))
}

async function currentReservationOf(agentId: string) {
  const [row] = await db
    .select()
    .from(executionAdmissionReservations)
    .where(
      and(
        eq(executionAdmissionReservations.agentId, agentId),
        sql`${executionAdmissionReservations.state} NOT IN ('released', 'revoked')`
      )
    )
  return row ?? null
}

/** The chat turn took in what it was sent, as a run does when it starts. */
async function deliverTurn(turn: Execution) {
  await db
    .update(messages)
    .set({ pending: false, injectedAt: new Date() })
    .where(and(eq(messages.pending, true), sql`${messages.metadata}->>'executionId' = ${turn.id}`))
}

/** Ends a chat turn the way a finished run does: running, then completed through transitionTo. */
async function finishChatTurn(turn: Execution) {
  await db.update(executions).set({ status: 'running' }).where(eq(executions.id, turn.id))
  await (await Execution.mustFind(turn.id)).complete()
}

test('pickup holds every turn of a parked crew agent that a person did not start; admission releases it', async () => {
  const { id, agentId, execution } = await parkedStream()
  expect(execution.startedByPersonChat).toBe(false)
  expect(await parkedFlowStreamForAgent(agentId)).toBe(id)
  expect(await attemptPickup(execution)).toBe('work-stream-parked')
  expect((await Execution.mustFind(execution.id)).status).toBe('queued')

  // A slot frees: admission makes the stream active, and pickup is asked again for the held turn.
  const queued = captureQueued()
  try {
    await freeSlot()
    await promoteEligibleQueuedStreams(squadId)
    expect((await WorkStream.mustFind(id)).status).toBe('active')
    expect(queued.seen).toContain(execution.id)
    expect(await executionHeldByParkedStream(execution.id, agentId)).toBe(false)
  } finally {
    queued.off()
  }
})

test('a paused stream keeps its own refusal at pickup', async () => {
  const { id, execution } = await parkedStream()
  await pauseWorkStream(id)
  expect(await attemptPickup(execution)).toBe('work-stream-paused')
})

test("a person's chat starts a turn on a parked stream; nothing else can set that mark", async () => {
  const { id, agentId, execution } = await parkedStream()
  // Server paths, even ones that carry chat-looking metadata, do not mark the turn.
  const agent = await Agent.mustFind(agentId)
  await agent.sendMessage('A note from the server.', { metadata: { source: 'user_chat' } as never })
  expect((await Execution.mustFind(execution.id)).startedByPersonChat).toBe(false)
  expect(await executionHeldByParkedStream(execution.id, agentId)).toBe(true)

  // Another agent that may run agents is still not a person, whatever its request body says.
  const [runner] = await db.insert(agents).values({ agentTypeId: runnerProfile, squadId, status: 'idle' }).returning()
  const runnerToken = await createTestAgentToken({ agentId: runner!.id, squadId })
  const fromAgent = await app.request(`/api/agents/${agentId}/message`, {
    method: 'POST',
    headers: { ...authHeaders(runnerToken.token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: 'Carry on.', personChat: true, startedByPersonChat: true }),
  })
  expect([200, 403]).toContain(fromAgent.status)
  expect((await Execution.mustFind(execution.id)).startedByPersonChat).toBe(false)

  // A person chatting directly: the turn may start now, and the stream stays parked.
  const response = await app.request(`/api/agents/${agentId}/message`, {
    method: 'POST',
    headers: { ...authHeaders(admin.token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: 'Where are you with this?' }),
  })
  expect(response.status).toBe(200)
  // The chat gets a turn of its own; the held turn stays held and unmarked.
  const chatTurn = await openChatTurn(agentId)
  expect(chatTurn.id).not.toBe(execution.id)
  expect(await executionHeldByParkedStream(chatTurn.id, agentId)).toBe(false)
  expect((await Execution.mustFind(execution.id)).startedByPersonChat).toBe(false)
  expect((await WorkStream.mustFind(id)).status).toBe('queued')
  // The model copy of the message says where the stream stands and keeps the turn to the conversation.
  const [chat] = await db
    .select()
    .from(messages)
    .where(and(eq(messages.agentId, agentId), eq(messages.content, 'Where are you with this?')))
  expect(chat!.metadata).toMatchObject({ parkedWorkStream: { waitingFor: 'capacity' } })
  const model = messageTextForModel({ content: chat!.content, metadata: chat!.metadata as MessageMetadata })
  expect(model).toContain('is parked')
  expect(model).toContain('Do not continue the step')
  await chatTurn.stop()
})

test("a person's chat runs at once with the squad full and takes in none of what is held", async () => {
  const { id, agentId, execution } = await parkedStream()
  const held = await InboxMessage.sendOnce(
    {
      recipientType: 'agent',
      recipientId: agentId,
      senderType: 'user',
      senderId: admin.id,
      subject: 'Also check the rollback',
      content: 'Please also cover the rollback path.',
    },
    `${prefix}:held-before-chat:${randomUUID()}`
  )
  expect(await attemptPickup(execution)).toBe('work-stream-parked')

  const response = await app.request(`/api/agents/${agentId}/message`, {
    method: 'POST',
    headers: { ...authHeaders(admin.token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: 'Quick question while you wait.' }),
  })
  expect(response.status).toBe(200)
  expect((await WorkStream.mustFind(id)).status).toBe('queued')

  // The chat turn carries only the person's message: no held mail rides along.
  const [chat] = await db
    .select()
    .from(messages)
    .where(and(eq(messages.agentId, agentId), eq(messages.content, 'Quick question while you wait.')))
  expect((chat!.metadata as MessageMetadata | null)?.inboxMessageIds).toBeUndefined()
  const turnsWithHeld = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.agentId, agentId),
        sql`${messages.metadata}->'inboxMessageIds' @> ${JSON.stringify([held.message.id])}::jsonb`
      )
    )
  expect(turnsWithHeld).toHaveLength(0)
  expect((await db.select().from(inbox).where(eq(inbox.id, held.message.id)))[0]!.deliveredAt).toBeNull()
  expect((await listPendingArrivals(id)).find((arrival) => arrival.inboxMessageId === held.message.id)).toMatchObject({
    state: 'pending',
  })

  // Pickup does not hold the chat's own turn. The migration fence stops the claim short of starting a
  // model in the test; it is checked after both parked checks, so reaching it proves they passed.
  const chatTurn = await openChatTurn(agentId)
  setBoxMigratingLockedCheckForTests(async () => true)
  try {
    expect(await attemptPickup(chatTurn)).not.toBe('work-stream-parked')
  } finally {
    setBoxMigratingLockedCheckForTests()
  }
  await chatTurn.stop()
})

test("a person's chat with a held turn runs a turn of its own; the held turn and what it carries stay held until admission", async () => {
  const { id, agentId, execution: held } = await parkedStream()
  const agent = await Agent.mustFind(agentId)
  // Something automatic joins the held turn before the person chats: it travels with that turn.
  await agent.sendMessage('A note for the held step.')
  const heldBefore = await pendingRowsOf(held.id)
  expect(heldBefore.map((row) => row.content)).toContain('A note for the held step.')

  await chatAsPerson(agentId, 'Just a quick question.')
  const chatTurn = await openChatTurn(agentId)
  expect(chatTurn.id).not.toBe(held.id)
  // The held turn is set aside, unmarked, and keeps everything it carried, unclaimed.
  const aside = await Execution.mustFind(held.id)
  expect(aside.status).toBe('set-aside')
  expect(aside.startedByPersonChat).toBe(false)
  expect((await pendingRowsOf(held.id)).map((row) => [row.id, row.injectedAt])).toEqual(
    heldBefore.map((row) => [row.id, null])
  )
  expect((await currentReservationOf(agentId))?.executionId).toBe(chatTurn.id)
  expect((await WorkStream.mustFind(id)).status).toBe('queued')

  // Something automatic sent while the chat turn is open goes with the held turn, not the chat.
  await agent.sendMessage('Another note for the held step.')
  expect((await pendingRowsOf(held.id)).map((row) => row.content)).toContain('Another note for the held step.')
  expect((await pendingRowsOf(chatTurn.id)).map((row) => row.content)).toEqual(['Just a quick question.'])

  // The chat turn takes in only the person's message, at its start and from the live drain.
  expect((await listPendingInterventionsForSessionDelivery(agentId)).map((row) => row.content)).toEqual([
    'Just a quick question.',
  ])
  expect((await claimInitialPendingMessagesForSessionDelivery(agentId)).map((row) => row.content)).toEqual([
    'Just a quick question.',
  ])
  expect(await listPendingInterventionsForSessionDelivery(agentId)).toEqual([])

  // The chat turn ends: the held turn is back in the queue as it was, and pickup holds it again.
  const queued = captureQueued()
  try {
    await finishChatTurn(chatTurn)
  } finally {
    queued.off()
  }
  expect(queued.seen).toContain(held.id)
  const back = await Execution.mustFind(held.id)
  expect(back.status).toBe('queued')
  expect(back.startedByPersonChat).toBe(false)
  expect((await currentReservationOf(agentId))?.executionId).toBe(held.id)
  expect(await executionHeldByParkedStream(held.id, agentId)).toBe(true)
  expect(await attemptPickup(back)).toBe('work-stream-parked')
  const heldAfter = await pendingRowsOf(held.id)
  expect(heldAfter.every((row) => row.injectedAt === null)).toBe(true)

  // Admission: the held turn starts and takes in what it held, once.
  await freeSlot()
  await promoteEligibleQueuedStreams(squadId)
  expect((await WorkStream.mustFind(id)).status).toBe('active')
  expect(await executionHeldByParkedStream(held.id, agentId)).toBe(false)
  const claimed = (await claimInitialPendingMessagesForSessionDelivery(agentId)).map((row) => row.content)
  expect(claimed).toContain('A note for the held step.')
  expect(claimed).toContain('Another note for the held step.')
  expect(claimed).not.toContain('Just a quick question.')
  expect(await claimInitialPendingMessagesForSessionDelivery(agentId)).toEqual([])
  await (await Execution.mustFind(held.id)).stop()
})

test('admission while a chat turn runs: the batch goes with the held turn, which starts when the chat ends', async () => {
  const { id, agentId, execution: held } = await parkedStream()
  const mail = await InboxMessage.sendOnce(
    {
      recipientType: 'agent',
      recipientId: agentId,
      senderType: 'user',
      senderId: admin.id,
      subject: 'Also check the rollback',
      content: 'Please also cover the rollback path.',
    },
    `${prefix}:held-during-chat:${randomUUID()}`
  )
  await chatAsPerson(agentId, 'How is it going?')
  const chatTurn = await openChatTurn(agentId)
  await db.update(executions).set({ status: 'running' }).where(eq(executions.id, chatTurn.id))

  await freeSlot()
  await promoteEligibleQueuedStreams(squadId)
  expect((await WorkStream.mustFind(id)).status).toBe('active')
  // The batch is accepted once, bound to the held turn, which stays set aside while the chat runs.
  const batch = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.agentId, agentId),
        sql`${messages.metadata}->'inboxMessageIds' @> ${JSON.stringify([mail.message.id])}::jsonb`
      )
    )
  expect(batch).toHaveLength(1)
  expect((batch[0]!.metadata as MessageMetadata).executionId).toBe(held.id)
  expect((await Execution.mustFind(held.id)).status).toBe('set-aside')
  expect((await listPendingInterventionsForSessionDelivery(agentId)).map((row) => row.id)).not.toContain(batch[0]!.id)

  await (await Execution.mustFind(chatTurn.id)).complete()
  expect((await Execution.mustFind(held.id)).status).toBe('queued')
  expect(await executionHeldByParkedStream(held.id, agentId)).toBe(false)
  expect((await claimInitialPendingMessagesForSessionDelivery(agentId)).map((row) => row.id)).toContain(batch[0]!.id)
  await (await Execution.mustFind(held.id)).stop()
})

test('a stopped chat turn gives the held turn back; the reconciler restores one left aside; pause stops both', async () => {
  const { id, agentId, execution: held } = await parkedStream()
  await chatAsPerson(agentId, 'First question.')
  const first = await openChatTurn(agentId)
  await deliverTurn(first)
  await first.stop()
  expect((await Execution.mustFind(held.id)).status).toBe('queued')
  expect(await executionHeldByParkedStream(held.id, agentId)).toBe(true)

  // A chat turn that ends without transitionTo (an orphan settlement) leaves the held turn aside; the
  // reconciler pass puts it back.
  await chatAsPerson(agentId, 'Second question.')
  const second = await openChatTurn(agentId)
  await deliverTurn(second)
  expect((await Execution.mustFind(held.id)).status).toBe('set-aside')
  await db.update(executions).set({ status: 'failed', endedAt: new Date() }).where(eq(executions.id, second.id))
  await db
    .update(executionAdmissionReservations)
    .set({ state: 'released' })
    .where(eq(executionAdmissionReservations.executionId, second.id))
  expect(await restoreStrandedSetAsideExecutions()).toContain(held.id)
  expect((await Execution.mustFind(held.id)).status).toBe('queued')
  expect((await currentReservationOf(agentId))?.executionId).toBe(held.id)

  // A retried chat sets nothing aside twice and opens one turn.
  const clientId = randomUUID()
  await chatAsPerson(agentId, 'Third question.', { clientId })
  await chatAsPerson(agentId, 'Third question.', { clientId })
  const third = await openChatTurn(agentId)
  expect((await pendingRowsOf(third.id)).map((row) => row.content)).toEqual(['Third question.'])
  expect((await Execution.mustFind(held.id)).status).toBe('set-aside')

  // Pausing the stream stops the chat turn and the held turn with it, as it stopped a held turn before.
  await pauseWorkStream(id)
  expect((await Execution.mustFind(third.id)).status).toBe('stopped')
  expect((await Execution.mustFind(held.id)).status).toBe('stopped')
})

test('a person editing their chat message on a parked stream gets a new turn; the held turn is set aside again', async () => {
  const { editLatestMessage } = await import('../agent/message-edit')
  const { sessionDeliveryStreamGroup } = await import('../agent/pending-delivery')
  const { agentId, execution: held } = await parkedStream()
  const agent = await Agent.mustFind(agentId)
  await chatAsPerson(agentId, 'Is the build green?')
  // The chat turn runs and answers, the way the runner does, then ends: the held turn is queued again.
  const chatTurn = await openChatTurn(agentId)
  await chatTurn.start()
  const owner = { generation: randomUUID(), executionId: chatTurn.id }
  const [claimed] = await agent.claimInitialPendingMessagesForSessionDelivery(owner)
  const entryId = randomUUID().slice(0, 8)
  await agent.confirmSessionDelivery(claimed!.metadata!.sessionDelivery!.id, owner, entryId, {
    executionId: chatTurn.id,
    streamGroupId: sessionDeliveryStreamGroup(chatTurn.id, entryId),
  })
  await agent.recordMessage({
    role: 'assistant',
    content: 'It is.',
    metadata: { executionId: chatTurn.id, streamGroupId: sessionDeliveryStreamGroup(chatTurn.id, entryId, 1) },
  })
  await (await Execution.mustFind(chatTurn.id)).complete()
  expect((await Execution.mustFind(held.id)).status).toBe('queued')

  // The held turn is not the person's other work: the edit is accepted and runs as a turn of its own.
  const result = await editLatestMessage(
    agent,
    claimed!.id,
    { userId: admin.id, senderName: 'Admin', content: 'Is the build on main green?' },
    { pollMs: 10 }
  )
  expect(result.executionId).not.toBe(held.id)
  expect((await Execution.mustFind(result.executionId)).startedByPersonChat).toBe(true)
  const aside = await Execution.mustFind(held.id)
  expect(aside.status).toBe('set-aside')
  expect(aside.startedByPersonChat).toBe(false)
  // Stopped before it took the edited message in: the message still waits for the person's turn, so
  // the held turn stays aside (put back now, the pending message would let pickup start it).
  const editTurn = await Execution.mustFind(result.executionId)
  await editTurn.stop()
  expect((await Execution.mustFind(held.id)).status).toBe('set-aside')
  // Once a person's turn has taken it in and ended, the held turn is back in the queue.
  const answer = await agent.queueExecution({})
  await deliverTurn(editTurn)
  await finishChatTurn(answer)
  expect((await Execution.mustFind(held.id)).status).toBe('queued')
  await (await Execution.mustFind(held.id)).stop()
})

test('canceling a parked stream while a chat turn runs stops the held turn too', async () => {
  const { id, agentId, execution: held } = await parkedStream()
  await chatAsPerson(agentId, 'Should we drop this?')
  const chatTurn = await openChatTurn(agentId)
  expect((await Execution.mustFind(held.id)).status).toBe('set-aside')
  await (await WorkStream.mustFind(id)).cancelWithSideEffects()
  expect((await Execution.mustFind(chatTurn.id)).status).toBe('stopped')
  // Not put back on a canceled stream, where pickup would no longer hold it.
  expect((await Execution.mustFind(held.id)).status).toBe('stopped')
})

test('a chat with no held turn opens its own turn as before, and a second chat joins it', async () => {
  const { agentId, execution } = await parkedStream()
  await execution.stop()
  await chatAsPerson(agentId, 'Hello there.')
  const turn = await openChatTurn(agentId)
  await chatAsPerson(agentId, 'One more thing.')
  expect((await openChatTurn(agentId)).id).toBe(turn.id)
  expect((await pendingRowsOf(turn.id)).map((row) => row.content)).toEqual(['Hello there.', 'One more thing.'])
  const asideRows = await db
    .select()
    .from(executions)
    .where(and(eq(executions.agentId, agentId), eq(executions.status, 'set-aside')))
  expect(asideRows).toHaveLength(0)
  await turn.stop()
})

test('a new chat turn of a person on a parked stream is marked; a turn the server queues is not', async () => {
  const { agentId, execution } = await parkedStream()
  // Clear the held assignment turn so each send below opens a turn of its own.
  await execution.stop()
  const agent = await Agent.mustFind(agentId)
  const own = await agent.queueExecution({ message: 'Server work.' })
  expect(own.startedByPersonChat).toBe(false)
  expect(await executionHeldByParkedStream(own.id, agentId)).toBe(true)
  await own.stop()
  const chat = await agent.queueExecution({ message: 'Hi.', personChat: true })
  expect(chat.startedByPersonChat).toBe(true)
  expect(await executionHeldByParkedStream(chat.id, agentId)).toBe(false)
  await chat.stop()
})

test('mail for a parked crew agent is not accepted yet: it stays pending, listed and asking for capacity', async () => {
  const { id, agentId } = await parkedStream()
  const sent = await InboxMessage.sendOnce(
    {
      recipientType: 'agent',
      recipientId: agentId,
      senderType: 'user',
      senderId: admin.id,
      subject: 'Also check the rollback',
      content: 'Please also cover the rollback path.',
    },
    `${prefix}:mail:${randomUUID()}`
  )
  const { deliverInboxMessagesToAgent } = await import('../inbox/inboxDelivery')
  await deliverInboxMessagesToAgent(agentId)
  const [row] = await db.select().from(inbox).where(eq(inbox.id, sent.message.id))
  expect(row!.deliveredAt).toBeNull()
  expect(row!.readAt).toBeNull()
  expect(await isCurrentFlowMessage(row!)).toBe(false)
  // Refused at acceptance as held, never as superseded.
  let refusal: unknown
  await db
    .transaction(async (tx) => lockFlowInboxDelivery(tx, agentId, [sent.message.id]))
    .catch((error) => (refusal = error))
  expect(refusal).toBeInstanceOf(WorkStreamParkedDeliveryError)
  expect(refusal).not.toBeInstanceOf(FlowWaitSupersededError)
  const pending = await listPendingArrivals(id)
  expect(pending.find((arrival) => arrival.inboxMessageId === sent.message.id)).toMatchObject({
    kind: 'message',
    origin: 'person',
    wantsCapacity: true,
  })
  // No turn took the mail in.
  const turns = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.agentId, agentId),
        sql`${messages.metadata}->'inboxMessageIds' @> ${JSON.stringify([sent.message.id])}::jsonb`
      )
    )
  expect(turns).toHaveLength(0)

  // On admission the batch carries it, once.
  await freeSlot()
  await promoteEligibleQueuedStreams(squadId)
  expect((await WorkStream.mustFind(id)).status).toBe('active')
  const [after] = await db.select().from(inbox).where(eq(inbox.id, sent.message.id))
  expect(after!.deliveredAt).not.toBeNull()
})

/** A saved Assistant conversation of the admin's, with its agent and its tools. */
async function assistantConversation() {
  const { ensureAssistantConversationAgent } = await import('../assistant-conversation-agent')
  const { createAssistantTools } = await import('../../tools/assistant')
  const [conversation] = await db.insert(assistantConversations).values({ ownerUserId: admin.id }).returning()
  const { agentId } = await ensureAssistantConversationAgent({ type: 'user', userId: admin.id }, conversation!.id)
  const tools = createAssistantTools(agentId, randomUUID(), conversation!.id)
  const call = async (name: string, args: object) => {
    const result = await tools
      .find((tool) => tool.name === name)!
      .execute(randomUUID(), args as never, undefined, undefined, {} as never)
    return result.details as { messageId?: string; id?: string; error?: boolean }
  }
  return { conversationId: conversation!.id, assistantAgentId: agentId, call }
}

/**
 * Mail sent through the Assistant's real writers: its message tool, or a tracked task request made by
 * the conversation's own Assistant (`by: 'assistant'`) or by another agent of the person's holding a
 * token to the same route (`by: 'delegate'`).
 */
async function assistantMail(
  agentId: string,
  kind: 'message' | 'task',
  {
    by = 'assistant',
    mode,
    deliver = true,
  }: { by?: 'assistant' | 'delegate'; mode?: 'follow-up'; deliver?: boolean } = {}
) {
  const { sendAssistantTaskRequest } = await import('../assistant-task-requests')
  const { conversationId, assistantAgentId, call } = await assistantConversation()
  const request = 'The person asks: why this approach?'
  let messageId: string
  if (kind === 'message') {
    messageId = (await call('message_agent', { agentId, request, sendAsUser: true })).messageId!
  } else {
    const callerId =
      by === 'assistant'
        ? assistantAgentId
        : (await Agent.create({ agentTypeId: 'assistant-worker', squadId: null, ownerUserId: admin.id })).id
    const receipt = await sendAssistantTaskRequest(
      { type: 'agent', agentId: callerId, squadId: null },
      conversationId,
      {
        clientId: randomUUID(),
        request,
        agentId,
        ...(mode ? { mode } : {}),
      }
    )
    messageId = receipt.id
  }
  if (deliver) {
    const { deliverInboxMessagesToAgent } = await import('../inbox/inboxDelivery')
    await deliverInboxMessagesToAgent(agentId)
  }
  const [row] = await db.select().from(inbox).where(eq(inbox.id, messageId))
  return row!
}

test('an agent of the person’s with no task from the Assistant does not speak for them on the Assistant’s route: its request stays held', async () => {
  const { agentId, execution: held } = await parkedStream()
  const row = await assistantMail(agentId, 'task', { by: 'delegate' })
  expect(row.senderType).toBe('voice_assistant')
  expect(isOwnersAssistantMail(row)).toBe(false)
  expect(row.deliveredAt).toBeNull()
  expect(await isCurrentFlowMessage(row)).toBe(false)
  expect((await Execution.mustFind(held.id)).status).toBe('queued')
})

/** A general worker the admin's Assistant handed a task: registered with the conversation, its task open. */
/** A delegate with a task in hand: the squad-less general worker, or a consultant inside the squad. */
async function workingDelegate(status: 'working' | 'completed' = 'working', consultant = false) {
  const { conversationId } = await assistantConversation()
  const home = consultant ? squadId : null
  const delegate = consultant
    ? await Agent.create({ agentTypeId: runnerProfile, squadId })
    : await Agent.create({ agentTypeId: 'assistant-worker', squadId: null, ownerUserId: admin.id })
  await db.insert(assistantConversationAgents).values({ conversationId, squadId: home, agentId: delegate.id })
  const [task] = await db
    .insert(assistantTasks)
    .values({
      id: randomUUID(),
      conversationId,
      currentRequestId: randomUUID(),
      agentId: delegate.id,
      kind: consultant ? 'squad' : 'background',
      label: 'Ask the reviewer',
      status,
    })
    .returning()
  const token = await createTestAgentToken({ agentId: delegate.id, squadId: home })
  return {
    delegate,
    task: task!,
    token: token.token,
    identity: { type: 'agent' as const, agentId: delegate.id, squadId: home },
  }
}

test('a delegate working a task for the Assistant speaks for the person; one whose task is over, or another agent, does not', async () => {
  const { speaksAsPerson } = await import('../assistant-mail-mark')
  const working = await workingDelegate()
  expect(await speaksAsPerson(working.identity)).toBe(true)
  await db.update(assistantTasks).set({ status: 'completed' }).where(eq(assistantTasks.id, working.task.id))
  expect(await speaksAsPerson(working.identity)).toBe(false)
  // An agent the Assistant handed a task directly is not its delegate: the task alone is not enough.
  const direct = await Agent.create({ agentTypeId: runnerProfile, squadId })
  const { conversationId } = await assistantConversation()
  await db.insert(assistantTasks).values({
    id: randomUUID(),
    conversationId,
    currentRequestId: randomUUID(),
    agentId: direct.id,
    kind: 'agent',
    label: 'Direct',
    status: 'working',
  })
  expect(await speaksAsPerson({ type: 'agent', agentId: direct.id, squadId })).toBe(false)
  expect(await speaksAsPerson({ type: 'user', userId: admin.id } as never)).toBe(true)
  expect(await speaksAsPerson(undefined)).toBe(false)
})

test('a working delegate’s chat with a parked crew agent opens a person’s turn; the held turn waits aside', async () => {
  const { agentId, execution: held } = await parkedStream()
  const { token } = await workingDelegate()
  const response = await app.request(`/api/agents/${agentId}/message`, {
    method: 'POST',
    headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: 'The person asks: why this approach?' }),
  })
  expect(response.status).toBe(200)
  const turn = await openChatTurn(agentId)
  expect(turn.id).not.toBe(held.id)
  expect(await executionHeldByParkedStream(turn.id, agentId)).toBe(false)
  expect((await Execution.mustFind(held.id)).status).toBe('set-aside')
})

test('a working delegate’s inbox mail reaches a parked crew agent as a person’s turn and asks for no slot', async () => {
  const { classifyInboxArrival } = await import('./arrivals')
  const { inboxRouter } = await import('../../routes/inbox')
  const inboxApp = new Hono().use('*', identityMiddleware).route('/api/inbox', inboxRouter)
  const { agentId, execution: held } = await parkedStream()
  // The general worker has no squad and reaches a stream's agent by chat; a squad consultant can also write to it.
  const { token, delegate } = await workingDelegate('working', true)
  const send = (headers: Record<string, string>, body: object) =>
    inboxApp.request('/api/inbox', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipientType: 'agent', recipientId: agentId, content: 'Why this approach?', ...body }),
    })
  // Nobody can claim the mark.
  expect((await send(authHeaders(token), { metadata: { assistantForPerson: true } })).status).toBe(400)
  const response = await send(authHeaders(token), {})
  expect(response.status).toBeLessThan(300)
  const { id: messageId } = (await response.json()) as { id: string }
  const { deliverInboxMessagesToAgent } = await import('../inbox/inboxDelivery')
  await deliverInboxMessagesToAgent(agentId)
  const [row] = await db.select().from(inbox).where(eq(inbox.id, messageId))
  expect(row).toMatchObject({ senderType: 'agent', senderId: delegate.id })
  expect(isOwnersAssistantMail(row!)).toBe(true)
  expect(classifyInboxArrival(row!)).toMatchObject({ wantsCapacity: false })
  expect(row!.deliveredAt).not.toBeNull()
  expect((await Execution.mustFind(held.id)).status).toBe('set-aside')
  // Another agent's mail by the same route is held as ever.
  const [runner] = await db.insert(agents).values({ agentTypeId: runnerProfile, squadId, status: 'idle' }).returning()
  const runnerToken = await createTestAgentToken({ agentId: runner!.id, squadId })
  const other = await send(authHeaders(runnerToken.token), {})
  if (other.status < 300) {
    const { id } = (await other.json()) as { id: string }
    const [plain] = await db.select().from(inbox).where(eq(inbox.id, id))
    expect(isOwnersAssistantMail(plain!)).toBe(false)
  }
})

test('the Assistant’s mail asks for no slot, as a person’s chat asks for none', async () => {
  const { classifyInboxArrival } = await import('./arrivals')
  const { id, agentId } = await parkedStream()
  const row = await assistantMail(agentId, 'message', { deliver: false })
  expect(classifyInboxArrival(row)).toMatchObject({ origin: 'person', wantsCapacity: false })
  // Other mail from a person does ask.
  expect(classifyInboxArrival({ ...row, metadata: {} })).toMatchObject({ origin: 'person', wantsCapacity: true })
  const recorded = (await db.select().from(workStreamArrivals).where(eq(workStreamArrivals.workStreamId, id))).find(
    (arrival) => arrival.inboxMessageId === row.id
  )
  expect(recorded).toMatchObject({ wantsCapacity: false })
})

test('the Assistant’s mail accepted any other way than as the person’s turn is refused on a parked stream', async () => {
  const { agentId } = await parkedStream()
  const row = await assistantMail(agentId, 'message', { deliver: false })
  let refusal: unknown
  await db.transaction(async (tx) => lockFlowInboxDelivery(tx, agentId, [row.id])).catch((error) => (refusal = error))
  expect(refusal).toBeInstanceOf(WorkStreamParkedDeliveryError)
  await db.transaction(async (tx) => lockFlowInboxDelivery(tx, agentId, [row.id], true))
})

test('a follow-up from the Assistant waits behind the person’s running turn on a parked stream', async () => {
  const { agentId } = await parkedStream()
  await assistantMail(agentId, 'message')
  const turn = await openChatTurn(agentId)
  await deliverTurn(turn)
  await asRunning(turn.id)
  const later = await assistantMail(agentId, 'task', { mode: 'follow-up' })
  expect(later.deliveredAt).not.toBeNull()
  const rows = await pendingRowsOf(turn.id)
  const carried = rows.find((entry) => (entry.metadata as MessageMetadata).inboxMessageIds?.includes(later.id))
  expect(carried).toMatchObject({ fromPersonChat: true, metadata: { deliveryMode: 'follow-up' } })
})

for (const kind of ['message', 'task'] as const)
  test(`an Assistant's ${kind} for its person reaches a parked crew agent as a person's turn; the held turn waits aside`, async () => {
    const { agentId, execution: held } = await parkedStream()
    const row = await assistantMail(agentId, kind)
    expect(row.deliveredAt).not.toBeNull()
    expect(await isCurrentFlowMessage(row)).toBe(true)
    // It opened a turn of its own, marked as a person's, which pickup does not hold.
    const turn = await openChatTurn(agentId)
    expect(turn.id).not.toBe(held.id)
    expect(await executionHeldByParkedStream(turn.id, agentId)).toBe(false)
    const [carried] = await pendingRowsOf(turn.id)
    expect(carried).toMatchObject({ fromPersonChat: true })
    expect((carried!.metadata as MessageMetadata).inboxMessageIds).toEqual([row.id])
    // The agent is told where its stream stands and to keep the turn to answering, as in a chat.
    expect(
      messageTextForModel({ content: carried!.content, metadata: carried!.metadata as MessageMetadata })
    ).toContain('is parked because')
    // The held turn is set aside with what it carries, exactly as a person's chat leaves it.
    expect((await Execution.mustFind(held.id)).status).toBe('set-aside')
    // Running, it is no violation of the invariant.
    await deliverTurn(turn)
    await asRunning(turn.id)
    expect((await checkParkedExecutionInvariant()).map((violation) => violation.executionId)).not.toContain(turn.id)
    // When it ends the held turn goes back to the queue, still held.
    await (await Execution.mustFind(turn.id)).complete()
    expect((await Execution.mustFind(held.id)).status).toBe('queued')
    expect(await executionHeldByParkedStream(held.id, agentId)).toBe(true)
  })

test('only the Assistant’s own mail gets through: an agent, a workspace voice sender and other mail beside it stay held', async () => {
  const { agentId, execution: held } = await parkedStream()
  const sender = await Agent.create({ agentTypeId: runnerProfile, squadId })
  const send = (input: { senderType: 'agent' | 'voice_assistant' | 'user'; senderId: string }, key: string) =>
    InboxMessage.sendOnce({ recipientType: 'agent', recipientId: agentId, content: 'Do this now.', ...input }, key)
  const forged = [
    // An agent cannot borrow the Assistant's key prefix, and a workspace voice sender is not an Assistant.
    await send({ senderType: 'agent', senderId: sender.id }, `assistant-message:${randomUUID()}`),
    await send({ senderType: 'voice_assistant', senderId: `workspace:${admin.id}` }, `${prefix}:voice:${randomUUID()}`),
    await send({ senderType: 'user', senderId: admin.id }, `${prefix}:plain:${randomUUID()}`),
  ]
  const { deliverInboxMessagesToAgent } = await import('../inbox/inboxDelivery')
  await deliverInboxMessagesToAgent(agentId)
  for (const { message } of forged) {
    const [row] = await db.select().from(inbox).where(eq(inbox.id, message.id))
    expect(row!.deliveredAt).toBeNull()
    expect(await isCurrentFlowMessage(row!)).toBe(false)
  }
  expect((await Execution.mustFind(held.id)).status).toBe('queued')
  // Accepted together with held mail, the Assistant's is refused too: the batch is not all its own.
  // The mark is the server's alone: on a system row it means nothing.
  const marked = await InboxMessage.sendOnce(
    {
      recipientType: 'agent',
      recipientId: agentId,
      content: 'Do this now.',
      senderType: 'system',
      metadata: { assistantForPerson: true },
    },
    `${prefix}:marked:${randomUUID()}`
  )
  expect(isOwnersAssistantMail(marked.message)).toBe(false)
  const own = await assistantMail(agentId, 'message', { deliver: false }).then((row) => ({ message: row }))
  let refusal: unknown
  await db
    .transaction(async (tx) => lockFlowInboxDelivery(tx, agentId, [own.message.id, forged[2]!.message.id], true))
    .catch((error) => (refusal = error))
  expect(refusal).toBeInstanceOf(WorkStreamParkedDeliveryError)
  // Delivery takes the Assistant's alone and leaves the rest pending for admission.
  await deliverInboxMessagesToAgent(agentId)
  const [delivered] = await db.select().from(inbox).where(eq(inbox.id, own.message.id))
  expect(delivered!.deliveredAt).not.toBeNull()
  const [carried] = await pendingRowsOf((await openChatTurn(agentId)).id)
  expect((carried!.metadata as MessageMetadata).inboxMessageIds).toEqual([own.message.id])
  for (const { message } of forged) {
    const [row] = await db.select().from(inbox).where(eq(inbox.id, message.id))
    expect(row!.deliveredAt).toBeNull()
  }
})

test('the agents of all parked flows are those the rule for one agent holds for', async () => {
  const { id, agentId } = await parkedStream()
  const states: Array<[SQL, boolean]> = [
    [sql`SELECT 1`, true],
    [sql`UPDATE work_streams SET status = 'active' WHERE id = ${id}`, false],
    [sql`UPDATE work_streams SET pause = '{}' WHERE id = ${id}`, false],
    [sql`UPDATE work_stream_flow_runs SET activated = false WHERE work_stream_id = ${id}`, false],
    [sql`UPDATE work_stream_flow_runs SET attempt_agents = '{}' WHERE work_stream_id = ${id}`, false],
    [
      sql`UPDATE work_stream_flow_runs SET state = jsonb_set(state, '{status}', '"paused"') WHERE work_stream_id = ${id}`,
      false,
    ],
  ]
  const rollback = new Error('rollback')
  for (const [change, parked] of states)
    await db
      .transaction(async (tx) => {
        await tx.execute(change)
        const [row] = await tx.execute(sql`SELECT ${boundToParkedFlowSql(sql`${agentId}::uuid`)} AS one,
          ${agentId}::uuid IN (${agentsOfParkedFlowsSql()}) AS all`)
        expect(row).toEqual({ one: parked, all: parked })
        throw rollback
      })
      .catch((error) => {
        if (error !== rollback) throw error
      })
})

test('many messages are checked together with the same result as one by one, inside one transaction', async () => {
  const { id: parkedId, agentId: parkedAgentId } = await parkedStream()
  const [free] = await db.insert(agents).values({ agentTypeId: profile, squadId, status: 'idle' }).returning()
  const parkedFlow = { workStreamId: parkedId, flowVersion: 1, attemptId: 1 }
  const mail = (recipientId: string | null, metadata: Record<string, unknown> = {}, senderType = 'system') => ({
    id: randomUUID(),
    recipientId,
    senderType,
    metadata,
  })
  const cases: Array<[ReturnType<typeof mail>, boolean]> = [
    [mail(free!.id), true],
    [mail(parkedAgentId), false],
    [mail(parkedAgentId.toUpperCase()), false],
    [mail(parkedAgentId, { assistantForPerson: true }, 'agent'), true],
    [mail(free!.id, { source: 'work-stream-resume', workStreamId: competitorId }), true],
    [mail(free!.id, { source: 'work-stream-resume', workStreamId: parkedId }), false],
    [mail(free!.id, { source: 'work-stream-resume', workStreamId: 'no stream' }), false],
    [mail(free!.id, { source: 'workflow', workStreamReadmission: true, ...parkedFlow }), false],
    [mail(free!.id, { source: 'workflow-wait-resolution', ...parkedFlow }), false],
    [mail(free!.id, { source: 'work-stream-continuation', ...parkedFlow }), false],
    [mail(free!.id, { source: 'merge-finish', reason: 'refused', ...parkedFlow }), false],
    [mail(free!.id, { source: 'merge-review-approval', waitId: randomUUID(), ...parkedFlow }), false],
    [mail(free!.id, { source: 'delivery-readiness', ...parkedFlow }), false],
    [mail(free!.id, { source: 'recovery-decision' }), false],
    [mail(free!.id, { source: 'integration-notification' }), false],
    [mail(free!.id, { source: 'integration-output', integrationDeliveryId: randomUUID() }), false],
    [mail(free!.id, { source: 'agent-question-answer' }), true],
    [mail('not an agent'), true],
    [mail(null), true],
    [mail(free!.id), true],
  ]
  const all = cases.map(([message]) => message)
  const accepted = cases.filter(([, current]) => current).map(([message]) => message)

  const oneByOne = []
  for (const message of all) if (await isCurrentFlowMessage(message)) oneByOne.push(message)
  expect(oneByOne).toEqual(accepted)

  // A check that asks the pool instead of the transaction it was given is refused by the test preload.
  let parkedReads = 0
  setDatabaseQueryObserverForTest((query) => {
    if (query.includes('parked_binding')) parkedReads++
  })
  try {
    expect(await db.transaction((tx) => currentFlowMessages(all, tx))).toEqual(accepted)
  } finally {
    setDatabaseQueryObserverForTest(undefined)
  }
  expect(parkedReads).toBe(1)
})

test('an Assistant’s message wakes a dormant agent of a parked stream, as a person’s chat does', async () => {
  const { agentId, execution: held } = await parkedStream()
  await db.update(executions).set({ status: 'stopped', endedAt: new Date() }).where(eq(executions.id, held.id))
  await db
    .update(executionAdmissionReservations)
    .set({ state: 'released' })
    .where(eq(executionAdmissionReservations.executionId, held.id))
  await db
    .update(agents)
    .set({ status: 'dormant', dormantAt: new Date(Date.now() - 60_000), metadata: { dormancyEpisodeId: randomUUID() } })
    .where(eq(agents.id, agentId))
  const row = await assistantMail(agentId, 'message')
  expect(row.deliveredAt).not.toBeNull()
  const turn = await openChatTurn(agentId)
  expect(await executionHeldByParkedStream(turn.id, agentId)).toBe(false)
})

test('an Assistant’s message to an agent of an active stream is ordinary mail: no person mark', async () => {
  const { id, agentId, execution } = await parkedStream()
  await freeSlot()
  await db.update(workStreams).set({ status: 'active' }).where(eq(workStreams.id, id))
  const row = await assistantMail(agentId, 'message')
  expect(row.deliveredAt).not.toBeNull()
  const turns = await db.select().from(executions).where(eq(executions.agentId, agentId))
  expect(turns.map((turn) => turn.startedByPersonChat)).toEqual([false])
  expect(turns[0]!.id).toBe(execution.id)
})

test('an answer to a parked agent is held without a turn, shown as waiting live, and delivered in the admission batch', async () => {
  const { createAgentQuestion, answerAgentQuestion } = await import('../agents/questions')
  const { reconcileQuestionAnswerDeliveriesOnce, waitForQuestionAnswerDeliveryDrains, ANSWER_HELD_FOR_ADMISSION } =
    await import('../agents/question-answer-delivery')
  const { awaitingCapacityForAgent } = await import('./arrivals')
  const { id, agentId, execution } = await parkedStream()
  const question = await createAgentQuestion(
    { agentId, executionId: execution.id },
    { questions: [{ id: 'color', type: 'text', question: 'Pick a color?' }] },
    { blocking: false }
  )
  const changes: Array<{ workStreamId: string; agentIds: string[]; parked?: boolean }> = []
  const off = eventEmitter.on('workStreamArrivals.changed', (data) => {
    changes.push(data)
  })
  try {
    await answerAgentQuestion(question.id, 'Blue', admin.id)
    await waitForQuestionAnswerDeliveryDrains()
    await reconcileQuestionAnswerDeliveriesOnce({ questionId: question.id })
  } finally {
    off()
  }

  // Held: the question is closed, the answer waits in the inbox and the ledger, and no turn took it.
  const [held] = await db.select().from(agentQuestions).where(eq(agentQuestions.id, question.id))
  expect(held).toMatchObject({
    status: 'answered',
    answerDeliveryStatus: 'pending',
    answerDeliveryNextAttemptAt: null,
    answerDeliveryLastError: ANSWER_HELD_FOR_ADMISSION,
    answerDeliveryAttemptCount: 0,
  })
  const [answerRow] = await db
    .select()
    .from(inbox)
    .where(eq(inbox.idempotencyKey, `agent-question-answer:v1:${question.id}`))
  expect(answerRow!.deliveredAt).toBeNull()
  // The open chat is told over the realtime channel the moment the answer is recorded.
  expect(changes).toContainEqual(expect.objectContaining({ workStreamId: id, agentIds: [agentId], parked: true }))
  const awaiting = await awaitingCapacityForAgent(agentId)
  // The answer, plus the held assignment turn the agent got before it was parked.
  expect(awaiting?.items).toContainEqual(expect.objectContaining({ kind: 'answer', origin: 'person' }))
  expect(awaiting?.items).toContainEqual(expect.objectContaining({ id: `execution:${execution.id}` }))
  expect((await Execution.mustFind(execution.id)).status).toBe('queued')
  expect(await executionHeldByParkedStream(execution.id, agentId)).toBe(true)
  // Repeated sweeps while parked spend no retries.
  await reconcileQuestionAnswerDeliveriesOnce({ questionId: question.id })
  expect((await db.select().from(agentQuestions).where(eq(agentQuestions.id, question.id)))[0]).toMatchObject({
    answerDeliveryStatus: 'pending',
    answerDeliveryAttemptCount: 0,
  })

  // Admission: one turn carries the readmission notice and the answer; the question settles by its receipt.
  await freeSlot()
  await promoteEligibleQueuedStreams(squadId)
  expect((await WorkStream.mustFind(id)).status).toBe('active')
  const [settled] = await db.select().from(agentQuestions).where(eq(agentQuestions.id, question.id))
  expect(settled!.answerDeliveryStatus).toBe('delivered')
  const turn = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.agentId, agentId),
        sql`${messages.metadata}->'inboxMessageIds' @> ${JSON.stringify([answerRow!.id])}::jsonb`
      )
    )
  expect(turn).toHaveLength(1)
  expect(settled!.answerDeliveryMessageId).toBe(turn[0]!.id)
  expect(await awaitingCapacityForAgent(agentId)).toBeNull()
})

test('the reconciler reports a running turn on a parked stream that no person started, and only that', async () => {
  const { id, agentId, execution } = await parkedStream()
  await db.update(executions).set({ status: 'running' }).where(eq(executions.id, execution.id))
  try {
    const violations = await checkParkedExecutionInvariant()
    expect(violations).toContainEqual(
      expect.objectContaining({ executionId: execution.id, agentId, workStreamId: id, squadId })
    )
    const alerts = await db
      .select()
      .from(inbox)
      .where(eq(inbox.idempotencyKey, `parked-execution-invariant:v1:${execution.id}`))
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toMatchObject({ recipientType: 'system', recipientId: SYSTEM_RECIPIENT_ID })
    expect(alerts[0]!.content).toContain(id)

    // A person's chat turn is the allowed exception.
    await db.update(executions).set({ startedByPersonChat: true }).where(eq(executions.id, execution.id))
    expect((await checkParkedExecutionInvariant()).map((row) => row.executionId)).not.toContain(execution.id)
  } finally {
    await db.update(executions).set({ status: 'completed', endedAt: new Date() }).where(eq(executions.id, execution.id))
  }
})

test('a manual admission of parked work delivers what was held as one batch', async () => {
  const { id, agentId } = await parkedStream()
  const sent = await InboxMessage.sendOnce(
    {
      recipientType: 'agent',
      recipientId: agentId,
      senderType: 'user',
      senderId: admin.id,
      subject: 'Heads up',
      content: 'The API moved to v2.',
    },
    `${prefix}:manual:${randomUUID()}`
  )
  expect((await db.select().from(inbox).where(eq(inbox.id, sent.message.id)))[0]!.deliveredAt).toBeNull()
  await freeSlot()
  await (await WorkStream.mustFind(id)).update({ status: 'active' })
  expect((await WorkStream.mustFind(id)).status).toBe('active')
  const [after] = await db.select().from(inbox).where(eq(inbox.id, sent.message.id))
  expect(after!.deliveredAt).not.toBeNull()
  const arrivals = await db.select().from(workStreamArrivals).where(eq(workStreamArrivals.workStreamId, id))
  expect(arrivals.find((arrival) => arrival.inboxMessageId === sent.message.id)).toBeDefined()
  expect((await listPendingArrivals(id)).find((arrival) => arrival.inboxMessageId === sent.message.id)).toBeUndefined()
})

// Round 2 of the review: a person's follow-on actions in a chat keep the turn theirs, and held turns
// that are not inbox mail are visible and ask for capacity.

/** A person's chat on the parked stream, after its held assignment turn was cleared out of the way. */
async function personChatTurn(agentId: string, held: Execution, content: string) {
  await held.stop()
  const response = await app.request(`/api/agents/${agentId}/message`, {
    method: 'POST',
    headers: { ...authHeaders(admin.token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ content }),
  })
  expect(response.status).toBe(200)
  const [turn] = await db
    .select()
    .from(executions)
    .where(and(eq(executions.agentId, agentId), eq(executions.status, 'queued')))
  expect(turn!.startedByPersonChat).toBe(true)
  const [message] = await db
    .select()
    .from(messages)
    .where(and(eq(messages.agentId, agentId), eq(messages.content, content)))
  expect(message).toMatchObject({ pending: true, fromPersonChat: true })
  return turn!
}

/** Pickup's verdict, stopping a claim that passes the parked checks before a model would start. */
async function pickupVerdict(executionId: string) {
  setBoxMigratingLockedCheckForTests(async () => true)
  try {
    return await attemptPickup(await Execution.mustFind(executionId))
  } finally {
    setBoxMigratingLockedCheckForTests()
  }
}

/** Make a queued turn look like a running one (no model runs in these tests). */
async function asRunning(executionId: string) {
  await db.update(executions).set({ status: 'running' }).where(eq(executions.id, executionId))
  return Execution.mustFind(executionId)
}

/** A person's message sent while the chat turn runs: queued on that turn as an interrupt. */
async function personInterrupt(agentId: string, content: string, deliveryMode: 'steer' | 'follow-up' = 'steer') {
  const response = await app.request(`/api/agents/${agentId}/message`, {
    method: 'POST',
    headers: { ...authHeaders(admin.token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, deliveryMode }),
  })
  expect(response.status).toBe(200)
}

/**
 * Run real pickup on a turn and report the mark its claim transaction wrote. The claim is aborted
 * right after the mark (before a model would start), so nothing runs and nothing is committed.
 */
async function claimMark(executionId: string): Promise<{ result: string; marked: boolean | null }> {
  let marked: boolean | null = null
  setPickupExecutionLockedHookForTests(async (tx, execution) => {
    const [row] = await tx
      .select({ mark: executions.startedByPersonChat })
      .from(executions)
      .where(eq(executions.id, execution.id))
    marked = row?.mark ?? null
    throw new Error('stop the claim before a model starts')
  })
  try {
    const result = await attemptPickup(await Execution.mustFind(executionId))
    return { result, marked }
  } finally {
    setPickupExecutionLockedHookForTests()
  }
}

async function queuedTurn(agentId: string) {
  const [turn] = await db
    .select()
    .from(executions)
    .where(and(eq(executions.agentId, agentId), eq(executions.status, 'queued')))
  return turn!
}

test('Send now stops a running chat turn on a parked stream and starts, marked, the turn with the person message', async () => {
  const { id, agentId, execution } = await parkedStream()
  const chat = await personChatTurn(agentId, execution, 'Look at the rollback.')
  const running = await asRunning(chat.id)
  await personInterrupt(agentId, 'Stop and look at the migration first.')
  // Send now asks the running turn to stop; with no live runner here, the stop is applied directly.
  const stop = spyOn(Execution.prototype, 'requestStopWithSignal').mockImplementation(async function (this: Execution) {
    await this.stop()
    return true
  })
  try {
    const agent = await Agent.mustFind(agentId)
    expect(await agent.sendQueuedNow({ settleTimeoutMs: 2_000, pollMs: 50 })).toEqual({ ok: true, code: 'started' })
    expect(stop).toHaveBeenCalled()
  } finally {
    stop.mockRestore()
  }
  expect((await Execution.mustFind(running.id)).status).toBe('stopped')
  const replacement = await queuedTurn(agentId)
  expect(replacement.id).not.toBe(chat.id)
  expect(replacement.startedByPersonChat).toBe(false)
  expect(await claimMark(replacement.id)).toEqual({ result: 'lost-race', marked: true })
  expect((await WorkStream.mustFind(id)).status).toBe('queued')
  await (await Execution.mustFind(replacement.id)).stop()
})

test("the runner's stranded-message requeue after a person's chat turn starts as the person's turn", async () => {
  const { AgentRunner } = await import('../../entities/agent-runners/base')
  const { agentId, execution } = await parkedStream()
  const chat = await personChatTurn(agentId, execution, 'One more thing about the API.')
  const running = await asRunning(chat.id)
  await personInterrupt(agentId, 'And check the error codes.')
  // The chat turn settles with that message still pending: the runner's own requeue path runs.
  const agent = await Agent.mustFind(agentId)
  const requeue = (AgentRunner.prototype as unknown as Record<string, (usage: unknown) => Promise<boolean>>)[
    'requeueIfPendingMessagesRemain'
  ]!
  expect(await requeue.call({ agent, execution: running, admissionLease: null }, {})).toBe(true)
  const requeued = await queuedTurn(agentId)
  expect(requeued.id).not.toBe(chat.id)
  expect(await executionHeldByParkedStream(requeued.id, agentId)).toBe(false)
  expect(await claimMark(requeued.id)).toEqual({ result: 'lost-race', marked: true })
  await (await Execution.mustFind(requeued.id)).stop()
})

test("a person's pending follow-up does not let an automatic turn run; it starts only the turn that opens with it", async () => {
  const { agentId, execution } = await parkedStream()
  await execution.stop()
  const agent = await Agent.mustFind(agentId)
  // A person's follow-up, left pending after its turn was stopped.
  await personInterrupt(agentId, 'When you are done, summarize.', 'follow-up')
  await (await Execution.mustFind((await queuedTurn(agentId)).id)).stop()
  // An automatic turn with its own message: held, whatever the person left pending.
  await agent.sendMessage('Monitor: the build finished.', { metadata: { source: 'monitor' } as never })
  const monitorTurn = await queuedTurn(agentId)
  expect(await pickupVerdict(monitorTurn.id)).toBe('work-stream-parked')
  await (await Execution.mustFind(monitorTurn.id)).stop()
  // An empty turn whose opening claim takes the automatic steer row, not the follow-up: held.
  const behindSteer = await agent.queueExecution({})
  expect(await pickupVerdict(behindSteer.id)).toBe('work-stream-parked')
  await behindSteer.stop()
  // Once the automatic row is taken in, the opening claim is the person's follow-up: a person's turn.
  await db
    .update(messages)
    .set({ pending: false, injectedAt: new Date() })
    .where(and(eq(messages.agentId, agentId), eq(messages.fromPersonChat, false), eq(messages.pending, true)))
  const opensWithFollowUp = await agent.queueExecution({})
  expect(await claimMark(opensWithFollowUp.id)).toEqual({ result: 'lost-race', marked: true })
  await opensWithFollowUp.stop()
})

test("Continue after a person's chat turn halted runs at once on a parked stream", async () => {
  const { id, agentId, execution } = await parkedStream()
  const chat = await personChatTurn(agentId, execution, 'Try that again.')
  await (await asRunning(chat.id)).transitionTo({ kind: 'failed', error: 'rate limited' })
  await db
    .update(agents)
    .set({
      status: 'waiting-input',
      questionData: { questions: [{ id: 'rate_limit', question: 'Rate limited.', type: 'text' }] } as never,
    })
    .where(eq(agents.id, agentId))
  const response = await app.request(`/api/agents/${agentId}/continue`, {
    method: 'POST',
    headers: authHeaders(admin.token),
  })
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ resumed: true })
  const resumed = await queuedTurn(agentId)
  expect(resumed.startedByPersonChat).toBe(true)
  expect(await pickupVerdict(resumed.id)).not.toBe('work-stream-parked')
  expect((await WorkStream.mustFind(id)).status).toBe('queued')
  await (await Execution.mustFind(resumed.id)).stop()
})

test('a monitor turn on a parked agent is held, shown in its chat and asks for capacity past an open wait', async () => {
  const { streamsWantingCapacity, awaitingCapacityForAgent, pendingArrivalCounts } = await import('./arrivals')
  const { openWait } = await import('./waits')
  const { id, agentId, execution } = await parkedStream()
  await execution.stop()
  await openWait(db, { workStreamId: id, type: 'manual', message: 'Hold on.' })
  expect((await streamsWantingCapacity(db, [id])).has(id)).toBe(false)

  const changes: Array<{ workStreamId: string; parked?: boolean }> = []
  const off = eventEmitter.on('workStreamArrivals.changed', (data) => {
    changes.push(data)
  })
  let turnId: string
  try {
    const agent = await Agent.mustFind(agentId)
    await agent.sendMessage('Monitor: the build finished with 2 failures.', {
      metadata: { source: 'monitor' } as never,
    })
    const [turn] = await db
      .select()
      .from(executions)
      .where(and(eq(executions.agentId, agentId), eq(executions.status, 'queued')))
    turnId = turn!.id
  } finally {
    off()
  }
  expect(await pickupVerdict(turnId)).toBe('work-stream-parked')
  // Announced live, listed as a held turn, counted, and the stream asks for capacity despite the wait.
  expect(changes).toContainEqual(expect.objectContaining({ workStreamId: id, parked: true }))
  const held = await awaitingCapacityForAgent(agentId)
  expect(held?.items).toContainEqual(
    expect.objectContaining({ id: `execution:${turnId}`, preview: expect.stringContaining('build finished') })
  )
  expect((await pendingArrivalCounts(db, [id])).get(id)).toBeGreaterThanOrEqual(1)
  expect((await streamsWantingCapacity(db, [id])).has(id)).toBe(true)

  // A slot frees: admission takes the stream past its manual wait, and pickup no longer holds the turn.
  await freeSlot()
  await promoteEligibleQueuedStreams(squadId)
  expect((await WorkStream.mustFind(id)).status).toBe('active')
  expect(await executionHeldByParkedStream(turnId, agentId)).toBe(false)
  await (await Execution.mustFind(turnId)).stop()
})

test('CI mail accepted while the stream is active and parked before pickup is held until admission', async () => {
  await db.update(workStreams).set({ status: 'queued' }).where(eq(workStreams.id, competitorId))
  const id = await db.transaction(async (tx) => {
    const [stream] = await tx.insert(workStreams).values({ squadId, title: prefix, status: 'active' }).returning()
    const run = await attachFlow(tx, stream!, { kind: 'inline', definition: flow })
    await dispatchFlow(tx, stream!, run, [])
    return stream!.id
  })
  await ensureFlowDispatch(id)
  const agentId = (await getFlow(id))!.attemptAgents['1']!
  const [assignment] = await db
    .select()
    .from(executions)
    .where(and(eq(executions.agentId, agentId), eq(executions.status, 'queued')))
  await new Execution(assignment!).stop()
  // The event is accepted while the stream is active: a turn is queued for it.
  const sent = await InboxMessage.sendOnce(
    {
      recipientType: 'agent',
      recipientId: agentId,
      senderType: 'system',
      subject: 'CI failed',
      content: 'Tests failed on the delivery pull request.',
      metadata: { source: 'workflow-run', workStreamId: id, conclusion: 'failure' },
      deferDelivery: true,
    },
    `${prefix}:race:${randomUUID()}`
  )
  const { deliverInboxMessagesToAgent } = await import('../inbox/inboxDelivery')
  await deliverInboxMessagesToAgent(agentId)
  expect((await db.select().from(inbox).where(eq(inbox.id, sent.message.id)))[0]!.deliveredAt).not.toBeNull()
  const [turn] = await db
    .select()
    .from(executions)
    .where(and(eq(executions.agentId, agentId), eq(executions.status, 'queued')))
  // Before pickup the stream is parked and its slot given away.
  await db.update(workStreams).set({ status: 'queued' }).where(eq(workStreams.id, id))
  await db.update(workStreams).set({ status: 'active' }).where(eq(workStreams.id, competitorId))
  expect(await pickupVerdict(turn!.id)).toBe('work-stream-parked')
  const { streamsWantingCapacity } = await import('./arrivals')
  expect((await streamsWantingCapacity(db, [id])).has(id)).toBe(true)
  await freeSlot()
  await promoteEligibleQueuedStreams(squadId)
  expect((await WorkStream.mustFind(id)).status).toBe('active')
  expect(await pickupVerdict(turn!.id)).not.toBe('work-stream-parked')
  await (await Execution.mustFind(turn!.id)).stop()
})

test('a person is a signed-in user or the bootstrap-password session; agents and system tokens are not', async () => {
  const { isPersonIdentity } = await import('../rbac')
  expect(isPersonIdentity({ type: 'user', userId: admin.id } as never)).toBe(true)
  expect(isPersonIdentity({ type: 'legacy' })).toBe(true)
  expect(isPersonIdentity({ type: 'agent', agentId: randomUUID(), squadId } as never)).toBe(false)
  expect(isPersonIdentity({ type: 'system', systemTokenId: randomUUID(), name: 'x', scopes: [] })).toBe(false)
  expect(isPersonIdentity(undefined)).toBe(false)
})

test('Continue on a halted agent of a parked stream resumes it held: said in the response and shown in its chat', async () => {
  const { awaitingCapacityForAgent } = await import('./arrivals')
  const { id, agentId, execution } = await parkedStream()
  await execution.stop()
  await db
    .update(agents)
    .set({
      status: 'waiting-input',
      questionData: { questions: [{ id: 'rate_limit', question: 'Rate limited.', type: 'text' }] } as never,
    })
    .where(eq(agents.id, agentId))
  const response = await app.request(`/api/agents/${agentId}/continue`, {
    method: 'POST',
    headers: authHeaders(admin.token),
  })
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ resumed: true, heldUntilAdmission: true })
  const [turn] = await db
    .select()
    .from(executions)
    .where(and(eq(executions.agentId, agentId), eq(executions.status, 'queued')))
  expect(await pickupVerdict(turn!.id)).toBe('work-stream-parked')
  expect((await awaitingCapacityForAgent(agentId))?.items).toContainEqual(
    expect.objectContaining({ id: `execution:${turn!.id}`, preview: expect.stringContaining('admitted') })
  )
  expect((await WorkStream.mustFind(id)).status).toBe('queued')
  await (await Execution.mustFind(turn!.id)).stop()
})

// Stream 1883 against the person-chat release rule: a pending person message lets pickup start a
// turn as the person's, so a held turn must never sit queued beside one, and a person's chat turn
// takes in only what a person sent.

/** A chat turn that is running: marked, its opening message taken in, a follow-up still pending. */
async function runningChatWithFollowUp(agentId: string, opening: string, followUp: string) {
  await chatAsPerson(agentId, opening)
  const chat = await openChatTurn(agentId)
  await db.update(executions).set({ status: 'running' }).where(eq(executions.id, chat.id))
  await deliverTurn(chat)
  await chatAsPerson(agentId, followUp)
  return chat
}

/** What a person turn would take in when it starts: claim as the running turn, then put the claim back. */
async function claimedAsRunning(executionId: string, agentId: string) {
  await db
    .update(executions)
    .set({ status: 'running', startedByPersonChat: true })
    .where(eq(executions.id, executionId))
  return (await claimInitialPendingMessagesForSessionDelivery(agentId)).map((row) => row.content)
}

for (const path of ['Send now', 'the stranded requeue'] as const)
  test(`${path} with a held turn set aside answers the person in a turn of its own; the held turn stays held`, async () => {
    const { agentId, execution: held } = await parkedStream()
    const agent = await Agent.mustFind(agentId)
    const chat = await runningChatWithFollowUp(agentId, 'Look at the logs.', 'And the rollback, please.')
    // Something automatic arrives during the chat: it goes with the held turn.
    await agent.sendMessage('Monitor: build finished.')
    expect((await pendingRowsOf(held.id)).map((row) => row.content)).toContain('Monitor: build finished.')

    // The chat turn ends with the person's follow-up still pending: the held turn is not put back,
    // or pickup would start it as the person's turn with everything it carries.
    if (path === 'Send now') {
      await (await Execution.mustFind(chat.id)).stop()
      expect(await agent.sendQueuedNow({ settleTimeoutMs: 1_000, pollMs: 50 })).toEqual({ ok: true, code: 'started' })
    } else {
      await (await Execution.mustFind(chat.id)).complete()
      await agent.queueExecution({})
    }
    expect((await Execution.mustFind(held.id)).status).toBe('set-aside')
    const [answer] = await db
      .select()
      .from(executions)
      .where(and(eq(executions.agentId, agentId), eq(executions.status, 'queued')))
    expect(answer!.id).not.toBe(held.id)
    expect(await pickupVerdict(answer!.id)).not.toBe('work-stream-parked')
    // It takes in only the person's follow-up.
    expect(await claimedAsRunning(answer!.id, agentId)).toEqual(['And the rollback, please.'])

    // When it ends, the held turn is back in the queue and held, with what it carried.
    await (await Execution.mustFind(answer!.id)).complete()
    const back = await Execution.mustFind(held.id)
    expect(back.status).toBe('queued')
    expect(await pickupVerdict(held.id)).toBe('work-stream-parked')
    expect((await pendingRowsOf(held.id)).map((row) => row.content)).toContain('Monitor: build finished.')
    await back.stop()
  })

test('a held turn that a pending person message would release is still set aside, never joined', async () => {
  const { agentId, execution: assignment } = await parkedStream()
  // An empty held turn (Continue, a bare nudge) with nothing automatic pending: under pickup's rule a
  // person's pending message would make it the person's turn.
  await assignment.stop()
  await db
    .update(messages)
    .set({ pending: false, injectedAt: new Date() })
    .where(and(eq(messages.agentId, agentId), eq(messages.pending, true)))
  const held = await (await Agent.mustFind(agentId)).queueExecution({})
  const [stoppedChat] = await db
    .insert(executions)
    .values({ agentId, status: 'stopped', startedByPersonChat: true, endedAt: new Date() })
    .returning()
  await db.insert(messages).values({
    agentId,
    role: 'human',
    content: 'Left over from before.',
    pending: true,
    fromPersonChat: true,
    metadata: { executionId: stoppedChat!.id },
  })
  expect(await executionHeldByParkedStream(held.id, agentId)).toBe(false)

  await chatAsPerson(agentId, 'Are you there?')
  const chat = await openChatTurn(agentId)
  expect(chat.id).not.toBe(held.id)
  expect((await Execution.mustFind(held.id)).status).toBe('set-aside')
  expect((await Execution.mustFind(held.id)).startedByPersonChat).toBe(false)
  // The chat turn takes in the person's messages and nothing the held turn carries.
  const taken = await claimedAsRunning(chat.id, agentId)
  expect(taken.sort()).toEqual(['Are you there?', 'Left over from before.'])
  await (await Execution.mustFind(chat.id)).complete()
  expect((await Execution.mustFind(held.id)).status).toBe('queued')
  await (await Execution.mustFind(held.id)).stop()
})

test("a held turn superseded after a chat halts keeps its rows out of the person's next chat turn", async () => {
  const { agentId, execution: held } = await parkedStream()
  const agent = await Agent.mustFind(agentId)
  const assignment = (await pendingRowsOf(held.id)).map((row) => row.content)
  expect(assignment.length).toBeGreaterThan(0)
  await chatAsPerson(agentId, 'Can you check something for me?')
  const first = await openChatTurn(agentId)
  await db.update(executions).set({ status: 'running' }).where(eq(executions.id, first.id))
  await deliverTurn(first)
  // The chat turn halts asking the person something; the held turn is back in the queue.
  await (
    await Execution.mustFind(first.id)
  ).transitionTo({
    kind: 'completed',
    agent: { status: 'waiting-input', questionData: { questions: [{ id: 'q', type: 'text', question: 'Which?' }] } },
  })
  expect((await Execution.mustFind(held.id)).status).toBe('queued')
  // Something automatic arrives: the waiting-input path supersedes the held turn with a new one.
  await agent.sendMessage('Monitor: deploy finished.')
  expect((await Execution.mustFind(held.id)).status).toBe('completed')

  // The person answers: the new held turn is set aside, and the chat turn takes in only the answer.
  await chatAsPerson(agentId, 'The second one.')
  const second = await openChatTurn(agentId)
  const taken = await claimedAsRunning(second.id, agentId)
  expect(taken).toEqual(['The second one.'])
  for (const content of assignment) expect(taken).not.toContain(content)
  await (await Execution.mustFind(second.id)).stop()
})

test('a set-aside turn still shows as held and asks for capacity while the chat runs', async () => {
  const { awaitingCapacityForAgent, streamsWantingCapacity } = await import('./arrivals')
  const { id, agentId, execution: held } = await parkedStream()
  await chatAsPerson(agentId, 'Hi.')
  const chat = await openChatTurn(agentId)
  expect((await Execution.mustFind(held.id)).status).toBe('set-aside')
  expect((await awaitingCapacityForAgent(agentId))?.items).toContainEqual(
    expect.objectContaining({ id: `execution:${held.id}` })
  )
  expect((await streamsWantingCapacity(db, [id])).has(id)).toBe(true)
  await chat.stop()
})

test('a held turn waiting for maintenance is set aside the same way and comes back queued', async () => {
  const { agentId, execution: held } = await parkedStream()
  await db.update(executions).set({ status: 'waiting-maintenance' }).where(eq(executions.id, held.id))
  await db
    .update(executionAdmissionReservations)
    .set({ state: 'waiting-maintenance' })
    .where(eq(executionAdmissionReservations.executionId, held.id))
  await chatAsPerson(agentId, 'Quick one.')
  const chat = await openChatTurn(agentId)
  expect((await Execution.mustFind(held.id)).status).toBe('set-aside')
  await deliverTurn(chat)
  await finishChatTurn(chat)
  expect((await Execution.mustFind(held.id)).status).toBe('queued')
  expect((await currentReservationOf(agentId))?.executionId).toBe(held.id)
  await (await Execution.mustFind(held.id)).stop()
})

test('two person chats at once open one chat turn and set the held turn aside once', async () => {
  const { agentId, execution: held } = await parkedStream()
  await Promise.all([chatAsPerson(agentId, 'One.'), chatAsPerson(agentId, 'Two.')])
  const chat = await openChatTurn(agentId)
  expect((await pendingRowsOf(chat.id)).map((row) => row.content).sort()).toEqual(['One.', 'Two.'])
  const aside = await db
    .select()
    .from(executions)
    .where(and(eq(executions.agentId, agentId), eq(executions.status, 'set-aside')))
  expect(aside.map((row) => row.id)).toEqual([held.id])
  await chat.stop()
})

test('Continue on a halted agent whose held turn is queued clears the halt and reports it held', async () => {
  const { agentId, execution: held } = await parkedStream()
  await db
    .update(agents)
    .set({
      status: 'waiting-input',
      questionData: { questions: [{ id: 'rate_limit', question: 'Rate limited.', type: 'text' }] } as never,
    })
    .where(eq(agents.id, agentId))
  const response = await app.request(`/api/agents/${agentId}/continue`, {
    method: 'POST',
    headers: authHeaders(admin.token),
  })
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ resumed: true, heldUntilAdmission: true })
  expect((await Agent.mustFind(agentId)).status).toBe('idle')
  // No second turn: the held one resumes the step on admission.
  const active = await db
    .select()
    .from(executions)
    .where(and(eq(executions.agentId, agentId), eq(executions.status, 'queued')))
  expect(active.map((row) => row.id)).toEqual([held.id])
  await (await Execution.mustFind(held.id)).stop()
})

// Stream 1883 against phase 4 round 3: a turn is a person's only when its opening claim takes a
// person's message. Rows bound to a set-aside turn are left out of that rule, as the claim leaves them out.

/** The person's chat turn runs, takes in its opening message, and a person's follow-up is queued on it. */
async function chatTurnWithFollowUp(agentId: string, followUp: string) {
  await chatAsPerson(agentId, 'Quick question.')
  const chat = await asRunning((await openChatTurn(agentId)).id)
  await deliverTurn(chat)
  await personInterrupt(agentId, followUp, 'follow-up')
  return chat
}

test("a person's follow-up behind the held turn's own steer rows opens a person's turn while the held turn is aside", async () => {
  const { id, agentId, execution: held } = await parkedStream()
  expect((await pendingRowsOf(held.id)).length).toBeGreaterThan(0)
  const chat = await chatTurnWithFollowUp(agentId, 'And the rollback?')
  await (await Execution.mustFind(chat.id)).complete()
  // The held turn's steer rows are not a new turn's opening claim, so the follow-up is: the held turn
  // stays aside, and the turn queued for the follow-up is the person's and takes in only it.
  expect((await Execution.mustFind(held.id)).status).toBe('set-aside')
  const answer = await (await Agent.mustFind(agentId)).queueExecution({})
  expect(await pickupVerdict(answer.id)).not.toBe('work-stream-parked')
  expect(await claimedAsRunning(answer.id, agentId)).toEqual(['And the rollback?'])
  await (await Execution.mustFind(answer.id)).complete()
  expect((await Execution.mustFind(held.id)).status).toBe('queued')
  expect(await pickupVerdict(held.id)).toBe('work-stream-parked')
  expect((await WorkStream.mustFind(id)).status).toBe('queued')
  await (await Execution.mustFind(held.id)).stop()
})

test("a person's follow-up behind other automatic steer rows does not keep the held turn aside", async () => {
  const { agentId, execution: held } = await parkedStream()
  // An automatic steer row bound to no set-aside turn (left by an earlier turn): a new turn opens with
  // it, so the follow-up behind it makes no person's turn and must not hold the held turn back.
  const [earlier] = await db.insert(executions).values({ agentId, status: 'stopped', endedAt: new Date() }).returning()
  const chat = await chatTurnWithFollowUp(agentId, 'Later, the docs.')
  await db.insert(messages).values({
    agentId,
    role: 'human',
    content: 'Monitor: lint finished.',
    pending: true,
    metadata: { executionId: earlier!.id, deliveryMode: 'steer' },
  })
  await (await Execution.mustFind(chat.id)).complete()
  expect((await Execution.mustFind(held.id)).status).toBe('queued')
  expect(await executionHeldByParkedStream(held.id, agentId)).toBe(true)
  await (await Execution.mustFind(held.id)).stop()
})

test('admission while the held turn waits aside for a person message puts it back and lets it run', async () => {
  const { id, agentId, execution: held } = await parkedStream()
  const chat = await chatTurnWithFollowUp(agentId, 'One more.')
  await (await Execution.mustFind(chat.id)).complete()
  expect((await Execution.mustFind(held.id)).status).toBe('set-aside')
  await freeSlot()
  await promoteEligibleQueuedStreams(squadId)
  expect((await WorkStream.mustFind(id)).status).toBe('active')
  expect((await Execution.mustFind(held.id)).status).toBe('queued')
  expect(await executionHeldByParkedStream(held.id, agentId)).toBe(false)
  await (await Execution.mustFind(held.id)).stop()
})

test("a person's turn stopped with automatic rows waiting leaves them a held turn that asks for capacity", async () => {
  const { awaitingCapacityForAgent, streamsWantingCapacity } = await import('./arrivals')
  const { id, agentId, execution } = await parkedStream()
  // The assignment turn is gone but its automatic row is still pending; a person chats.
  await execution.stop()
  await chatAsPerson(agentId, 'Hello?')
  const chat = await asRunning((await openChatTurn(agentId)).id)
  await deliverTurn(chat)
  await chat.stop()
  const [waiting] = await db
    .select()
    .from(executions)
    .where(and(eq(executions.agentId, agentId), eq(executions.status, 'queued')))
  expect(waiting).toBeDefined()
  expect(waiting!.startedByPersonChat).toBe(false)
  expect(await pickupVerdict(waiting!.id)).toBe('work-stream-parked')
  expect((await awaitingCapacityForAgent(agentId))?.items).toContainEqual(
    expect.objectContaining({ id: `execution:${waiting!.id}` })
  )
  expect((await streamsWantingCapacity(db, [id])).has(id)).toBe(true)
  await (await Execution.mustFind(waiting!.id)).stop()
})

test('a person chat sets a held turn aside even when stale state says another turn owns the reservation', async () => {
  const { agentId, execution: held } = await parkedStream()
  const [stale] = await db.insert(executions).values({ agentId, status: 'stopped', endedAt: new Date() }).returning()
  await db
    .update(executionAdmissionReservations)
    .set({ state: 'released' })
    .where(eq(executionAdmissionReservations.executionId, held.id))
  await db.insert(executionAdmissionReservations).values({ agentId, executionId: stale!.id, state: 'queued' })
  const agent = await Agent.mustFind(agentId)
  const chat = await agent.queueExecution({ message: 'Through the edit path.', personChat: true })
  expect((await Execution.mustFind(held.id)).status).toBe('set-aside')
  expect((await currentReservationOf(agentId))?.executionId).toBe(chat.id)
  await deliverTurn(chat)
  await (await Execution.mustFind(chat.id)).stop()
  expect((await Execution.mustFind(held.id)).status).toBe('queued')
  expect((await currentReservationOf(agentId))?.executionId).toBe(held.id)
  await (await Execution.mustFind(held.id)).stop()
})

test("Continue on a person's halted chat turn with a held turn queued sets it aside and runs the retry", async () => {
  const { agentId, execution: held } = await parkedStream()
  await chatAsPerson(agentId, 'Try that again.')
  const chat = await asRunning((await openChatTurn(agentId)).id)
  await deliverTurn(chat)
  await chat.transitionTo({ kind: 'failed', error: 'rate limited' })
  expect((await Execution.mustFind(held.id)).status).toBe('queued')
  await db
    .update(agents)
    .set({
      status: 'waiting-input',
      questionData: { questions: [{ id: 'rate_limit', question: 'Rate limited.', type: 'text' }] } as never,
    })
    .where(eq(agents.id, agentId))
  const response = await app.request(`/api/agents/${agentId}/continue`, {
    method: 'POST',
    headers: authHeaders(admin.token),
  })
  expect(await response.json()).toEqual({ resumed: true })
  expect((await Execution.mustFind(held.id)).status).toBe('set-aside')
  const retry = await queuedTurn(agentId)
  expect(retry.startedByPersonChat).toBe(true)
  await (await Execution.mustFind(retry.id)).stop()
  expect((await Execution.mustFind(held.id)).status).toBe('queued')
  await (await Execution.mustFind(held.id)).stop()
})

test('Send now with a held turn set aside and the chat turn running starts the person turn, not the held one', async () => {
  const { agentId, execution: held } = await parkedStream()
  await chatAsPerson(agentId, 'Look at the logs.')
  const chat = await asRunning((await openChatTurn(agentId)).id)
  await deliverTurn(chat)
  await personInterrupt(agentId, 'Stop, look at the migration first.')
  const stop = spyOn(Execution.prototype, 'requestStopWithSignal').mockImplementation(async function (this: Execution) {
    await this.stop()
    return true
  })
  try {
    expect(await (await Agent.mustFind(agentId)).sendQueuedNow({ settleTimeoutMs: 2_000, pollMs: 50 })).toEqual({
      ok: true,
      code: 'started',
    })
  } finally {
    stop.mockRestore()
  }
  expect((await Execution.mustFind(held.id)).status).toBe('set-aside')
  const answer = await queuedTurn(agentId)
  expect(answer.id).not.toBe(held.id)
  expect(await claimMark(answer.id)).toEqual({ result: 'lost-race', marked: true })
  await (await Execution.mustFind(answer.id)).stop()
})

// Stream 1890: a person's Send now on a parked agent runs as a chat turn, as direct chat does. It never
// joins or consumes a held turn, and held work stays held until admission.

async function sendNowAs(agentId: string, token: string) {
  const response = await app.request(`/api/agents/${agentId}/send-now`, {
    method: 'POST',
    headers: authHeaders(token),
  })
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

/** A held turn still queued beside a person's interrupt that a stopped chat turn left pending. */
async function heldTurnBesidePersonInterrupt() {
  const stream = await parkedStream()
  const agent = await Agent.mustFind(stream.agentId)
  await agent.sendMessage('Monitor: build finished.')
  expect((await pendingRowsOf(stream.execution.id)).map((row) => row.content)).toContain('Monitor: build finished.')
  const [stoppedChat] = await db
    .insert(executions)
    .values({ agentId: stream.agentId, status: 'stopped', startedByPersonChat: true, endedAt: new Date() })
    .returning()
  await db.insert(messages).values({
    agentId: stream.agentId,
    role: 'human',
    content: 'Please answer this first.',
    pending: true,
    fromPersonChat: true,
    metadata: { executionId: stoppedChat!.id, deliveryMode: 'steer' },
  })
  return { ...stream, agent }
}

test("a person's Send now on a parked agent runs at once as a chat turn; held work is delivered once on admission", async () => {
  const { id, agentId, execution: held } = await heldTurnBesidePersonInterrupt()
  const assignment = (await pendingRowsOf(held.id)).map((row) => row.content)

  expect(await sendNowAs(agentId, admin.token)).toEqual({ status: 200, body: { success: true, code: 'started' } })
  // The held turn is set aside, unchanged, and the person's turn of its own starts at once.
  const aside = await Execution.mustFind(held.id)
  expect(aside.status).toBe('set-aside')
  expect(aside.startedByPersonChat).toBe(false)
  const answer = await openChatTurn(agentId)
  expect(answer.id).not.toBe(held.id)
  expect(await pickupVerdict(answer.id)).not.toBe('work-stream-parked')
  expect((await WorkStream.mustFind(id)).status).toBe('queued')
  // It takes in only the person's message.
  expect(await claimedAsRunning(answer.id, agentId)).toEqual(['Please answer this first.'])

  // When it ends, the held turn is back in the queue, still held, with everything it carried.
  await (await Execution.mustFind(answer.id)).complete()
  const back = await Execution.mustFind(held.id)
  expect(back.status).toBe('queued')
  expect(await pickupVerdict(held.id)).toBe('work-stream-parked')
  const heldRows = await pendingRowsOf(held.id)
  expect(heldRows.map((row) => row.content)).toEqual(assignment)
  expect(heldRows.every((row) => row.injectedAt === null)).toBe(true)

  // Admission: the held turn takes in what it held, once, and none of the person's message.
  await freeSlot()
  await promoteEligibleQueuedStreams(squadId)
  expect((await WorkStream.mustFind(id)).status).toBe('active')
  const claimed = (await claimInitialPendingMessagesForSessionDelivery(agentId)).map((row) => row.content)
  expect(claimed).toContain('Monitor: build finished.')
  expect(claimed).not.toContain('Please answer this first.')
  expect(await claimInitialPendingMessagesForSessionDelivery(agentId)).toEqual([])
  await (await Execution.mustFind(held.id)).stop()
})

test("a person's Send now after a chat turn stops opens a marked chat turn; the held turn stays aside", async () => {
  const { agentId, execution: held } = await parkedStream()
  const chat = await runningChatWithFollowUp(agentId, 'Look at the logs.', 'And the rollback, please.')
  await (await Execution.mustFind(chat.id)).stop()

  expect(await sendNowAs(agentId, admin.token)).toEqual({ status: 200, body: { success: true, code: 'started' } })
  expect((await Execution.mustFind(held.id)).status).toBe('set-aside')
  const answer = await openChatTurn(agentId)
  expect(answer.id).not.toBe(chat.id)
  expect(await claimedAsRunning(answer.id, agentId)).toEqual(['And the rollback, please.'])
  await (await Execution.mustFind(answer.id)).complete()
  expect((await Execution.mustFind(held.id)).status).toBe('queued')
  await (await Execution.mustFind(held.id)).stop()
})

test('Send now that is not from a person leaves a held turn queued as before', async () => {
  const { agentId, execution: held, agent } = await heldTurnBesidePersonInterrupt()
  const [runner] = await db.insert(agents).values({ agentTypeId: runnerProfile, squadId, status: 'idle' }).returning()
  const runnerToken = await createTestAgentToken({ agentId: runner!.id, squadId })
  const fromAgent = await sendNowAs(agentId, runnerToken.token)
  if (fromAgent.status === 200) expect(fromAgent.body).toEqual({ success: true, code: 'already_starting' })
  else expect(fromAgent.status).toBe(403)
  // A server-side call carries no person either.
  expect(await agent.sendQueuedNow({ settleTimeoutMs: 1_000, pollMs: 50 })).toEqual({
    ok: true,
    code: 'already_starting',
  })
  const still = await Execution.mustFind(held.id)
  expect(still.status).toBe('queued')
  expect(still.startedByPersonChat).toBe(false)
  const others = await db
    .select()
    .from(executions)
    .where(and(eq(executions.agentId, agentId), inArray(executions.status, ['queued', 'set-aside'])))
  expect(others.map((row) => row.id)).toEqual([held.id])
  await still.stop()
})

test("a person's Send now on an active stream is unchanged: a starting turn claims the interrupts itself", async () => {
  const { id, agentId, execution: held } = await heldTurnBesidePersonInterrupt()
  await freeSlot()
  await promoteEligibleQueuedStreams(squadId)
  expect((await WorkStream.mustFind(id)).status).toBe('active')

  expect(await sendNowAs(agentId, admin.token)).toEqual({
    status: 200,
    body: { success: true, code: 'already_starting' },
  })
  const still = await Execution.mustFind(held.id)
  expect(still.status).toBe('queued')
  expect(still.startedByPersonChat).toBe(false)
  const active = await db
    .select()
    .from(executions)
    .where(and(eq(executions.agentId, agentId), inArray(executions.status, ['queued', 'set-aside'])))
  expect(active.map((row) => row.id)).toEqual([held.id])
  await still.stop()
})
