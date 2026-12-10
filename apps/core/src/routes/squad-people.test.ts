import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { and, eq, inArray } from 'drizzle-orm'
import { Hono } from 'hono'
import type { ActivePeopleResponse, PersonActivityResponse, SquadPeopleResponse } from '@ficus/shared'
import { db } from '../db'
import {
  agentExtraScopes,
  agentQuestions,
  agents,
  assistantConversationAgents,
  assistantConversations,
  githubFeedbackDecisions,
  messages,
  squadPersonSummaries,
  squads,
  users,
  workStreamReviewChanges,
  workStreams,
  workStreamWaits,
} from '../db/schema'
import { eventEmitter } from '../lib/infra/event-emitter'
import { identityMiddleware } from '../middleware/identity'
import type { LightCompletionRequest } from '../services/model-tiers/light-completion'
import { invalidatePermissionCache } from '../services/rbac/permissions'
import { getSettingsStore } from '../services/settings'
import {
  loadPersonSummaryInput,
  personSummaryRuntimeDeps,
  registerSquadPeople,
  runSquadPeopleSweep,
  savePersonSummary,
} from '../services/squad-people/runtime'
import { sweepSquadPeople } from '../services/squad-people/service'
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
import { activityRouter } from './activity'
import { squadsRouter } from './squads'

const app = new Hono()
  .use('*', identityMiddleware)
  .route('/api/squads', squadsRouter)
  .route('/api/activity', activityRouter)

const prefix = `squad-people-${crypto.randomUUID()}`
let admin: TestUser
let alice: TestUser
let bob: TestUser
let carol: TestUser
const fixture = {} as {
  squadA: string
  squadB: string
  consultantA: string
  managerA: string
  streamA: string
  streamB: string
  questionA: string
}

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000)
const chat = (agentId: string, user: TestUser, content: string, createdAt: Date) => ({
  agentId,
  role: 'human' as const,
  content,
  metadata: { source: 'user_chat', sender: { userId: user.id, name: user.email } },
  createdAt,
})

beforeAll(async () => {
  admin = await createTestAdmin({ prefix })
  alice = await createTestUser({ prefix, displayName: 'Alice Moss' })
  bob = await createTestUser({ prefix, displayName: 'Bob Reed' })
  carol = await createTestUser({ prefix, displayName: 'Carol Gone' })
  await db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, carol.id))
  const [squadA, squadB] = await db
    .insert(squads)
    .values([
      { name: `${prefix}-a`, purpose: 'people test' },
      { name: `${prefix}-b`, purpose: 'people test' },
    ])
    .returning()
  const [managerA, consultantA, assistantConsultantA, privateHelper, consultantB] = await db
    .insert(agents)
    .values([
      { squadId: squadA.id, agentTypeId: 'manager' },
      { squadId: squadA.id, agentTypeId: 'consultant', metadata: { name: 'Fern', purpose: 'Bulletin board ideas' } },
      // An Assistant conversation's consultant for squad A: its chats belong to that conversation's owner.
      { squadId: squadA.id, agentTypeId: 'consultant', context: { origin: 'assistant' } },
      // A private agent of Alice's in squad A.
      { squadId: squadA.id, agentTypeId: 'system-manager', ownerUserId: alice.id },
      { squadId: squadB.id, agentTypeId: 'consultant' },
    ])
    .returning()
  const [conversation] = await db.insert(assistantConversations).values({ ownerUserId: alice.id }).returning()
  await db
    .insert(assistantConversationAgents)
    .values({ conversationId: conversation.id, squadId: squadA.id, agentId: assistantConsultantA.id })
  const [streamA, streamB] = await db
    .insert(workStreams)
    .values([
      { squadId: squadA.id, title: 'People tab for squads', requestingUserId: alice.id, createdAt: minutesAgo(60) },
      { squadId: squadB.id, title: 'Secret squad B launch', requestingUserId: alice.id, createdAt: minutesAgo(60) },
    ])
    .returning()
  await db.insert(messages).values([
    chat(consultantA.id, alice, 'Could the farm show a bulletin board per yard?', minutesAgo(50)),
    chat(consultantA.id, alice, 'Let us sketch the gate sign layout', minutesAgo(45)),
    chat(managerA.id, alice, 'Please start the People tab work', minutesAgo(40)),
    chat(managerA.id, alice, 'An older idea about weekly digests', minutesAgo(3 * 24 * 60)),
    chat(managerA.id, bob, 'Bob asks about the release notes', minutesAgo(36)),
    chat(consultantB.id, alice, 'Secret squad B pricing plan', minutesAgo(20)),
    chat(assistantConsultantA.id, alice, 'Private assistant errand', minutesAgo(15)),
    chat(privateHelper.id, alice, 'Private helper note', minutesAgo(14)),
    // A disabled account's chat, an original an edit replaced, and a message still queued.
    chat(managerA.id, carol, 'Carol from a disabled account', minutesAgo(13)),
    {
      ...chat(managerA.id, alice, 'Pasted secret by mistake', minutesAgo(12)),
      metadata: {
        source: 'user_chat',
        sender: { userId: alice.id, name: 'Alice' },
        replacedAt: new Date().toISOString(),
      },
    },
    { ...chat(managerA.id, alice, 'Still queued', minutesAgo(11)), pending: true },
    // Not a chat the person typed: an inbox delivery and an Assistant routing note.
    { agentId: managerA.id, role: 'human' as const, content: 'Inbox delivery', createdAt: minutesAgo(10) },
    {
      ...chat(managerA.id, alice, 'Routing correction', minutesAgo(9)),
      metadata: { source: 'assistant_routing_correction', sender: { userId: alice.id, name: 'Alice' } },
    },
  ])
  const [question] = await db
    .insert(agentQuestions)
    .values({
      agentId: managerA.id,
      squadId: squadA.id,
      questionData: { questions: [{ id: 'q', type: 'text', question: 'Should the board show summaries?' }] },
      status: 'answered',
      answer: 'Yes, one paragraph per person',
      answeredByUserId: alice.id,
      answeredAt: minutesAgo(35),
    })
    .returning()
  const [inputWait, reviewWait] = await db
    .insert(workStreamWaits)
    .values([
      {
        workStreamId: streamA.id,
        type: 'manual',
        closedAt: minutesAgo(25),
        resolution: 'answered',
        resolvedByUserId: alice.id,
      },
      {
        workStreamId: streamA.id,
        type: 'review',
        closedAt: minutesAgo(22),
        resolution: 'approved',
        resolvedByUserId: bob.id,
      },
    ])
    .returning()
  expect(inputWait).toBeDefined()
  await db.insert(workStreamReviewChanges).values({
    waitId: reviewWait.id,
    workStreamId: streamA.id,
    approvedByUserId: bob.id,
    approvedAt: minutesAgo(22),
    approvedHeadCommit: 'a'.repeat(40),
  })
  await db.insert(githubFeedbackDecisions).values({
    requestId: crypto.randomUUID(),
    revisionId: crypto.randomUUID(),
    squadId: squadB.id,
    requestHash: 'a'.repeat(64),
    contentHash: 'b'.repeat(64),
    decisionVersion: 1,
    action: 'deny',
    userId: alice.id,
  })
  Object.assign(fixture, {
    squadA: squadA.id,
    squadB: squadB.id,
    consultantA: consultantA.id,
    managerA: managerA.id,
    streamA: streamA.id,
    streamB: streamB.id,
    questionA: question.id,
  })
})

afterAll(async () => {
  await db.delete(githubFeedbackDecisions).where(inArray(githubFeedbackDecisions.squadId, [fixture.squadB]))
  await db.delete(squads).where(inArray(squads.id, [fixture.squadA, fixture.squadB]))
  await getSettingsStore().delete('PERSON_SUMMARIES_ENABLED')
  await cleanupTestRbac(prefix)
})

async function people(squadId: string, user: TestUser = admin, query = ''): Promise<Response> {
  return app.request(`/api/squads/${squadId}/people${query}`, { headers: authHeaders(user.token) })
}

async function peopleBody(squadId: string, user: TestUser = admin, query = ''): Promise<SquadPeopleResponse> {
  const response = await people(squadId, user, query)
  expect(response.status).toBe(200)
  return (await response.json()) as SquadPeopleResponse
}

describe('GET /api/squads/:id/people', () => {
  test("lists each person's actions in this squad only, newest person first", async () => {
    const body = await peopleBody(fixture.squadA)
    expect(body.window).toBe('7d')
    expect(body.people.map((person) => person.name)).toEqual(['Bob Reed', 'Alice Moss'])
    const [bobCard, aliceCard] = body.people
    expect(aliceCard.counts).toEqual({ chats: 4, answers: 2, reviews: 0, started: 1 })
    expect(bobCard.counts).toEqual({ chats: 1, answers: 0, reviews: 1, started: 0 })

    const kinds = aliceCard.timeline.map((row) => row.kind)
    expect(kinds).toContain('question_answered')
    expect(kinds).toContain('input_provided')
    expect(kinds).toContain('work_started')
    // A day's messages in one chat read as one row, linked to the chat's agent.
    const consultantRows = aliceCard.timeline.filter((row) => row.agent?.id === fixture.consultantA)
    expect(consultantRows).toHaveLength(1)
    expect(consultantRows[0]).toMatchObject({
      kind: 'chat',
      count: 2,
      agent: { agentTypeId: 'consultant', purpose: 'Bulletin board ideas' },
    })
    expect(aliceCard.timeline.find((row) => row.kind === 'work_started')?.workStream).toMatchObject({
      id: fixture.streamA,
      title: 'People tab for squads',
    })
    // A merge review stamps its wait too; it is one review, never also an input.
    expect(bobCard.timeline.map((row) => row.kind).sort()).toEqual(['chat', 'review_approved'])

    // Nothing from squad B, an Assistant conversation, a private agent, or an inbox delivery.
    const text = JSON.stringify(body)
    for (const hidden of [fixture.streamB, 'Secret squad B', 'github_feedback_decision', 'Private', 'Inbox delivery'])
      expect(text).not.toContain(hidden)
    expect(body.people.map((person) => person.userId)).not.toContain(carol.id)
  })

  test('the other squad shows only its own activity', async () => {
    const body = await peopleBody(fixture.squadB)
    expect(body.people).toHaveLength(1)
    const [aliceCard] = body.people
    expect(aliceCard.userId).toBe(alice.id)
    expect(aliceCard.counts).toEqual({ chats: 1, answers: 0, reviews: 0, started: 1 })
    expect(aliceCard.timeline.map((row) => row.kind).sort()).toEqual([
      'chat',
      'github_feedback_decision',
      'work_started',
    ])
    expect(JSON.stringify(body)).not.toContain(fixture.streamA)
  })

  test('follows the window, defaulting to 7d', async () => {
    const aliceIn = async (query: string) =>
      (await peopleBody(fixture.squadA, admin, query)).people.find((person) => person.userId === alice.id)!
    expect((await aliceIn('')).counts.chats).toBe(4)
    expect((await aliceIn('?window=7d')).counts.chats).toBe(4)
    expect((await aliceIn('?window=30d')).counts.chats).toBe(4)
    // The three-day-old message falls outside the last day.
    expect((await aliceIn('?window=24h')).counts.chats).toBe(3)
    expect((await people(fixture.squadA, admin, '?window=1y')).status).toBe(400)
  })

  test('needs only squads:read in that squad', async () => {
    const reader = await createTestUser({ prefix })
    const role = await createTestRole({ prefix, permissions: ['squads:read'] })
    await assignRole({ userId: reader.id, roleId: role.id, scope: 'squad', squadId: fixture.squadB })
    invalidatePermissionCache()
    // squads:read in squad B is not access to squad A.
    expect((await people(fixture.squadA, reader)).status).toBe(403)
    expect((await peopleBody(fixture.squadB, reader)).people).toHaveLength(1)

    await assignRole({ userId: reader.id, roleId: role.id, scope: 'squad', squadId: fixture.squadA })
    invalidatePermissionCache()
    expect((await peopleBody(fixture.squadA, reader)).people).toHaveLength(2)

    const outsider = await createTestUser({ prefix })
    expect((await people(fixture.squadA, outsider)).status).toBe(403)
    expect((await app.request(`/api/squads/${fixture.squadA}/people`)).status).toBe(401)
  })
})

describe('GET /api/squads/:id/people?user=', () => {
  test('returns just that person, or no one when they did nothing here in the window', async () => {
    const only = await peopleBody(fixture.squadA, admin, `?user=${alice.id}`)
    expect(only.window).toBe('7d')
    expect(only.people.map((person) => person.userId)).toEqual([alice.id])
    // The same card as the unfiltered page.
    const all = await peopleBody(fixture.squadA)
    expect(only.people[0]).toEqual(all.people.find((person) => person.userId === alice.id)!)

    // Bob is in squad A, not squad B; a disabled account is never shown.
    expect((await peopleBody(fixture.squadB, admin, `?user=${bob.id}`)).people).toEqual([])
    expect((await peopleBody(fixture.squadA, admin, `?user=${carol.id}`)).people).toEqual([])
    expect((await peopleBody(fixture.squadA, admin, `?user=${crypto.randomUUID()}`)).people).toEqual([])
  })

  test('follows the window and checks its input', async () => {
    const chatsIn = async (query: string) =>
      (await peopleBody(fixture.squadA, admin, `?user=${alice.id}${query}`)).people[0].counts.chats
    expect(await chatsIn('&window=30d')).toBe(4)
    expect(await chatsIn('&window=24h')).toBe(3)
    expect((await people(fixture.squadA, admin, '?user=alice')).status).toBe(400)
    expect((await people(fixture.squadA, admin, `?user=${alice.id}&window=1y`)).status).toBe(400)
  })

  test('the access rule is unchanged', async () => {
    const outsider = await createTestUser({ prefix })
    expect((await people(fixture.squadA, outsider, `?user=${alice.id}`)).status).toBe(403)
  })
})

describe('GET /api/activity/people/:userId', () => {
  async function activity(user: TestUser | string, userId: string, query = ''): Promise<Response> {
    const token = typeof user === 'string' ? user : user.token
    return app.request(`/api/activity/people/${userId}${query}`, { headers: authHeaders(token) })
  }

  async function activityBody(user: TestUser | string, userId: string, query = ''): Promise<PersonActivityResponse> {
    const response = await activity(user, userId, query)
    expect(response.status).toBe(200)
    return (await response.json()) as PersonActivityResponse
  }

  /** Only this test's squads: an admin also reads every other squad in the test database. */
  const fixtureSquads = (body: PersonActivityResponse) =>
    body.squads.filter((entry) => [fixture.squadA, fixture.squadB].includes(entry.squadId))

  test("groups the person's activity by squad, each with only that squad's data", async () => {
    const body = await activityBody(admin, alice.id)
    expect(body).toMatchObject({ userId: alice.id, name: 'Alice Moss', window: '7d' })
    const squads = fixtureSquads(body)
    // Newest first: Alice's squad B chat is more recent than anything she did in squad A.
    expect(squads.map((entry) => entry.squadId)).toEqual([fixture.squadB, fixture.squadA])
    const [inB, inA] = squads
    expect(inB.squadName).toBe(`${prefix}-b`)
    // Each squad's entry is exactly that squad's own People card.
    expect(inA.person).toEqual(
      (await peopleBody(fixture.squadA, admin, `?user=${alice.id}`)).people[0] as typeof inA.person
    )
    expect(inB.person).toEqual(
      (await peopleBody(fixture.squadB, admin, `?user=${alice.id}`)).people[0] as typeof inB.person
    )
    expect(JSON.stringify(inA)).not.toContain('Secret squad B')
    expect(JSON.stringify(inB)).not.toContain(fixture.streamA)
    // Names only: never an email.
    expect(JSON.stringify(body)).not.toContain(alice.email)
  })

  test('follows the window, defaulting to 7d', async () => {
    const chatsInA = async (query: string) =>
      fixtureSquads(await activityBody(admin, alice.id, query)).find((entry) => entry.squadId === fixture.squadA)!
        .person.counts.chats
    expect(await chatsInA('')).toBe(4)
    expect(await chatsInA('?window=7d')).toBe(4)
    expect(await chatsInA('?window=30d')).toBe(4)
    expect(await chatsInA('?window=24h')).toBe(3)
    expect((await activity(admin, alice.id, '?window=1y')).status).toBe(400)
    expect((await activity(admin, 'alice')).status).toBe(400)
  })

  test('covers only squads the caller can read, and never names the others', async () => {
    const reader = await createTestUser({ prefix })
    const role = await createTestRole({ prefix, permissions: ['squads:read'] })
    await assignRole({ userId: reader.id, roleId: role.id, scope: 'squad', squadId: fixture.squadB })
    invalidatePermissionCache()
    const body = await activityBody(reader, alice.id)
    expect(body.squads.map((entry) => entry.squadId)).toEqual([fixture.squadB])
    expect(JSON.stringify(body)).not.toContain(fixture.squadA)
    expect(JSON.stringify(body)).not.toContain(`${prefix}-a`)

    // Bob did nothing in squad B: an empty answer, the same as for someone who does not exist.
    expect(await activityBody(reader, bob.id)).toMatchObject({ name: null, squads: [] })
    expect(await activityBody(reader, crypto.randomUUID())).toMatchObject({ name: null, squads: [] })

    const outsider = await createTestUser({ prefix })
    expect((await activityBody(outsider, alice.id)).squads).toEqual([])
    expect((await app.request(`/api/activity/people/${alice.id}`)).status).toBe(401)
  })

  test("an owner-bound agent sees its owner's squads; a squad-bound agent only its own squad", async () => {
    const owner = await createTestUser({ prefix })
    const role = await createTestRole({ prefix, permissions: ['squads:read'] })
    await assignRole({ userId: owner.id, roleId: role.id, scope: 'squad', squadId: fixture.squadB })
    invalidatePermissionCache()
    const [worker] = await db
      .insert(agents)
      .values({ squadId: null, agentTypeId: 'system-manager', ownerUserId: owner.id })
      .returning()
    const ownerBound = await createTestAgentToken({ agentId: worker.id, squadId: null, userId: owner.id })
    const viaOwner = await activityBody(ownerBound.token, alice.id)
    expect(viaOwner.squads.map((entry) => entry.squadId)).toEqual([fixture.squadB])

    // A squad agent sees exactly what its own squad's People tab would show it: nothing without
    // squads:read, and with it, its own squad and never another.
    const squadBound = await createTestAgentToken({ agentId: fixture.managerA, squadId: fixture.squadA })
    expect((await people(fixture.squadA, { token: squadBound.token } as TestUser)).status).toBe(403)
    expect((await activityBody(squadBound.token, alice.id)).squads).toEqual([])
    await db.insert(agentExtraScopes).values({ agentId: fixture.managerA, permission: 'squads:read' })
    invalidatePermissionCache()
    expect((await people(fixture.squadA, { token: squadBound.token } as TestUser)).status).toBe(200)
    const viaSquad = await activityBody(squadBound.token, alice.id)
    expect(viaSquad.squads.map((entry) => entry.squadId)).toEqual([fixture.squadA])
    expect(JSON.stringify(viaSquad)).not.toContain(fixture.squadB)
    await db.delete(agents).where(eq(agents.id, worker.id))
  })
})

describe('GET /api/activity/people', () => {
  test('lists who was active in readable squads, with names and squad ids only', async () => {
    const reader = await createTestUser({ prefix })
    const role = await createTestRole({ prefix, permissions: ['squads:read'] })
    await assignRole({ userId: reader.id, roleId: role.id, scope: 'squad', squadId: fixture.squadA })
    invalidatePermissionCache()
    const response = await app.request('/api/activity/people', { headers: authHeaders(reader.token) })
    expect(response.status).toBe(200)
    const body = (await response.json()) as ActivePeopleResponse
    expect(body.window).toBe('7d')
    expect(body.people.map((person) => person.name)).toEqual(['Bob Reed', 'Alice Moss'])
    expect(body.people.every((person) => person.squadIds.join() === fixture.squadA)).toBe(true)
    const text = JSON.stringify(body)
    expect(text).not.toContain(fixture.squadB)
    expect(text).not.toContain(alice.email)

    const admins = (await (
      await app.request('/api/activity/people?window=30d', { headers: authHeaders(admin.token) })
    ).json()) as ActivePeopleResponse
    const aliceEntry = admins.people.find((person) => person.userId === alice.id)!
    expect(aliceEntry.squadIds.filter((id) => [fixture.squadA, fixture.squadB].includes(id))).toEqual([
      fixture.squadB,
      fixture.squadA,
    ])
    expect((await app.request('/api/activity/people?window=1y', { headers: authHeaders(admin.token) })).status).toBe(
      400
    )
  })
})

describe('person summaries', () => {
  test("reads only the person's own words and decisions in this squad", async () => {
    const input = await loadPersonSummaryInput(fixture.squadA, alice.id, minutesAgo(7 * 24 * 60))
    const consultant = input.chats.find((item) => item.agentTypeId === 'consultant')
    expect(consultant).toEqual({
      agentTypeId: 'consultant',
      topic: 'Bulletin board ideas',
      messages: ['Could the farm show a bulletin board per yard?', 'Let us sketch the gate sign layout'],
      // The newest of the chat's messages, for the prompt's relative age.
      latestAt: expect.any(Date),
    })
    expect(Math.abs(consultant!.latestAt!.getTime() - minutesAgo(45).getTime())).toBeLessThan(60_000)
    expect(input.questions).toEqual([
      { question: 'Should the board show summaries?', answer: 'Yes, one paragraph per person' },
    ])
    expect(input.work.map((item) => [item.title, item.state])).toEqual([['People tab for squads', 'active']])
    const text = JSON.stringify(input)
    for (const hidden of ['Secret', 'Private', 'Bob asks', 'Inbox delivery', 'Routing correction', 'Pasted', 'queued'])
      expect(text).not.toContain(hidden)
  })

  test('a due person gets one Lite call per window, saved and served with the switch on only', async () => {
    await getSettingsStore().set('PERSON_SUMMARIES_ENABLED', 'true')
    const requests: LightCompletionRequest[] = []
    const pushed: string[] = []
    const unsubscribe = eventEmitter.on('squad.peopleUpdated', ({ squadId }) => pushed.push(squadId))
    try {
      const result = await runSquadPeopleSweep(
        fixture.squadA,
        {
          ...personSummaryRuntimeDeps,
          complete: async (request) => {
            requests.push(request)
            return {
              text: 'They are shaping a per-yard bulletin board for the farm and the People tab behind it.',
              model: 'lite',
            }
          },
        },
        new Map()
      )
      // Alice's day differs from her week and month (an older message); Bob's windows are all the same.
      // Each distinct input is one call; the same input in another window reuses its answer.
      expect([...result.attempts.values()].sort()).toEqual(['reused', 'reused', 'reused', 'saved', 'saved', 'saved'])
    } finally {
      unsubscribe()
    }
    expect(requests).toHaveLength(3)
    expect(requests.every((request) => request.tier === 'lite' && request.purpose === 'person-summary')).toBe(true)
    expect(requests.every((request) => request.source?.squadId === fixture.squadA)).toBe(true)
    // One push per sweep, however many summaries it saved.
    expect(pushed).toEqual([fixture.squadA])
    for (const request of requests) {
      expect(request.prompt).not.toContain('Secret')
      expect(request.prompt).not.toContain('Private')
      expect(request.prompt).not.toContain('Pasted')
    }

    const shown = await peopleBody(fixture.squadA)
    expect(shown.summariesEnabled).toBe(true)
    expect(shown.people.find((person) => person.userId === alice.id)?.summary?.text).toContain('bulletin board')

    // A row saved before the validator learned a rule it breaks is hidden, without a migration.
    const commentary = 'Previous summary was empty, so this is the first pass. Shaping the farm bulletin board.'
    await db
      .update(squadPersonSummaries)
      .set({ text: commentary })
      .where(and(eq(squadPersonSummaries.squadId, fixture.squadA), eq(squadPersonSummaries.userId, alice.id)))
    const healed = await peopleBody(fixture.squadA)
    expect(healed.people.find((person) => person.userId === alice.id)?.summary).toBeNull()

    // Nothing new since: another sweep asks the model for nothing.
    const again = await sweepSquadPeople(fixture.squadA, {
      ...personSummaryRuntimeDeps,
      complete: async () => {
        throw new Error('no call expected')
      },
    })
    expect(again.attempts.size).toBe(0)

    // A save against a stale read does nothing.
    expect(
      await savePersonSummary(
        fixture.squadA,
        alice.id,
        '7d',
        { text: 'Racing save.', generatedAt: new Date(), through: null },
        new Date(0)
      )
    ).toBe(false)

    await getSettingsStore().set('PERSON_SUMMARIES_ENABLED', 'false')
    const hidden = await peopleBody(fixture.squadA)
    expect(hidden.summariesEnabled).toBe(false)
    expect(hidden.people.every((person) => person.summary === null)).toBe(true)
    // Off: the sweep reads nothing and calls nothing; it only tells open tabs to refetch.
    const offPushes: string[] = []
    const stopOff = eventEmitter.on('squad.peopleUpdated', ({ squadId }) => offPushes.push(squadId))
    try {
      const off = await runSquadPeopleSweep(
        fixture.squadA,
        {
          ...personSummaryRuntimeDeps,
          loadActionTimes: async () => {
            throw new Error('no read while off')
          },
          complete: async () => {
            throw new Error('no call while off')
          },
        },
        new Map()
      )
      expect(off.attempts.size).toBe(0)
    } finally {
      stopOff()
    }
    expect(offPushes).toEqual([fixture.squadA])
    await getSettingsStore().set('PERSON_SUMMARIES_ENABLED', 'true')
    const rows = await db.select().from(squadPersonSummaries).where(eq(squadPersonSummaries.squadId, fixture.squadA))
    expect(rows).toHaveLength(6)
  })

  test('loading the People tab never asks a model', async () => {
    let calls = 0
    const stop = registerSquadPeople({
      ...personSummaryRuntimeDeps,
      complete: async () => {
        calls += 1
        return null
      },
    })
    try {
      await peopleBody(fixture.squadA)
      await peopleBody(fixture.squadA, admin, '?window=30d')
      await peopleBody(fixture.squadA, admin, `?user=${alice.id}`)
      expect(
        (await app.request(`/api/activity/people/${alice.id}`, { headers: authHeaders(admin.token) })).status
      ).toBe(200)
      expect((await app.request('/api/activity/people', { headers: authHeaders(admin.token) })).status).toBe(200)
    } finally {
      stop()
    }
    expect(calls).toBe(0)
  })
})
