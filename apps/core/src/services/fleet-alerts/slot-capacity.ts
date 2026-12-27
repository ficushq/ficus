import { priorityRank } from '@ficus/shared'
import { sql } from 'drizzle-orm'
import { db } from '../../db'
import { createLogger } from '../../lib/infra/logger'
import { effectivePoolCapacity, loadHostGroup, resolveHostBudget } from '../slots/host-budget'
import { SLOT_WAIT_AGING_INTERVAL_MS } from '../slots/queue-order'
import {
  isSlotLineReportable,
  MAX_NAMED_SLOT_HOLDERS,
  SLOT_LINE_MARGIN_MS,
  type OverlongSlotWait,
  type SlotCapacityWaitDetails,
} from './slot-line'
import { listOpenSlotCapacityWaitPoolIds, observeSlotCapacityWait, type SlotCapacityWaitObservation } from './store'

const log = createLogger('fleet-slot-capacity')

/** After this long, aging has lifted even a low-priority waiter to the top, and only its place counts. */
const FULL_AGING_MS = priorityRank('critical') * SLOT_WAIT_AGING_INTERVAL_MS

/**
 * The longest wait that priority and a place in the line explain. Newer work
 * may pass a waiter until aging has lifted it to the top. From then on every
 * claim timeout frees each unit once, so the waiter at place 3 of a pool with
 * two units needs two rounds.
 */
export function slotWaitLimitMs(input: { place: number; capacity: number; claimTimeoutMs: number }): number {
  const rounds = Math.ceil(input.place / Math.max(1, input.capacity))
  return FULL_AGING_MS + rounds * input.claimTimeoutMs + SLOT_LINE_MARGIN_MS
}

export interface SlotQueueReading {
  poolId: string
  squadId: string
  details: SlotCapacityWaitDetails
}

interface QueueRow extends Record<string, unknown> {
  poolId: string
  squadId: string
  poolKey: string
  capacity: number
  capacityFollowsHost: boolean
  hostShared: boolean
  claimTimeoutMs: number
  queuedCount: number
  oldestQueuedAt: Date | string
  lastGrantedAt: Date | string | null
  activeCount: number
}

interface WaiterRow extends Record<string, unknown> {
  agentId: string
  queuedAt: Date | string
  place: number
}

interface HolderRow extends Record<string, unknown> {
  agentId: string
  since: Date | string
  renewals: number
  poolKey: string
  total: number
}

/** The longest wait of a pool that is past its limit. The place is the one the waiter had when it joined. */
async function readOverlongWait(
  row: QueueRow,
  capacity: number,
  now: Date
): Promise<{ overlongWait?: OverlongSlotWait }> {
  const claimTimeoutMs = Number(row.claimTimeoutMs)
  const shortest = slotWaitLimitMs({ place: 1, capacity, claimTimeoutMs })
  if (now.getTime() - new Date(row.oldestQueuedAt).getTime() < shortest) return {}
  const waiters = await db.execute<WaiterRow>(sql`
    SELECT waiter.owner_agent_id AS "agentId", waiter.queued_at AS "queuedAt",
      (SELECT count(*)::int + 1 FROM slot_waiters AS ahead
        WHERE ahead.pool_id = waiter.pool_id AND ahead.enqueue_sequence < waiter.enqueue_sequence
          AND (ahead.ended_at IS NULL OR ahead.ended_at > waiter.queued_at)) AS place
    FROM slot_waiters AS waiter
    JOIN agents AS owner ON owner.id = waiter.owner_agent_id AND owner.squad_id = ${row.squadId}::uuid
    WHERE waiter.pool_id = ${row.poolId}::uuid
      AND waiter.status = 'queued' AND waiter.ended_at IS NULL AND waiter.resulting_claim_id IS NULL
      AND waiter.queued_at <= ${new Date(now.getTime() - shortest).toISOString()}::timestamptz
      AND owner.status NOT IN ('dormant', 'terminated')
    ORDER BY waiter.queued_at, waiter.id
  `)
  for (const waiter of waiters) {
    const queuedAt = new Date(waiter.queuedAt)
    const limitMs = slotWaitLimitMs({ place: waiter.place, capacity, claimTimeoutMs })
    if (now.getTime() - queuedAt.getTime() >= limitMs)
      return {
        overlongWait: { agentId: waiter.agentId, queuedAt: queuedAt.toISOString(), place: waiter.place, limitMs },
      }
  }
  return {}
}

/** The squad's own claims that take a unit from this line: the pool's, and with a host budget its other host-shared pools'. */
async function readHolders(
  row: QueueRow,
  hostBudget: boolean,
  now: Date
): Promise<Pick<SlotCapacityWaitDetails, 'holderCount' | 'holders'>> {
  const rows = await db.execute<HolderRow>(sql`
    SELECT claim.owner_agent_id AS "agentId", claim.claimed_at AS since, claim.renewal_count AS renewals,
      pool.key AS "poolKey", (count(*) OVER ())::int AS total
    FROM slot_claims AS claim
    JOIN slot_pools AS pool ON pool.id = claim.pool_id
    WHERE pool.squad_id = ${row.squadId}::uuid AND pool.unregistered_at IS NULL
      AND ${hostBudget ? sql`(pool.id = ${row.poolId}::uuid OR pool.host_shared)` : sql`pool.id = ${row.poolId}::uuid`}
      AND claim.status = 'active' AND claim.expires_at > ${now.toISOString()}::timestamptz
    ORDER BY claim.claimed_at, claim.id
    LIMIT ${MAX_NAMED_SLOT_HOLDERS}
  `)
  return {
    holderCount: rows[0]?.total ?? 0,
    holders: rows.map((holder) => ({
      agentId: holder.agentId,
      since: new Date(holder.since).toISOString(),
      renewals: holder.renewals,
      ...(holder.poolKey === row.poolKey ? {} : { poolKey: holder.poolKey }),
    })),
  }
}

/**
 * Every enforced pool of a live squad with a line: its length, when it last
 * moved, whether one agent is passed over, and who holds capacity. Waiters of
 * dormant, terminated or foreign owners are left out, matching the work-stream
 * slot-wait projection.
 */
export async function readSlotQueues(now: Date): Promise<SlotQueueReading[]> {
  const at = now.toISOString()
  const rows = await db.execute<QueueRow>(sql`
    SELECT pool.id AS "poolId", pool.squad_id AS "squadId", pool.key AS "poolKey", pool.capacity,
      pool.capacity_follows_host AS "capacityFollowsHost", pool.host_shared AS "hostShared",
      pool.claim_timeout_ms AS "claimTimeoutMs",
      count(*)::int AS "queuedCount", min(waiter.queued_at) AS "oldestQueuedAt",
      (SELECT max(claim.claimed_at) FROM slot_claims AS claim WHERE claim.pool_id = pool.id) AS "lastGrantedAt",
      (SELECT count(*)::int FROM slot_claims AS claim
        WHERE claim.pool_id = pool.id AND claim.status = 'active'
          AND claim.expires_at > ${at}::timestamptz) AS "activeCount"
    FROM slot_pools AS pool
    JOIN squads AS squad ON squad.id = pool.squad_id AND squad.status = 'active' AND squad.archived_at IS NULL
    JOIN slot_waiters AS waiter ON waiter.pool_id = pool.id
    JOIN agents AS owner ON owner.id = waiter.owner_agent_id AND owner.squad_id = pool.squad_id
    WHERE pool.unregistered_at IS NULL AND pool.disabled_at IS NULL
      AND waiter.status = 'queued' AND waiter.ended_at IS NULL AND waiter.resulting_claim_id IS NULL
      AND waiter.queued_at <= ${at}::timestamptz
      AND owner.status NOT IN ('dormant', 'terminated')
    GROUP BY pool.id
    ORDER BY pool.id
  `)
  const readings: SlotQueueReading[] = []
  for (const row of rows) {
    const budget = row.hostShared ? await resolveHostBudget(db, row.squadId) : null
    const host = budget ? await loadHostGroup(db, budget, now) : null
    const capacity = effectivePoolCapacity(row, budget)
    const oldestQueuedAt = new Date(row.oldestQueuedAt)
    const lastGrantedAt = row.lastGrantedAt ? new Date(row.lastGrantedAt) : undefined
    readings.push({
      poolId: row.poolId,
      squadId: row.squadId,
      details: {
        poolKey: row.poolKey,
        queuedCount: Number(row.queuedCount),
        oldestQueuedAt: oldestQueuedAt.toISOString(),
        stillSince: (lastGrantedAt && lastGrantedAt > oldestQueuedAt ? lastGrantedAt : oldestQueuedAt).toISOString(),
        ...(await readOverlongWait(row, capacity, now)),
        claimTimeoutMs: Number(row.claimTimeoutMs),
        capacity,
        activeCount: Number(row.activeCount),
        hostShared: row.hostShared,
        ...(budget && host
          ? {
              hostCapacity: budget.capacity,
              hostActiveCount: host.activeCount,
              hostHeldByOtherSquads: Math.max(0, host.activeCount - (host.heldBySquad.get(row.squadId) ?? 0)),
            }
          : {}),
        ...(await readHolders(row, budget !== null, now)),
      },
    })
  }
  return readings
}

export interface SlotCapacityReconcileDeps {
  readQueues?: (now: Date) => Promise<SlotQueueReading[]>
  listOpenPoolIds?: () => Promise<string[]>
  observe?: (input: SlotCapacityWaitObservation) => Promise<string | undefined>
}

/**
 * Open or refresh an incident for each pool whose line is not moving, and tell
 * the open ones whose line moves again. This never claims, cancels or reorders
 * anything.
 */
export async function reconcileSlotCapacityWaits(
  input: { now: Date },
  deps: SlotCapacityReconcileDeps = {}
): Promise<void> {
  const observe = deps.observe ?? observeSlotCapacityWait
  const [readings, open] = await Promise.all([
    (deps.readQueues ?? readSlotQueues)(input.now),
    (deps.listOpenPoolIds ?? listOpenSlotCapacityWaitPoolIds)(),
  ])
  const byPool = new Map(readings.map((reading) => [reading.poolId, reading]))
  const reported = readings.filter((reading) => isSlotLineReportable(reading.details, input.now))
  const reportedIds = new Set(reported.map((reading) => reading.poolId))
  await Promise.all([
    ...reported.map((reading) =>
      observe({ status: 'waiting', ...reading, now: input.now }).catch((error) =>
        log.warn(`Recording the line of slot pool ${reading.poolId} failed:`, error)
      )
    ),
    ...open
      .filter((poolId) => !reportedIds.has(poolId))
      .map((poolId) => {
        const line = byPool.get(poolId)?.details
        return observe({
          status: 'moving',
          poolId,
          ...(line ? { stillSince: new Date(line.stillSince) } : {}),
          now: input.now,
        }).catch((error) => log.warn(`Updating the incident of slot pool ${poolId} failed:`, error))
      }),
  ])
}
