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
          statusCheckRollup: { state: 'PENDING', contexts: { nodes: [{ status: 'IN_PROGRESS' }] } },
        },
      },
    ],
  },
  ...overrides,
})
const checks = (state: string, nodes: unknown[], oid = head) => ({
  commits: { nodes: [{ commit: { oid, statusCheckRollup: { state, contexts: { nodes } } } }] },
})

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

test.each([
  ['closed PR', { state: 'CLOSED' }],
  ['merged PR', { state: 'MERGED' }],
  ['unknown lifecycle', { state: undefined }],
  ['missing checks', { commits: undefined }],
  ['checks on another head', checks('PENDING', [{ status: 'QUEUED' }], 'b'.repeat(40))],
  ['failed aggregate with another check queued', checks('FAILURE', [{ status: 'QUEUED' }])],
  ['completed checks and optional skip', checks('SUCCESS', [{ status: 'COMPLETED', conclusion: 'SKIPPED' }])],
  ['skip alone is not proof of pending CI', checks('PENDING', [{ status: 'COMPLETED', conclusion: 'SKIPPED' }])],
  ['expected but no queued or running check', checks('EXPECTED', [])],
  ['unknown checks', checks('UNKNOWN', [{ status: 'QUEUED' }])],
])('clears a previous pending observation for %s', async (_name, overrides) => {
  const provider = new GitHubPollingProvider(
    async () => 'fixture',
    async () => Response.json({ data: { repository: { pullRequest: pullRequest(true, overrides) } } })
  )
  const result = await provider.capabilities.event_polling!.poll(connection, { pendingPrChecks: { headSha: head } })
  expect(result.events).toEqual([])
  expect(result.nextCursor.pendingPrChecks).toBeUndefined()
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
