import { useEnabledIntegrationFixtures } from '../../../test-utils/enabled-integrations'
useEnabledIntegrationFixtures('github')
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { createBlankWorkflow, resolveCodeHostReference } from '@ficus/shared'
import {
  db,
  agents,
  agentTypes,
  githubFeedbackObjects,
  githubFeedbackRevisions,
  githubTrustedAuthors,
  inbox,
  integrationConnectionAssignments,
  integrationConnections,
  integrationOutputDeliveries,
  integrationOutputEarlierEvents,
  integrationOutputEvents,
  roleAssignments,
  roles,
  squads,
  users,
  workStreams,
} from '../../../db'
import { Agent } from '../../../entities/Agent'
import { endTurnWaitingForRow, retryUnmatchedOutputs } from '../../../test-utils/end-stalled-turn'
import * as githubApi from '../../github/api-client'
import { attachFlow, dispatchFlow, reconcileFlows } from '../../workflows/execution'
import type { VerifiedIngressEvent } from '../types'
import { githubOutputAdapter } from './github'
import {
  publishIntegrationOutputs,
  reconcileSelectedOutputDeliveries,
  recordIntegrationOutput,
  routeEarlierOutputs,
} from './runtime'
import { withGitHubOutputPass } from '../github/feedback-pass'

// Each test runs several whole worker passes over a real database, which a loaded machine makes slow.
const SEVERAL_PASSES_MS = 120_000
const prefix = `earlier-events-${randomUUID()}`
const repository = `${prefix}/repo`
const TRUSTED = { id: 2, login: 'colleague', type: 'User' }
const STRANGER = { id: 999, login: 'stranger', type: 'User' }
const userId = randomUUID()
const roleId = randomUUID()
let squadId: string
let ownerId: string
let connectionId: string
let send: ReturnType<typeof spyOn<Agent, 'sendMessage'>>
let read: ReturnType<typeof spyOn<typeof githubApi, 'githubApiGet'>>
/** What GitHub answers for the objects the events name. */
const objects = new Map<string, unknown>()
let github: 'answers' | 'is down' = 'answers'

const at = (seconds: number) => new Date(Date.UTC(2026, 9, 2, 10) + seconds * 1_000).toISOString()
function pull(number: number, sha = 'a') {
  const pr = {
    id: number * 1_000,
    number,
    html_url: `https://github.com/${repository}/pull/${number}`,
    state: 'open',
    merged: false,
    title: 'Delivery',
    created_at: at(0),
    updated_at: at(sha.charCodeAt(0)),
    user: TRUSTED,
    head: { ref: `work/${number}`, sha: sha.repeat(40), repo: { full_name: repository } },
    base: { ref: 'main', repo: { full_name: repository } },
  }
  objects.set(`/repos/${repository}/pulls/${number}`, pr)
  return pr
}
const webhook = (type: string, payload: Record<string, unknown>): VerifiedIngressEvent => ({
  type,
  payload: { repository: { id: 10, full_name: repository }, ...payload },
  metadata: {},
  githubObservation: { kind: 'webhook', deliveryId: randomUUID() },
})
/** The event that binds the pull request. A push: opening one would also carry text to deliver. */
const pushed = (number: number, sha = 'a') =>
  webhook('pull_request', { action: 'synchronize', number, pull_request: pull(number, sha), sender: TRUSTED })
function commented(number: number, index: number, user = TRUSTED) {
  const id = number * 1_000 + 100 + index
  const comment = {
    id,
    body: `Earlier ${index}.`,
    user,
    created_at: at(index),
    updated_at: at(index),
    html_url: `https://github.com/${repository}/pull/${number}#issuecomment-${id}`,
  }
  objects.set(`/repos/${repository}/issues/comments/${id}`, comment)
  // As GitHub sends it: an issue comment does not name the branch, so it cannot bind the pull request.
  const issue = { id: number * 1_000, number, title: 'Delivery', user: TRUSTED, pull_request: { url: 'x' } }
  return webhook('issue_comment', { action: 'created', issue, comment, sender: user })
}
function reviewed(number: number, index: number, user = TRUSTED) {
  const id = number * 1_000 + 500 + index
  const review = {
    id,
    state: 'changes_requested',
    body: `Earlier ${index}.`,
    user,
    submitted_at: at(index),
    commit_id: 'a'.repeat(40),
    html_url: `https://github.com/${repository}/pull/${number}#pullrequestreview-${id}`,
  }
  objects.set(`/repos/${repository}/pulls/${number}/reviews/${id}`, review)
  return webhook('pull_request_review', { action: 'submitted', pull_request: pull(number), review, sender: user })
}

const authority = () => ({ kind: 'connection' as const, connectionId, squadId })
const publish = (event: VerifiedIngressEvent) => publishIntegrationOutputs('github', event, authority())
async function setFilter(on: boolean) {
  await db.update(squads).set({ githubAuthorFilter: on }).where(eq(squads.id, squadId))
}
async function create(number: number, branch = `work/${number}`) {
  const flow = createBlankWorkflow()
  flow.participants.worker!.agentTypeId = prefix
  flow.completion = { mode: 'reviewed-merge', followChanges: true }
  return db.transaction(async (tx) => {
    const [stream] = await tx
      .insert(workStreams)
      .values({
        squadId,
        title: `${prefix} ${number}`,
        status: 'active',
        ownerAgentId: ownerId,
        metadata: { git: { branch, baseBranch: 'main' }, codeHost: { integration: 'github', repository } },
      })
      .returning()
    const run = await attachFlow(tx, stream!, { kind: 'inline', definition: flow })
    await dispatchFlow(tx, stream!, run, [])
    return stream!.id
  })
}
/** A review names the branch and would bind the pull request itself, so the stream takes the branch after it. */
const takeBranch = (id: string, number: number) =>
  db
    .update(workStreams)
    .set({ metadata: sql`jsonb_set(${workStreams.metadata}, '{git,branch}', to_jsonb(${`work/${number}`}::text))` })
    .where(eq(workStreams.id, id))
/** Store many comments the way they are left when nothing followed the pull request: settled, routed nowhere. */
async function commentBefore(number: number, count: number, filter: boolean) {
  const ids: string[] = []
  for (let index = 0; index < count; index++) {
    const [fact] = githubOutputAdapter.normalize(commented(number, index))
    ids.push((await recordIntegrationOutput('github', fact!, authority())).id)
  }
  await db
    .update(integrationOutputEvents)
    .set({ matchedAt: new Date(), lastErrorCode: filter ? 'github_irrelevant' : null })
    .where(inArray(integrationOutputEvents.id, ids))
}
const numbered = (count: number) => Array.from({ length: count }, (_, index) => index)
/** The numbers of the earlier comments and reviews the stream was given, in order. */
const given = async (id: string) =>
  (
    await db
      .select({ body: sql<string>`${integrationOutputEvents.fact}->>'body'` })
      .from(integrationOutputDeliveries)
      .innerJoin(integrationOutputEvents, eq(integrationOutputEvents.id, integrationOutputDeliveries.eventId))
      .where(
        and(
          eq(integrationOutputDeliveries.workStreamId, id),
          inArray(integrationOutputDeliveries.subscriptionId, ['code-host-comment', 'code-host-reviewed'])
        )
      )
      .orderBy(integrationOutputDeliveries.createdAt)
  ).map((row) => Number(/Earlier (\d+)\./.exec(row.body)?.[1]))
/** The same for each message an agent got. */
const messages = () =>
  send.mock.calls
    .map(([prompt]) => [...String(prompt).matchAll(/Earlier (\d+)\./g)].map((match) => Number(match[1])))
    .filter((found) => found.length)
const owed = (id: string) =>
  db.select().from(integrationOutputEarlierEvents).where(eq(integrationOutputEarlierEvents.workStreamId, id))
const revisions = () => db.select().from(githubFeedbackRevisions).where(eq(githubFeedbackRevisions.squadId, squadId))
const unsettledPushes = async () =>
  (
    await db
      .select({ id: integrationOutputEvents.id })
      .from(integrationOutputEvents)
      .where(
        sql`${integrationOutputEvents.fact}->'data'->>'repository' = ${repository} and ${integrationOutputEvents.fact}->>'output' = 'pull_request.updated' and ${integrationOutputEvents.matchedAt} is null and not exists (select 1 from github_output_proofs where source_event_id = ${integrationOutputEvents.id})`
      )
  ).length
async function ticks(limit: number, done: () => Promise<boolean>, tick: () => Promise<void> = reconcileFlows) {
  for (let left = limit; left > 0 && !(await done()); left--) await tick()
}
/** Only the two phases that matter here, each with a pass of its own: for the cases that need many. */
async function shortTick() {
  await routeEarlierOutputs()
  await withGitHubOutputPass(reconcileSelectedOutputDeliveries)
}
/** The sweep walks through the events with a cursor, so all the comments may come first. */
async function pushesSettle() {
  await ticks(20, async () => !(await unsettledPushes()), retryUnmatchedOutputs)
  expect(await unsettledPushes()).toBe(0)
}
/** Bind the pull request in a pass that is ended before it routes anything. */
async function bindAndEnd(number: number, event = pushed(number)) {
  const other = await create(number, `work/other-${number}`)
  const result = await endTurnWaitingForRow(sql`select 1 from work_streams where id = ${other} for update`, () =>
    publish(event)
  )
  expect(result.status).toBe('rejected')
  await db.update(workStreams).set({ status: 'done' }).where(eq(workStreams.id, other))
}
async function boundNumber(id: string) {
  const [stream] = await db.select().from(workStreams).where(eq(workStreams.id, id))
  return resolveCodeHostReference(stream!.metadata)?.changeRequest?.number
}
/** Let the next try of every postponed event happen now, as its last one before patience runs out. */
const lastTry = (id: string) =>
  db
    .update(integrationOutputEarlierEvents)
    .set({ attempts: 11, nextAttemptAt: new Date(0) })
    .where(eq(integrationOutputEarlierEvents.workStreamId, id))

beforeAll(async () => {
  await db.insert(users).values({ id: userId, email: `${userId}@earlier.test` })
  await db.insert(roles).values({ id: roleId, slug: roleId, name: roleId, permissions: ['squads:update'] })
  await db.insert(agentTypes).values({
    id: prefix,
    name: 'Earlier events fixture',
    model: 'anthropic:claude-sonnet-4-5',
    systemPrompt: 'Test worker',
  })
  squadId = (await db.insert(squads).values({ name: prefix, purpose: 'Earlier events' }).returning())[0]!.id
  await db.insert(roleAssignments).values({ subjectType: 'user', subjectId: userId, roleId, scope: 'squad', squadId })
  await db.insert(githubTrustedAuthors).values({
    squadId,
    accountId: String(TRUSTED.id),
    login: TRUSTED.login,
    accountType: 'User',
    addedByUserId: userId,
  })
  ownerId = (await db.insert(agents).values({ squadId, agentTypeId: prefix, status: 'idle' }).returning())[0]!.id
  const revision = randomUUID()
  connectionId = (
    await db
      .insert(integrationConnections)
      .values({
        providerKey: 'github',
        adapterVersion: 1,
        displayName: prefix,
        configuration: {},
        credentialRef: `fixture:${prefix}`,
        enabled: true,
        authState: 'authenticated',
        healthState: 'healthy',
        materialRevision: revision,
        validatedRevision: revision,
        validationExpiresAt: new Date(Date.now() + 3_600_000),
      })
      .returning()
  )[0]!.id
  await db.insert(integrationConnectionAssignments).values({ squadId, providerKey: 'github', connectionId })
  send = spyOn(Agent.prototype, 'sendMessage').mockResolvedValue({ success: true, queued: true, status: 'queued' })
  read = spyOn(githubApi, 'githubApiGet').mockImplementation((async (path: string) => {
    if (github === 'is down') throw new githubApi.GitHubApiUnavailableError('server_error')
    return path === '/repositories/10' ? { id: 10, full_name: repository } : (objects.get(path) ?? null)
  }) as typeof githubApi.githubApiGet)
})
beforeEach(() => {
  github = 'answers'
  send.mockClear()
})
afterEach(async () => {
  await db.delete(workStreams).where(eq(workStreams.squadId, squadId))
  await db.delete(inbox).where(
    inArray(
      inbox.recipientId,
      db
        .select({ id: sql<string>`${agents.id}::text` })
        .from(agents)
        .where(eq(agents.squadId, squadId))
    )
  )
  await db.delete(integrationOutputEvents).where(sql`${integrationOutputEvents.authority}->>'squadId' = ${squadId}`)
  await db.delete(githubFeedbackObjects).where(eq(githubFeedbackObjects.squadId, squadId))
})
afterAll(async () => {
  send.mockRestore()
  read.mockRestore()
  await db.delete(integrationConnections).where(eq(integrationConnections.id, connectionId))
  await db.delete(roleAssignments).where(eq(roleAssignments.roleId, roleId))
  await db.delete(roles).where(eq(roles.id, roleId))
  await db.delete(agents).where(eq(agents.squadId, squadId))
  await db.delete(squads).where(eq(squads.id, squadId))
  await db.delete(users).where(eq(users.id, userId))
  await db.delete(agentTypes).where(eq(agentTypes.id, prefix))
})

let next = 0
for (const filter of [false, true])
  describe(`earlier events of a pull request that is bound later, author filter ${filter ? 'on' : 'off'}`, () => {
    beforeEach(() => setFilter(filter))

    for (const [count, ended, most] of [
      // How many messages they may take: a pass reads 25 stored texts, and with the filter on each
      // comment needs more of them.
      [10, false, 3],
      [11, true, 3],
      [24, false, filter ? 6 : 4],
      [25, true, filter ? 6 : 4],
      [120, true, filter ? 30 : 14],
    ] as const)
      test(
        `${count} of them arrive once, in order and combined${ended ? ', although the pass that bound it was ended' : ''}`,
        async () => {
          const number = 300 + next++
          const id = await create(number)
          await commentBefore(number, count, filter)
          if (ended) await bindAndEnd(number)
          else await publish(pushed(number))
          expect(await boundNumber(id)).toBe(number)
          // Eight are routed in a pass. In the whole tick another phase goes first in four of five.
          const [tick, passes] = count > 24 ? [shortTick, 1] : [reconcileFlows, 5]
          await ticks(Math.ceil(count / 8) * passes + 5, async () => !(await owed(id)).length, tick)
          expect(await given(id)).toEqual(numbered(count))
          expect(await owed(id)).toEqual([])
          await ticks(count + 10, async () => messages().flat().length >= count, tick)
          // Combined messages, and none of them is repeated by later passes.
          for (let pass = 0; pass < 3; pass++) await reconcileFlows()
          expect(messages().flat()).toEqual(numbered(count))
          expect(messages().length).toBeLessThanOrEqual(most)
          await pushesSettle()
        },
        SEVERAL_PASSES_MS
      )

    test(
      'a few of them are delivered with the event that bound the pull request, not some passes later',
      async () => {
        const number = 300 + next++
        const id = await create(number, 'work/not-yet')
        await publish(commented(number, 0))
        await publish(reviewed(number, 1))
        await publish(commented(number, 2))
        expect(await given(id)).toEqual([])
        await takeBranch(id, number)
        await publish(pushed(number))
        expect(await given(id)).toEqual([0, 1, 2])
        expect(messages()).toEqual([[0, 1, 2]])
      },
      SEVERAL_PASSES_MS
    )

    test(
      'a busy pull request leaves every other one its turn',
      async () => {
        const busyNumber = 300 + next++
        const busy = await create(busyNumber)
        await commentBefore(busyNumber, 40, filter)
        const others: string[] = []
        for (let index = 0; index < 4; index++) {
          const number = 300 + next++
          others.push(await create(number))
          await commentBefore(number, 2, filter)
          await bindAndEnd(number)
        }
        await bindAndEnd(busyNumber)
        await ticks(15, async () => (await Promise.all(others.map(owed))).flat().length === 0)
        for (const id of others) expect(await given(id)).toEqual([0, 1])
        expect((await owed(busy)).length).toBeGreaterThan(0)
      },
      SEVERAL_PASSES_MS
    )

    test(
      'they arrive although a newer push overtook the event that bound the stream',
      async () => {
        const number = 300 + next++
        const id = await create(number)
        await commentBefore(number, 1, filter)
        await bindAndEnd(number, pushed(number, 'b'))
        await publish(pushed(number, 'c'))
        await ticks(10, async () => !(await owed(id)).length)
        expect(await given(id)).toEqual([0])
        await pushesSettle()
      },
      SEVERAL_PASSES_MS
    )

    test(
      'one that cannot be decided yet does not hold up the others, and is never dropped',
      async () => {
        const routing = await import('../github/feedback-routing')
        const number = 300 + next++
        const id = await create(number)
        await commentBefore(number, 5, filter)
        const original = routing.prepareGitHubOutputOutcome
        const prepare = spyOn(routing, 'prepareGitHubOutputOutcome').mockImplementation(async (event, options) =>
          event.fact.url?.endsWith(`-${number * 1_000 + 102}`) ? { kind: 'defer' } : original(event, options)
        )
        const hold = spyOn(routing, 'holdUnconfirmedGitHubFeedback').mockResolvedValue(false)
        try {
          await publish(pushed(number))
          expect(await given(id)).toEqual([0, 1, 3, 4])
          expect(messages()).toEqual([[0, 1, 3, 4]])
          for (let round = 0; round < 3; round++) {
            await lastTry(id)
            await routeEarlierOutputs()
            expect(await owed(id)).toMatchObject([{ attempts: 12 }])
          }
          prepare.mockRestore()
          await lastTry(id)
          await routeEarlierOutputs()
          expect(await given(id)).toEqual([0, 1, 3, 4, 2])
          expect(await owed(id)).toEqual([])
        } finally {
          prepare.mockRestore()
          hold.mockRestore()
        }
      },
      SEVERAL_PASSES_MS
    )

    test(
      'nothing is kept for a stream that ended',
      async () => {
        const number = 300 + next++
        const id = await create(number)
        await commentBefore(number, 2, filter)
        await bindAndEnd(number)
        expect((await owed(id)).length).toBeGreaterThanOrEqual(2)
        await db.update(workStreams).set({ status: 'done' }).where(eq(workStreams.id, id))
        await routeEarlierOutputs()
        expect(await owed(id)).toEqual([])
        expect(await given(id)).toEqual([])
      },
      SEVERAL_PASSES_MS
    )
  })

describe('what the author filter decides about earlier events', () => {
  beforeEach(() => setFilter(true))

  test(
    'a stranger’s comment and review are held, and reach the stream when a person allows them',
    async () => {
      const id = await create(400, 'work/not-yet')
      await publish(commented(400, 0, STRANGER))
      await publish(reviewed(400, 1, STRANGER))
      await publish(commented(400, 2))
      expect(await revisions()).toEqual([])
      await takeBranch(id, 400)
      await publish(pushed(400))
      for (let pass = 0; pass < 5; pass++) await reconcileFlows()
      expect(await given(id)).toEqual([2])
      expect(messages()).toEqual([[2]])
      expect(await owed(id)).toEqual([])
      const held = (await revisions()).filter((row) => row.decision === 'pending')
      expect(held.map((row) => row.releaseState)).toEqual(['held', 'held'])

      const { moderateGitHubFeedback } = await import('../github/feedback-moderation')
      await moderateGitHubFeedback({ type: 'user', userId }, squadId, {
        requestId: randomUUID(),
        action: 'allow_once',
        selections: held.map((row) => ({
          revisionId: row.id,
          contentHash: row.contentHash,
          decisionVersion: row.decisionVersion,
        })),
      })
      await ticks(10, async () => (await given(id)).length === 3)
      expect((await given(id)).toSorted()).toEqual([0, 1, 2])
    },
    SEVERAL_PASSES_MS
  )

  test(
    'what was delivered while the filter was off is not delivered again after it is turned on',
    async () => {
      await setFilter(false)
      const id = await create(401)
      await publish(commented(401, 0))
      await publish(pushed(401))
      expect(await given(id)).toEqual([0])
      await setFilter(true)
      const [event] = await db
        .select()
        .from(integrationOutputEvents)
        .where(sql`${integrationOutputEvents.fact}->>'body' like '%Earlier 0.%'`)
      await db.insert(integrationOutputEarlierEvents).values({ workStreamId: id, eventId: event!.id })
      send.mockClear()
      for (let pass = 0; pass < 5; pass++) await reconcileFlows()
      expect(await owed(id)).toEqual([])
      expect(await given(id)).toEqual([0])
      expect(messages()).toEqual([])
    },
    SEVERAL_PASSES_MS
  )

  test(
    'a deleted comment is not delivered',
    async () => {
      const id = await create(402)
      const event = commented(402, 0)
      await publish(event)
      objects.delete(`/repos/${repository}/issues/comments/402100`)
      await publish({
        ...event,
        payload: { ...(event.payload as object), action: 'deleted' },
        githubObservation: { kind: 'webhook', deliveryId: randomUUID() },
      })
      await publish(pushed(402))
      await retryUnmatchedOutputs()
      expect(await given(id)).toEqual([])
      expect(await owed(id)).toEqual([])
      expect((await revisions()).filter((row) => row.releaseState === 'held')).toEqual([])
    },
    SEVERAL_PASSES_MS
  )

  test(
    'one that GitHub does not confirm for hours is held for a person, and the owner is told once',
    async () => {
      const id = await create(403)
      await commentBefore(403, 2, true)
      await bindAndEnd(403)
      github = 'is down'
      await routeEarlierOutputs()
      // The two comments, and the push itself in the form GitHub sent it.
      expect((await owed(id)).map((row) => row.attempts)).toEqual([1, 1, 1])
      expect(await revisions()).toEqual([])
      await lastTry(id)
      await routeEarlierOutputs()
      expect(await owed(id)).toEqual([])
      expect(await given(id)).toEqual([])
      expect(await revisions()).toMatchObject([
        { decision: 'pending', releaseState: 'held', reason: 'source_unverified' },
        { decision: 'pending', releaseState: 'held', reason: 'source_unverified' },
      ])
      const told = await db
        .select()
        .from(inbox)
        .where(and(eq(inbox.recipientId, ownerId), sql`${inbox.metadata}->>'source' = 'earlier-feedback-waiting'`))
      expect(told).toHaveLength(1)
      expect(told[0]!.content).toContain(`https://github.com/${repository}/pull/403#issuecomment-`)
      expect(told[0]!.content).not.toContain('Earlier 0.')
    },
    SEVERAL_PASSES_MS
  )

  test(
    'a notice about state is given up in the end',
    async () => {
      const id = await create(404)
      const [fact] = githubOutputAdapter.normalize(pushed(404))
      const event = await recordIntegrationOutput('github', fact!, authority())
      await db.insert(integrationOutputEarlierEvents).values({ workStreamId: id, eventId: event.id })
      github = 'is down'
      await lastTry(id)
      await routeEarlierOutputs()
      expect(await owed(id)).toEqual([])
      expect(await revisions()).toEqual([])
    },
    SEVERAL_PASSES_MS
  )
})
