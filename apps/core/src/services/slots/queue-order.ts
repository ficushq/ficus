import { priorityRank } from '@ficus/shared'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { slotPools, slotWaiters, workStreams, type db, type DbTx } from '../../db'
import { loadCurrentWorkStreamRouting } from '../workflows/current-routing-store'

type Reader = typeof db | DbTx
type SlotWaiterRow = typeof slotWaiters.$inferSelect

/**
 * A waiter gains one priority level for each full interval it has been queued,
 * up to critical. Without it a low-priority waiter never reaches the front of
 * a pool that higher-priority work keeps busy. Within a level the order is
 * still first come, so an aged waiter goes ahead of newer waiters of the level
 * it has reached.
 */
export const SLOT_WAIT_AGING_INTERVAL_MS = 30 * 60 * 1000
const TOP_RANK = priorityRank('critical')

/** Work-stream priority rank after aging. */
export function agedSlotRank(baseRank: number, queuedAt: Date, now: Date): number {
  const waited = Math.max(0, now.getTime() - queuedAt.getTime())
  return Math.min(TOP_RANK, baseRank + Math.floor(waited / SLOT_WAIT_AGING_INTERVAL_MS))
}

export interface RankedSlotWaiter {
  waiter: SlotWaiterRow
  rank: number
}

async function databaseClock(reader: Reader): Promise<Date> {
  const [clock] = await reader.execute<{ now: Date }>(sql`SELECT date_trunc('milliseconds', clock_timestamp()) AS now`)
  if (!clock) throw new Error('Unable to read slot database clock')
  return new Date(clock.now)
}

/**
 * Queued waiters of the given pools, best first.
 *
 * An agent competes at the highest stored priority of its active work streams
 * in the pool's squad where it is crew or a current workflow actor, raised by aging. Agents without active work use
 * normal priority. Ties preserve enqueue order. Read current
 * membership/priorities in the caller's transaction at grant time; no execution
 * timing or priority snapshot is needed.
 */
export async function rankedSlotWaiters(reader: Reader, poolIds: string[], now: Date): Promise<RankedSlotWaiter[]> {
  if (poolIds.length === 0) return []
  const waiters = await reader
    .select()
    .from(slotWaiters)
    .where(and(inArray(slotWaiters.poolId, poolIds), eq(slotWaiters.status, 'queued')))
    .orderBy(asc(slotWaiters.enqueueSequence), asc(slotWaiters.id))
  if (waiters.length === 0) return []

  const streams = await reader
    .select({
      poolId: slotPools.id,
      id: workStreams.id,
      priority: workStreams.priority,
      crew: workStreams.agentIds,
      legacyAssignee: workStreams.assigneeAgentId,
    })
    .from(slotPools)
    .innerJoin(workStreams, eq(workStreams.squadId, slotPools.squadId))
    .where(and(inArray(slotPools.id, poolIds), eq(workStreams.status, 'active')))
  const routing = await loadCurrentWorkStreamRouting(reader, [...new Set(streams.map(({ id }) => id))])
  const base = new Map<string, number>()
  for (const stream of streams) {
    const run = routing.get(stream.id)
    const actors = run
      ? [...run.attempts.map((attempt) => attempt.agentId), run.delivery?.agentId]
      : [stream.legacyAssignee]
    const rank = priorityRank(stream.priority)
    // This is priority, not permission to wake or advance a held actor. Crew
    // remain eligible even when they are not the current attempt participant.
    for (const agentId of [...(stream.crew ?? []), ...actors]) {
      if (!agentId) continue
      const key = `${stream.poolId}:${agentId}`
      base.set(key, Math.max(base.get(key) ?? rank, rank))
    }
  }
  // Stable sort preserves the database's sequence/id ordering within each rank.
  return waiters
    .map((waiter) => ({
      waiter,
      rank: agedSlotRank(
        base.get(`${waiter.poolId}:${waiter.ownerAgentId}`) ?? priorityRank('normal'),
        waiter.queuedAt,
        now
      ),
    }))
    .sort((a, b) => b.rank - a.rank)
}

/** One pool's queued waiters in grant order. `now` defaults to the database clock. */
export async function orderedSlotWaiters(reader: Reader, pool: { id: string }, now?: Date): Promise<SlotWaiterRow[]> {
  return (await rankedSlotWaiters(reader, [pool.id], now ?? (await databaseClock(reader)))).map(({ waiter }) => waiter)
}
