import type { EventPollingResult, EventPollingSignal, RuntimeConnection, VerifiedIngressEvent } from '../types'
import type { GitHubPollingFetch } from './event-poller'
import { DELIVERY_SNAPSHOT_MAX_AGE_MS } from './delivery-presentation'
import { missedDeliveryEvents, type DeliveryReadBack, type ObservedDelivery } from './delivery-read-back'
import {
  checksReportState,
  checksSettled,
  readHeadChecks,
  reportChecks,
  reportUnreadableChecks,
  type ChecksNotice,
  type ChecksReportState,
} from './checks-report'

export interface GitHubPrChecksConfig {
  kind: 'pr-checks'
  owner: string
  repo: string
  number: number
  connectionRevision: string
  /** A completion-ready stream waits for this pull request: also notice its reviews and its end. */
  delivery?: true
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

type Page = { nodes?: unknown[]; pageInfo?: { hasNextPage?: boolean; endCursor?: string } }
interface ObservedPullRequest extends ObservedDelivery {
  isDraft?: boolean
  isInMergeQueue?: boolean
  headRefOid?: string
  baseRefName?: string
  createdAt?: string
  author?: { login?: string; __typename?: string }
  commits?: {
    nodes?: { commit?: CheckCommit & { statusCheckRollup?: { contexts?: Page }; checkSuites?: Page } }[]
  }
}
interface ObservedBody {
  errors?: { type?: string; path?: unknown[] }[]
  data?: { repository?: { databaseId?: number; pullRequest?: ObservedPullRequest | null } | null }
}

/** Synthetic event type; only this poll creates it, and normalization refuses it from a webhook. */
export const PULL_REQUEST_CHECKS_EVENT = 'ficus.pull_request_checks'
/** Pages of 100 checks read for one commit; a commit with more is reported as unreadable. */
const MAX_CHECK_PAGES = 5

const CONTEXTS = `pageInfo { hasNextPage endCursor } nodes { __typename
  ... on CheckRun { databaseId name status conclusion detailsUrl completedAt
    checkSuite { app { slug } workflowRun { databaseId event workflow { databaseId name } } } }
  ... on StatusContext { context state targetUrl createdAt } }`
const SUITES = `pageInfo { hasNextPage endCursor } nodes { status conclusion createdAt updatedAt app { slug }
  workflowRun { databaseId event url workflow { databaseId name } } }`

// The PR head and the commit used by the rollup must agree in this same observation. The counts cover
// the whole connection, so "something is running" never depends on paging. One GraphQL point.
const CHECKS_QUERY = `query FeedPullRequestChecks($owner:String!,$repo:String!,$number:Int!,$delivery:Boolean!) {
  repository(owner:$owner,name:$repo) { databaseId pullRequest(number:$number) {
    state isDraft isInMergeQueue headRefOid baseRefName createdAt author { login __typename }
    mergedAt closedAt
    latestOpinionatedReviews(first:50) @include(if:$delivery) {
      nodes { fullDatabaseId state submittedAt commit { oid } }
    }
    commits(last:1) { nodes { commit { oid
      statusCheckRollup { state contexts(first:100) {
        checkRunCountsByState { state count }
        statusContextCountsByState { state count }
        ${CONTEXTS}
      } }
      checkSuites(first:100) { ${SUITES} }
    } } }
  } }
}`
const pageQuery = (
  selection: string
) => `query CommitChecksPage($owner:String!,$repo:String!,$oid:GitObjectID!,$after:String!) {
  repository(owner:$owner,name:$repo) { object(oid:$oid) { ... on Commit { ${selection} } } }
}`
const CONTEXTS_PAGE = pageQuery(`statusCheckRollup { contexts(first:100,after:$after) { ${CONTEXTS} } }`)
const SUITES_PAGE = pageQuery(`checkSuites(first:100,after:$after) { ${SUITES} }`)

function pendingChecks(commit: CheckCommit | undefined) {
  const rollup = commit?.statusCheckRollup
  return (
    rollup?.state === 'PENDING' &&
    (hasPositiveCount(rollup.contexts?.checkRunCountsByState, 'QUEUED', 'IN_PROGRESS') ||
      hasPositiveCount(rollup.contexts?.statusContextCountsByState, 'PENDING'))
  )
}

/**
 * One bounded observation of the checks on a pull request's current head: normally one GraphQL request.
 * It keeps the presentation-only "checks are pending" fact in the cursor, and emits an event when
 * `checks-report.ts` finds something to say about the commit. A request that fails changes nothing:
 * the stored state is kept and the next poll observes again.
 */
export async function pollGitHubPrChecks(
  connection: RuntimeConnection<GitHubPrChecksConfig>,
  credential: string | undefined,
  fetch: GitHubPollingFetch,
  signal?: EventPollingSignal,
  cursor?: Readonly<Record<string, unknown>> | null
): Promise<EventPollingResult> {
  let requests = 0
  let missed: VerifiedIngressEvent[] = []
  let readBack = cursor?.delivery as DeliveryReadBack | undefined
  const stored = cursor?.checks as ChecksReportState | undefined
  const outcome = (
    next: { pending?: unknown; checks?: ChecksReportState },
    events: VerifiedIngressEvent[] = [],
    idle = false
  ): EventPollingResult => ({
    events: [...missed, ...events],
    nextCursor: {
      ...(readBack ? { delivery: readBack } : {}),
      ...(next.pending ? { pendingPrChecks: next.pending } : {}),
      ...(next.checks ? { checks: next.checks } : {}),
    },
    suggestedIntervalMs: 90_000,
    budgetUnitsConsumed: Math.max(1, requests),
    ...(idle ? { idle } : {}),
  })
  const unchanged = () => outcome({ checks: stored })
  if (!credential) return unchanged()
  const { owner, repo, number, connectionRevision, delivery } = connection.configuration
  const request = (path: string, init: RequestInit = {}) => {
    requests++
    signal?.reserveRequest()
    return fetch(`https://api.github.com${path}`, {
      ...init,
      signal,
      headers: {
        authorization: `Bearer ${credential}`,
        ...(init.body ? { 'content-type': 'application/json' } : { accept: 'application/vnd.github+json' }),
      },
    })
  }
  const graphql = async <T>(query: string, variables: Record<string, unknown>): Promise<T | null> => {
    const response = await request('/graphql', { method: 'POST', body: JSON.stringify({ query, variables }) })
    return response.ok ? ((await response.json()) as T | null) : null
  }

  const now = Date.now()
  const observedAt = new Date(now).toISOString()
  const body = await graphql<ObservedBody>(CHECKS_QUERY, {
    owner,
    repo,
    number,
    delivery: delivery === true,
  })
  const repository = body?.data?.repository
  const pr = repository?.pullRequest
  if (!body || !pr) return unchanged()
  const awaited = await missedDeliveryEvents(
    readBack,
    pr,
    { owner, repo, number, now, wanted: delivery === true },
    request,
    signal
  )
  readBack = awaited.state
  missed = awaited.events
  // A merged or closed pull request has nothing left to report; an unknown state is no evidence.
  if (pr.state === 'MERGED' || pr.state === 'CLOSED') return outcome({}, [], !awaited.pending)
  if (pr.state !== 'OPEN') return unchanged()
  const headSha = pr.headRefOid
  if (typeof headSha !== 'string' || !sha.test(headSha)) return unchanged()

  const resource = `${owner}/${repo}#${number}`.toLowerCase()
  const firstObservation = !stored
  const state = checksReportState(stored, headSha, now)
  // An observation that could not be completed must not count as the first one: the rule about a pull
  // request first watched long after its checks finished applies to the first complete reading.
  const incomplete = (pending?: unknown) => outcome({ pending, checks: stored ? state : undefined })
  const event = (notice: ChecksNotice): VerifiedIngressEvent => ({
    type: PULL_REQUEST_CHECKS_EVENT,
    metadata: { synthetic: true },
    payload: {
      action: notice.action,
      observedAt,
      repository: { id: repository.databaseId, full_name: `${owner}/${repo}` },
      pullRequest: {
        number,
        headSha,
        draft: pr.isDraft === true,
        inMergeQueue: pr.isInMergeQueue === true,
        author: { login: pr.author?.login, type: pr.author?.__typename },
      },
      notice,
    },
  })
  const report = (decision: ReturnType<typeof reportChecks>, pending?: unknown) =>
    outcome(
      { pending, checks: decision.state },
      decision.notice ? [event(decision.notice)] : [],
      decision.idle && !awaited.pending
    )

  // Unreadable reviews say nothing about the checks.
  const errors = body.errors?.filter((error) => !error?.path?.includes('latestOpinionatedReviews'))
  if (errors && (errors.length || !body.errors?.length)) {
    // GitHub answers a missing permission with the readable part and a typed error. Anything else is
    // a passing failure.
    const refused = errors.length > 0 && errors.every((error) => error?.type === 'FORBIDDEN')
    return refused ? report(reportUnreadableChecks(resource, state, now)) : unchanged()
  }
  const commit = pr.commits?.nodes?.[0]?.commit
  if (commit?.oid !== headSha) return incomplete()
  const pending = pendingChecks(commit) ? { version: 1, headSha, observedAt, connectionRevision } : undefined

  const contexts = await readPages(commit.statusCheckRollup?.contexts, async (after) => {
    const page = await graphql<PageBody>(CONTEXTS_PAGE, { owner, repo, oid: headSha, after })
    return page?.errors ? undefined : page?.data?.repository?.object?.statusCheckRollup?.contexts
  })
  const suites = await readPages(commit.checkSuites, async (after) => {
    const page = await graphql<PageBody>(SUITES_PAGE, { owner, repo, oid: headSha, after })
    return page?.errors ? undefined : page?.data?.repository?.object?.checkSuites
  })
  if (contexts === 'too-many' || suites === 'too-many')
    return report(reportUnreadableChecks(resource, state, now), pending)
  if (!contexts || !suites) return incomplete(pending)

  const observation = readHeadChecks(headSha, contexts, suites, pr.createdAt)
  let current = state
  if (checksSettled(state, observation, now) && state.required === undefined && pr.baseRefName) {
    const required = await readRequiredChecks(request, `${owner}/${repo}`, pr.baseRefName)
    if (required === undefined) return incomplete(pending)
    current = { ...state, required }
  }
  return report(reportChecks(resource, current, observation, now, firstObservation), pending)
}

interface PageBody {
  errors?: unknown
  data?: {
    repository?: { object?: { statusCheckRollup?: { contexts?: Page }; checkSuites?: Page } | null } | null
  }
}

/** Every node, `too-many` past the page limit, or undefined when a page could not be read. */
async function readPages(
  first: Page | undefined,
  next: (after: string) => Promise<Page | undefined>
): Promise<unknown[] | 'too-many' | undefined> {
  const nodes = [...(first?.nodes ?? [])]
  let info = first?.pageInfo
  for (let page = 1; info?.hasNextPage; page++) {
    if (page >= MAX_CHECK_PAGES || !info.endCursor) return 'too-many'
    const more = await next(info.endCursor)
    if (!Array.isArray(more?.nodes)) return undefined
    nodes.push(...more.nodes)
    info = more.pageInfo
  }
  return nodes
}

/**
 * The checks the base branch requires, from its rulesets and its classic protection: two requests,
 * made once per commit when everything else is done. Null when GitHub refuses to show them, undefined
 * when it could not answer and the next poll should ask again.
 */
async function readRequiredChecks(
  request: (path: string) => Promise<Response>,
  repository: string,
  base: string
): Promise<string[] | null | undefined> {
  const ref = encodeURIComponent(base)
  const required = new Set<string>()
  const rules = await request(`/repos/${repository}/rules/branches/${ref}?per_page=100`)
  if (rules.ok) {
    const body = (await rules.json()) as unknown
    if (!Array.isArray(body)) return null
    for (const rule of body)
      if (rule?.type === 'required_status_checks')
        for (const check of rule.parameters?.required_status_checks ?? [])
          if (typeof check?.context === 'string') required.add(check.context)
  } else if (rateLimited(rules) || rules.status >= 500 || rules.status === 401) return undefined
  // A plan without branch rules for private repositories cannot require a check through one.
  else if (rules.status !== 403 || !/upgrade to github/i.test(await rules.text())) return null
  const branch = await request(`/repos/${repository}/branches/${ref}`)
  if (!branch.ok) return rateLimited(branch) || branch.status >= 500 || branch.status === 401 ? undefined : null
  const { protected: isProtected, protection } = (await branch.json()) as {
    protected?: boolean
    protection?: {
      required_status_checks?: { enforcement_level?: string; contexts?: unknown[]; checks?: { context?: unknown }[] }
    }
  }
  if (isProtected && !protection) return null
  const classic = isProtected ? protection?.required_status_checks : undefined
  if (classic && classic.enforcement_level !== 'off')
    for (const context of [...(classic.contexts ?? []), ...(classic.checks ?? []).map((check) => check?.context)])
      if (typeof context === 'string') required.add(context)
  return [...required]
}

const rateLimited = (response: Response) =>
  response.status === 429 || (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0')
