import type { IntegrationOutputFact } from '@ficus/shared'
import type { VerifiedIngressEvent } from '../types'
import { githubPullRequestAuthor } from './pull-request-author'
import { PULL_REQUEST_CHECKS_EVENT } from './pr-checks'
import type { ChecksNotice } from './checks-report'
import { buildGitHubStatus, CHECKS_OUTPUT } from './feedback-status'

/** States that ask for a fix, so they follow the flow's `changeEventsTo` like any other change event. */
const FAILED_STATES = ['failure', 'cancelled']

export function isFailedChecksFact(fact: Pick<IntegrationOutputFact, 'output' | 'data'>): boolean {
  return fact.output === CHECKS_OUTPUT && FAILED_STATES.includes(String(fact.data.state))
}

/**
 * CI on a draft ended without a failure, which only marking the pull request ready follows up. That
 * includes a draft whose checks were all skipped: some workflows run only once it is ready. The
 * notice says so (`CI_DRAFT_NOTICE`), and it brings a parked stream back for its participant.
 */
export function asksToMarkReady(fact: Pick<IntegrationOutputFact, 'output' | 'data'>): boolean {
  return (
    fact.output === CHECKS_OUTPUT &&
    ['success', 'skipped'].includes(String(fact.data?.state)) &&
    fact.data.draft === true
  )
}

/**
 * The fact behind one CI notice. Only Ficus's own poll observes the whole commit, so the event is
 * refused from any other origin, a signed webhook included.
 */
export function normalizeGitHubChecks(event: VerifiedIngressEvent): IntegrationOutputFact[] {
  if (event.type !== PULL_REQUEST_CHECKS_EVENT || event.githubObservation?.kind !== 'poll') return []
  const payload = event.payload as {
    observedAt: string
    repository: { id?: number; full_name: string }
    pullRequest: {
      number: number
      headSha: string
      draft: boolean
      inMergeQueue: boolean
      author: { login?: string; type?: string }
    }
    notice: ChecksNotice
  }
  const { action, state, key, ...checks } = payload.notice
  const { number, headSha, draft, inMergeQueue, author } = payload.pullRequest
  const fact = buildGitHubStatus({
    output: CHECKS_OUTPUT,
    version: 1,
    eventKey: key,
    occurredAt: payload.observedAt,
    ordering: { key: 'checks', position: [Date.parse(payload.observedAt)] },
    data: {
      repository: payload.repository.full_name.toLowerCase(),
      repositoryId: payload.repository.id,
      projection: 'status',
      action,
      state,
      pullRequest: { number, headSha, ...githubPullRequestAuthor(author) },
      draft,
      inMergeQueue,
      checks,
    },
  })
  if (!fact) throw new Error('Invalid GitHub checks observation')
  return [{ ...fact, github: { content: null, status: fact, observation: event.githubObservation } }]
}
