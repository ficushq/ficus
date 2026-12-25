import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { and, eq, sql } from 'drizzle-orm'
import {
  db,
  agents,
  agentTypes,
  agentExtraScopes,
  executions,
  inbox,
  recoveryDecisions,
  recoveryEpisodes,
  squads,
  workStreams,
  workStreamWaits,
  workStreamFlowRuns,
  workflowBindings,
} from '../../db'
import { Agent } from '../../entities/Agent'
import { AgentType } from '../../entities/AgentType'
import { Squad } from '../../entities/Squad'
import { storedLegacyWorkStream } from '../../test-utils/stored-legacy-work-stream'
import { createTestAdmin, cleanupTestRbac } from '../../test-utils'
import { holdRowLock } from '../../test-utils/db-lock'
import type { WorkStream } from '../../entities/WorkStream'

const prefix = `cleared-holds-${crypto.randomUUID()}`
let squad: Squad
let worker: Agent
let engineer: Agent
let coordinator: Agent
let stream: WorkStream
let ownerId: string
let ownerToken: string

beforeEach(async () => {
  const owner = await createTestAdmin({ prefix })
  ownerId = owner.id
  ownerToken = owner.token
  await AgentType.upsert({ id: prefix, name: 'Recovery fixture', model: 'test:model', systemPrompt: 'test' })
  squad = await Squad.create({ name: `${prefix}-${crypto.randomUUID()}`, purpose: 'test' })
  await db
    .insert(agentExtraScopes)
    .values(['workstreams:respond', 'agents:run'].map((permission) => ({ agentId: squad.managerAgentId!, permission })))
  worker = await Agent.create({ agentTypeId: prefix, squadId: squad.id })
  engineer = await Agent.create({ agentTypeId: prefix, squadId: squad.id })
  coordinator = await Agent.create({ agentTypeId: prefix, squadId: squad.id })
  stream = await storedLegacyWorkStream({
    squadId: squad.id,
    title: 'Cleared recovery fixture',
    assigneeAgentId: worker.id,
    agentIds: [worker.id],
    ownerAgentId: coordinator.id,
    requestingUserId: ownerId,
  })
})

afterEach(async () => {
  if (squad) {
    if (stream) await db.delete(inbox).where(sql`${inbox.metadata}->>'workStreamId' = ${stream.id}`)
    await db.delete(workStreams).where(eq(workStreams.squadId, squad.id))
    await db.delete(agents).where(eq(agents.squadId, squad.id))
    await db.delete(squads).where(eq(squads.id, squad.id))
  }
  await db.delete(agentTypes).where(eq(agentTypes.id, prefix))
  await cleanupTestRbac(prefix)
})

/**
 * A completion-ready stream's delivery continuation exhausts and is held on its delivery pass, which
 * is still current: Continue and Stop both apply.
 */
async function deliveryHold() {
  const { createBlankWorkflow, createWorkflowRun, resolveWorkflow } = await import('@ficus/shared')
  const { exhaustContinuationRecovery } = await import('./store')
  const [snapshot] = await db.select().from(agentTypes).where(eq(agentTypes.id, prefix))
  const definition = createBlankWorkflow()
  definition.completion.mode = 'pr-review'
  const state = createWorkflowRun(definition)
  const first = state.attempts[0]!
  state.status = 'completion-ready'
  state.attempts[0]!.status = 'completed'
  state.activeAttemptId = null
  state.version = 2
  await db.insert(workStreamFlowRuns).values({
    workStreamId: stream.id,
    state,
    version: 2,
    activated: true,
    attemptAgents: { '1': worker.id },
    participantSnapshots: { worker: snapshot! },
    source: resolveWorkflow({ kind: 'inline', definition }),
    createRequestId: crypto.randomUUID(),
    createRequestHash: 'fixture',
    createdBy: 'test',
  })
  await db.insert(workflowBindings).values({
    workStreamId: stream.id,
    agentId: worker.id,
    participantId: 'worker',
    bindingKey: 'worker',
    agentSnapshot: snapshot!,
  })
  const deliveryContext = { workStreamId: stream.id, attemptId: 1, stepId: first.stepId, deliveryVersion: 2 }
  // The delivery runs failed before the model ran (sandbox setup timeouts).
  const [trigger] = await db
    .insert(executions)
    .values({ agentId: worker.id, status: 'failed', endedAt: new Date(), flowContext: deliveryContext })
    .returning()
  const exhausted = await db.transaction((tx) =>
    exhaustContinuationRecovery(
      tx,
      {
        workStreamId: stream.id,
        generation: 1,
        deliveryAttemptCount: 3,
        transportAttemptCount: 0,
        assigneeAgentId: worker.id,
        targetKey: 'delivery:1:2',
      },
      'delivery',
      1,
      trigger!.id
    )
  )
  expect(exhausted.state).toMatchObject({ state: 'waiting-manager', failures: 3 })
  expect(exhausted.waitId).not.toBeNull()
  return { hold: exhausted, state, first, deliveryContext }
}

/**
 * Then the pass is superseded by a rework attempt for another participant, written straight to the
 * database: what a version that did not clear holds left behind. `cardOpen` keeps the hold's wait.
 */
async function supersededDeliveryHold({ cardOpen = false, sameAgent = false } = {}) {
  const { closeOpenWaits } = await import('../work-streams/waits')
  const { hold, state, first, deliveryContext } = await deliveryHold()
  state.status = 'running'
  const step = first.step as Extract<NonNullable<typeof first.step>, { kind: 'agent' }>
  state.attempts = [
    { ...state.attempts[0]! },
    { ...first, id: 2, status: 'running', step: { ...step, participant: sameAgent ? step.participant : 'another' } },
  ]
  state.activeAttemptId = 2
  state.version = 3
  await db
    .update(workStreamFlowRuns)
    .set({ state, version: 3, attemptAgents: { '1': worker.id, '2': (sameAgent ? worker : engineer).id } })
    .where(eq(workStreamFlowRuns.workStreamId, stream.id))
  await assigned(2, sameAgent ? worker : engineer)
  if (!cardOpen) await closeOpenWaits(db, { waitId: hold.waitId! }, 'cleared', { allowStructured: true })
  // The delivery agent's next run in this stream, such as its retained retry.
  const [refused] = await db
    .insert(executions)
    .values({ agentId: worker.id, status: 'running', flowContext: deliveryContext })
    .returning()
  return { record: await reread(hold.id), origin: { agentId: worker.id, executionId: refused!.id } }
}

/** The step's assignment was sent and read, so dispatch does not choose an agent for it again. */
async function assigned(attemptId: number, agent: Agent) {
  await db
    .insert(inbox)
    .values({
      recipientType: 'agent',
      recipientId: agent.id,
      senderType: 'system',
      content: 'Assignment',
      deliveredAt: new Date(),
      readAt: new Date(),
      metadata: { source: 'workflow', workStreamId: stream.id, attemptId },
      idempotencyKey: `flow:${stream.id}:${attemptId}`,
    })
    .onConflictDoNothing()
}

async function reread(id: string, tx: Pick<typeof db, 'select'> = db) {
  const [record] = await tx.select().from(recoveryEpisodes).where(eq(recoveryEpisodes.id, id))
  return record!
}

const decisions = (recoveryId: string) =>
  db.select().from(recoveryDecisions).where(eq(recoveryDecisions.recoveryId, recoveryId))

const mail = async (recipientId: string, source: string) =>
  db
    .select()
    .from(inbox)
    .where(and(eq(inbox.recipientId, recipientId), sql`${inbox.metadata}->>'source' = ${source}`))

const wakes = (agentId: string) => mail(agentId, 'workflow-wait-resolution')

/** Accept wakes durably without starting a model or sandbox. */
function withoutRuns() {
  return spyOn(Agent.prototype, 'sendMessage').mockResolvedValue({ success: true, status: 'queued', queued: true })
}

/** The recovery card in Needs You, if any. */
async function card() {
  const { listPendingActions } = await import('../agents/actions')
  return (await listPendingActions()).find((action) => action.id.startsWith(`workstream-blocked:${stream.id}`))
}

async function expectCleared(id: string, reason: string) {
  const record = await reread(id)
  expect(record.state).toMatchObject({ state: 'resolved', retired: true })
  expect(record.waitId).toBeNull()
  const [decision, ...more] = await decisions(id)
  expect(more).toHaveLength(0)
  expect(decision).toMatchObject({
    action: 'system-clear',
    agentId: null,
    userId: null,
    version: record.version - 1,
    reason: expect.stringContaining(reason),
  })
  return record
}

async function openWaits(workStreamId = stream.id) {
  return (await db.select().from(workStreamWaits).where(eq(workStreamWaits.workStreamId, workStreamId))).filter(
    (wait) => !wait.closedAt
  )
}

test('a run that meets a hold of an ended step clears it, goes on, and wakes the current step once', async () => {
  const send = withoutRuns()
  try {
    const { recoveryRetryDelay } = await import('./store')
    const { record, origin } = await supersededDeliveryHold()
    // Never a card, also before anything has cleared it.
    expect(await card()).toBeUndefined()

    expect(await recoveryRetryDelay(origin, 'execution:run')).toBe(0)
    const cleared = await expectCleared(record.id, 'Flow attempt 1')
    expect(cleared.state).toMatchObject({ failures: 3, managerCycles: 0 })
    expect(await openWaits()).toHaveLength(0)
    expect(await card()).toBeUndefined()

    // The current step belongs to another agent, which nothing else would wake.
    const [wake, ...more] = await wakes(engineer.id)
    expect(more).toHaveLength(0)
    expect(wake!.content).toContain('failed without a confirmed result')
    expect(wake!.content).toContain('Check the affected state before you repeat it')
    expect(wake!.metadata).toMatchObject({ attemptId: 2, wakeEligible: true })
    // Information for the two agents that follow the stream, and nothing for a person.
    for (const recipient of [squad.managerAgentId!, coordinator.id]) {
      const notices = await mail(recipient, 'recovery-hold-cleared')
      expect(notices).toHaveLength(1)
      expect(notices[0]!.content).toContain('there is nothing to decide')
      expect(notices[0]!.metadata).toMatchObject({ wakeEligible: false })
      expect(await mail(recipient, 'recovery-hold-opened')).toHaveLength(0)
    }
    expect(await db.select().from(inbox).where(eq(inbox.recipientId, ownerId))).toHaveLength(0)

    const { finishClearedHolds, reconcileUnownedHolds } = await import('./cleared-holds')
    await finishClearedHolds([cleared])
    await reconcileUnownedHolds()
    expect(await recoveryRetryDelay(origin, 'execution:run')).toBe(0)
    expect(await wakes(engineer.id)).toHaveLength(1)
  } finally {
    send.mockRestore()
  }
})

test('the reconciler clears open cards of an older version, with their push and notices, and leaves live holds alone', async () => {
  const send = withoutRuns()
  const { eventEmitter } = await import('../../lib/infra/event-emitter')
  const closed: string[] = []
  const off = eventEmitter.on('workStream.waitsClosed', ({ waitIds }) => void closed.push(...waitIds))
  try {
    const { reconcileUnownedHolds, finishClearedHolds } = await import('./cleared-holds')
    const { record } = await supersededDeliveryHold()
    // As the older version stored it: a whole-stream wait for a person that offers Stop alone.
    const [wait] = await db
      .insert(workStreamWaits)
      .values({
        workStreamId: stream.id,
        type: 'manual',
        actor: 'human',
        createdBy: 'system',
        createdByAgentId: worker.id,
        message: 'Stop retires this stale hold.',
        structured: {
          request: { schemaVersion: 1, kind: 'continue', recoveryId: record.id, expectedRecoveryVersion: 9 },
          summary: { attempted: 'continue', attemptCount: 3, lastError: null, text: 'Stop retires this stale hold.' },
          version: 9,
          unbound: true,
        } as never,
      })
      .returning()
    await db
      .update(recoveryEpisodes)
      .set({
        waitId: wait!.id,
        version: 9,
        state: { ...record.state, state: 'waiting-owner', ownerEscalated: true, ownerFallback: true },
      })
      .where(eq(recoveryEpisodes.id, record.id))
    const [asked] = await db
      .insert(inbox)
      .values({
        recipientType: 'user',
        recipientId: ownerId,
        senderType: 'system',
        subject: 'Recovery has no current owning attempt',
        content: 'Accepted now: Stop.',
        metadata: { source: 'recovery-unroutable', recoveryId: record.id, workStreamId: stream.id, waitId: wait!.id },
      })
      .returning()
    // Not offered to anyone, even in the seconds before the reconciler runs.
    expect(await card()).toBeUndefined()

    await reconcileUnownedHolds()
    await finishClearedHolds([await expectCleared(record.id, 'Flow attempt 1')])
    expect(await openWaits()).toHaveLength(0)
    expect(closed).toContain(wait!.id)
    const [read] = await db.select().from(inbox).where(eq(inbox.id, asked!.id))
    expect(read!.readAt).not.toBeNull()
    expect(await wakes(engineer.id)).toHaveLength(1)
  } finally {
    off()
    send.mockRestore()
  }
})

test('a hold whose step is current is neither cleared nor changed', async () => {
  const { reconcileUnownedHolds } = await import('./cleared-holds')
  const { hold } = await deliveryHold()
  const before = await reread(hold.id)
  await reconcileUnownedHolds()
  expect(await reread(hold.id)).toEqual(before)
  expect((await openWaits()).map((wait) => wait.id)).toEqual([hold.waitId!])
  expect(await decisions(hold.id)).toHaveLength(0)
  // Forwarded to a person, it is a card with both answers.
  const { decideRecovery } = await import('./store')
  await decideRecovery(
    hold.id,
    { action: 'forward', expectedVersion: before.version },
    { agentId: squad.managerAgentId! }
  )
  await reconcileUnownedHolds()
  const data = (await card())!.data as import('@ficus/shared').WorkStreamActionData
  expect(data.prompt).toMatchObject({ options: ['Continue', 'Stop'] })
})

test('a stopped hold clears too once its step has ended', async () => {
  const send = withoutRuns()
  try {
    const { reconcileUnownedHolds } = await import('./cleared-holds')
    const { record } = await supersededDeliveryHold()
    await db
      .update(recoveryEpisodes)
      .set({ state: { ...record.state, state: 'stopped' } })
      .where(eq(recoveryEpisodes.id, record.id))
    await reconcileUnownedHolds()
    await expectCleared(record.id, 'Flow attempt 1')
  } finally {
    send.mockRestore()
  }
})

test.each(['paused', 'safety-stop', 'waiting-input', 'other-wait'] as const)(
  'clearing a hold does not wake the current step past another gate (%s)',
  async (gate) => {
    const send = withoutRuns()
    try {
      const { reconcileUnownedHolds, finishClearedHolds } = await import('./cleared-holds')
      const { record } = await supersededDeliveryHold()
      if (gate === 'paused')
        await db
          .update(workStreams)
          .set({ pause: { pausedAt: new Date().toISOString() } as never })
          .where(eq(workStreams.id, stream.id))
      if (gate === 'safety-stop')
        await db.insert(executions).values({
          agentId: engineer.id,
          status: 'failed',
          endedAt: new Date(),
          failureClass: 'provider_model',
          failureReason: 'provider_safety_stop',
        })
      if (gate === 'waiting-input')
        await db.update(agents).set({ status: 'waiting-input' }).where(eq(agents.id, engineer.id))
      if (gate === 'other-wait')
        await db
          .insert(workStreamWaits)
          .values({ workStreamId: stream.id, type: 'manual', actor: 'human', flowAttemptId: 2, message: 'Other' })
      await reconcileUnownedHolds()
      await finishClearedHolds([await expectCleared(record.id, 'Flow attempt 1')])
      expect(await wakes(engineer.id)).toHaveLength(0)
      if (gate === 'other-wait') expect(await openWaits()).toHaveLength(1)
    } finally {
      send.mockRestore()
    }
  }
)

test('a decision that meets an ended step is told so in plain words, and the hold is cleared', async () => {
  const send = withoutRuns()
  try {
    // The step ended, and nothing has cleared the hold yet: the card is still open.
    const { record } = await supersededDeliveryHold({ cardOpen: true })
    const waitId = record.waitId!
    await db
      .update(recoveryEpisodes)
      .set({ state: { ...record.state, state: 'waiting-owner', ownerEscalated: true } })
      .where(eq(recoveryEpisodes.id, record.id))
    const { Hono } = await import('hono')
    const { identityMiddleware } = await import('../../middleware/identity')
    const { agentsRouter } = await import('../../routes/agents')
    const { workStreamsRouter } = await import('../../routes/work-streams')
    const { authHeaders } = await import('../../test-utils')
    const app = new Hono()
      .use('*', identityMiddleware)
      .route('/api/agents', agentsRouter)
      .route('/api/work-streams', workStreamsRouter)
    const post = (path: string, body: unknown) =>
      app.fetch(
        new Request(`http://test${path}`, {
          method: 'POST',
          headers: { ...authHeaders(ownerToken), 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
      )
    // A stream recovery is still decided on its stream's wait, not on the agent's endpoint.
    const decision = { action: 'continue', expectedVersion: record.version }
    const viaAgent = await post(`/api/agents/${worker.id}/recoveries/${record.id}/input`, decision)
    expect(viaAgent.status).toBe(409)
    expect(await viaAgent.json()).toMatchObject({ code: 'stream_recovery', workStreamId: stream.id, waitId })
    const missing = await post(`/api/agents/${engineer.id}/recoveries/${record.id}/input`, decision)
    expect(missing.status).toBe(404)

    // An agent that may not decide does not clear it either.
    const { decideRecovery } = await import('./store')
    await expect(
      decideRecovery(record.id, { action: 'stop', expectedVersion: record.version }, { agentId: worker.id })
    ).rejects.toThrow('Only the authorized owner')

    // The first press clears it; a second one finds the closed card. Both get the same answer.
    for (let press = 0; press < 2; press++) {
      const response = await post(`/api/work-streams/${stream.id}/waits/${waitId}/input`, decision)
      expect(response.status).toBe(409)
      expect(await response.json()).toEqual({
        error: 'This step has already ended, so Ficus cleared the hold. There is nothing left to decide.',
        code: 'recovery_cleared',
      })
      await expectCleared(record.id, 'Flow attempt 1')
      expect(await openWaits()).toHaveLength(0)
    }
    expect(await wakes(engineer.id)).toHaveLength(1)
  } finally {
    send.mockRestore()
  }
})

test('a Stop that meets an ended step succeeds and names who pressed it', async () => {
  const send = withoutRuns()
  try {
    const { resolveStructuredInput } = await import('./structured-input')
    const { record } = await supersededDeliveryHold({ cardOpen: true })
    const closed = await resolveStructuredInput(
      stream.id,
      record.waitId!,
      { action: 'stop', expectedVersion: record.version },
      { agentId: squad.managerAgentId! }
    )
    expect(closed).toMatchObject({ resolvedByAgentId: squad.managerAgentId, resolvedByUserId: null })
    expect(await decisions(record.id)).toMatchObject([{ action: 'stop', agentId: squad.managerAgentId }])
    expect((await reread(record.id)).state).toMatchObject({ state: 'resolved', retired: true, failures: 3 })
  } finally {
    send.mockRestore()
  }
})

test('an exhausted hold waits for the next attempt of the same agent instead of handing it a fresh budget', async () => {
  const send = withoutRuns()
  try {
    const { reconcileUnownedHolds } = await import('./cleared-holds')
    const { recoveryRetryDelay, decideRecovery, RecoveryHeldError } = await import('./store')
    const { record } = await supersededDeliveryHold({ cardOpen: true, sameAgent: true })
    await reconcileUnownedHolds()
    await reconcileUnownedHolds()
    // Its old card is gone, the hold is not, and the next attempt is woken once to take it over.
    expect(await openWaits()).toHaveLength(0)
    const [wake, ...more] = await wakes(worker.id)
    expect(more).toHaveLength(0)
    expect(wake!.content).toContain('This attempt takes over the recovery hold')
    expect(wake!.content).not.toContain('Nobody has to decide')
    expect(wake!.metadata).toMatchObject({ attemptId: 2, heldRecoveryId: record.id, wakeEligible: true })
    const { isCurrentFlowMessage } = await import('../workflows/execution')
    expect(await isCurrentFlowMessage(wake!)).toBe(true)
    const kept = await reread(record.id)
    expect(kept.state).toMatchObject({ state: 'waiting-manager', failures: 3 })
    expect(await decisions(record.id)).toHaveLength(0)

    const [run] = await db.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, stream.id))
    const [next] = await db
      .insert(executions)
      .values({
        agentId: worker.id,
        status: 'running',
        flowContext: { workStreamId: stream.id, attemptId: 2, stepId: run!.state.attempts[1]!.stepId },
      })
      .returning()
    const origin = { agentId: worker.id, executionId: next!.id }
    await expect(recoveryRetryDelay(origin, 'execution:run')).rejects.toBeInstanceOf(RecoveryHeldError)
    const adopted = await reread(record.id)
    expect(adopted.flowAttemptId).toBe(2)
    expect(await openWaits()).toMatchObject([{ id: adopted.waitId, flowAttemptId: 2, actor: 'manager' }])
    const continued = await decideRecovery(
      record.id,
      { action: 'continue', expectedVersion: adopted.version },
      { agentId: squad.managerAgentId! }
    )
    expect(continued.state).toMatchObject({ state: 'recovering', managerCycles: 1 })
  } finally {
    send.mockRestore()
  }
})

test('a wake for the next attempt waits for its gate, and then comes once', async () => {
  const send = withoutRuns()
  try {
    const { reconcileUnownedHolds } = await import('./cleared-holds')
    // As the flow runtime leaves it: superseding the attempt already closed the card.
    const { record } = await supersededDeliveryHold({ sameAgent: true })
    expect(record.waitId).toBeNull()
    await db.update(agents).set({ status: 'waiting-input' }).where(eq(agents.id, worker.id))
    await reconcileUnownedHolds()
    expect(await wakes(worker.id)).toHaveLength(0)
    await db.update(agents).set({ status: 'idle' }).where(eq(agents.id, worker.id))
    await reconcileUnownedHolds()
    await reconcileUnownedHolds()
    expect(await wakes(worker.id)).toHaveLength(1)
    expect((await reread(record.id)).state).toEqual(record.state)
  } finally {
    send.mockRestore()
  }
})

test.each(['continue', 'stop'] as const)(
  'a late %s on a hold that the next attempt takes over is refused, and never reported as done',
  async (action) => {
    const send = withoutRuns()
    try {
      const { resolveStructuredInput } = await import('./structured-input')
      const { finishClearedHolds, RecoveryTakenOverError } = await import('./cleared-holds')
      const { recoveryRetryDelay, RecoveryHeldError } = await import('./store')
      const { record } = await supersededDeliveryHold({ cardOpen: true, sameAgent: true })
      const manager = { agentId: squad.managerAgentId! }
      const press = () =>
        resolveStructuredInput(stream.id, record.waitId!, { action, expectedVersion: record.version }, manager)
      // The first press meets the open card, the second one the closed card.
      for (let n = 0; n < 2; n++) {
        await expect(press()).rejects.toBeInstanceOf(RecoveryTakenOverError)
        expect(await openWaits()).toHaveLength(0)
        expect(await decisions(record.id)).toHaveLength(0)
        expect((await reread(record.id)).state).toEqual(record.state)
      }
      const [closed] = await db.select().from(workStreamWaits).where(eq(workStreamWaits.id, record.waitId!))
      expect(closed).toMatchObject({ resolvedByAgentId: null, resolvedByUserId: null })
      expect(await wakes(worker.id)).toHaveLength(1)

      // The next attempt runs, and the manager is asked again. The old card still says what happened.
      const [run] = await db.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, stream.id))
      const [next] = await db
        .insert(executions)
        .values({
          agentId: worker.id,
          status: 'running',
          flowContext: { workStreamId: stream.id, attemptId: 2, stepId: run!.state.attempts[1]!.stepId },
        })
        .returning()
      await expect(
        recoveryRetryDelay({ agentId: worker.id, executionId: next!.id }, 'execution:run')
      ).rejects.toBeInstanceOf(RecoveryHeldError)
      await expect(press()).rejects.toBeInstanceOf(RecoveryTakenOverError)
      // Late cleanup of the old card leaves the new request alone.
      const asked = async () =>
        (await mail(manager.agentId, 'recovery-decision-required')).filter((row) => !row.readAt).length
      expect(await asked()).toBe(1)
      await finishClearedHolds([record])
      expect(await asked()).toBe(1)
    } finally {
      send.mockRestore()
    }
  }
)

test('the wait endpoint says that the next attempt takes the hold over', async () => {
  const send = withoutRuns()
  try {
    const { record } = await supersededDeliveryHold({ cardOpen: true, sameAgent: true })
    await db
      .update(recoveryEpisodes)
      .set({ state: { ...record.state, state: 'waiting-owner', ownerEscalated: true } })
      .where(eq(recoveryEpisodes.id, record.id))
    const { Hono } = await import('hono')
    const { identityMiddleware } = await import('../../middleware/identity')
    const { workStreamsRouter } = await import('../../routes/work-streams')
    const { authHeaders } = await import('../../test-utils')
    const app = new Hono().use('*', identityMiddleware).route('/api/work-streams', workStreamsRouter)
    const response = await app.fetch(
      new Request(`http://test/api/work-streams/${stream.id}/waits/${record.waitId}/input`, {
        method: 'POST',
        headers: { ...authHeaders(ownerToken), 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'stop', expectedVersion: record.version }),
      })
    )
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({
      code: 'recovery_taken_over',
      error: expect.stringContaining('Nothing was decided'),
    })
  } finally {
    send.mockRestore()
  }
})

test('a hold is clearable exactly when clearing resolves it', async () => {
  const send = withoutRuns()
  const { recoveryIsClearable, clearUnownedHold } = await import('./cleared-holds')
  class Undo extends Error {}
  /** What the retry loop asks, and what clearing then does; nothing is kept. */
  const both = async (id: string) => {
    let result: { clearable: boolean; resolved: boolean } | undefined
    await db
      .transaction(async (tx) => {
        const record = await reread(id, tx)
        const clearable = await recoveryIsClearable(tx, record)
        result = { clearable, resolved: (await clearUnownedHold(tx, record, [])).resolved }
        throw new Undo()
      })
      .catch((error) => {
        if (!(error instanceof Undo)) throw error
      })
    return result!
  }
  const cleared = { clearable: true, resolved: true }
  const kept = { clearable: false, resolved: false }
  try {
    const { record } = await supersededDeliveryHold({ sameAgent: true })
    const flow = eq(workStreamFlowRuns.workStreamId, stream.id)
    const set = (state: Partial<typeof record.state>) =>
      db
        .update(recoveryEpisodes)
        .set({ state: { ...record.state, ...state } })
        .where(eq(recoveryEpisodes.id, record.id))
    // The same agent's next attempt.
    expect(await both(record.id)).toEqual(kept)
    await set({ state: 'stopped' })
    expect(await both(record.id)).toEqual(kept)
    // Holds that no attempt may take over.
    await set({ cycleFailures: 1 })
    expect(await both(record.id)).toEqual(cleared)
    await set({ legacyImportUnbound: true })
    expect(await both(record.id)).toEqual(cleared)
    await set({})
    // The same participant with a new agent, then another participant.
    await db
      .update(workStreamFlowRuns)
      .set({ attemptAgents: { '1': worker.id, '2': engineer.id } })
      .where(flow)
    expect(await both(record.id)).toEqual(kept)
    const [run] = await db.select().from(workStreamFlowRuns).where(flow)
    const state = structuredClone(run!.state)
    Object.assign(state.attempts[1]!.step!, { participant: 'another' })
    await db.update(workStreamFlowRuns).set({ state }).where(flow)
    expect(await both(record.id)).toEqual(cleared)
  } finally {
    send.mockRestore()
  }
})

test('the retry loop ends when a hold it meant to clear was not resolved', async () => {
  const send = withoutRuns()
  const ownership = await import('./ownership')
  const { recoveryRetryDelay, RecoveryHeldError } = await import('./store')
  const { record, origin } = await supersededDeliveryHold()
  // The condition and the clearing drift apart: one says that nothing takes the hold over, the other that
  // something does. Bounded, so that a loop which does not end fails here instead of hanging.
  let asked = 0
  const drift = spyOn(ownership, 'recoveryAwaitsSuccessor').mockImplementation(async () => {
    if (++asked > 20) throw new Error('The retry loop does not end')
    return asked % 2 === 0
  })
  try {
    await expect(recoveryRetryDelay(origin, 'execution:run')).rejects.toBeInstanceOf(RecoveryHeldError)
    expect(asked).toBe(2)
    expect((await reread(record.id)).state.state).not.toBe('resolved')
    expect(await decisions(record.id)).toHaveLength(0)
  } finally {
    drift.mockRestore()
    send.mockRestore()
  }
})

test('the reconciler does not lock a stream whose hold stays', async () => {
  const send = withoutRuns()
  try {
    const { reconcileUnownedHolds } = await import('./cleared-holds')
    /** Whether a pass finishes while another transaction has the stream row. */
    const passesLockedStream = async () => {
      const lock = await holdRowLock(sql`SELECT id FROM work_streams WHERE id = ${stream.id} FOR UPDATE`)
      let finished = false
      const pass = reconcileUnownedHolds().finally(() => (finished = true))
      try {
        // Until the pass ends or waits for that lock.
        while (!finished) {
          const [row] = await db.execute<{ blocked: boolean }>(
            sql`SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE ${lock.pid}::int = ANY(pg_blocking_pids(pid))) AS blocked`
          )
          if (row!.blocked) return false
          await Bun.sleep(10)
        }
        return true
      } finally {
        await lock.release()
        await pass
      }
    }
    // Its step is current.
    const { hold } = await deliveryHold()
    expect(await passesLockedStream()).toBe(true)
    expect((await reread(hold.id)).waitId).toBe(hold.waitId)
    await db.delete(workflowBindings).where(eq(workflowBindings.workStreamId, stream.id))
    await db.delete(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, stream.id))
    await db.delete(recoveryEpisodes).where(eq(recoveryEpisodes.workStreamId, stream.id))

    // Its next attempt takes it over: one pass closes the card and wakes that attempt, later ones do nothing.
    await supersededDeliveryHold({ cardOpen: true, sameAgent: true })
    expect(await passesLockedStream()).toBe(false)
    expect(await wakes(worker.id)).toHaveLength(1)
    expect(await passesLockedStream()).toBe(true)
  } finally {
    send.mockRestore()
  }
})

test('counts kept by a cleared hold send the next one to a person after the manager used its cycle', async () => {
  const send = withoutRuns()
  try {
    const { reconcileUnownedHolds } = await import('./cleared-holds')
    const { recordRecoveryFailure } = await import('./store')
    const { deliveryContext, first, state } = await deliveryHold()
    const at = async (attemptId: number) => {
      await db
        .update(workStreamFlowRuns)
        .set({
          state: {
            ...state,
            status: 'running',
            attempts: [1, 2, 3].map((id) => ({
              ...first,
              id,
              step: { ...first.step!, participant: id === 2 ? 'another' : 'worker' } as typeof first.step,
              status: id === attemptId ? ('running' as const) : ('completed' as const),
            })),
            activeAttemptId: attemptId,
          },
          attemptAgents: { '1': worker.id, '2': engineer.id, '3': worker.id },
        })
        .where(eq(workStreamFlowRuns.workStreamId, stream.id))
      await assigned(attemptId, attemptId === 2 ? engineer : worker)
      const [execution] = await db
        .insert(executions)
        .values({
          agentId: worker.id,
          status: 'running',
          flowContext: { workStreamId: stream.id, attemptId, stepId: deliveryContext.stepId },
        })
        .returning()
      return { agentId: worker.id, executionId: execution!.id }
    }
    const failures = async (origin: { agentId: string; executionId: string }) => {
      let last
      for (let n = 0; n < 3; n++)
        last = await recordRecoveryFailure(origin, {
          operationKey: 'same-operation',
          attempted: 'run the requested command',
          invocationId: crypto.randomUUID(),
          error: new Error('Lost outcome'),
        })
      return last!
    }
    const held = await failures(await at(1))
    await db
      .update(recoveryEpisodes)
      .set({ state: { ...held.state, managerCycles: 1 } })
      .where(eq(recoveryEpisodes.id, held.id))
    await at(2)
    await reconcileUnownedHolds()
    await expectCleared(held.id, 'Flow attempt 1')
    // The agent gets a later step and fails the same way: a hold again, now for a person, with Continue.
    const next = await failures(await at(3))
    expect(next.id).not.toBe(held.id)
    expect(next.state).toMatchObject({ state: 'waiting-owner', failures: 6, managerCycles: 1 })
    expect((await openWaits()).find((wait) => wait.id === next.waitId)).toMatchObject({ actor: 'human' })
  } finally {
    send.mockRestore()
  }
})

/** Runs of the worker that carry no attempt, each a new execution, failing in the same operation. */
async function failWithoutAttempt(times: number, operationKey = 'execution:run') {
  const { recordRecoveryFailure } = await import('./store')
  let record
  for (let n = 0; n < times; n++) {
    const [execution] = await db
      .insert(executions)
      .values({
        agentId: worker.id,
        status: 'failed',
        endedAt: new Date(),
        flowContext: { workStreamId: stream.id, attemptId: 1, stepId: 'ended' },
      })
      .returning()
    record = await recordRecoveryFailure(
      { agentId: worker.id, executionId: execution!.id },
      {
        operationKey,
        attempted: 'continue the task',
        invocationId: execution!.id,
        error: new Error('Lost outcome'),
        retryStartupMessage: 'The request of the step that ended',
      }
    )
  }
  return record!
}

test('an agent that keeps failing without a step ends in a hold that a manager, then a person, can continue', async () => {
  const send = withoutRuns()
  try {
    const { reconcileUnownedHolds } = await import('./cleared-holds')
    const { recoveryRetryDelay, RecoveryHeldError, recoveryContinuationIsCurrent } = await import('./store')
    const { resolveStructuredInput } = await import('./structured-input')
    // Attempt 1 has ended; the current attempt 2 is another agent's.
    const { record, origin } = await supersededDeliveryHold()
    await reconcileUnownedHolds()
    await expectCleared(record.id, 'Flow attempt 1')
    const wakesBefore = (await wakes(engineer.id)).length

    // Two failures hold nobody, show nobody a card, and never run the ended step's request again.
    const second = await failWithoutAttempt(2)
    expect(second.state).toMatchObject({ state: 'recovering', failures: 2, cycleFailures: 2, withoutAttempt: true })
    expect(await openWaits()).toHaveLength(0)
    expect(await wakes(worker.id)).toHaveLength(0)
    expect(await mail(worker.id, 'recovery-retry')).toHaveLength(0)
    expect(await wakes(engineer.id)).toHaveLength(wakesBefore)

    // The third one, from yet another run, holds. Neither the reconciler nor a refused run clears it.
    const held = await failWithoutAttempt(1)
    expect(held).toMatchObject({ id: second.id, flowAttemptId: null })
    expect(held.state).toMatchObject({ state: 'waiting-manager', failures: 3, cycleFailures: 3 })
    await reconcileUnownedHolds()
    await expect(recoveryRetryDelay(origin, 'execution:run')).rejects.toBeInstanceOf(RecoveryHeldError)
    expect(await openWaits()).toMatchObject([{ id: held.waitId, flowAttemptId: null, actor: 'manager' }])

    const manager = { agentId: squad.managerAgentId! }
    const decide = (action: 'continue' | 'stop', current: { waitId: string | null; version: number }, actor: object) =>
      resolveStructuredInput(stream.id, current.waitId!, { action, expectedVersion: current.version }, actor)
    await expect(decide('continue', held, { agentId: worker.id })).rejects.toThrow('Only the authorized manager')
    await decide('continue', held, manager)
    const continued = await reread(held.id)
    expect(continued.state).toMatchObject({ state: 'recovering', cycleFailures: 0, managerCycles: 1 })
    expect(await openWaits()).toHaveLength(0)
    const [wake] = await mail(worker.id, 'recovery-decision')
    expect(await recoveryContinuationIsCurrent(db, wake!.id, worker.id)).toBe(true)
    // The hold kept the other participant from advancing, so it is told that it is over.
    expect((await wakes(engineer.id)).some((row) => row.content.includes('Wait resolved'))).toBe(true)

    // The kept counts: the next exhausted cycle goes to a person, who also has both answers.
    const again = await failWithoutAttempt(3)
    expect(again.state).toMatchObject({ state: 'waiting-owner', failures: 6, managerCycles: 1 })
    const data = (await card())!.data as import('@ficus/shared').WorkStreamActionData
    expect(data.prompt).toMatchObject({ options: ['Continue', 'Stop'] })
    // There is no step to replan, so Stop settles the hold and frees the stream.
    await decide('stop', again, { userId: ownerId })
    expect((await reread(again.id)).state).toMatchObject({ state: 'resolved', retired: true, failures: 6 })
    expect(await openWaits()).toHaveLength(0)
    expect((await failWithoutAttempt(3)).state).toMatchObject({ state: 'waiting-owner', failures: 9 })
  } finally {
    send.mockRestore()
  }
})

test('failures without an attempt hold the step the agent has now, and Continue wakes that step', async () => {
  const send = withoutRuns()
  try {
    const { reconcileUnownedHolds } = await import('./cleared-holds')
    const { decideRecovery, recoveryContinuationIsCurrent } = await import('./store')
    const { record } = await supersededDeliveryHold()
    await reconcileUnownedHolds()
    await expectCleared(record.id, 'Flow attempt 1')
    await db
      .update(workStreamFlowRuns)
      .set({ attemptAgents: { '1': worker.id, '2': worker.id } })
      .where(eq(workStreamFlowRuns.workStreamId, stream.id))
    // Each failed run that belonged to no step wakes the step the agent has, which has its own budget.
    await failWithoutAttempt(2)
    expect((await wakes(worker.id)).map((row) => row.metadata.attemptId)).toEqual([2, 2])
    const held = await failWithoutAttempt(1)
    expect(held).toMatchObject({ flowAttemptId: 2, state: { state: 'waiting-manager' } })
    expect(await openWaits()).toMatchObject([{ id: held.waitId, flowAttemptId: 2 }])
    const continued = await decideRecovery(
      held.id,
      { action: 'continue', expectedVersion: held.version },
      { agentId: squad.managerAgentId! }
    )
    const [wake] = await db
      .select()
      .from(inbox)
      .where(eq(inbox.idempotencyKey, `recovery-continued:${held.id}:${continued.version}`))
    expect(wake!.metadata).toMatchObject({ source: 'workflow-wait-resolution', attemptId: 2 })
    expect(await recoveryContinuationIsCurrent(db, wake!.id, worker.id)).toBe(true)
  } finally {
    send.mockRestore()
  }
})

test('a hold of an agent without a step clears when that agent is gone', async () => {
  const send = withoutRuns()
  try {
    const { reconcileUnownedHolds } = await import('./cleared-holds')
    await supersededDeliveryHold()
    await reconcileUnownedHolds()
    const held = await failWithoutAttempt(3)
    await db.update(agents).set({ status: 'terminated' }).where(eq(agents.id, worker.id))
    await reconcileUnownedHolds()
    await expectCleared(held.id, 'no longer available')
  } finally {
    send.mockRestore()
  }
})

/**
 * The same end of a step through the real flow runtime instead of a simulated state change. In a
 * reviewed flow whose rework returns to the build step, the reviewer is the delivery participant at
 * completion-ready. Its delivery continuation exhausts and is held on its review attempt; then it
 * requests tracked rework, which starts a build attempt for the builder and supersedes the review
 * attempt. The hold is cleared in the same transaction, so it never holds the builder.
 */
test('a real tracked rework clears the hold of the attempt it supersedes and goes on', async () => {
  const { workflowPresetSchema } = await import('@ficus/shared')
  const { attachFlow, dispatchFlow, advanceFlow, getFlow } = await import('../workflows/execution')
  const { currentRoutingFor } = await import('../workflows/current-routing-store')
  const { workflowContinuationKey } = await import('../workflows/current-routing')
  const { exhaustContinuationRecovery, recoveryRetryDelay } = await import('./store')
  // Record dispatch durably without starting a model or sandbox.
  const send = spyOn(Agent.prototype, 'sendMessage').mockResolvedValue({
    success: true,
    status: 'queued',
    queued: true,
  })
  // Flow participants advance their own attempts.
  await db
    .update(agentTypes)
    .set({ extraScopes: ['workstreams:respond'] })
    .where(eq(agentTypes.id, prefix))
  try {
    const definition = workflowPresetSchema.parse(
      Bun.YAML.parse(
        await Bun.file(new URL('../../../../../config/workflows/builder-reviewer.yaml', import.meta.url)).text()
      )
    ).definition
    for (const participant of Object.values(definition.participants)) participant.agentTypeId = prefix
    definition.completion.changeEventsTo = { step: 'build' }
    const id = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(workStreams)
        .values({ squadId: squad.id, title: 'Reworked delivery hold', status: 'active', requestingUserId: ownerId })
        .returning()
      await dispatchFlow(tx, created!, await attachFlow(tx, created!, { kind: 'inline', definition }), [])
      return created!.id
    })
    const advance = async (outcome: string, agentId: string) => {
      const run = (await getFlow(id))!
      return advanceFlow(
        id,
        {
          expectedVersion: run.version,
          attemptId: run.state.activeAttemptId,
          action: 'complete',
          outcome,
          evidence: 'Verified',
        },
        crypto.randomUUID(),
        { type: 'agent', agentId, squadId: squad.id }
      )
    }
    const started = (await getFlow(id))!
    const builder = started.attemptAgents['1']!
    await advance('completed', builder)
    const reviewer = (await getFlow(id))!.attemptAgents['2']!
    expect(reviewer).not.toBe(builder)
    await advance('approved', reviewer)
    const ready = (await getFlow(id))!
    expect(ready.state.status).toBe('completion-ready')

    // The reviewer's delivery runs fail before the model runs, exhausting the continuation budget.
    const delivery = (await currentRoutingFor(id))!.delivery!
    expect(delivery).toMatchObject({ agentId: reviewer, attemptId: 2, stepId: 'review' })
    const deliveryContext = {
      workStreamId: id,
      attemptId: delivery.attemptId,
      stepId: delivery.stepId,
      deliveryVersion: delivery.version,
    }
    const [trigger] = await db
      .insert(executions)
      .values({ agentId: reviewer, status: 'failed', endedAt: new Date(), flowContext: deliveryContext })
      .returning()
    const exhausted = await db.transaction((tx) =>
      exhaustContinuationRecovery(
        tx,
        {
          workStreamId: id,
          generation: 1,
          deliveryAttemptCount: 3,
          transportAttemptCount: 0,
          assigneeAgentId: reviewer,
          targetKey: workflowContinuationKey(delivery),
        },
        'delivery',
        delivery.attemptId,
        trigger!.id
      )
    )
    // Held on the review attempt while that attempt still owns delivery: both decisions apply.
    const [bound] = await db.select().from(workStreamWaits).where(eq(workStreamWaits.id, exhausted.waitId!))
    expect(bound).toMatchObject({ flowAttemptId: 2, closedAt: null })

    // Tracked rework by the delivery participant, as its own agent, through the flow runtime.
    const reworked = await advanceFlow(
      id,
      { action: 'rework', expectedVersion: ready.version, attemptId: 1, feedback: 'CI failed on the current head' },
      crypto.randomUUID(),
      { type: 'agent', agentId: reviewer, squadId: squad.id }
    )
    expect(reworked.stateStatus).toBe('running')
    const run = (await getFlow(id))!
    expect(run.state.attempts[2]).toMatchObject({ id: 3, stepId: 'build', status: 'running' })
    expect(run.attemptAgents['3']).toBe(builder)
    const [superseded] = await db.select().from(workStreamWaits).where(eq(workStreamWaits.id, bound!.id))
    expect(superseded!.closedAt).not.toBeNull()
    const cleared = await expectCleared(exhausted.id, 'Flow attempt 2')
    expect(cleared.state.failures).toBe(3)
    expect(await openWaits(id)).toHaveLength(0)
    expect((await wakes(builder)).filter((row) => row.metadata.clearedRecoveryId === exhausted.id)).toHaveLength(1)

    const [retry] = await db
      .insert(executions)
      .values({ agentId: reviewer, status: 'running', flowContext: deliveryContext })
      .returning()
    const origin = { agentId: reviewer, executionId: retry!.id }
    // The rework attempt advances at once, and the reviewer's later runs are admitted.
    await advance('completed', builder)
    expect((await getFlow(id))!.state.attempts.at(-1)).toMatchObject({ id: 4, stepId: 'review', status: 'running' })
    expect(await recoveryRetryDelay(origin, 'execution:run')).toBe(0)
  } finally {
    send.mockRestore()
  }
})
