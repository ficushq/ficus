import { describe, expect, spyOn, test } from 'bun:test'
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
      expect(await readSubmittedHead(id, stream)).toBe(head)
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
      expect(await readSubmittedHead(id, stream, 50)).toBeUndefined()
      expect(Date.now() - started).toBeLessThan(2_000)
      runtime.mockRejectedValue(new Error('sandbox unavailable'))
      expect(await readSubmittedHead(id, stream)).toBeUndefined()
    } finally {
      runtime.mockRestore()
    }
  })

  test('a stream without a git target never reaches the runtime', async () => {
    const runtime = spyOn(localMerge, 'squadRepositoryExec')
    try {
      expect(await readSubmittedHead(id, { ...stream, metadata: {} })).toBeUndefined()
      expect(runtime).not.toHaveBeenCalled()
    } finally {
      runtime.mockRestore()
    }
  })
})
