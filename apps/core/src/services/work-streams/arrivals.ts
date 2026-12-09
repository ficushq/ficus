import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import type {
  AgentAwaitingCapacity,
  AwaitingCapacityItem,
  IntegrationOutputFact,
  WorkStreamArrivalKind,
  WorkStreamArrivalOrigin,
} from '@ficus/shared'
import {
  db,
  inbox,
  integrationOutputDeliveries,
  integrationOutputEvents,
  workflowBindings,
  workStreamArrivals,
  workStreamFlowRuns,
  workStreams,
} from '../../db'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { createLogger } from '../../lib/infra/logger'
import { collectWorkStreamAgentIds } from './agent-ids'
import type { DbHandle } from './waits'

/**
 * The arrivals ledger (docs/wiki/workflows.md, "Arrivals and capacity"): every answer, decision,
 * message and code-host event accepted for a live work stream is recorded here in the transaction
 * that accepts it, for active and parked streams alike. A row points at the record that holds the
 * content (an inbox row, an integration delivery, a flow transition); nothing is copied.
 *
 * Phase 1 changes nothing about who runs: the ledger is read for the derived `capacity` field and
 * for the held-messages line in an agent's chat. Whether an arrival is still pending is decided by
 * its referent (the inbox row still undelivered, the delivery still pending), so a delivery path
 * that does not settle the ledger cannot leave a stale held item; {@link settleArrivals} persists
 * what the referents already say.
 */

const log = createLogger('work-stream-arrivals')

export interface ArrivalsChanged {
  workStreamId: string
  squadId: string
  agentIds: string[]
  parked?: boolean
}

const LIVE_STATUSES = ['active', 'queued'] as const
const isUuid = (value: unknown): value is string => typeof value === 'string' && z.uuid().safeParse(value).success

/** Inbox metadata can come from a caller; only a value the int4 column holds is recorded. */
export function attemptIdOf(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= 2_147_483_647
    ? (value as number)
    : null
}

/** Sources whose inbox rows are not arrivals in their own right. */
const NOT_ARRIVALS = new Set([
  // The acceptance copy of an integration delivery: the delivery is the arrival.
  'integration-output',
])

const KIND_BY_SOURCE: Record<string, WorkStreamArrivalKind> = {
  'agent-question-answer': 'answer',
  'workflow-wait-resolution': 'wait-resolved',
  workflow: 'assignment',
  'merge-review-approval': 'merge-approval',
  'delivery-readiness': 'delivery-readiness',
  'integration-notification': 'code-host-event',
}

export interface InboxArrivalInput {
  id: string
  recipientType: string
  recipientId: string
  senderType: string
  metadata: Record<string, unknown> | null
}

/** What an inbox row is as an arrival, or null when it is not one. Pure. */
export function classifyInboxArrival(
  row: Pick<InboxArrivalInput, 'recipientType' | 'senderType' | 'metadata'>
): { kind: WorkStreamArrivalKind; origin: WorkStreamArrivalOrigin; wantsCapacity: boolean } | null {
  if (row.recipientType !== 'agent') return null
  const source = typeof row.metadata?.source === 'string' ? row.metadata.source : ''
  if (NOT_ARRIVALS.has(source)) return null
  let kind = KIND_BY_SOURCE[source] ?? 'message'
  // Only the server writes answers as a person; an agent's mail is mail, whatever it claims.
  if (kind === 'answer' && row.senderType === 'agent') kind = 'message'
  const origin: WorkStreamArrivalOrigin =
    kind === 'code-host-event' || row.senderType === 'remote'
      ? 'external'
      : row.senderType === 'user' || row.senderType === 'voice_assistant'
        ? 'person'
        : row.senderType === 'agent'
          ? 'agent'
          : 'system'
  return { kind, origin, wantsCapacity: true }
}

/**
 * A code-host event wants capacity unless it is a successful CI run: the delivery instructions
 * already say that needs no action, so it travels with the next batch instead.
 */
export function codeHostEventWantsCapacity(fact: Pick<IntegrationOutputFact, 'output' | 'data'>): boolean {
  return !(fact.output === 'pull_request.ci_completed' && String(fact.data?.state ?? '') === 'success')
}

/**
 * The live stream an agent's inbox row arrives for: the stream the agent is bound to by its flow,
 * otherwise the stream the row names when the recipient is in that stream's crew. Mail about a
 * stream to someone outside its crew (an owner notice, the manager) is not an arrival for it.
 */
async function arrivalStream(store: DbHandle, recipientId: string, metadata: Record<string, unknown> | null) {
  if (!isUuid(recipientId)) return null
  const [binding] = await store
    .select({ workStreamId: workflowBindings.workStreamId })
    .from(workflowBindings)
    .where(eq(workflowBindings.agentId, recipientId))
  const candidate = binding?.workStreamId ?? (isUuid(metadata?.workStreamId) ? metadata.workStreamId : null)
  if (!candidate) return null
  const [stream] = await store
    .select({
      id: workStreams.id,
      squadId: workStreams.squadId,
      status: workStreams.status,
      assigneeAgentId: workStreams.assigneeAgentId,
      agentIds: workStreams.agentIds,
    })
    .from(workStreams)
    .where(eq(workStreams.id, candidate))
  if (!stream || !(LIVE_STATUSES as readonly string[]).includes(stream.status)) return null
  if (!binding && !collectWorkStreamAgentIds(stream).includes(recipientId)) return null
  return stream
}

/**
 * Record an agent inbox row as an arrival. Call inside the transaction that inserts the row, and
 * only for a newly inserted row; emit the returned change after commit. Idempotent per row.
 */
export async function recordInboxArrival(store: DbHandle, row: InboxArrivalInput): Promise<ArrivalsChanged | null> {
  const classified = classifyInboxArrival(row)
  if (!classified) return null
  const stream = await arrivalStream(store, row.recipientId, row.metadata)
  if (!stream) return null
  const metadata = row.metadata ?? {}
  const inserted = await store
    .insert(workStreamArrivals)
    .values({
      workStreamId: stream.id,
      ...classified,
      inboxMessageId: row.id,
      recipientAgentId: row.recipientId,
      attemptId: attemptIdOf(metadata.attemptId),
      questionId: isUuid(metadata.questionId) ? metadata.questionId : null,
    })
    .onConflictDoNothing()
    .returning({ id: workStreamArrivals.id })
  return inserted.length
    ? {
        workStreamId: stream.id,
        squadId: stream.squadId,
        agentIds: [row.recipientId],
        parked: stream.status === 'queued',
      }
    : null
}

/**
 * Record a pending integration delivery as a code-host arrival. Its audience is resolved when it
 * is delivered (as it always was), so the row names no recipient; `audience` is who is told live.
 */
export async function recordDeliveryArrival(
  store: DbHandle,
  input: {
    deliveryId: string
    workStreamId: string
    squadId: string
    fact: Pick<IntegrationOutputFact, 'output' | 'data'>
    audience: string[]
    parked?: boolean
  }
): Promise<ArrivalsChanged | null> {
  const inserted = await store
    .insert(workStreamArrivals)
    .values({
      workStreamId: input.workStreamId,
      kind: 'code-host-event',
      origin: 'external',
      integrationDeliveryId: input.deliveryId,
      wantsCapacity: codeHostEventWantsCapacity(input.fact),
    })
    .onConflictDoNothing()
    .returning({ id: workStreamArrivals.id })
  return inserted.length
    ? {
        workStreamId: input.workStreamId,
        squadId: input.squadId,
        agentIds: [...new Set(input.audience)],
        ...(input.parked !== undefined ? { parked: input.parked } : {}),
      }
    : null
}

/**
 * A person's flow command (a gate decision, a step result, a raised limit, a revision) is applied by
 * the server when it is accepted, so it is recorded as already handled: it is history, not held work.
 */
export async function recordPersonDecisionArrival(
  store: DbHandle,
  input: { workStreamId: string; requestId: string; attemptId?: number | null }
): Promise<void> {
  const now = new Date()
  await store
    .insert(workStreamArrivals)
    .values({
      workStreamId: input.workStreamId,
      kind: 'person-decision',
      origin: 'person',
      flowRequestId: input.requestId,
      attemptId: input.attemptId ?? null,
      wantsCapacity: false,
      state: 'handled',
      settledAt: now,
      arrivedAt: now,
    })
    .onConflictDoNothing()
}

/**
 * Tell watchers the ledger changed, on its own `workStreamArrivals` topic: clients that predate it never
 * subscribe, so an agent message never makes them refetch. Content-free; never throws.
 */
export function emitArrivalsChanged(changes: Array<ArrivalsChanged | null | undefined>): void {
  for (const change of changes) {
    if (!change) continue
    try {
      eventEmitter.emit('workStreamArrivals.changed', change)
    } catch (error) {
      log.warn(`Could not announce arrivals for work stream ${change.workStreamId}`, error)
    }
  }
}

/**
 * The one definition of "still pending": the row says pending, its stream is live and its referent
 * has not been delivered. Used by every read and by {@link settleArrivals}.
 */
const livePending = sql`(
  ${workStreamArrivals.state} = 'pending'
  AND EXISTS (SELECT 1 FROM ${workStreams} s WHERE s.id = ${workStreamArrivals.workStreamId} AND s.status IN ('active', 'queued'))
  AND (
    (${workStreamArrivals.inboxMessageId} IS NOT NULL AND EXISTS (
      SELECT 1 FROM ${inbox} i WHERE i.id = ${workStreamArrivals.inboxMessageId}
        AND i.delivered_at IS NULL AND i.read_at IS NULL))
    OR (${workStreamArrivals.integrationDeliveryId} IS NOT NULL AND EXISTS (
      SELECT 1 FROM ${integrationOutputDeliveries} d WHERE d.id = ${workStreamArrivals.integrationDeliveryId}
        AND d.status IN ('pending', 'queued')))
  )
)`

/**
 * Persist what the referents already say: an arrival whose inbox row was delivered (or read) is
 * delivered, a delivery that was superseded is superseded with its reason, and anything on a
 * finished stream is superseded. Returns the streams that changed so watchers can be told.
 */
export async function settleArrivals(
  store: DbHandle = db,
  workStreamIds?: string[]
): Promise<Array<{ workStreamId: string; recipientAgentId: string | null }>> {
  if (workStreamIds && workStreamIds.length === 0) return []
  // The ledger has no foreign key to work_streams (see schema.ts): rows of a deleted stream go here.
  if (!workStreamIds)
    await store.execute(
      sql`DELETE FROM work_stream_arrivals a WHERE NOT EXISTS (SELECT 1 FROM work_streams s WHERE s.id = a.work_stream_id)`
    )
  const scope = workStreamIds
    ? sql`AND a.work_stream_id IN (${sql.join(
        workStreamIds.map((id) => sql`${id}::uuid`),
        sql`, `
      )})`
    : sql``
  const rows = await store.execute<{ work_stream_id: string; recipient_agent_id: string | null }>(sql`
    UPDATE work_stream_arrivals a SET
      state = CASE
        WHEN s.status NOT IN ('active', 'queued') THEN 'superseded'
        WHEN d.status = 'superseded' THEN 'superseded'
        WHEN a.inbox_message_id IS NOT NULL AND i.id IS NULL THEN 'superseded'
        ELSE 'delivered' END,
      reason = CASE
        WHEN s.status NOT IN ('active', 'queued') THEN 'The work stream ended before this was delivered'
        WHEN d.status = 'superseded' THEN d.reason
        ELSE a.reason END,
      settled_at = now()
    FROM work_streams s, work_stream_arrivals a2
      LEFT JOIN inbox i ON i.id = a2.inbox_message_id
      LEFT JOIN integration_output_deliveries d ON d.id = a2.integration_delivery_id
    WHERE a.id = a2.id AND s.id = a.work_stream_id AND a.state = 'pending' ${scope}
      AND (
        s.status NOT IN ('active', 'queued')
        OR (a.inbox_message_id IS NOT NULL AND (i.id IS NULL OR i.delivered_at IS NOT NULL OR i.read_at IS NOT NULL))
        OR (a.integration_delivery_id IS NOT NULL AND (d.id IS NULL OR d.status NOT IN ('pending', 'queued')))
      )
    RETURNING a.work_stream_id, a.recipient_agent_id`)
  return [...rows].map((row) => ({ workStreamId: row.work_stream_id, recipientAgentId: row.recipient_agent_id }))
}

/** Settle, then tell watchers of every stream whose held items changed. Best-effort. */
export async function settleArrivalsAndAnnounce(workStreamIds?: string[]): Promise<void> {
  try {
    const settled = await settleArrivals(db, workStreamIds)
    if (!settled.length) return
    const byStream = new Map<string, Set<string>>()
    for (const row of settled) {
      const agents = byStream.get(row.workStreamId) ?? new Set<string>()
      if (row.recipientAgentId) agents.add(row.recipientAgentId)
      byStream.set(row.workStreamId, agents)
    }
    const streams = await db
      .select({ id: workStreams.id, squadId: workStreams.squadId, status: workStreams.status })
      .from(workStreams)
      .where(inArray(workStreams.id, [...byStream.keys()]))
    emitArrivalsChanged(
      streams.map((stream) => ({
        workStreamId: stream.id,
        squadId: stream.squadId,
        agentIds: [...(byStream.get(stream.id) ?? [])],
        parked: stream.status === 'queued',
      }))
    )
  } catch (error) {
    log.warn('Could not settle work stream arrivals', error)
  }
}

/** Updates recorded for each stream that no agent has received yet. */
export async function pendingArrivalCounts(store: DbHandle, workStreamIds: string[]): Promise<Map<string, number>> {
  const counts = new Map<string, number>()
  if (!workStreamIds.length) return counts
  const rows = await store
    .select({ workStreamId: workStreamArrivals.workStreamId, pending: sql<number>`count(*)::int` })
    .from(workStreamArrivals)
    .where(and(inArray(workStreamArrivals.workStreamId, workStreamIds), livePending))
    .groupBy(workStreamArrivals.workStreamId)
  for (const row of rows) counts.set(row.workStreamId, Number(row.pending))
  return counts
}

const WAIT_HOLD_LABELS: Record<string, string> = {
  question: 'Held by an open question',
  review: 'Held by a review',
  dependency: 'Held by a dependency',
  manual: 'Held by a manual hold',
}

/**
 * The held-messages line of an agent's chat: everything recorded for the agent that it has not
 * received, while the stream it is bound to is parked. Null when the agent is not bound to a parked,
 * unpaused, started flow, or nothing is held. Inbox arrivals belong to their recipient; a code-host
 * event belongs to whoever its audience resolves to now (as at delivery), falling back to the
 * stream's assignee when nobody is active.
 */
export async function awaitingCapacityForAgent(agentId: string): Promise<AgentAwaitingCapacity | null> {
  if (!isUuid(agentId)) return null
  const [binding] = await db
    .select({ workStreamId: workflowBindings.workStreamId })
    .from(workflowBindings)
    .where(eq(workflowBindings.agentId, agentId))
  if (!binding) return null
  const [stream] = await db.select().from(workStreams).where(eq(workStreams.id, binding.workStreamId))
  if (!stream || stream.status !== 'queued' || stream.pause) return null
  const [run] = await db.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, stream.id))
  if (!run?.activated) return null

  const rows = await db
    .select({
      arrival: workStreamArrivals,
      message: inbox,
      delivery: {
        id: integrationOutputDeliveries.id,
        subscription: integrationOutputDeliveries.subscription,
      },
      fact: integrationOutputEvents.fact,
    })
    .from(workStreamArrivals)
    .leftJoin(inbox, eq(inbox.id, workStreamArrivals.inboxMessageId))
    .leftJoin(integrationOutputDeliveries, eq(integrationOutputDeliveries.id, workStreamArrivals.integrationDeliveryId))
    .leftJoin(integrationOutputEvents, eq(integrationOutputEvents.id, integrationOutputDeliveries.eventId))
    .where(and(eq(workStreamArrivals.workStreamId, stream.id), livePending))
    .orderBy(asc(workStreamArrivals.arrivedAt), asc(workStreamArrivals.id))

  const { outputRecipients } = await import('../integrations/outputs/routing-audience')
  const { InboxMessage, formatInboxMessageSenderForPeople } = await import('../../entities/InboxMessage')
  const { questionAnswerSummary } = await import('../inbox/inboxDelivery')
  const items: AwaitingCapacityItem[] = []
  for (const { arrival, message, delivery, fact } of rows) {
    const base = {
      id: arrival.id,
      kind: arrival.kind,
      origin: arrival.origin,
      arrivedAt: arrival.arrivedAt.toISOString(),
    }
    if (message) {
      if (message.recipientId !== agentId) continue
      const entity = new InboxMessage(message)
      items.push({
        ...base,
        senderDisplay: formatInboxMessageSenderForPeople(entity),
        subject: message.subject,
        preview: message.content.slice(0, 160),
        ...questionAnswerSummary(entity),
      })
      continue
    }
    if (delivery && fact) {
      const audience = outputRecipients(run, stream, delivery.subscription).map((target) => target.agentId)
      const owners = audience.length ? audience : stream.assigneeAgentId ? [stream.assigneeAgentId] : []
      if (!owners.includes(agentId)) continue
      items.push({ ...base, senderDisplay: 'GitHub', subject: fact.subject, preview: fact.body.slice(0, 160) })
    }
  }
  if (!items.length) return null

  const { computeWorkStreamCapacity } = await import('./capacity')
  const capacity = (await computeWorkStreamCapacity([stream])).get(stream.id)
  if (!capacity) return null
  if (capacity.state === 'waiting_on_someone') {
    const [wait] = await db.execute<{ type: string }>(
      sql`SELECT type FROM work_stream_waits WHERE work_stream_id = ${stream.id} AND closed_at IS NULL ORDER BY opened_at LIMIT 1`
    )
    const heldBy = wait ? WAIT_HOLD_LABELS[wait.type] : undefined
    if (heldBy) for (const item of items) item.heldBy = heldBy
  }
  return { workStreamId: stream.id, workStreamNumber: stream.number, capacity, items }
}

/** Test seam: the live-pending arrivals of a stream, oldest first. */
export async function listPendingArrivals(workStreamId: string) {
  return db
    .select()
    .from(workStreamArrivals)
    .where(and(eq(workStreamArrivals.workStreamId, workStreamId), livePending))
    .orderBy(asc(workStreamArrivals.arrivedAt), asc(workStreamArrivals.id))
}
