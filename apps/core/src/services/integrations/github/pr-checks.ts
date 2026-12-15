import type { EventPollingResult, EventPollingSignal, RuntimeConnection } from '../types'
import type { GitHubPollingFetch } from './event-poller'
import { DELIVERY_SNAPSHOT_MAX_AGE_MS } from './delivery-presentation'

export interface GitHubPrChecksConfig {
  kind: 'pr-checks'
  owner: string
  repo: string
  number: number
  connectionRevision: string
}

export function prChecksResourceKey(squadId: string, connectionId: string, repository: string, number: number) {
  return `${squadId}:${connectionId}:${repository.toLowerCase()}#${number}:pr-checks`
}

const sha = /^[0-9a-f]{40}$/

export function readPendingPrChecks(cursor: unknown, now = Date.now()) {
  const entry = (cursor as { pendingPrChecks?: Record<string, unknown> } | null)?.pendingPrChecks
  if (
    entry?.version !== 1 ||
    typeof entry.headSha !== 'string' ||
    !sha.test(entry.headSha) ||
    typeof entry.connectionRevision !== 'string' ||
    typeof entry.observedAt !== 'string'
  )
    return
  const observedAt = Date.parse(entry.observedAt)
  const expiresAt = observedAt + DELIVERY_SNAPSHOT_MAX_AGE_MS
  if (observedAt <= now && now < expiresAt)
    return { headSha: entry.headSha, connectionRevision: entry.connectionRevision, observedAt, expiresAt }
}

interface StateCount {
  state: string
  count: number
}

type StateCounts = (StateCount | null)[] | null

interface CheckCommit {
  oid?: string
  statusCheckRollup?: {
    state?: string
    contexts?: { checkRunCountsByState?: StateCounts; statusContextCountsByState?: StateCounts }
  }
}

function hasPositiveCount(counts: StateCounts | undefined, ...states: string[]) {
  return (
    Array.isArray(counts) &&
    counts.some(
      (entry) => entry && states.includes(entry.state) && Number.isSafeInteger(entry.count) && entry.count > 0
    )
  )
}

/** One bounded, presentation-only observation. Never emits integration outputs or delivery evidence. */
export async function pollGitHubPrChecks(
  connection: RuntimeConnection<GitHubPrChecksConfig>,
  credential: string | undefined,
  fetch: GitHubPollingFetch,
  signal?: EventPollingSignal
): Promise<EventPollingResult> {
  const empty: EventPollingResult = { events: [], nextCursor: {}, suggestedIntervalMs: 90_000, budgetUnitsConsumed: 1 }
  if (!credential) return empty
  const { owner, repo, number, connectionRevision } = connection.configuration
  const observedAt = new Date().toISOString()
  signal?.reserveRequest()
  const response = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    signal,
    headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      // The PR head and the commit used by the rollup must agree in this same observation.
      // Counts cover the whole connection. Pass the pagination argument without requesting any nodes.
      query: `query FeedPullRequestChecks($owner:String!,$repo:String!,$number:Int!) {
        repository(owner:$owner,name:$repo) { pullRequest(number:$number) {
          state headRefOid commits(last:1) { nodes { commit { oid statusCheckRollup {
            state contexts(first:1) {
              checkRunCountsByState { state count }
              statusContextCountsByState { state count }
            }
          } } } }
        } }
      }`,
      variables: { owner, repo, number },
    }),
  })
  if (!response.ok) return empty
  const body = (await response.json()) as {
    errors?: unknown
    data?: {
      repository?: {
        pullRequest?: { state?: string; headRefOid?: string; commits?: { nodes?: { commit?: CheckCommit }[] } }
      }
    }
  } | null
  const pr = body?.data?.repository?.pullRequest
  if (body?.errors || pr?.state !== 'OPEN' || typeof pr.headRefOid !== 'string' || !sha.test(pr.headRefOid))
    return empty
  const commit = pr.commits?.nodes?.[0]?.commit
  const rollup = commit?.statusCheckRollup
  const contexts = rollup?.contexts
  if (
    commit?.oid !== pr.headRefOid ||
    rollup?.state !== 'PENDING' ||
    !(
      hasPositiveCount(contexts?.checkRunCountsByState, 'QUEUED', 'IN_PROGRESS') ||
      hasPositiveCount(contexts?.statusContextCountsByState, 'PENDING')
    )
  )
    return empty
  return {
    ...empty,
    nextCursor: { pendingPrChecks: { version: 1, headSha: pr.headRefOid, observedAt, connectionRevision } },
  }
}
