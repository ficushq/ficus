export type { SandboxHostCapacity as HostCapacityDecision } from '@ficus/shared'
import type { SandboxHostCapacity as HostCapacityDecision } from '@ficus/shared'

/** Concurrent physical box startups per host: half its CPUs, at least
 * {@link MIN_STARTUP_SLOTS} (also for unknown CPU facts) and at most
 * {@link MAX_STARTUP_SLOTS}. A startup is mostly short now (devbox installs from
 * a locked comfort set in seconds), and a flat two queued a deploy's
 * re-provision wave on an 8-CPU host for minutes (2026-10-30); squad toolchain
 * installs can still be heavy, so it stays bounded. Running boxes do not
 * consume these slots: their CPU/memory usage is constrained by cgroups. */
export const MIN_STARTUP_SLOTS = 2
export const MAX_STARTUP_SLOTS = 8
export function hostStartupLimit(cpus: number | undefined): number {
  if (cpus === undefined || !Number.isSafeInteger(cpus) || cpus <= 0) return MIN_STARTUP_SLOTS
  return Math.min(MAX_STARTUP_SLOTS, Math.max(MIN_STARTUP_SLOTS, Math.floor(cpus / 2)))
}

/** A startup that takes longer than this is waiting for something, not working:
 * ordinary ones finish well within it. */
export const SLOW_STARTUP_MS = 3 * 60_000
/** From this many failures in a row, a box yields its place to the others. */
export const REPEATED_FAILURES = 2

/** One live, admitted physical generation. */
export interface RunningStartup {
  sandboxId: string
  /** Running for longer than {@link SLOW_STARTUP_MS}. */
  slow?: boolean
  /** Its box failed at least {@link REPEATED_FAILURES} times in a row. */
  failing?: boolean
}

/** The startups that occupy a slot. A slow one gives its slot back, so that it
 * cannot hold up the others, but at most as many as the host has slots: twice
 * the limit is the most that ever runs at once. */
export function startupsInSlots(starting: readonly RunningStartup[], limit: number): Set<string> {
  const slow = new Set(starting.filter((start) => start.slow).map((start) => start.sandboxId))
  const released = new Set([...slow].slice(0, limit))
  return new Set(starting.map((start) => start.sandboxId).filter((id) => !released.has(id)))
}

/** CPU quotas are ceilings, not exclusive reservations. Squads share the host. */
export function evaluateHostCapacity(
  cpus: number | undefined,
  active: readonly string[],
  incoming: readonly string[]
): HostCapacityDecision {
  return evaluateHostBoxCounts(cpus, new Set(active).size, new Set([...active, ...incoming]).size)
}

/** Also supports atomic replacement of planned demand with actual resources. */
export function evaluateHostBoxCounts(
  cpus: number | undefined,
  currentCount: number,
  projectedCount: number
): HostCapacityDecision {
  const known = cpus !== undefined && Number.isSafeInteger(cpus) && cpus > 0
  return {
    allowed: true,
    reason: !known ? 'unknown' : projectedCount <= currentCount ? 'already-accounted' : 'available',
    ...(known ? { cpus } : {}),
    activeBoxes: currentCount,
    projectedBoxes: projectedCount,
    startupLimit: hostStartupLimit(cpus),
  }
}

/** Only live, admitted physical generations occupy startup slots. Same-box
 * retries reuse their slot; queued work and uncertain old generations do not.
 * A `background` start (a warmup, reconcile or prewarm with no execution
 * waiting on the box) never takes the last free slot: there is no queue, so
 * without this reserve a waiting turn raced every background retry for it.
 * A `failing` start (its box failed repeatedly) does not take it either, and
 * such boxes together never run in more than half the slots. */
export function withHostStartupCapacity(
  capacity: HostCapacityDecision,
  starting: readonly RunningStartup[],
  incoming: readonly string[],
  options: { background?: boolean; failing?: boolean } = {}
): HostCapacityDecision {
  const total = capacity.startupLimit!
  const running = new Set(starting.map((start) => start.sandboxId))
  const added = new Set(incoming.filter((sandboxId) => !running.has(sandboxId)))
  const current = startupsInSlots(starting, total)
  const failing = new Set(starting.filter((start) => start.failing).map((start) => start.sandboxId))
  const limit = total - (options.background || options.failing ? 1 : 0)
  const allowed =
    added.size === 0 ||
    (current.size + added.size <= limit &&
      (!options.failing || failing.size + added.size <= Math.max(1, Math.floor(total / 2))))
  return {
    ...capacity,
    startingBoxes: current.size,
    allowed,
    reason: allowed ? capacity.reason : 'starting',
  }
}
