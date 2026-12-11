import { beforeEach, afterEach, describe, expect, test, spyOn } from 'bun:test'
import { mkdtemp, mkdir, realpath, rm, writeFile, symlink, rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { createWorkflowRun, resolveWorkflow, workflowPresetSchema } from '@ficus/shared'
import {
  agents,
  agentTypes,
  db,
  squads,
  workStreamFlowRuns,
  workStreams,
  workStreamWorktrees,
  worktreeCleanupJobs,
} from '../../db'
import { InboxMessage } from '../../entities/InboxMessage'
import { WorkStream } from '../../entities/WorkStream'
import { prepareRepository, type WorktreeOwnership } from './repository-setup'
import { claimWorktreeCleanup } from './worktree-cleanup-store'
import * as reconciler from './worktree-cleanup-reconciler'
import { verifyWorktreeCleanupDelivery, WorktreeDeliveryUnprovenError } from './worktree-cleanup-delivery'
import { cleanupDeliveryBinding } from './worktree-cleanup-store'
import { CLEANUP_REASON, codeHostDidNotAnswer, RECOVERY_STOPPED } from './worktree-cleanup-reasons'
import { CodeHostingRegistry, type CodeHostingAdapter } from '../integrations/code-hosting/registry'
let root: string, squadId: string, streamId: string, head: string
let ownership: WorktreeOwnership
let metadata: Record<string, unknown>
const exec = async (args: string[]) => {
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
  if (code !== 0) throw new Error(`Child ${code}: ${err || out}`)
  return out
}
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ficus-cleanup-reconcile-')))
  const repo = join(root, 'repo')
  await mkdir(repo)
  await exec(['git', 'init', '-b', 'main', repo])
  await writeFile(join(repo, 'README'), 'delivered\n')
  await exec(['git', '-C', repo, 'add', '.'])
  await exec([
    'git',
    '-C',
    repo,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-m',
    'initial',
  ])
  await exec(['git', '-C', repo, 'remote', 'add', 'origin', 'git@github.com:example/repo.git'])
  head = (await exec(['git', '-C', repo, 'rev-parse', 'HEAD'])).trim()
  metadata = await prepareRepository(
    exec,
    root,
    { repository: repo, baseBranch: 'main', baseSource: 'local', branch: 'feature' },
    'owned',
    {},
    (value) => {
      ownership = value
    }
  )
  const [squad] = await db.insert(squads).values({ name: 'cleanup-reconcile-fixture', purpose: 'test' }).returning()
  squadId = squad.id
  const [stream] = await db
    .insert(workStreams)
    .values({ squadId, title: 'delivered', status: 'done', autoCleanupWorktree: true, metadata })
    .returning()
  streamId = stream.id
  await db.insert(workStreamWorktrees).values({ squadId, workStreamId: streamId, ownership })
  await db
    .insert(worktreeCleanupJobs)
    .values({ workStreamId: streamId, deliveredHead: head, deliveryMetadata: metadata })
})
afterEach(async () => {
  await db.delete(workStreams).where(eq(workStreams.squadId, squadId))
  await db.delete(squads).where(eq(squads.id, squadId))
  await rm(root, { recursive: true, force: true })
})
const job = async () =>
  (await db.select().from(worktreeCleanupJobs).where(eq(worktreeCleanupJobs.workStreamId, streamId)))[0]!
const deps = () => ({ execForSquad: async () => exec, verify: async () => head, notify: async () => {} })
const processJob = async (overrides = {}) => {
  expect(reconciler.processWorktreeCleanup).toBeDefined()
  return reconciler.processWorktreeCleanup(streamId, { ...deps(), ...overrides })
}

test('reconciles a durable intent into actual removal without changing delivered status or provenance', async () => {
  await processJob()
  expect((await job()).status).toBe('succeeded')
  expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(false)
  expect((await WorkStream.mustFind(streamId)).toJson()).toMatchObject({ status: 'done', metadata })
  await processJob()
  expect((await job()).status).toBe('succeeded')
})

test.skipIf(process.platform !== 'linux')(
  'external absolute and workspace-relative evidence survives successful synthetic cleanup',
  async () => {
    await mkdir(join(root, 'docs'))
    await writeFile(join(root, 'docs/baseline-workload.json'), '{"synthetic":true}')
    const files = [join(root, 'docs/baseline-workload.json'), 'docs/baseline-workload.json']
    await db.update(workStreams).set({ files }).where(eq(workStreams.id, streamId))
    await processJob()
    expect((await job()).status).toBe('succeeded')
    expect(await Bun.file(join(root, 'docs/baseline-workload.json')).text()).toBe('{"synthetic":true}')
    expect((await WorkStream.mustFind(streamId)).toJson()).toMatchObject({ status: 'done', metadata, files })
    expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(false)
  }
)

for (const deletionRoot of ['worktree', 'gitDirectory'] as const) {
  for (const stage of ['observation', 'entry', 'final'] as const) {
    test.skipIf(process.platform !== 'linux')(
      `${deletionRoot} nested mount at evidence ${stage} retains attachments before destructive dispatch`,
      async () => {
        const docs = join(root, 'docs')
        await mkdir(docs)
        const file = join(docs, 'review.json')
        await writeFile(file, 'external evidence')
        const files = [file]
        await (await WorkStream.mustFind(streamId)).update({ files })
        const target = join(ownership[deletionRoot], deletionRoot === 'worktree' ? 'node_modules' : 'logs')
        await mkdir(target, { recursive: true })
        await writeFile(join(ownership.commonDirectory, 'info/exclude'), 'node_modules/\n')
        const cleanTable = '1 0 0:1 / / rw - overlay overlay rw'
        const mountedTable = `${cleanTable}\n2 1 0:1 ${docs} ${target} rw - overlay overlay rw`
        const mountAdded = join(root, 'mount-added')
        const dispatched = join(root, 'destructive-dispatch')
        const bin = join(root, 'git-bin')
        await mkdir(bin)
        const git = Bun.which('git')!
        await writeFile(
          join(bin, 'git'),
          `#!/bin/sh
case " $* " in
  *" for-each-ref "*) printf mounted > "$FIXTURE_MOUNT_ADDED" ;;
esac
exec "${git}" "$@"
`,
          { mode: 0o755 }
        )
        // Substitute observation data, never mount anything. The final-stage
        // table changes only after real Git safety checks reach for-each-ref.
        const mountExec = (args: string[]) => {
          const modified = [...args]
          const table =
            stage === 'final'
              ? `(fs.existsSync(${JSON.stringify(mountAdded)}) ? ${JSON.stringify(mountedTable)} : ${JSON.stringify(cleanTable)})`
              : JSON.stringify(stage === 'observation' || args[5] === 'remove' ? mountedTable : cleanTable)
          modified[2] = modified[2]!
            .replace("fs.readFileSync('/proc/self/mountinfo', 'utf8')", table)
            .replace(
              "git(o.repository, 'worktree', 'remove', '--', o.worktree);",
              `fs.writeFileSync(${JSON.stringify(dispatched)}, 'reached'); fail('Test blocked destructive dispatch');`
            )
          return exec(['env', `PATH=${bin}:${process.env.PATH}`, `FIXTURE_MOUNT_ADDED=${mountAdded}`, ...modified])
        }
        await processJob({ execForSquad: async () => mountExec })
        expect(await job()).toMatchObject({ status: 'deferred', operationId: null })
        if (stage !== 'observation')
          expect((await job()).reason).toBe('Deletion root contains a mounted path; retain for inspection')
        if (stage === 'final') expect(await Bun.file(mountAdded).exists()).toBe(true)
        expect(await Bun.file(dispatched).exists()).toBe(false)
        expect((await WorkStream.mustFind(streamId)).toJson()).toMatchObject({ status: 'done', metadata, files })
        expect(await Bun.file(file).text()).toBe('external evidence')
        expect(await Bun.file(join(ownership.worktree, 'README')).text()).toBe('delivered\n')
      }
    )
  }
}

for (const change of ['add', 'replace', 'remove'] as const) {
  test.skipIf(process.platform !== 'linux')(
    `evidence list ${change} before claim cannot authorize stale deletion`,
    async () => {
      const file = join(root, 'review.json')
      await writeFile(file, 'external')
      if (change !== 'add') await (await WorkStream.mustFind(streamId)).update({ files: [file] })
      let changed = false
      const mutate = async () => {
        changed = true
        await (
          await WorkStream.mustFind(streamId)
        ).update({ files: change === 'remove' ? [] : ['worktrees/owned/README'] })
      }
      await processJob({
        verify: async () => {
          if (change === 'add') await mutate()
          return head
        },
        execForSquad: async () => async (args: string[]) => {
          const result = await exec(args)
          if (args[5] === 'evidence') await mutate()
          return result
        },
      })
      expect(changed).toBe(true)
      expect(await job()).toMatchObject({ status: 'deferred', operationId: null })
      expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(true)
      expect(await Bun.file(file).text()).toBe('external')
    }
  )
}

for (const alias of [false, true]) {
  test(`in-tree evidence${alias ? ' via a symlink' : ''} is retained with every attachment record intact`, async () => {
    const file = join(ownership.worktree, 'README')
    if (alias) await symlink(ownership.worktree, join(root, 'alias'))
    const files = [alias ? 'alias/README' : file]
    await (await WorkStream.mustFind(streamId)).update({ files })
    await processJob()
    expect(await job()).toMatchObject({ status: 'deferred', operationId: null })
    expect((await WorkStream.mustFind(streamId)).files).toEqual(files)
    expect(await Bun.file(file).text()).toBe('delivered\n')
  })
}

test.skipIf(process.platform !== 'linux')(
  'claimed evidence is durable, cannot be mutated, and survives exact-operation receipt recovery',
  async () => {
    const file = join(root, 'review.json')
    await writeFile(file, 'external')
    await (await WorkStream.mustFind(streamId)).update({ files: [file] })
    let dispatched = false
    await processJob({
      execForSquad: async () => async (args: string[]) => {
        if (args[5] === 'remove') {
          dispatched = true
          expect((await job()).removalInput).toHaveProperty('evidence.files', [file])
          await expect((await WorkStream.mustFind(streamId)).update({ files: ['changed'] })).rejects.toThrow(
            /cleanup|removal/i
          )
          await exec(args)
          throw Error('lost response')
        }
        return exec(args)
      },
    })
    expect(dispatched).toBe(true)
    const claimed = await job()
    expect(claimed.status).toBe('removing')
    await processJob()
    expect(await job()).toMatchObject({ status: 'succeeded', operationId: claimed.operationId })
    expect((await WorkStream.mustFind(streamId)).toJson()).toMatchObject({ status: 'done', metadata, files: [file] })
    expect(await Bun.file(file).text()).toBe('external')
  }
)

test('lost remote response remains fenced and restart recovers the immutable receipt', async () => {
  let lostResponses = 0
  await processJob({
    execForSquad: async () => async (args: string[]) => {
      const result = await exec(args)
      if (args[3] === 'ficus-worktree-cleanup') {
        lostResponses++
        throw new Error('lost response')
      }
      return result
    },
  })
  expect(lostResponses).toBe(1)
  const uncertain = await job()
  expect(uncertain.status).toBe('removing')
  expect(uncertain.operationId).not.toBeNull()
  expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(false)
  await expect((await WorkStream.mustFind(streamId)).reopen()).rejects.toThrow(/cleanup|removal/i)
  await processJob()
  expect(await job()).toMatchObject({ status: 'succeeded', operationId: uncertain.operationId })
})

test('restart seals a persisted claim after a crash before dispatch without deleting the tree', async () => {
  const input = await claimWorktreeCleanup(streamId, {
    generation: (await job()).generation,
    ownership,
    head,
    metadata,
  })
  expect(input).not.toBeNull()
  await processJob()
  expect(await job()).toMatchObject({ status: 'retained', operationId: input!.operationId })
  expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(true)
})

test.skipIf(process.platform !== 'linux')(
  'an interrupted active operation is never taken over while a process holds it, then settles from proof',
  async () => {
    const input = await claimWorktreeCleanup(streamId, {
      generation: (await job()).generation,
      ownership,
      head,
      metadata,
    })
    await mkdir(join(ownership.commonDirectory, 'tau-worktree-cleanup', input!.operationId), { recursive: true })
    const holder = Bun.spawn(['sh', '-c', 'sleep 60; true', 'holder', input!.operationId])
    try {
      await processJob()
      expect((await job()).status).toBe('removing')
    } finally {
      holder.kill()
      await holder.exited
    }
    await processJob()
    // The runner never reached Git: the intact, registered tree is retained, not removed.
    expect(await job()).toMatchObject({ status: 'retained', operationId: input!.operationId })
    expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(true)
  }
)

test('opt-out and unavailable delivery preserve the directory without dispatch', async () => {
  await db.update(workStreams).set({ autoCleanupWorktree: false }).where(eq(workStreams.id, streamId))
  await processJob({
    execForSquad: async () => {
      throw new Error('must not contact runtime')
    },
  })
  expect((await job()).status).toBe('skipped')
  expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(true)
})

test('transient delivery errors back off without changing done or acquiring a removal fence', async () => {
  await processJob({
    verify: async () => {
      throw new Error('provider unavailable')
    },
  })
  expect(await job()).toMatchObject({ status: 'deferred', operationId: null })
  expect((await WorkStream.mustFind(streamId)).status).toBe('done')
  expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(true)
})

test('public detail reports cleanup status without exposing private operation inputs', async () => {
  await processJob()
  const json = (await WorkStream.mustFind(streamId)).toJson()
  expect(json).toHaveProperty('worktreeCleanup.status', 'succeeded')
  expect(json.worktreeCleanup).not.toHaveProperty('removalInput')
})

test('explicit opt-in after delivery revives a skipped intent without sweeping other streams', async () => {
  await db.update(worktreeCleanupJobs).set({ status: 'skipped' }).where(eq(worktreeCleanupJobs.workStreamId, streamId))
  const stream = await WorkStream.mustFind(streamId)
  await stream.update({ autoCleanupWorktree: true })
  expect((await job()).status).toBe('pending')
})

test('terminal partial failures converge to blocked without releasing their operation fence', async () => {
  const { createHash } = await import('node:crypto')
  const input = (await claimWorktreeCleanup(streamId, {
    generation: (await job()).generation,
    ownership,
    head,
    metadata,
  }))!
  const active = join(ownership.commonDirectory, 'tau-worktree-cleanup', input.operationId)
  await mkdir(active, { recursive: true })
  const serialized = JSON.stringify({
    head,
    operationId: input.operationId,
    ownership: Object.fromEntries(Object.entries(ownership).sort(([a], [b]) => a.localeCompare(b))),
  })
  await writeFile(
    join(active, 'receipt.json'),
    JSON.stringify({
      status: 'failed',
      reason: 'Partial removal requires inspection',
      operationId: input.operationId,
      digest: createHash('sha256').update(serialized).digest('hex'),
    })
  )
  await rename(ownership.worktree, ownership.worktree + '-original')
  await mkdir(ownership.worktree)
  await writeFile(join(ownership.worktree, 'residual'), 'keep')
  for (let i = 0; i < 6; i++) await processJob()
  expect(await job()).toMatchObject({
    status: 'error',
    operationId: input.operationId,
    attempts: 5,
    reason: expect.stringContaining('Automatic reconciliation stopped:'),
  })
  expect(await Bun.file(join(ownership.worktree, 'residual')).text()).toBe('keep')
  expect((await job()).nextAttemptAt.getTime() - Date.now()).toBeGreaterThan(239_000)
  expect(reconciler.cleanupRetryDelay(100)).toBe(3_600_000)
  await expect((await WorkStream.mustFind(streamId)).update({ autoCleanupWorktree: false })).rejects.toThrow(
    /cleanup|removal/i
  )
})

for (const key of ['worktree', 'repository']) {
  test(`registered ${key} symlink alias blocks cleanup while unrelated canonical bindings do not`, async () => {
    const alias = join(root, 'alias')
    await symlink(ownership.worktree, alias)
    const [other] = await db
      .insert(workStreams)
      .values({ squadId, title: 'registered alias', metadata: { git: { [key]: alias } } })
      .returning()
    await processJob()
    expect((await job()).status).toBe('deferred')
    expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(true)
    await db
      .update(workStreams)
      .set({ metadata: { git: { worktree: join(root, 'unrelated') } } })
      .where(eq(workStreams.id, other.id))
    await processJob()
    expect((await job()).status).toBe('succeeded')
  })
}

test('metadata-only alias binding updates cannot race an already claimed removal', async () => {
  const ensure = await import('../sandbox/ensure')
  const factory = await import('../sandbox/factory')
  const alias = join(root, 'alias')
  await symlink(ownership.worktree, alias)
  const [other] = await db.insert(workStreams).values({ squadId, title: 'new alias binding' }).returning()
  await claimWorktreeCleanup(streamId, { generation: (await job()).generation, ownership, head, metadata })
  const ensureSpy = spyOn(ensure, 'ensureSquadSandbox').mockResolvedValue(root)
  const managerSpy = spyOn(factory, 'getSandboxManager').mockReturnValue({
    exec: async (_id: string, args: string[]) => exec(args),
  } as any)
  try {
    await expect(
      (await WorkStream.mustFind(other.id)).update({ metadata: { git: { worktree: alias } } })
    ).rejects.toThrow(/cleanup|attachment|worktree/i)
    expect((await WorkStream.mustFind(other.id)).metadata).toEqual({})
  } finally {
    ensureSpy.mockRestore()
    managerSpy.mockRestore()
  }
})

test('redelivery re-arms a skipped intent with fresh proof and preserves same-transition idempotence', async () => {
  const stream = await WorkStream.mustFind(streamId)
  await stream.reopen()
  await processJob()
  expect((await job()).status).toBe('skipped')
  const newHead = 'b'.repeat(40)
  await stream.update(
    {
      status: 'done',
      metadata: { ...metadata, git: { ...(metadata.git as Record<string, unknown>), baseBranch: 'release' } },
    },
    { flowCompletion: { version: 0, metadataHash: 'fixture', deliveredHead: newHead } }
  )
  const refreshed = await job()
  expect(refreshed.deliveryMetadata).toMatchObject({ git: { baseBranch: 'release' } })
  expect(refreshed).toMatchObject({ status: 'pending', deliveredHead: newHead, attempts: 0, operationId: null })
  await stream.update({ status: 'done' })
  expect(await job()).toEqual(refreshed)
})

test('a stale disabled snapshot cannot skip a successfully committed opt-in', async () => {
  await db.update(workStreams).set({ autoCleanupWorktree: false }).where(eq(workStreams.id, streamId))
  const original = WorkStream.find.bind(WorkStream)
  let enabled = false
  const find = spyOn(WorkStream, 'find').mockImplementation(async (id) => {
    const snapshot = await original(id)
    if (id === streamId && !enabled) {
      enabled = true
      await (await original(streamId))!.update({ autoCleanupWorktree: true })
    }
    return snapshot
  })
  try {
    await processJob()
  } finally {
    find.mockRestore()
  }
  expect((await WorkStream.mustFind(streamId)).autoCleanupWorktree).toBe(true)
  expect((await job()).status).toBe('pending')
  await processJob()
  expect((await job()).status).toBe('succeeded')
})

test('a stale prior-delivery failure cannot overwrite the new delivery generation', async () => {
  const newHead = 'c'.repeat(40)
  await processJob({
    verify: async () => {
      const stream = await WorkStream.mustFind(streamId)
      await stream.reopen()
      await stream.update(
        { status: 'done' },
        { flowCompletion: { version: 0, metadataHash: 'fixture', deliveredHead: newHead } }
      )
      throw Error('old delivery verification failed')
    },
  })
  expect(await job()).toMatchObject({ status: 'pending', deliveredHead: newHead, attempts: 0 })
})

test('stale verification cannot claim or defer a newer delivery generation', async () => {
  const newHead = 'd'.repeat(40)
  await processJob({
    verify: async () => {
      const stream = await WorkStream.mustFind(streamId)
      await stream.reopen()
      await stream.update(
        { status: 'done' },
        { flowCompletion: { version: 0, metadataHash: 'fixture', deliveredHead: newHead } }
      )
      return { head, metadata }
    },
  })
  expect(await job()).toMatchObject({ status: 'pending', deliveredHead: newHead, attempts: 0, operationId: null })
  expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(true)
})

test('new delivery intent never resets removing, uncertain, or succeeded resources', async () => {
  const { enqueueWorktreeCleanup } = await import('./worktree-cleanup-store')
  for (const state of [
    { status: 'removing' as const, operationId: null },
    { status: 'removing' as const, operationId: crypto.randomUUID() },
    { status: 'error' as const, operationId: crypto.randomUUID() },
    { status: 'succeeded' as const, operationId: crypto.randomUUID() },
    { status: 'retained' as const, operationId: crypto.randomUUID() },
  ]) {
    await db.update(worktreeCleanupJobs).set(state).where(eq(worktreeCleanupJobs.workStreamId, streamId))
    const before = await job()
    await db.transaction((tx) => enqueueWorktreeCleanup(tx, streamId, metadata, 'e'.repeat(40)))
    expect(await job()).toEqual(before)
  }
})

test('binding mismatches defer before provider or sandbox calls and report recovery commands', async () => {
  await db
    .update(workStreams)
    .set({ metadata: { ...metadata, git: { ...(metadata.git as object), worktree: '/manual' } } })
    .where(eq(workStreams.id, streamId))
  let calls = 0
  await processJob({
    execForSquad: async () => {
      calls++
      throw Error('must not start runtime')
    },
  })
  expect(calls).toBe(0)
  expect(await job()).toMatchObject({ status: 'deferred', operationId: null })
  expect((await job()).reason).toContain('cleanup inspect')
})

test('a delivery refusal persists its sanitized reason and keeps the worktree; unexpected errors stay generic', async () => {
  const notified: string[] = []
  await processJob({
    verify: async () => {
      throw new WorktreeDeliveryUnprovenError('Exact remote recovery reference is unavailable')
    },
    notify: async (id: string) => {
      notified.push(id)
    },
  })
  expect(await job()).toMatchObject({
    status: 'deferred',
    operationId: null,
    attempts: 1,
    reason:
      'Delivery is not proven: Exact remote recovery reference is unavailable. No removal was dispatched; cleanup will retry.',
  })
  expect(notified).toEqual([streamId])
  expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(true)

  // Raw errors (remote output, credentials) never reach the persisted reason.
  await db
    .update(worktreeCleanupJobs)
    .set({ nextAttemptAt: new Date(0) })
    .where(eq(worktreeCleanupJobs.workStreamId, streamId))
  await processJob({
    verify: async () => {
      throw new Error('fatal: could not read Username; token ghp_secret')
    },
  })
  const generic = await job()
  expect(generic).toMatchObject({ status: 'deferred', operationId: null, attempts: 2 })
  expect(generic.reason).toBe(
    'Delivery or runtime verification is unavailable. No removal was dispatched; cleanup will retry.'
  )
  expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(true)
})

describe('a delivery pull request pushed under another branch name', () => {
  // Finish proved the PR head commit is this stream's work and recorded the match by commit.
  const deliver = async (pullRequest: { headBranch: string; matchedBy?: 'commit' }) => {
    const delivered = {
      ...metadata,
      codeHost: { integration: 'github', repository: 'example/repo', changeRequest: { number: 42 } },
      delivery: {
        pullRequests: {
          'github:example/repo:pull_request:42': {
            state: 'merged',
            at: new Date().toISOString(),
            headSha: head,
            ...(pullRequest.matchedBy ? { matchedBy: pullRequest.matchedBy, headBranch: pullRequest.headBranch } : {}),
          },
        },
      },
    }
    await db.update(workStreams).set({ metadata: delivered }).where(eq(workStreams.id, streamId))
    await db
      .update(worktreeCleanupJobs)
      .set({ deliveryMetadata: cleanupDeliveryBinding(delivered) })
      .where(eq(worktreeCleanupJobs.workStreamId, streamId))
    const registry = new CodeHostingRegistry([
      {
        integration: 'github',
        validateRepository: () => true,
        changeRequest: async () => ({
          merged: true,
          headSha: head,
          headBranch: pullRequest.headBranch,
          baseBranch: 'main',
        }),
        recoveryHead: async () => head,
      } as unknown as CodeHostingAdapter,
    ])
    return {
      verify: (input: Parameters<typeof verifyWorktreeCleanupDelivery>[0], run: typeof exec) =>
        verifyWorktreeCleanupDelivery(input, run, registry),
    }
  }

  test('is cleaned up when the worktree is still at the delivered head', async () => {
    await processJob(await deliver({ headBranch: 'renamed', matchedBy: 'commit' }))
    expect(await job()).toMatchObject({ status: 'succeeded' })
    expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(false)
  })

  test('is retained when the stream branch moved after delivery', async () => {
    await writeFile(join(ownership.worktree, 'later'), 'after delivery\n')
    await exec(['git', '-C', ownership.worktree, 'add', 'later'])
    await exec([
      'git',
      '-C',
      ownership.worktree,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '-m',
      'later',
    ])
    await processJob(await deliver({ headBranch: 'renamed', matchedBy: 'commit' }))
    expect(await job()).toMatchObject({
      status: 'deferred',
      operationId: null,
      reason:
        'Delivery is not proven: The stream branch has moved since its commit-matched delivery. No removal was dispatched; cleanup will retry.',
    })
    expect(await Bun.file(join(ownership.worktree, 'later')).exists()).toBe(true)
  })

  test('is retained when finish recorded no commit match for it', async () => {
    await processJob(await deliver({ headBranch: 'renamed' }))
    expect(await job()).toMatchObject({ status: 'deferred', operationId: null })
    expect((await job()).reason).toContain('no commit match was recorded for this exact head')
    expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(true)
  })

  test('a delivery matched by name is cleaned up as before', async () => {
    await processJob(await deliver({ headBranch: 'feature' }))
    expect(await job()).toMatchObject({ status: 'succeeded' })
    expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(false)
  })
})

for (const status of ['done', 'canceled'] as const) {
  test(`deferred cleanup retries after a dependent becomes settled ${status}, rechecking delivery`, async () => {
    const [other] = await db
      .insert(workStreams)
      .values({ squadId, title: 'dependent', dependsOn: [streamId] })
      .returning()
    await processJob()
    const blocked = await job()
    expect(blocked).toMatchObject({ status: 'deferred', operationId: null })
    expect(blocked.nextAttemptAt.getTime()).toBeGreaterThan(Date.now())
    expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(true)
    await db.update(workStreams).set({ status }).where(eq(workStreams.id, other.id))
    await processJob({
      verify: async () => {
        throw new WorktreeDeliveryUnprovenError('Merge is not verified')
      },
    })
    expect(await job()).toMatchObject({ status: 'deferred', operationId: null })
    expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(true)
    await processJob()
    expect((await job()).status).toBe('succeeded')
    expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(false)
    expect((await WorkStream.mustFind(other.id)).dependsOn).toEqual([streamId])
    expect((await WorkStream.mustFind(streamId)).status).toBe('done')
    expect(
      (await db.select().from(workStreamWorktrees).where(eq(workStreamWorktrees.workStreamId, streamId)))[0]!.ownership
    ).toEqual(ownership)
  })
}

test('periodic reconciliation retries a due dependency deferral after settlement', async () => {
  const [other] = await db
    .insert(workStreams)
    .values({ squadId, title: 'dependent', dependsOn: [streamId] })
    .returning()
  await processJob()
  expect(await job()).toMatchObject({ status: 'deferred', operationId: null })
  const ensure = await import('../sandbox/ensure')
  const factory = await import('../sandbox/factory')
  const delivery = await import('./worktree-cleanup-delivery')
  const ensureSpy = spyOn(ensure, 'ensureSquadSandbox').mockResolvedValue(root)
  const managerSpy = spyOn(factory, 'getSandboxManager').mockReturnValue({
    exec: async (_id: string, args: string[]) => exec(args),
  } as any)
  const verifySpy = spyOn(delivery, 'verifyWorktreeCleanupDelivery').mockResolvedValue(head)
  try {
    // The worker leaves a not-yet-due deferral alone; no wall-clock sleep needed.
    await reconciler.reconcileWorktreeCleanup()
    expect(verifySpy).not.toHaveBeenCalled()
    await db.update(workStreams).set({ status: 'canceled' }).where(eq(workStreams.id, other.id))
    await db
      .update(worktreeCleanupJobs)
      .set({ nextAttemptAt: new Date(0) })
      .where(eq(worktreeCleanupJobs.workStreamId, streamId))
    await reconciler.reconcileWorktreeCleanup()
    expect(verifySpy).toHaveBeenCalledTimes(1)
    expect((await job()).status).toBe('succeeded')
    expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(false)
  } finally {
    ensureSpy.mockRestore()
    managerSpy.mockRestore()
    verifySpy.mockRestore()
  }
})

describe('a dependent wait is read before any sandbox or code-host call', () => {
  // Counts every runtime and code-host call the reconciler makes.
  const counted = () => {
    const calls = { exec: 0, verify: 0 }
    return {
      calls,
      deps: {
        execForSquad: async () => {
          calls.exec++
          return exec
        },
        verify: async () => {
          calls.verify++
          return head
        },
      },
    }
  }
  const due = () =>
    db
      .update(worktreeCleanupJobs)
      .set({ nextAttemptAt: new Date(0) })
      .where(eq(worktreeCleanupJobs.workStreamId, streamId))
  const expectDeferred = async (reason: string) => {
    const deferred = await job()
    expect(deferred).toMatchObject({ status: 'deferred', reason, attempts: 0, operationId: null })
    // The claim's own retry: one minute, not the attempt backoff.
    expect(deferred.nextAttemptAt.getTime() - Date.now()).toBeGreaterThan(50_000)
    expect(deferred.nextAttemptAt.getTime() - Date.now()).toBeLessThanOrEqual(60_000)
    expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(true)
  }
  async function unsettledFlow(workStreamId: string, unsettled: 'attempt' | 'pending-start') {
    const { definition } = workflowPresetSchema.parse(
      Bun.YAML.parse(
        await Bun.file(new URL('../../../../../config/workflows/solo-coding.yaml', import.meta.url)).text()
      )
    )
    const state = createWorkflowRun(definition)
    if (unsettled === 'pending-start') {
      state.attempts[0]!.status = 'canceled'
      state.activeAttemptId = null
      state.pendingStarts = [{ stepId: 'implement' }]
    }
    await db.insert(workStreamFlowRuns).values({
      workStreamId,
      createRequestId: crypto.randomUUID(),
      createRequestHash: 'a'.repeat(64),
      source: resolveWorkflow({ kind: 'inline', definition }),
      state,
      createdBy: 'fixture',
    })
    return state
  }

  test('a live dependent defers without contacting the runtime or code host, then cleanup claims as before', async () => {
    const [other] = await db
      .insert(workStreams)
      .values({ squadId, title: 'dependent', status: 'active', dependsOn: [streamId] })
      .returning()
    const { calls, deps: observed } = counted()
    for (let i = 0; i < 3; i++) {
      await processJob(observed)
      await expectDeferred(CLEANUP_REASON.liveDependent)
      await due()
    }
    expect(calls).toEqual({ exec: 0, verify: 0 })
    await db.update(workStreams).set({ status: 'done' }).where(eq(workStreams.id, other!.id))
    await processJob(observed)
    expect(calls.verify).toBe(1)
    expect(await job()).toMatchObject({ status: 'succeeded', attempts: 1 })
    expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(false)
  })

  for (const unsettled of ['attempt', 'pending-start'] as const) {
    test(`a done dependent with an unsettled ${unsettled} defers without contacting the runtime or code host`, async () => {
      const [other] = await db
        .insert(workStreams)
        .values({ squadId, title: 'dependent', status: 'done', dependsOn: [streamId] })
        .returning()
      const state = await unsettledFlow(other!.id, unsettled)
      const { calls, deps: observed } = counted()
      await processJob(observed)
      await expectDeferred(CLEANUP_REASON.dependentFlows)
      expect(calls).toEqual({ exec: 0, verify: 0 })
      // A live dependent is reported first, as the claim does.
      const [live] = await db
        .insert(workStreams)
        .values({ squadId, title: 'live dependent', status: 'queued', dependsOn: [streamId] })
        .returning()
      await due()
      await processJob(observed)
      await expectDeferred(CLEANUP_REASON.liveDependent)
      await db.update(workStreams).set({ status: 'canceled' }).where(eq(workStreams.id, live!.id))
      state.attempts[0]!.status = 'canceled'
      state.activeAttemptId = null
      state.pendingStarts = []
      await db.update(workStreamFlowRuns).set({ state }).where(eq(workStreamFlowRuns.workStreamId, other!.id))
      await due()
      await processJob(observed)
      expect(calls).toEqual({ exec: 2, verify: 1 })
      expect((await job()).status).toBe('succeeded')
    })
  }

  test('a dependent that appears after the early read is still caught by the claim', async () => {
    const { calls, deps: observed } = counted()
    await processJob({
      ...observed,
      verify: async () => {
        // Lands between the early read and the claim's locked check.
        await db.insert(workStreams).values({ squadId, title: 'late dependent', dependsOn: [streamId] })
        return head
      },
    })
    expect(calls.exec).toBe(1)
    await expectDeferred(CLEANUP_REASON.liveDependent)
    await due()
    await processJob(observed)
    expect(calls).toEqual({ exec: 1, verify: 0 })
    await expectDeferred(CLEANUP_REASON.liveDependent)
  })
})

test.skipIf(process.platform !== 'linux')(
  'unverified operation recovery is bounded and explicit reconciliation never dispatches a new removal',
  async () => {
    const input = (await claimWorktreeCleanup(streamId, {
      generation: (await job()).generation,
      ownership,
      head,
      metadata,
    }))!
    await mkdir(join(ownership.commonDirectory, 'tau-worktree-cleanup', input.operationId), { recursive: true })
    // A live process still carries the operation, so its missing receipt stays unresolved.
    const holder = Bun.spawn(['sh', '-c', 'sleep 60; true', 'holder', input.operationId])
    let calls = 0
    const observe = {
      execForSquad: async () => async (args: string[]) => {
        calls++
        expect(args[5]).toBe('reconcile')
        return exec(args)
      },
    }
    try {
      for (let i = 0; i < 8; i++) await processJob(observe)
      expect(await job()).toMatchObject({
        status: 'error',
        operationId: input.operationId,
        attempts: 5,
        reason: expect.stringContaining('Automatic reconciliation stopped: No terminal receipt; a live process'),
      })
      expect(calls).toBe(4)
      await expect((await WorkStream.mustFind(streamId)).update({ autoCleanupWorktree: false })).rejects.toThrow(
        /cleanup|removal/i
      )
      await reconciler.reconcileWorktreeCleanupOperation(streamId, { ...deps(), ...observe })
      expect(calls).toBe(5)
      expect(await job()).toMatchObject({ status: 'error', operationId: input.operationId })
    } finally {
      holder.kill()
      await holder.exited
    }
    // Once nothing holds it, one explicit observation seals the interruption and settles it.
    await reconciler.reconcileWorktreeCleanupOperation(streamId, { ...deps(), ...observe })
    expect(calls).toBe(6)
    expect(await job()).toMatchObject({ status: 'retained', operationId: input.operationId })
    expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(true)
  }
)

test.skipIf(process.platform !== 'linux')(
  'a blocked partial removal with only regenerable leftovers is finished by explicit reconciliation',
  async () => {
    const input = (await claimWorktreeCleanup(streamId, {
      generation: (await job()).generation,
      ownership,
      head,
      metadata,
    }))!
    await writeFile(join(ownership.commonDirectory, 'info/exclude'), 'node_modules/\n')
    await mkdir(join(ownership.worktree, 'node_modules/pkg'), { recursive: true })
    await writeFile(join(ownership.worktree, 'node_modules/pkg/index.js'), 'module.exports = 1\n')
    // The runner was killed inside Git's deletion pass, after Git had removed the
    // tracked README and .git file; a later prune dropped the registration.
    const marker = join(ownership.commonDirectory, 'tau-worktree-cleanup', input.operationId)
    await mkdir(marker, { recursive: true })
    await writeFile(join(marker, 'removal-started'), '')
    await rm(join(ownership.worktree, 'README'))
    await rm(join(ownership.worktree, '.git'))
    await rm(ownership.gitDirectory, { recursive: true })
    await db
      .update(worktreeCleanupJobs)
      .set({
        status: 'error',
        attempts: 721,
        reason: 'Automatic reconciliation stopped: No terminal receipt; the operation may still be running.',
      })
      .where(eq(worktreeCleanupJobs.workStreamId, streamId))
    // Periodic reconciliation leaves a stopped job alone.
    await reconciler.reconcileWorktreeCleanup()
    expect(await job()).toMatchObject({ status: 'error', attempts: 721 })
    // A fake docker CLI that reports no containers, so every container question is answered.
    const bin = join(root, 'docker-bin')
    await mkdir(bin)
    await writeFile(join(bin, 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    const withDocker = async (args: string[]) => exec(['env', `PATH=${bin}:${process.env.PATH}`, ...args])
    await reconciler.reconcileWorktreeCleanupOperation(streamId, { ...deps(), execForSquad: async () => withDocker })
    expect(await job()).toMatchObject({
      status: 'succeeded',
      operationId: input.operationId,
      reason: expect.stringContaining('leftover files were unchanged tracked files or ignored output'),
    })
    expect(await realpath(ownership.worktree).catch(() => 'missing')).toBe('missing')
    expect((await exec(['git', '-C', join(root, 'repo'), 'rev-parse', 'feature'])).trim()).toBe(head)
  }
)

test('explicit reconciliation of an unclaimed job never starts cleanup', async () => {
  await reconciler.reconcileWorktreeCleanupOperation(streamId, {
    ...deps(),
    execForSquad: async () => {
      throw Error('must not contact runtime')
    },
  })
  expect(await job()).toMatchObject({ status: 'pending', operationId: null, attempts: 0 })
  expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(true)
})

test('settled stale claims preserve immutable operation markers and can be retained through the lifecycle API', async () => {
  const input = await claimWorktreeCleanup(streamId, {
    generation: (await job()).generation,
    ownership,
    head,
    metadata,
  })
  await processJob()
  expect(await job()).toMatchObject({ status: 'retained', operationId: input!.operationId, removalInput: input })
  await (await WorkStream.mustFind(streamId)).update({ autoCleanupWorktree: false })
  await processJob()
  expect(await job()).toMatchObject({ status: 'retained', operationId: input!.operationId })
  expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(true)
})

test('a fresh dispatcher that receives concurrent cancellation proof cannot clear markers and re-arm deletion', async () => {
  const { reconcileWorktreeRemoval } = await import('./worktree-cleanup-runtime')
  await processJob({
    execForSquad: async () => async (args: string[]) => {
      if (args[5] === 'remove') {
        // Another recovery wins the runtime marker, but crashes before its DB
        // settlement. The original dispatch receives the cancellation receipt.
        await reconcileWorktreeRemoval(exec, (await job()).removalInput!)
      }
      return exec(args)
    },
  })
  expect(await job()).toMatchObject({ status: 'removing', attempts: 1 })
  expect((await job()).operationId).not.toBeNull()
  await processJob()
  expect(await job()).toMatchObject({ status: 'retained' })
  expect(await Bun.file(join(ownership.worktree, 'README')).text()).toBe('delivered\n')
})

for (const attempts of [314, 716]) {
  test(`historical ${attempts} observations get one non-destructive check, then stop without resetting identity`, async () => {
    const input = await claimWorktreeCleanup(streamId, {
      generation: (await job()).generation,
      ownership,
      head,
      metadata,
    })
    await db
      .update(worktreeCleanupJobs)
      .set({ attempts, status: 'error' })
      .where(eq(worktreeCleanupJobs.workStreamId, streamId))
    let calls = 0
    const unavailable = {
      execForSquad: async () => {
        calls++
        throw Error('private remote error')
      },
    }
    await processJob(unavailable)
    const stopped = await job()
    expect(stopped).toMatchObject({
      status: 'error',
      attempts: attempts + 1,
      operationId: input!.operationId,
    })
    expect(stopped.reason).toStartWith('Automatic reconciliation stopped:')
    expect(stopped.reason).not.toContain('private')
    await processJob(unavailable)
    expect(await job()).toEqual(stopped)
    expect(calls).toBe(1)
  })
}

test('a removing row with missing operation identity stops without dispatch or releasing its fence', async () => {
  await db.update(worktreeCleanupJobs).set({ status: 'removing' }).where(eq(worktreeCleanupJobs.workStreamId, streamId))
  let calls = 0
  await processJob({
    execForSquad: async () => {
      calls++
      throw Error('must not contact runtime')
    },
  })
  const stopped = await job()
  expect(stopped.status).toBe('removing')
  expect(stopped.reason).toStartWith('Automatic reconciliation stopped:')
  expect(calls).toBe(0)
  await processJob()
  expect(await job()).toEqual(stopped)
  await expect((await WorkStream.mustFind(streamId)).update({ autoCleanupWorktree: false })).rejects.toThrow(
    /cleanup|removal/i
  )
})

for (const status of ['error', 'removing'] as const) {
  test(`persisted stopped ${status} survives startup/periodic scheduling and explicit unavailable reconciliation`, async () => {
    const input = await claimWorktreeCleanup(streamId, {
      generation: (await job()).generation,
      ownership,
      head,
      metadata,
    })
    await db
      .update(worktreeCleanupJobs)
      .set({
        status,
        attempts: 716,
        nextAttemptAt: new Date(0),
        reason: 'Automatic reconciliation stopped: persisted uncertainty',
        ...(status === 'removing' ? { operationId: null, removalInput: null } : {}),
      })
      .where(eq(worktreeCleanupJobs.workStreamId, streamId))
    const saved = await job()
    const ensure = await import('../sandbox/ensure')
    const unavailable = spyOn(ensure, 'ensureSquadSandbox').mockRejectedValue(Error('private runtime failure'))
    try {
      // Start from a persisted stopped row, not from in-memory retry state.
      await reconciler.reconcileWorktreeCleanup()
      await processJob()
      expect(await job()).toEqual(saved)
      expect(unavailable).not.toHaveBeenCalled()
      await reconciler.reconcileWorktreeCleanupOperation(streamId)
      const observed = await job()
      expect(observed.status).toBe(status)
      expect(observed.attempts).toBe(717)
      expect(observed.operationId).toBe(status === 'error' ? input!.operationId : null)
      expect(observed.reason).toStartWith('Automatic reconciliation stopped:')
      expect(observed.reason).not.toContain('private')
      await reconciler.reconcileWorktreeCleanup()
      expect(await job()).toEqual(observed)
      expect(unavailable.mock.calls.length).toBe(status === 'error' ? 1 : 0)
      await expect((await WorkStream.mustFind(streamId)).update({ autoCleanupWorktree: false })).rejects.toThrow(
        /cleanup|removal/i
      )
    } finally {
      unavailable.mockRestore()
    }
  })
}

test('the owner hears about a stopped recovery at once but not a fresh dependency wait or code-host outage', async () => {
  const typeId = `cleanup-notice-${crypto.randomUUID()}`
  await db.insert(agentTypes).values({ id: typeId, name: 'Cleanup notice owner', model: 'x', systemPrompt: 'Test.' })
  const [owner] = await db.insert(agents).values({ agentTypeId: typeId, squadId }).returning()
  await db.update(workStreams).set({ ownerAgentId: owner!.id }).where(eq(workStreams.id, streamId))
  const [dependent] = await db
    .insert(workStreams)
    .values({ squadId, title: 'stacked follow-up', dependsOn: [streamId] })
    .returning()
  const sent = spyOn(InboxMessage, 'sendOnce').mockResolvedValue({} as never)
  // Leave notify out so the production notifier runs.
  const run = (overrides = {}) =>
    reconciler.processWorktreeCleanup(streamId, {
      execForSquad: async () => exec,
      verify: async () => head,
      ...overrides,
    })
  const due = () =>
    db
      .update(worktreeCleanupJobs)
      .set({ nextAttemptAt: new Date(0) })
      .where(eq(worktreeCleanupJobs.workStreamId, streamId))
  try {
    await run()
    expect(await job()).toMatchObject({ reason: CLEANUP_REASON.liveDependent })
    const started = (await job()).holdClocks!.dependent!
    expect(started.reason).toBe(CLEANUP_REASON.liveDependent)
    await due()
    // A code host that cannot answer is never asked while the dependent holds the worktree,
    // so the dependent clock keeps running.
    let verified = 0
    await run({
      verify: async () => {
        verified++
        throw new WorktreeDeliveryUnprovenError(codeHostDidNotAnswer('Change request 42', 'http_502'))
      },
    })
    expect(verified).toBe(0)
    expect(await job()).toMatchObject({ status: 'deferred', attempts: 0, reason: CLEANUP_REASON.liveDependent })
    expect((await job()).holdClocks!.dependent).toEqual(started)
    expect(sent).not.toHaveBeenCalled()

    // Three days behind the same live dependent: the notice names it.
    await db
      .update(worktreeCleanupJobs)
      .set({
        holdClocks: {
          dependent: {
            reason: CLEANUP_REASON.liveDependent,
            since: new Date(Date.now() - 73 * 3_600_000).toISOString(),
          },
        },
      })
      .where(eq(worktreeCleanupJobs.workStreamId, streamId))
    await run()
    expect(await job()).toMatchObject({ reason: CLEANUP_REASON.liveDependent })
    expect(sent).toHaveBeenCalledTimes(1)
    expect(sent.mock.calls[0]![0].content).toContain(
      `Held by: work stream ${dependent!.id} (active): stacked follow-up`
    )
    // The clock is per reason, not per dependent, so the notice dates the hold, not each holder.
    expect(sent.mock.calls[0]![0].content).toMatch(
      /\nDependents have held this worktree since \S+ \(73 hours\); a stream named below may have joined later\.\nHeld by: /
    )
    // The dedupe key follows the dependents, not their status: a parked dependent is the same notice.
    await db.update(workStreams).set({ status: 'queued' }).where(eq(workStreams.id, dependent!.id))
    await run()
    expect(sent).toHaveBeenCalledTimes(2)
    expect(sent.mock.calls[1]![1]).toBe(sent.mock.calls[0]![1])
    await db.update(workStreams).set({ status: 'canceled' }).where(eq(workStreams.id, dependent!.id))
    sent.mockClear()

    // A removal whose persisted identity is gone stops automatic recovery: that needs a person.
    await db
      .update(worktreeCleanupJobs)
      .set({ status: 'removing', operationId: crypto.randomUUID(), removalInput: null, nextAttemptAt: new Date(0) })
      .where(eq(worktreeCleanupJobs.workStreamId, streamId))
    await run()
    expect(await job()).toMatchObject({ status: 'error' })
    expect((await job()).reason).toStartWith(RECOVERY_STOPPED)
    expect(sent).toHaveBeenCalledTimes(1)
    expect(sent.mock.calls[0]![0]).toMatchObject({ recipientId: owner!.id, wakeEligible: true })
    expect(sent.mock.calls[0]![0].content).toContain('Cleanup: error. ' + RECOVERY_STOPPED)
  } finally {
    sent.mockRestore()
    await db.delete(workStreams).where(eq(workStreams.squadId, squadId))
    await db.delete(agents).where(eq(agents.id, owner!.id))
    await db.delete(agentTypes).where(eq(agentTypes.id, typeId))
  }
})
