import { expect, test } from 'bun:test'
import { GitHubPollingProvider } from './provider'
import { GitHubPrWatchPolicy } from './watch-policy'
import { githubOutputAdapter } from '../outputs/github'
import type { VerifiedIngressEvent } from '../types'

const head = 'a'.repeat(40)
const config = { kind: 'pr-checks', owner: 'acme', repo: 'widgets', number: 7, connectionRevision: 'revision' }
const connection = {
  id: 'connection',
  squadId: 'squad',
  providerKey: 'github',
  adapterVersion: 1,
  configuration: config,
}
const pullRequest = (draft: boolean, overrides = {}) => ({
  headRefOid: head,
  state: 'OPEN',
  isDraft: draft,
  commits: {
    nodes: [
      {
        commit: {
          oid: head,
          statusCheckRollup: {
            state: 'PENDING',
            contexts: { checkRunCountsByState: [{ state: 'IN_PROGRESS', count: 1 }] },
          },
        },
      },
    ],
  },
  ...overrides,
})
const checks = (state: string, contexts: unknown, oid = head) => ({
  commits: { nodes: [{ commit: { oid, statusCheckRollup: { state, contexts } } }] },
})
const queued = { checkRunCountsByState: [{ state: 'QUEUED', count: 1 }] }
const skipped = { checkRunCountsByState: [{ state: 'SKIPPED', count: 1 }] }

test.each([true, false])(
  'observes the exact head of an open PR (draft: %s) without emitting any events',
  async (draft) => {
    const requests: string[] = []
    const provider = new GitHubPollingProvider(
      async () => 'fixture',
      async (url) => {
        requests.push(String(url))
        return Response.json({ data: { repository: { pullRequest: pullRequest(draft) } } })
      }
    )
    const result = await provider.capabilities.event_polling!.poll(connection, null)
    expect(requests.map((url) => new URL(url).pathname)).toEqual(['/graphql'])
    expect(result.events).toEqual([])
    expect(result.nextCursor).toMatchObject({ pendingPrChecks: { headSha: head, connectionRevision: 'revision' } })
    expect(result.nextCursor.deliveryPresentation).toBeUndefined()
  }
)

test('finds a running check beyond the first 100 contexts in one budgeted request', async () => {
  const suite = [...Array.from({ length: 100 }, () => ({ status: 'COMPLETED' })), { status: 'IN_PROGRESS' }]
  const requests: string[] = []
  const provider = new GitHubPollingProvider(
    async () => 'fixture',
    async (url, options) => {
      requests.push(new URL(url).pathname)
      const { query } = JSON.parse(String(options?.body)) as { query: string }
      // GitHub's node page can omit the active check; counts describe the whole rollup.
      const pageSize = Number(query.match(/contexts\(first:\s*(\d+)\)/)?.[1])
      const contexts = {
        ...(query.includes('nodes { ... on CheckRun') ? { nodes: suite.slice(0, pageSize) } : {}),
        ...(/checkRunCountsByState\s*\{\s*state\s+count\s*\}/.test(query)
          ? {
              checkRunCountsByState: [
                { state: 'COMPLETED', count: suite.filter(({ status }) => status === 'COMPLETED').length },
                { state: 'IN_PROGRESS', count: suite.filter(({ status }) => status === 'IN_PROGRESS').length },
              ],
            }
          : {}),
      }
      return Response.json({
        data: {
          repository: {
            pullRequest: pullRequest(true, {
              commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { state: 'PENDING', contexts } } }] },
            }),
          },
        },
      })
    }
  )
  const result = await provider.capabilities.event_polling!.poll(connection, null)
  expect(requests).toEqual(['/graphql'])
  expect(result.budgetUnitsConsumed).toBe(1)
  expect(result.events).toEqual([])
  expect(result.nextCursor).toMatchObject({ pendingPrChecks: { headSha: head } })
})

test.each([
  ['closed PR', { state: 'CLOSED' }],
  ['merged PR', { state: 'MERGED' }],
  ['unknown lifecycle', { state: undefined }],
  ['missing checks', { commits: undefined }],
  ['checks on another head', checks('PENDING', queued, 'b'.repeat(40))],
  ['failed aggregate with another check queued', checks('FAILURE', queued)],
  ['completed checks and optional skip', checks('SUCCESS', skipped)],
  ['skip alone is not proof of pending CI', checks('PENDING', skipped)],
  ['expected but no queued or running check', checks('EXPECTED', {})],
  ['unknown checks', checks('UNKNOWN', queued)],
  ['no rollup counts', checks('PENDING', { checkRunCountsByState: null })],
  ['zero active checks', checks('PENDING', { checkRunCountsByState: [{ state: 'QUEUED', count: 0 }] })],
  ['invalid count', checks('PENDING', { statusContextCountsByState: [{ state: 'PENDING', count: '1' }] })],
])('clears a previous pending observation for %s', async (_name, overrides) => {
  const provider = new GitHubPollingProvider(
    async () => 'fixture',
    async () => Response.json({ data: { repository: { pullRequest: pullRequest(true, overrides) } } })
  )
  const result = await provider.capabilities.event_polling!.poll(connection, { pendingPrChecks: { headSha: head } })
  expect(result.events).toEqual([])
  expect(result.nextCursor.pendingPrChecks).toBeUndefined()
})

test('observes pending legacy commit statuses without a queued check run', async () => {
  const provider = new GitHubPollingProvider(
    async () => 'fixture',
    async (_url, options) => {
      const { query } = JSON.parse(String(options?.body)) as { query: string }
      const contexts = /statusContextCountsByState\s*\{\s*state\s+count\s*\}/.test(query)
        ? { statusContextCountsByState: [{ state: 'PENDING', count: 1 }] }
        : {}
      return Response.json({ data: { repository: { pullRequest: pullRequest(false, checks('PENDING', contexts)) } } })
    }
  )
  const result = await provider.capabilities.event_polling!.poll(connection, null)
  expect(result.nextCursor).toMatchObject({ pendingPrChecks: { headSha: head } })
})

test('watches the checks of every followed PR despite live webhooks, without restarting ordinary event polling', async () => {
  const policy = new GitHubPrWatchPolicy({
    listWorkStreams: async () => [
      {
        squadId: 'squad',
        status: 'active',
        watchChecks: true,
        metadata: {
          codeHost: { integration: 'github', repository: 'Acme/Widgets', changeRequest: { number: 7 } },
          tracked: [{ integration: 'github', repository: 'others/widgets', kind: 'pull_request', number: 7 }],
        },
      },
    ],
    resolveConnection: async () => ({ id: 'connection', materialRevision: 'revision' }),
    lastRealDeliveries: async () =>
      new Map([
        ['acme/widgets', new Date()],
        ['others/widgets', new Date()],
      ]),
  })
  const watches = await policy.listWatches()
  expect(watches.map((watch) => watch.connection.configuration)).toEqual([config, { ...config, owner: 'others' }])
})

test('checks and event watches alternate, so neither kind is starved by a full tick', async () => {
  const stream = (number: number) => ({
    squadId: 'squad',
    status: 'active',
    watchChecks: true,
    metadata: { codeHost: { integration: 'github', repository: 'acme/widgets', changeRequest: { number } } },
  })
  const policy = new GitHubPrWatchPolicy({
    listWorkStreams: async () => [stream(1), stream(2), { ...stream(3), watchChecks: false }],
    resolveConnection: async () => ({ id: 'connection', materialRevision: 'revision' }),
    lastRealDeliveries: async () => new Map(),
  })
  const keys = (await policy.listWatches()).map((watch) => watch.resourceKey.split('#')[1])
  expect(keys).toEqual(['1', '1:pr-checks', '2', '2:pr-checks', '3'])
})

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
/** A pull request whose only workflow run finished ten minutes ago with one job. */
const finishedPullRequest = (conclusion: string, overrides = {}) => ({
  ...pullRequest(true),
  baseRefName: 'main',
  createdAt: minutesAgo(60),
  commits: {
    nodes: [
      {
        commit: {
          oid: head,
          statusCheckRollup: {
            state: conclusion,
            contexts: {
              nodes: [
                {
                  __typename: 'CheckRun',
                  databaseId: 1,
                  name: 'test',
                  status: 'COMPLETED',
                  conclusion,
                  completedAt: minutesAgo(10),
                  detailsUrl: 'https://github.com/acme/widgets/actions/runs/5/job/1',
                  checkSuite: {
                    app: { slug: 'github-actions' },
                    workflowRun: { databaseId: 5, event: 'pull_request', workflow: { name: 'CI' } },
                  },
                },
              ],
            },
          },
          checkSuites: {
            nodes: [
              {
                status: 'COMPLETED',
                conclusion,
                createdAt: minutesAgo(30),
                updatedAt: minutesAgo(10),
                app: { slug: 'github-actions' },
                workflowRun: { databaseId: 5, event: 'pull_request', url: '', workflow: { name: 'CI' } },
              },
            ],
          },
        },
      },
    ],
  },
  ...overrides,
})

/** GitHub as one poll sees it; `requests` lists the paths read. */
function github(options: {
  pullRequest: unknown
  errors?: unknown
  rules?: () => Response
  branch?: () => Response
  page?: (query: string) => unknown
}) {
  const requests: string[] = []
  const provider = new GitHubPollingProvider(
    async () => 'fixture',
    async (url, init) => {
      const { pathname } = new URL(String(url))
      requests.push(pathname)
      if (pathname.includes('/rules/branches/')) return options.rules?.() ?? Response.json([])
      if (pathname.includes('/branches/')) return options.branch?.() ?? Response.json({ protected: false })
      const { query } = JSON.parse(String(init?.body)) as { query: string }
      if (query.includes('CommitChecksPage')) return Response.json({ data: { repository: options.page?.(query) } })
      return Response.json({
        data: { repository: { databaseId: 10, pullRequest: options.pullRequest } },
        ...(options.errors ? { errors: options.errors } : {}),
      })
    }
  )
  return { requests, poll: (cursor: Record<string, unknown> | null) => poll(provider, cursor) }
}
const poll = (provider: GitHubPollingProvider, cursor: Record<string, unknown> | null) =>
  provider.capabilities.event_polling!.poll(connection, cursor)
const published = (events: readonly VerifiedIngressEvent[], kind: 'poll' | 'webhook' = 'poll') =>
  events.flatMap((event) => githubOutputAdapter.normalize({ ...event, githubObservation: { kind } }))

test('publishes the result of a finished commit once, with two extra reads for the required checks', async () => {
  const rules = () =>
    Response.json([{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'test' }] } }])
  const { requests, poll } = github({ pullRequest: finishedPullRequest('SUCCESS'), rules })
  const first = await poll(null)
  expect(requests).toEqual(['/graphql', '/repos/acme/widgets/rules/branches/main', '/repos/acme/widgets/branches/main'])
  expect(first).toMatchObject({ budgetUnitsConsumed: 3, idle: true })
  const [fact, ...others] = published(first.events)
  expect(others).toEqual([])
  expect(fact).toMatchObject({
    output: 'pull_request.checks_reported',
    resourceKey: 'acme/widgets#7',
    subject: `CI passed: acme/widgets PR 7 at ${head.slice(0, 9)}`,
    data: { state: 'success', draft: true, pullRequest: { number: 7, headSha: head } },
  })
  // A restart or the next poll continues from the stored cursor, and reads one request.
  const next = await poll(JSON.parse(JSON.stringify(first.nextCursor)))
  expect(next).toMatchObject({ events: [], idle: true, budgetUnitsConsumed: 1 })
  // Without the saved cursor the same result keeps its event key, so storage deduplicates it.
  expect(published((await poll(null)).events)[0]!.eventKey).toBe(fact!.eventKey)
  // The event is Ficus's own observation: a signed webhook of that name publishes nothing.
  expect(published(first.events, 'webhook')).toEqual([])
})

test('names each failed check with its link in the notice', async () => {
  const [fact] = published((await github({ pullRequest: finishedPullRequest('FAILURE') }).poll(null)).events)
  expect(fact!.body).toBe(
    [
      'All checks finished on pull request 7 in acme/widgets: 1 failed, 0 passed.',
      `Commit: ${head}`,
      '- "test" in "CI": failure https://github.com/acme/widgets/actions/runs/5/job/1',
      'https://github.com/acme/widgets/pull/7',
    ].join('\n')
  )
})

test.each([
  ['refused', () => Response.json({ message: 'Resource not accessible' }, { status: 403 }), 'unknown'],
  [
    'not part of the plan',
    () => Response.json({ message: 'Upgrade to GitHub Pro or make this repository public' }, { status: 403 }),
    'success',
  ],
])('required checks that are %s decide what a green commit may claim', async (_name, rules, state) => {
  const { events } = await github({ pullRequest: finishedPullRequest('SUCCESS'), rules }).poll(null)
  expect(published(events)[0]!.data.state).toBe(state)
})

test('a passing outage keeps the stored state and says nothing until the next poll', async () => {
  const outage = github({
    pullRequest: finishedPullRequest('SUCCESS'),
    rules: () => new Response('', { status: 502 }),
  })
  const result = await outage.poll(null)
  expect(result.events).toEqual([])
  expect(result.idle).toBeUndefined()
  expect((await github({ pullRequest: null }).poll(result.nextCursor)).nextCursor).toEqual(result.nextCursor)
  const recovered = await github({ pullRequest: finishedPullRequest('SUCCESS') }).poll(result.nextCursor)
  expect(published(recovered.events)[0]!.data.state).toBe('success')
})

test('an outage on the first reading does not turn old checks into news', async () => {
  const old = JSON.parse(
    JSON.stringify(finishedPullRequest('SUCCESS')).replaceAll(/"(completedAt|updatedAt|createdAt)":"[^"]+"/g, (field) =>
      field.replace(/:"[^"]+"/, `:"${minutesAgo(300)}"`)
    )
  )
  const down = await github({ pullRequest: old, rules: () => new Response('', { status: 502 }) }).poll(null)
  expect(down.events).toEqual([])
  expect((await github({ pullRequest: old }).poll(down.nextCursor)).events).toEqual([])
})

test('a missing permission is reported once per commit instead of silence', async () => {
  const refused = github({ pullRequest: pullRequest(true, { commits: null }), errors: [{ type: 'FORBIDDEN' }] })
  const checks = { version: 1, headSha: head, firstSeenAt: Date.now() - 10 * 60_000, sawPush: false }
  const first = await refused.poll({ checks })
  expect(published(first.events)[0]).toMatchObject({ data: { action: 'unreadable', state: 'unknown' } })
  expect(published(first.events)[0]!.body).toContain('Ficus cannot read the checks on pull request 7')
  expect((await refused.poll(first.nextCursor)).events).toEqual([])
})

test('reads every page of checks, and gives up on a commit with too many', async () => {
  const more = (hasNextPage: boolean) => {
    const pr = finishedPullRequest('SUCCESS')
    Object.assign(pr.commits.nodes[0]!.commit.statusCheckRollup.contexts, {
      pageInfo: { hasNextPage: true, endCursor: 'next' },
    })
    const failed = { __typename: 'StatusContext', context: 'coverage', state: 'FAILURE', createdAt: minutesAgo(10) }
    const page = { nodes: [failed], pageInfo: { hasNextPage, endCursor: 'next' } }
    return github({ pullRequest: pr, page: () => ({ object: { statusCheckRollup: { contexts: page } } }) })
  }
  expect(published((await more(false).poll(null)).events)[0]!.data).toMatchObject({
    state: 'failure',
    checks: { passed: 1, listed: [{ name: 'coverage' }] },
  })
  const endless = more(true)
  const checks = { version: 1, headSha: head, firstSeenAt: Date.now() - 10 * 60_000, sawPush: false }
  expect(published((await endless.poll({ checks })).events)[0]!.data.action).toBe('unreadable')
  expect(endless.requests).toHaveLength(5)
})

test('a merge queue notice says that its own checks are not included', async () => {
  const pr = finishedPullRequest('SUCCESS', { isInMergeQueue: true })
  const [fact] = published((await github({ pullRequest: pr }).poll(null)).events)
  expect(fact!.body).toContain('in a merge queue, which runs its own checks on a separate commit')
})
