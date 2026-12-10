/** Which cleanup holds tell the stream owner. Pure: no database or runtime access. */

/** Capped retry delay; no timer or noisy per-job polling process is created. */
export function cleanupRetryDelay(attempts: number): number {
  return Math.min(3_600_000, 15_000 * 2 ** Math.min(8, Math.max(0, attempts)))
}

// Preserve the legacy error + operation fence for older API/worker processes.
// This stable reason prefix is also the durable automatic-scheduling stop marker.
export const RECOVERY_STOPPED = 'Automatic reconciliation stopped: '

/** How long a self-resolving hold may last before the owner hears about it. */
export const PERSISTENT_CLEANUP_HOLD_MS = 24 * 3_600_000

/** Counted retries whose summed backoff reaches PERSISTENT_CLEANUP_HOLD_MS (31 with the hourly cap). */
export const PERSISTENT_CLEANUP_HOLD_ATTEMPTS = (() => {
  let attempts = 0
  for (let waited = 0; waited < PERSISTENT_CLEANUP_HOLD_MS; attempts++) waited += cleanupRetryDelay(attempts)
  return attempts
})()

/**
 * - `actionable`: someone has to act or investigate; notify at once.
 * - `expected`: an ordinary wait that clears by itself; never notify.
 * - `transient`: usually clears on retry; notify only once it has persisted.
 */
export type CleanupHoldKind = 'actionable' | 'expected' | 'transient'

// Reasons are fixed strings written by the store, reconciler and runner (the job has
// no reason code). Unknown reasons fall through to `actionable`, so a new blocker
// is never silenced by default.
const EXPECTED_PREFIXES = [
  'Another live work stream depends on this worktree',
  'Dependent flow attempts have not settled',
  'Associated executions have not settled',
  'Removal claimed',
]
const TRANSIENT_PREFIXES = [
  'Registered attachment identities are unresolved or changed',
  'Attached evidence identity is unresolved or changed',
  'Delivery is not proven',
  'Delivery or runtime verification is unavailable',
]

export function classifyCleanupHold(job: { status: string; reason: string | null }): CleanupHoldKind | null {
  if (!['deferred', 'removing', 'error', 'retained'].includes(job.status) || !job.reason) return null
  if (job.status === 'error' || job.status === 'retained' || job.reason.startsWith(RECOVERY_STOPPED))
    return 'actionable'
  if (EXPECTED_PREFIXES.some((prefix) => job.reason!.startsWith(prefix))) return 'expected'
  // A removal without a terminal receipt retries non-destructive reconciliation and,
  // after MAX_CLEANUP_RECOVERY_ATTEMPTS, stops with RECOVERY_STOPPED (actionable).
  if (job.status === 'removing') return 'transient'
  if (TRANSIENT_PREFIXES.some((prefix) => job.reason!.startsWith(prefix))) return 'transient'
  return 'actionable'
}

/**
 * Whether this cleanup hold should notify the stream owner. A transient hold counts as
 * persistent after PERSISTENT_CLEANUP_HOLD_ATTEMPTS counted retries (about a day of
 * capped backoff) or once the job is PERSISTENT_CLEANUP_HOLD_MS old, which covers
 * claim-time deferrals that retry every minute without counting an attempt.
 */
export function shouldNotifyCleanupHold(
  job: { status: string; reason: string | null; attempts: number; createdAt: Date },
  now: Date = new Date()
): boolean {
  const kind = classifyCleanupHold(job)
  if (kind !== 'transient') return kind === 'actionable'
  return (
    job.attempts >= PERSISTENT_CLEANUP_HOLD_ATTEMPTS ||
    now.getTime() - job.createdAt.getTime() >= PERSISTENT_CLEANUP_HOLD_MS
  )
}
