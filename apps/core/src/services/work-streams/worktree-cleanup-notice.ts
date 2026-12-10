/** Which cleanup holds tell the stream owner, and when. Pure: no database or runtime access. */
import {
  CLEANUP_REASON,
  CODE_HOST_DID_NOT_ANSWER,
  isDeliveryNotProven,
  RECOVERY_STOPPED,
} from './worktree-cleanup-reasons'

const HOUR = 3_600_000

/**
 * - `actionable`: someone has to act or investigate; notify at once.
 * - `expected`: a short wait inside cleanup itself; never notify.
 * - `transient`: usually clears on retry; notify once it has lasted TRANSIENT_HOLD_LIMIT_MS.
 * - `dependent`: another stream still needs the worktree; notify once that wait has lasted
 *   DEPENDENT_HOLD_LIMIT_MS for its reason, naming the dependents.
 */
export type CleanupHoldKind = 'actionable' | 'expected' | 'transient' | 'dependent'

export const TRANSIENT_HOLD_LIMIT_MS = 24 * HOUR
/** A live dependent is ordinary stacked work that can run for days; three days without moving
 * suggests a forgotten or stuck dependent. A done dependent's flow attempts normally settle
 * within minutes, so a day of that is already stuck. */
export const DEPENDENT_HOLD_LIMIT_MS: Readonly<Record<string, number>> = {
  [CLEANUP_REASON.liveDependent]: 72 * HOUR,
  [CLEANUP_REASON.dependentFlows]: 24 * HOUR,
}

const EXPECTED: readonly string[] = [CLEANUP_REASON.associatedExecutions, CLEANUP_REASON.removalClaimed]
const TRANSIENT: readonly string[] = [
  CLEANUP_REASON.attachmentIdentities,
  CLEANUP_REASON.evidenceIdentity,
  CLEANUP_REASON.verificationUnavailable,
]

/**
 * The job has no reason code, so this matches the fixed reasons in worktree-cleanup-reasons.ts.
 * Any reason it does not recognize is actionable, so a new blocker is never silenced by default.
 * The one exception is a `removing` job without the stop marker: that is an in-flight removal
 * waiting for its receipt, whatever the runner reported, and it is transient because it cannot
 * stay that way: after MAX_CLEANUP_RECOVERY_ATTEMPTS it stops with RECOVERY_STOPPED (actionable).
 */
export function classifyCleanupHold(job: { status: string; reason: string | null }): CleanupHoldKind | null {
  const { status, reason } = job
  if (!['deferred', 'removing', 'error', 'retained'].includes(status) || !reason) return null
  if (status === 'error' || status === 'retained' || reason.startsWith(RECOVERY_STOPPED)) return 'actionable'
  if (EXPECTED.includes(reason)) return 'expected'
  if (reason in DEPENDENT_HOLD_LIMIT_MS) return 'dependent'
  if (status === 'removing') return 'transient'
  if (TRANSIENT.includes(reason) || isCodeHostUnavailable(reason)) return 'transient'
  return 'actionable'
}

function isCodeHostUnavailable(reason: string): boolean {
  return isDeliveryNotProven(reason) && reason.includes(CODE_HOST_DID_NOT_ANSWER)
}

/** When the current holds began, stored on the job as `holdClocks` (ISO timestamps). */
export interface CleanupHoldClocks {
  transientSince?: string
  dependent?: { reason: string; since: string }
}

/**
 * The clocks after this observation. Each hold is timed from when it began:
 * - a transient hold starts its clock on the first transient observation and keeps it across
 *   transient reasons; any other kind clears it, so dependent time never counts toward it;
 * - a dependent wait keeps its clock only while the reason stays the same, and through transient
 *   holds observed before the dependency check (delivery verification and the evidence check),
 *   because those retries never reach the check and say nothing about whether the dependent is
 *   still there. Anything else clears it.
 */
export function nextCleanupHoldClocks(
  job: { status: string; reason: string | null; holdClocks: CleanupHoldClocks | null },
  now: Date = new Date()
): CleanupHoldClocks {
  const kind = classifyCleanupHold(job)
  const previous = job.holdClocks ?? {}
  const at = now.toISOString()
  if (kind === 'transient') {
    const beforeDependencyCheck =
      job.status !== 'removing' &&
      (job.reason === CLEANUP_REASON.verificationUnavailable ||
        job.reason === CLEANUP_REASON.evidenceIdentity ||
        isCodeHostUnavailable(job.reason!))
    return {
      transientSince: previous.transientSince ?? at,
      ...(beforeDependencyCheck && previous.dependent ? { dependent: previous.dependent } : {}),
    }
  }
  if (kind === 'dependent')
    return {
      dependent: previous.dependent?.reason === job.reason ? previous.dependent : { reason: job.reason!, since: at },
    }
  return {}
}

/** Whether this cleanup hold should notify the stream owner, given its clocks after this observation. */
export function shouldNotifyCleanupHold(
  job: { status: string; reason: string | null },
  clocks: CleanupHoldClocks,
  now: Date = new Date()
): boolean {
  const kind = classifyCleanupHold(job)
  const lasted = (since: string | undefined, limit: number) =>
    since !== undefined && now.getTime() - Date.parse(since) >= limit
  if (kind === 'transient') return lasted(clocks.transientSince, TRANSIENT_HOLD_LIMIT_MS)
  if (kind === 'dependent')
    return (
      clocks.dependent?.reason === job.reason && lasted(clocks.dependent.since, DEPENDENT_HOLD_LIMIT_MS[job.reason!]!)
    )
  return kind === 'actionable'
}
