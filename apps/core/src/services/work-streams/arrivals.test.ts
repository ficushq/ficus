// The arrivals ledger (phase 1): every path records what arrives for a live stream, active or parked;
// the derived capacity field says which kind of waiting a stream is in; an agent's held-messages line
// lists what is recorded for it while its stream is parked. Nothing here changes who runs.
import { asksToMarkReady } from '../integrations/github/checks-output'
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { eq, inArray, like, sql } from 'drizzle-orm'
import { workflowDefinitionSchema, type WorkflowDefinition } from '@ficus/shared'
import {
  db,
  agents,
  agentTypes,
  inbox,
  integrationOutputDeliveries,
  integrationOutputEvents,
  squads,
  workStreamArrivals,
  workStreams,
  workStreamWaits,
} from '../../db'
import { Agent } from '../../entities/Agent'
import { InboxMessage } from '../../entities/InboxMessage'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { attachFlow, dispatchFlow, ensureFlowDispatch, getFlow } from '../workflows/execution'
import {
  attemptIdOf,
  awaitingCapacityForAgent,
  classifyInboxArrival,
  codeHostEventWantsCapacity,
  listPendingArrivals,
  recordDeliveryArrival,
  settleArrivals,
} from './arrivals'
import { computeWorkStreamCapacity } from './capacity'
import { cleanupTestRbac, createTestAdmin, type TestUser } from '../../test-utils/rbac'

const prefix = `arrivals-${randomUUID()}`
const profile = `${prefix}-profile`
let squadId: string
let person: TestUser
let competitorId: string
let send: ReturnType<typeof spyOn<Agent, 'sendMessage'>>

const flow = workflowDefinitionSchema.parse({
  schemaVersion: 1,
  name: 'Arrivals',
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
  person = await createTestAdmin({ prefix })
  await db.insert(agentTypes).values({ id: profile, name: 'Arrivals worker', model: 'x', systemPrompt: 'Test.' })
  const [squad] = await db
    .insert(squads)
    .values({ name: prefix, purpose: 'Arrivals tests', maxConcurrentWorkStreams: 1 })
    .returning()
  squadId = squad!.id
  send = spyOn(Agent.prototype, 'sendMessage').mockResolvedValue({ success: true, status: 'queued', queued: true })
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
  send?.mockRestore()
  const owned = await db.select({ id: agents.id }).from(agents).where(eq(agents.squadId, squadId))
  if (owned.length)
    await db.delete(inbox).where(
      inArray(
        inbox.recipientId,
        owned.map((agent) => agent.id)
      )
    )
  await db.delete(workStreams).where(eq(workStreams.squadId, squadId))
  await db.delete(agents).where(eq(agents.squadId, squadId))
  await db.delete(squads).where(eq(squads.id, squadId))
  await cleanupTestRbac(prefix)
  await db.delete(agentTypes).where(like(agentTypes.id, `${prefix}%`))
})

/** A started flow whose worker is bound, then parked behind the competitor (cap 1). */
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
  // Admission parked it and gave the slot to the competitor; the first assignment was delivered.
  await db.update(inbox).set({ deliveredAt: new Date() }).where(eq(inbox.recipientId, agentId))
  await db.update(workStreams).set({ status: 'queued' }).where(eq(workStreams.id, id))
  await db.update(workStreams).set({ status: 'active' }).where(eq(workStreams.id, competitorId))
  return { id, agentId }
}

function captureArrivalEvents() {
  const seen: Array<{ workStreamId: string; agentIds: string[] }> = []
  const off = eventEmitter.on('workStreamArrivals.changed', (data) => {
    seen.push({ workStreamId: data.workStreamId, agentIds: data.agentIds })
  })
  return { seen, off }
}

test('classifies inbox rows by what they are, and never treats an agent as a person', () => {
  const row = (senderType: string, source?: string) => ({
    recipientType: 'agent',
    senderType,
    metadata: source ? { source } : {},
  })
  expect(classifyInboxArrival(row('user', 'agent-question-answer'))).toEqual({
    kind: 'answer',
    origin: 'person',
    wantsCapacity: true,
  })
  expect(classifyInboxArrival(row('agent', 'agent-question-answer'))?.kind).toBe('message')
  expect(classifyInboxArrival(row('system', 'workflow-wait-resolution'))?.kind).toBe('wait-resolved')
  expect(classifyInboxArrival(row('system', 'integration-notification'))).toMatchObject({
    kind: 'code-host-event',
    origin: 'external',
  })
  expect(classifyInboxArrival(row('agent'))).toMatchObject({ kind: 'message', origin: 'agent' })
  // A delivery's acceptance copy is not an arrival: the delivery is.
  expect(classifyInboxArrival(row('system', 'integration-output'))).toBeNull()
  expect(classifyInboxArrival({ ...row('user'), recipientType: 'user' })).toBeNull()
})

test('a successful CI run is recorded without asking for capacity; every other event asks', () => {
  expect(codeHostEventWantsCapacity({ output: 'pull_request.ci_completed', data: { state: 'success' } })).toBe(false)
  expect(codeHostEventWantsCapacity({ output: 'pull_request.ci_completed', data: { state: 'failure' } })).toBe(true)
  const checks = (data: Record<string, unknown>) =>
    codeHostEventWantsCapacity({ output: 'pull_request.checks_reported', data })
  // Only the delivery participant can mark a draft ready, so a parked one is brought back for it.
  for (const state of ['success', 'skipped'])
    for (const draft of [true, false]) {
      expect(checks({ state, draft })).toBe(draft)
      // The notice asks for capacity exactly when it says why.
      expect(asksToMarkReady({ output: 'pull_request.checks_reported', data: { state, draft } })).toBe(draft)
    }
  for (const state of ['failure', 'cancelled', 'incomplete', 'unknown']) expect(checks({ state })).toBe(true)
  expect(codeHostEventWantsCapacity({ output: 'pull_request.reviewed', data: { state: 'approved' } })).toBe(true)
})

test('an answer to a parked agent is recorded at once, announced live and listed in its chat', async () => {
  const { id, agentId } = await parkedStream()
  const events = captureArrivalEvents()
  try {
    const questionId = randomUUID()
    const { message } = await InboxMessage.sendOnce(
      {
        recipientId: agentId,
        senderType: 'user',
        senderId: person.id,
        subject: 'Answer',
        content: 'Use the second option.',
        metadata: { source: 'agent-question-answer', questionId },
      },
      `test-answer:${questionId}`
    )
    const pending = await listPendingArrivals(id)
    expect(pending.map((row) => [row.kind, row.origin, row.inboxMessageId, row.recipientAgentId, row.state])).toEqual([
      ['answer', 'person', message.id, agentId, 'pending'],
    ])
    expect(pending[0]?.questionId).toBe(questionId)
    expect(events.seen).toContainEqual({ workStreamId: id, agentIds: [agentId] })

    const held = await awaitingCapacityForAgent(agentId)
    expect(held?.workStreamId).toBe(id)
    expect(held?.capacity).toMatchObject({ state: 'waiting_for_capacity', position: 1, queueLength: 1, started: true })
    expect(held?.capacity.pendingCount).toBe(1)
    expect(held?.items).toHaveLength(1)
    expect(held?.items[0]).toMatchObject({ subject: 'Answer', preview: 'Use the second option.' })

    // Delivered on admission: the held item disappears at once, and settlement records it.
    await db.update(inbox).set({ deliveredAt: new Date() }).where(eq(inbox.id, message.id))
    expect(await awaitingCapacityForAgent(agentId)).toBeNull()
    // Settles the answer and the step assignment delivered before the stream was parked.
    expect(await settleArrivals(db, [id])).toEqual([
      { workStreamId: id, recipientAgentId: agentId },
      { workStreamId: id, recipientAgentId: agentId },
    ])
    const [settled] = await db
      .select()
      .from(workStreamArrivals)
      .where(eq(workStreamArrivals.inboxMessageId, message.id))
    expect(settled?.state).toBe('delivered')
    expect(await settleArrivals(db, [id])).toEqual([])
  } finally {
    events.off()
  }
})

test('mail to an active stream is recorded too, and mail to someone outside the crew is not', async () => {
  const { id, agentId } = await parkedStream()
  // Re-admit it: the ledger records for active and parked streams alike.
  await db.update(workStreams).set({ status: 'queued' }).where(eq(workStreams.id, competitorId))
  await db.update(workStreams).set({ status: 'active' }).where(eq(workStreams.id, id))
  const { message } = await InboxMessage.sendOnce(
    {
      recipientId: agentId,
      senderType: 'system',
      subject: 'Note',
      content: 'Heads up.',
      metadata: { source: 'work-stream-observer', workStreamId: id },
    },
    `test-active:${id}`
  )
  const recorded = async () =>
    (await db.select().from(workStreamArrivals).where(eq(workStreamArrivals.workStreamId, id))).filter(
      (row) => row.kind === 'message'
    )
  expect((await recorded()).map((row) => [row.inboxMessageId, row.origin])).toEqual([[message.id, 'system']])
  // The held line only exists while the stream is parked.
  expect(await awaitingCapacityForAgent(agentId)).toBeNull()

  const [outsider] = await db.insert(agents).values({ agentTypeId: profile, squadId }).returning()
  await InboxMessage.sendOnce(
    {
      recipientId: outsider!.id,
      senderType: 'system',
      subject: 'Owner notice',
      content: 'Something happened on a stream you watch.',
      metadata: { source: 'work-stream-observer', workStreamId: id },
    },
    `test-outsider:${id}`
  )
  expect(await recorded()).toHaveLength(1)
})

test('a code-host event on a parked stream is held for the agent its audience resolves to', async () => {
  const { id, agentId } = await parkedStream()
  const events = captureArrivalEvents()
  try {
    const [event] = await db
      .insert(integrationOutputEvents)
      .values({
        integration: 'github',
        sourceKey: randomUUID(),
        eventKey: randomUUID(),
        authority: { kind: 'connection', squadId } as never,
        fact: {
          output: 'pull_request.ci_completed',
          version: 1,
          eventKey: 'e',
          resourceKey: 'r',
          occurredAt: new Date().toISOString(),
          data: { state: 'failure' },
          subject: 'CI failed on PR 12',
          body: 'typecheck failed',
        },
      })
      .returning()
    const subscription = {
      id: 'code-host-ci',
      source: { integration: 'github', output: 'pull_request.ci_completed' },
      deliver: { to: 'active' },
    } as never
    const [delivery] = await db
      .insert(integrationOutputDeliveries)
      .values({ eventId: event!.id, workStreamId: id, subscriptionId: 'code-host-ci', subscription })
      .returning()
    const change = await recordDeliveryArrival(db, {
      deliveryId: delivery!.id,
      workStreamId: id,
      squadId,
      fact: event!.fact,
      audience: [agentId],
    })
    expect(change).toEqual({ workStreamId: id, squadId, agentIds: [agentId] })
    // Recorded once: a retried route records nothing new.
    expect(
      await recordDeliveryArrival(db, {
        deliveryId: delivery!.id,
        workStreamId: id,
        squadId,
        fact: event!.fact,
        audience: [],
      })
    ).toBeNull()

    const held = await awaitingCapacityForAgent(agentId)
    expect(held?.items.map((item) => [item.kind, item.origin, item.subject, item.preview])).toEqual([
      ['code-host-event', 'external', 'CI failed on PR 12', 'typecheck failed'],
    ])

    await db
      .update(integrationOutputDeliveries)
      .set({ status: 'superseded', reason: 'A newer CI run arrived' })
      .where(eq(integrationOutputDeliveries.id, delivery!.id))
    expect(await awaitingCapacityForAgent(agentId)).toBeNull()
    await settleArrivals(db, [id])
    const [settled] = await db
      .select()
      .from(workStreamArrivals)
      .where(eq(workStreamArrivals.integrationDeliveryId, delivery!.id))
    expect([settled?.state, settled?.reason]).toEqual(['superseded', 'A newer CI run arrived'])
  } finally {
    events.off()
  }
})

test('capacity says which kind of waiting a stream is in, by the rule admission uses today', async () => {
  const { id } = await parkedStream()
  expect((await computeWorkStreamCapacity([{ id, squadId }])).get(id)).toMatchObject({
    state: 'waiting_for_capacity',
    position: 1,
    queueLength: 1,
    pendingCount: 0,
    started: true,
  })
  const openedAt = new Date(Date.now() - 60_000)
  await db.insert(workStreamWaits).values({ workStreamId: id, type: 'manual', message: 'Hold', openedAt })
  const waiting = (await computeWorkStreamCapacity([{ id, squadId }])).get(id)
  expect(waiting).toMatchObject({ state: 'waiting_on_someone', started: true })
  expect(waiting?.position).toBeUndefined()
  expect(waiting?.since).toBe(openedAt.toISOString())

  // The competitor holds the slot with its flow-less crew idle and nothing blocking it: working.
  expect((await computeWorkStreamCapacity([{ id: competitorId, squadId }])).get(competitorId)?.state).toBe('working')
  await db.insert(workStreamWaits).values({ workStreamId: competitorId, type: 'manual', message: 'Hold' })
  expect((await computeWorkStreamCapacity([{ id: competitorId, squadId }])).get(competitorId)?.state).toBe('resting')

  // Paused streams have no capacity state: a person holds them, not the squad.
  await db
    .update(workStreams)
    .set({ pause: { by: 'user', at: new Date().toISOString() } as never })
    .where(eq(workStreams.id, id))
  expect((await computeWorkStreamCapacity([{ id, squadId }])).get(id)).toBeUndefined()
})

// Phase 3 review follow-up: inbox-backed code-host notices ask for capacity on the same terms as a
// delivered event, and are held by a wait their recipient has.
test('an inbox CI notice for a successful run asks for no capacity; a failed one asks unless a wait holds it', async () => {
  const { streamsWantingCapacity } = await import('./arrivals')
  const { openWait } = await import('./waits')
  const { id, agentId } = await parkedStream()
  const [event] = await db
    .insert(integrationOutputEvents)
    .values({
      integration: 'github',
      sourceKey: randomUUID(),
      eventKey: randomUUID(),
      authority: { kind: 'connection', squadId } as never,
      fact: {
        output: 'pull_request.ci_completed',
        version: 1,
        eventKey: 'e',
        resourceKey: 'r',
        occurredAt: new Date().toISOString(),
        data: { state: 'success' },
        subject: 'CI passed on PR 12',
        body: 'all green',
      },
    })
    .returning()
  const notice = (key: string, metadata: Record<string, unknown>) =>
    InboxMessage.sendOnce(
      {
        recipientType: 'agent',
        recipientId: agentId,
        senderType: 'system',
        subject: 'CI',
        content: 'CI finished.',
        metadata: { workStreamId: id, ...metadata },
        deferDelivery: true,
      },
      `${prefix}:${key}:${randomUUID()}`
    )
  const arrival = async (messageId: string) =>
    (await db.select().from(workStreamArrivals).where(eq(workStreamArrivals.inboxMessageId, messageId)))[0]

  const green = await notice('green', { source: 'workflow-run', conclusion: 'success' })
  expect(await arrival(green.message.id)).toMatchObject({ kind: 'code-host-event', wantsCapacity: false })
  const greenEvent = await notice('green-event', { source: 'integration-notification', integrationEventId: event!.id })
  expect(await arrival(greenEvent.message.id)).toMatchObject({ kind: 'code-host-event', wantsCapacity: false })
  expect((await streamsWantingCapacity(db, [id])).has(id)).toBe(false)

  const red = await notice('red', { source: 'workflow-run', conclusion: 'failure' })
  expect(await arrival(red.message.id)).toMatchObject({ kind: 'code-host-event', wantsCapacity: true })
  // Behind an unrelated wait on the recipient it is held, as a delivered event would be.
  const { wait } = await openWait(db, { workStreamId: id, type: 'manual', message: 'Hold on.' })
  expect((await streamsWantingCapacity(db, [id])).has(id)).toBe(false)
  await db.update(workStreamWaits).set({ closedAt: new Date() }).where(eq(workStreamWaits.id, wait.id))
  expect((await streamsWantingCapacity(db, [id])).has(id)).toBe(true)
})

test('an inbox attemptId the int4 column cannot hold is ignored, never failing the send', () => {
  expect(attemptIdOf(3)).toBe(3)
  for (const value of [1.5, 0, -2, 2_147_483_648, Number.MAX_SAFE_INTEGER + 2, '3', null, undefined])
    expect(attemptIdOf(value)).toBeNull()
})

test('an idempotent resend records no second arrival and announces nothing', async () => {
  const { id, agentId } = await parkedStream()
  const events = captureArrivalEvents()
  try {
    const send = () =>
      InboxMessage.sendOnce(
        {
          recipientId: agentId,
          senderType: 'system',
          subject: 'Note',
          content: 'Once.',
          metadata: { source: 'work-stream-observer', workStreamId: id, attemptId: 1.5 },
        },
        `test-resend:${id}`
      )
    const first = await send()
    const second = await send()
    expect([first.created, second.created]).toEqual([true, false])
    const rows = await db
      .select()
      .from(workStreamArrivals)
      .where(eq(workStreamArrivals.inboxMessageId, first.message.id))
    expect(rows.map((row) => row.attemptId)).toEqual([null])
    expect(events.seen.filter((event) => event.workStreamId === id)).toHaveLength(1)
  } finally {
    events.off()
  }
})

test('recording an arrival never waits on its stream row, so sends keep the stream-before-agent lock order', async () => {
  // pauseWorkStream, CI notices and inbox acceptance lock the stream row, then the agent's queue lock.
  // A send takes the agent's queue lock first: if recording its arrival then touched the stream row
  // (as a foreign key check would), a send and a pause could deadlock. Hold the stream row as pause
  // does and require both send paths to finish without waiting on it.
  const { id, agentId } = await parkedStream()
  let locked!: () => void
  let release!: () => void
  const holding = new Promise<void>((resolve) => (locked = resolve))
  const gate = new Promise<void>((resolve) => (release = resolve))
  const holder = db.transaction(async (tx) => {
    await tx.select({ id: workStreams.id }).from(workStreams).where(eq(workStreams.id, id)).for('update')
    locked()
    await gate
  })
  await holding
  /** Run one send while the stream row is held; true when it finished without any lock waiting. */
  const finishesWithoutWaiting = async (send: () => Promise<unknown>) => {
    let settled = false
    const running = send().finally(() => (settled = true))
    // A readiness boundary, not a sleep: stop as soon as the send finishes or any lock waits.
    const deadline = Date.now() + 15_000
    while (!settled && Date.now() < deadline) {
      const [waiting] = await db.execute<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`
      )
      if (Number(waiting?.n) > 0) return { ok: false, running }
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    return { ok: settled, running }
  }
  const outcomes: boolean[] = []
  const pending: Promise<unknown>[] = []
  try {
    for (const send of [
      () =>
        InboxMessage.sendOnce(
          { recipientId: agentId, senderType: 'system', subject: 'Note', content: 'During a pause.', metadata: {} },
          `test-lock-order:${id}`
        ),
      () =>
        db.transaction(async (tx) => {
          const { acquireAgentQueueLock } = await import('../execution/agent-admission')
          await acquireAgentQueueLock(tx, agentId)
          await InboxMessage.persistSystemAgentOnceInTransaction(
            tx,
            { recipientId: agentId, content: 'System notice.', metadata: { workStreamId: id }, wakeEligible: false },
            `test-lock-order-system:${id}`,
            []
          )
        }),
    ]) {
      const { ok, running } = await finishesWithoutWaiting(send)
      outcomes.push(ok)
      pending.push(running)
      if (!ok) break
    }
  } finally {
    release()
    await holder
    await Promise.allSettled(pending)
  }
  expect(outcomes).toEqual([true, true])
  // Both were recorded (the inbox handler may already have delivered the first, settling it).
  const recorded = await db.select().from(workStreamArrivals).where(eq(workStreamArrivals.workStreamId, id))
  expect(recorded.filter((row) => row.kind === 'message').map((row) => row.recipientAgentId)).toEqual([
    agentId,
    agentId,
  ])
})
