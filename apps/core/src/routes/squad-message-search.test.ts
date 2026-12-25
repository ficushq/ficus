import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { eq, inArray, notInArray, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import {
  MESSAGE_SEARCH_INCOMPLETE_CODE,
  type AgentStatus,
  type MessageSearchQuery,
  type SquadMessageSearchResponse,
} from '@ficus/shared'
import { agentsRouter } from './agents'
import { squadsRouter } from './squads'
import { identityMiddleware } from '../middleware/identity'
import { AgentType } from '../entities/AgentType'
import { Squad } from '../entities/Squad'
import { Agent } from '../entities/Agent'
import { agentTokens, agentTypes, agents, db, messages, roles, setDatabaseQueryObserverForTest, squads } from '../db'
import { MessageSearchTimeoutError, searchAgentMessages, searchSquadMessages } from '../services/agent/message-search'
import { RoleSync } from '../services/config-sync/role-sync'
import {
  assignRole,
  authHeaders,
  cleanupTestRbac,
  createTestAdmin,
  createTestAgentToken,
  createTestRole,
  createTestUser,
  type TestUser,
} from '../test-utils'

const app = new Hono()
app.use('*', identityMiddleware)
app.route('/api/agents', agentsRouter)
app.route('/api/squads', squadsRouter)

const prefix = `squad-search-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
const agentTypeId = `${prefix}-type`
const createdAgentIds: string[] = []
let admin: TestUser
let owner: TestUser
let squad: Squad
let otherSquad: Squad
const byName = new Map<string, Agent>()
/** Other files expect the shared database without the default roles this one seeds. */
let rolesBefore: string[] = []

async function createAgent(name: string, input: Partial<Parameters<typeof Agent.create>[0]>) {
  const agent = await Agent.create({ agentTypeId, squadId: squad.id, metadata: { name }, ...input })
  createdAgentIds.push(agent.id)
  byName.set(name, agent)
  return agent
}

const search = (squadId: string, token: string, params: Record<string, string>) =>
  app.request(`/api/squads/${squadId}/messages/search?${new URLSearchParams(params)}`, { headers: authHeaders(token) })

async function found(token: string, params: Record<string, string>) {
  const res = await search(squad.id, token, { in: 'all', ...params })
  expect(res.status).toBe(200)
  return (await res.json()) as SquadMessageSearchResponse
}

const names = (body: SquadMessageSearchResponse) => body.results.map((hit) => hit.agent.name).sort()
const query = (input: Partial<MessageSearchQuery> & { q: string }): MessageSearchQuery => ({
  in: 'all',
  limit: 20,
  ...input,
})

beforeAll(async () => {
  rolesBefore = (await db.select({ id: roles.id }).from(roles)).map((role) => role.id)
  await new RoleSync().sync()
  admin = await createTestAdmin({ prefix })
  owner = await createTestUser({ prefix })
  await AgentType.create({ id: agentTypeId, model: 'anthropic:claude-sonnet-4-5', name: 'Search', systemPrompt: 'T' })
  squad = await Squad.create({ name: `${prefix}-squad`, purpose: 'test' })
  otherSquad = await Squad.create({ name: `${prefix}-other`, purpose: 'test' })

  const live = await createAgent('live', {})
  await createAgent('dormant', {})
  await createAgent('terminated', {})
  await createAgent('consultant', { agentTypeId: 'consultant' })
  await createAgent('subagent', { parentAgentId: live.id })
  // No code creates an agent with both a squad and an owner, but the schema allows it.
  await createAgent('owned', { ownerUserId: owner.id })
  await createAgent('assistant', { agentTypeId: 'system-manager', squadId: null, ownerUserId: owner.id, context: {} })
  await createAgent('elsewhere', { squadId: otherSquad.id })
  for (const [name, agent] of byName)
    await agent.recordMessage({ role: 'human', content: `the needle, for ${name}`, metadata: { source: 'inbox' } })
  await byName.get('dormant')!.recordMessage({
    role: 'assistant',
    content: 'Done.',
    metadata: {
      content: [
        { type: 'thinking', id: 't', content: 'thoughtword' },
        {
          type: 'tool_use',
          id: 'c1',
          toolCall: { toolCallId: 'c1', toolName: 'bash', args: '{"command":"ls"}', result: 'toolword.txt' },
        },
      ] as never,
    },
  })

  // Nine messages over three agents: three instants a microsecond apart, three messages each.
  const paged = [await createAgent('p1', {}), await createAgent('p2', {}), await createAgent('p3', {})]
  for (let i = 0; i < 9; i += 1) {
    const message = await paged[i % 3]!.recordMessage({ role: i % 2 ? 'assistant' : 'human', content: `paged ${i}` })
    await db
      .update(messages)
      .set({ createdAt: sql`${`2026-11-01T10:00:00.00000${Math.floor(i / 3)}Z`}::timestamp` })
      .where(eq(messages.id, message.id))
  }
  // Only now: an agent that has finished records no more messages.
  const finished: Array<[string, AgentStatus]> = [
    ['dormant', 'dormant'],
    ['p2', 'dormant'],
    ['terminated', 'terminated'],
  ]
  for (const [name, status] of finished)
    await db
      .update(agents)
      .set({ status })
      .where(eq(agents.id, byName.get(name)!.id))
})

afterAll(async () => {
  await db.delete(messages).where(inArray(messages.agentId, createdAgentIds))
  await db.delete(agentTokens).where(inArray(agentTokens.agentId, createdAgentIds))
  await db.delete(agents).where(inArray(agents.id, createdAgentIds.toReversed()))
  await db.delete(agentTypes).where(eq(agentTypes.id, agentTypeId))
  await db.delete(squads).where(inArray(squads.id, [squad.id, otherSquad.id]))
  await cleanupTestRbac(prefix)
  await db.delete(roles).where(notInArray(roles.id, rolesBefore))
})

describe('GET /api/squads/:id/messages/search', () => {
  it('covers live and dormant agents and names each one', async () => {
    const body = await found(admin.token, { q: 'NEEDLE' })
    expect(names(body)).toEqual(['consultant', 'dormant', 'live'])
    const hit = body.results.find((result) => result.agent.name === 'dormant')!
    expect(hit.agent).toEqual({ id: byName.get('dormant')!.id, name: 'dormant', agentTypeId })
    expect(hit).toMatchObject({ role: 'human', source: 'inbox', match: { field: 'text' }, newerCount: 1 })
    expect(hit.snippet.text).toBe('the needle, for dormant')
    expect(body.nextCursor).toBeNull()
    expect(body.searchedBackTo).toBeUndefined()
  })

  it('searches tool calls, text or both, and never thinking', async () => {
    const tools = await found(admin.token, { q: 'toolword', in: 'tools' })
    expect(tools.results.map((hit) => hit.match)).toEqual([
      { field: 'tool_result', toolName: 'bash', toolCallId: 'c1' },
    ])
    expect((await found(admin.token, { q: 'toolword' })).results).toHaveLength(1)
    expect((await found(admin.token, { q: 'toolword', in: 'text' })).results).toEqual([])
    expect((await found(admin.token, { q: 'needle', in: 'tools' })).results).toEqual([])
    expect((await found(admin.token, { q: 'thoughtword' })).results).toEqual([])
  })

  it('filters by role and time', async () => {
    const roles = (await found(admin.token, { q: 'paged', role: 'assistant' })).results.map((hit) => hit.role)
    expect(roles).toEqual(['assistant', 'assistant', 'assistant', 'assistant'])
    expect((await found(admin.token, { q: 'paged', after: '2026-11-02T00:00:00Z' })).results).toEqual([])
    expect((await found(admin.token, { q: 'paged', before: '2026-11-02T00:00:00Z' })).results).toHaveLength(9)
  })

  it('pages across agents newest first without skipping messages of the same millisecond', async () => {
    const texts: string[] = []
    let cursor: string | null = null
    do {
      const body: SquadMessageSearchResponse = await found(admin.token, {
        q: 'paged',
        limit: '2',
        ...(cursor ? { cursor } : {}),
      })
      texts.push(...body.results.map((hit) => hit.snippet.text))
      cursor = body.nextCursor
    } while (cursor)
    expect(texts).toEqual([8, 7, 6, 5, 4, 3, 2, 1, 0].map((i) => `paged ${i}`))
  })

  it('validates its query like the agent search and binds cursors to the squad and filters', async () => {
    for (const bad of [{}, { q: ' ' }, { q: 'x', in: 'thinking' }, { q: 'x', limit: '51' }, { q: 'x', role: 'system' }])
      expect((await search(squad.id, admin.token, bad as Record<string, string>)).status).toBe(400)
    const { nextCursor } = await found(admin.token, { q: 'paged', limit: '1' })
    for (const [squadId, params] of [
      [otherSquad.id, { q: 'paged', in: 'all' }],
      [squad.id, { q: 'paged', in: 'text' }],
      [squad.id, { q: 'other', in: 'all' }],
    ] as const) {
      const res = await search(squadId, admin.token, { ...params, cursor: nextCursor! })
      expect(res.status).toBe(400)
      expect(((await res.json()) as { code: string }).code).toBe('MESSAGES_CURSOR_INVALID')
    }
  })

  it('answers a CLI that predates `in` with the array it expects', async () => {
    const res = await search(squad.id, admin.token, { q: 'for dormant' })
    const dormant = byName.get('dormant')!
    expect(await res.json()).toEqual([
      expect.objectContaining({
        role: 'human',
        content: 'the needle, for dormant',
        agentId: dormant.id,
        agentTypeId,
        agentName: 'dormant',
      }),
    ])
  })

  it('tells such a CLI when the search is unfinished instead of answering with a short array', async () => {
    let listings = 0
    let scans = 0
    // Listing the whole history times out, the recent part is searched, and nothing older answers.
    setDatabaseQueryObserverForTest((statement) => {
      const failed = statement.includes('row_number()')
        ? ++listings === 1 || scans > 0
        : statement.includes('ilike') && ++scans > 1
      if (failed) throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })
    })
    try {
      const res = await search(squad.id, admin.token, { q: 'needle' })
      expect(res.status).toBe(422)
      expect(((await res.json()) as { code: string }).code).toBe(MESSAGE_SEARCH_INCOMPLETE_CODE)
    } finally {
      setDatabaseQueryObserverForTest(undefined)
    }
  })
})

describe('squad search shows only what the caller could read one conversation at a time', () => {
  it('lets a worker search its own squad only', async () => {
    const worker = await createTestAgentToken({ agentId: byName.get('live')!.id, squadId: squad.id })
    const visible = await found(worker.token, { q: 'needle' })
    expect(names(visible)).toEqual(['consultant', 'dormant', 'live'])
    for (const hit of visible.results) {
      const one = await app.request(`/api/agents/${hit.agent.id}/messages/search?q=needle`, {
        headers: authHeaders(worker.token),
      })
      expect(one.status).toBe(200)
    }
    expect((await search(otherSquad.id, worker.token, { q: 'needle', in: 'all' })).status).toBe(403)
  })

  it('refuses a worker and a manager the search of a connected squad', async () => {
    const manager = await createAgent('manager', { agentTypeId: 'manager' })
    await squad.addRelationship(otherSquad.id, 'collaborates')
    await otherSquad.addRelationship(squad.id, 'collaborates')
    try {
      for (const agent of [byName.get('live')!, manager]) {
        const { token } = await createTestAgentToken({ agentId: agent.id, squadId: squad.id })
        expect((await search(squad.id, token, { q: 'needle', in: 'all' })).status).toBe(200)
        expect((await search(otherSquad.id, token, { q: 'needle', in: 'all' })).status).toBe(403)
      }
    } finally {
      await squad.removeRelationship(otherSquad.id)
      await otherSquad.removeRelationship(squad.id)
    }
  })

  it('needs agents:read in the squad, exactly like the agent search', async () => {
    const reader = await createTestRole({ prefix, permissions: ['agents:read'] })
    const chatOnly = await createTestRole({ prefix, permissions: ['squads:read', 'chat:read'] })
    const cases = [
      { roleId: reader.id, squadId: squad.id, status: 200 },
      { roleId: chatOnly.id, squadId: squad.id, status: 403 },
      { roleId: reader.id, squadId: otherSquad.id, status: 403 },
    ]
    for (const { roleId, squadId, status } of cases) {
      const user = await createTestUser({ prefix })
      await assignRole({ userId: user.id, roleId, scope: 'squad', squadId })
      const one = await app.request(`/api/agents/${byName.get('live')!.id}/messages/search?q=needle`, {
        headers: authHeaders(user.token),
      })
      expect(one.status).toBe(status)
      expect((await search(squad.id, user.token, { q: 'needle', in: 'all' })).status).toBe(status)
    }
  })

  it('shows an agent that has an owner to that owner only', async () => {
    const role = await createTestRole({ prefix, permissions: ['agents:read'] })
    await assignRole({ userId: owner.id, roleId: role.id, scope: 'squad', squadId: squad.id })
    expect(names(await found(owner.token, { q: 'needle' }))).toEqual(['consultant', 'dormant', 'live', 'owned'])
    // Neither an administrator nor a worker sees it, and nobody sees the squadless Assistant chat here.
    expect(names(await found(admin.token, { q: 'needle' }))).toEqual(['consultant', 'dormant', 'live'])
  })
})

describe('a search is bounded', () => {
  const viewer = { userId: null }

  it('finds the same messages however it is cut into slices', async () => {
    const whole = await searchSquadMessages(squad.id, query({ q: 'e' }), viewer)
    expect(whole.results.length).toBeGreaterThan(9)
    for (const sliceRows of [1, 2, 4]) {
      const sliced = await searchSquadMessages(squad.id, query({ q: 'e' }), viewer, { sliceRows })
      expect(sliced.results).toEqual(whole.results)
    }
  })

  it('stops at its time budget with a cursor that continues to the end', async () => {
    const texts: string[] = []
    let pages = 0
    let cursor: string | undefined
    let emptyPages = 0
    do {
      const body = await searchSquadMessages(squad.id, query({ q: 'paged', cursor }), viewer, {
        sliceRows: 2,
        budgetMs: 0,
      })
      if (body.nextCursor) expect(body.searchedBackTo).toBeString()
      if (body.results.length === 0 && body.nextCursor) emptyPages += 1
      texts.push(...body.results.map((hit) => hit.snippet.text))
      cursor = body.nextCursor ?? undefined
      pages += 1
      expect(pages).toBeLessThan(30)
    } while (cursor)
    expect(emptyPages).toBeGreaterThan(0)
    expect(texts).toEqual([8, 7, 6, 5, 4, 3, 2, 1, 0].map((i) => `paged ${i}`))
  })

  it('answers with what it found when a later slice, and cutting it smaller, time out', async () => {
    let scans = 0
    let failing = false
    setDatabaseQueryObserverForTest((statement) => {
      const cutting = statement.includes('row_number()')
      if (!cutting && statement.includes('ilike')) failing = ++scans > 1
      if (failing && (cutting || statement.includes('ilike')))
        throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })
    })
    let first: Awaited<ReturnType<typeof searchSquadMessages>>
    try {
      first = await searchSquadMessages(squad.id, query({ q: 'paged', in: 'text', role: 'human' }), viewer, {
        sliceRows: 10,
      })
    } finally {
      setDatabaseQueryObserverForTest(undefined)
    }
    expect(failing).toBe(true)
    expect(first.searchedBackTo).toBeString()
    const rest = await searchSquadMessages(
      squad.id,
      query({ q: 'paged', in: 'text', role: 'human', cursor: first.nextCursor! }),
      viewer
    )
    expect([...first.results, ...rest.results].map((hit) => hit.snippet.text)).toEqual(
      [8, 6, 4, 2, 0].map((i) => `paged ${i}`)
    )
  })

  /** Run `check` while every read of `messages` waits for a lock. */
  async function whileMessagesAreLocked(check: () => Promise<void>) {
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    let locked = () => {}
    const ready = new Promise<void>((resolve) => (locked = resolve))
    const blocker = db.transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE messages IN ACCESS EXCLUSIVE MODE`)
      locked()
      await held
    })
    await ready
    try {
      await check()
    } finally {
      release()
      await blocker
    }
    // The timeout was local to the search's transactions: the pool is usable and unbounded again.
    const [row] = await db.execute<{ timeout: string }>(sql`select current_setting('statement_timeout') as timeout`)
    expect(row!.timeout).toBe('0')
  }

  it('gives up with a timeout error, soon after its budget, when the database does not answer', () =>
    whileMessagesAreLocked(async () => {
      const bounds = { statementTimeoutMs: 50, budgetMs: 100 }
      const outcome = await searchAgentMessages(byName.get('live')!.id, query({ q: 'needle' }), bounds).catch(
        (error: unknown) => error
      )
      expect(outcome).toBeInstanceOf(MessageSearchTimeoutError)
    }))

  it('cuts off a message list with a search filter when the database does not answer', () =>
    whileMessagesAreLocked(async () => {
      const outcome = await byName
        .get('live')!
        .listMessages({ search: 'needle', searchTimeoutMs: 50 })
        .catch((error: unknown) => error)
      expect(outcome).toBeInstanceOf(MessageSearchTimeoutError)
    }))

  it('bounds both the page and the count of a filtered list, and leaves other lists alone', async () => {
    const live = byName.get('live')!
    const timeouts = async (options: Parameters<Agent['listMessages']>[0]) => {
      const set: unknown[] = []
      setDatabaseQueryObserverForTest((statement, params) => {
        if (statement.includes('statement_timeout')) set.push(params[0])
      })
      try {
        await live.listMessages(options)
      } finally {
        setDatabaseQueryObserverForTest(undefined)
      }
      return set
    }
    expect(await timeouts({ search: 'needle', searchIn: 'tools', limit: 5 })).toEqual(['5000', '5000'])
    expect(await timeouts({ limit: 5 })).toEqual([])
  })
})
