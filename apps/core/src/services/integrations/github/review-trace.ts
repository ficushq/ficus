import type { IntegrationOutputFact } from '@ficus/shared'
import { createLogger } from '../../../lib/infra/logger'
import type { VerifiedIngressEvent } from '../types'

const log = createLogger('github-reviews')
const record = (value: unknown): Record<string, any> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : {}
/** Identifiers only, on one bounded line. Never what the reviewer wrote. */
const plain = (value: unknown) =>
  String(value ?? '?')
    .replace(/[^\w./#-]/g, '')
    .slice(0, 140) || '?'

type ReviewEvent = Pick<VerifiedIngressEvent, 'type' | 'payload' | 'githubObservation'>

const source = (observation: VerifiedIngressEvent['githubObservation']) =>
  observation?.deliveryId
    ? `delivery ${plain(observation.deliveryId)}`
    : observation?.kind === 'poll'
      ? 'read by polling'
      : 'no delivery ID'

function describe(event: ReviewEvent): string {
  const payload = record(event.payload)
  const review = record(payload.review)
  return (
    `Review ${plain(review.id)} on ${plain(record(payload.repository).full_name)}#${plain(record(payload.pull_request).number)} ` +
    `(${plain(payload.action)}, ${plain(review.state)}; ${source(event.githubObservation)})`
  )
}

/**
 * A review is announced once, and someone may be waiting for it. So whatever happens to it is written
 * down: it is stored with its deliveries, or one of these lines says why it was not.
 */
export function logReviewIgnored(event: ReviewEvent, reason: string, squadId?: string): void {
  if (event.type !== 'pull_request_review') return
  log.info(`${describe(event)} ignored${squadId ? ` for squad ${squadId}` : ''}: ${reason}`)
}

export function logReviewReceived(event: ReviewEvent, how: string): void {
  if (event.type !== 'pull_request_review') return
  log.info(`${describe(event)} ${how}`)
}

/** The same for a review that was stored as an output event and then reached no work stream. */
export function logStoredReviewIgnored(event: { id: string; fact: IntegrationOutputFact }, reason: string): void {
  if (event.fact.output !== 'pull_request.reviewed') return
  const { data, resourceKey, github } = event.fact
  log.info(
    `Review on ${plain(resourceKey)} (${plain(data.action)}, ${plain(data.state)}; ${source(github?.observation)}) ` +
      `stored as event ${event.id} reached no work stream: ${reason}`
  )
}
