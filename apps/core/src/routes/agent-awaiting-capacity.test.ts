import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { agents, db, squads } from '../db'
import { authzSentinel, identityMiddleware } from '../middleware'
import { assignRole, authHeaders, cleanupTestRbac, createTestRole, createTestUser, type TestUser } from '../test-utils'
import { agentsRouter } from './agents'

// GET /api/agents/:id/awaiting-capacity: the held-messages line of an agent's chat. What it lists is
// pinned in services/work-streams/arrivals.test.ts; this pins who may read it and what a miss returns.
const prefix = `agent-awaiting-capacity-${crypto.randomUUID()}`
const app = new Hono()
app.use('*', identityMiddleware)
app.use('/api/*', authzSentinel)
app.route('/api/agents', agentsRouter)
let reader: TestUser
let foreign: TestUser
let squadId: string | undefined
let agentId: string

beforeAll(async () => {
  ;[reader, foreign] = await Promise.all([createTestUser({ prefix }), createTestUser({ prefix })])
})
afterAll(async () => cleanupTestRbac(prefix))
afterEach(async () => {
  if (!squadId) return
  await db.delete(agents).where(eq(agents.squadId, squadId))
  await db.delete(squads).where(eq(squads.id, squadId))
  squadId = undefined
})

async function fixture() {
  const [squad] = await db.insert(squads).values({ name: prefix, purpose: 'Test' }).returning()
  squadId = squad!.id
  const [agent] = await db.insert(agents).values({ agentTypeId: prefix, squadId }).returning()
  agentId = agent!.id
  const role = await createTestRole({ prefix, permissions: ['agents:read'] })
  await assignRole({ userId: reader.id, roleId: role.id, scope: 'squad', squadId })
}

const get = (user?: TestUser, id = agentId) =>
  app.request(`/api/agents/${id}/awaiting-capacity`, { headers: user ? authHeaders(user.token) : {} })

describe('agent held-messages line', () => {
  test('a reader of the agent gets null when nothing is held', async () => {
    await fixture()
    const response = await get(reader)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ awaitingCapacity: null })
  })

  test('is refused without a session and to someone who cannot read the agent', async () => {
    await fixture()
    expect((await get()).status).toBe(401)
    expect([403, 404]).toContain((await get(foreign)).status)
    expect((await get(foreign)).status).not.toBe(200)
  })

  test('an unknown agent is never answered, the same refusal as the other agent reads', async () => {
    await fixture()
    // The read permission cannot resolve a squad for an unknown agent, so it refuses before the 404.
    expect([403, 404]).toContain((await get(reader, crypto.randomUUID())).status)
  })
})
