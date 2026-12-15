import { expect, test } from 'bun:test'
import { GitHubPollingProvider } from './provider'
import { GitHubPrWatchPolicy } from './watch-policy'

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

test('watches only the canonical PR for checks despite live webhooks, without restarting ordinary event polling', async () => {
  const policy = new GitHubPrWatchPolicy({
    listWorkStreams: async () => [
      {
        squadId: 'squad',
        status: 'active',
        pendingPrChecks: true,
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
  expect(watches.map((watch) => watch.connection.configuration)).toEqual([config])
})
