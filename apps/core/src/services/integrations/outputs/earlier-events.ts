import { workStreamRef, workStreamTitle } from '@ficus/shared'
import { and, eq, inArray, or, sql } from 'drizzle-orm'
import {
  db,
  githubFeedbackSources,
  integrationOutputEarlierEvents,
  integrationOutputEvents,
  workStreamFlowRuns,
  workStreams,
  type DbTx,
} from '../../../db'

/**
 * The events of a pull request that a newly bound stream has not been given yet. One row per event, so
 * progress survives a failed pass, and an event that cannot be decided yet keeps its row while the
 * ones after it go on. It does not depend on how the event that caused the binding is settled.
 */
export type EarlierEvent = Pick<
  typeof integrationOutputEarlierEvents.$inferSelect,
  'workStreamId' | 'eventId' | 'attempts'
>

/** Tries (about five hours) after which an event that still cannot be decided is not simply tried again. */
export const EARLIER_EVENT_PATIENCE = 12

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

/**
 * Whether the event, or the raw one it is the reviewed copy of, is still owed to the stream. Another
 * worker phase can route it first; it travels with the rest of the backlog all the same.
 */
export async function isOwedEarlierEvent(
  tx: DbTx,
  event: typeof integrationOutputEvents.$inferSelect,
  workStreamId: string
): Promise<boolean> {
  const revisionId = event.fact.github?.revisionId
  const { eventId } = integrationOutputEarlierEvents
  const [row] = await tx
    .select({ eventId })
    .from(integrationOutputEarlierEvents)
    .where(
      and(
        eq(integrationOutputEarlierEvents.workStreamId, workStreamId),
        or(
          eq(eventId, event.id),
          revisionId
            ? inArray(
                eventId,
                tx
                  .select({ id: githubFeedbackSources.eventId })
                  .from(githubFeedbackSources)
                  .where(eq(githubFeedbackSources.revisionId, revisionId))
              )
            : undefined
        )
      )
    )
    .limit(1)
  return !!row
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
  await db
    .update(integrationOutputEarlierEvents)
    .set({
      attempts: row.attempts + 1,
      nextAttemptAt: sql`clock_timestamp() + interval '30 seconds' * power(2, least(${row.attempts}::int, 7))`,
    })
    .where(sameRow(row))
}

/**
 * Tell the stream's owner, once per stream, that something a person wrote could not be delivered yet.
 * Only its address is named: the author filter has not let its text through.
 */
export async function reportWaitingEarlierEvent(row: EarlierEvent, url?: string): Promise<void> {
  const { WorkStream } = await import('../../../entities/WorkStream')
  const { InboxMessage } = await import('../../../entities/InboxMessage')
  const { resolveWorkStreamRecipient } = await import('../../squad/work-stream-notifications')
  const stream = await WorkStream.find(row.workStreamId)
  const owner = stream && (await resolveWorkStreamRecipient(stream))
  if (!stream || !owner) return
  await InboxMessage.sendOnce(
    {
      recipientId: owner.id,
      senderType: 'system',
      subject: `Earlier pull request feedback is still waiting: ${workStreamTitle(stream)}`,
      content: [
        `Work ${workStreamRef(stream)} was linked to a pull request that already had comments or reviews. At least one of them could not be checked for about five hours, so the agents working on it have not seen it${url ? `: ${url}` : '.'}`,
        "If the squad's GitHub author filter is on, it waits with the held GitHub feedback until a person reviews it. Otherwise Ficus keeps trying once an hour. This message is sent only once for this work.",
      ].join('\n\n'),
      metadata: { source: 'earlier-feedback-waiting', workStreamId: stream.id, integrationEventId: row.eventId },
      wakeEligible: true,
    },
    `earlier-feedback-waiting:${stream.id}`
  )
}
