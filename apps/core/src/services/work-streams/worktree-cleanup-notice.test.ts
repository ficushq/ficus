import { describe, expect, test } from 'bun:test'
import {
  classifyCleanupHold,
  cleanupRetryDelay,
  PERSISTENT_CLEANUP_HOLD_ATTEMPTS,
  PERSISTENT_CLEANUP_HOLD_MS,
  RECOVERY_STOPPED,
  shouldNotifyCleanupHold,
} from './worktree-cleanup-notice'

const now = new Date('2026-12-10T12:00:00Z')
const fresh = { attempts: 0, createdAt: now }
const notifies = (status: string, reason: string | null, job: Partial<typeof fresh> = {}) =>
  shouldNotifyCleanupHold({ status, reason, ...fresh, ...job }, now)

// Every reason the store, reconciler and runner write for a held job, by status.
const cases: Array<[status: string, reason: string, kind: ReturnType<typeof classifyCleanupHold>]> = [
  // Expected waits: never notify.
  ['deferred', 'Another live work stream depends on this worktree; cleanup will retry', 'expected'],
  ['deferred', 'Dependent flow attempts have not settled; cleanup will retry', 'expected'],
  ['deferred', 'Associated executions have not settled; cleanup will retry', 'expected'],
  ['removing', 'Removal claimed; this worktree cannot be reused until terminal proof', 'expected'],
  // Self-resolving: notify only once persistent.
  ['deferred', 'Registered attachment identities are unresolved or changed; cleanup will retry', 'transient'],
  ['deferred', 'Attached evidence identity is unresolved or changed; cleanup will retry', 'transient'],
  [
    'deferred',
    'Delivery is not proven: Exact remote recovery reference is unavailable. No removal was dispatched; cleanup will retry.',
    'transient',
  ],
  [
    'deferred',
    'Delivery or runtime verification is unavailable. No removal was dispatched; cleanup will retry.',
    'transient',
  ],
  [
    'removing',
    'Removal has no proven terminal receipt. The same worktree remains fenced; cleanup will retry non-destructive reconciliation only.',
    'transient',
  ],
  ['removing', 'Runtime observation failed (EIO); keep the reuse fence. Observed owned directory: /w/x.', 'transient'],
  // Someone has to act: notify at once.
  ['deferred', 'Current git bindings do not match the owned worktree', 'actionable'],
  ['deferred', 'Delivery or registered repository bindings changed; retain for inspection', 'actionable'],
  ['deferred', 'Another work stream is attached to this worktree', 'actionable'],
  ['deferred', 'Another work stream is attached through a canonical worktree alias', 'actionable'],
  ['deferred', 'Uncommitted in-progress Git operation or worktree-local state must be retained', 'actionable'],
  ['deferred', 'Some reason added later', 'actionable'],
  ['error', RECOVERY_STOPPED + 'Persisted removal identity is incomplete; do not reuse the worktree.', 'actionable'],
  [
    'error',
    RECOVERY_STOPPED + 'Original ownership or current binding is unproven; keep the reuse fence.',
    'actionable',
  ],
  ['removing', RECOVERY_STOPPED + 'Removal operation identity is missing; keep the reuse fence.', 'actionable'],
  ['error', 'Legacy error without the stop marker', 'actionable'],
  [
    'retained',
    'Terminal failed operation reconciled: original registered directory retained; automatic removal stopped',
    'actionable',
  ],
]

describe('classifyCleanupHold', () => {
  for (const [status, reason, kind] of cases)
    test(`${status}: ${reason.slice(0, 60)} is ${kind}`, () => {
      expect(classifyCleanupHold({ status, reason })).toBe(kind)
    })

  test('settled or unheld jobs and jobs without a reason are not holds', () => {
    for (const status of ['pending', 'skipped', 'succeeded'])
      expect(classifyCleanupHold({ status, reason: 'Cleanup is disabled or this work stream is not delivered' })).toBe(
        null
      )
    expect(classifyCleanupHold({ status: 'deferred', reason: null })).toBe(null)
    expect(classifyCleanupHold({ status: 'error', reason: '' })).toBe(null)
  })
})

describe('shouldNotifyCleanupHold', () => {
  test('actionable holds notify on the first observation', () => {
    for (const [status, reason, kind] of cases) if (kind === 'actionable') expect(notifies(status, reason)).toBe(true)
  })

  test('expected waits never notify, however long they last', () => {
    const old = { attempts: 500, createdAt: new Date(now.getTime() - 30 * PERSISTENT_CLEANUP_HOLD_MS) }
    for (const [status, reason, kind] of cases)
      if (kind === 'expected') expect(notifies(status, reason, old)).toBe(false)
  })

  test('transient holds notify only after enough counted retries', () => {
    for (const [status, reason, kind] of cases) {
      if (kind !== 'transient') continue
      expect(notifies(status, reason, { attempts: PERSISTENT_CLEANUP_HOLD_ATTEMPTS - 1 })).toBe(false)
      expect(notifies(status, reason, { attempts: PERSISTENT_CLEANUP_HOLD_ATTEMPTS })).toBe(true)
    }
  })

  test('transient holds that never count an attempt notify once the job is a day old', () => {
    const reason = 'Registered attachment identities are unresolved or changed; cleanup will retry'
    const age = (ms: number) => ({ createdAt: new Date(now.getTime() - ms) })
    expect(notifies('deferred', reason, age(PERSISTENT_CLEANUP_HOLD_MS - 60_000))).toBe(false)
    expect(notifies('deferred', reason, age(PERSISTENT_CLEANUP_HOLD_MS))).toBe(true)
  })

  test('the attempt threshold is the first count whose summed backoff reaches a day', () => {
    const waited = (attempts: number) =>
      Array.from({ length: attempts }, (_, attempt) => cleanupRetryDelay(attempt)).reduce((a, b) => a + b, 0)
    expect(PERSISTENT_CLEANUP_HOLD_ATTEMPTS).toBe(31)
    expect(waited(PERSISTENT_CLEANUP_HOLD_ATTEMPTS)).toBeGreaterThanOrEqual(PERSISTENT_CLEANUP_HOLD_MS)
    expect(waited(PERSISTENT_CLEANUP_HOLD_ATTEMPTS - 1)).toBeLessThan(PERSISTENT_CLEANUP_HOLD_MS)
  })
})
