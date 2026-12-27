/** What a slot alert knows about a pool's line, and when that line counts as not moving. */

/** Added to every limit: expired claims are swept, and lines are read, only every minute or so. */
export const SLOT_LINE_MARGIN_MS = 5 * 60_000

/**
 * How long a line may go without a grant. Within the pool's claim timeout every
 * holder that does not renew has released or expired, so a unit came free.
 */
export function slotLineLimitMs(claimTimeoutMs: number): number {
  return claimTimeoutMs + SLOT_LINE_MARGIN_MS
}

/** Longest-held claims stored and named per alert. */
export const MAX_NAMED_SLOT_HOLDERS = 5

export interface SlotHolder {
  agentId: string
  since: Date
  renewals: number
  /** Set when the claim is on another host-shared pool of the squad, which uses the same host budget. */
  poolKey?: string
}

/** A waiter that priority and its place in the line no longer explain. */
export interface OverlongSlotWait {
  agentId: string
  queuedAt: string
  /** Place in the line when it joined, first come first served. */
  place: number
  limitMs: number
}

/**
 * Facts of one slot pool's line. Another squad's agents, streams and pools are
 * never named, only how many host units they hold.
 */
export interface SlotCapacityWaitDetails {
  poolKey: string
  queuedCount: number
  oldestQueuedAt: string
  /** When somebody in the current line was last granted a slot, or when the line began if that is later. */
  stillSince: string
  overlongWait?: OverlongSlotWait
  claimTimeoutMs: number
  /** The pool's effective capacity and its live claims. */
  capacity: number
  activeCount: number
  hostShared: boolean
  /** Host-shared pools with an enforced machine host budget only. */
  hostCapacity?: number
  hostActiveCount?: number
  hostHeldByOtherSquads?: number
  /** This squad's claims that take a unit from the line, longest held first; IDs and times only. */
  holderCount: number
  holders: { agentId: string; since: string; renewals: number; poolKey?: string }[]
  /** Since when a reported line moves again; the period ends once that has lasted. */
  movingSince?: string
}

export function isSlotLineStill(details: SlotCapacityWaitDetails, now: Date): boolean {
  return now.getTime() - new Date(details.stillSince).getTime() >= slotLineLimitMs(details.claimTimeoutMs)
}

/** Whether a manager should hear about this line: nobody gets a slot, or one agent is passed over. */
export function isSlotLineReportable(details: SlotCapacityWaitDetails, now: Date): boolean {
  return isSlotLineStill(details, now) || details.overlongWait !== undefined
}

/**
 * A reported period ends only after the line moved for as long as it may stand
 * still, and only if it is not halfway to standing still again. So neither one
 * grant nor a line that forms again right after it starts a second period.
 */
export function isSlotPeriodOver(input: {
  movingSince: Date
  /** Absent when nobody waits. */
  stillSince?: Date | undefined
  claimTimeoutMs: number
  now: Date
}): boolean {
  const limit = slotLineLimitMs(input.claimTimeoutMs)
  const still = input.stillSince ? input.now.getTime() - input.stillSince.getTime() : 0
  return input.now.getTime() - input.movingSince.getTime() >= limit && still < limit / 2
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const count = (value: unknown) => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0)

export function storedDate(value: unknown): Date | undefined {
  const date = new Date(typeof value === 'string' ? value : NaN)
  return Number.isNaN(date.getTime()) ? undefined : date
}

/** Read the stored holders back, keeping only well-formed entries. */
export function parseSlotHolders(details: Record<string, unknown>): { holders: SlotHolder[]; count: number } {
  const stored = Array.isArray(details.holders) ? details.holders.slice(0, MAX_NAMED_SLOT_HOLDERS) : []
  const holders = stored.flatMap((entry): SlotHolder[] => {
    const value = (entry ?? {}) as Record<string, unknown>
    const since = storedDate(value.since)
    if (!since || typeof value.agentId !== 'string' || !UUID.test(value.agentId)) return []
    return [
      {
        agentId: value.agentId,
        since,
        renewals: count(value.renewals),
        ...(typeof value.poolKey === 'string' ? { poolKey: value.poolKey } : {}),
      },
    ]
  })
  return { holders, count: Math.max(count(details.holderCount), holders.length) }
}

/** Read the stored overlong wait back, if it is well-formed. */
export function parseOverlongSlotWait(
  details: Record<string, unknown>
): { agentId: string; queuedAt: Date; place: number; limitMs: number } | undefined {
  const value = (details.overlongWait ?? {}) as Record<string, unknown>
  const queuedAt = storedDate(value.queuedAt)
  const place = count(value.place)
  const limitMs = count(value.limitMs)
  if (!queuedAt || !place || !limitMs || typeof value.agentId !== 'string' || !UUID.test(value.agentId))
    return undefined
  return { agentId: value.agentId, queuedAt, place, limitMs }
}
