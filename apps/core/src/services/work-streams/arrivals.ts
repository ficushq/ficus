import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { ASSISTANT_FOR_PERSON_KEY } from '../assistant-mail-mark'
import { z } from 'zod'
import {
  compareByEffectivePriorityThenCreatedAt,
  type AgentAwaitingCapacity,
  type AwaitingCapacityItem,
  type IntegrationOutputFact,
  type IntegrationSubscription,
  type WorkStreamArrivalKind,
  type WorkStreamArrivalOrigin,
  type WorkStreamPriority,
} from '@ficus/shared'
import {
  agents,
  db,
  inbox,
  squads,
  workStreamWaits,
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
 * The ledger is read for the derived `capacity` field, for the held-messages line in an agent's
 * chat, and by admission: a pending arrival that no open wait would hold on an admitted stream makes
 * a parked stream admissible (rule (b), {@link streamsWantingCapacity}), and a person's pending work
 * orders it first within its priority. Whether an arrival is still pending is decided by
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
  // CI run mail written by default routing for a stream without a flow.
  'workflow-run': 'code-host-event',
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
  // The server's hand-off notice for a stream without a flow is its step assignment: admission
  // sends it, so it must not count as new work that asks for capacity again.
  if (kind === 'message' && row.senderType === 'system' && row.metadata?.event === 'assigned') kind = 'assignment'
  const origin: WorkStreamArrivalOrigin =
    kind === 'code-host-event' || row.senderType === 'remote'
      ? 'external'
      : row.senderType === 'user' || row.senderType === 'voice_assistant'
        ? 'person'
        : row.senderType === 'agent'
          ? 'agent'
          : 'system'
  // The Assistant's mail for its person is the person speaking: like their chat, it is answered
  // where the stream stands and asks for no slot (services/work-streams/parked-crew.ts).
  const forPerson =
    (origin === 'person' || origin === 'agent') &&
    kind === 'message' &&
    row.metadata?.[ASSISTANT_FOR_PERSON_KEY] === true
  return { kind, origin, wantsCapacity: !forPerson }
}

/**
 * A code-host event wants capacity unless it is CI that passed (one workflow run, or every check on a
 * commit): that asks nobody for a change, so it travels with the next batch instead. CI without a
 * failure on a draft does ask: the delivery participant can mark the pull request ready, and nothing
 * else says so (`asksToMarkReady` adds the sentence on the same terms).
 */
export function codeHostEventWantsCapacity(fact: Pick<IntegrationOutputFact, 'output' | 'data'>): boolean {
  const state = String(fact.data?.state ?? '')
  if (fact.output === 'pull_request.checks_reported')
    return !['success', 'skipped'].includes(state) || fact.data?.draft === true
  return !(fact.output === 'pull_request.ci_completed' && state === 'success')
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
  // An inbox-backed code-host notice asks for capacity on the same terms as a delivered event: a
  // successful CI run does not.
  if (classified.kind === 'code-host-event') classified.wantsCapacity = await inboxNoticeWantsCapacity(store, metadata)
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

/** {@link codeHostEventWantsCapacity} for an inbox notice: its referenced event, or the CI conclusion it carries. */
async function inboxNoticeWantsCapacity(store: DbHandle, metadata: Record<string, unknown>): Promise<boolean> {
  if (metadata.conclusion === 'success') return false
  if (!isUuid(metadata.integrationEventId)) return true
  const [event] = await store
    .select({ fact: integrationOutputEvents.fact })
    .from(integrationOutputEvents)
    .where(eq(integrationOutputEvents.id, metadata.integrationEventId))
  return event ? codeHostEventWantsCapacity(event.fact) : true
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
  // The database clock, like last_admitted_at, so person-first compares one clock with itself.
  const now = sql`clock_timestamp()`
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
  for (const held of await heldExecutions(store, workStreamIds))
    counts.set(held.work_stream_id, (counts.get(held.work_stream_id) ?? 0) + 1)
  return counts
}

/**
 * Turns pickup holds for a parked stream that are not inbox mail (a schedule prompt, a monitor notice,
 * another agent's direct message, a continuation nudge) have no ledger row: the held queued execution
 * is the referent (queued, or set aside while a person's chat runs). They count as pending updates, ask for capacity on their own (no wait holds a direct
 * turn on an admitted stream either) and are listed in the agent's held-messages line.
 */
async function heldExecutions(store: DbHandle, workStreamIds: string[], agentId?: string) {
  if (!workStreamIds.length) return []
  const { boundToParkedFlowSql, heldByParkedStreamSql } = await import('./parked-crew')
  const rows = await store.execute<{
    id: string
    agent_id: string
    work_stream_id: string
    started_at: Date
    message: string | null
    preview: string | null
    since_admission: boolean
  }>(sql`
    SELECT execution.id, execution.agent_id, binding.work_stream_id, execution.started_at, execution.message,
      -- What the turn carries arrived after the stream was last admitted (phase 3's once-per-admission
      -- fence): its creation or the newest message bound to it.
      GREATEST(execution.started_at, (SELECT max(bound.created_at) FROM messages AS bound
          WHERE bound.agent_id = execution.agent_id AND bound.pending AND bound.injected_at IS NULL
            AND bound.metadata->>'executionId' = execution.id::text))
        > coalesce(stream.last_admitted_at, '-infinity'::timestamptz) AS since_admission,
      (SELECT pending.content FROM messages AS pending
        WHERE pending.agent_id = execution.agent_id AND pending.pending AND pending.injected_at IS NULL
          AND pending.role = 'human' AND pending.metadata->>'executionId' = execution.id::text
        ORDER BY pending.created_at LIMIT 1) AS preview
    FROM executions AS execution
    JOIN workflow_bindings AS binding ON binding.agent_id = execution.agent_id
    JOIN work_streams AS stream ON stream.id = binding.work_stream_id
    WHERE binding.work_stream_id = ANY(${`{${workStreamIds.join(',')}}`}::uuid[])
      ${agentId ? sql`AND execution.agent_id = ${agentId}::uuid` : sql``}
      AND (
        (execution.status = 'queued' AND ${heldByParkedStreamSql({
          id: sql`execution.id`,
          startedByPersonChat: sql`execution.started_by_person_chat`,
          agentId: sql`execution.agent_id`,
        })})
        -- A held turn set aside while a person's chat runs is still held work that asks for capacity.
        OR (execution.status = 'set-aside' AND ${boundToParkedFlowSql(sql`execution.agent_id`)})
      )
    ORDER BY execution.started_at, execution.id`)
  return [...rows]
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
        eventId: integrationOutputDeliveries.eventId,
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

  const { currentOutputRecipients } = await import('../integrations/outputs/routing-audience')
  const { routeRecordedDeliveryApproval } = await import('../integrations/outputs/approval-routing')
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
      const routed = await routeRecordedDeliveryApproval(db, run, stream, delivery.subscription, delivery.eventId)
      const audience = await currentOutputRecipients(db, run, stream, routed)
      if (!audience.some((target) => target.agentId === agentId)) continue
      items.push({ ...base, senderDisplay: 'GitHub', subject: fact.subject, preview: fact.body.slice(0, 160) })
    }
  }
  for (const held of await heldExecutions(db, [stream.id], agentId))
    items.push({
      id: `execution:${held.id}`,
      kind: 'message',
      origin: 'system',
      arrivedAt: new Date(held.started_at).toISOString(),
      senderDisplay: null,
      subject: 'Queued turn',
      // An empty turn (Continue after a halt, a bare nudge) resumes the step.
      preview: (held.preview || held.message || 'Resumes the step when this work stream is admitted.').slice(0, 160),
    })
  items.sort((a, b) => a.arrivedAt.localeCompare(b.arrivedAt))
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

/** The reasons a person is shown for a pending arrival on a parked stream. */
export const ARRIVAL_WAITING_FOR_CAPACITY = 'Waiting for capacity'
export const ARRIVAL_HELD_BY_WAIT = 'Held by an open wait'
export const ARRIVAL_NO_LONGER_CURRENT = 'No longer current when the work stream was admitted'
export const ARRIVAL_AWAITING_PROOF = 'Waiting for GitHub to confirm the event'
export const ARRIVAL_HELD_BY_PAUSE = 'Held by a paused work stream'
export const ARRIVAL_RECIPIENT_DORMANT = 'Waiting for the agent to wake'

/**
 * How long after an admission an arrival that was already pending then may ask for capacity again.
 * The batch offers every arrival once per admission; one it could not hand over for a passing reason
 * (the agent's turn was stopping, a slot wait held the resume) asks again after this, so a parked
 * stream neither strands it nor cycles through admission every reconciler tick.
 */
export const ARRIVAL_REOFFER_MINUTES = 10

type ArrivalRow = typeof workStreamArrivals.$inferSelect
type StreamRow = typeof workStreams.$inferSelect
type RunRow = typeof workStreamFlowRuns.$inferSelect

/**
 * Whether an open wait would hold this pending arrival on an admitted stream, using the rules
 * admitted streams already apply (design rule (b), docs/wiki/workflows.md "Arrivals and capacity"):
 *
 * - A code-host event is held when every agent it would reach is blocked by a wait; delivery
 *   feedback passes the merge-review and delivery-approval wait. With nobody to reach it is held.
 * - Answers, resolved waits and direct mail are not held by waits.
 * - A merge-approval or delivery-readiness notice is held by any open wait, as its wake is.
 * - A step assignment or readmission notice is covered by the stream's own admissibility.
 *
 * Returns null when the arrival is not held, otherwise why. Reads only; no provider I/O, so it is
 * safe under the squad admission lock.
 */
export async function arrivalHold(
  store: DbHandle,
  arrival: ArrivalRow,
  context: { stream: StreamRow; run: RunRow | undefined; managerId: string | null },
  cache?: ArrivalHoldCache
): Promise<string | null> {
  const { stream, run, managerId } = context
  if (arrival.integrationDeliveryId) {
    if (!run?.activated) return 'Waiting for activation'
    const subscription = cache?.subscriptions.has(arrival.integrationDeliveryId)
      ? cache.subscriptions.get(arrival.integrationDeliveryId)
      : (
          await store
            .select({ subscription: integrationOutputDeliveries.subscription })
            .from(integrationOutputDeliveries)
            .where(eq(integrationOutputDeliveries.id, arrival.integrationDeliveryId))
        )[0]?.subscription
    if (!subscription) return ARRIVAL_HELD_BY_WAIT
    // A current-head approval at completion-ready reaches the delivery participant, not the
    // change-event target, so it is held or admitted by that participant's waits.
    const routed = await routedArrivalSubscription(store, arrival.integrationDeliveryId, stream, run, subscription)
    // The audience and wait hold depends only on the stream and the subscription, so many held
    // events on one stream cost one audience check. It runs first: an event a wait holds never pays
    // for a proof check.
    const held = await memoizedHold(cache, `${stream.id}:event:${JSON.stringify(routed)}`, async () => {
      const { heldEventReachesSomeone } = await import('../integrations/outputs/runtime')
      return (await heldEventReachesSomeone(store, stream, run, routed, managerId)) ? null : ARRIVAL_HELD_BY_WAIT
    })
    if (held) return held
    // Not deliverable now: the event waits for its GitHub proof to be renewed. It asks again the
    // moment the proof is back, since this is read live on every admission pass.
    return (await eventIsAdmitted(store, arrival.integrationDeliveryId)) ? null : ARRIVAL_AWAITING_PROOF
  }
  if (!arrival.inboxMessageId) return ARRIVAL_HELD_BY_WAIT
  const wakeEligible = await inboxWakeEligible(store, arrival.inboxMessageId, cache)
  return memoizedHold(
    cache,
    `${stream.id}:inbox:${arrival.recipientAgentId ?? ''}:${arrival.kind}:${wakeEligible}`,
    () => inboxArrivalHold(store, arrival, stream, wakeEligible)
  )
}

async function routedArrivalSubscription(
  store: DbHandle,
  deliveryId: string,
  stream: StreamRow,
  run: RunRow,
  subscription: IntegrationSubscription
): Promise<IntegrationSubscription> {
  const { routeRecordedDeliveryApproval, routesByEvent } = await import('../integrations/outputs/approval-routing')
  if (!routesByEvent(run, subscription)) return subscription
  const [row] = await store
    .select({ eventId: integrationOutputDeliveries.eventId })
    .from(integrationOutputDeliveries)
    .where(eq(integrationOutputDeliveries.id, deliveryId))
  if (!row) return subscription
  return routeRecordedDeliveryApproval(store, run, stream, subscription, row.eventId)
}

async function eventIsAdmitted(store: DbHandle, deliveryId: string): Promise<boolean> {
  const [row] = await store
    .select({ eventId: integrationOutputDeliveries.eventId })
    .from(integrationOutputDeliveries)
    .where(eq(integrationOutputDeliveries.id, deliveryId))
  if (!row) return false
  const { readOutputEvent } = await import('../integrations/github/feedback-pass-read')
  const event = await readOutputEvent(store, row.eventId)
  if (!event) return false
  const { isGitHubOutputAdmitted } = await import('../integrations/github/feedback-routing')
  return isGitHubOutputAdmitted(store, event)
}

async function inboxWakeEligible(
  store: DbHandle,
  inboxMessageId: string,
  cache: ArrivalHoldCache | undefined
): Promise<boolean> {
  const known = cache?.wakeEligible.get(inboxMessageId)
  if (known !== undefined) return known
  const [row] = await store
    .select({ senderType: inbox.senderType, metadata: inbox.metadata })
    .from(inbox)
    .where(eq(inbox.id, inboxMessageId))
  const { isInboxMessageWakeEligible } = await import('../../entities/InboxMessage')
  return !!row && isInboxMessageWakeEligible(row)
}

/** Per-call memo for {@link arrivalHold}: preloaded delivery subscriptions and settled answers. */
export interface ArrivalHoldCache {
  subscriptions: Map<string, IntegrationSubscription | undefined>
  wakeEligible: Map<string, boolean>
  holds: Map<string, Promise<string | null>>
}

function memoizedHold(
  cache: ArrivalHoldCache | undefined,
  key: string,
  compute: () => Promise<string | null>
): Promise<string | null> {
  if (!cache) return compute()
  let hold = cache.holds.get(key)
  if (!hold) cache.holds.set(key, (hold = compute()))
  return hold
}

async function inboxArrivalHold(
  store: DbHandle,
  arrival: ArrivalRow,
  stream: StreamRow,
  wakeEligible: boolean
): Promise<string | null> {
  if (arrival.recipientAgentId) {
    const [recipient] = await store
      .select({ status: agents.status })
      .from(agents)
      .where(eq(agents.id, arrival.recipientAgentId))
    if (!recipient || ['terminated', 'terminating'].includes(recipient.status)) return ARRIVAL_NO_LONGER_CURRENT
    // The same refusals delivery applies: an agent in a paused stream's crew accepts nothing, and a
    // dormant one is woken only by wake-eligible mail. Read live, so it asks again once that clears.
    const { pausedWorkStreamForAgent } = await import('./pause')
    if (await pausedWorkStreamForAgent(arrival.recipientAgentId, store)) return ARRIVAL_HELD_BY_PAUSE
    if (recipient.status === 'dormant' && !wakeEligible) return ARRIVAL_RECIPIENT_DORMANT
  }
  if (arrival.kind === 'assignment') return ARRIVAL_HELD_BY_WAIT
  // An inbox-backed code-host notice is held like a delivered event: by a wait its recipient has.
  if (arrival.kind === 'code-host-event') {
    if (!arrival.recipientAgentId) return ARRIVAL_HELD_BY_WAIT
    const { waitsForAgent } = await import('./wait-scope')
    return (await waitsForAgent(store, stream.id, arrival.recipientAgentId)).length ? ARRIVAL_HELD_BY_WAIT : null
  }
  if (arrival.kind === 'merge-approval' || arrival.kind === 'delivery-readiness') {
    const [open] = await store
      .select({ id: workStreamWaits.id })
      .from(workStreamWaits)
      .where(and(eq(workStreamWaits.workStreamId, stream.id), isNull(workStreamWaits.closedAt)))
      .limit(1)
    return open ? ARRIVAL_HELD_BY_WAIT : null
  }
  return null
}

/**
 * Rule (b): the given queued streams that have a pending arrival asking for capacity which no open
 * wait would hold on an admitted stream. Callers pass only streams rule (a) does not already admit.
 */
export async function streamsWantingCapacity(store: DbHandle, workStreamIds: string[]): Promise<Set<string>> {
  const wanted = new Set<string>()
  if (!workStreamIds.length) return wanted
  // Held turns that are not inbox mail ask once per admission: only what they carry since then.
  for (const held of await heldExecutions(store, workStreamIds))
    if (held.since_admission) wanted.add(held.work_stream_id)
  // Only what is deliverable now asks (see arrivalHold: proof, paused crew, dormant recipient, waits),
  // and an arrival the last admission batch already offered asks again only after
  // ARRIVAL_REOFFER_MINUTES, so a passing miss neither strands it nor cycles the stream every tick.
  const arrivals = (
    await store
      .select({ arrival: workStreamArrivals })
      .from(workStreamArrivals)
      .innerJoin(workStreams, eq(workStreams.id, workStreamArrivals.workStreamId))
      .where(
        and(
          inArray(workStreamArrivals.workStreamId, workStreamIds),
          eq(workStreamArrivals.wantsCapacity, true),
          sql`(${workStreamArrivals.arrivedAt} > coalesce(${workStreams.lastAdmittedAt}, '-infinity'::timestamptz)
            OR ${workStreams.lastAdmittedAt} <= clock_timestamp() - make_interval(mins => ${ARRIVAL_REOFFER_MINUTES}))`,
          livePending
        )
      )
      .orderBy(asc(workStreamArrivals.arrivedAt), asc(workStreamArrivals.id))
  ).map((row) => row.arrival)
  if (!arrivals.length) return wanted
  const ids = [...new Set(arrivals.map((arrival) => arrival.workStreamId))]
  const [streams, runs] = await Promise.all([
    store.select().from(workStreams).where(inArray(workStreams.id, ids)),
    store.select().from(workStreamFlowRuns).where(inArray(workStreamFlowRuns.workStreamId, ids)),
  ])
  const streamOf = new Map(streams.map((stream) => [stream.id, stream]))
  const runOf = new Map(runs.map((run) => [run.workStreamId, run]))
  const managers = new Map<string, string | null>()
  const deliveryIds = arrivals.flatMap((arrival) => arrival.integrationDeliveryId ?? [])
  const cache: ArrivalHoldCache = {
    subscriptions: new Map<string, IntegrationSubscription | undefined>(deliveryIds.map((id) => [id, undefined])),
    wakeEligible: new Map(),
    holds: new Map(),
  }
  const inboxIds = arrivals.flatMap((arrival) => arrival.inboxMessageId ?? [])
  if (inboxIds.length) {
    const { isInboxMessageWakeEligible } = await import('../../entities/InboxMessage')
    for (const row of await store
      .select({ id: inbox.id, senderType: inbox.senderType, metadata: inbox.metadata })
      .from(inbox)
      .where(inArray(inbox.id, inboxIds)))
      cache.wakeEligible.set(row.id, isInboxMessageWakeEligible(row))
  }
  if (deliveryIds.length)
    for (const row of await store
      .select({ id: integrationOutputDeliveries.id, subscription: integrationOutputDeliveries.subscription })
      .from(integrationOutputDeliveries)
      .where(inArray(integrationOutputDeliveries.id, deliveryIds)))
      cache.subscriptions.set(row.id, row.subscription)
  for (const arrival of arrivals) {
    const stream = streamOf.get(arrival.workStreamId)
    if (!stream || wanted.has(stream.id)) continue
    if (!managers.has(stream.squadId)) {
      const [squad] = await store
        .select({ managerId: squads.managerAgentId })
        .from(squads)
        .where(eq(squads.id, stream.squadId))
      managers.set(stream.squadId, squad?.managerId ?? null)
    }
    const hold = await arrivalHold(
      store,
      arrival,
      { stream, run: runOf.get(stream.id), managerId: managers.get(stream.squadId) ?? null },
      cache
    )
    if (!hold) wanted.add(stream.id)
  }
  return wanted
}

/**
 * The approved ordering refinement: within the same effective priority, a stream whose pending work
 * came from a person goes first. That is a pending arrival from a person that asks for capacity, or
 * a person's flow decision recorded since the stream was last admitted.
 */
export async function personFirstStreamIds(store: DbHandle, workStreamIds: string[]): Promise<Set<string>> {
  if (!workStreamIds.length) return new Set()
  // One array parameter and one pass over the (small) ledger, however long the queue is: a list
  // read with thousands of queued streams must not bind thousands of parameters twice.
  const rows = await store.execute<{ work_stream_id: string }>(sql`
    SELECT DISTINCT work_stream_arrivals.work_stream_id
    FROM work_stream_arrivals JOIN work_streams admitted ON admitted.id = work_stream_arrivals.work_stream_id
    WHERE work_stream_arrivals.work_stream_id = ANY(${`{${workStreamIds.join(',')}}`}::uuid[])
      AND work_stream_arrivals.origin = 'person'
      AND (
        (work_stream_arrivals.kind = 'person-decision'
          AND work_stream_arrivals.arrived_at > coalesce(admitted.last_admitted_at, '-infinity'::timestamptz))
        OR (work_stream_arrivals.wants_capacity AND ${livePending})
      )`)
  return new Set([...rows].map((row) => row.work_stream_id))
}

/**
 * The admission order of eligible queued streams, shared by admission and by the queue positions
 * people see: rule (a) or rule (b) decides eligibility; effective priority, then a person's pending
 * work, then creation time decides order.
 */
export async function admissionOrder<T extends { id: string; createdAt: Date; effective: WorkStreamPriority }>(
  store: DbHandle,
  candidates: T[],
  blockedByWait: Set<string>
): Promise<Array<T & { personFirst: boolean }>> {
  const wanted = await streamsWantingCapacity(
    store,
    candidates.filter((candidate) => blockedByWait.has(candidate.id)).map((candidate) => candidate.id)
  )
  const eligible = candidates.filter((candidate) => !blockedByWait.has(candidate.id) || wanted.has(candidate.id))
  const person = await personFirstStreamIds(
    store,
    eligible.map((candidate) => candidate.id)
  )
  return eligible
    .map((candidate) => ({ ...candidate, personFirst: person.has(candidate.id) }))
    .sort(compareByEffectivePriorityThenCreatedAt)
}

/**
 * After an admission batch: a pending inbox arrival that nothing holds but that is no longer current
 * (its attempt was returned, its recipient stopped) is settled superseded instead of being left to
 * ask for capacity again. Code-host events are fenced by their own delivery pass. Best-effort.
 */
export async function supersedeStaleArrivals(workStreamId: string): Promise<void> {
  try {
    const pending = await listPendingArrivals(workStreamId)
    if (!pending.some((arrival) => arrival.inboxMessageId)) return
    const [stream] = await db.select().from(workStreams).where(eq(workStreams.id, workStreamId))
    if (!stream || stream.status !== 'active' || stream.pause) return
    const [run] = await db.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, workStreamId))
    const [squad] = await db
      .select({ managerId: squads.managerAgentId })
      .from(squads)
      .where(eq(squads.id, stream.squadId))
    const { isCurrentFlowMessage } = await import('../workflows/execution')
    const settled: string[] = []
    for (const arrival of pending) {
      if (!arrival.inboxMessageId) continue
      const hold = await arrivalHold(db, arrival, { stream, run, managerId: squad?.managerId ?? null })
      if (hold && hold !== ARRIVAL_NO_LONGER_CURRENT) continue
      const [message] = await db.select().from(inbox).where(eq(inbox.id, arrival.inboxMessageId))
      if (!hold && message && (await isCurrentFlowMessage(message, { ignoreParked: true }))) continue
      // Being parked is never staleness: currency above leaves out the delivery rule, and the stream must
      // still be active and unpaused when this is written. If it was parked again since the read above,
      // the arrival stays pending and the next admission decides it.
      const [row] = await db
        .update(workStreamArrivals)
        .set({ state: 'superseded', reason: ARRIVAL_NO_LONGER_CURRENT, settledAt: new Date() })
        .where(
          and(
            eq(workStreamArrivals.id, arrival.id),
            eq(workStreamArrivals.state, 'pending'),
            sql`EXISTS (SELECT 1 FROM work_streams s WHERE s.id = ${workStreamId}::uuid AND s.status = 'active'
              AND s.pause IS NULL)`
          )
        )
        .returning({ recipientAgentId: workStreamArrivals.recipientAgentId })
      if (row?.recipientAgentId) settled.push(row.recipientAgentId)
    }
    if (settled.length)
      emitArrivalsChanged([{ workStreamId, squadId: stream.squadId, agentIds: [...new Set(settled)], parked: false }])
  } catch (error) {
    log.warn(`Could not settle stale arrivals for work stream ${workStreamId}`, error)
  }
}

/** Test seam: the live-pending arrivals of a stream, oldest first. */
export async function listPendingArrivals(workStreamId: string) {
  return db
    .select()
    .from(workStreamArrivals)
    .where(and(eq(workStreamArrivals.workStreamId, workStreamId), livePending))
    .orderBy(asc(workStreamArrivals.arrivedAt), asc(workStreamArrivals.id))
}
