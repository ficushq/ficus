/** Who a squad stall is about: which agent, on which work stream, since when. */
export interface StalledWork {
  agentId?: string
  workStreamId?: string
  /** Its last progress, or when it became ready to run. */
  since: Date
  /** The tool call that is far past its limit, when that is what it is stuck in. */
  toolName?: string
}

/** How many an alert names; the rest are counted. */
export const MAX_NAMED_STALLED_WORK = 5

/**
 * The work that made no progress since `cutoff`, longest first, one entry per agent and stream. An
 * agent's own entry (a queued turn, unread mail, an overdue call) adds nothing when its stream is
 * listed; a stream that only just became ready is not, so it hides nothing.
 */
export function stalledWorkBefore(cutoff: Date, items: readonly StalledWork[]): StalledWork[] {
  const byWork = new Map<string, StalledWork>()
  const withStream = new Set(
    items.flatMap((item) => (item.workStreamId && item.agentId && item.since <= cutoff ? [item.agentId] : []))
  )
  const toolByAgent = new Map(
    items.flatMap((item) => (item.agentId && item.toolName ? [[item.agentId, item.toolName] as const] : []))
  )
  for (const item of items) {
    if (item.since > cutoff || (!item.agentId && !item.workStreamId)) continue
    if (item.agentId && !item.workStreamId && withStream.has(item.agentId)) continue
    const key = `${item.agentId ?? ''}:${item.workStreamId ?? ''}`
    const known = byWork.get(key)
    if (known && known.since <= item.since) continue
    const toolName = item.agentId ? toolByAgent.get(item.agentId) : undefined
    byWork.set(key, { ...item, ...(toolName ? { toolName } : {}) })
  }
  return [...byWork.values()].sort((a, b) => a.since.getTime() - b.since.getTime())
}

/** What an incident stores: IDs and times only. Names are looked up when the alert is delivered. */
export function stalledWorkDetails(items: readonly StalledWork[]) {
  if (!items.length) return {}
  return {
    stalledCount: items.length,
    stalled: items.slice(0, MAX_NAMED_STALLED_WORK).map((item) => ({ ...item, since: item.since.toISOString() })),
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/i
const uuid = (value: unknown) => (typeof value === 'string' && UUID.test(value) ? value : undefined)

/** Read {@link stalledWorkDetails} back, keeping only well-formed entries. */
export function parseStalledWork(details: Record<string, unknown>): { items: StalledWork[]; count: number } {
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
      },
    ]
  })
  const count =
    typeof details.stalledCount === 'number' && Number.isSafeInteger(details.stalledCount) ? details.stalledCount : 0
  return { items, count: Math.max(count, items.length) }
}
