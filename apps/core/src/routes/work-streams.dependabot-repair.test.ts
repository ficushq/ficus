import { useEnabledIntegrationFixtures } from '../test-utils/enabled-integrations'
useEnabledIntegrationFixtures('github')
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { advanceWorkflowRun, workflowPresetSchema, resolveTrackedResources } from '@ficus/shared'
import type { DependabotRepairResult } from '@ficus/shared/dependabot-repair'
import { eq, inArray, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import {
  agents,
  agentTypes,
  db,
  dependabotRepairs,
  inbox,
  integrationConnections,
  integrationOutputEvents,
  squads,
  workflows,
  workStreamCreateRequests,
  workStreamFlowRuns,
  workStreams,
  workStreamWorktrees,
} from '../db'
import { identityMiddleware } from '../middleware/identity'
import { workStreamsRouter } from './work-streams'
import { authHeaders, createTestAgentToken } from '../test-utils'
import { createTestGitHubConnection } from '../test-utils/github-connection'
import * as provider from '../services/github/api-client'
import * as repository from '../services/work-streams/repository-setup'
import * as sandbox from '../services/sandbox/factory'
import type { ISandboxManager } from '../services/sandbox/types'
import * as admission from '../services/work-streams/admission'
import * as execution from '../services/workflows/execution'
import { codeHostingRegistry } from '../services/integrations/code-hosting'
import { workflowRevision } from '../services/workflows/catalog'
import {
  blockerFixture,
  staticPinFixture,
  policy as sample,
} from '../services/integrations/github/fixtures/dependabot-repair'

const app = new Hono()
app.use('*', identityMiddleware)
app.route('/api/workstreams', workStreamsRouter)
// Report expected fixture failures without printing diagnostics from the error handler.
app.onError((_error, c) => c.json({ error: 'Fixture request failed' }, 500))
const presetIds = ['dependabot-batch-review', 'reviewed-coding']
const addedPresets: string[] = []
const addedTypes: string[] = []
const envKey = 'FICUS_DEPENDABOT_REPAIR_POLICIES'
const priorPolicy = process.env[envKey]
let root: string
let repo: string
let base: string
let squadId: string
let managerId: string
let reviewerId: string
let reviewerToken: string
let otherToken: string
let batchId: string
let connection: Awaited<ReturnType<typeof createTestGitHubConnection>>
let configured: typeof sample
let fixture: ReturnType<typeof blockerFixture>
const eventIds: string[] = []
const spies: Array<{ mockRestore(): void }> = []
let afterFetch: (() => void) | undefined

const exec: repository.RepositoryExec = async (args, options) => {
  const child = Bun.spawn(args, {
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env,
      ...options?.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (code !== 0) throw new Error(stderr || stdout)
  return stdout
}
const git = (...args: string[]) => exec(['git', '-C', repo, ...args]).then((out) => out.trim())
const worktrees = async () =>
  (await git('worktree', 'list', '--porcelain'))
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice(9))
    .filter((path) => path !== repo)
const bindings = () => db.select().from(dependabotRepairs).where(eq(dependabotRepairs.squadId, squadId))
const owned = () => db.select().from(workStreamWorktrees).where(eq(workStreamWorktrees.squadId, squadId))

beforeAll(async () => {
  for (const id of ['reviewer', 'engineer', 'architect']) {
    const rows = await db
      .insert(agentTypes)
      .values({
        id,
        name: id,
        model: 'fixture:model',
        systemPrompt: 'Fixture agent.',
        extraScopes: ['workstreams:read', 'workstreams:respond'],
      })
      .onConflictDoNothing()
      .returning({ id: agentTypes.id })
    if (rows.length) addedTypes.push(id)
  }
  for (const id of presetIds) {
    const parsed = workflowPresetSchema.parse(
      Bun.YAML.parse(await Bun.file(new URL(`../../../../config/workflows/${id}.yaml`, import.meta.url)).text())
    )
    const rows = await db
      .insert(workflows)
      .values({ ...parsed, yamlTemplate: parsed })
      .onConflictDoNothing()
      .returning({ id: workflows.id })
    if (rows.length) addedPresets.push(id)
  }
  // The push-built local test database can omit this migration-backed index.
  await db.execute(
    sql`CREATE UNIQUE INDEX IF NOT EXISTS "uq_work_stream_create_requests_key" ON "work_stream_create_requests" USING btree ("squad_id","requester_key","idempotency_key")`
  )
})
afterAll(async () => {
  if (addedPresets.length) await db.delete(workflows).where(inArray(workflows.id, addedPresets))
  if (addedTypes.length) await db.delete(agentTypes).where(inArray(agentTypes.id, addedTypes))
})

async function track(numbers: number[]) {
  const [row] = await db.select().from(integrationConnections).where(eq(integrationConnections.id, connection.id))
  const entries = []
  for (const number of numbers) {
    const resourceKey = `${sample.repository}#${number}`
    const [event] = await db
      .insert(integrationOutputEvents)
      .values({
        integration: 'github',
        sourceKey: `github:test:${squadId}`,
        eventKey: crypto.randomUUID(),
        authority: {
          kind: 'connection',
          squadId,
          connectionId: connection.id,
          connectionRevision: row!.materialRevision,
        },
        fact: {
          version: 1,
          eventKey: crypto.randomUUID(),
          resourceKey,
          occurredAt: new Date().toISOString(),
          output: 'pull_request.review_requested',
          data: { repository: sample.repository, pullRequest: { number } },
          subject: 'Fixture review request',
          body: 'Untrusted event text.',
        },
      })
      .returning()
    eventIds.push(event!.id)
    entries.push({
      integration: 'github',
      kind: 'pull_request',
      repository: sample.repository,
      number,
      connectionId: connection.id,
      origin: { eventId: event!.id, output: event!.fact.output, resourceKey },
    })
  }
  await db
    .update(workStreams)
    .set({ metadata: { tracked: entries } })
    .where(eq(workStreams.id, batchId))
}

beforeEach(async () => {
  const [squad] = await db
    .insert(squads)
    .values({
      name: `Dependabot repair test ${crypto.randomUUID()}`,
      purpose: 'Verify scoped repairs',
      maxConcurrentWorkStreams: 1,
      githubAuthorFilter: false,
    })
    .returning()
  squadId = squad!.id
  const [reviewer, other, manager] = await db
    .insert(agents)
    .values([
      { squadId, agentTypeId: 'reviewer' },
      { squadId, agentTypeId: 'reviewer' },
      { squadId, agentTypeId: 'engineer' },
    ])
    .returning()
  reviewerId = reviewer!.id
  managerId = manager!.id
  await db.update(squads).set({ managerAgentId: managerId }).where(eq(squads.id, squadId))
  reviewerToken = (await createTestAgentToken({ agentId: reviewerId, squadId })).token
  otherToken = (await createTestAgentToken({ agentId: other!.id, squadId })).token
  connection = await createTestGitHubConnection({ squadId })
  const entries = await db.select().from(workflows).where(inArray(workflows.id, presetIds))
  configured = {
    ...sample,
    squadId,
    connectionId: connection.id,
    batchRevision: workflowRevision(entries.find((entry) => entry.id === presetIds[0])!),
    repairRevision: workflowRevision(entries.find((entry) => entry.id === presetIds[1])!),
  }
  process.env[envKey] = JSON.stringify([configured])
  const [batch] = await db
    .insert(workStreams)
    .values({ squadId, title: 'Ficus Dependabot batch fixture', status: 'active' })
    .returning()
  batchId = batch!.id
  await db.transaction((tx) =>
    execution.attachFlow(tx, batch!, { kind: 'preset', id: presetIds[0]!, customizations: [] })
  )
  await db
    .update(workStreamFlowRuns)
    .set({ attemptAgents: { '1': reviewerId } })
    .where(eq(workStreamFlowRuns.workStreamId, batchId))
  await track([1243])
  root = await realpath(await mkdtemp(join(tmpdir(), 'ficus-dependabot-route-')))
  repo = join(root, sample.checkout)
  await mkdir(repo)
  await exec(['git', 'init', '-b', 'main', repo])
  await writeFile(join(repo, 'README'), 'fixture\n')
  await git('add', '.')
  await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture base')
  base = await git('rev-parse', 'HEAD')
  await git('remote', 'add', 'origin', 'https://github.com/ficushq/ficus.git')
  fixture = blockerFixture(1243, undefined, base)
  fixture.review.user.id = 123
  afterFetch = undefined
  const gitWithoutNetwork: repository.RepositoryExec = async (args, options) => {
    if (!args.includes('fetch')) return exec(args, options)
    if (!args.includes('https://github.com/ficushq/ficus.git')) throw new Error('Unverified fetch destination')
    if (options?.env?.[repository.GITHUB_FETCH_TOKEN_ENV] !== 'fixture-token')
      throw new Error('Missing authorized fixture token')
    const result = await exec([...args.slice(0, args.indexOf('fetch')), 'fetch', '--no-tags', repo, args.at(-1)!])
    afterFetch?.()
    return result
  }
  spies.push(
    spyOn(provider, 'githubApiGet').mockImplementation(
      async <T>(path: string, squad: string, connectionId?: string) => {
        if (squad !== squadId || connectionId !== connection.id) throw new Error('Wrong evidence connection')
        return fixture.read<T>(path)
      }
    )
  )
  spies.push(
    spyOn(repository, 'setupWorkStreamRepository').mockImplementation(
      async (squad, input, key, metadata, record, options) => {
        if (squad !== squadId || options?.verifiedGitHubBase?.connectionId !== connection.id)
          throw new Error('Wrong checkout connection')
        return repository
          .prepareRepository(
            gitWithoutNetwork,
            root,
            input,
            key,
            metadata,
            record,
            undefined,
            async () => 'fixture-token',
            options.verifiedGitHubBase
          )
          .catch((error: Error) => {
            throw new repository.RepositorySetupError(error.message)
          })
      }
    )
  )
  spies.push(
    spyOn(sandbox, 'getSandboxManager').mockReturnValue({
      exec: async (_sandbox: string, args: string[]) => Buffer.from(await exec(args)),
      removeSandbox: async () => {},
    } as unknown as ISandboxManager)
  )
})

afterEach(async () => {
  for (const spy of spies.splice(0).reverse()) spy.mockRestore()
  if (priorPolicy === undefined) delete process.env[envKey]
  else process.env[envKey] = priorPolicy
  if (root) await rm(root, { recursive: true, force: true })
  if (connection) await connection.dispose()
  if (squadId) {
    const rows = await db.select({ id: agents.id }).from(agents).where(eq(agents.squadId, squadId))
    if (rows.length)
      await db.delete(inbox).where(
        inArray(
          inbox.recipientId,
          rows.map((row) => row.id)
        )
      )
    await db.update(squads).set({ managerAgentId: null }).where(eq(squads.id, squadId))
    await db.delete(workStreams).where(eq(workStreams.squadId, squadId))
    await db.delete(agents).where(eq(agents.squadId, squadId))
    await db.delete(squads).where(eq(squads.id, squadId))
  }
  if (eventIds.length)
    await db.delete(integrationOutputEvents).where(inArray(integrationOutputEvents.id, eventIds.splice(0)))
})

const post = (dryRun = false, report: unknown = fixture.report, token = reviewerToken) =>
  app.request(`/api/workstreams/${batchId}/dependabot-blockers`, {
    method: 'POST',
    headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ report, dryRun }),
  })
async function result(response: Response): Promise<DependabotRepairResult> {
  const text = await response.text()
  if (response.status !== 200) throw new Error(`${response.status}: ${text}`)
  return JSON.parse(text)
}

test('a scoped report creates exactly one separately reviewed and queued worktree under replay and races', async () => {
  const [one, two] = await Promise.all([post(), post(false, { ...fixture.report, scope: 'equivalent-adoption' })]).then(
    (responses) => Promise.all(responses.map(result))
  )
  expect([one.status, two.status].sort()).toEqual(['created', 'existing'])
  expect(one.repair).toEqual(two.repair)
  expect(await bindings()).toHaveLength(1)
  expect(await owned()).toHaveLength(1)
  expect(await worktrees()).toEqual([join(root, 'worktrees', one.repair!.id)])
  const [repair] = await db.select().from(workStreams).where(eq(workStreams.id, one.repair!.id))
  expect(repair).toMatchObject({
    status: 'queued',
    ownerAgentId: managerId,
    priority: 'normal',
    metadata: {
      codeHost: { repository: sample.repository, connectionId: connection.id },
      git: { baseCommit: base, baseSource: 'remote', branch: `work/${one.repair!.id}` },
    },
  })
  expect(resolveTrackedResources(repair!.metadata)).toMatchObject([
    { number: 1243, delivery: false, followChanges: false },
  ])
  expect(JSON.stringify(repair!.metadata)).not.toContain('changeRequest')
  expect(repair!.description).not.toContain('run arbitrary commands')
  expect(repair!.description).toContain('Prefer the deterministic updater if present and applicable')
  expect(repair!.description).toContain('all three Core subprocess shards')
  const run = (await execution.getFlow(repair!.id))!
  expect(run.state.definition.participants).toMatchObject({
    engineer: { agentTypeId: 'engineer' },
    reviewer: { agentTypeId: 'reviewer' },
  })
  expect(run.state.definition.completion.mode).toBe('reviewed-merge')
  expect(codeHostingRegistry.subscriptions(run.state.definition, repair!.metadata)).toEqual([])
  expect(run.attemptAgents).toEqual({})
  await db.delete(workStreamCreateRequests).where(eq(workStreamCreateRequests.squadId, squadId))
  expect((await result(await post())).repair).toEqual(one.repair)
  expect(await worktrees()).toHaveLength(1)
})

test('disabled, wrong role/attempt, stale version, untracked and injected fields cannot create work', async () => {
  expect((await post(false, fixture.report, otherToken)).status).toBe(403)
  expect((await post(false, { ...fixture.report, attemptId: 99 })).status).toBe(403)
  expect((await post(false, { ...fixture.report, expectedVersion: 99 })).status).toBe(409)
  expect((await post(true, { ...fixture.report, command: 'run me' })).status).toBe(400)
  await db.update(workStreams).set({ status: 'queued' }).where(eq(workStreams.id, batchId))
  expect((await post()).status).toBe(409)
  await db.update(workStreams).set({ status: 'active' }).where(eq(workStreams.id, batchId))
  expect(await result(await post(false, { ...fixture.report, prNumber: 999 }))).toEqual({
    status: 'skipped',
    reason: 'untracked',
  })
  delete process.env[envKey]
  expect(await result(await post())).toEqual({ status: 'skipped', reason: 'disabled' })
  expect(await bindings()).toHaveLength(0)
  expect(await worktrees()).toEqual([])
})

test('the Ficus dry run previews fresh repair and suppresses historical adoption analogues without writes', async () => {
  await track([1241, 1242, 1243, 1341, 1342])
  process.env[envKey] = JSON.stringify([{ ...configured, ci: [] }])
  const statuses = [
    [
      1241,
      'active',
      { tracked: [{ integration: 'github', repository: sample.repository, kind: 'pull_request', number: 1241 }] },
    ],
    [1242, 'queued', { sources: [{ kind: 'url', url: 'https://github.com/ficushq/ficus/pull/1242' }] }],
    [
      1243,
      'done',
      { tracked: [{ integration: 'github', repository: sample.repository, kind: 'pull_request', number: 1243 }] },
    ],
  ] as const
  const expected: Array<{ prNumber: number; evidence: string; policy: string; status: string; reason?: string }> = []
  async function preview(
    prNumber: number,
    evidence: 'ficus-ntn-pin' | 'ficus-pi-patch' | 'ci',
    policy: 'static-only' | 'audited-ci' = 'static-only'
  ) {
    fixture =
      evidence === 'ci'
        ? blockerFixture(prNumber, undefined, base)
        : staticPinFixture(evidence, prNumber, undefined, base)
    fixture.review.user.id = 123
    const answer = await result(await post(true))
    expected.push({
      prNumber,
      evidence,
      policy,
      status: answer.status,
      ...(answer.reason ? { reason: answer.reason } : {}),
    })
    return answer
  }
  for (const [prNumber, status, metadata] of statuses) {
    const [stream] = await db
      .insert(workStreams)
      .values({
        squadId,
        title: 'Existing adoption',
        status,
        metadata: {
          ...metadata,
          git: { worktree: `/fixture/${prNumber}`, branch: `work/fixture-${prNumber}`, repository: repo },
        },
      })
      .returning()
    if (prNumber === 1243) {
      expect(await preview(prNumber, 'ci')).toEqual({ status: 'skipped', reason: 'uncorroborated' })
      process.env[envKey] = JSON.stringify([configured])
      const answer = await preview(prNumber, 'ci', 'audited-ci')
      expect(answer).toMatchObject({ status: 'skipped', reason: 'terminal', repair: { id: stream!.id } })
      process.env[envKey] = JSON.stringify([{ ...configured, ci: [] }])
    } else {
      const answer = await preview(prNumber, prNumber === 1241 ? 'ficus-pi-patch' : 'ficus-ntn-pin')
      expect(answer).toMatchObject({ status: 'existing', repair: { id: stream!.id } })
    }
  }
  expect((await preview(1341, 'ficus-pi-patch')).status).toBe('would-create')
  expect((await preview(1342, 'ficus-ntn-pin')).status).toBe('would-create')
  expect(await bindings()).toHaveLength(0)
  expect(await owned()).toHaveLength(0)
  expect(await worktrees()).toEqual([])
  if (process.env.FICUS_DEPENDABOT_DRY_RUN_OUTPUT)
    await Bun.write(process.env.FICUS_DEPENDABOT_DRY_RUN_OUTPUT, JSON.stringify(expected, null, 2) + '\n')
})

test('two fresh heads refresh once each and the binding survives cancellation and deletion', async () => {
  const created = await result(await post())
  expect(created.status).toBe('created')
  async function reroute(char: string, dryRun = false) {
    fixture = blockerFixture(1243, char.repeat(40), base)
    fixture.review.user.id = 123
    return result(await post(dryRun))
  }
  expect((await reroute('c', true)).status).toBe('would-refresh')
  fixture = blockerFixture(1243, 'c'.repeat(40), base)
  fixture.review.user.id = 123
  const race = await Promise.all([post(), post()]).then((responses) => Promise.all(responses.map(result)))
  expect(race.map((answer) => answer.status).sort()).toEqual(['existing', 'refreshed'])
  expect((await reroute('c')).status).toBe('existing')
  expect((await reroute('d')).status).toBe('refreshed')
  expect(await reroute('a')).toMatchObject({ status: 'skipped', reason: 'needs-owner' })
  expect(await reroute('e')).toMatchObject({ status: 'skipped', reason: 'needs-owner' })
  const notes = await db.select().from(inbox).where(eq(inbox.recipientId, managerId))
  expect(notes.filter((note) => note.subject === 'Dependabot blocker reverified on a new head')).toHaveLength(2)
  await db.update(workStreams).set({ status: 'canceled' }).where(eq(workStreams.id, created.repair!.id))
  expect(await reroute('e')).toMatchObject({ status: 'skipped', reason: 'terminal' })
  await db.delete(workStreams).where(eq(workStreams.id, created.repair!.id))
  expect(await reroute('e')).toMatchObject({ status: 'skipped', reason: 'terminal' })
  expect(await bindings()).toHaveLength(1)
  expect(await worktrees()).toHaveLength(1)
})

test('rolls back a newly provisioned tree when the source moves or the admission transaction fails', async () => {
  afterFetch = () => {
    fixture.pr.state = 'closed'
  }
  expect(await result(await post())).toMatchObject({ status: 'skipped', reason: 'source-changed' })
  expect(await bindings()).toHaveLength(0)
  expect(await worktrees()).toEqual([])
  afterFetch = undefined
  fixture.pr.state = 'open'
  spies.push(spyOn(admission, 'admitOrQueueAtCreation').mockRejectedValueOnce(new Error('fixture admission failure')))
  expect((await post()).status).toBe(500)
  expect(await db.select().from(workStreamCreateRequests).where(eq(workStreamCreateRequests.squadId, squadId))).toEqual(
    []
  )
  expect(await bindings()).toHaveLength(0)
  expect(await worktrees()).toEqual([])
  // Lose the response after real creation commits; a retry gets the durable winner.
  spies.push(spyOn(execution, 'ensureFlowDispatch').mockRejectedValueOnce(new Error('fixture dispatch response loss')))
  expect((await post()).status).toBe(500)
  expect(await bindings()).toHaveLength(1)
  expect(await worktrees()).toHaveLength(1)
  expect((await result(await post())).status).toBe('existing')
})

test('a mismatched source connection, a held event, or a different checkout cannot grant repair authority', async () => {
  process.env[envKey] = JSON.stringify([{ ...configured, connectionId: crypto.randomUUID() }])
  expect(await result(await post())).toMatchObject({ status: 'skipped', reason: 'untracked' })
  process.env[envKey] = JSON.stringify([configured])
  await db.update(squads).set({ githubAuthorFilter: true }).where(eq(squads.id, squadId))
  expect(await result(await post())).toMatchObject({ status: 'skipped', reason: 'untracked' })
  await db.update(squads).set({ githubAuthorFilter: false }).where(eq(squads.id, squadId))
  await git('remote', 'set-url', '--push', 'origin', 'https://github.com/other/checkout.git')
  expect(await result(await post())).toMatchObject({ status: 'skipped', reason: 'needs-owner' })
  await git('remote', 'set-url', '--push', 'origin', 'https://github.com/ficushq/ficus.git')
  await git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--allow-empty',
    '-m',
    'moved base'
  )
  expect(await result(await post())).toMatchObject({ status: 'skipped', reason: 'needs-owner' })
  expect(await bindings()).toHaveLength(0)
  expect(await worktrees()).toEqual([])
})

async function prepareDelivery(delivery?: number) {
  const id = (await result(await post())).repair!.id
  const run = (await execution.getFlow(id))!
  const implemented = advanceWorkflowRun(run.state, {
    action: 'complete',
    expectedVersion: 0,
    attemptId: 1,
    outcome: 'completed',
    evidence: 'Committed a repair in the fixture.',
  })
  const reviewed = advanceWorkflowRun(implemented, {
    action: 'complete',
    expectedVersion: 1,
    attemptId: 2,
    outcome: 'approved',
    evidence: 'Reviewed the repair in the fixture.',
  })
  await db
    .update(workStreamFlowRuns)
    .set({ state: reviewed, version: 2 })
    .where(eq(workStreamFlowRuns.workStreamId, id))
  const [stream] = await db.select().from(workStreams).where(eq(workStreams.id, id))
  await db
    .update(workStreams)
    .set({
      status: 'active',
      agentIds: [reviewerId],
      autoCleanupWorktree: false,
      metadata: {
        ...(stream!.metadata as object),
        codeHost: {
          integration: 'github',
          repository: sample.repository,
          connectionId: connection.id,
          ...(delivery ? { changeRequest: { number: delivery } } : {}),
        },
      },
    })
    .where(eq(workStreams.id, id))
  const finish = () => execution.finishFlow(id, 2, { type: 'agent', agentId: reviewerId, squadId })
  return { id, finish }
}

test('a reviewed repair cannot claim the original bot PR as its delivery', async () => {
  const { finish } = await prepareDelivery(1243)
  await expect(finish()).rejects.toThrow(
    'requires its own reviewed GitHub pull request, not the original bot pull request'
  )
})

test.each(['explicit', 'inferred'] as const)(
  'managed %s delivery rejects matching-name forks, wrong base IDs and missing identity',
  async (binding) => {
    const number = 1344
    const { id, finish } = await prepareDelivery(binding === 'explicit' ? number : undefined)
    const worktree = join(root, 'worktrees', id)
    await exec([
      'git',
      '-C',
      worktree,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '--allow-empty',
      '-m',
      'repair',
    ])
    const sha = (await exec(['git', '-C', worktree, 'rev-parse', 'HEAD'])).trim()
    const repository = { id: sample.repositoryId, full_name: 'FicusHQ/Ficus' }
    const branch = `work/${id}`
    const base = { ref: 'main', repo: repository }
    const head = { ref: branch, sha, repo: repository }
    const path = `/repos/${sample.repository}/pulls/${number}`
    const listPath = `/repos/${sample.repository}/pulls?head=${encodeURIComponent(`ficushq:${branch}`)}&state=all`
    fixture.answers.set(listPath, [{ number, base, head, state: 'closed', merged_at: '2026-12-01T00:00:00Z' }])
    const pr = { number, base, head, state: 'closed', merged: true }
    for (const change of [
      { ...pr, head: { ...head, repo: { id: 77, full_name: 'another/ficus' } } },
      { ...pr, base: { ...base, repo: { id: 77, full_name: repository.full_name } } },
      { ...pr, head: { ...head, repo: null } },
    ]) {
      fixture.answers.set(path, change)
      await expect(finish()).rejects.toThrow('must use its managed branch and base in the verified GitHub repository')
    }
    if (binding === 'inferred') {
      const [stream] = await db.select().from(workStreams).where(eq(workStreams.id, id))
      expect(Reflect.get(stream!.metadata as object, 'codeHost')).not.toHaveProperty('changeRequest')
    }
    // Even an editable alternate connection cannot redirect the actual provider read.
    const [ready] = await db.select().from(workStreams).where(eq(workStreams.id, id))
    const metadata = ready!.metadata as { codeHost: Record<string, unknown> }
    await db
      .update(workStreams)
      .set({
        metadata: {
          ...metadata,
          codeHost: { ...metadata.codeHost, connectionId: crypto.randomUUID() },
        },
      })
      .where(eq(workStreams.id, id))
    fixture.answers.set(path, pr)
    expect(await finish()).toMatchObject({ status: 'done' })
  }
)

test('a queued refresh is visible on the stream and in the next engineer and reviewer assignments', async () => {
  const id = (await result(await post())).repair!.id
  const originalHead = fixture.report.headSha
  const refreshedHead = 'c'.repeat(40)
  const refreshedBase = 'd'.repeat(40)
  fixture = blockerFixture(1243, refreshedHead, refreshedBase)
  fixture.review.user.id = 123
  expect(await result(await post())).toMatchObject({ status: 'refreshed' })
  const response = await app.request(`/api/workstreams/${id}`, { headers: authHeaders(reviewerToken) })
  expect(await response.json()).toMatchObject({
    status: 'queued',
    dependabotRepair: { headSha: refreshedHead, baseSha: refreshedBase },
    metadata: { git: { baseCommit: base } },
  })
  expect((await execution.getFlow(id))!.attemptAgents).toEqual({})
  // Simulate admission and persist real assignments without delivering the inbox or running a model.
  await db.update(workStreams).set({ status: 'active' }).where(eq(workStreams.id, id))
  async function dispatch(attemptId: number) {
    const run = (await execution.getFlow(id))!
    await db.transaction(async (tx) => {
      const [stream] = await tx.select().from(workStreams).where(eq(workStreams.id, id))
      await execution.dispatchFlow(tx, stream!, run, [])
    })
    const [assignment] = await db
      .select()
      .from(inbox)
      .where(eq(inbox.idempotencyKey, `flow:${id}:${attemptId}`))
    expect(assignment?.content).toContain(refreshedHead)
    expect(assignment?.content).toContain(refreshedBase)
    expect(assignment?.content).not.toContain(originalHead)
    return assignment!.recipientId
  }
  const engineer = await dispatch(1)
  const run = (await execution.getFlow(id))!
  const reviewed = advanceWorkflowRun(run.state, {
    action: 'complete',
    expectedVersion: 0,
    attemptId: 1,
    outcome: 'completed',
    evidence: 'Committed the repair in the fixture.',
  })
  await db
    .update(workStreamFlowRuns)
    .set({ state: reviewed, version: 1 })
    .where(eq(workStreamFlowRuns.workStreamId, id))
  expect(await dispatch(2)).not.toBe(engineer)
})
