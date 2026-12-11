import { describe, expect, spyOn, test } from 'bun:test'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boxShapedGitExec, fixtureGit } from '../../test-utils/git-stacking-fixture'
import {
  deliveredEarlierPass,
  mayReplaceSettled,
  readSubmittedHead,
  settledDeliveryKeys,
  settledPrimaryKey,
} from './delivery-passes'
import * as localMerge from './local-merge'

const key = 'github:example/repo:pull_request:42'
const metadata = (state?: 'open' | 'merged' | 'closed') => ({
  codeHost: { integration: 'github', repository: 'example/repo', changeRequest: { number: 42 } },
  ...(state ? { delivery: { pullRequests: { [key]: { state, at: new Date().toISOString() } } } } : {}),
})

describe('which pass a pull request delivered', () => {
  test('a merged settlement is permanent; a closed one ends once the pull request is seen again', () => {
    const merged = { settledDeliveries: [{ key, state: 'merged' as const }] }
    const closed = { settledDeliveries: [{ key, state: 'closed' as const }] }
    expect(settledDeliveryKeys(merged, metadata('open')).has(key)).toBe(true)
    expect(settledDeliveryKeys(closed, metadata('closed')).has(key)).toBe(true)
    expect(settledDeliveryKeys(closed, metadata()).has(key)).toBe(true)
    // Reopened on the code host (and perhaps merged since), it can deliver this pass.
    expect(settledDeliveryKeys(closed, metadata('open')).has(key)).toBe(false)
    expect(settledDeliveryKeys(closed, metadata('merged')).has(key)).toBe(false)
    expect(settledPrimaryKey(closed, metadata('merged'))).toBeUndefined()
    expect(settledPrimaryKey(closed, metadata('closed'))).toBe(key)
  })

  test("the live answer ends a closed settlement too: a reopened pull request's merge is this pass's", () => {
    const reopenedAt = '2026-12-09T12:00:00.000Z'
    const closed = { settledDeliveries: [{ key, state: 'closed' as const }], reopenedAt }
    const later = { merged: true, closed: true, mergedAt: '2026-12-09T12:05:00Z' }
    expect(deliveredEarlierPass(closed, key, later)).toBe(false)
    expect(deliveredEarlierPass(closed, key, { merged: false, closed: true })).toBe(true)
    expect(deliveredEarlierPass(closed, key)).toBe(true)
    const merged = { settledDeliveries: [{ key, state: 'merged' as const }], reopenedAt }
    expect(deliveredEarlierPass(merged, key, later)).toBe(true)
  })

  test('a merge in the same second as the reopen is not read as an earlier pass', () => {
    // GitHub reports whole seconds; the reopen keeps milliseconds.
    const state = { reopenedAt: '2026-12-09T12:00:00.700Z' }
    expect(deliveredEarlierPass(state, key, { merged: true, mergedAt: '2026-12-09T12:00:00Z' })).toBe(false)
    expect(deliveredEarlierPass(state, key, { merged: true, mergedAt: '2026-12-09T11:59:59Z' })).toBe(true)
  })
})

describe('what may replace a settled binding', () => {
  const open = (number: number) => ({ number, merged: false, state: 'open' })
  const merged = (number: number) => ({ number, merged: true, state: 'closed' })
  const reopened = { reopenedAt: '2026-12-09T12:00:00.000Z' }

  test('an open pull request, or a merged one newer than the settled one', () => {
    expect(mayReplaceSettled(reopened, 42, open(41))).toBe(true)
    expect(mayReplaceSettled(reopened, 42, open(43))).toBe(true)
    expect(mayReplaceSettled(reopened, 42, merged(43))).toBe(true)
  })

  test('never an older merged pull request, nor a closed-unmerged one', () => {
    expect(mayReplaceSettled(reopened, 42, merged(41))).toBe(false)
    expect(mayReplaceSettled(reopened, 42, { number: 43, merged: false, state: 'closed' })).toBe(false)
  })

  test('a stream reopened before reopenedAt was recorded takes only an open one', () => {
    expect(mayReplaceSettled({}, 42, open(43))).toBe(true)
    expect(mayReplaceSettled({}, 42, merged(43))).toBe(false)
  })
})

describe('the head a result is submitted at', () => {
  const stream = {
    squadId: '00000000-0000-4000-8000-000000000000',
    metadata: { git: { repository: '/w/repo', branch: 'work/s' } },
  }
  const id = '00000000-0000-4000-8000-000000000001'

  test('reads the branch head in the squad runtime', async () => {
    const head = 'c'.repeat(40)
    const calls: string[][] = []
    const runtime = spyOn(localMerge, 'squadRepositoryExec').mockResolvedValue({
      workspace: '/w',
      exec: async (args) => {
        calls.push(args)
        return `${head}\n`
      },
    })
    try {
      expect(await readSubmittedHead(id, stream)).toEqual({ head })
      expect(calls.at(-1)).toContain('refs/heads/work/s^{commit}')
    } finally {
      runtime.mockRestore()
    }
  })

  test('a slow or failing runtime records no head instead of delaying the result', async () => {
    const runtime = spyOn(localMerge, 'squadRepositoryExec').mockResolvedValue({
      workspace: '/w',
      exec: (_args, options) =>
        new Promise((_resolve, reject) =>
          options?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        ),
    })
    try {
      const started = Date.now()
      expect(await readSubmittedHead(id, stream, 50)).toEqual({
        skipped: 'the squad runtime did not answer within 50 ms',
      })
      expect(Date.now() - started).toBeLessThan(2_000)
      runtime.mockRejectedValue(new Error('sandbox unavailable'))
      expect(await readSubmittedHead(id, stream)).toEqual({
        skipped: 'the head could not be read: sandbox unavailable',
      })
    } finally {
      runtime.mockRestore()
    }
  })

  test('a runtime that fails the read is named with its error, never as a missing commit alone', async () => {
    const runtime = spyOn(localMerge, 'squadRepositoryExec').mockResolvedValue({
      workspace: '/w',
      exec: async () => {
        throw new Error(
          'Command failed with exit code 255: fatal: could not reach\n https://x-access-token:secret-value@github.com/o/r and ghp_abcdefghijklmnopqrstuvwxyz0123'
        )
      },
    })
    try {
      const read = await readSubmittedHead(id, stream)
      expect(read).toEqual({
        skipped:
          'git printed no commit for branch work/s in /w/repo (the read failed: Command failed with exit code 255: fatal: could not reach https://<redacted>@github.com/o/r and <redacted>)',
      })
      expect(JSON.stringify(read)).not.toContain('secret-value')
      expect(JSON.stringify(read)).not.toContain('ghp_')
      // Exit 1 with nothing printed is git's answer for a missing ref (the docker runtime adds no colon).
      runtime.mockResolvedValue({
        workspace: '/w',
        exec: async () => {
          throw new Error('Command failed with exit code 1')
        },
      })
      expect(await readSubmittedHead(id, stream)).toEqual({
        skipped: 'git printed no commit for branch work/s in /w/repo (the ref does not exist)',
      })
    } finally {
      runtime.mockRestore()
    }
  })

  test('a read that answers with no commit, and no error, says git printed none', async () => {
    const runtime = spyOn(localMerge, 'squadRepositoryExec').mockResolvedValue({
      workspace: '/w',
      exec: async () => 'warning: something else entirely\n',
    })
    try {
      expect(await readSubmittedHead(id, stream)).toEqual({
        skipped: 'git printed no commit for branch work/s in /w/repo',
      })
    } finally {
      runtime.mockRestore()
    }
  })

  test('reads the real head from a runtime that returns stderr with stdout (vm, k8s)', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'ficus-submitted-head-')))
    const runtime = spyOn(localMerge, 'squadRepositoryExec').mockResolvedValue({
      workspace: root,
      exec: boxShapedGitExec,
    })
    try {
      const repo = join(root, 'repo')
      await boxShapedGitExec(['git', 'init', '-q', '-b', 'main', repo])
      await writeFile(join(repo, 'a.txt'), 'a\n')
      await fixtureGit(repo, 'add', 'a.txt')
      await fixtureGit(repo, 'commit', '-qm', 'a')
      await fixtureGit(repo, 'checkout', '-q', '-b', 'work/s')
      const head = await fixtureGit(repo, 'rev-parse', 'HEAD')
      const real = { ...stream, metadata: { git: { repository: repo, branch: 'work/s' } } }
      expect(await readSubmittedHead(id, real)).toEqual({ head })
      // A branch that is gone and no worktree: nothing to read, and the reason names where it looked.
      const gone = { ...stream, metadata: { git: { repository: repo, branch: 'work/gone' } } }
      expect(await readSubmittedHead(id, gone)).toEqual({
        skipped: `git printed no commit for branch work/gone in ${repo} (the ref does not exist)`,
      })
    } finally {
      runtime.mockRestore()
      await rm(root, { recursive: true, force: true })
    }
  })

  test('a stream without a git target never reaches the runtime', async () => {
    const runtime = spyOn(localMerge, 'squadRepositoryExec')
    try {
      expect(await readSubmittedHead(id, { ...stream, metadata: {} })).toEqual({
        skipped: 'the stream has no git target (no repository and branch, and no worktree)',
        expected: true,
      })
      expect(runtime).not.toHaveBeenCalled()
    } finally {
      runtime.mockRestore()
    }
  })
})
