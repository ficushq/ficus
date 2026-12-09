import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { eq } from 'drizzle-orm'
import { db, squads, workStreamReviewChanges, workStreams, workStreamWaits } from '../../db'
import { identityMiddleware } from '../../middleware/identity'
import { authHeaders, cleanupTestRbac, createTestAdmin, createTestUser, type TestUser } from '../../test-utils/rbac'
import { flowWaitReference } from '../workflows/wait-policy'
import type { RepositoryExec } from './repository-setup'
import {
  ensureReviewChanges,
  readReviewChanges,
  readReviewChangesBrief,
  setReviewChangesRuntimeForTests,
} from './review-changes-store'
import { closeOpenWaits } from './waits'

/**
 * The stored Changes snapshot of a review: one per review wait, written only by Core, refreshed while
 * the review is open and frozen once it closes. Real git stands in for the squad runtime.
 */

const prefix = `review-changes-${randomUUID()}`
let squadId: string
let root: string
let repository: string
let calls = 0
let restore: () => void
let admin: TestUser
let stranger: TestUser

const exec: RepositoryExec = async (args) => {
  calls++
  const child = Bun.spawn(args, {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  })
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (code !== 0) throw new Error(err)
  return out
}
const git = (...args: string[]) =>
  exec(['git', '-C', repository, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args]).then((out) =>
    out.trim()
  )
async function commit(file: string) {
  await git('checkout', '-q', 'work/s')
  await writeFile(join(repository, file), `${file}\n`)
  await git('add', file)
  await git('commit', '-qm', file)
  const sha = await git('rev-parse', 'HEAD')
  await git('checkout', '-q', 'main')
  return sha
}

beforeAll(async () => {
  const [squad] = await db.insert(squads).values({ name: prefix, purpose: 'Review changes fixtures' }).returning()
  squadId = squad!.id
  admin = await createTestAdmin({ prefix, canonicalAdmin: true })
  stranger = await createTestUser({ prefix })
})
afterAll(async () => {
  await db.delete(workStreams).where(eq(workStreams.squadId, squadId))
  await db.delete(squads).where(eq(squads.id, squadId))
  await cleanupTestRbac(prefix)
})
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ficus-review-store-')))
  repository = join(root, 'repo')
  await exec(['git', 'init', '-q', '-b', 'main', repository])
  await writeFile(join(repository, 'a'), 'a\n')
  await git('add', 'a')
  await git('commit', '-qm', 'a')
  await git('branch', 'work/s')
  restore = setReviewChangesRuntimeForTests({ repositoryExec: async () => ({ exec, workspace: root }) })
})
afterEach(async () => {
  restore()
  await rm(root, { recursive: true, force: true })
})

async function stream(git: Record<string, unknown> | null = { repository, branch: 'work/s', baseBranch: 'main' }) {
  const [row] = await db
    .insert(workStreams)
    .values({ squadId, title: prefix, status: 'active', metadata: git ? { git } : {} })
    .returning()
  return row!.id
}
async function wait(id: string, values: Partial<typeof workStreamWaits.$inferInsert> = {}) {
  const [row] = await db
    .insert(workStreamWaits)
    .values({ workStreamId: id, type: 'review', ...values })
    .returning()
  return row!.id
}

test('each kind of review gets a snapshot: a review wait, a gate and the delivery approval', async () => {
  const head = await commit('b')
  for (const kind of ['review', 'gate', 'delivery'] as const) {
    const id = await stream()
    const waitId =
      kind === 'review'
        ? await wait(id)
        : kind === 'gate'
          ? await wait(id, {
              type: 'manual',
              resolutionHandler: 'workflow',
              flowAttemptId: 3,
              referenceId: flowWaitReference(id, 'human', 3),
            })
          : await wait(id, {
              type: 'manual',
              resolutionHandler: 'workflow',
              referenceId: flowWaitReference(id, 'delivery', 0),
            })
    await ensureReviewChanges(id)
    expect(await readReviewChanges(id, waitId)).toMatchObject({
      status: 'ready',
      head: { commit: head, branch: 'work/s' },
      base: { branch: 'main', source: 'merge-base' },
      totals: { files: 1, additions: 1, deletions: 0 },
      open: true,
    })
    // The summary-only read reports the same head, base branch and totals.
    expect(await readReviewChangesBrief(waitId)).toEqual({
      headCommit: head,
      baseBranch: 'main',
      totals: { files: 1, additions: 1, deletions: 0 },
    })
  }
  expect(await readReviewChangesBrief(randomUUID())).toBeNull()
  expect(await readReviewChangesBrief('not-a-wait')).toBeNull()
})

test('an ordinary manual hold, a stream without a repository and a foreign wait get no snapshot', async () => {
  const id = await stream()
  const hold = await wait(id, { type: 'manual' })
  await ensureReviewChanges(id)
  expect(await readReviewChanges(id, hold)).toBeNull()
  const bare = await stream(null)
  const review = await wait(bare)
  await ensureReviewChanges(bare)
  expect(await readReviewChanges(bare, review)).toBeNull()
  expect(await readReviewChanges(bare, hold)).toBeNull()
  expect(await readReviewChanges(id, 'not-a-uuid')).toBeNull()
})

test('a moved head replaces the snapshot and says what it was; a closed review is frozen', async () => {
  const first = await commit('b')
  const id = await stream()
  const waitId = await wait(id)
  await ensureReviewChanges(id)
  // An unchanged head is checked, not recomputed.
  await ensureReviewChanges(id)
  expect(await readReviewChanges(id, waitId)).toMatchObject({ revision: 0, head: { commit: first } })
  const second = await commit('c')
  await ensureReviewChanges(id)
  const updated = await readReviewChanges(id, waitId)
  expect(updated).toMatchObject({ revision: 1, head: { commit: second }, previousHeadCommit: first })
  expect(updated!.files!.map((file) => file.path)).toEqual(['b', 'c'])
  await closeOpenWaits(db, { waitId }, 'approved')
  await commit('d')
  await ensureReviewChanges(id)
  await ensureReviewChanges(id, { waitId, force: true })
  expect(await readReviewChanges(id, waitId)).toMatchObject({ revision: 1, head: { commit: second }, open: false })
})

test('a runtime that cannot be reached leaves a reason, and a later computation replaces it', async () => {
  await commit('b')
  const id = await stream()
  const waitId = await wait(id)
  restore()
  restore = setReviewChangesRuntimeForTests({
    repositoryExec: async () => {
      throw new Error('box asleep')
    },
  })
  await ensureReviewChanges(id)
  const unavailable = await readReviewChanges(id, waitId)
  expect(unavailable).toMatchObject({ status: 'unavailable', reason: 'runtime-unavailable' })
  expect(unavailable!.message).toContain("squad's runtime could not be reached")
  restore()
  restore = setReviewChangesRuntimeForTests({ repositoryExec: async () => ({ exec, workspace: root }) })
  await ensureReviewChanges(id, { force: true })
  expect(await readReviewChanges(id, waitId)).toMatchObject({ status: 'ready', totals: { files: 1 } })
})

test('the read route needs workstreams:read, answers null for a non-review wait and never waits for the runtime', async () => {
  const { workStreamsRouter } = await import('../../routes/work-streams')
  const app = new Hono().use('*', identityMiddleware).route('/api/workstreams', workStreamsRouter)
  await commit('b')
  const id = await stream()
  const waitId = await wait(id)
  const hold = await wait(id, { type: 'manual' })
  const path = `/api/workstreams/${id}/reviews/${waitId}/changes`
  expect((await app.request(path, { headers: authHeaders(stranger.token) })).status).toBe(403)
  calls = 0
  const pending = await app.request(path, { headers: authHeaders(admin.token) })
  expect(pending.status).toBe(200)
  // Nothing was computed yet, so the answer is pending at once; the computation runs in the background.
  expect(await pending.json()).toMatchObject({ waitId, status: 'pending', open: true })
  const other = await app.request(`/api/workstreams/${id}/reviews/${hold}/changes`, {
    headers: authHeaders(admin.token),
  })
  expect(await other.json()).toBeNull()
  // The refresh route recomputes now and returns the result.
  const refreshed = await app.request(`${path}/refresh`, { method: 'POST', headers: authHeaders(admin.token) })
  expect(await refreshed.json()).toMatchObject({ status: 'ready' })
  const [row] = await db.select().from(workStreamReviewChanges).where(eq(workStreamReviewChanges.waitId, waitId))
  expect(row?.status).toBe('ready')
})
