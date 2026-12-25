import { useEnabledIntegrationFixtures } from '../../../test-utils/enabled-integrations'
useEnabledIntegrationFixtures('github')
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { eq, inArray, sql } from 'drizzle-orm'
import { createBlankWorkflow, resolveCodeHostReference, type WorkflowDefinition } from '@ficus/shared'
import {
  db,
  agents,
  agentTypes,
  squads,
  workStreams,
  workStreamFlowRuns,
  inbox,
  integrationOutputEvents,
  integrationOutputDeliveries,
  integrationOutputEarlierEvents,
  integrationConnections,
  integrationConnectionAssignments,
} from '../../../db'
import { Agent } from '../../../entities/Agent'
import { advanceFlow, attachFlow, dispatchFlow, getFlow } from '../../workflows/execution'
import { finishOnVerifiedMerge } from '../../workflows/merge-finish'
import { WorkStream } from '../../../entities/WorkStream'
import * as githubApi from '../../github/api-client'
import * as githubConnection from '../github/resolve-connection'
import type { VerifiedIngressEvent } from '../types'
import type { IntegrationOutputAuthority } from './types'
import {
  publishIntegrationOutputs,
  reconcileSelectedOutputDeliveries,
  reconcileUnmatchedOutputs,
  recordIntegrationOutput,
  routeEarlierOutputs,
} from './runtime'
import { withGitHubOutputPass } from '../github/feedback-pass'
import { endTurnWaitingForRow, retryUnmatchedOutputs } from '../../../test-utils/end-stalled-turn'
import { githubOutputAdapter } from './github'
import { changeRequestHeadFromFact, matchStreamBranch } from './delivery-binding'
import { recordChangeRequestBinding } from '../../work-streams/change-request-binding'

const prefix = `delivery-binding-${randomUUID()}`
const repository = `${prefix}/repo`
const squadIds: string[] = []
let squadId: string
let send: ReturnType<typeof spyOn<Agent, 'sendMessage'>>
// Fixture squads have the GitHub author filter OFF: this file covers pre-filter binding/routing.
let fixtureConnectionId: string

function pull(
  number: number,
  options: { head: string; base?: string; headRepository?: string; state?: string; merged?: boolean }
) {
  return {
    id: number * 1000,
    number,
    html_url: `https://github.com/${repository}/pull/${number}`,
    state: options.state ?? 'open',
    merged: options.merged ?? false,
    title: 'Delivery',
    updated_at: new Date().toISOString(),
    user: { id: 22, login: 'tauagent', type: 'Bot' },
    head: { ref: options.head, sha: 'a'.repeat(40), repo: { full_name: options.headRepository ?? repository } },
    base: { ref: options.base ?? 'main', repo: { full_name: repository } },
  }
}
const sender = { id: 11, login: 'reviewer', type: 'User' }
const opened = (pr: ReturnType<typeof pull>, action = 'opened'): VerifiedIngressEvent => ({
  type: 'pull_request',
  payload: { action, number: pr.number, pull_request: pr, repository: { id: 10, full_name: repository }, sender },
  metadata: {},
})
const reviewed = (pr: ReturnType<typeof pull>): VerifiedIngressEvent => ({
  type: 'pull_request_review',
  payload: {
    action: 'submitted',
    pull_request: pr,
    review: {
      id: pr.number * 1000 + 1,
      state: 'changes_requested',
      body: 'Please rename this.',
      submitted_at: new Date().toISOString(),
      html_url: `${pr.html_url}#review`,
      user: sender,
      commit_id: 'a'.repeat(40),
    },
    repository: { id: 10, full_name: repository },
    sender,
  },
  metadata: {},
})
const commented = (number: number): VerifiedIngressEvent => ({
  type: 'issue_comment',
  payload: {
    action: 'created',
    issue: { id: number * 1000, number, title: 'Delivery', pull_request: { url: 'x' } },
    comment: {
      id: number * 1000 + 2,
      body: 'One more thing.',
      created_at: new Date().toISOString(),
      html_url: `https://github.com/${repository}/pull/${number}#comment`,
      user: sender,
    },
    repository: { id: 10, full_name: repository },
    sender,
  },
  metadata: {},
})

async function create(
  branch: string,
  options: {
    squad?: string
    baseBranch?: string
    changeRequest?: number
    mode?: WorkflowDefinition['completion']['mode']
    repository?: string
  } = {}
) {
  const flow = createBlankWorkflow()
  flow.participants.worker!.agentTypeId = prefix
  flow.completion = { mode: options.mode ?? 'reviewed-merge', followChanges: true }
  return db.transaction(async (tx) => {
    const [stream] = await tx
      .insert(workStreams)
      .values({
        squadId: options.squad ?? squadId,
        title: prefix,
        status: 'active',
        metadata: {
          git: { branch, baseBranch: options.baseBranch ?? 'main' },
          codeHost: {
            integration: 'github',
            repository: options.repository ?? repository,
            ...(options.changeRequest
              ? {
                  changeRequest: {
                    number: options.changeRequest,
                    url: `https://github.com/${repository}/pull/${options.changeRequest}`,
                  },
                }
              : {}),
          },
        },
      })
      .returning()
    const run = await attachFlow(tx, stream!, { kind: 'inline', definition: flow })
    await dispatchFlow(tx, stream!, run, [])
    return stream!.id
  })
}
async function changeRequest(id: string) {
  const [stream] = await db.select().from(workStreams).where(eq(workStreams.id, id))
  return (stream!.metadata as { codeHost?: { changeRequest?: unknown } }).codeHost?.changeRequest
}
async function routed(id: string) {
  const rows = await db
    .select({ subscriptionId: integrationOutputDeliveries.subscriptionId })
    .from(integrationOutputDeliveries)
    .where(eq(integrationOutputDeliveries.workStreamId, id))
  return rows.map((row) => row.subscriptionId).sort()
}
/** The pull request a stream is bound to, read through both the canonical and the legacy shape. */
async function boundNumber(id: string) {
  const [stream] = await db.select().from(workStreams).where(eq(workStreams.id, id))
  return resolveCodeHostReference(stream!.metadata)?.changeRequest?.number
}
/**
 * As a reopen leaves it: the bound pull request settled by the earlier pass, and the reopen time
 * recorded unless the stream was reopened by a Core that did not record it yet.
 */
async function settle(id: string, number: number, options: { reopenedAt?: boolean } = {}) {
  const entry = { key: `github:${repository}:pull_request:${number}`, state: 'merged' }
  const reopenedAt =
    options.reopenedAt === false ? sql`` : sql` || jsonb_build_object('reopenedAt', ${new Date().toISOString()}::text)`
  await db
    .update(workStreamFlowRuns)
    .set({
      state: sql`${workStreamFlowRuns.state} || jsonb_build_object('settledDeliveries', ${JSON.stringify([entry])}::jsonb)${reopenedAt}`,
    })
    .where(eq(workStreamFlowRuns.workStreamId, id))
}
const publish = (
  event: VerifiedIngressEvent,
  authority: IntegrationOutputAuthority = { kind: 'connection', connectionId: fixtureConnectionId, squadId }
) => publishIntegrationOutputs('github', event, authority)

beforeAll(async () => {
  await db.insert(agentTypes).values({
    id: prefix,
    name: 'Delivery binding fixture worker',
    model: 'anthropic:claude-sonnet-4-5',
    systemPrompt: 'Test worker',
  })
  for (const name of [prefix, `${prefix}-other`])
    squadIds.push(
      (
        await db
          .insert(squads)
          .values({ name, purpose: 'Delivery binding fixtures', githubAuthorFilter: false })
          .returning()
      )[0]!.id
    )
  squadId = squadIds[0]!
  const revision = randomUUID()
  fixtureConnectionId = (
    await db
      .insert(integrationConnections)
      .values({
        providerKey: 'github',
        adapterVersion: 1,
        displayName: `${prefix}-fixture`,
        configuration: {},
        credentialRef: `fixture:${prefix}:default`,
        enabled: true,
        authState: 'authenticated',
        healthState: 'healthy',
        materialRevision: revision,
        validatedRevision: revision,
        validationExpiresAt: new Date(Date.now() + 3_600_000),
      })
      .returning()
  )[0]!.id
  await db
    .insert(integrationConnectionAssignments)
    .values({ squadId, providerKey: 'github', connectionId: fixtureConnectionId })
  send = spyOn(Agent.prototype, 'sendMessage').mockResolvedValue({ success: true, queued: true, status: 'queued' })
})
afterAll(async () => {
  send?.mockRestore()
  const owned = await db.select({ id: agents.id }).from(agents).where(inArray(agents.squadId, squadIds))
  if (owned.length)
    await db.delete(inbox).where(
      inArray(
        inbox.recipientId,
        owned.map((row) => row.id)
      )
    )
  await db
    .delete(integrationOutputEvents)
    .where(sql`${integrationOutputEvents.fact}->'data'->>'repository' = ${repository}`)
  await db
    .delete(integrationOutputEvents)
    .where(sql`${integrationOutputEvents.authority}->>'connectionId' = ${fixtureConnectionId}`)
  await db
    .delete(integrationConnectionAssignments)
    .where(eq(integrationConnectionAssignments.connectionId, fixtureConnectionId))
  await db.delete(integrationConnections).where(eq(integrationConnections.id, fixtureConnectionId))
  await db.delete(workStreams).where(inArray(workStreams.squadId, squadIds))
  await db.delete(agents).where(inArray(agents.squadId, squadIds))
  await db.delete(squads).where(inArray(squads.id, squadIds))
  await db.delete(agentTypes).where(eq(agentTypes.id, prefix))
})

describe('pull-request head identity', () => {
  const [fact] = githubOutputAdapter.normalize(opened(pull(5, { head: 'work/x' })))

  test('pull request facts carry the head branch, head repository, and base', () => {
    expect(changeRequestHeadFromFact('github', fact!)).toEqual({
      integration: 'github',
      repository,
      number: 5,
      url: `https://github.com/${repository}/pull/5`,
      headBranch: 'work/x',
      headRepository: repository,
      baseBranch: 'main',
      merged: false,
      state: 'open',
    })
  })

  test('issue comments and facts without a head repository cannot identify a branch', () => {
    expect(changeRequestHeadFromFact('github', githubOutputAdapter.normalize(commented(5))[0]!)).toBeNull()
    const legacy = { ...fact!, data: { ...fact!.data, headRepository: undefined } }
    expect(changeRequestHeadFromFact('github', legacy)).toBeNull()
  })

  test('a stream matches only on integration, repository, branch, and a known base', () => {
    const head = changeRequestHeadFromFact('github', fact!)!
    const metadata = { git: { branch: 'work/x', baseBranch: 'main' }, codeHost: { integration: 'github', repository } }
    expect(matchStreamBranch(metadata, head).kind).toBe('unbound')
    expect(matchStreamBranch({ ...metadata, git: { branch: 'work/x' } }, head).kind).toBe('unbound')
    expect(matchStreamBranch({ ...metadata, git: { branch: 'work/y', baseBranch: 'main' } }, head).kind).toBe('none')
    expect(matchStreamBranch({ ...metadata, git: { branch: 'work/x', baseBranch: 'dev' } }, head).kind).toBe('none')
    expect(
      matchStreamBranch({ ...metadata, codeHost: { integration: 'github', repository: 'other/repo' } }, head).kind
    ).toBe('none')
    expect(
      matchStreamBranch(
        { ...metadata, codeHost: { integration: 'github', repository, changeRequest: { number: 9 } } },
        head
      )
    ).toMatchObject({ kind: 'bound', number: 9 })
    // The legacy github shape resolves too, so it can bind (canonically) like finish does.
    expect(matchStreamBranch({ git: metadata.git, github: { repo: repository } }, head).kind).toBe('unbound')
  })
})

describe('binding a delivery pull request when it is observed', () => {
  test('an opened pull request binds its stream and the opened event itself is delivered', async () => {
    const id = await create('work/opened')
    await publish(opened(pull(101, { head: 'work/opened' })))
    expect(await changeRequest(id)).toEqual({ number: 101, url: `https://github.com/${repository}/pull/101` })
    expect(await routed(id)).toEqual(['code-host-updated'])
  })

  test('a run still stored with a former mode name binds and routes like a current one', async () => {
    const id = await create('work/former-name')
    // As an older Core wrote it: pr-merge, with followChanges left to its default.
    await db
      .update(workStreamFlowRuns)
      .set({
        state: sql`jsonb_set(${workStreamFlowRuns.state}, '{definition,completion}', '{"mode":"pr-merge"}'::jsonb)`,
      })
      .where(eq(workStreamFlowRuns.workStreamId, id))
    await publish(opened(pull(131, { head: 'work/former-name' })))
    expect(await changeRequest(id)).toEqual({ number: 131, url: `https://github.com/${repository}/pull/131` })
    expect(await routed(id)).toEqual(['code-host-updated'])
  })

  test('a review arriving before any pull request update binds and is delivered', async () => {
    const id = await create('work/review-first')
    await publish(reviewed(pull(102, { head: 'work/review-first' })))
    expect(await changeRequest(id)).toEqual({ number: 102, url: `https://github.com/${repository}/pull/102` })
    expect(await routed(id)).toEqual(['code-host-reviewed'])
  })

  test('a comment that arrived before the binding is routed once the pull request binds', async () => {
    const id = await create('work/comment-first')
    await publish(commented(103))
    expect(await changeRequest(id)).toBeUndefined()
    expect(await routed(id)).toEqual([])
    const event = opened(pull(103, { head: 'work/comment-first' }))
    await publish(event)
    expect(await changeRequest(id)).toEqual({ number: 103, url: `https://github.com/${repository}/pull/103` })
    expect(await routed(id)).toEqual(['code-host-comment', 'code-host-updated'])
    // Redelivery stays idempotent: one delivery per event and subscription.
    await publish(event)
    expect(await routed(id)).toEqual(['code-host-comment', 'code-host-updated'])
  })

  test('a comment that arrived before the binding is still routed when the pass that bound it was ended', async () => {
    const id = await create('work/comment-then-ended')
    const other = await create('work/comment-then-ended-other')
    await publish(commented(131))
    const event = opened(pull(131, { head: 'work/comment-then-ended' }))
    // Routing visits every followed stream, so a busy row of an unrelated one stops it after the binding.
    const ended = await endTurnWaitingForRow(sql`select 1 from work_streams where id = ${other} for update`, () =>
      publish(event)
    )
    expect(ended.status).toBe('rejected')
    expect(await boundNumber(id)).toBe(131)
    expect(await routed(id)).not.toContain('code-host-comment')
    await retryUnmatchedOutputs()
    expect(await routed(id)).toEqual(['code-host-comment', 'code-host-updated'])
    await retryUnmatchedOutputs()
    expect(await routed(id)).toEqual(['code-host-comment', 'code-host-updated'])
    expect(
      await db
        .select({ id: integrationOutputEvents.id })
        .from(integrationOutputEvents)
        .where(
          sql`${integrationOutputEvents.fact}->>'resourceKey' = ${`${repository}#131`} and (${integrationOutputEvents.matchedAt} is null or ${integrationOutputEvents.lastErrorCode} is not null)`
        )
    ).toEqual([])
  })

  test('a new head reaches the streams stacked on it when the first pass was ended, never an older one', async () => {
    const dependency = await create('work/stacked-base', { changeRequest: 132 })
    const dependent = await create('work/stacked-top')
    await db
      .update(workStreams)
      .set({
        dependsOn: [dependency],
        dependencyEdges: {
          [dependency]: {
            condition: 'ready',
            readyUnlockedAt: new Date().toISOString(),
            stack: {
              mode: 'stacked',
              decidedAt: new Date().toISOString(),
              branch: 'work/stacked-base',
              headSha: 'a'.repeat(40),
            },
          },
        },
      })
      .where(eq(workStreams.id, dependent))
    const observed = async () => {
      const [row] = await db.select().from(workStreams).where(eq(workStreams.id, dependent))
      return (row!.dependencyEdges![dependency]!.stack as { observedHeadSha?: string }).observedHeadSha
    }
    const pushed = (sha: string) => {
      const pr = pull(132, { head: 'work/stacked-base' })
      return opened({ ...pr, head: { ...pr.head, sha } }, 'synchronize')
    }
    const endPublishing = (sha: string) =>
      endTurnWaitingForRow(sql`select 1 from squads where id = ${squadId} for update`, () => publish(pushed(sha)))

    expect((await endPublishing('b'.repeat(40))).status).toBe('rejected')
    expect(await observed()).toBeUndefined()
    await retryUnmatchedOutputs()
    expect(await observed()).toBe('b'.repeat(40))

    expect((await endPublishing('c'.repeat(40))).status).toBe('rejected')
    await publish(pushed('d'.repeat(40)))
    await retryUnmatchedOutputs()
    expect(await observed()).toBe('d'.repeat(40))
  })

  test('an existing binding is never overwritten by another pull request from the branch', async () => {
    const id = await create('work/manual', { changeRequest: 104 })
    await publish(opened(pull(105, { head: 'work/manual' })))
    expect(await changeRequest(id)).toEqual({ number: 104, url: `https://github.com/${repository}/pull/104` })
    expect(await routed(id)).toEqual([])
  })

  test('a reopened stream moves from the pull request its earlier pass merged to the new one, and the server finishes it', async () => {
    const branch = 'work/reopened'
    const merged = () => ({
      merged: true,
      state: 'closed',
      base: { ref: 'main' },
      head: { ref: branch, sha: 'a'.repeat(40) },
      merged_at: new Date().toISOString(),
    })
    const api = spyOn(githubApi, 'githubApiGet').mockImplementation(((path: string) =>
      Promise.resolve(path.includes('/pulls/') ? merged() : null)) as never)
    const account = spyOn(githubConnection, 'hasGitHubAssignment').mockResolvedValue(true)
    try {
      // The first pass delivered through PR 120, bound and observed merged (publishing those events is
      // covered above and would only make this test slow).
      const id = await create(branch, { changeRequest: 120 })
      await db
        .update(workStreams)
        .set({
          metadata: sql`${workStreams.metadata} || ${JSON.stringify({
            delivery: {
              pullRequests: {
                [`github:${repository}:pull_request:120`]: { state: 'merged', at: new Date().toISOString() },
              },
            },
          })}::jsonb`,
        })
        .where(eq(workStreams.id, id))
      const complete = async () => {
        const run = (await getFlow(id))!
        await advanceFlow(
          id,
          {
            expectedVersion: run.version,
            attemptId: run.state.activeAttemptId!,
            action: 'complete',
            outcome: 'completed',
            evidence: 'Verified result',
          },
          randomUUID(),
          { type: 'legacy' }
        )
      }
      await complete()
      await finishOnVerifiedMerge(id)
      expect((await WorkStream.mustFind(id)).status).toBe('done')
      // Reopened, the stream stays bound to PR 120 until the next pass opens its own pull request.
      await (await WorkStream.mustFind(id)).reopen()
      await db.update(workStreams).set({ status: 'active' }).where(eq(workStreams.id, id))
      await complete()
      expect(((await changeRequest(id)) as { number: number }).number).toBe(120)
      // A late event for the settled pull request never binds it again.
      await publish(reviewed(pull(120, { head: branch, state: 'closed', merged: true })))
      expect(((await changeRequest(id)) as { number: number }).number).toBe(120)
      await publish(opened(pull(121, { head: branch })))
      expect(await changeRequest(id)).toEqual({ number: 121, url: `https://github.com/${repository}/pull/121` })
      expect(await finishOnVerifiedMerge(id)).toBe('not-merged')
      await publish(opened(pull(121, { head: branch, state: 'closed', merged: true }), 'closed'))
      await finishOnVerifiedMerge(id)
      expect((await WorkStream.mustFind(id)).status).toBe('done')
      expect(api.mock.calls.some(([path]) => String(path).endsWith('/pulls/121'))).toBe(true)
    } finally {
      api.mockRestore()
      account.mockRestore()
    }
  })

  test('a reopened stream moves only to a pull request of this pass: open, or merged and newer', async () => {
    const branch = 'work/rebind-negative'
    const id = await create(branch, { changeRequest: 141 })
    await settle(id, 141)
    await publish(opened(pull(142, { head: branch, headRepository: 'someone/fork' })))
    await publish(opened(pull(143, { head: branch, base: 'release' })))
    await publish(opened(pull(144, { head: branch, state: 'closed' }), 'closed'))
    // A late review on an older merged pull request from the branch that was never bound.
    await publish(reviewed(pull(139, { head: branch, state: 'closed', merged: true })))
    expect(await boundNumber(id)).toBe(141)
    await publish(opened(pull(145, { head: branch, state: 'closed', merged: true }), 'closed'))
    expect(await boundNumber(id)).toBe(145)
  })

  test('a stream reopened before the reopen time was recorded moves only to an open pull request', async () => {
    const branch = 'work/rebind-legacy-reopen'
    const id = await create(branch, { changeRequest: 151 })
    await settle(id, 151, { reopenedAt: false })
    // Nothing dates a merged pull request against that reopen, so it could be the earlier pass's.
    await publish(opened(pull(152, { head: branch, state: 'closed', merged: true }), 'closed'))
    expect(await boundNumber(id)).toBe(151)
    await publish(opened(pull(153, { head: branch })))
    expect(await boundNumber(id)).toBe(153)
  })

  test('a binding no earlier pass settled is never replaced, in the canonical or the legacy github shape', async () => {
    const reference = { integration: 'github', repository }
    const canonical = await create('work/rebind-unsettled', { changeRequest: 171 })
    expect(await recordChangeRequestBinding(canonical, reference, { number: 172 }, { replaceSettled: true })).toBe(
      false
    )
    expect(await boundNumber(canonical)).toBe(171)

    const legacy = await create('work/rebind-github-shape')
    await db
      .update(workStreams)
      .set({
        metadata: {
          git: { branch: 'work/rebind-github-shape', baseBranch: 'main' },
          github: { repo: repository, pr: { number: 161 } },
        },
      })
      .where(eq(workStreams.id, legacy))
    await publish(opened(pull(162, { head: 'work/rebind-github-shape' })))
    expect(await recordChangeRequestBinding(legacy, reference, { number: 162 }, { replaceSettled: true })).toBe(false)
    expect(await boundNumber(legacy)).toBe(161)
    // Settled by an earlier pass, the legacy binding moves like a canonical one.
    await settle(legacy, 161)
    await publish(opened(pull(163, { head: 'work/rebind-github-shape' })))
    expect(await boundNumber(legacy)).toBe(163)
  })

  test('fork heads, wrong bases, other repositories, closed-unmerged, and non-PR flows never bind', async () => {
    const fork = await create('work/fork')
    await publish(opened(pull(106, { head: 'work/fork', headRepository: 'someone/fork' })))
    const base = await create('work/base', { baseBranch: 'release' })
    await publish(opened(pull(107, { head: 'work/base' })))
    const elsewhere = await create('work/elsewhere', { repository: `${prefix}/other` })
    await publish(opened(pull(108, { head: 'work/elsewhere' })))
    const closed = await create('work/closed')
    await publish(opened(pull(109, { head: 'work/closed', state: 'closed' }), 'closed'))
    const deliverable = await create('work/deliverable', { mode: 'deliverable' })
    await publish(opened(pull(110, { head: 'work/deliverable' })))
    for (const id of [fork, base, elsewhere, closed, deliverable]) expect(await changeRequest(id)).toBeUndefined()
  })

  test('a merged pull request observed before binding still binds', async () => {
    const id = await create('work/merged')
    await publish(opened(pull(111, { head: 'work/merged', state: 'closed', merged: true }), 'closed'))
    expect(await changeRequest(id)).toEqual({ number: 111, url: `https://github.com/${repository}/pull/111` })
  })

  test('streams on distinct branches each bind their own pull request', async () => {
    const first = await create('work/first')
    const second = await create('work/second')
    await publish(opened(pull(112, { head: 'work/first' })))
    await publish(opened(pull(113, { head: 'work/second' })))
    expect(((await changeRequest(first)) as { number: number }).number).toBe(112)
    expect(((await changeRequest(second)) as { number: number }).number).toBe(113)
  })

  test('two streams claiming the same branch leave the pull request unbound for finish', async () => {
    const first = await create('work/shared')
    const second = await create('work/shared')
    await publish(opened(pull(114, { head: 'work/shared' })))
    expect(await changeRequest(first)).toBeUndefined()
    expect(await changeRequest(second)).toBeUndefined()
  })

  test('polling-shaped synchronize events bind exactly like webhooks', async () => {
    // The poller emits synthetic pull_request events carrying the REST pull object.
    const id = await create('work/polled')
    const event = opened(pull(115, { head: 'work/polled' }), 'synchronize')
    event.metadata = { synthetic: true }
    await publish(event)
    expect(await changeRequest(id)).toEqual({ number: 115, url: `https://github.com/${repository}/pull/115` })
    expect(await routed(id)).toEqual(['code-host-updated'])
  })

  test("a squad's connection never binds another squad's stream on the same branch", async () => {
    const own = await create('work/cross')
    const foreign = await create('work/cross', { squad: squadIds[1] })
    const revision = randomUUID()
    const [connection] = await db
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
        validationExpiresAt: new Date(Date.now() + 60000),
      })
      .returning()
    try {
      await db
        .insert(integrationConnectionAssignments)
        .values({ squadId, providerKey: 'github', connectionId: connection!.id })
      await publish(opened(pull(116, { head: 'work/cross' })), {
        kind: 'connection',
        connectionId: connection!.id,
        squadId,
      })
      expect(((await changeRequest(own)) as { number: number }).number).toBe(116)
      expect(await changeRequest(foreign)).toBeUndefined()
    } finally {
      await db
        .delete(integrationConnectionAssignments)
        .where(eq(integrationConnectionAssignments.connectionId, connection!.id))
      await db
        .delete(integrationOutputEvents)
        .where(sql`${integrationOutputEvents.authority}->>'connectionId' = ${connection!.id}`)
      await db.delete(integrationConnections).where(eq(integrationConnections.id, connection!.id))
    }
  })

  test('a webhook reaches the other squads when publishing it for one of them was ended', async () => {
    const { publishGitHubWebhookOutputs } = await import('../github/ingress')
    // Every pass visits each live stream; those of the tests above would only make this one slow.
    await db.update(workStreams).set({ status: 'done' }).where(inArray(workStreams.squadId, squadIds))
    const revision = randomUUID()
    const [connection] = await db
      .insert(integrationConnections)
      .values({
        providerKey: 'github',
        adapterVersion: 1,
        displayName: `${prefix}-second-squad`,
        configuration: {},
        credentialRef: `fixture:${prefix}:second-squad`,
        enabled: true,
        authState: 'authenticated',
        healthState: 'healthy',
        materialRevision: revision,
        validatedRevision: revision,
        validationExpiresAt: new Date(Date.now() + 60_000),
      })
      .returning()
    await db
      .insert(integrationConnectionAssignments)
      .values({ squadId: squadIds[1]!, providerKey: 'github', connectionId: connection!.id })
    const api = spyOn(githubApi, 'githubApiGet').mockImplementation((async () => ({
      id: 10,
      full_name: repository,
    })) as unknown as typeof githubApi.githubApiGet)
    try {
      // The squads are published to one after the other, in no fixed order: end each one in turn.
      for (const [index, ended] of squadIds.entries()) {
        const number = 170 + index
        const branch = `work/two-squads-${index}`
        const streams = [await create(branch), await create(branch, { squad: squadIds[1] })]
        const result = await endTurnWaitingForRow(sql`select 1 from squads where id = ${ended} for update`, () =>
          publishGitHubWebhookOutputs(opened(pull(number, { head: branch })))
        )
        expect(result.status).toBe('rejected')
        expect(await boundNumber(streams[1 - index]!)).toBe(number)
        await retryUnmatchedOutputs()
        for (const id of streams) {
          expect(await boundNumber(id)).toBe(number)
          expect(await routed(id)).toEqual(['code-host-updated'])
        }
      }
    } finally {
      api.mockRestore()
      await db
        .delete(integrationConnectionAssignments)
        .where(eq(integrationConnectionAssignments.connectionId, connection!.id))
      await db
        .delete(integrationOutputEvents)
        .where(sql`${integrationOutputEvents.authority}->>'connectionId' = ${connection!.id}`)
      await db.delete(integrationConnections).where(eq(integrationConnections.id, connection!.id))
    }
  })
})

describe('earlier events of a pull request that is bound later', () => {
  // These run several whole worker passes over a real database, which a loaded machine makes slow.
  const SEVERAL_PASSES_MS = 60_000
  const comment = (number: number, index: number) => {
    const event = commented(number)
    const { comment, ...payload } = event.payload as { comment: { id: number; html_url: string } }
    const id = number * 1000 + 100 + index
    return { ...event, payload: { ...payload, comment: { ...comment, id, html_url: `${comment.html_url}-${id}` } } }
  }
  const authority = () => ({ kind: 'connection' as const, connectionId: fixtureConnectionId, squadId })
  /** Comments that arrived, and were routed nowhere, before the pull request was bound. */
  async function commentBefore(number: number, count: number) {
    const ids: string[] = []
    for (let index = 0; index < count; index++) {
      const [fact] = githubOutputAdapter.normalize(comment(number, index))
      ids.push((await recordIntegrationOutput('github', fact!, authority())).id)
    }
    await db
      .update(integrationOutputEvents)
      .set({ matchedAt: new Date() })
      .where(inArray(integrationOutputEvents.id, ids))
    return ids
  }
  /** The routed comments, in the order they were given to the stream. */
  const given = async (id: string) =>
    (
      await db
        .select({ eventId: integrationOutputDeliveries.eventId })
        .from(integrationOutputDeliveries)
        .where(
          sql`${integrationOutputDeliveries.workStreamId} = ${id} and ${integrationOutputDeliveries.subscriptionId} = 'code-host-comment'`
        )
        .orderBy(integrationOutputDeliveries.createdAt)
    ).map((row) => row.eventId)
  const owed = async (id: string) =>
    (await db.select().from(integrationOutputEarlierEvents).where(eq(integrationOutputEarlierEvents.workStreamId, id)))
      .length
  const unsettled = async (number: number) =>
    (
      await db
        .select({ id: integrationOutputEvents.id })
        .from(integrationOutputEvents)
        .where(
          sql`${integrationOutputEvents.fact}->>'resourceKey' = ${`${repository}#${number}`} and ${integrationOutputEvents.matchedAt} is null`
        )
    ).length
  /** One worker tick: its phases share a pass and take turns at going first. */
  let turn = 0
  const tick = () =>
    withGitHubOutputPass(async () => {
      const phases = [reconcileSelectedOutputDeliveries, reconcileUnmatchedOutputs, () => routeEarlierOutputs()]
      const start = turn++ % phases.length
      for (let offset = 0; offset < phases.length; offset++) await phases[(start + offset) % phases.length]!()
    })
  beforeEach(async () => {
    // Every pass visits each live stream and unsettled event, so those of other tests would count here.
    await db.update(workStreams).set({ status: 'done' }).where(inArray(workStreams.squadId, squadIds))
    await db
      .update(integrationOutputEvents)
      .set({ matchedAt: new Date() })
      .where(sql`${integrationOutputEvents.authority}->>'connectionId' = ${fixtureConnectionId}`)
  })

  for (const [index, count] of [10, 11, 24, 25, 120].entries())
    for (const ended of [false, true])
      test(
        `${count} of them all reach the stream in order ${ended ? 'when the pass that bound it was ended' : 'without a failure'}`,
        async () => {
          const number = 200 + index * 2 + Number(ended)
          // The binding looks only at events since the flow began, so the stream exists first.
          const id = await create(`work/earlier-${number}`)
          const other = await create(`work/earlier-other-${number}`)
          const events = await commentBefore(number, count)
          const bind = () => publish(opened(pull(number, { head: `work/earlier-${number}` })))
          if (ended) {
            const result = await endTurnWaitingForRow(
              sql`select 1 from work_streams where id = ${other} for update`,
              bind
            )
            expect(result.status).toBe('rejected')
          } else {
            await bind()
            expect(await unsettled(number)).toBe(0)
          }
          expect(await given(id)).toEqual(ended ? [] : events.slice(0, 8))
          await db.update(workStreams).set({ status: 'done' }).where(eq(workStreams.id, other))
          // Eight fit in a tick, and in two of three another phase goes first and may use up the pass.
          for (let left = Math.ceil(count / 8) * 3 + 3; left > 0 && (await owed(id)); left--) await tick()
          expect(await given(id)).toEqual(events)
          expect(await owed(id)).toBe(0)
          expect(await unsettled(number)).toBe(0)
        },
        SEVERAL_PASSES_MS
      )

  test(
    'a busy pull request leaves every other one its turn',
    async () => {
      const busy = await create('work/earlier-220')
      await commentBefore(220, 60)
      const others: Array<{ id: string; events: string[] }> = []
      for (let number = 221; number <= 226; number++)
        others.push({ id: await create(`work/earlier-${number}`), events: await commentBefore(number, 2) })
      // Bound, but nothing routed yet: the oldest events are all those of the busy one.
      for (let number = 220; number <= 226; number++) {
        const [fact] = githubOutputAdapter.normalize(opened(pull(number, { head: `work/earlier-${number}` })))
        await recordIntegrationOutput('github', fact!, authority())
      }
      for (let pass = 0; pass < 9; pass++) await tick()
      for (const { id, events } of others) expect(await given(id)).toEqual(events)
      expect((await given(busy)).length).toBeGreaterThan(2)
    },
    SEVERAL_PASSES_MS
  )

  test(
    'they are routed although a newer push overtook the event that bound the stream',
    async () => {
      const at = (sha: string, seconds: number) => {
        const pr = pull(230, { head: 'work/earlier-230' })
        const updated = new Date(Date.now() + seconds * 1_000).toISOString()
        return opened({ ...pr, updated_at: updated, head: { ...pr.head, sha: sha.repeat(40) } }, 'synchronize')
      }
      const id = await create('work/earlier-230')
      const other = await create('work/earlier-other-230')
      const events = await commentBefore(230, 1)
      const ended = await endTurnWaitingForRow(sql`select 1 from work_streams where id = ${other} for update`, () =>
        publish(at('b', 0))
      )
      expect(ended.status).toBe('rejected')
      await publish(at('c', 5))
      await retryUnmatchedOutputs()
      expect(await given(id)).toEqual(events)
      expect(await unsettled(230)).toBe(0)
    },
    SEVERAL_PASSES_MS
  )

  test(
    'one that cannot be decided yet keeps its place in the queue and does not hold up the others',
    async () => {
      const routing = await import('../github/feedback-routing')
      const id = await create('work/earlier-231')
      const events = await commentBefore(231, 5)
      const original = routing.prepareGitHubOutputOutcome
      const prepare = spyOn(routing, 'prepareGitHubOutputOutcome').mockImplementation(async (event, options) =>
        event.id === events[2] ? { kind: 'defer' } : original(event, options)
      )
      try {
        await publish(opened(pull(231, { head: 'work/earlier-231' })))
        expect(await given(id)).toEqual(events.filter((_, index) => index !== 2))
        expect(await owed(id)).toBe(1)
        // Not before its backoff is over.
        prepare.mockRestore()
        await tick()
        expect(await owed(id)).toBe(1)
        await db.update(integrationOutputEarlierEvents).set({ nextAttemptAt: new Date(0) })
        await routeEarlierOutputs()
        expect((await given(id)).at(-1)).toBe(events[2])
        expect(await owed(id)).toBe(0)
      } finally {
        prepare.mockRestore()
      }
    },
    SEVERAL_PASSES_MS
  )

  test(
    'one that can never be decided is given up in the end',
    async () => {
      const routing = await import('../github/feedback-routing')
      const id = await create('work/earlier-232')
      await commentBefore(232, 1)
      const prepare = spyOn(routing, 'prepareGitHubOutputOutcome')
      try {
        await publish(opened(pull(232, { head: 'work/earlier-232' })))
        expect(await owed(id)).toBe(0)
        const [event] = await commentBefore(232, 1)
        await db.delete(integrationOutputDeliveries).where(eq(integrationOutputDeliveries.workStreamId, id))
        await db.insert(integrationOutputEarlierEvents).values({ workStreamId: id, eventId: event! })
        prepare.mockResolvedValue({ kind: 'defer' })
        for (let attempt = 1; attempt <= 12; attempt++) {
          expect(await owed(id)).toBe(1)
          await db.update(integrationOutputEarlierEvents).set({ nextAttemptAt: null })
          await routeEarlierOutputs()
        }
        expect(await owed(id)).toBe(0)
        expect(await given(id)).toEqual([])
      } finally {
        prepare.mockRestore()
      }
    },
    SEVERAL_PASSES_MS
  )

  test(
    'a failure to record a new head keeps the event for a retry',
    async () => {
      const stacking = await import('../../work-streams/dependency-stacking')
      const record = spyOn(stacking, 'recordDependencyHeadFromEvent').mockRejectedValueOnce(
        new Error('head not stored')
      )
      try {
        await expect(publish(opened(pull(233, { head: 'work/earlier-233' }), 'synchronize'))).rejects.toThrow(
          'head not stored'
        )
        expect(await unsettled(233)).toBe(1)
        await retryUnmatchedOutputs()
        expect(record).toHaveBeenCalledTimes(2)
        expect(await unsettled(233)).toBe(0)
      } finally {
        record.mockRestore()
      }
    },
    SEVERAL_PASSES_MS
  )
})
