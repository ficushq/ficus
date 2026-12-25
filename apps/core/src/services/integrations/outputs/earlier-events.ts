import { and, eq, sql } from 'drizzle-orm'
import {
  db,
  integrationOutputEarlierEvents,
  integrationOutputEvents,
  workStreamFlowRuns,
  workStreams,
  type DbTx,
} from '../../../db'
import { createLogger } from '../../../lib/infra/logger'

const log = createLogger('integration-outputs')

/**
 * The events of a pull request that a newly bound stream has not been given yet. One row per event, so
 * progress survives a failed pass, and an event that cannot be decided yet keeps its row while the
 * ones after it go on. It does not depend on how the event that caused the binding is settled.
 */
export type EarlierEvent = Pick<
  typeof integrationOutputEarlierEvents.$inferSelect,
  'workStreamId' | 'eventId' | 'attempts'
>

/** Give up after this many tries (about five hours), so that an event nobody may see is not kept for ever. */
const MAX_ATTEMPTS = 12

/** Record, in the binding's transaction, everything already stored about the event's resource since the flow began. */
export async function recordEarlierEvents(
  tx: DbTx,
  event: typeof integrationOutputEvents.$inferSelect,
  workStreamId: string
): Promise<void> {
  await tx.execute(sql`
    INSERT INTO ${integrationOutputEarlierEvents} (work_stream_id, event_id)
    SELECT ${workStreamFlowRuns.workStreamId}, ${integrationOutputEvents.id}
    FROM ${workStreamFlowRuns}
    JOIN ${workStreams} ON ${workStreams.id} = ${workStreamFlowRuns.workStreamId}
    JOIN ${integrationOutputEvents} ON ${integrationOutputEvents.createdAt} >= ${workStreamFlowRuns.createdAt}
    WHERE ${workStreamFlowRuns.workStreamId} = ${workStreamId}
      AND ${integrationOutputEvents.integration} = ${event.integration}
      AND ${integrationOutputEvents.fact}->>'resourceKey' = ${event.fact.resourceKey}
      AND ${integrationOutputEvents.id} <> ${event.id}
      AND coalesce(${integrationOutputEvents.authority}->>'squadId', ${workStreams.squadId}::text) = ${workStreams.squadId}::text
    ON CONFLICT DO NOTHING`)
}

/** The next events to route, oldest first within a stream, and taking turns between streams. */
export async function listEarlierEvents(limit: number, workStreamId?: string): Promise<EarlierEvent[]> {
  const { workStreamId: stream, eventId, attempts, nextAttemptAt } = integrationOutputEarlierEvents
  const position = sql`row_number() OVER (PARTITION BY ${stream} ORDER BY ${integrationOutputEvents.createdAt}, ${eventId})`
  return db
    .select({ workStreamId: stream, eventId, attempts })
    .from(integrationOutputEarlierEvents)
    .innerJoin(integrationOutputEvents, eq(integrationOutputEvents.id, eventId))
    .where(
      and(
        sql`(${nextAttemptAt} IS NULL OR ${nextAttemptAt} <= clock_timestamp())`,
        workStreamId ? eq(stream, workStreamId) : undefined
      )
    )
    .orderBy(position, integrationOutputEvents.createdAt, eventId)
    .limit(limit)
}

const sameRow = (row: EarlierEvent) =>
  and(
    eq(integrationOutputEarlierEvents.workStreamId, row.workStreamId),
    eq(integrationOutputEarlierEvents.eventId, row.eventId)
  )

/** The event was routed, or never will be. */
export async function settleEarlierEvent(row: EarlierEvent): Promise<void> {
  await db.delete(integrationOutputEarlierEvents).where(sameRow(row))
}

/** The event could not be decided: try again after a backoff that doubles from 30 s to an hour. */
export async function deferEarlierEvent(row: EarlierEvent): Promise<void> {
  if (row.attempts + 1 >= MAX_ATTEMPTS) {
    log.warn(`Gave up routing earlier event ${row.eventId} to work stream ${row.workStreamId}`)
    return settleEarlierEvent(row)
  }
  await db
    .update(integrationOutputEarlierEvents)
    .set({
      attempts: row.attempts + 1,
      nextAttemptAt: sql`clock_timestamp() + interval '30 seconds' * least(power(2, ${row.attempts}::int), 120)`,
    })
    .where(sameRow(row))
}
