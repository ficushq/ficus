// Phase 4 of the parked-streams design: nothing automatic runs the agent of a parked work stream.
// Pickup holds every turn a person's chat did not start, mail is not accepted until admission, an
// answer is held and shown as waiting, the reconciler checks the invariant, and admission releases it.
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test'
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
import {
  attemptPickup,
  setBoxMigratingLockedCheckForTests,
  setPickupExecutionLockedHookForTests,
} from '../execution/pickup'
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
