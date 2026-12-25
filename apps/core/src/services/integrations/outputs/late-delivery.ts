/**
 * Events that arrived late come in bunches: everything an outage or an upgrade held back. They are held
 * until no more arrive for the same work stream (or recipient) and then delivered together, so a backlog
 * wakes an agent a few times at most instead of once per event.
 *
 * The earlier events of a pull request that was just bound to a stream (`backlog` deliveries, see
 * earlier-events.ts) are delivered together in the same way, once all of them have been routed.
 */
import { and, eq, inArray, sql } from 'drizzle-orm'
import { chatSendReceipts, db, inbox, integrationOutputDeliveries, integrationOutputEvents } from '../../../db'

/** Delivered once nothing late has arrived for this long... */
const QUIET = sql`interval '60 seconds'`
/** ...or once the oldest one has waited this long. */
const LONGEST_HOLD = sql`interval '5 minutes'`
/** One turn's worth of events. The rest follows in the next pass. */
const MAX_BATCH_CHARS = 60_000

/** Whether a delivery travels with others in one turn. For a query over deliveries joined with their events. */
export const deliveredTogether = () =>
  sql<boolean>`(${integrationOutputEvents.fact}->'late' IS NOT NULL OR ${integrationOutputDeliveries.backlog})`

/** For a query over deliveries joined with their events. */
export const lateDeliveryHeld = () => sql`(${lateEventHeld()} OR ${backlogHeld()})`

/** Until every earlier event had its first try. One that has to be tried again does not hold up the rest. */
const backlogHeld = () => sql`(${integrationOutputDeliveries.backlog}
  AND EXISTS (SELECT 1 FROM integration_output_earlier_events owed
    WHERE owed.work_stream_id = ${integrationOutputDeliveries.workStreamId} AND owed.next_attempt_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM integration_output_deliveries waiting
    WHERE waiting.work_stream_id = ${integrationOutputDeliveries.workStreamId}
      AND waiting.status IN ('pending', 'queued') AND waiting.backlog AND waiting.created_at < now() - ${LONGEST_HOLD}))`

const lateEventHeld = () => sql`(${integrationOutputEvents.fact}->'late' IS NOT NULL
  AND EXISTS (SELECT 1 FROM integration_output_deliveries recent
    JOIN integration_output_events recent_event ON recent_event.id = recent.event_id
    WHERE recent.work_stream_id = ${integrationOutputDeliveries.workStreamId}
      AND recent_event.fact->'late' IS NOT NULL AND recent.created_at > now() - ${QUIET})
  AND NOT EXISTS (SELECT 1 FROM integration_output_deliveries waiting
    JOIN integration_output_events waiting_event ON waiting_event.id = waiting.event_id
    WHERE waiting.work_stream_id = ${integrationOutputDeliveries.workStreamId}
      AND waiting.status IN ('pending', 'queued')
      AND waiting_event.fact->'late' IS NOT NULL AND waiting.created_at < now() - ${LONGEST_HOLD}))`

/** For a query over inbox rows: the same rule per recipient, for notices outside a workflow. */
export const lateNoticeHeld = () => sql`(${inbox.metadata}->'late' IS NOT NULL
  AND EXISTS (SELECT 1 FROM inbox recent
    WHERE recent.recipient_type = 'agent' AND recent.recipient_id = ${inbox.recipientId}
      AND recent.metadata->'late' IS NOT NULL AND recent.created_at > now() - ${QUIET})
  AND NOT EXISTS (SELECT 1 FROM inbox waiting
    WHERE waiting.recipient_type = 'agent' AND waiting.recipient_id = ${inbox.recipientId}
      AND waiting.read_at IS NULL AND waiting.delivered_at IS NULL
      AND waiting.metadata->'late' IS NOT NULL AND waiting.created_at < now() - ${LONGEST_HOLD}))`

/** The leading messages that fit one turn; always at least one. */
export function fitOneTurn<T>(items: readonly T[], length: (item: T) => number): T[] {
  let total = 0
  const end = items.findIndex((item, index) => {
    total += length(item)
    return index > 0 && total > MAX_BATCH_CHARS
  })
  return end < 0 ? [...items] : items.slice(0, end)
}

/**
 * Which of these sends already have a receipt. A batch accepts one for every item and fails as a whole
 * when one exists, so such an item is settled by its own delivery instead.
 */
export async function sendsWithReceipt(agentId: string, clientIds: readonly string[]): Promise<Set<string>> {
  if (!clientIds.length) return new Set()
  const rows = await db
    .select({ clientId: chatSendReceipts.clientId })
    .from(chatSendReceipts)
    .where(and(eq(chatSendReceipts.agentId, agentId), inArray(chatSendReceipts.clientId, [...clientIds])))
  return new Set(rows.map((row) => row.clientId))
}

/** Deliver a stream's late events with one turn per recipient. What is left out stays queued. */
export async function deliverLateOutputs(
  workStreamId: string,
  prepared: ReadonlyArray<{ deliveryId: string; agentId: string; inboxId: string }>
): Promise<void> {
  if (!prepared.length) return
  const rows = await db
    .select({ id: inbox.id, length: sql<number>`length(${inbox.content})` })
    .from(inbox)
    .where(
      inArray(
        inbox.id,
        prepared.map((row) => row.inboxId)
      )
    )
  const lengths = new Map(rows.map((row) => [row.id, row.length]))
  const { deliverInboxMessagesToAgent } = await import('../../inbox/inboxDelivery')
  for (const agentId of new Set(prepared.map((row) => row.agentId))) {
    const own = prepared.filter((row) => row.agentId === agentId)
    await deliverInboxMessagesToAgent(agentId, [], {
      workStreamId,
      prepared: fitOneTurn(own, (row) => lengths.get(row.inboxId) ?? 0),
    }).catch(() => undefined) // The deliveries stay queued; the next pass checks and sends them again.
  }
}
