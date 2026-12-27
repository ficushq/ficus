import { expect, spyOn, test } from 'bun:test'
import { GitHubPollingProvider } from './provider'
import { GitHubPrWatchPolicy } from './watch-policy'
import { logReviewIgnored } from './review-trace'
import { githubOutputAdapter } from '../outputs/github'
import type { EventPollingSignal, RuntimeConnection } from '../types'

const head = 'a'.repeat(40)
const older = 'b'.repeat(40)
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
const connection = (configuration: Record<string, unknown>): RuntimeConnection<never> =>
  ({ id: 'connection', squadId: 'squad', providerKey: 'github', adapterVersion: 1, configuration }) as never
const waiting = {
  kind: 'pr-checks',
  owner: 'acme',
  repo: 'widgets',
  number: 7,
  connectionRevision: 'r',
  delivery: true,
}

type Verdict = { id: number; state: string; submittedAt: string; commit?: string }

/** A pull request with green checks, as GitHub shows it to one poll after another. */
function github(verdicts: Verdict[], pullRequest: Record<string, unknown> = {}) {
  const state = { verdicts, pullRequest, reviewStatus: 200, errors: undefined as unknown }
  const requests: string[] = []
  const native = () => ({
    id: 70,
    number: 7,
    state: state.pullRequest.state ? 'closed' : 'open',
    merged: state.pullRequest.state === 'MERGED',
    merged_at: state.pullRequest.mergedAt ?? null,
    closed_at: state.pullRequest.closedAt ?? null,
    updated_at: minutesAgo(1),
    user: { id: 1, login: 'author', type: 'User' },
    head: { sha: head, ref: 'work' },
    base: { ref: 'main', repo: { id: 10, full_name: 'acme/widgets' } },
  })
  const review = (verdict: Verdict) => ({
    id: verdict.id,
    state: verdict.state,
    body: 'Looks good.',
    user: { id: 2, login: 'maintainer', type: 'User' },
    submitted_at: verdict.submittedAt,
    commit_id: verdict.commit ?? head,
    author_association: 'MEMBER',
    html_url: `https://github.com/acme/widgets/pull/7#pullrequestreview-${verdict.id}`,
  })
  const fetch = async (url: string, init?: RequestInit) => {
    const { pathname } = new URL(url)
    if (pathname !== '/graphql') {
      requests.push(pathname)
      if (pathname.includes('/rules/branches/')) return Response.json([])
      if (pathname.includes('/branches/')) return Response.json({ protected: false })
      const id = /\/reviews\/(\d+)$/.exec(pathname)?.[1]
      if (id && state.reviewStatus !== 200) return new Response('{}', { status: state.reviewStatus })
      if (id) return Response.json(review(state.verdicts.find((verdict) => String(verdict.id) === id)!))
      if (/\/reviews$/.test(pathname)) return Response.json(state.verdicts.map(review))
      return Response.json(
        /\/pulls\/7$/.test(pathname) ? native() : /\/issues\/7$/.test(pathname) ? { number: 7 } : [],
        {
          headers: { date: new Date().toUTCString() },
        }
      )
    }
    const { variables } = JSON.parse(String(init?.body))
    return Response.json({
      ...(state.errors ? { errors: state.errors } : {}),
      data: {
        repository: {
          databaseId: 10,
          pullRequest: {
            state: 'OPEN',
            isDraft: false,
            headRefOid: head,
            baseRefName: 'main',
            createdAt: minutesAgo(90),
            ...state.pullRequest,
            ...(variables.delivery && !state.errors
              ? {
                  latestOpinionatedReviews: {
                    nodes: state.verdicts.map((verdict) => ({
                      fullDatabaseId: String(verdict.id),
                      state: verdict.state,
                      submittedAt: verdict.submittedAt,
                      commit: { oid: verdict.commit ?? head },
                    })),
                  },
                }
              : {}),
            commits: {
              nodes: [
                {
                  commit: {
                    oid: head,
                    statusCheckRollup: {
                      state: 'SUCCESS',
                      contexts: {
                        nodes: [
                          { __typename: 'StatusContext', context: 'ci', state: 'SUCCESS', createdAt: minutesAgo(20) },
                        ],
                      },
                    },
                    checkSuites: {
                      nodes: [{ status: 'QUEUED', createdAt: minutesAgo(80), app: { slug: 'another-app' } }],
                    },
                  },
                },
              ],
            },
          },
        },
      },
    })
  }
  const capability = new GitHubPollingProvider(async () => 'fixture', fetch).capabilities.event_polling!
  return {
    state,
    requests,
    poll: (
      cursor: Record<string, unknown> | null,
      configuration: Record<string, unknown> = waiting,
      signal?: EventPollingSignal
    ) => capability.poll(connection(configuration), cursor, signal),
  }
}
const reviews = (events: readonly { type: string }[]) => events.filter((event) => event.type === 'pull_request_review')
const extraReads = (requests: string[]) => requests.filter((path) => path.includes('/pulls/'))

test('the event poller alone passes over an approval whose event was lost once any later event arrived', async () => {
  const h = github([])
  const pullRequest = { owner: 'acme', repo: 'widgets', number: 7, deliveryPresentation: true }
  const first = await h.poll(null, pullRequest)
  const polledAt = Date.parse(String(first.nextCursor.lastSuccessfulPollAt))
  h.state.verdicts = [{ id: 1, state: 'APPROVED', submittedAt: new Date(polledAt + 5_000).toISOString() }]
  const second = await h.poll(first.nextCursor, {
    ...pullRequest,
    // Another event of the same repository, half a minute after the approval.
    lastVerifiedWebhookDeliveryAt: new Date(polledAt + 35_000).toISOString(),
  })
  expect(second.events).toEqual([])
  expect(Object.keys(second.nextCursor.reviews as object)).toEqual(['1'])
  expect((await h.poll(second.nextCursor, pullRequest)).events).toEqual([])
})

test('an approval of the current head is read back once, in the form GitHub delivers it', async () => {
  const h = github([{ id: 1, state: 'APPROVED', submittedAt: minutesAgo(5) }])
  const first = await h.poll(null)
  const [event] = reviews(first.events)
  expect(event).toMatchObject({ githubObservation: { kind: 'poll', late: true } })
  expect(githubOutputAdapter.normalize(event as never)[0]).toMatchObject({
    output: 'pull_request.reviewed',
    late: true,
    data: {
      state: 'approved',
      actor: 'maintainer',
      reviewedHeadSha: head,
      authorAssociation: 'MEMBER',
      pullRequest: { number: 7, headSha: head },
    },
  })
  expect(extraReads(h.requests)).toEqual(['/repos/acme/widgets/pulls/7', '/repos/acme/widgets/pulls/7/reviews/1'])
  h.requests.length = 0
  const second = await h.poll(first.nextCursor)
  expect(reviews(second.events)).toEqual([])
  expect(h.requests).toEqual([])
  expect(second.budgetUnitsConsumed).toBe(1)
  expect(second.idle).toBe(true)
})

test('a verdict that changes is read again, and a request for changes counts on an older commit too', async () => {
  const h = github([{ id: 1, state: 'APPROVED', submittedAt: minutesAgo(9), commit: older }])
  const first = await h.poll(null)
  // GitHub keeps an approval of an older commit; nobody waits for that one.
  expect(reviews(first.events)).toEqual([])
  h.state.verdicts = [{ id: 2, state: 'CHANGES_REQUESTED', submittedAt: minutesAgo(5), commit: older }]
  const second = await h.poll(first.nextCursor)
  expect(reviews(second.events)).toMatchObject([{ payload: { action: 'submitted', review: { id: 2 } } }])
  h.state.verdicts = [{ id: 3, state: 'APPROVED', submittedAt: minutesAgo(3) }]
  const third = await h.poll(second.nextCursor)
  expect(reviews(third.events)).toMatchObject([{ payload: { review: { id: 3, state: 'approved' } } }])
})

test('a new review is left to its event for two minutes, and the poll comes back soon', async () => {
  const h = github([{ id: 1, state: 'APPROVED', submittedAt: minutesAgo(1) }])
  const first = await h.poll(null)
  expect(reviews(first.events)).toEqual([])
  expect(extraReads(h.requests)).toEqual([])
  expect(first.idle).toBeFalsy()
  h.state.verdicts[0]!.submittedAt = minutesAgo(3)
  expect(reviews((await h.poll(first.nextCursor)).events)).toHaveLength(1)
})

test('reviews from before the pull request was followed are not news', async () => {
  const h = github([{ id: 1, state: 'CHANGES_REQUESTED', submittedAt: minutesAgo(600) }])
  expect(reviews((await h.poll(null)).events)).toEqual([])
  expect(extraReads(h.requests)).toEqual([])
})

test('a pull request nobody waits for costs nothing more, and what it missed is noticed once somebody does', async () => {
  const h = github([{ id: 1, state: 'APPROVED', submittedAt: minutesAgo(5) }])
  const first = await h.poll(null, { ...waiting, delivery: undefined })
  expect(reviews(first.events)).toEqual([])
  expect(extraReads(h.requests)).toEqual([])
  expect(reviews((await h.poll(first.nextCursor)).events)).toHaveLength(1)
})

test.each([
  ['MERGED', 'pull_request.merged'],
  ['CLOSED', 'pull_request.closed'],
])('a pull request that was %s is read back once', async (state, output) => {
  const at = minutesAgo(5)
  const h = github([], { state, closedAt: at, mergedAt: state === 'MERGED' ? at : null })
  const first = await h.poll(null)
  expect(first.events).toHaveLength(1)
  expect(githubOutputAdapter.normalize(first.events[0]!)[0]).toMatchObject({ output, occurredAt: at, late: true })
  const second = await h.poll(first.nextCursor)
  expect(second.events).toEqual([])
  expect(second.idle).toBe(true)
})

test('a review that cannot be read is tried again and does not hold up the notice about the checks', async () => {
  const h = github([{ id: 1, state: 'APPROVED', submittedAt: minutesAgo(5) }])
  h.state.reviewStatus = 502
  const first = await h.poll(null)
  expect(first.events.map((event) => event.type)).toEqual(['ficus.pull_request_checks'])
  expect(first.idle).toBeFalsy()
  h.state.reviewStatus = 200
  expect((await h.poll(first.nextCursor)).events.map((event) => event.type)).toEqual(['pull_request_review'])
})

test('reviews that GitHub refuses to show do not make the checks unreadable', async () => {
  const h = github([])
  h.state.errors = [{ type: 'FORBIDDEN', path: ['repository', 'pullRequest', 'latestOpinionatedReviews'] }]
  const [notice] = (await h.poll(null)).events
  expect(notice).toMatchObject({ payload: { notice: { action: 'finished', state: 'success' } } })
})

test('a tick without room for the reads leaves them to the next poll', async () => {
  const h = github([{ id: 1, state: 'APPROVED', submittedAt: minutesAgo(5) }])
  let left = 2
  const signal = Object.defineProperties(new AbortController().signal, {
    remainingBudgetUnits: { get: () => left },
    reserveRequest: {
      value: () => {
        if (left-- <= 0) throw new Error('over budget')
      },
    },
  }) as EventPollingSignal
  // The checks are reported already, so that only the review asks for more requests.
  const settled = await h.poll(null, { ...waiting, delivery: undefined })
  const full = await h.poll(settled.nextCursor, waiting, signal)
  expect(full.events).toEqual([])
  expect(full.idle).toBeFalsy()
  expect(left).toBe(1)
  expect(reviews((await h.poll(full.nextCursor)).events)).toHaveLength(1)
})

test('only a pull request that a completion-ready stream delivers is watched for its reviews', async () => {
  const stream = (overrides: Record<string, unknown>) => ({
    squadId: 'squad',
    status: 'active',
    watchChecks: true,
    metadata: {
      codeHost: { integration: 'github', repository: 'Acme/Widgets', changeRequest: { number: 7 } },
      tracked: [{ integration: 'github', repository: 'acme/other', kind: 'pull_request', number: 8 }],
    },
    ...overrides,
  })
  const delivering = async (streams: ReturnType<typeof stream>[]) =>
    (
      await new GitHubPrWatchPolicy({
        listWorkStreams: async () => streams,
        resolveConnection: async () => ({ id: 'connection', materialRevision: 'revision' }),
        lastRealDeliveries: async () => new Map(),
      }).listWatches()
    ).flatMap((watch) => {
      const config = watch.connection.configuration as { kind?: string; number: number; delivery?: true }
      return config.kind === 'pr-checks' && config.delivery ? [config.number] : []
    })
  expect(await delivering([stream({})])).toEqual([])
  expect(await delivering([stream({ deliveryPresentation: true })])).toEqual([7])
  // Another stream that merely follows it does not end that, whichever comes last.
  expect(await delivering([stream({ deliveryPresentation: true }), stream({})])).toEqual([7])
})

test('an ignored review leaves one line with its delivery and the reason, and nothing its author wrote', () => {
  const lines: string[] = []
  const output = spyOn(console, 'log').mockImplementation((...parts: unknown[]) => void lines.push(parts.join(' ')))
  try {
    const event = {
      type: 'pull_request_review',
      githubObservation: { kind: 'webhook' as const, deliveryId: 'delivery-1' },
      payload: {
        action: 'submitted',
        repository: { full_name: 'acme/widgets' },
        pull_request: { number: 7 },
        review: { id: 1, state: 'approved', body: 'secret words', user: { login: 'maintainer' } },
      },
    }
    logReviewIgnored(event, 'nobody follows it', 'squad')
    logReviewIgnored({ ...event, type: 'issue_comment' }, 'nobody follows it')
  } finally {
    output.mockRestore()
  }
  expect(lines).toHaveLength(1)
  expect(lines[0]).toContain(
    'Review 1 on acme/widgets#7 (submitted, approved; delivery delivery-1) ignored for squad squad: nobody follows it'
  )
  expect(lines[0]).not.toMatch(/secret|maintainer/)
})
