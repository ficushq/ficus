// Phase 4 of the parked-streams design: nothing automatic runs the agent of a parked work stream.
// Pickup holds every turn a person's chat did not start, mail is not accepted until admission, an
// answer is held and shown as waiting, the reconciler checks the invariant, and admission releases it.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { and, eq, inArray, like, sql } from 'drizzle-orm'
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
import { attemptPickup, setBoxMigratingLockedCheckForTests } from '../execution/pickup'
import { attachFlow, dispatchFlow, ensureFlowDispatch, getFlow, isCurrentFlowMessage } from '../workflows/execution'
import { promoteEligibleQueuedStreams } from './admission'
import { listPendingArrivals } from './arrivals'
import {
  checkParkedExecutionInvariant,
  executionHeldByParkedStream,
  parkedFlowStreamForAgent,
  WorkStreamParkedDeliveryError,
} from './parked-crew'
import { pauseWorkStream } from './pause'
import { FlowWaitSupersededError, lockFlowInboxDelivery } from './wait-scope'
import { messageTextForModel } from '../chat/message-context'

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
  expect((await Execution.mustFind(execution.id)).startedByPersonChat).toBe(true)
  expect(await executionHeldByParkedStream(execution.id, agentId)).toBe(false)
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

  // Pickup no longer holds the marked turn. The migration fence stops the claim short of starting a
  // model in the test; it is checked after both parked checks, so reaching it proves they passed.
  setBoxMigratingLockedCheckForTests(async () => true)
  try {
    expect(await attemptPickup(await Execution.mustFind(execution.id))).not.toBe('work-stream-parked')
  } finally {
    setBoxMigratingLockedCheckForTests()
  }
  await (await Execution.mustFind(execution.id)).stop()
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
  const off = eventEmitter.on('workStream.arrivalsChanged', (data) => {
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
  expect(awaiting?.items).toEqual([expect.objectContaining({ kind: 'answer', origin: 'person' })])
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
