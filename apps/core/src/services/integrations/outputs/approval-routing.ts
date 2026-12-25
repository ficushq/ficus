import { and, eq, ne, sql } from 'drizzle-orm'
import type { IntegrationOutputFact, IntegrationSubscription } from '@ficus/shared'
import {
  db,
  integrationOutputDeliveries,
  integrationOutputEvents,
  type DbTx,
  type workStreamFlowRuns,
  type workStreams,
} from '../../../db'
import { isDeliveryFeedbackSubscription } from '../code-hosting/registry'
import { isFailedChecksFact } from '../github/checks-output'
import { CHECKS_OUTPUT } from '../github/feedback-status'
import { isInferredCIObservation } from './routing-audience'

type Store = typeof db | DbTx
type Run = Pick<typeof workStreamFlowRuns.$inferSelect, 'state'>
type Stream = Pick<typeof workStreams.$inferSelect, 'id' | 'metadata'>

/**
 * Associations whose approval GitHub can count toward a protected merge. Anyone can submit an
 * APPROVED review on a public repository, so an approval from anyone else is not a delivery signal.
 * Missing or unknown associations fail closed.
 */
export const WRITE_ASSOCIATIONS = ['OWNER', 'MEMBER', 'COLLABORATOR']

const SHA = /^[a-f0-9]{40}$/

/** The commit an approval was submitted on, when the fact is an approval of its own head. */
function approvedHead(fact: Pick<IntegrationOutputFact, 'output' | 'data'>): string | undefined {
  if (fact.output !== 'pull_request.reviewed' || fact.data.state !== 'approved') return undefined
  if (!WRITE_ASSOCIATIONS.includes(String(fact.data.authorAssociation))) return undefined
  const reviewed = fact.data.reviewedHeadSha
  const head = (fact.data.pullRequest as { headSha?: unknown } | undefined)?.headSha
  return typeof reviewed === 'string' && SHA.test(reviewed) && reviewed === head ? reviewed : undefined
}

/**
 * Whether one routed code-host event is an approval that belongs to the delivery participant, from
 * the event alone: the flow is completion-ready, the subscription is delivery feedback (the bound
 * delivery pull request, or a tracked pull request designated as delivery), and a reviewer with
 * write access approved the head the pull request had when the review was submitted. Pure; the
 * caller also checks that no later head was observed since ({@link routeDeliveryApproval}).
 */
export function isDeliveryApprovalCandidate(
  run: Run,
  stream: Pick<Stream, 'metadata'>,
  subscription: IntegrationSubscription,
  fact: Pick<IntegrationOutputFact, 'output' | 'data'> | undefined
): boolean {
  if (!fact || run.state.status !== 'completion-ready') return false
  if (subscription.source.output !== 'pull_request.reviewed' || subscription.deliver.to === 'delivery-owner')
    return false
  if (!isDeliveryFeedbackSubscription(subscription, stream.metadata)) return false
  return !!approvedHead(fact)
}

/**
 * Whether this stream has recorded a later head for the approval's pull request: newer non-CI
 * evidence naming a different head commit. A push after the approval makes it stale, so it no
 * longer wakes delivery. Local reads only.
 */
async function laterHeadObserved(
  store: Store,
  workStreamId: string,
  fact: Pick<IntegrationOutputFact, 'occurredAt' | 'data'>,
  head: string
): Promise<boolean> {
  const at = Date.parse(fact.occurredAt)
  if (!Number.isFinite(at)) return true
  const number = (fact.data.pullRequest as { number?: unknown } | undefined)?.number
  const rows = await store
    .select({ occurredAt: sql<string | null>`${integrationOutputEvents.fact}->>'occurredAt'` })
    .from(integrationOutputDeliveries)
    .innerJoin(integrationOutputEvents, eq(integrationOutputEvents.id, integrationOutputDeliveries.eventId))
    .where(
      and(
        eq(integrationOutputDeliveries.workStreamId, workStreamId),
        sql`${integrationOutputEvents.fact}->>'output' NOT IN ('pull_request.ci_completed', ${CHECKS_OUTPUT})`,
        sql`${integrationOutputEvents.fact}->'data'->>'repository' = ${String(fact.data.repository ?? '')}`,
        sql`${integrationOutputEvents.fact}->'data'->'pullRequest'->'number' = ${JSON.stringify(number ?? null)}::jsonb`,
        sql`${integrationOutputEvents.fact}->'data'->'pullRequest'->>'headSha' IS NOT NULL`,
        ne(sql`${integrationOutputEvents.fact}->'data'->'pullRequest'->>'headSha'`, head)
      )
    )
  return rows.some((row) => {
    const later = Date.parse(row.occurredAt ?? '')
    return Number.isFinite(later) && later > at
  })
}

/**
 * The subscription an event is routed by. At completion-ready, an approval of the delivery pull
 * request's current head is a delivery event, not a change event: it goes to the delivery
 * participant, as merged and closed events do, whatever `completion.changeEventsTo` says. Every
 * other event (changes requested, comments, CI, pushes, an approval of an older head, an approval
 * before completion-ready) keeps its subscription's target.
 *
 * A CI notice without a failure asks for no fix, so it is not a change event either: it goes to the
 * agent that acts next, which is the running step's agent, or the delivery participant at
 * completion-ready. A failed or cancelled one follows `changeEventsTo`.
 *
 * The stored subscription is unchanged; only who the event reaches, and so whether it asks for capacity, follows the returned one.
 */
export async function routeDeliveryApproval(
  store: Store,
  run: Run,
  stream: Stream,
  subscription: IntegrationSubscription,
  fact: Pick<IntegrationOutputFact, 'output' | 'data' | 'occurredAt'> | undefined
): Promise<IntegrationSubscription> {
  if (fact?.output === CHECKS_OUTPUT && isInferredCIObservation(subscription) && !isFailedChecksFact(fact))
    return { ...subscription, deliver: { ...subscription.deliver, to: 'delivery-owner' } }
  if (!fact || !isDeliveryApprovalCandidate(run, stream, subscription, fact)) return subscription
  if (await laterHeadObserved(store, stream.id, fact, approvedHead(fact)!)) return subscription
  return { ...subscription, deliver: { ...subscription.deliver, to: 'delivery-owner' } }
}

/** Whether who a recorded delivery reaches depends on its event, so the event must be read. */
export function routesByEvent(run: Run, subscription: IntegrationSubscription): boolean {
  return (
    subscription.source.output === CHECKS_OUTPUT ||
    (run.state.status === 'completion-ready' && subscription.source.output === 'pull_request.reviewed')
  )
}

/**
 * {@link routeDeliveryApproval} for a recorded delivery, read from its event. A routed GitHub review
 * keeps only its content projection, so the facts that prove an approval (state, reviewed commit,
 * association) are read from its matching source event, exactly as delivery reads them. Only a
 * review on a completion-ready flow, or a CI notice, pays for the read.
 */
export async function routeRecordedDeliveryApproval(
  store: Store,
  run: Run,
  stream: Stream,
  subscription: IntegrationSubscription,
  eventId: string
): Promise<IntegrationSubscription> {
  if (!routesByEvent(run, subscription)) return subscription
  const { readOutputEvent } = await import('../github/feedback-pass-read')
  const event = await readOutputEvent(store, eventId)
  if (!event) return subscription
  const { githubMatchingEvent } = await import('../github/feedback-routing')
  const matching = await githubMatchingEvent(store, event)
  return routeDeliveryApproval(store, run, stream, subscription, matching.fact)
}
