import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  advanceWorkflowRun,
  createBlankWorkflow,
  createWorkflowRun,
  resolveWorkflow,
  type WidgetWorkStreamRouting,
  type WorkInterestSnapshot,
  type WorkflowRun,
} from '@ficus/shared'
import { eq, inArray } from 'drizzle-orm'
import { Hono } from 'hono'
import { db } from '../db'
import {
  agentTypes,
  agents,
  liveActivityTokens,
  squads,
  workStreamFlowRuns,
  workStreams,
  workStreamWaits,
} from '../db/schema'
import { identityMiddleware } from '../middleware/identity'
import {
  assignRole,
  createTestRole,
  authHeaders,
  cleanupTestRbac,
  createTestAgentToken,
  createTestUser,
  type TestUser,
} from '../test-utils'
import { subscribeToSquad } from '../services/squad/subscriptions'
import { subscribeToWorkStream } from '../services/work-streams/subscriptions'
import { listWorkStreamNotifyUserIds } from '../services/attention/resolver'
import { registerLiveActivityFanout } from '../services/push/live-activity'
import { loadWorkInterestSnapshot } from '../services/push/work-interest'
import { pushRouter } from './push'

const prefix = `la-route-${crypto.randomUUID().slice(0, 8)}`

const app = new Hono()
app.use('*', identityMiddleware)
app.route('/api/push', pushRouter)

let user: TestUser
let other: TestUser
const tokens: string[] = []

function register(body: unknown, as: TestUser) {
  return app.request('/api/push/live-activity', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders(as.token) },
    body: JSON.stringify(body),
  })
}

beforeAll(async () => {
  user = await createTestUser({ prefix })
  other = await createTestUser({ prefix })
})

afterAll(async () => {
  for (const token of tokens) await db.delete(liveActivityTokens).where(eq(liveActivityTokens.apnsToken, token))
  await cleanupTestRbac(prefix)
})

describe('GET /api/push/work-interest', () => {
  test('rejects unauthenticated callers and returns the safe aggregate for a user', async () => {
    expect((await app.request('/api/push/work-interest')).status).toBe(401)
    const response = await app.request('/api/push/work-interest', { headers: authHeaders(user.token) })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      totalCount: 0,
      top: [],
      liveActivity: { activeCount: 0, needsYouCount: 0, top: [] },
    })
  })

  test('projects authoritative widget routing and readable labels only for user identities', async () => {
    const [squad, foreignSquad] = await db
      .insert(squads)
      .values([
        { name: `${prefix}-routing`, purpose: 'Widget routing' },
        { name: `${prefix}-foreign`, purpose: 'Other squad' },
      ])
      .returning()
    // A configured type name: widget labels read it, never the title-cased id or an agent's name alone.
    const builderType = `${prefix}-builder`
    await db.insert(agentTypes).values({ id: builderType, name: 'Builder', model: 'test:model', systemPrompt: 'test' })
    const [worker, verifier, foreign, privateAgent] = await db
      .insert(agents)
      .values([
        {
          squadId: squad.id,
          agentTypeId: builderType,
          metadata: { name: 'Example Worker', purpose: 'Widget docs' },
        },
        { squadId: squad.id, agentTypeId: builderType, metadata: { name: 'Example Verifier' } },
        { squadId: foreignSquad.id, agentTypeId: 'engineer', metadata: { name: 'Hidden foreign agent' } },
        { agentTypeId: 'manager', ownerUserId: other.id, metadata: { name: 'Hidden private agent' } },
      ])
      .returning()
    try {
      const [parallel, delivery, empty, noFlow, forbidden] = await db
        .insert(workStreams)
        .values([
          { squadId: squad.id, title: 'Parallel workflow', status: 'active' },
          { squadId: squad.id, title: 'Delivery workflow', status: 'active' },
          { squadId: squad.id, title: 'Empty workflow', status: 'active' },
          { squadId: squad.id, title: 'No activated workflow', status: 'queued' },
          { squadId: foreignSquad.id, title: 'Hidden foreign work', status: 'active' },
        ])
        .returning()
      const readable = await createTestRole({ prefix, permissions: ['squads:read', 'workstreams:read', 'agents:read'] })
      const workOnly = await createTestRole({ prefix, permissions: ['squads:read', 'workstreams:read'] })
      const typeReader = await createTestRole({ prefix, permissions: ['agent-types:read'] })
      await assignRole({ userId: user.id, roleId: typeReader.id, scope: 'system' })
      await assignRole({ userId: user.id, roleId: readable.id, scope: 'squad', squadId: squad.id })
      await assignRole({ userId: other.id, roleId: workOnly.id, scope: 'squad', squadId: squad.id })

      const attach = async (workStreamId: string, state: WorkflowRun, attemptAgents: Record<string, string> = {}) => {
        await db.insert(workStreamFlowRuns).values({
          workStreamId,
          activated: true,
          version: state.version,
          state,
          attemptAgents,
          source: resolveWorkflow({ kind: 'inline', definition: state.definition }),
          createRequestId: crypto.randomUUID(),
          createRequestHash: 'fixture',
          createdBy: 'test',
        })
      }
      const completeEntry = (state: WorkflowRun) =>
        advanceWorkflowRun(state, {
          expectedVersion: state.version,
          action: 'complete',
          attemptId: 1,
          outcome: 'completed',
          evidence: 'Fixture evidence',
        })
      const definition = createBlankWorkflow()
      const step = definition.steps[0]!
      const branchIds = ['implement', 'verify', 'foreign-branch', 'private-branch']
      const parallelState = completeEntry(
        createWorkflowRun({
          ...definition,
          steps: [
            { ...step, outcomes: { completed: { parallel: branchIds } } },
            ...branchIds.map((id) => ({ ...step, id })),
          ],
        })
      )
      await attach(parallel.id, parallelState, {
        '2': worker.id,
        '3': verifier.id,
        '4': foreign.id,
        '5': privateAgent.id,
      })
      const [hold, closed] = await db
        .insert(workStreamWaits)
        .values([
          {
            workStreamId: parallel.id,
            flowAttemptId: 4,
            type: 'dependency',
            referenceId: forbidden.id,
            message: 'Hidden wait reason',
          },
          {
            workStreamId: parallel.id,
            flowAttemptId: 3,
            type: 'manual',
            closedAt: new Date(),
            message: 'Hidden closed reason',
          },
        ])
        .returning()
      const completed = completeEntry(createWorkflowRun(definition))
      await attach(delivery.id, completed, { '1': verifier.id })
      await attach(empty.id, completed)

      const get = async (token: string): Promise<WorkInterestSnapshot> => {
        const response = await app.request('/api/push/work-interest', { headers: authHeaders(token) })
        expect(response.status).toBe(200)
        return response.json()
      }
      const visible = await get(user.token)
      const limited = await get(other.token)
      const linkedAgent = await createTestAgentToken({ agentId: worker.id, squadId: squad.id, userId: user.id })
      const agentView = await get(linkedAgent.token)
      const row = (snapshot: WorkInterestSnapshot, id: string) => snapshot.top.find((work) => work.id === id)!
      const base = await loadWorkInterestSnapshot(user.id)
      expect(base.top.every((work) => !Object.hasOwn(work, 'routing'))).toBe(true)
      // The account association preserves legacy access, but is not a signed-in widget session.
      expect(agentView.top.some((work) => Object.hasOwn(work, 'routing'))).toBe(false)
      expect({ ...agentView, asOf: base.asOf }).toEqual(base)
      expect(visible.top.map(({ id }) => id)).toEqual(base.top.map(({ id }) => id))
      expect(visible.totalCount).toBe(4)
      expect(visible.bucketCounts).toEqual(base.bucketCounts)
      expect(visible.liveActivity).toEqual(base.liveActivity)
      expect(limited.liveActivity).toEqual(visible.liveActivity)
      for (const field of ['routing', 'agentLabels', 'waitTypesById']) {
        for (const item of visible.liveActivity.top) expect(item).not.toHaveProperty(field)
      }
      const actors: WidgetWorkStreamRouting['attempts'] = [
        { attemptId: 2, stepId: 'implement', actor: 'agent', agentId: worker.id, state: 'actionable', waitIds: [] },
        { attemptId: 3, stepId: 'verify', actor: 'agent', agentId: verifier.id, state: 'actionable', waitIds: [] },
        { attemptId: 4, stepId: 'foreign-branch', actor: 'agent', agentId: null, state: 'waiting', waitIds: [hold.id] },
        { attemptId: 5, stepId: 'private-branch', actor: 'agent', agentId: null, state: 'actionable', waitIds: [] },
      ]
      const parallelRouting = { version: parallelState.version, attempts: actors, waitIds: [], delivery: null }
      expect(row(visible, parallel.id)).toMatchObject({
        assigneeAgentId: worker.id,
        // Two current agents of one type add their purpose, else their name.
        agentLabels: { [worker.id]: 'Builder (Widget docs)', [verifier.id]: 'Builder (Example Verifier)' },
        waitTypesById: { [hold.id]: 'dependency' },
      })
      expect(row(visible, parallel.id).routing).toEqual(parallelRouting)
      expect(row(limited, parallel.id)).toMatchObject({
        assigneeAgentId: worker.id,
        waitTypesById: { [hold.id]: 'dependency' },
      })
      expect(row(limited, parallel.id)).not.toHaveProperty('agentLabels')
      expect(row(limited, parallel.id).routing).toEqual({
        ...parallelRouting,
        attempts: actors.map((actor) => ({ ...actor, agentId: null })),
      })
      const deliveryRouting: NonNullable<WidgetWorkStreamRouting['delivery']> = {
        attemptId: 1,
        stepId: 'execute',
        agentId: verifier.id,
        version: completed.version,
        state: 'actionable',
        waitIds: [],
      }
      expect(row(visible, delivery.id).routing).toEqual({
        version: completed.version,
        waitIds: [],
        attempts: [],
        delivery: deliveryRouting,
      })
      expect(row(visible, delivery.id).agentLabels).toEqual({ [verifier.id]: 'Builder' })
      expect(row(limited, delivery.id).routing?.delivery).toEqual({ ...deliveryRouting, agentId: null })
      expect(row(visible, empty.id).routing).toEqual({
        version: completed.version,
        waitIds: [],
        attempts: [],
        delivery: null,
      })
      expect(row(visible, noFlow.id).routing).toBeNull()
      for (const snapshot of [visible, limited]) {
        const wire = JSON.stringify(snapshot)
        for (const forbiddenValue of [
          forbidden.id,
          forbidden.title,
          foreign.id,
          privateAgent.id,
          closed.id,
          'Hidden ',
          'Fixture evidence',
          'Example Worker',
        ]) {
          expect(wire).not.toContain(forbiddenValue)
        }
      }
    } finally {
      await db.delete(workStreams).where(inArray(workStreams.squadId, [squad.id, foreignSquad.id]))
      await db.delete(agents).where(inArray(agents.id, [worker.id, verifier.id, foreign.id, privateAgent.id]))
      await db.delete(squads).where(inArray(squads.id, [squad.id, foreignSquad.id]))
      await db.delete(agentTypes).where(eq(agentTypes.id, builderType))
    }
  })
})

test('widget rows carry the app badge state, telling an owner wait from a manager wait', async () => {
  const [squad] = await db
    .insert(squads)
    .values({ name: `${prefix}-badge`, purpose: 'Widget wait wording' })
    .returning()
  try {
    const [ownerWait, managerWait, running] = await db
      .insert(workStreams)
      .values([
        { squadId: squad!.id, title: 'Owner wait', status: 'active' },
        { squadId: squad!.id, title: 'Manager wait', status: 'active' },
        { squadId: squad!.id, title: 'No wait', status: 'queued' },
      ])
      .returning()
    await db.insert(workStreamWaits).values([
      { workStreamId: ownerWait!.id, type: 'manual', actor: 'owner', message: 'Hidden owner reason' },
      { workStreamId: managerWait!.id, type: 'manual', actor: 'manager', message: 'Hidden manager reason' },
    ])
    const role = await createTestRole({ prefix, permissions: ['squads:read', 'workstreams:read'] })
    await assignRole({ userId: user.id, roleId: role.id, scope: 'squad', squadId: squad!.id })

    const response = await app.request('/api/push/work-interest', { headers: authHeaders(user.token) })
    expect(response.status).toBe(200)
    const snapshot: WorkInterestSnapshot = await response.json()
    const row = (id: string) => snapshot.top.find((work) => work.id === id)!
    // Both keep the coarse bucket and wait types older native clients render.
    expect(row(ownerWait!.id)).toMatchObject({
      bucket: 'externalWait',
      openWaitTypes: ['manual'],
      presentationState: 'waiting_on_owner',
    })
    expect(row(managerWait!.id)).toMatchObject({
      bucket: 'externalWait',
      openWaitTypes: ['manual'],
      presentationState: 'waiting_on_manager',
    })
    expect(row(running!.id).presentationState).toBe('queued')
    for (const item of snapshot.liveActivity.top) expect(item).not.toHaveProperty('presentationState')
    const wire = JSON.stringify(snapshot)
    expect(wire).not.toContain('Hidden ')

    // A user who cannot read the squad still gets none of its rows.
    const hidden = await app.request('/api/push/work-interest', { headers: authHeaders(other.token) })
    const hiddenSnapshot: WorkInterestSnapshot = await hidden.json()
    expect(hiddenSnapshot.top.some((work) => work.squadId === squad!.id)).toBe(false)
  } finally {
    await db.delete(squads).where(eq(squads.id, squad!.id))
  }
})

test('default and explicit Show reach widgets and background Live Activities without alert subscriptions', async () => {
  const [squad] = await db
    .insert(squads)
    .values({ name: `${prefix}-show`, purpose: 'Native passive visibility' })
    .returning()
  const [stream] = await db
    .insert(workStreams)
    .values({ squadId: squad!.id, title: 'Visible work', status: 'active' })
    .returning()
  await db.insert(workStreamWaits).values({ workStreamId: stream!.id, type: 'review' })
  // workstreams:respond lets the user clear the review, so it waits on them and keeps the card up.
  const role = await createTestRole({ prefix, permissions: ['squads:read', 'workstreams:read', 'workstreams:respond'] })
  await assignRole({ userId: user.id, roleId: role.id, scope: 'squad', squadId: squad!.id })
  const token = `${prefix}-show-update`
  tokens.push(token)
  let scheduled = 0
  const sent: unknown[] = []
  const fanout = registerLiveActivityFanout(
    { on: () => () => {} },
    {
      hasApnsConfig: () => true,
      setTimer: () => {
        scheduled++
        return 1 as unknown as ReturnType<typeof setTimeout>
      },
      clearTimer: () => {},
      send: async (_token, payload) => {
        sent.push(payload)
        return { ok: true, status: 200 }
      },
    }
  )
  const snapshot = async (as = user) => {
    const response = await app.request('/api/push/work-interest', { headers: authHeaders(as.token) })
    expect(response.status).toBe(200)
    return response.json()
  }
  try {
    expect((await snapshot()).top.map((row: { id: string }) => row.id)).toEqual([stream!.id])
    expect((await snapshot(other)).totalCount).toBe(0)
    expect(await listWorkStreamNotifyUserIds(stream!.id, squad!.id, 'progress')).toEqual([])
    expect((await register({ apnsToken: token, kind: 'update', activityId: 'show-activity' }, user)).status).toBe(201)
    await fanout.onWorkStreamEvent({ squadId: squad!.id, workStreamId: stream!.id })
    expect(scheduled).toBeGreaterThan(0)
    await fanout.flushUser(user.id)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ event: 'update', contentState: { top: [{ id: stream!.id }] } })
    await subscribeToSquad(squad!.id, user.id, { decisions: 'show', progress: 'show' })
    expect((await snapshot()).totalCount).toBe(1)
    expect(await listWorkStreamNotifyUserIds(stream!.id, squad!.id, 'decisions')).toEqual([])
    await subscribeToWorkStream(stream!.id, user.id, { decisions: 'mute', progress: 'mute' })
    expect((await snapshot()).totalCount).toBe(0)
    await fanout.flushUser(user.id)
    expect(sent.at(-1)).toMatchObject({ event: 'end', contentState: { top: [] } })
  } finally {
    fanout.stop()
    await db.delete(liveActivityTokens).where(eq(liveActivityTokens.apnsToken, token))
    await db.delete(squads).where(eq(squads.id, squad!.id))
  }
})

describe('POST /api/push/live-activity', () => {
  test('rejects an unauthenticated caller', async () => {
    const response = await app.request('/api/push/live-activity', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apnsToken: 'nope', kind: 'start' }),
    })
    expect(response.status).toBe(401)
  })

  test('requires an apnsToken', async () => {
    expect((await register({ kind: 'start' }, user)).status).toBe(400)
  })

  test('rejects a kind outside start|update rather than storing an unroutable row', async () => {
    expect((await register({ apnsToken: 'tok-bad-kind', kind: 'device' }, user)).status).toBe(400)
  })

  // An update token that names no activity can never be targeted at one, so it must not be stored.
  test('requires activityId for an update token', async () => {
    const response = await register({ apnsToken: 'tok-no-activity', kind: 'update' }, user)
    expect(response.status).toBe(400)
    const rows = await db.select().from(liveActivityTokens).where(eq(liveActivityTokens.apnsToken, 'tok-no-activity'))
    expect(rows).toHaveLength(0)
  })

  test('registers an update token', async () => {
    const token = `tok-update-${crypto.randomUUID()}`
    tokens.push(token)
    const response = await register({ apnsToken: token, kind: 'update', activityId: 'act-1' }, user)
    expect(response.status).toBe(201)
    expect(await response.json()).toMatchObject({ kind: 'update', activityId: 'act-1' })
  })

  test('registers a start token with no activity binding', async () => {
    const token = `tok-start-${crypto.randomUUID()}`
    tokens.push(token)
    const response = await register({ apnsToken: token, kind: 'start' }, user)
    expect(response.status).toBe(201)
    expect(await response.json()).toMatchObject({ kind: 'start', activityId: null })
  })
})

describe('DELETE /api/push/live-activity', () => {
  function unregister(apnsToken: string, as: TestUser) {
    return app.request('/api/push/live-activity', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json', ...authHeaders(as.token) },
      body: JSON.stringify({ apnsToken }),
    })
  }

  test('a user cannot delete another user’s token, and the row survives', async () => {
    const token = `tok-scoped-${crypto.randomUUID()}`
    tokens.push(token)
    await register({ apnsToken: token, kind: 'start' }, user)

    expect((await unregister(token, other)).status).toBe(404)
    expect(await db.select().from(liveActivityTokens).where(eq(liveActivityTokens.apnsToken, token))).toHaveLength(1)

    expect((await unregister(token, user)).status).toBe(200)
    expect(await db.select().from(liveActivityTokens).where(eq(liveActivityTokens.apnsToken, token))).toHaveLength(0)
  })

  test('404s an unknown token instead of reporting success', async () => {
    expect((await unregister('tok-never-registered', user)).status).toBe(404)
  })
})
