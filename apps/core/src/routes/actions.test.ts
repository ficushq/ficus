import { storedLegacyWorkStream } from '../test-utils/stored-legacy-work-stream'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { eq, inArray } from 'drizzle-orm'
import { Hono } from 'hono'
import { db } from '../db'
import {
  agentQuestionRecipients,
  agentQuestionWorkStreamOrigins,
  agentQuestions,
  agents,
  agentTypes,
  integrationEventPollingCursors,
  squads,
  workStreamFlowRuns,
  workStreamWaits,
  workStreams,
} from '../db/schema'
import { Agent } from '../entities/Agent'
import { AgentType } from '../entities/AgentType'
import { Squad } from '../entities/Squad'
import { identityMiddleware } from '../middleware/identity'
import { subscribeToSquad } from '../services/squad/subscriptions'
import { parkWorkStream } from '../services/work-streams/admission'
import { openWait } from '../services/work-streams/waits'
import { assignRole, authHeaders, cleanupTestRbac, createTestRole, createTestUser, type TestUser } from '../test-utils'
import { createBlankWorkflow, createWorkflowRun, type WorkStreamActionData } from '@ficus/shared'
import { actionsRouter } from './actions'

const app = new Hono()
app.use('*', identityMiddleware)
app.route('/api/actions', actionsRouter)

const prefix = `actions-route-${crypto.randomUUID()}`
let squad: Squad
let responder: TestUser
let updater: TestUser
let reader: TestUser
let ownerOnly: TestUser
const agentIds: string[] = []

beforeAll(async () => {
  await AgentType.create({ id: `${prefix}-type`, name: 'Action route', model: 'test:model', systemPrompt: 'test' })
  squad = await Squad.create({ name: prefix, purpose: 'pending action route matrix' })
  responder = await createTestUser({ prefix: `${prefix}-responder` })
  updater = await createTestUser({ prefix: `${prefix}-updater` })
  reader = await createTestUser({ prefix: `${prefix}-reader` })
  ownerOnly = await createTestUser({ prefix: `${prefix}-owner` })
  const responderRole = await createTestRole({
    prefix: `${prefix}-responder-role`,
    permissions: ['actions:read', 'agents:run', 'workstreams:respond'],
  })
  const updaterRole = await createTestRole({
    prefix: `${prefix}-updater-role`,
    permissions: ['actions:read', 'workstreams:update'],
  })
  const readerRole = await createTestRole({ prefix: `${prefix}-reader-role`, permissions: ['actions:read'] })
  await assignRole({ userId: responder.id, roleId: responderRole.id, scope: 'squad', squadId: squad.id })
  await assignRole({ userId: updater.id, roleId: updaterRole.id, scope: 'squad', squadId: squad.id })
  await assignRole({ userId: reader.id, roleId: readerRole.id, scope: 'squad', squadId: squad.id })
  await Promise.all([
    subscribeToSquad(squad.id, responder.id),
    subscribeToSquad(squad.id, updater.id),
    subscribeToSquad(squad.id, reader.id),
  ])

  const squadQuestionAgent = await Agent.create({ agentTypeId: `${prefix}-type`, squadId: squad.id })
  const errorAgent = await Agent.create({ agentTypeId: `${prefix}-type`, squadId: squad.id })
  const asyncAgent = await Agent.create({
    agentTypeId: `${prefix}-type`,
    squadId: squad.id,
    ownerUserId: responder.id,
  })
  const personalAgent = await Agent.create({ agentTypeId: `${prefix}-type`, ownerUserId: ownerOnly.id })
  agentIds.push(squadQuestionAgent.id, errorAgent.id, asyncAgent.id, personalAgent.id)
  await db
    .update(agents)
    .set({
      status: 'waiting-input',
      questionData: { questions: [{ id: 'input', type: 'text', question: 'Squad input?' }] },
    })
    .where(eq(agents.id, squadQuestionAgent.id))
  await db
    .update(agents)
    .set({
      status: 'waiting-input',
      questionData: { questions: [{ id: 'rate_limit', type: 'text', question: 'Provider unavailable' }] },
    })
    .where(eq(agents.id, errorAgent.id))
  await db
    .update(agents)
    .set({
      status: 'waiting-input',
      questionData: { questions: [{ id: 'rate_limit', type: 'text', question: 'Personal provider unavailable' }] },
    })
    .where(eq(agents.id, personalAgent.id))
  await db.insert(agentQuestions).values([
    {
      agentId: asyncAgent.id,
      squadId: squad.id,
      ownerUserId: responder.id,
      questionData: { questions: [{ id: 'async', type: 'text', question: 'Async input?' }] },
    },
    {
      agentId: personalAgent.id,
      ownerUserId: ownerOnly.id,
      questionData: { questions: [{ id: 'personal', type: 'text', question: 'Personal input?' }] },
    },
  ])

  const review = await storedLegacyWorkStream({ squadId: squad.id, title: `${prefix} review` })
  await review.handoffForReview({ message: 'Review this' })
  const blocked = await storedLegacyWorkStream({ squadId: squad.id, title: `${prefix} blocked` })
  await blocked.block({ message: 'Need input' })
  const queuedReview = await storedLegacyWorkStream({ squadId: squad.id, title: `${prefix} queued review` })
  await queuedReview.handoffForReview({ message: 'Queued review' })
  await db.update(workStreams).set({ status: 'queued' }).where(eq(workStreams.id, queuedReview.id))
  const queuedBlocked = await storedLegacyWorkStream({ squadId: squad.id, title: `${prefix} queued blocked` })
  await queuedBlocked.block({ message: 'Queued input' })
  await db.update(workStreams).set({ status: 'queued' }).where(eq(workStreams.id, queuedBlocked.id))
  const terminal = await storedLegacyWorkStream({ squadId: squad.id, title: `${prefix} terminal` })
  await terminal.handoffForReview({ message: 'Must be filtered' })
  await db.update(workStreams).set({ status: 'canceled' }).where(eq(workStreams.id, terminal.id))
})

afterAll(async () => {
  await db.delete(agentQuestions).where(inArray(agentQuestions.agentId, agentIds))
  await db.delete(workStreams).where(eq(workStreams.squadId, squad.id))
  await db.delete(agents).where(inArray(agents.id, agentIds))
  await db.delete(squads).where(eq(squads.id, squad.id))
  await db.delete(agentTypes).where(eq(agentTypes.id, `${prefix}-type`))
  await cleanupTestRbac(prefix)
})

describe('GET /api/actions/pending policy matrix', () => {
  test('serializes all five current action types in priority order with ISO timestamps and response capability', async () => {
    const response = await app.request('/api/actions/pending', { headers: authHeaders(responder.token) })
    expect(response.status).toBe(200)
    const actions = (await response.json()) as Array<{
      id: string
      type: string
      priority: number
      createdAt: string
      canRespond: boolean
      data: { workStreamTitle?: string }
    }>
    expect(actions.map((action) => action.type)).toEqual([
      'agent-error',
      'agent-question',
      'squad-question',
      'workstream-review',
      'workstream-review',
      'workstream-blocked',
      'workstream-blocked',
    ])
    expect(actions.map((action) => action.priority)).toEqual([0, 1, 1, 2, 2, 3, 3])
    expect(actions.every((action) => !Number.isNaN(Date.parse(action.createdAt)))).toBe(true)
    expect(actions.every((action) => action.canRespond)).toBe(true)
    expect(actions.some((action) => action.data.workStreamTitle?.includes('terminal'))).toBe(false)
    expect(actions.some((action) => action.data.workStreamTitle?.includes('queued review'))).toBe(true)
    expect(actions.some((action) => action.data.workStreamTitle?.includes('queued blocked'))).toBe(true)
  })

  test('marks the questions and gates that alert the viewer: Decisions at Notify alerts, Show only lists', async () => {
    type Listed = Array<{ type: string; alerts?: boolean; data: { questionData?: unknown } }>
    const notified = (await (
      await app.request('/api/actions/pending', { headers: authHeaders(responder.token) })
    ).json()) as Listed
    expect(notified.length).toBeGreaterThan(0)
    for (const action of notified) expect(action.alerts).toBe(action.type === 'agent-error' ? undefined : true)

    // The same items at Show: still listed in Needs you, but none of them alerts. The async question
    // is the exception: the responder is its owner snapshot, not a direct recipient or a personal
    // owner, so it follows the squad level like the rest.
    await subscribeToSquad(squad.id, responder.id, { decisions: 'show', progress: 'notify' })
    try {
      const shown = (await (
        await app.request('/api/actions/pending', { headers: authHeaders(responder.token) })
      ).json()) as Listed
      expect(shown.map((action) => action.type)).toEqual(notified.map((action) => action.type))
      expect(shown.every((action) => action.alerts === undefined)).toBe(true)
    } finally {
      await subscribeToSquad(squad.id, responder.id, { decisions: 'notify', progress: 'notify' })
    }

    // A squadless personal agent's question always alerts its owner.
    const personal = (await (
      await app.request('/api/actions/pending', { headers: authHeaders(ownerOnly.token) })
    ).json()) as Listed
    expect(personal.find((action) => action.type === 'agent-question')?.alerts).toBe(true)
  })

  test('a direct recipient is alerted about a question even at Show, and nobody else is', async () => {
    const [direct, other] = await db
      .insert(agentQuestions)
      .values(
        ['asked of you?', 'asked of the squad?'].map((question) => ({
          agentId: agentIds[2]!,
          squadId: squad.id,
          ownerUserId: responder.id,
          questionData: { questions: [{ id: 'direct', type: 'text' as const, question }] },
        }))
      )
      .returning()
    await db.insert(agentQuestionRecipients).values({
      questionId: direct!.id,
      userId: responder.id,
      reason: 'execution-participant',
    })
    await subscribeToSquad(squad.id, responder.id, { decisions: 'show', progress: 'notify' })
    try {
      const listed = (await (
        await app.request('/api/actions/pending', { headers: authHeaders(responder.token) })
      ).json()) as Array<{ id: string; alerts?: boolean }>
      expect(listed.find((action) => action.id === `agent-question:${direct!.id}`)?.alerts).toBe(true)
      const squadOnly = listed.find((action) => action.id === `agent-question:${other!.id}`)
      expect(squadOnly).toBeDefined()
      expect(squadOnly!.alerts).toBeUndefined()
    } finally {
      await subscribeToSquad(squad.id, responder.id, { decisions: 'notify', progress: 'notify' })
      await db.delete(agentQuestions).where(inArray(agentQuestions.id, [direct!.id, other!.id]))
    }
  })

  test('names the work stream a question was asked from only when it has exactly one origin', async () => {
    const origin = await storedLegacyWorkStream({ squadId: squad.id, title: `${prefix} question origin` })
    const other = await storedLegacyWorkStream({ squadId: squad.id, title: `${prefix} second origin` })
    const [single, shared] = await db
      .insert(agentQuestions)
      .values(
        ['single origin?', 'two origins?'].map((question) => ({
          agentId: agentIds[2]!,
          squadId: squad.id,
          ownerUserId: responder.id,
          questionData: { questions: [{ id: 'origin', type: 'text' as const, question }] },
        }))
      )
      .returning()
    try {
      await db.insert(agentQuestionWorkStreamOrigins).values([
        { questionId: single!.id, workStreamId: origin.id },
        { questionId: shared!.id, workStreamId: origin.id },
        { questionId: shared!.id, workStreamId: other.id },
      ])
      const response = await app.request('/api/actions/pending', { headers: authHeaders(responder.token) })
      expect(response.status).toBe(200)
      const actions = (await response.json()) as Array<{ id: string; data: { workStream?: unknown } }>
      expect(actions.find((action) => action.id === `agent-question:${single!.id}`)?.data.workStream).toEqual({
        id: origin.id,
        number: origin.number,
        title: `${prefix} question origin`,
      })
      const sharedAction = actions.find((action) => action.id === `agent-question:${shared!.id}`)
      expect(sharedAction).toBeDefined()
      expect(sharedAction!.data.workStream).toBeUndefined()
    } finally {
      await db.delete(agentQuestions).where(inArray(agentQuestions.id, [single!.id, shared!.id]))
      await db.delete(workStreams).where(inArray(workStreams.id, [origin.id, other.id]))
    }
  })

  test('carries the wait requester without a stored assignee and never exposes the agent purpose', async () => {
    const purposeful = await Agent.create({
      agentTypeId: `${prefix}-type`,
      squadId: squad.id,
      ownerUserId: responder.id,
      metadata: { name: 'Requester', purpose: 'SYNTHETIC_PRIVATE_PURPOSE' },
    })
    const held = await storedLegacyWorkStream({
      squadId: squad.id,
      title: `${prefix} requester type`,
    })
    const [question] = await db
      .insert(agentQuestions)
      .values({
        agentId: purposeful.id,
        squadId: squad.id,
        ownerUserId: responder.id,
        questionData: { questions: [{ id: 'purpose', type: 'text' as const, question: 'Purpose?' }] },
      })
      .returning()
    try {
      await openWait(db, {
        workStreamId: held.id,
        type: 'manual',
        createdBy: 'agent',
        createdByAgentId: purposeful.id,
        structured: {
          version: 0,
          request: {
            schemaVersion: 1,
            kind: 'provide',
            purpose: 'task-input',
            input: { type: 'file', path: 'inputs/destinations.json' },
            use: 'Choose the destinations',
          },
          summary: {
            text: 'Choose the destinations',
            attempted: 'Choose the destinations',
            attemptCount: 0,
            lastError: null,
          },
        },
      })
      const response = await app.request('/api/actions/pending', { headers: authHeaders(responder.token) })
      expect(response.status).toBe(200)
      const body = await response.text()
      // Seeing an action does not grant reading the agent, so its purpose never rides along.
      expect(body).not.toContain('SYNTHETIC_PRIVATE_PURPOSE')
      const actions = JSON.parse(body) as Array<{ id: string; data: WorkStreamActionData & { agentTypeId?: string } }>
      expect(actions.find((action) => action.id === `agent-question:${question!.id}`)?.data.agentTypeId).toBe(
        `${prefix}-type`
      )
      const blocked = actions.find((action) => action.data.workStreamId === held.id)
      expect(blocked?.data).toMatchObject({
        assigneeAgentId: purposeful.id,
        assigneeName: purposeful.metadata?.name,
        assigneeAgentTypeId: `${prefix}-type`,
      })
    } finally {
      await db.delete(agentQuestions).where(eq(agentQuestions.id, question!.id))
      await db.delete(workStreams).where(eq(workStreams.id, held.id))
      await db.delete(agents).where(eq(agents.id, purposeful.id))
    }
  })

  test('uses a single runnable step for unattributed waits and never guesses between siblings', async () => {
    const single = await storedLegacyWorkStream({ squadId: squad.id, title: `${prefix} single step` })
    const parallel = await storedLegacyWorkStream({
      squadId: squad.id,
      title: `${prefix} parallel steps`,
      assigneeAgentId: agentIds[0],
    })
    const definition = createBlankWorkflow()
    const state = createWorkflowRun(definition)
    const second = { ...state.attempts[0]!, id: 2 }
    try {
      for (const [stream, parallelRun] of [
        [single, false],
        [parallel, true],
      ] as const) {
        await db.insert(workStreamFlowRuns).values({
          workStreamId: stream.id,
          activated: true,
          state: parallelRun ? { ...state, attempts: [...state.attempts, second] } : state,
          attemptAgents: parallelRun ? { '1': agentIds[0]!, '2': agentIds[1]! } : { '1': agentIds[1]! },
          source: { schemaVersion: 1, source: { kind: 'inline' }, definition },
          createRequestId: crypto.randomUUID(),
          createRequestHash: 'fixture',
          createdBy: 'test',
        })
      }
      const { wait: singleWait } = await openWait(db, { workStreamId: single.id, type: 'manual', message: 'Input' })
      const { wait: parallelWait } = await openWait(db, { workStreamId: parallel.id, type: 'manual', message: 'Input' })
      const response = await app.request('/api/actions/pending', { headers: authHeaders(responder.token) })
      expect(response.status).toBe(200)
      const actions = (await response.json()) as Array<{ data: WorkStreamActionData }>
      const requester = (id: string) => actions.find(({ data }) => data.waitId === id)!.data
      expect(requester(singleWait.id)).toMatchObject({
        assigneeAgentId: agentIds[1],
        assigneeAgentTypeId: `${prefix}-type`,
      })
      expect(requester(parallelWait.id)).toMatchObject({ assigneeAgentId: null, assigneeName: null })
      expect(requester(parallelWait.id)).not.toHaveProperty('assigneeAgentTypeId')

      // Persist historical attribution from a different creator, as can be present on older waits.
      const [scoped, creatorOnly] = await db
        .insert(workStreamWaits)
        .values([
          {
            workStreamId: parallel.id,
            type: 'manual',
            flowAttemptId: second.id,
            createdBy: 'agent',
            createdByAgentId: agentIds[0],
            message: 'Scoped input',
          },
          {
            workStreamId: parallel.id,
            type: 'manual',
            flowAttemptId: 99,
            createdBy: 'agent',
            createdByAgentId: agentIds[0],
            message: 'Historical input',
          },
        ])
        .returning()
      const updated = await app.request('/api/actions/pending', { headers: authHeaders(responder.token) })
      expect(updated.status).toBe(200)
      const scopedActions = (await updated.json()) as Array<{ data: WorkStreamActionData }>
      expect(scopedActions.find(({ data }) => data.waitId === scoped!.id)?.data.assigneeAgentId).toBe(agentIds[1]!)
      expect(scopedActions.find(({ data }) => data.waitId === creatorOnly!.id)?.data.assigneeAgentId).toBe(agentIds[0]!)
    } finally {
      await db.delete(workStreams).where(inArray(workStreams.id, [single.id, parallel.id]))
    }
  })

  test('serializes concurrent waits with full stable identities and checkpoint truth', async () => {
    const manual = await storedLegacyWorkStream({ squadId: squad.id, title: `${prefix} exact manual waits` })
    const checkpoint = await storedLegacyWorkStream({ squadId: squad.id, title: `${prefix} exact checkpoint` })
    try {
      const first = await manual.block({ message: 'first input' })
      const second = await manual.block({ message: 'second input' })
      const { wait: review } = await checkpoint.handoffForReview({
        message: 'checkpoint review',
        completesOnApproval: false,
      })

      const response = await app.request('/api/actions/pending', { headers: authHeaders(responder.token) })
      expect(response.status).toBe(200)
      const actions = (await response.json()) as Array<{ id: string; data: WorkStreamActionData }>
      for (const wait of [first, second, review]) {
        const action = actions.find((item) => item.data.waitId === wait.id)
        expect(action).toBeDefined()
        expect(action!.id).toEndWith(`:${wait.id}`)
        expect(action!.data.wait).toMatchObject({
          id: wait.id,
          type: wait.type,
          message: wait.message,
          completesOnApproval: wait.completesOnApproval,
        })
        expect(action!.data.focus).toEqual({
          kind: 'workstream-wait',
          workStreamId: wait.workStreamId,
          waitId: wait.id,
        })
      }
    } finally {
      await db.delete(workStreams).where(inArray(workStreams.id, [manual.id, checkpoint.id]))
    }
  })

  test('includes a stream parked through the verb path but excludes dependency and question waits', async () => {
    const parked = await storedLegacyWorkStream({ squadId: squad.id, title: `${prefix} parked via verb` })
    const dependency = await storedLegacyWorkStream({ squadId: squad.id, title: `${prefix} dependency only` })
    const question = await storedLegacyWorkStream({ squadId: squad.id, title: `${prefix} question only` })
    try {
      const manual = await parked.block({ message: 'parked manual input' })
      await parkWorkStream(parked.id)
      const dependencyWait = await openWait(db, {
        workStreamId: dependency.id,
        type: 'dependency',
        referenceId: parked.id,
      })
      const questionWait = await openWait(db, {
        workStreamId: question.id,
        type: 'question',
        referenceId: crypto.randomUUID(),
      })

      const response = await app.request('/api/actions/pending', { headers: authHeaders(responder.token) })
      const actions = (await response.json()) as Array<{ id: string; data: WorkStreamActionData }>
      expect(actions.some((action) => action.data.waitId === manual.id)).toBe(true)
      expect(actions.some((action) => action.data.waitId === dependencyWait.wait.id)).toBe(false)
      expect(actions.some((action) => action.data.waitId === questionWait.wait.id)).toBe(false)
    } finally {
      await db.delete(workStreams).where(inArray(workStreams.id, [parked.id, dependency.id, question.id]))
    }
  })

  test('keeps the same watched actions visible but read-only without mutation permissions', async () => {
    const response = await app.request('/api/actions/pending', { headers: authHeaders(reader.token) })
    expect(response.status).toBe(200)
    const actions = (await response.json()) as Array<{ type: string; canRespond: boolean }>
    expect(new Set(actions.map((action) => action.type))).toEqual(
      new Set(['agent-error', 'agent-question', 'squad-question', 'workstream-review', 'workstream-blocked'])
    )
    expect(actions).toHaveLength(7)
    expect(actions.every((action) => action.canRespond === false)).toBe(true)
  })

  test('grants work-stream capability independently through workstreams:update', async () => {
    const response = await app.request('/api/actions/pending', { headers: authHeaders(updater.token) })
    expect(response.status).toBe(200)
    const actions = (await response.json()) as Array<{ type: string; canRespond: boolean }>
    expect(actions.filter((action) => action.type.startsWith('workstream-'))).toHaveLength(4)
    expect(actions.filter((action) => action.type.startsWith('workstream-')).every((action) => action.canRespond)).toBe(
      true
    )
    expect(
      actions.filter((action) => !action.type.startsWith('workstream-')).every((action) => !action.canRespond)
    ).toBe(true)
  })

  test('owners without actions:read receive only their personal question and error bypasses', async () => {
    const response = await app.request('/api/actions/pending', { headers: authHeaders(ownerOnly.token) })
    expect(response.status).toBe(200)
    const actions = (await response.json()) as Array<{ type: string; canRespond: boolean; squadId?: string }>
    expect(actions.map((action) => action.type)).toEqual(['agent-error', 'agent-question'])
    expect(actions.every((action) => action.squadId === undefined)).toBe(true)
    expect(actions.every((action) => action.canRespond)).toBe(true)
  })
})

describe('GET /api/actions/pending delivery gates', () => {
  test('lists a PR awaiting human review by default, and the types filter narrows the response', async () => {
    const stream = await storedLegacyWorkStream({ squadId: squad.id, title: `${prefix} pr review gate` })
    const resourceKey = `${prefix}:delivery-gate`
    await db
      .update(workStreams)
      .set({
        metadata: {
          codeHost: { integration: 'github', repository: 'acme/widgets', changeRequest: { number: 7 } },
        },
      })
      .where(eq(workStreams.id, stream.id))
    const definition = createBlankWorkflow()
    definition.completion = { mode: 'auto-merge', followChanges: true }
    await db.insert(workStreamFlowRuns).values({
      workStreamId: stream.id,
      activated: true,
      state: { ...createWorkflowRun(definition), status: 'completion-ready' },
      source: { schemaVersion: 1, source: { kind: 'inline' }, definition },
      createRequestId: crypto.randomUUID(),
      createRequestHash: 'fixture',
      createdBy: 'test',
    })
    await db.insert(integrationEventPollingCursors).values({
      providerKey: 'github',
      resourceKey,
      cursor: {
        deliveryPresentation: {
          version: 1,
          squadId: squad.id,
          connectionId: crypto.randomUUID(),
          repository: 'acme/widgets',
          number: 7,
          observedAt: new Date().toISOString(),
          source: 'graphql',
          headSha: 'a'.repeat(40),
          state: 'open',
          draft: false,
          mergeState: 'blocked',
          reviewDecision: 'required',
          checksState: 'pending',
          pendingHumanReview: false,
        },
      },
    })
    try {
      const list = async (query: string, token = responder.token) => {
        const response = await app.request(`/api/actions/pending${query}`, { headers: authHeaders(token) })
        expect(response.status).toBe(200)
        return (await response.json()) as Array<{ id: string; type: string; canRespond: boolean; data: unknown }>
      }
      const gateId = `workstream-delivery:${stream.id}:review`

      // No query: every type, delivery gates alongside the wait-backed and question actions.
      const actions = await list('')
      const types = new Set(actions.map((action) => action.type))
      for (const type of ['agent-error', 'agent-question', 'workstream-review', 'workstream-delivery']) {
        expect(types.has(type)).toBe(true)
      }
      expect(actions.find((action) => action.type === 'workstream-delivery')).toMatchObject({
        id: `workstream-delivery:${stream.id}:review`,
        canRespond: false,
        data: {
          workStreamId: stream.id,
          deliveryKind: 'review',
          pullRequests: [{ repository: 'acme/widgets', number: 7 }],
        },
      })

      // The retired opt-in no longer changes the response: a stale client gets every type.
      expect((await list('?include=workstream-delivery')).map((action) => action.id)).toEqual(
        actions.map((action) => action.id)
      )
      expect((await list('?include=agent-error')).map((action) => action.id)).toEqual(
        actions.map((action) => action.id)
      )

      // types narrows to exactly the listed types, keeping the server's order.
      expect(await list('?types=workstream-delivery')).toEqual(
        actions.filter((action) => action.type === 'workstream-delivery')
      )
      const narrowed = await list('?types=agent-error,%20workstream-review')
      expect(narrowed.length).toBeGreaterThan(0)
      expect(narrowed).toEqual(
        actions.filter((action) => action.type === 'agent-error' || action.type === 'workstream-review')
      )
      // The repeated form is the same filter.
      expect(await list('?types=agent-error&types=workstream-review')).toEqual(narrowed)
      expect((await list('?types=agent-error')).some((action) => action.id === gateId)).toBe(false)
      // An empty filter is the same as none.
      expect((await list('?types=')).map((action) => action.id)).toEqual(actions.map((action) => action.id))

      // An unknown type is rejected rather than read as an empty list.
      const invalid = await app.request('/api/actions/pending?types=workstream-delivery,nope', {
        headers: authHeaders(responder.token),
      })
      expect(invalid.status).toBe(400)
      expect(await invalid.json()).toMatchObject({
        code: 'invalid_action_type',
        error: 'Unknown pending action type: nope',
        validTypes: expect.arrayContaining(['workstream-delivery', 'agent-error']),
      })

      // A reader without actions:read never sees it, filtered or not.
      expect((await list('', ownerOnly.token)).some((action) => action.type === 'workstream-delivery')).toBe(false)
      expect(await list('?types=workstream-delivery', ownerOnly.token)).toEqual([])
    } finally {
      await db.delete(integrationEventPollingCursors).where(eq(integrationEventPollingCursors.resourceKey, resourceKey))
    }
  })
})
