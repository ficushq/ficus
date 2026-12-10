import { describe, expect, test } from 'bun:test'
import {
  classifyCleanupHold,
  DEPENDENT_HOLD_LIMIT_MS,
  nextCleanupHoldClocks,
  shouldNotifyCleanupHold,
  TRANSIENT_HOLD_LIMIT_MS,
  type CleanupHoldClocks,
} from './worktree-cleanup-notice'
import { CLEANUP_REASON, codeHostDidNotAnswer, deliveryNotProven, RECOVERY_STOPPED } from './worktree-cleanup-reasons'

const now = new Date('2026-12-10T12:00:00Z')
const ago = (ms: number) => new Date(now.getTime() - ms).toISOString()
const HOUR = 3_600_000
type Kind = ReturnType<typeof classifyCleanupHold>

// Every delivery refusal in worktree-cleanup-delivery.ts, as the reconciler records it. Only a
// code host that did not answer clears by itself; the rest stay true until someone acts.
const refusals: Array<[refusal: string, kind: Kind]> = [
  [codeHostDidNotAnswer('Change request 42', 'http_502'), 'transient'],
  [
    codeHostDidNotAnswer('Exact remote recovery reference (the head ref of change request 42)', 'rate_limited'),
    'transient',
  ],
  [codeHostDidNotAnswer("Containment of the delivered commit in branch 'main'", 'network'), 'transient'],
  ['No authoritative delivered head was captured; retain the worktree', 'actionable'],
  ['Cleanup requires independently verified code-host delivery', 'actionable'],
  ['Git remote selection is invalid', 'actionable'],
  ['Git remote does not match the delivered code-host repository', 'actionable'],
  ['Delivery branch bindings are incomplete', 'actionable'],
  ['Delivery change request is missing', 'actionable'],
  [
    "Merged change request no longer proves this exact delivered head: change request 42 was not found or the squad's connection cannot read it",
    'actionable',
  ],
  [
    "Merged change request no longer proves this exact delivered head: change request 42 reports merged false, head abc1234, base 'main'; cleanup expects merged true, head abc1234, base 'main'",
    'actionable',
  ],
  ['Exact remote recovery reference is unavailable: the code host reports no commit at branch main', 'actionable'],
  ['Remote base does not retain the delivered commit: branch main at abc1234 does not contain def5678', 'actionable'],
  [
    'Remote recovery head differs from delivered head: the head ref of change request 42 is at abc1234, delivered def5678',
    'actionable',
  ],
  [
    'Merged change request comes from another branch and no commit match was recorded for this exact head',
    'actionable',
  ],
  ['The stream branch could not be read; retain the worktree', 'actionable'],
  ['The stream branch has moved since its commit-matched delivery', 'actionable'],
  ["The base branch is the stream's own branch; it cannot prove a merge", 'actionable'],
  ['Local base branch could not be read; retain the worktree', 'actionable'],
  ['Local base branch no longer exists', 'actionable'],
  ['Local base branch does not contain the delivered commit', 'actionable'],
]

// Every reason a held job can carry, by status.
const cases: Array<[status: string, reason: string, kind: Kind]> = [
  ['deferred', CLEANUP_REASON.liveDependent, 'dependent'],
  ['deferred', CLEANUP_REASON.dependentFlows, 'dependent'],
  ['deferred', CLEANUP_REASON.associatedExecutions, 'expected'],
  ['removing', CLEANUP_REASON.removalClaimed, 'expected'],
  ['deferred', CLEANUP_REASON.attachmentIdentities, 'transient'],
  ['deferred', CLEANUP_REASON.evidenceIdentity, 'transient'],
  ['deferred', CLEANUP_REASON.verificationUnavailable, 'transient'],
  ['removing', CLEANUP_REASON.noTerminalReceipt, 'transient'],
  // Runner receipts for an in-flight removal: transient until MAX_CLEANUP_RECOVERY_ATTEMPTS stops them.
  ['removing', 'Runtime observation failed (EIO); keep the reuse fence. Observed owned directory: /w/x.', 'transient'],
  ['removing', 'Git safety check or removal failed; retain for inspection', 'transient'],
  ...refusals.map(([refusal, kind]): [string, string, Kind] => ['deferred', deliveryNotProven(refusal), kind]),
  ['deferred', 'Current git bindings do not match the owned worktree', 'actionable'],
  ['deferred', 'Delivery or registered repository bindings changed; retain for inspection', 'actionable'],
  ['deferred', 'Another work stream is attached to this worktree', 'actionable'],
  ['deferred', 'Another work stream is attached through a canonical worktree alias', 'actionable'],
  ['deferred', 'Uncommitted in-progress Git operation or worktree-local state must be retained', 'actionable'],
  ['deferred', 'Some reason added later', 'actionable'],
  ['deferred', CLEANUP_REASON.liveDependent + ' (reworded)', 'actionable'],
  ['error', RECOVERY_STOPPED + 'Persisted removal identity is incomplete; do not reuse the worktree.', 'actionable'],
  [
    'error',
    RECOVERY_STOPPED + 'Original ownership or current binding is unproven; keep the reuse fence.',
    'actionable',
  ],
  ['removing', RECOVERY_STOPPED + 'Removal operation identity is missing; keep the reuse fence.', 'actionable'],
  ['error', CLEANUP_REASON.verificationUnavailable, 'actionable'],
  [
    'retained',
    'Terminal failed operation reconciled: original registered directory retained; automatic removal stopped',
    'actionable',
  ],
]

describe('classifyCleanupHold', () => {
  for (const [status, reason, kind] of cases)
    test(`${status}: ${reason.slice(0, 90)} is ${kind}`, () => {
      expect(classifyCleanupHold({ status, reason })).toBe(kind)
    })

  test('settled or unheld jobs and jobs without a reason are not holds', () => {
    for (const status of ['pending', 'skipped', 'succeeded'])
      expect(classifyCleanupHold({ status, reason: CLEANUP_REASON.verificationUnavailable })).toBe(null)
    expect(classifyCleanupHold({ status: 'deferred', reason: null })).toBe(null)
    expect(classifyCleanupHold({ status: 'error', reason: '' })).toBe(null)
  })
})

const live = { status: 'deferred', reason: CLEANUP_REASON.liveDependent }
const flows = { status: 'deferred', reason: CLEANUP_REASON.dependentFlows }
const unavailable = { status: 'deferred', reason: CLEANUP_REASON.verificationUnavailable }
const attachments = { status: 'deferred', reason: CLEANUP_REASON.attachmentIdentities }
const step = (job: { status: string; reason: string }, holdClocks: CleanupHoldClocks | null) =>
  nextCleanupHoldClocks({ ...job, holdClocks }, now)

describe('nextCleanupHoldClocks', () => {
  test('a transient hold starts its clock once and keeps it across transient reasons', () => {
    expect(step(attachments, null)).toEqual({ transientSince: now.toISOString() })
    expect(step(unavailable, { transientSince: ago(HOUR) })).toEqual({ transientSince: ago(HOUR) })
  })

  test('time behind a dependent never counts toward a later transient hold', () => {
    expect(step(attachments, { dependent: { reason: live.reason, since: ago(5 * 24 * HOUR) } })).toEqual({
      transientSince: now.toISOString(),
    })
  })

  test('a dependent wait keeps its clock for the same reason and restarts when the reason changes', () => {
    const since = ago(10 * HOUR)
    expect(step(live, null)).toEqual({ dependent: { reason: live.reason, since: now.toISOString() } })
    expect(step(live, { dependent: { reason: live.reason, since } })).toEqual({
      dependent: { reason: live.reason, since },
    })
    expect(step(flows, { dependent: { reason: live.reason, since } })).toEqual({
      dependent: { reason: flows.reason, since: now.toISOString() },
    })
    // A transient clock does not survive into a dependent wait.
    expect(step(live, { transientSince: since })).toEqual({
      dependent: { reason: live.reason, since: now.toISOString() },
    })
  })

  test('a dependent clock survives retries that stop before the dependency check, and only those', () => {
    const dependent = { reason: live.reason, since: ago(10 * HOUR) }
    for (const job of [
      unavailable,
      { status: 'deferred', reason: CLEANUP_REASON.evidenceIdentity },
      { status: 'deferred', reason: deliveryNotProven(codeHostDidNotAnswer('Change request 42', 'http_502')) },
    ])
      expect(step(job, { dependent })).toEqual({ transientSince: now.toISOString(), dependent })
    expect(step(attachments, { dependent })).toEqual({ transientSince: now.toISOString() })
    expect(step({ status: 'removing', reason: CLEANUP_REASON.noTerminalReceipt }, { dependent })).toEqual({
      transientSince: now.toISOString(),
    })
  })

  test('expected and actionable holds, and settled jobs, clear every clock', () => {
    const clocks = { transientSince: ago(HOUR), dependent: { reason: live.reason, since: ago(HOUR) } }
    for (const [status, reason, kind] of cases)
      if (kind === 'expected' || kind === 'actionable') expect(step({ status, reason }, clocks)).toEqual({})
    expect(step({ status: 'succeeded', reason: 'Owned worktree removed; branch retained' }, clocks)).toEqual({})
  })
})

describe('shouldNotifyCleanupHold', () => {
  test('actionable holds notify on the first observation', () => {
    for (const [status, reason, kind] of cases)
      if (kind === 'actionable') expect(shouldNotifyCleanupHold({ status, reason }, {}, now)).toBe(true)
  })

  test('expected waits never notify, however long they last', () => {
    const old = { transientSince: ago(30 * 24 * HOUR), dependent: { reason: live.reason, since: ago(30 * 24 * HOUR) } }
    for (const [status, reason, kind] of cases)
      if (kind === 'expected') expect(shouldNotifyCleanupHold({ status, reason }, old, now)).toBe(false)
  })

  test('transient holds notify once the current hold has lasted a day', () => {
    expect(TRANSIENT_HOLD_LIMIT_MS).toBe(24 * HOUR)
    for (const [status, reason, kind] of cases) {
      if (kind !== 'transient') continue
      const job = { status, reason }
      expect(shouldNotifyCleanupHold(job, {}, now)).toBe(false)
      expect(shouldNotifyCleanupHold(job, { transientSince: ago(TRANSIENT_HOLD_LIMIT_MS - 60_000) }, now)).toBe(false)
      expect(shouldNotifyCleanupHold(job, { transientSince: ago(TRANSIENT_HOLD_LIMIT_MS) }, now)).toBe(true)
      // A dependent clock never stands in for the transient one.
      expect(
        shouldNotifyCleanupHold(job, { dependent: { reason: live.reason, since: ago(30 * 24 * HOUR) } }, now)
      ).toBe(false)
    }
  })

  test('a live dependent notifies after three days and unsettled dependent flows after one', () => {
    expect(DEPENDENT_HOLD_LIMIT_MS[live.reason]).toBe(72 * HOUR)
    expect(DEPENDENT_HOLD_LIMIT_MS[flows.reason]).toBe(24 * HOUR)
    for (const job of [live, flows]) {
      const limit = DEPENDENT_HOLD_LIMIT_MS[job.reason]!
      const since = (ms: number) => ({ dependent: { reason: job.reason, since: ago(ms) } })
      expect(shouldNotifyCleanupHold(job, {}, now)).toBe(false)
      expect(shouldNotifyCleanupHold(job, since(limit - 60_000), now)).toBe(false)
      expect(shouldNotifyCleanupHold(job, since(limit), now)).toBe(true)
      expect(shouldNotifyCleanupHold(job, { transientSince: ago(30 * 24 * HOUR) }, now)).toBe(false)
    }
    // The clock must be for this reason: three days of a live dependent is not a day of unsettled flows.
    expect(shouldNotifyCleanupHold(flows, { dependent: { reason: live.reason, since: ago(72 * HOUR) } }, now)).toBe(
      false
    )
  })
})
