import { createLogger } from '../../../lib/infra/logger'
import type { EventPollingSignal, VerifiedIngressEvent } from '../types'
import { closedEvent, repositoryFrom, reviewEvent, webhookReview } from './event-poller'

/**
 * What a completion-ready stream waits for, noticed without its event.
 *
 * A review or a merge is announced once, and a single announcement can be lost without leaving a gap
 * that anything would notice. The poll of the pull request's checks therefore also sees each reviewer's
 * latest verdict and whether the pull request ended. What it has not seen before is read in full and
 * handed on as an event that was read back: one that a delivery had already brought is dropped there
 * (webhook-catch-up.ts), so this module needs no knowledge of what was received.
 */

const log = createLogger('github-delivery-read-back')

/** The event itself normally comes first; only what is older than this is read. */
export const EVENT_GRACE_MS = 2 * 60_000
/** Older verdicts than this at the first observation belong to the time before the pull request was followed. */
export const READ_BACK_HISTORY_MS = 60 * 60_000
/** Reviews read in full per poll, one request each. The rest follows in the next poll. */
const MAX_REVIEWS_PER_POLL = 3

type Native = Record<string, any>

export interface ObservedDelivery {
  state?: string
  headRefOid?: string
  mergedAt?: string | null
  closedAt?: string | null
  /** GitHub's latest approval, request for changes or dismissal of each reviewer. */
  latestOpinionatedReviews?: {
    nodes?: ({
      fullDatabaseId?: string | number
      state?: string
      submittedAt?: string
      commit?: { oid?: string } | null
    } | null)[]
  } | null
}

/** Persisted in the polling cursor. */
export interface DeliveryReadBack {
  since: number
  /** What was read already, by review and verdict, or by the time the pull request ended. */
  seen: string[]
}

interface AwaitedChange {
  key: string
  at: number
  review?: { id: string; state: string }
}

/** The verdicts that decide the delivery, and its end. Pure. */
function awaitedChanges(pr: ObservedDelivery): AwaitedChange[] {
  if (pr.state === 'MERGED' || pr.state === 'CLOSED') {
    const at = Date.parse(String(pr.mergedAt ?? pr.closedAt))
    return Number.isFinite(at) ? [{ key: `${pr.state}:${at}`, at }] : []
  }
  return (pr.latestOpinionatedReviews?.nodes ?? []).flatMap((review) => {
    const id = String(review?.fullDatabaseId ?? '')
    const at = Date.parse(String(review?.submittedAt))
    if (!review || !/^\d+$/.test(id) || !Number.isFinite(at)) return []
    // An approval counts for its own commit only; a request for changes stands until it is answered.
    const decides =
      review.state === 'CHANGES_REQUESTED' || (review.state === 'APPROVED' && review.commit?.oid === pr.headRefOid)
    return decides ? [{ key: `${id}:${review.state}`, at, review: { id, state: review.state!.toLowerCase() } }] : []
  })
}

/**
 * The awaited changes that were not read before, as events. Usually none, and then no request is made;
 * a change costs one request for the pull request and one for each review. `pending` says that something
 * is still too recent or could not be read, so the next poll should not wait long.
 */
export async function missedDeliveryEvents(
  stored: DeliveryReadBack | undefined,
  pr: ObservedDelivery,
  target: { owner: string; repo: string; number: number; now: number; wanted: boolean },
  request: (path: string) => Promise<Response>,
  signal?: EventPollingSignal
): Promise<{ state: DeliveryReadBack; events: VerifiedIngressEvent[]; pending: boolean }> {
  const { owner, repo, number, now, wanted } = target
  const since = stored?.since ?? now - READ_BACK_HISTORY_MS
  const before = stored?.seen ?? []
  // Kept while nothing waits, so that a change missed during earlier steps is still noticed afterwards.
  if (!wanted) return { state: { since, seen: before }, events: [], pending: false }

  const awaited = awaitedChanges(pr).filter((change) => change.at >= since)
  const seen = awaited.flatMap((change) => (before.includes(change.key) ? [change.key] : []))
  const unread = awaited.filter((change) => !seen.includes(change.key))
  const due = unread.filter((change) => now - change.at >= EVENT_GRACE_MS).slice(0, MAX_REVIEWS_PER_POLL)
  const events: VerifiedIngressEvent[] = []
  const root = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}`
  // Reading is skipped, not failed, when the tick has no room: the checks were observed all the same.
  const room = (requests: number) => !signal || signal.remainingBudgetUnits >= requests
  const read = async (path: string): Promise<Native | undefined> => {
    try {
      const response = await request(path)
      if (response.ok) return (await response.json()) as Native
      log.warn(`Could not read ${path} (${response.status}); it is read again in the next poll`)
    } catch (error) {
      if (signal?.aborted) throw error
      log.warn(`Could not read ${path}; it is read again in the next poll:`, error)
    }
    return undefined
  }
  const pullRequest = due.length && room(2) ? await read(root) : undefined
  if (pullRequest) {
    const repository = repositoryFrom(pullRequest, owner, repo)
    for (const change of due) {
      if (!change.review) {
        // Reopened since the observation: the next one shows how it stands.
        if (pullRequest.state !== 'closed') continue
        events.push(closedEvent(pullRequest, repository))
      } else {
        if (!room(1)) break
        const native = await read(`${root}/reviews/${change.review.id}`)
        const review = native && webhookReview(native)
        // Dismissed since the observation, likewise.
        if (review?.state !== change.review.state) continue
        events.push(reviewEvent('submitted', review, pullRequest, repository))
      }
      seen.push(change.key)
    }
  }
  return {
    state: { since, seen },
    // Read back, not observed live: runtime.ts publishes these only when no delivery had brought them.
    events: events.map((event) => Object.assign(event, { githubObservation: { kind: 'poll' as const, late: true } })),
    pending: seen.length < awaited.length,
  }
}
