// Parked (queued, not paused) is an internal slot state: it never refuses, drops or delays a person's
// action on a work stream. Paused, done and canceled streams keep their refusals.
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { eq, inArray, like } from 'drizzle-orm'
import { workflowDefinitionSchema, type WorkflowDefinition } from '@ficus/shared'
import { brief } from '@ficus/shared/test-fixtures/workflow-review'
import { db, agents, agentTypes, inbox, squads, workStreamArrivals, workStreams } from '../db'
import { Agent } from '../entities/Agent'
import { WorkStream } from '../entities/WorkStream'
import { identityMiddleware } from '../middleware/identity'
import { authHeaders, cleanupTestRbac, createTestAdmin, createTestAgentToken, type TestUser } from '../test-utils/rbac'
import {
  attachFlow,
  dispatchFlow,
  ensureFlowDispatch,
  getFlow,
  PARKED_AGENT_DELEGATION_REFUSAL,
  PARKED_AGENT_RESULT_RECORDED,
} from '../services/workflows/execution'
import { openWait } from '../services/work-streams/waits'
import { promoteEligibleQueuedStreams } from '../services/work-streams/admission'
import { pauseWorkStream } from '../services/work-streams/pause'
import { workflowsRouter } from './workflows'

const app = new Hono().use('*', identityMiddleware).route('/api/workflows', workflowsRouter)
const prefix = `wf-parked-${randomUUID()}`
const profile = `${prefix}-profile`
let admin: TestUser
let squadId: string
let competitorId: string
let send: ReturnType<typeof spyOn<Agent, 'sendMessage'>>

/** design -> human approval -> (build | finish), with returns to earlier steps allowed. */
function definition({ finalGate = false, maxStepAttempts }: { finalGate?: boolean; maxStepAttempts?: number } = {}) {
  return workflowDefinitionSchema.parse({
    schemaVersion: 1,
    name: 'Parked work',
    participants: { worker: { agentTypeId: profile, session: 'reuse-within-stream' } },
    entry: 'design',
    routing: { mode: 'flexible', returnTo: 'earlier-steps', delegation: 'disabled' },
    limits: { maxDelegations: 0, onLimit: 'request-owner-input', ...(maxStepAttempts ? { maxStepAttempts } : {}) },
    steps: [
      {
        id: 'design',
        participant: 'worker',
        instructions: 'Write the design.',
        output: 'Design.',
        outcomes: { completed: { next: 'approval' } },
      },
      {
        id: 'approval',
        kind: 'human-approval',
        instructions: 'Approve the design.',
        output: 'Decision.',
        outcomes: { approved: { next: finalGate ? 'finish' : 'build' }, 'changes-requested': { returnTo: 'design' } },
      },
      ...(finalGate
        ? []
        : [
            {
              id: 'build',
              participant: 'worker',
              instructions: 'Build it.',
              output: 'The change.',
              outcomes: { completed: { next: 'finish' } },
            },
          ]),
    ],
    completion: { mode: 'deliverable' },
  }) as WorkflowDefinition
}

beforeAll(async () => {
  admin = await createTestAdmin({ prefix, canonicalAdmin: true })
  await db.insert(agentTypes).values({
    id: profile,
    name: 'Parked worker',
    model: 'x',
    systemPrompt: 'Test.',
    extraScopes: ['workstreams:respond'],
  })
  // One slot, so a competitor can hold it.
  const [squad] = await db
    .insert(squads)
    .values({ name: prefix, purpose: 'Parked stream tests', maxConcurrentWorkStreams: 1 })
    .returning()
  squadId = squad!.id
  // Durable dispatch and inbox claims run without starting a model or sandbox.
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
  await cleanupTestRbac(prefix)
  await db.delete(squads).where(eq(squads.id, squadId))
  await db.delete(agentTypes).where(like(agentTypes.id, `${prefix}%`))
})

/** An active stream whose first attempt is dispatched; the competitor is parked meanwhile so this one fits. */
async function started(flow: WorkflowDefinition) {
  await db.update(workStreams).set({ status: 'queued' }).where(eq(workStreams.id, competitorId))
  const id = await db.transaction(async (tx) => {
    const [stream] = await tx.insert(workStreams).values({ squadId, title: prefix, status: 'active' }).returning()
    const run = await attachFlow(tx, stream!, { kind: 'inline', definition: flow })
    await dispatchFlow(tx, stream!, run, [])
    return stream!.id
  })
  await ensureFlowDispatch(id)
  const agentId = (await getFlow(id))!.attemptAgents['1']!
  const worker = await createTestAgentToken({ agentId, squadId })
  return { id, worker }
}
/** Admission parked the stream and gave its slot to the competitor. */
async function park(id: string) {
  await db.update(workStreams).set({ status: 'queued' }).where(eq(workStreams.id, id))
  await db.update(workStreams).set({ status: 'active' }).where(eq(workStreams.id, competitorId))
}
async function freeSlot() {
  await db.update(workStreams).set({ status: 'done' }).where(eq(workStreams.id, competitorId))
}
function advance(id: string, token: string, command: Record<string, unknown>) {
  return app.request(`/api/workflows/runs/${id}/advance`, {
    method: 'POST',
    headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId: randomUUID(), command }),
  })
}
async function version(id: string) {
  return (await getFlow(id))!.version
}
async function status(id: string) {
  return (await WorkStream.mustFind(id)).status
}
/** Whether the attempt's handoff reached its agent's inbox. */
async function delivered(id: string, attemptId: number) {
  return (
    (
      await db
        .select()
        .from(inbox)
        .where(eq(inbox.idempotencyKey, `flow:${id}:${attemptId}`))
    ).length > 0
  )
}
async function completeDesign(id: string, token: string) {
  return advance(id, token, {
    action: 'complete',
    expectedVersion: await version(id),
    attemptId: 1,
    outcome: 'completed',
    evidence: 'Design evidence, commit abc1234.',
    decisionBrief: brief,
  })
}
async function atGate(flow = definition()) {
  const stream = await started(flow)
  expect((await completeDesign(stream.id, stream.worker.token)).status).toBe(200)
  expect((await getFlow(stream.id))!.state.attempts[1]).toMatchObject({ stepId: 'approval', status: 'running' })
  return stream
}
async function decide(id: string, outcome: 'approved' | 'changes-requested') {
  return advance(id, admin.token, {
    action: 'complete',
    expectedVersion: await version(id),
    attemptId: 2,
    outcome,
    evidence: 'Decided.',
    reviewedRevisions: [{ attemptId: 1, revision: 1 }],
  })
}

// Item 1: the deliverable auto-finish follows "completion-ready, not paused, not ended".
for (const slot of ['free', 'full'] as const)
  test(`a parked deliverable flow finishes when its final gate is approved (slot ${slot})`, async () => {
    const { id } = await atGate(definition({ finalGate: true }))
    await park(id)
    if (slot === 'free') await freeSlot()
    const response = await decide(id, 'approved')
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ stateStatus: 'completion-ready', workStreamStatus: 'done' })
    expect(await status(id)).toBe('done')
  })

test('a paused deliverable flow does not finish when its final gate is approved', async () => {
  const { id } = await atGate(definition({ finalGate: true }))
  await pauseWorkStream(id)
  const response = await decide(id, 'approved')
  expect(response.status).toBe(409)
  expect((await response.json()).error).toBe('Work stream is paused; resume before advancing')
  expect(await status(id)).toBe('active')
})

// Item 2: a gate decision or a raised limit on a parked stream asks for admission at once.
const decisions = {
  'gate approval': { next: 3, act: (id: string) => decide(id, 'approved') },
  'gate return': {
    next: 3,
    act: async (id: string) =>
      advance(id, admin.token, {
        action: 'return',
        expectedVersion: await version(id),
        attemptId: 2,
        targetStepId: 'design',
        resumeAt: 'approval',
        feedback: 'Cover the rollback.',
        reviewedRevisions: [{ attemptId: 1, revision: 1 }],
      }),
  },
  'raise-limit': {
    next: 3,
    act: async (id: string) =>
      advance(id, admin.token, { action: 'raise-limit', expectedVersion: await version(id), maxStepAttempts: 3 }),
  },
} as const
async function parkedDecisionFixture(kind: keyof typeof decisions) {
  if (kind !== 'raise-limit') return atGate()
  // The gate sends the design back after its one attempt, so the flow pauses at the attempt limit.
  const stream = await atGate(definition({ maxStepAttempts: 1 }))
  expect((await decide(stream.id, 'changes-requested')).status).toBe(200)
  expect((await getFlow(stream.id))!.state.status).toBe('paused')
  return stream
}

for (const kind of Object.keys(decisions) as Array<keyof typeof decisions>) {
  test(`${kind} on a parked stream promotes it at once when a slot is free`, async () => {
    const { id } = await parkedDecisionFixture(kind)
    await park(id)
    await freeSlot()
    const response = await decisions[kind].act(id)
    expect(response.status).toBe(200)
    expect(await status(id)).toBe('active')
    expect(await delivered(id, decisions[kind].next)).toBe(true)
  })

  test(`${kind} on a parked stream is delivered after promotion when the cap is full`, async () => {
    const { id } = await parkedDecisionFixture(kind)
    await park(id)
    const response = await decisions[kind].act(id)
    expect(response.status).toBe(200)
    expect(await status(id)).toBe('queued')
    expect(await delivered(id, decisions[kind].next)).toBe(false)
    // The arrivals ledger records the person's decision as handled: the server applied it.
    const ledger = await db.select().from(workStreamArrivals).where(eq(workStreamArrivals.workStreamId, id))
    expect(ledger.filter((row) => row.kind === 'person-decision').at(-1)).toMatchObject({
      origin: 'person',
      state: 'handled',
      wantsCapacity: false,
    })
    await freeSlot()
    await promoteEligibleQueuedStreams(squadId)
    expect(await status(id)).toBe('active')
    expect(await delivered(id, decisions[kind].next)).toBe(true)
  })
}

test('a revision of a parked stream promotes it at once when a slot is free, and waits when the cap is full', async () => {
  for (const slot of ['full', 'free'] as const) {
    const { id } = await started(definition())
    await park(id)
    if (slot === 'free') await freeSlot()
    const step = (await getFlow(id))!.state.definition.steps[0]!
    const response = await advance(id, admin.token, {
      action: 'revise',
      expectedVersion: await version(id),
      attemptId: 1,
      active: 'keep',
      reason: 'Allow a waived design while the stream is parked',
      operations: [{ op: 'put-step', step: { ...step, outcomes: { ...step.outcomes, waived: { next: 'approval' } } } }],
    })
    expect(response.status).toBe(200)
    expect(await status(id)).toBe(slot === 'free' ? 'active' : 'queued')
    // Out of the way of the next round.
    await db.update(workStreams).set({ status: 'done' }).where(eq(workStreams.id, id))
  }
})

// Item 4: a person completes and returns steps of parked work; an agent is told it waits for a slot.
test('a person completes an agent step of a parked stream; the next attempt waits for a slot', async () => {
  const { id } = await started(definition())
  await park(id)
  const response = await completeDesign(id, admin.token)
  expect(response.status).toBe(200)
  expect((await getFlow(id))!.state.attempts[1]).toMatchObject({ stepId: 'approval', status: 'running' })
  expect(await status(id)).toBe('queued')
})

// Phase 4: an agent may record its result while parked. Nothing is dispatched until admission.
test('the agent of a parked stream records its step result; the next step waits for admission', async () => {
  const { id, worker } = await started(definition())
  await park(id)
  const response = await completeDesign(id, worker.token)
  expect(response.status).toBe(200)
  const body = await response.json()
  expect(body.parkedNotice).toBe(PARKED_AGENT_RESULT_RECORDED)
  expect(body.parkedNotice).toContain('end your turn')
  // No inline assignment: the agent does not continue into the next step.
  expect(body.assignments).toBeUndefined()
  expect((await getFlow(id))!.state.attempts[0]).toMatchObject({ stepId: 'design', status: 'completed' })
  expect((await getFlow(id))!.state.attempts[1]).toMatchObject({ stepId: 'approval', status: 'running' })
  expect(await status(id)).toBe('queued')
})

test('an agent that records its result on parked work with a free slot is admitted and gets no parked notice', async () => {
  const { id, worker } = await started(definition())
  await park(id)
  await freeSlot()
  const response = await completeDesign(id, worker.token)
  expect(response.status).toBe(200)
  expect((await response.json()).parkedNotice).toBeUndefined()
  expect(await status(id)).toBe('active')
  expect((await getFlow(id))!.state.attempts[1]).toMatchObject({ stepId: 'approval', status: 'running' })
})

test('the agent of a parked stream is still refused behind its own blocking wait', async () => {
  const { id, worker } = await started(definition())
  await openWait(db, { workStreamId: id, type: 'question', referenceId: randomUUID(), flowAttemptId: 1 })
  await park(id)
  const response = await completeDesign(id, worker.token)
  expect(response.status).toBe(409)
  expect((await response.json()).error).toBe('Resolve the waits blocking this attempt before advancing')
  expect((await getFlow(id))!.state.attempts).toHaveLength(1)
})

test('the agent of a parked stream cannot delegate: a delegate would start another agent', async () => {
  const { id, worker } = await started(definition())
  await park(id)
  const response = await advance(id, worker.token, {
    action: 'delegate',
    expectedVersion: await version(id),
    attemptId: 1,
    participant: { agentTypeId: profile, session: 'reuse-within-stream' },
    task: 'Diagnose the failure.',
  })
  expect(response.status).toBe(409)
  expect((await response.json()).error).toBe(PARKED_AGENT_DELEGATION_REFUSAL)
  expect((await getFlow(id))!.state.attempts).toHaveLength(1)
})

async function atBuild() {
  const stream = await atGate()
  expect((await decide(stream.id, 'approved')).status).toBe(200)
  expect((await getFlow(stream.id))!.state.attempts[2]).toMatchObject({ stepId: 'build', status: 'running' })
  return stream
}
const returnBuild = async (id: string) => ({
  action: 'return',
  expectedVersion: await version(id),
  attemptId: 3,
  targetStepId: 'design',
  resumeAt: 'build',
  feedback: 'The design misses the rollback.',
  decisionBrief: brief,
})

test('a person returns an agent step of a parked stream; a slot then delivers the return', async () => {
  const { id } = await atBuild()
  await park(id)
  const response = await advance(id, admin.token, await returnBuild(id))
  expect(response.status).toBe(200)
  expect((await getFlow(id))!.state.attempts[3]).toMatchObject({ stepId: 'design', status: 'running' })
  expect(await status(id)).toBe('queued')
  expect(await delivered(id, 4)).toBe(false)
  await freeSlot()
  await promoteEligibleQueuedStreams(squadId)
  expect(await delivered(id, 4)).toBe(true)
})

test('the agent of a parked stream returns its own step; a slot then delivers the return', async () => {
  const { id, worker } = await atBuild()
  await park(id)
  const response = await advance(id, worker.token, await returnBuild(id))
  expect(response.status).toBe(200)
  expect((await response.json()).parkedNotice).toBe(PARKED_AGENT_RESULT_RECORDED)
  expect((await getFlow(id))!.state.attempts[3]).toMatchObject({ stepId: 'design', status: 'running' })
  expect(await status(id)).toBe('queued')
  expect(await delivered(id, 4)).toBe(false)
  await freeSlot()
  await promoteEligibleQueuedStreams(squadId)
  expect(await delivered(id, 4)).toBe(true)
})

test('complete and return stay refused on a paused stream', async () => {
  const { id, worker } = await atBuild()
  await pauseWorkStream(id)
  for (const token of [worker.token, admin.token]) {
    const response = await advance(id, token, await returnBuild(id))
    expect(response.status).toBe(409)
    expect((await response.json()).error).toBe('Work stream is paused; resume before advancing')
  }
  const completed = await advance(id, worker.token, {
    action: 'complete',
    expectedVersion: await version(id),
    attemptId: 3,
    outcome: 'completed',
    evidence: 'Built.',
  })
  expect(completed.status).toBe(409)
  expect((await getFlow(id))!.state.attempts).toHaveLength(3)
})
