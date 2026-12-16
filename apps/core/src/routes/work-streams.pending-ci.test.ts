import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import { and, eq, inArray } from 'drizzle-orm'
import { createBlankWorkflow, createWorkflowRun, type WorkStream } from '@ficus/shared'
import {
  db,
  squads,
  workStreams,
  workStreamFlowRuns,
  integrationConnections,
  integrationEventPollingCursors,
  integrationOutputEvents,
} from '../db'
import { createTestGitHubConnection } from '../test-utils/github-connection'
import { useEnabledIntegrationFixtures } from '../test-utils/enabled-integrations'
import { listGitHubPrWorkStreamCandidates } from '../services/integrations/github/database-watch-source'
import { GitHubPrWatchPolicy } from '../services/integrations/github/watch-policy'
import { GitHubPollingProvider } from '../services/integrations/github/provider'
import { workStreamsRouter } from './work-streams'

useEnabledIntegrationFixtures('github')

function reader(scopes: string[]) {
  const app = new Hono()
  app.use('*', async (c, next) => {
    c.set('identity', { type: 'system', systemTokenId: 'fixture', name: 'fixture', scopes })
    await next()
  })
  return app.route('/api/workstreams', workStreamsRouter)
}

test('the Feed list projects only fresh exact-head checks on the running flow’s authorized own PR', async () => {
  const squadId = crypto.randomUUID()
  const repository = `example/repo-${squadId}`
  const pullRequestKey = `github:${repository}:pull_request:7`
  await db.insert(squads).values({ id: squadId, name: `Checks ${squadId}`, purpose: 'Feed CI fixture' })
  const connection = await createTestGitHubConnection({ squadId, login: `checks-${squadId}` })
  const unassigned = await createTestGitHubConnection({ login: `unassigned-${squadId}` })
  const [account] = await db.select().from(integrationConnections).where(eq(integrationConnections.id, connection.id))
  const metadata = { codeHost: { integration: 'github', repository, changeRequest: { number: 7 } } }
  const definition = createBlankWorkflow()
  const state = createWorkflowRun(definition)
  let cleanupResourceKey: string | undefined
  const eventIds: string[] = []
  try {
    const makeStream = async (title: string, streamMetadata: unknown, status = state.status) => {
      const [stream] = await db
        .insert(workStreams)
        .values({ squadId, title, status: 'active', metadata: streamMetadata })
        .returning()
      await db.insert(workStreamFlowRuns).values({
        workStreamId: stream!.id,
        activated: true,
        state: { ...state, status },
        source: { schemaVersion: 1, source: { kind: 'inline' }, definition },
        createRequestId: crypto.randomUUID(),
        createRequestHash: 'fixture',
        createdBy: 'test',
      })
      return stream!.id
    }
    const id = await makeStream('Own draft PR', metadata)
    const other = await makeStream('Same number in another repository', {
      codeHost: { ...metadata.codeHost, repository: 'other/repo' },
    })
    const tracked = await makeStream('Tracks this PR', {
      tracked: [
        {
          integration: 'github',
          repository,
          kind: 'pull_request',
          number: 7,
        },
      ],
    })
    const finished = await makeStream('Completion ready', metadata, 'completion-ready')
    const inaccessible = await makeStream('Wrong connection', {
      codeHost: { ...metadata.codeHost, connectionId: unassigned.id },
    })
    const policy = new GitHubPrWatchPolicy({
      listWorkStreams: listGitHubPrWorkStreamCandidates,
      resolveConnection: async (squad, selected) =>
        squad === squadId && (!selected || selected === connection.id) ? account : undefined,
      lastRealDeliveries: async () =>
        new Map([
          [repository, new Date()],
          ['other/repo', new Date()],
        ]),
    })
    const watch = (await policy.listWatches()).find((watch) => watch.resourceKey.endsWith(`${repository}#7:pr-checks`))
    if (!watch) throw new Error('Expected a checks-only watch for the bound PR')
    const { resourceKey } = watch
    cleanupResourceKey = resourceKey
    let head = 'a'.repeat(40)
    let checkState = 'PENDING'
    const provider = new GitHubPollingProvider(
      async () => 'fixture',
      async () =>
        Response.json({
          data: {
            repository: {
              pullRequest: {
                state: 'OPEN',
                isDraft: true,
                headRefOid: head,
                commits: {
                  nodes: [
                    {
                      commit: {
                        oid: head,
                        statusCheckRollup: {
                          state: checkState,
                          contexts: { checkRunCountsByState: [{ state: 'QUEUED', count: 1 }] },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        })
    )
    const pollingConnection = {
      ...watch.connection,
      configuration: provider.parseConfig(watch.connection.configuration),
    }
    const poll = async () => {
      const { nextCursor } = await provider.capabilities.event_polling!.poll(pollingConnection, null)
      await db
        .insert(integrationEventPollingCursors)
        .values({ providerKey: 'github', resourceKey, cursor: nextCursor })
        .onConflictDoUpdate({
          target: [integrationEventPollingCursors.providerKey, integrationEventPollingCursors.resourceKey],
          set: { cursor: nextCursor },
        })
    }
    const list = async (authorized = true) => {
      const app = reader(['workstreams:read', ...(authorized ? ['integrations:read'] : [])])
      const response = await app.request(
        `/api/workstreams?squadId=${squadId}&statuses=active,queued&respectAttention=true`
      )
      expect(response.status).toBe(200)
      return new Map(((await response.json()) as WorkStream[]).map((row) => [row.id, row]))
    }
    expect((await list()).get(id)?.pendingCi).toBeUndefined()
    await poll()
    const rows = await list()
    expect(rows.get(id)).toMatchObject({ derivedState: 'idle', pendingCi: { pullRequestKey }, openWaits: [] })
    expect(Object.keys(rows.get(id)!.pendingCi!).sort()).toEqual(['expiresAt', 'pullRequestKey'])
    expect(rows.get(id)?.delivery).toBeUndefined()
    for (const unrelated of [other, tracked, finished, inaccessible])
      expect(rows.get(unrelated)?.pendingCi).toBeUndefined()
    const redacted = (await list(false)).get(id)
    expect(redacted).toMatchObject({ derivedState: 'idle', metadata })
    expect(redacted?.pendingCi).toBeUndefined()

    const setObservationTime = (observedAt: number) =>
      db
        .update(integrationEventPollingCursors)
        .set({
          cursor: {
            pendingPrChecks: {
              version: 1,
              headSha: head,
              observedAt: new Date(observedAt).toISOString(),
              connectionRevision: account!.materialRevision,
            },
          },
        })
        .where(eq(integrationEventPollingCursors.resourceKey, resourceKey))
    // An expired saved cursor does not reassert CI (even if it still carries a positive entry).
    await setObservationTime(Date.now() - 360_000)
    expect((await list()).get(id)?.pendingCi).toBeUndefined()

    // GitHub publishes whole-second timestamps. A verified push received after the poll in that
    // same second disproves the old head; only a poll of the new head can restore the label.
    const providerSecond = Math.floor(Date.now() / 1_000) * 1_000 - 1_000
    await setObservationTime(providerSecond + 200)
    head = 'b'.repeat(40)
    const eventKey = crypto.randomUUID()
    const [update] = await db
      .insert(integrationOutputEvents)
      .values({
        integration: 'github',
        sourceKey: `fixture:${eventKey}`,
        eventKey,
        authority: { kind: 'connection', squadId, connectionId: connection.id },
        fact: {
          output: 'pull_request.updated',
          version: 1,
          eventKey,
          resourceKey: `${repository}#7`,
          occurredAt: new Date(providerSecond).toISOString(),
          subject: '',
          body: '',
          data: { repository, action: 'synchronize', pullRequest: { number: 7, headSha: head } },
        },
      })
      .returning()
    eventIds.push(update!.id)
    expect((await list()).get(id)?.pendingCi).toBeUndefined()
    await poll()
    expect((await list()).get(id)?.pendingCi?.pullRequestKey).toBe(pullRequestKey)
    checkState = 'SUCCESS'
    await poll()
    expect((await list()).get(id)?.pendingCi).toBeUndefined()
    checkState = 'PENDING'
    await poll()
    expect((await list()).get(id)?.pendingCi?.pullRequestKey).toBe(pullRequestKey)
    const revision = crypto.randomUUID()
    await db
      .update(integrationConnections)
      .set({ materialRevision: revision, validatedRevision: revision })
      .where(eq(integrationConnections.id, connection.id))
    expect((await list()).get(id)?.pendingCi).toBeUndefined()
    await db
      .update(integrationConnections)
      .set({ materialRevision: account!.materialRevision, validatedRevision: account!.materialRevision })
      .where(eq(integrationConnections.id, connection.id))
    await db.update(integrationConnections).set({ enabled: false }).where(eq(integrationConnections.id, connection.id))
    expect((await list()).get(id)?.pendingCi).toBeUndefined()
  } finally {
    if (eventIds.length) await db.delete(integrationOutputEvents).where(inArray(integrationOutputEvents.id, eventIds))
    if (cleanupResourceKey)
      await db
        .delete(integrationEventPollingCursors)
        .where(
          and(
            eq(integrationEventPollingCursors.providerKey, 'github'),
            eq(integrationEventPollingCursors.resourceKey, cleanupResourceKey)
          )
        )
    await unassigned.dispose()
    await connection.dispose()
    await db.delete(squads).where(eq(squads.id, squadId))
  }
})
