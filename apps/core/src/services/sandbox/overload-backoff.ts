import { hasSandboxPressureWarning, type SandboxPressure } from '@ficus/shared'
import { defaultGetClient } from './processes'

/**
 * Bounded backoff for recovery decisions while a machine is overloaded.
 *
 * Restarting an app that failed its health check, or failing a toolchain
 * whose readiness check timed out, both add work to a box that is already
 * saturated, and the symptom is usually the load itself rather than a broken
 * app or toolchain. While the box reports overload, a caller may defer that
 * decision a few times with growing delays. The budget is bounded by both a
 * deferral count and a wall-clock window, so a truly dead app or toolchain
 * still surfaces as a failure once it runs out, even if the overload persists.
 *
 * Every deferral is a recorded decision: callers log it with
 * {@link OVERLOAD_BACKOFF_LOG_TAG} so it is distinguishable from a real
 * failure, and a failure that follows exhausted deferrals says so.
 */

/** Stable marker in every log line that records an overload backoff decision. */
export const OVERLOAD_BACKOFF_LOG_TAG = '[overload-backoff]'

/** Host memory below this share of the total counts as memory pressure. */
const LOW_MEMORY_AVAILABLE_RATIO = 0.05

/**
 * Whether a pressure reading shows the machine or this box measurably
 * overloaded: host CPU load at least twice the CPU count, box memory reclaim
 * or quota throttling (the shared pressure warning), or host memory nearly
 * exhausted. A missing reading is never overload, so an unreachable box keeps
 * the normal recovery behaviour.
 */
export function isOverloaded(pressure: SandboxPressure | null | undefined): boolean {
  if (!pressure) return false
  if (hasSandboxPressureWarning(pressure)) return true
  return pressure.memTotalMb > 0 && pressure.memAvailableMb / pressure.memTotalMb < LOW_MEMORY_AVAILABLE_RATIO
}

/** Short, non-secret summary of a reading for decision logs. */
export function describePressure(pressure: SandboxPressure | null | undefined): string {
  if (!pressure) return 'no pressure reading'
  const box = pressure.box?.memoryPressureSome?.avg10
  return [
    `load ${pressure.load[0].toFixed(1)} on ${pressure.cpus} CPUs`,
    `${pressure.memAvailableMb}/${pressure.memTotalMb} MB available`,
    ...(box == null ? [] : [`box memory pressure ${box.toFixed(1)}%`]),
  ].join(', ')
}

export interface OverloadBackoffPolicy {
  /** Most deferrals in one episode before the real decision is taken anyway. */
  maxDeferrals: number
  /** Longest an episode may keep deferring, measured from its first deferral. */
  maxDeferralWindowMs: number
  /** Delay before the first retry; each later deferral doubles it. */
  baseDelayMs: number
  /** Upper bound on one delay. */
  maxDelayMs: number
}

export type OverloadBackoffDecision =
  | { defer: true; deferral: number; maxDeferrals: number; delayMs: number }
  | { defer: false; reason: 'not_overloaded' }
  | { defer: false; reason: 'budget_exhausted'; deferrals: number }

interface Episode {
  startedAt: number
  deferrals: number
}

/**
 * Tracks deferral episodes by key (a deployment id, a sandbox id). An episode
 * starts at the first deferral and ends with {@link OverloadBackoff.reset}
 * once the subject recovers or the real decision has been taken.
 */
export class OverloadBackoff {
  private readonly episodes = new Map<string, Episode>()

  constructor(
    private readonly policy: OverloadBackoffPolicy,
    private readonly now: () => number = Date.now
  ) {}

  decide(key: string, pressure: SandboxPressure | null | undefined): OverloadBackoffDecision {
    const episode = this.episodes.get(key)
    if (!isOverloaded(pressure)) return { defer: false, reason: 'not_overloaded' }
    const now = this.now()
    const startedAt = episode?.startedAt ?? now
    const deferrals = episode?.deferrals ?? 0
    const delayMs = Math.min(this.policy.maxDelayMs, this.policy.baseDelayMs * 2 ** deferrals)
    // A deferral whose retry would land outside the window is not granted:
    // the window bounds when the last retry starts, not only when it is decided.
    if (deferrals >= this.policy.maxDeferrals || now + delayMs >= startedAt + this.policy.maxDeferralWindowMs)
      return { defer: false, reason: 'budget_exhausted', deferrals }
    this.episodes.set(key, { startedAt, deferrals: deferrals + 1 })
    return { defer: true, deferral: deferrals + 1, maxDeferrals: this.policy.maxDeferrals, delayMs }
  }

  /** Time left in the key's open episode window; the full window when there is none. */
  remainingWindowMs(key: string): number {
    const episode = this.episodes.get(key)
    if (!episode) return this.policy.maxDeferralWindowMs
    return Math.max(0, episode.startedAt + this.policy.maxDeferralWindowMs - this.now())
  }

  /** Deferrals recorded in the key's open episode; 0 when there is none. */
  deferrals(key: string): number {
    return this.episodes.get(key)?.deferrals ?? 0
  }

  reset(key: string): void {
    this.episodes.delete(key)
  }

  /** Forget episodes whose keys are no longer tracked. */
  retain(keys: ReadonlySet<string>): void {
    for (const key of this.episodes.keys()) if (!keys.has(key)) this.episodes.delete(key)
  }

  clear(): void {
    this.episodes.clear()
  }
}

/** Per-request budget for reading a box's pressure; a slower box counts as no reading. */
export const OVERLOAD_PRESSURE_READ_TIMEOUT_MS = 3_000

/**
 * Read one box's pressure from its `/healthz`, or undefined when the runtime
 * has no such reading, the box cannot be reached, or it is too slow to answer.
 */
export async function readPressureWithTimeout(
  read: () => Promise<SandboxPressure | null | undefined>,
  timeoutMs = OVERLOAD_PRESSURE_READ_TIMEOUT_MS
): Promise<SandboxPressure | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return (
      (await Promise.race([
        read().catch(() => undefined),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), timeoutMs)
        }),
      ])) ?? undefined
    )
  } finally {
    clearTimeout(timer)
  }
}

/** The pressure a sandbox reports, read through its attached client; undefined when none is available. */
export async function readSandboxPressure(sandboxId: string): Promise<SandboxPressure | undefined> {
  return readPressureWithTimeout(async () => {
    const client = await defaultGetClient(sandboxId)
    if (!client) return undefined
    return (await client.health()).pressure
  })
}
