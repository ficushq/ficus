/** Maximum silence after an attributed start, assistant step or successful completion. */
export const FOREGROUND_PROGRESS_WINDOW_MS = 30 * 60_000

/** Who a squad stall is about: which agent, on which work stream, since when. */
export interface StalledWork {
  agentId?: string
  workStreamId?: string
  /** Its last progress, or when it became ready to run. */
  since: Date
  /** The tool call it is stuck in: far past its limit, or see `noAnswer`. */
  toolName?: string
  /** That call is within its limit, but no box answers for its command. */
  noAnswer?: true
  /** How many counted items this stands for, when it is not one. Zero for something counted elsewhere. */
  items?: number
}

/** Counted work that has no line of its own in the list of stalled work. */
export interface UnlistedWork {
  /** Became ready so recently that it is not stalled. */
  recent?: number
  /** Overdue schedules: they belong to no agent or stream until they run. */
  schedules?: number
}

/** How many an alert names; the rest are counted. */
export const MAX_NAMED_STALLED_WORK = 5

/**
 * The work that made no progress since `cutoff`, longest first, one entry per agent and stream. An
 * agent's own entry (a queued turn, unread mail, an overdue call) adds nothing when its stream is
 * listed, except to its number of items; a stream that only just became ready is not, so it hides nothing.
 */
export function stalledWorkBefore(cutoff: Date, items: readonly StalledWork[]): StalledWork[] {
  const byWork = new Map<string, StalledWork>()
  const itemsOf = new Map<string, number>()
  const keyOf = (item: StalledWork) => `${item.agentId ?? ''}:${item.workStreamId ?? ''}`
  const withStream = new Map(
    items.flatMap((item) =>
      item.workStreamId && item.agentId && item.since <= cutoff ? [[item.agentId, keyOf(item)] as const] : []
    )
  )
  const toolByAgent = new Map(
    items.flatMap(({ agentId, toolName, noAnswer }) =>
      agentId && toolName ? [[agentId, { toolName, ...(noAnswer ? { noAnswer } : {}) }] as const] : []
    )
  )
  for (const item of items) {
    if (item.since > cutoff || (!item.agentId && !item.workStreamId)) continue
    const listedAs = item.agentId && !item.workStreamId ? withStream.get(item.agentId) : undefined
    const key = listedAs ?? keyOf(item)
    itemsOf.set(key, (itemsOf.get(key) ?? 0) + (item.items ?? 1))
    if (listedAs) continue
    const known = byWork.get(key)
    if (known && known.since <= item.since) continue
    byWork.set(key, { ...item, ...(item.agentId ? toolByAgent.get(item.agentId) : {}) })
  }
  return [...byWork]
    .map(([key, { items: _, ...item }]) => {
      const count = itemsOf.get(key)!
      return count > 1 ? { ...item, items: count } : item
    })
    .sort((a, b) => a.since.getTime() - b.since.getTime())
}

/** What an incident stores: IDs and times only. Names are looked up when the alert is delivered. */
export function stalledWorkDetails(items: readonly StalledWork[], unlisted: UnlistedWork = {}) {
  return {
    ...(items.length
      ? {
          stalledCount: items.length,
          stalled: items.slice(0, MAX_NAMED_STALLED_WORK).map((item) => ({ ...item, since: item.since.toISOString() })),
        }
      : {}),
    ...(unlisted.recent || unlisted.schedules ? { unlisted } : {}),
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/i
const uuid = (value: unknown) => (typeof value === 'string' && UUID.test(value) ? value : undefined)
const count = (value: unknown) => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0)

/** Read {@link stalledWorkDetails} back, keeping only well-formed entries. */
export function parseStalledWork(details: Record<string, unknown>): {
  items: StalledWork[]
  count: number
  unlisted: Required<UnlistedWork>
} {
  const stored = Array.isArray(details.stalled) ? details.stalled.slice(0, MAX_NAMED_STALLED_WORK) : []
  const items = stored.flatMap((entry): StalledWork[] => {
    const value = (entry ?? {}) as Record<string, unknown>
    const since = new Date(typeof value.since === 'string' ? value.since : NaN)
    const agentId = uuid(value.agentId)
    const workStreamId = uuid(value.workStreamId)
    if (Number.isNaN(since.getTime()) || (!agentId && !workStreamId)) return []
    const toolName = typeof value.toolName === 'string' && TOOL_NAME.test(value.toolName) ? value.toolName : undefined
    return [
      {
        since,
        ...(agentId ? { agentId } : {}),
        ...(workStreamId ? { workStreamId } : {}),
        ...(toolName ? { toolName } : {}),
        ...(toolName && value.noAnswer === true ? { noAnswer: true as const } : {}),
        ...(count(value.items) > 1 ? { items: count(value.items) } : {}),
      },
    ]
  })
  const unlisted = (details.unlisted ?? {}) as Record<string, unknown>
  return {
    items,
    count: Math.max(count(details.stalledCount), items.length),
    unlisted: { recent: count(unlisted.recent), schedules: count(unlisted.schedules) },
  }
}
