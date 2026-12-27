import { describe, expect, spyOn, test, setSystemTime } from 'bun:test'
import { checksFact } from '../../../test-utils/github-checks'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { createBlankWorkflow, createWorkflowRun, GITHUB_SELF_COMMENT_APP_REASON } from '@ficus/shared'
import { FICUS_GITHUB_APP_CLIENT_ID } from '@ficus/shared/oauth-providers/github/app'
import {
  db,
  squads,
  agents,
  agentTypes,
  users,
  roles,
  roleAssignments,
  workStreams,
  workStreamFlowRuns,
  inbox,
  integrationOutputEvents,
  integrationOutputDeliveries,
  integrationOutputTriggerRuns,
  githubFeedbackRevisions,
  githubTrustedAuthors,
  githubOutputProofs,
  setDatabaseQueryObserverForTest,
  chatSendReceipts,
  messages,
  integrationConnections,
  integrationConnectionAssignments,
  integrationAuditEvents,
  githubFeedbackScreenings,
  decisionLog,
  integrationEventPollingCursors,
} from '../../../db'
import { createPostgresConnection, getConnectionString, getPoolMax } from '../../../db/connection'
import { useEnabledIntegrationFixtures } from '../../../test-utils/enabled-integrations'
import { withOnePoolConnection } from '../../../test-utils/one-pool-connection'
import { InboxMessage } from '../../../entities/InboxMessage'
import { Agent, setSendMessageLockedHookForTests } from '../../../entities/Agent'
import { lockGitHubTrustAuthority } from './trust-authority-lock'
import * as api from '../../github/api-client'
import { githubOutputAdapter } from '../outputs/github'
import {
  publishIntegrationOutput,
  reconcileUnmatchedOutputs,
  reconcileOutputDeliveries,
  outputDeliveryHistory,
  isCurrentIntegrationNotification,
} from '../outputs/runtime'
import * as renewal from './feedback-renewal'
import { prepareGitHubOutputOutcome } from './feedback-routing'
import { observeUnfilteredGitHubFeedback } from './feedback-unfiltered'
import { captureGitHubFeedback, recordCanonicalGitHubFeedback } from './feedback-store'
import { githubContentHash } from './feedback-envelope'
import { deliverInboxMessagesToAgent } from '../../inbox/inboxDelivery'
import { hasAcceptedGitHubFeedbackReceipts } from './feedback-release'
import { dispatchFlow, attachFlow } from '../../workflows/execution'
import { recordIntegrationOutput } from '../outputs/runtime'
import { setGitHubAuthorFilter } from './author-filter-setting'
import { Squad } from '../../../entities/Squad'
useEnabledIntegrationFixtures('github')

async function fixture(action: 'notify-manager' | 'notify-consultant' | 'start-workstream' = 'notify-manager') {
  const squadId = crypto.randomUUID(),
    typeId = crypto.randomUUID(),
    userId = crypto.randomUUID(),
    revision = crypto.randomUUID(),
    moderatorRole = crypto.randomUUID()
  await db.insert(users).values({ id: userId, email: `${userId}@routing.test` })
  await db
    .insert(agentTypes)
    .values({ id: typeId, name: typeId, model: 'anthropic:claude-sonnet-4-5', systemPrompt: 'Test' })
  const workflow = createBlankWorkflow()
  workflow.participants.worker!.agentTypeId = typeId
  await db.insert(squads).values({
    id: squadId,
    name: 'Routing',
    purpose: 'Test',
    metadata: {
      integrationRules: {
        github: [
          {
            id: 'rule',
            enabled: true,
            source: { integration: 'github', output: 'pull_request.comment', version: 1 },
            filters: { audience: 'any' },
            predicates: [],
            action: {
              type: action,
              ...(action === 'start-workstream' ? { workflow: { kind: 'inline', definition: workflow } } : {}),
            },
          },
        ],
      },
    },
  })
  const [manager] = await db.insert(agents).values({ squadId, agentTypeId: typeId, status: 'idle' }).returning()
  await db.update(squads).set({ managerAgentId: manager!.id }).where(eq(squads.id, squadId))
  const [connection] = await db
    .insert(integrationConnections)
    .values({
      providerKey: 'github',
      adapterVersion: 1,
      displayName: `Test ${squadId}`,
      configuration: {},
      credentialRef: `fixture:${squadId}`,
      enabled: true,
      authState: 'authenticated',
      healthState: 'healthy',
      materialRevision: revision,
      validatedRevision: revision,
      validationExpiresAt: new Date(Date.now() + 600_000),
    })
    .returning()
  await db
    .insert(integrationConnectionAssignments)
    .values({ squadId, providerKey: 'github', connectionId: connection!.id })
  const authority = { kind: 'connection' as const, squadId, connectionId: connection!.id, connectionRevision: revision }
  const native = {
    id: 30,
    user: { id: 2, login: 'author', type: 'User' },
    body: 'HELD_SENTINEL',
    html_url: 'https://github.com/acme/project/pull/3#issuecomment-30',
    created_at: '2026-10-02T10:00:00Z',
    updated_at: '2026-10-02T10:00:00Z',
  }
  const fact = () =>
    githubOutputAdapter.normalize({
      type: 'issue_comment',
      githubObservation: { kind: 'webhook' },
      payload: {
        action: 'created',
        repository: { id: 10, full_name: 'acme/project' },
        issue: { id: 20, number: 3, title: 'UNREVIEWED_PARENT', body: 'PARENT_BODY', pull_request: {} },
        comment: native,
      },
    })[0]!
  const read = spyOn(api, 'githubApiGet').mockImplementation(
    async <T>(path: string): Promise<T | null> =>
      (path === '/repositories/10'
        ? { id: 10, full_name: 'acme/project' }
        : path === '/repos/acme/project/issues/comments/30'
          ? native
          : null) as T | null
  )
  const send = spyOn(Agent.prototype, 'sendMessage').mockResolvedValue({
    success: true,
    queued: true,
    status: 'queued',
  })
  return {
    squadId,
    userId,
    managerId: manager!.id,
    authority,
    native,
    fact,
    read,
    useRealSend() {
      send.mockRestore()
    },
    async trust(accountType: 'User' | 'Bot' = 'User') {
      await db
        .insert(githubTrustedAuthors)
        .values({ squadId, accountId: '2', login: 'author', accountType, addedByUserId: userId })
    },
    async allow(revisionId: string) {
      await db
        .insert(roles)
        .values({ id: moderatorRole, slug: moderatorRole, name: moderatorRole, permissions: ['squads:update'] })
      await db
        .insert(roleAssignments)
        .values({ subjectType: 'user', subjectId: userId, roleId: moderatorRole, scope: 'squad', squadId })
      const [row] = await db.select().from(githubFeedbackRevisions).where(eq(githubFeedbackRevisions.id, revisionId))
      const { moderateGitHubFeedback } = await import('./feedback-moderation')
      await moderateGitHubFeedback({ type: 'user', userId }, squadId, {
        requestId: crypto.randomUUID(),
        action: 'allow_once',
        selections: [{ revisionId, contentHash: row!.contentHash, decisionVersion: row!.decisionVersion }],
      })
    },
    async stream(flow = false, output = 'pull_request.comment', branch = false) {
      const [stream] = await db
        .insert(workStreams)
        .values({
          squadId,
          title: 'Test',
          status: 'active',
          metadata: branch
            ? {
                codeHost: { integration: 'github', repository: 'acme/project' },
                git: { branch: 'feature', baseBranch: 'main' },
              }
            : { github: { repo: 'acme/project', pr: { number: 3 } } },
        })
        .returning()
      if (flow) {
        const definition = createBlankWorkflow()
        if (branch) definition.completion.mode = 'reviewed-merge'
        definition.subscriptions = [
          {
            id: 'feedback',
            source: { integration: 'github', output, version: 1 },
            match: { repository: { value: 'acme/project' }, 'pullRequest.number': { value: 3 } },
            deliver: { to: 'active', whenInactive: 'retain' },
          },
        ]
        if (branch)
          for (const output of ['pull_request.updated', 'pull_request.reviewed'])
            definition.subscriptions.push({
              ...definition.subscriptions[0]!,
              id: output,
              source: { integration: 'github', output, version: 1 },
            })
        await db.insert(workStreamFlowRuns).values({
          workStreamId: stream!.id,
          version: 1,
          activated: true,
          state: createWorkflowRun(definition),
          attemptAgents: {},
          createRequestId: crypto.randomUUID(),
          createRequestHash: 'a'.repeat(64),
          createdBy: 'test',
          source: { schemaVersion: 1, definition, source: { kind: 'inline' } },
        })
      }
      return stream!.id
    },
    async effects() {
      const audience = await db.select({ id: agents.id }).from(agents).where(eq(agents.squadId, squadId))
      return {
        inbox: (
          await db
            .select()
            .from(inbox)
            .where(
              inArray(
                inbox.recipientId,
                audience.map((x) => x.id)
              )
            )
        ).length,
        agents: audience.length,
        streams: (await db.select().from(workStreams).where(eq(workStreams.squadId, squadId))).length,
        triggers: (
          await db.select().from(integrationOutputTriggerRuns).where(eq(integrationOutputTriggerRuns.squadId, squadId))
        ).length,
        deliveries: (
          await db
            .select()
            .from(integrationOutputDeliveries)
            .innerJoin(workStreams, eq(workStreams.id, integrationOutputDeliveries.workStreamId))
            .where(eq(workStreams.squadId, squadId))
        ).length,
      }
    },
    async close() {
      read.mockRestore()
      send.mockRestore()
      await db.delete(roleAssignments).where(eq(roleAssignments.roleId, moderatorRole))
      await db.delete(roles).where(eq(roles.id, moderatorRole))
      const owned = await db.select({ id: agents.id }).from(agents).where(eq(agents.squadId, squadId))
      for (const { id } of owned)
        await (await Agent.mustFind(id)).getActiveExecution().then(async (execution) => execution?.stop())
      const audience = await db.select({ id: agents.id }).from(agents).where(eq(agents.squadId, squadId))
      await db.delete(inbox).where(
        inArray(
          inbox.recipientId,
          audience.map((x) => x.id)
        )
      )
      await db.delete(workStreams).where(eq(workStreams.squadId, squadId))
      await db.update(squads).set({ managerAgentId: null }).where(eq(squads.id, squadId))
      await db.delete(agents).where(eq(agents.squadId, squadId))
      await db.delete(integrationOutputEvents).where(sql`${integrationOutputEvents.authority}->>'squadId' = ${squadId}`)
      await db.delete(integrationConnections).where(eq(integrationConnections.id, connection!.id))
      await db.delete(squads).where(eq(squads.id, squadId))
      await db.delete(users).where(eq(users.id, userId))
      await db.delete(agentTypes).where(eq(agentTypes.id, typeId))
    },
  }
}

for (const action of ['notify-manager', 'notify-consultant', 'start-workstream'] as const)
  test(`production publish holds matching ${action} feedback before any effect, including retry`, async () => {
    const h = await fixture(action)
    try {
      const before = await h.effects()
      await publishIntegrationOutput('github', h.fact(), h.authority)
      expect(await h.effects()).toEqual(before)
      const revisions = await db
        .select()
        .from(githubFeedbackRevisions)
        .where(eq(githubFeedbackRevisions.squadId, h.squadId))
      expect(revisions).toHaveLength(1)
      expect(revisions[0]!.decision).toBe('pending')
      await reconcileUnmatchedOutputs()
      expect(await h.effects()).toEqual(before)
    } finally {
      await h.close()
    }
  })

test('a screening squad queues a decision-model screen off the publish path; with no model it stays held', async () => {
  const h = await fixture()
  try {
    await db.update(squads).set({ githubUntrustedHandling: 'screen' }).where(eq(squads.id, h.squadId))
    const before = await h.effects()
    await publishIntegrationOutput('github', h.fact(), h.authority)
    const [revision] = await db
      .select()
      .from(githubFeedbackRevisions)
      .where(eq(githubFeedbackRevisions.squadId, h.squadId))
    expect(revision).toMatchObject({ decision: 'pending', reason: 'untrusted_author' })
    // Queued in the capture transaction; the publish did not wait for the model.
    const screening = async () =>
      (await db.select().from(githubFeedbackScreenings).where(eq(githubFeedbackScreenings.revisionId, revision!.id)))[0]
    expect(await screening()).toBeDefined()
    // Readiness boundary: the scheduled screen settles its row (no decision provider is configured here).
    const deadline = Date.now() + 5_000
    while ((await screening())?.state !== 'held' && Date.now() < deadline) await Bun.sleep(25)
    expect(await screening()).toMatchObject({ state: 'held', outcome: 'unconfigured' })
    expect(
      (await db.select().from(githubFeedbackRevisions).where(eq(githubFeedbackRevisions.id, revision!.id)))[0]
    ).toMatchObject({ decision: 'pending', releaseState: 'held' })
    expect(await h.effects()).toEqual(before)
    const logged = () =>
      db
        .select()
        .from(decisionLog)
        .where(sql`${decisionLog.source}->>'revisionId' = ${revision!.id}`)
    while (!(await logged()).length && Date.now() < deadline) await Bun.sleep(25)
    expect((await logged()).map((row) => [row.purpose, row.outcome])).toEqual([['github-firewall', 'unconfigured']])
    await db.delete(decisionLog).where(sql`${decisionLog.source}->>'revisionId' = ${revision!.id}`)
  } finally {
    await h.close()
  }
})

test('tracked pre-flow and subscription audiences cannot bypass the production hold', async () => {
  const h = await fixture()
  try {
    const one = await h.stream(),
      two = await h.stream(true)
    const before = await h.effects()
    await publishIntegrationOutput('github', h.fact(), h.authority)
    await reconcileOutputDeliveries(two)
    expect(await h.effects()).toEqual(before)
    expect(await outputDeliveryHistory(one)).toEqual([])
    expect(await outputDeliveryHistory(two)).toEqual([])
  } finally {
    await h.close()
  }
})

test('an outage during the current-version witness defers a second version; after recovery it is captured normally', async () => {
  const { reconcileFlows } = await import('../../workflows/execution')
  const h = await fixture()
  try {
    await h.trust()
    const fixtureRead = h.read.getMockImplementation()!
    const delivered = () => db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))
    const revisions = () =>
      db.select().from(githubFeedbackRevisions).where(eq(githubFeedbackRevisions.squadId, h.squadId))
    await publishIntegrationOutput('github', h.fact(), h.authority)
    expect(await delivered()).toHaveLength(1)
    // The resource proof reads the comment first; the current-version witness reads it again.
    const witnessFails = (answer: () => unknown) => {
      let commentReads = 0
      h.read.mockImplementation(async <T>(path: string, squadId: string, connectionId?: string): Promise<T | null> =>
        path === '/repos/acme/project/issues/comments/30' && ++commentReads > 1
          ? (answer() as T | null)
          : fixtureRead<T>(path, squadId, connectionId)
      )
    }
    // A second version of the known comment at the same provider clock needs that witness.
    h.native.body = 'EDITED_SENTINEL'
    witnessFails(() => {
      throw new api.GitHubApiUnavailableError('http_503')
    })
    const eventId = await publishIntegrationOutput('github', h.fact(), h.authority)
    const [event] = await db.select().from(integrationOutputEvents).where(eq(integrationOutputEvents.id, eventId))
    expect(event!.matchedAt).toBeNull()
    expect(await revisions()).toHaveLength(1)
    expect(await delivered()).toHaveLength(1)
    h.read.mockImplementation(fixtureRead)
    // The unmatched cursor walks events left by earlier tests; keep passing until it reaches ours.
    for (let pass = 0; pass < 50 && (await delivered()).length < 2; pass++) {
      await reconcileUnmatchedOutputs()
      await reconcileFlows()
    }
    const messages = await delivered()
    expect(messages).toHaveLength(2)
    expect(messages.some((message) => message.content.includes('EDITED_SENTINEL'))).toBe(true)
    expect((await revisions()).map((row) => row.reason)).not.toContain('ambiguous_observation')
    // An explicit denial (404/403) from the witness is unchanged: held for human review.
    h.native.body = 'DENIED_SENTINEL'
    witnessFails(() => null)
    await publishIntegrationOutput('github', h.fact(), h.authority)
    const held = (await revisions()).filter((row) => row.reason === 'ambiguous_observation')
    expect(held).toHaveLength(1)
    expect(held[0]!.decision).toBe('pending')
    expect(await delivered()).toHaveLength(2)
  } finally {
    await h.close()
  }
}, 120_000)

test('the connected account owner commenting as themselves routes; a Ficus-app comment by it is skipped visibly', async () => {
  const h = await fixture()
  try {
    // The connection authenticates as the same account the person comments with.
    await db
      .update(integrationConnections)
      .set({ configuration: { version: 1, userId: 2, login: 'author' } })
      .where(eq(integrationConnections.id, h.authority.connectionId))
    const streamId = await h.stream(true)
    await h.trust()
    const streamDeliveries = () =>
      db.select().from(integrationOutputDeliveries).where(eq(integrationOutputDeliveries.workStreamId, streamId))
    Object.assign(h.native, { performed_via_github_app: null })
    await publishIntegrationOutput('github', h.fact(), h.authority)
    const delivered = await streamDeliveries()
    expect(delivered).toHaveLength(1)
    // Routed to the tracked stream (this fixture stream has no running worker, so it waits for one).
    expect(delivered[0]!.status).toBe('pending')

    // Ficus writes through its GitHub App as the same account: suppressed before any provider read.
    Object.assign(h.native, {
      id: 31,
      html_url: 'https://github.com/acme/project/pull/3#issuecomment-31',
      performed_via_github_app: { id: 4857568, slug: 'ficus-integration', client_id: FICUS_GITHUB_APP_CLIENT_ID },
    })
    h.read.mockClear()
    const echoId = (await publishIntegrationOutput('github', h.fact(), h.authority))!
    expect(h.read).not.toHaveBeenCalled()
    const [echo] = await db.select().from(integrationOutputEvents).where(eq(integrationOutputEvents.id, echoId))
    expect(echo!.matchedAt).not.toBeNull()
    expect(echo!.lastErrorCode).toBe('github_suppressed')
    const skipped = (await streamDeliveries()).filter((row) => row.eventId === echoId)
    expect(skipped).toEqual([
      expect.objectContaining({ status: 'superseded', reason: GITHUB_SELF_COMMENT_APP_REASON, targets: [] }),
    ])
    // The stream's history lists the skip with its reason, but never the unreviewed prose.
    const history = await outputDeliveryHistory(streamId)
    const listed = history.find((item) => item.id === skipped[0]!.id)
    expect(listed).toMatchObject({ status: 'superseded', reason: GITHUB_SELF_COMMENT_APP_REASON })
    expect(listed!.fact).toMatchObject({ output: 'pull_request.comment', body: '' })
    expect(JSON.stringify(listed)).not.toContain('HELD_SENTINEL')
    expect(JSON.stringify(listed)).not.toContain('UNREVIEWED_PARENT')
  } finally {
    await h.close()
  }
})

test('irrelevant feedback is recorded but never captured or queried from GitHub', async () => {
  const h = await fixture()
  try {
    await db.update(squads).set({ metadata: {} }).where(eq(squads.id, h.squadId))
    const eventId = await publishIntegrationOutput('github', h.fact(), h.authority)
    expect(
      await db.select().from(githubFeedbackRevisions).where(eq(githubFeedbackRevisions.squadId, h.squadId))
    ).toHaveLength(0)
    expect(h.read).not.toHaveBeenCalled()
    // Settled, not re-planned for ever: like pre-filter routing, a considered event is matched once.
    const [event] = await db.select().from(integrationOutputEvents).where(eq(integrationOutputEvents.id, eventId))
    expect(event!.matchedAt).not.toBeNull()
    expect(event!.lastErrorCode).toBe('github_irrelevant')
    const before = h.read.mock.calls.length
    await reconcileUnmatchedOutputs()
    expect(h.read.mock.calls.length).toBe(before)
  } finally {
    await h.close()
  }
})

test('a trusted comment published during a GitHub outage stays unmatched and is delivered once after recovery', async () => {
  const { reconcileFlows } = await import('../../workflows/execution')
  const h = await fixture()
  try {
    await h.trust()
    const fixtureRead = h.read.getMockImplementation()!
    const before = await h.effects()
    for (const reason of ['http_503', 'http_429', 'no_token', 'network']) {
      h.read.mockImplementation(async () => {
        throw new api.GitHubApiUnavailableError(reason)
      })
      const eventId = await publishIntegrationOutput('github', h.fact(), h.authority)
      const [event] = await db.select().from(integrationOutputEvents).where(eq(integrationOutputEvents.id, eventId))
      // Not settled: a provider failure is not a denial, so the reconciler retries it.
      expect(event!.matchedAt).toBeNull()
      expect(event!.lastErrorCode).not.toBe('github_repository_unauthorized')
      expect(await h.effects()).toEqual(before)
      expect(
        await db.select().from(githubFeedbackRevisions).where(eq(githubFeedbackRevisions.squadId, h.squadId))
      ).toHaveLength(0)
      await reconcileUnmatchedOutputs()
      await reconcileFlows()
      expect(await h.effects()).toEqual(before)
      await db.delete(integrationOutputEvents).where(eq(integrationOutputEvents.id, eventId))
    }
    // The outage event of the probe: published while GitHub is down, retried after it recovers.
    h.read.mockImplementation(async () => {
      throw new api.GitHubApiUnavailableError('http_502')
    })
    const eventId = await publishIntegrationOutput('github', h.fact(), h.authority)
    h.read.mockImplementation(fixtureRead)
    const delivered = () => db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))
    // The unmatched cursor walks events left by earlier tests; keep passing until it reaches ours.
    for (let pass = 0; pass < 50 && (await delivered()).length === 0; pass++) {
      await reconcileUnmatchedOutputs()
      await reconcileFlows()
    }
    const messages = await delivered()
    expect(messages).toHaveLength(1)
    expect(messages[0]!.content).toContain('HELD_SENTINEL')
    const [source] = await db.select().from(integrationOutputEvents).where(eq(integrationOutputEvents.id, eventId))
    expect(source!.lastErrorCode).not.toBe('github_repository_unauthorized')
    for (let pass = 0; pass < 3; pass++) {
      await reconcileUnmatchedOutputs()
      await reconcileFlows()
    }
    expect(await delivered()).toHaveLength(1)
  } finally {
    await h.close()
  }
}, 120_000)

test('an explicit GitHub denial still settles the raw event as unauthorized, with no effects', async () => {
  const h = await fixture()
  try {
    await h.trust()
    const before = await h.effects()
    // githubApiGet answers null only for an explicit 404/410/403 denial under a usable token.
    h.read.mockImplementation(async () => null)
    const eventId = await publishIntegrationOutput('github', h.fact(), h.authority)
    const [event] = await db.select().from(integrationOutputEvents).where(eq(integrationOutputEvents.id, eventId))
    expect(event!.matchedAt).not.toBeNull()
    expect(event!.lastErrorCode).toBe('github_repository_unauthorized')
    expect(await h.effects()).toEqual(before)
    const reads = h.read.mock.calls.length
    await reconcileUnmatchedOutputs()
    expect(h.read.mock.calls.length).toBe(reads)
    expect(await h.effects()).toEqual(before)
  } finally {
    await h.close()
  }
})

test('trust does not authorize a different native resource, nor a connection changed during provider I/O', async () => {
  const h = await fixture()
  try {
    await h.trust()
    const before = await h.effects()
    h.read.mockImplementation(async <T>(): Promise<T | null> => ({ id: 999, full_name: 'acme/project' }) as T)
    await publishIntegrationOutput('github', h.fact(), h.authority)
    expect(await h.effects()).toEqual(before)
    expect(
      await db.select().from(githubFeedbackRevisions).where(eq(githubFeedbackRevisions.squadId, h.squadId))
    ).toHaveLength(0)
    h.read.mockImplementation(async <T>(): Promise<T | null> => {
      await db
        .update(integrationConnections)
        .set({ materialRevision: crypto.randomUUID() })
        .where(eq(integrationConnections.id, h.authority.connectionId))
      return { id: 10, full_name: 'acme/project' } as T
    })
    const another = h.fact()
    another.eventKey = crypto.randomUUID()
    await publishIntegrationOutput('github', another, h.authority)
    expect(await h.effects()).toEqual(before)
  } finally {
    await h.close()
  }
})

test('trusted runtime delivery uses the stored canonical snapshot, never the parent prose', async () => {
  const h = await fixture()
  try {
    await h.trust()
    await publishIntegrationOutput('github', h.fact(), h.authority)
    const messages = await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))
    expect(messages).toHaveLength(1)
    const [event] = await db
      .select()
      .from(integrationOutputEvents)
      .where(eq(integrationOutputEvents.id, String(messages[0]!.metadata?.integrationEventId)))
    expect(event!.sourceKey).toStartWith('github-feedback:')
    expect(messages[0]!.content).toContain('HELD_SENTINEL')
    expect(JSON.stringify(messages)).not.toContain('UNREVIEWED_PARENT')
    expect(JSON.stringify(event!.fact)).not.toContain('PARENT_BODY')
    expect(await isCurrentIntegrationNotification(db, h.managerId, messages[0]!.id)).toBe(true)
    await db.update(inbox).set({ content: 'SUBSTITUTED_PROSE' }).where(eq(inbox.id, messages[0]!.id))
    expect(await isCurrentIntegrationNotification(db, h.managerId, messages[0]!.id)).toBe(false)
  } finally {
    await h.close()
  }
})

test('legacy unnormalized and forged status input has zero production effects', async () => {
  const h = await fixture()
  try {
    await h.trust()
    const before = await h.effects()
    const raw = h.fact()
    delete raw.github
    const stored = await recordIntegrationOutput('github', raw, h.authority)
    await reconcileUnmatchedOutputs()
    expect(await h.effects()).toEqual(before)
    expect(
      await db.select().from(integrationOutputDeliveries).where(eq(integrationOutputDeliveries.eventId, stored.id))
    ).toHaveLength(0)
  } finally {
    await h.close()
  }
})

const parent = {
  id: 20,
  number: 3,
  title: 'UNTRUSTED_TITLE',
  body: 'UNTRUSTED_DESCRIPTION',
  state: 'open',
  user: { id: 999, login: 'outsider', type: 'User' },
  html_url: 'https://github.com/acme/project/pull/3',
  head: { sha: 'a'.repeat(40), ref: 'feature', repo: { full_name: 'acme/project' } },
  base: { ref: 'main' },
  created_at: '2026-10-02T10:00:00Z',
  updated_at: '2026-10-02T10:00:00Z',
}

test('safe lifecycle bypasses prose moderation, not resource proof or generic content triggers', async () => {
  const h = await fixture('start-workstream')
  try {
    await h.stream()
    const [squad] = await db.select().from(squads).where(eq(squads.id, h.squadId))
    const metadata = squad!.metadata as any
    metadata.integrationRules.github[0].source.output = 'pull_request.merged'
    metadata.integrationRules.github[0].action.metadata = { 'untrusted.title': { event: 'title' } }
    await db.update(squads).set({ metadata }).where(eq(squads.id, h.squadId))
    h.read.mockImplementation(
      async <T>(path: string): Promise<T | null> =>
        (path === '/repositories/10'
          ? { id: 10, full_name: 'acme/project' }
          : { ...parent, state: 'closed', merged: true }) as T
    )
    const fact = githubOutputAdapter.normalize({
      type: 'pull_request',
      githubObservation: { kind: 'webhook' },
      payload: {
        action: 'closed',
        repository: { id: 10, full_name: 'acme/project' },
        pull_request: { ...parent, state: 'closed', merged: true },
      },
    })[0]!
    await publishIntegrationOutput('github', fact, h.authority)
    const messages = await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))
    expect(messages).toHaveLength(1)
    expect(messages[0]!.content).toContain('merged')
    expect(JSON.stringify(messages)).not.toContain('UNTRUSTED_')
    expect((await h.effects()).streams).toBe(1)
    expect((await h.effects()).triggers).toBe(0)
    expect(await isCurrentIntegrationNotification(db, h.managerId, messages[0]!.id)).toBe(true)
    const [proof] = await db
      .select()
      .from(githubOutputProofs)
      .where(eq(githubOutputProofs.eventId, String(messages[0]!.metadata?.integrationEventId)))
    expect(proof!.sourceEventId).not.toBe(proof!.eventId)
    await db
      .update(githubOutputProofs)
      .set({ expiresAt: new Date(0) })
      .where(eq(githubOutputProofs.eventId, proof!.eventId))
    expect(await isCurrentIntegrationNotification(db, h.managerId, messages[0]!.id)).toBe(false)
  } finally {
    await h.close()
  }
})

test('a stream without a flow gets one CI notice per commit and no mail for a workflow run', async () => {
  const h = await fixture()
  try {
    await h.stream()
    const run = {
      id: 40,
      workflow_id: 50,
      name: 'Build',
      run_number: 1,
      run_attempt: 1,
      conclusion: 'failure',
      head_sha: 'a'.repeat(40),
      updated_at: '2026-10-02T10:00:00Z',
      pull_requests: [{ number: 3, base: { repo: { id: 10, full_name: 'acme/project' } } }],
    }
    h.read.mockImplementation(
      async <T>(path: string): Promise<T | null> =>
        (path === '/repositories/10'
          ? { id: 10, full_name: 'acme/project' }
          : path.endsWith('/actions/runs/40')
            ? run
            : parent) as T
    )
    const fact = githubOutputAdapter.normalize({
      type: 'workflow_run',
      githubObservation: { kind: 'webhook' },
      payload: { action: 'completed', repository: { id: 10, full_name: 'acme/project' }, workflow_run: run },
    })[0]!
    await publishIntegrationOutput('github', fact, h.authority)
    const mail = () => db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))
    expect(await mail()).toEqual([])
    const notice = checksFact('acme/project', 3, 'failure')
    await publishIntegrationOutput('github', notice, h.authority)
    await publishIntegrationOutput('github', notice, h.authority)
    const messages = await mail()
    expect(messages).toHaveLength(1)
    expect(messages[0]!.content).toContain('- "test" in "CI": failure')
    expect(await isCurrentIntegrationNotification(db, h.managerId, messages[0]!.id)).toBe(true)
  } finally {
    await h.close()
  }
})

test('native webhook-only Dependabot rules carry structured security facts but never raw package bindings', async () => {
  const h = await fixture()
  try {
    const factInput = {
      type: 'dependabot_alert',
      githubObservation: { kind: 'webhook' as const },
      payload: {
        action: 'created',
        repository: { id: 10, full_name: 'acme/project' },
        alert: {
          number: 7,
          state: 'open',
          created_at: '2026-10-02T10:00:00Z',
          updated_at: '2026-10-02T10:00:00Z',
          security_advisory: { ghsa_id: 'GHSA-cfgh-jmpq-rvwx', severity: 'high' },
          security_vulnerability: { severity: 'high' },
          dependency: { package: { name: 'UNTRUSTED_PACKAGE', ecosystem: 'npm' }, manifest_path: 'UNTRUSTED_PATH' },
        },
      },
    }
    const [manager] = await db.select().from(agents).where(eq(agents.id, h.managerId))
    const workflow = createBlankWorkflow()
    workflow.participants.worker!.agentTypeId = manager!.agentTypeId
    await db
      .update(squads)
      .set({ metadata: { github: [{ repo: 'acme/project' }], workflow: { kind: 'inline', definition: workflow } } })
      .where(eq(squads.id, h.squadId))
    h.read.mockImplementation(
      async <T>(path: string): Promise<T | null> =>
        (path === '/repositories/10'
          ? { id: 10, full_name: 'acme/project' }
          : path.endsWith('/dependabot/alerts/7')
            ? { number: 7 }
            : null) as T | null
    )
    await publishIntegrationOutput('github', githubOutputAdapter.normalize(factInput)[0]!, h.authority)
    const messages = await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))
    expect(messages).toHaveLength(1)
    expect(messages[0]!.content).toContain('GHSA-cfgh-jmpq-rvwx')
    expect(JSON.stringify(messages)).not.toContain('UNTRUSTED_')
    expect(await isCurrentIntegrationNotification(db, h.managerId, messages[0]!.id)).toBe(true)
    const poll = { ...factInput, githubObservation: { kind: 'poll' as const } }
    expect(githubOutputAdapter.normalize(poll)).toEqual([])
    const noAuthority = githubOutputAdapter.normalize({ ...factInput, githubObservation: undefined })[0]!
    noAuthority.eventKey = crypto.randomUUID()
    await publishIntegrationOutput('github', noAuthority, h.authority)
    expect(await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))).toHaveLength(1)
  } finally {
    await h.close()
  }
})

test('branch binding and earlier-event routing cannot produce an effect for held feedback', async () => {
  const h = await fixture()
  try {
    const streamId = await h.stream(true, 'pull_request.comment', true)
    const before = await h.effects()
    await publishIntegrationOutput('github', h.fact(), h.authority)
    expect(await h.effects()).toEqual(before)
    const heldReview = githubOutputAdapter.normalize({
      type: 'pull_request_review',
      githubObservation: { kind: 'webhook' },
      payload: {
        action: 'submitted',
        repository: { id: 10, full_name: 'acme/project' },
        pull_request: parent,
        review: {
          id: 31,
          user: { id: 2, login: 'author', type: 'User' },
          body: 'HELD_REVIEW',
          state: 'changes_requested',
          submitted_at: '2026-10-02T10:00:00Z',
        },
      },
    })[0]!
    h.read.mockImplementation(
      async <T>(path: string): Promise<T | null> =>
        (path === '/repositories/10' ? { id: 10, full_name: 'acme/project' } : parent) as T
    )
    await publishIntegrationOutput('github', heldReview, h.authority)
    const [unbound] = await db.select().from(workStreams).where(eq(workStreams.id, streamId))
    expect((unbound!.metadata as any).codeHost.changeRequest).toBeUndefined()
    const update = githubOutputAdapter.normalize({
      type: 'pull_request',
      githubObservation: { kind: 'webhook' },
      payload: { action: 'synchronize', repository: { id: 10, full_name: 'acme/project' }, pull_request: parent },
    })[0]!
    await publishIntegrationOutput('github', update, h.authority)
    const [bound] = await db.select().from(workStreams).where(eq(workStreams.id, streamId))
    expect((bound!.metadata as any).codeHost.changeRequest?.number).toBe(3)
    expect(JSON.stringify(bound!.metadata)).not.toContain('UNTRUSTED_')
    const deliveries = await db
      .select({ event: integrationOutputEvents })
      .from(integrationOutputDeliveries)
      .innerJoin(integrationOutputEvents, eq(integrationOutputEvents.id, integrationOutputDeliveries.eventId))
      .where(eq(integrationOutputDeliveries.workStreamId, streamId))
    expect(deliveries.every(({ event }) => event.fact.data.projection === 'status')).toBe(true)
    expect(JSON.stringify(deliveries)).not.toContain('HELD_')
    expect((await h.effects()).inbox).toBe(0)
  } finally {
    await h.close()
  }
})

test('real runtime held mail creates no chat receipt or execution without stubbing Agent acceptance', async () => {
  const h = await fixture()
  h.useRealSend()
  try {
    const before = await h.effects()
    await publishIntegrationOutput('github', h.fact(), h.authority)
    await reconcileUnmatchedOutputs()
    expect(await h.effects()).toEqual(before)
    expect(await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))).toHaveLength(0)
    expect(await (await Agent.mustFind(h.managerId)).getActiveExecution()).toBeNull()
  } finally {
    await h.close()
  }
})

test('a pre-existing raw delivery cannot leak prose during reconcile or parked-owner notification', async () => {
  const h = await fixture()
  try {
    const streamId = await h.stream(true)
    const event = await recordIntegrationOutput('github', h.fact(), h.authority)
    const [run] = await db.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, streamId))
    const sub = run!.state.definition.subscriptions![0]!
    await db
      .insert(integrationOutputDeliveries)
      .values({ eventId: event.id, workStreamId: streamId, subscriptionId: sub.id, subscription: sub })
    const before = await h.effects()
    await reconcileOutputDeliveries(streamId)
    expect(await h.effects()).toEqual(before)
    await db
      .update(workStreams)
      .set({ status: 'queued', ownerAgentId: h.managerId })
      .where(eq(workStreams.id, streamId))
    await db
      .update(workStreamFlowRuns)
      .set({ attemptAgents: { '1': crypto.randomUUID() } })
      .where(eq(workStreamFlowRuns.workStreamId, streamId))
    await reconcileOutputDeliveries(streamId)
    expect((await h.effects()).inbox).toBe(0)
    expect(await outputDeliveryHistory(streamId)).toEqual([])
  } finally {
    await h.close()
  }
})

test('source replacement and expired native proof refuse actual canonical payload at final acceptance', async () => {
  const h = await fixture()
  try {
    await h.trust()
    await publishIntegrationOutput('github', h.fact(), h.authority)
    const [message] = await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))
    const [proof] = await db
      .select()
      .from(githubOutputProofs)
      .where(eq(githubOutputProofs.eventId, String(message!.metadata?.integrationEventId)))
    expect(await isCurrentIntegrationNotification(db, h.managerId, message!.id)).toBe(true)
    await db
      .update(githubOutputProofs)
      .set({ expiresAt: new Date(0) })
      .where(eq(githubOutputProofs.eventId, proof!.eventId))
    expect(await isCurrentIntegrationNotification(db, h.managerId, message!.id)).toBe(false)
    await db
      .update(githubOutputProofs)
      .set({ expiresAt: new Date(Date.now() + 60_000) })
      .where(eq(githubOutputProofs.eventId, proof!.eventId))
    const [source] = await db
      .select()
      .from(integrationOutputEvents)
      .where(eq(integrationOutputEvents.id, proof!.sourceEventId))
    await db
      .update(integrationOutputEvents)
      .set({ fact: { ...source!.fact, body: 'CHANGED_SOURCE' } })
      .where(eq(integrationOutputEvents.id, source!.id))
    expect(await isCurrentIntegrationNotification(db, h.managerId, message!.id)).toBe(false)
  } finally {
    await h.close()
  }
})

test('unknown native IDs and unknown actors become pending, not a source of automatic effects', async () => {
  const h = await fixture()
  try {
    await h.trust()
    const fact = h.fact()
    fact.github!.content!.nativeId = null
    fact.github!.content!.author = null
    fact.eventKey = crypto.randomUUID()
    const before = await h.effects()
    await publishIntegrationOutput('github', fact, h.authority)
    expect(await h.effects()).toEqual(before)
    const [revision] = await db
      .select()
      .from(githubFeedbackRevisions)
      .where(eq(githubFeedbackRevisions.squadId, h.squadId))
    expect(revision!.decision).toBe('pending')
    expect(revision!.reason).toBe('unknown_identity')
  } finally {
    await h.close()
  }
})

test('revocation at consultant creation fences the actual insert, not just the preceding query', async () => {
  const h = await fixture('notify-consultant')
  const create = Agent.create
  const creation = spyOn(Agent, 'create').mockImplementation(async (...args: Parameters<typeof Agent.create>) => {
    await db.delete(githubTrustedAuthors).where(eq(githubTrustedAuthors.squadId, h.squadId))
    return create(...args)
  })
  try {
    await h.trust()
    const before = await h.effects()
    await publishIntegrationOutput('github', h.fact(), h.authority)
    expect(await h.effects()).toEqual(before)
  } finally {
    creation.mockRestore()
    await h.close()
  }
})

test('serialized normalized-status envelopes cannot confer authority on arbitrary prose', async () => {
  const h = await fixture()
  try {
    await h.stream()
    h.read.mockImplementation(
      async <T>(path: string): Promise<T | null> =>
        (path === '/repositories/10' ? { id: 10, full_name: 'acme/project' } : parent) as T
    )
    const fact = checksFact('acme/project', 3, 'failure')
    fact.github!.status!.body = 'FORGED_STATUS_PROSE'
    const before = await h.effects()
    await publishIntegrationOutput('github', fact, h.authority)
    expect(await h.effects()).toEqual(before)
  } finally {
    await h.close()
  }
})

test('a pending replay uses no provider read and future author trust cannot release its history', async () => {
  const h = await fixture()
  try {
    const before = await h.effects()
    await publishIntegrationOutput('github', h.fact(), h.authority)
    h.read.mockClear()
    await h.trust()
    await publishIntegrationOutput('github', h.fact(), h.authority)
    expect(h.read).not.toHaveBeenCalled()
    expect(await h.effects()).toEqual(before)
  } finally {
    await h.close()
  }
})

test('native object ownership is independent of a serialized trusted numeric author ID', async () => {
  const h = await fixture()
  try {
    await h.trust()
    const observed = h.fact()
    h.native.user.id = 999
    const before = await h.effects()
    await publishIntegrationOutput('github', observed, h.authority)
    expect(await h.effects()).toEqual(before)
    const [revision] = await db
      .select()
      .from(githubFeedbackRevisions)
      .where(eq(githubFeedbackRevisions.squadId, h.squadId))
    expect(revision!.decision).toBe('pending')
  } finally {
    await h.close()
  }
})

for (const kind of ['webhook', 'poll'] as const)
  test(`verified ${kind} normalization holds real public feedback with zero routing effects`, async () => {
    const h = await fixture()
    try {
      const event = {
        type: 'issue_comment',
        githubObservation: { kind },
        payload: {
          action: 'created',
          repository: { id: 10, full_name: 'acme/project' },
          issue: { id: 20, number: 3, title: 'UNREVIEWED_PARENT', pull_request: {} },
          comment: h.native,
        },
      }
      const before = await h.effects()
      const { publishIntegrationOutputs } = await import('../outputs/runtime')
      if (kind === 'webhook') {
        h.read.mockImplementation(
          async <T>(path: string): Promise<T | null> =>
            (path === '/repositories/10' || path === '/repos/acme/project'
              ? { id: 10, full_name: 'acme/project' }
              : h.native) as T
        )
        const { publishGitHubWebhookOutputs } = await import('./ingress')
        expect(await publishGitHubWebhookOutputs(event)).toEqual([])
      } else expect(await publishIntegrationOutputs('github', event, h.authority)).toEqual([])
      await reconcileUnmatchedOutputs()
      expect(await h.effects()).toEqual(before)
      expect(
        await db.select().from(githubFeedbackRevisions).where(eq(githubFeedbackRevisions.squadId, h.squadId))
      ).toHaveLength(1)
    } finally {
      await h.close()
    }
  })

test('authenticated hosted relay keeps factual receipts but no held-content routing effects', async () => {
  const h = await fixture()
  const { createTestGitHubConnection } = await import('../../../test-utils/github-connection')
  const connection = await createTestGitHubConnection({ squadId: h.squadId, isDefault: false })
  try {
    const [live] = await db.select().from(integrationConnections).where(eq(integrationConnections.id, connection.id))
    const { dispatchHostedGitHubDelivery } = await import('../relay/runtime')
    const before = await h.effects()
    await dispatchHostedGitHubDelivery(
      {
        id: crypto.randomUUID(),
        leaseToken: crypto.randomUUID(),
        deliveryId: crypto.randomUUID(),
        connectionId: connection.id,
        connectionRevision: live!.materialRevision,
        resourceId: '10',
        resourceKey: 'acme/project',
        eventType: 'issue_comment',
        payload: {
          action: 'created',
          repository: { id: 10, full_name: 'acme/project' },
          issue: { id: 20, number: 3, pull_request: {} },
          comment: h.native,
        },
      },
      [{ squadId: h.squadId, connectionId: connection.id, repository: 'acme/project' }]
    )
    expect(await h.effects()).toEqual(before)
    expect(
      await db.select().from(githubFeedbackRevisions).where(eq(githubFeedbackRevisions.squadId, h.squadId))
    ).toHaveLength(1)
  } finally {
    await h.close()
    await connection.dispose()
  }
})

test('an explicitly trusted bot uses the same existing pre-flow recipient, not a blanket bot bypass', async () => {
  const h = await fixture()
  try {
    h.native.user.type = 'Bot'
    h.native.user.login = 'robot[bot]'
    await h.trust('Bot')
    await h.stream()
    await publishIntegrationOutput('github', h.fact(), h.authority)
    const messages = await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))
    expect(messages).toHaveLength(1)
    expect(messages[0]!.content).toContain('HELD_SENTINEL')
    expect((await h.effects()).agents).toBe(1)
    expect(await isCurrentIntegrationNotification(db, h.managerId, messages[0]!.id)).toBe(true)
  } finally {
    await h.close()
  }
})

function barrier() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
test('a native witness that expires waiting for the authority lock cannot become a fresh effect proof', async () => {
  const h = await fixture(),
    entered = barrier(),
    release = barrier(),
    blocked = barrier()
  let owner: Promise<unknown> | undefined, publishing: Promise<unknown> | undefined
  try {
    await h.trust()
    const before = await h.effects()
    owner = db.transaction(async (tx) => {
      await lockGitHubTrustAuthority(tx)
      entered.resolve()
      await release.promise
    })
    await entered.promise
    setDatabaseQueryObserverForTest((query) => {
      if (/pg_advisory_xact_lock(?:_shared)?\(438, 5\)/.test(query)) blocked.resolve()
    })
    publishing = publishIntegrationOutput('github', h.fact(), h.authority)
    await blocked.promise
    setSystemTime(new Date(Date.now() + 90_000))
    release.resolve()
    await owner
    await publishing
    expect(await h.effects()).toEqual(before)
  } finally {
    release.resolve()
    await Promise.allSettled([owner, publishing].filter(Boolean))
    setDatabaseQueryObserverForTest(undefined)
    setSystemTime()
    await h.close()
  }
})

test('a second observing account cannot overwrite the canonical first-source resource proof', async () => {
  const h = await fixture()
  const { createTestGitHubConnection } = await import('../../../test-utils/github-connection')
  const connection = await createTestGitHubConnection({ squadId: h.squadId, isDefault: false })
  try {
    await h.trust()
    await publishIntegrationOutput('github', h.fact(), h.authority)
    const [message] = await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))
    const before = await h.effects()
    const [second] = await db.select().from(integrationConnections).where(eq(integrationConnections.id, connection.id))
    await publishIntegrationOutput('github', h.fact(), {
      ...h.authority,
      connectionId: connection.id,
      connectionRevision: second!.materialRevision,
    })
    expect(await h.effects()).toEqual(before)
    expect(await isCurrentIntegrationNotification(db, h.managerId, message!.id)).toBe(true)
    const [proof] = await db
      .select()
      .from(githubOutputProofs)
      .where(eq(githubOutputProofs.eventId, String(message!.metadata?.integrationEventId)))
    const [source] = await db
      .select()
      .from(integrationOutputEvents)
      .where(eq(integrationOutputEvents.id, proof!.sourceEventId))
    expect(source!.authority).toEqual(h.authority)
  } finally {
    await h.close()
    await connection.dispose()
  }
})

test('safe CI projection preserves source partitioning so older queued runs are superseded', async () => {
  const h = await fixture()
  try {
    const streamId = await h.stream(true, 'pull_request.ci_completed')
    const runs = [1, 2].map((run_number) => ({
      id: 39 + run_number,
      workflow_id: 50,
      name: 'Build',
      display_title: 'UNTRUSTED_TITLE',
      run_number,
      run_attempt: 1,
      conclusion: 'failure',
      head_sha: 'a'.repeat(40),
      updated_at: `2026-10-0${run_number}T10:00:00Z`,
      pull_requests: [{ number: 3, base: { repo: { id: 10, full_name: 'acme/project' } } }],
    }))
    h.read.mockImplementation(
      async <T>(path: string): Promise<T | null> =>
        (path === '/repositories/10'
          ? { id: 10, full_name: 'acme/project' }
          : path.includes('/actions/runs/')
            ? runs.find((run) => path.endsWith(`/${run.id}`))
            : parent) as T
    )
    for (const run of runs)
      await publishIntegrationOutput(
        'github',
        githubOutputAdapter.normalize({
          type: 'workflow_run',
          githubObservation: { kind: 'webhook' },
          payload: { action: 'completed', repository: { id: 10, full_name: 'acme/project' }, workflow_run: run },
        })[0]!,
        h.authority
      )
    await reconcileOutputDeliveries(streamId)
    const rows = await db
      .select({ event: integrationOutputEvents, delivery: integrationOutputDeliveries })
      .from(integrationOutputDeliveries)
      .innerJoin(integrationOutputEvents, eq(integrationOutputEvents.id, integrationOutputDeliveries.eventId))
      .where(eq(integrationOutputDeliveries.workStreamId, streamId))
    expect(rows).toHaveLength(2)
    expect(rows.find(({ event }) => (event.fact.data.ci as any).runNumber === '1')!.delivery.status).toBe('superseded')
    expect(JSON.stringify(await outputDeliveryHistory(streamId))).not.toContain('UNTRUSTED_TITLE')
  } finally {
    await h.close()
  }
})

test('bounded renewal still supersedes older CI behind a terminal newer observation', async () => {
  const h = await fixture()
  try {
    const streamId = await h.stream(true, 'pull_request.ci_completed')
    const runs = [1, 2].map((run_number) => ({
      id: 39 + run_number,
      workflow_id: 50,
      name: 'Build',
      display_title: 'UNTRUSTED_TITLE',
      run_number,
      run_attempt: 1,
      conclusion: 'failure',
      head_sha: 'a'.repeat(40),
      updated_at: `2026-10-0${run_number}T10:00:00Z`,
      pull_requests: [{ number: 3, base: { repo: { id: 10, full_name: 'acme/project' } } }],
    }))
    h.read.mockImplementation(
      async <T>(path: string): Promise<T | null> =>
        (path === '/repositories/10'
          ? { id: 10, full_name: 'acme/project' }
          : path.includes('/actions/runs/')
            ? runs.find((run) => path.endsWith(`/${run.id}`))
            : parent) as T
    )
    for (const run of runs)
      await publishIntegrationOutput(
        'github',
        githubOutputAdapter.normalize({
          type: 'workflow_run',
          githubObservation: { kind: 'webhook' },
          payload: { action: 'completed', repository: { id: 10, full_name: 'acme/project' }, workflow_run: run },
        })[0]!,
        h.authority
      )
    const before = await db
      .select({ event: integrationOutputEvents, delivery: integrationOutputDeliveries })
      .from(integrationOutputDeliveries)
      .innerJoin(integrationOutputEvents, eq(integrationOutputEvents.id, integrationOutputDeliveries.eventId))
      .where(eq(integrationOutputDeliveries.workStreamId, streamId))
    for (const row of before)
      await db
        .update(integrationOutputDeliveries)
        .set({ status: (row.event.fact.data.ci as any).runNumber === '2' ? 'delivered' : 'pending' })
        .where(eq(integrationOutputDeliveries.id, row.delivery.id))
    await reconcileOutputDeliveries(streamId)
    const rows = await db
      .select({ event: integrationOutputEvents, delivery: integrationOutputDeliveries })
      .from(integrationOutputDeliveries)
      .innerJoin(integrationOutputEvents, eq(integrationOutputEvents.id, integrationOutputDeliveries.eventId))
      .where(eq(integrationOutputDeliveries.workStreamId, streamId))
    expect(rows).toHaveLength(2)
    expect(rows.find(({ event }) => (event.fact.data.ci as any).runNumber === '1')!.delivery.status).toBe('superseded')
    expect(JSON.stringify(await outputDeliveryHistory(streamId))).not.toContain('UNTRUSTED_TITLE')
  } finally {
    await h.close()
  }
})

test('ordinary GitHub enqueue without an accepted receipt never claims delivered', async () => {
  const h = await fixture()
  try {
    await h.trust()
    await publishIntegrationOutput('github', h.fact(), h.authority)
    const [message] = await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))
    expect(message).toBeDefined()
    expect(message!.deliveredAt).toBeNull()
  } finally {
    await h.close()
  }
})

test('expired ordinary queued work renews outside locks then records actual acceptance once', async () => {
  const h = await fixture()
  try {
    await h.trust()
    const eventId = await publishIntegrationOutput('github', h.fact(), h.authority)
    const [message] = await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))
    await db
      .update(githubOutputProofs)
      .set({ expiresAt: new Date(0) })
      .where(eq(githubOutputProofs.eventId, eventId!))
    h.useRealSend()
    h.read.mockClear()
    await deliverInboxMessagesToAgent(h.managerId)
    const receipts = await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))
    expect(receipts).toHaveLength(1)
    expect(receipts[0]!.clientId).toBe(`github-feedback:${eventId}:${message!.id}`)
    expect(receipts[0]!.messageId).toBeTruthy()
    expect(receipts[0]!.executionId).toBeTruthy()
    expect(receipts[0]!.acceptedAt).toBeTruthy()
    expect(await hasAcceptedGitHubFeedbackReceipts(eventId!)).toBe(true)
    const [after] = await db.select().from(inbox).where(eq(inbox.id, message!.id))
    expect(after!.deliveredAt).toEqual(receipts[0]!.acceptedAt)
    await deliverInboxMessagesToAgent(h.managerId)
    expect(await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))).toHaveLength(1)
    expect(h.read.mock.calls.length).toBeLessThanOrEqual(3)
  } finally {
    await h.close()
  }
})

test('known-record renewal deduplicates and caps provider work; revoked authority costs zero', async () => {
  expect(renewal.renewKnownGitHubOutputs).toBeDefined()
  const h = await fixture()
  try {
    await h.trust()
    const ids: string[] = []
    h.read.mockImplementation(
      async <T>(path: string): Promise<T | null> =>
        (path === '/repositories/10'
          ? { id: 10, full_name: 'acme/project' }
          : {
              ...h.native,
              id: Number(path.split('/').at(-1)),
            }) as T
    )
    for (let index = 0; index < 9; index++) {
      h.native.id = 30 + index
      ids.push((await publishIntegrationOutput('github', h.fact(), h.authority))!)
    }
    await db
      .update(githubOutputProofs)
      .set({ expiresAt: new Date(0) })
      .where(inArray(githubOutputProofs.eventId, ids))
    h.read.mockClear()
    const result = await renewal.renewKnownGitHubOutputs([...ids, ...ids])
    expect(result.renewed).toHaveLength(8)
    expect(result.deferred).toHaveLength(1)
    expect(h.read.mock.calls.length).toBeLessThanOrEqual(24)
    await db.delete(githubTrustedAuthors).where(eq(githubTrustedAuthors.squadId, h.squadId))
    h.read.mockClear()
    const revoked = await renewal.renewKnownGitHubOutputs(ids)
    expect(revoked.renewed).toHaveLength(0)
    expect(revoked.withheld).toHaveLength(8)
    expect(revoked.deferred).toHaveLength(1)
    expect((await renewal.renewKnownGitHubOutputs(revoked.deferred)).withheld).toHaveLength(1)
    expect(h.read.mock.calls).toHaveLength(0)
  } finally {
    await h.close()
  }
}, 20_000)

test('creation owner intake links the canonical event to real accepted receipt without starting paused workers', async () => {
  const h = await fixture('start-workstream')
  try {
    await h.trust()
    h.useRealSend()
    const eventId = await publishIntegrationOutput('github', h.fact(), h.authority)
    const [created] = await db.select().from(workStreams).where(eq(workStreams.squadId, h.squadId))
    const [notice] = await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))
    expect(created!.pause).not.toBeNull()
    expect(notice!.metadata?.integrationEventId).toBe(eventId)
    const [receipt] = await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))
    expect(receipt!.clientId).toBe(`github-feedback:${eventId}:${notice!.id}`)
    expect(receipt!.messageId).toBeTruthy()
    expect(receipt!.executionId).toBeTruthy()
    expect(receipt!.acceptedAt).toBeTruthy()
    expect(await hasAcceptedGitHubFeedbackReceipts(eventId!)).toBe(true)
    expect((await db.select().from(agents).where(eq(agents.squadId, h.squadId))).length).toBe(1)
  } finally {
    await h.close()
  }
})

for (const authority of ['material'] as const)
  test(`committing ${authority} revocation blocks then refuses real ordinary queue acceptance`, async () => {
    const h = await fixture()
    let release!: () => void, entered!: () => void, observed!: () => void
    const barrier = new Promise<void>((resolve) => {
      release = resolve
    })
    const mutated = new Promise<void>((resolve) => {
      entered = resolve
    })
    const locking = new Promise<void>((resolve) => {
      observed = resolve
    })
    let revocation: Promise<unknown> | undefined, acceptance: Promise<string> | undefined
    try {
      await h.trust()
      await publishIntegrationOutput('github', h.fact(), h.authority)
      const [row] = await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))
      h.useRealSend()
      revocation = db.transaction(async (tx) => {
        await tx
          .update(integrationConnections)
          .set({ materialRevision: crypto.randomUUID() })
          .where(eq(integrationConnections.id, h.authority.connectionId))
        entered()
        await barrier
      })
      await mutated
      setDatabaseQueryObserverForTest((query) => {
        if (query.includes('for share') && query.includes('integration_connections')) observed()
      })
      const { prepareInboxDelivery } = await import('../../inbox/inboxDelivery')
      const { InboxMessage } = await import('../../../entities/InboxMessage')
      const prepared = prepareInboxDelivery([new InboxMessage(row!)], 'steer', 'steer')
      acceptance = (await Agent.mustFind(h.managerId))
        .sendMessage(prepared.prompt, {
          deliveryMode: 'steer',
          metadata: {
            ...prepared.metadata,
            clientId: `github-feedback:${row!.metadata!.integrationEventId}:${row!.id}`,
          },
        })
        .then(
          () => 'accepted',
          () => 'refused'
        )
      expect(await Promise.race([locking.then(() => 'authority-lock'), acceptance])).toBe('authority-lock')
      release()
      await revocation
      expect(await acceptance).toBe('refused')
      expect(await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))).toHaveLength(0)
    } finally {
      release?.()
      await Promise.allSettled([revocation, acceptance].filter(Boolean))
      setDatabaseQueryObserverForTest(undefined)
      await h.close()
    }
  })

test('a witness expiring behind a warm agent queue lock cannot accept a new message', async () => {
  const h = await fixture()
  try {
    await h.trust()
    h.useRealSend()
    await publishIntegrationOutput('github', h.fact(), h.authority)
    const initial = await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))
    expect(initial).toHaveLength(1)
    h.native.body = 'A second immutable revision'
    h.native.updated_at = '2026-10-02T10:01:00Z'
    setSendMessageLockedHookForTests(async () => {
      setSystemTime(new Date(Date.now() + 61_000))
    })
    const secondId = await publishIntegrationOutput('github', h.fact(), h.authority)
    expect(await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))).toHaveLength(1)
    const [notice] = await db
      .select()
      .from(inbox)
      .where(sql`${inbox.metadata}->>'integrationEventId' = ${secondId}`)
    expect(notice!.deliveredAt).toBeNull()
  } finally {
    setSendMessageLockedHookForTests(undefined)
    setSystemTime()
    await h.close()
  }
})

test('expired retained inactive consumer deliberately activates its slot', async () => {
  const h = await fixture()
  try {
    const id = await h.stream(true)
    await db.transaction(async (tx) => {
      const [stream] = await tx.select().from(workStreams).where(eq(workStreams.id, id))
      const [run] = await tx.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, id))
      const definition = run!.state.definition
      definition.participants.worker!.agentTypeId = (await Agent.mustFind(h.managerId, { tx })).agentTypeId
      await tx.delete(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, id))
      await attachFlow(tx, stream!, { kind: 'inline', definition })
      await tx.update(workStreams).set({ status: 'queued' }).where(eq(workStreams.id, id))
    })
    await h.trust()
    const eventId = await publishIntegrationOutput('github', h.fact(), h.authority)
    await db
      .update(githubOutputProofs)
      .set({ expiresAt: new Date(0) })
      .where(eq(githubOutputProofs.eventId, eventId!))
    h.useRealSend()
    await db.transaction(async (tx) => {
      const [stream] = await tx.update(workStreams).set({ status: 'active' }).where(eq(workStreams.id, id)).returning()
      const [run] = await tx.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, id))
      await dispatchFlow(tx, stream!, run!, [])
    })
    h.read.mockClear()
    await reconcileOutputDeliveries(id)
    const [delivery] = await db
      .select()
      .from(integrationOutputDeliveries)
      .where(eq(integrationOutputDeliveries.eventId, eventId!))
    expect(delivery!.targets).toHaveLength(1)
    const target = delivery!.targets[0]!
    const [receipt] = await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, target.agentId))
    expect(receipt!.messageId).toBeTruthy()
    expect(receipt!.executionId).toBeTruthy()
    expect(receipt!.clientId).toBe(`integration-output:${delivery!.id}:${target.inboxId}`)
    expect(h.read.mock.calls.length).toBeLessThanOrEqual(3)
  } finally {
    await h.close()
  }
})

test('retained ordinary pre-flow mail refuses acceptance while its original stream is paused', async () => {
  const h = await fixture()
  try {
    const id = await h.stream()
    await h.trust()
    await publishIntegrationOutput('github', h.fact(), h.authority)
    const [notice] = await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))
    expect(await isCurrentIntegrationNotification(db, h.managerId, notice!.id)).toBe(true)
    await db
      .update(workStreams)
      .set({
        pause: {
          id: crypto.randomUUID(),
          pausedAt: new Date().toISOString(),
          reason: 'User pause',
          parkAt: null,
          agentIds: [],
        },
      })
      .where(eq(workStreams.id, id))
    expect(await isCurrentIntegrationNotification(db, h.managerId, notice!.id)).toBe(false)
  } finally {
    await h.close()
  }
})

test('a parked crew holds GitHub feedback for its worker; an independent owner gets no notice or receipt', async () => {
  const h = await fixture()
  try {
    const id = await h.stream(true)
    await db.transaction(async (tx) => {
      const [stream] = await tx.select().from(workStreams).where(eq(workStreams.id, id))
      const [run] = await tx.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, id))
      const definition = run!.state.definition
      definition.participants.worker!.agentTypeId = (await Agent.mustFind(h.managerId, { tx })).agentTypeId
      await tx.delete(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, id))
      const attached = await attachFlow(tx, stream!, { kind: 'inline', definition })
      await dispatchFlow(tx, stream!, attached, [])
      await tx.update(workStreams).set({ status: 'queued', ownerAgentId: h.managerId }).where(eq(workStreams.id, id))
    })
    await h.trust()
    h.useRealSend()
    const eventId = await publishIntegrationOutput('github', h.fact(), h.authority)
    await reconcileOutputDeliveries(id)
    const [delivery] = await db
      .select()
      .from(integrationOutputDeliveries)
      .where(eq(integrationOutputDeliveries.eventId, eventId!))
    expect(delivery!.status).toBe('pending')
    expect(delivery!.targets).toHaveLength(0)
    expect(await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))).toHaveLength(0)
    expect(await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))).toHaveLength(0)
    expect(await hasAcceptedGitHubFeedbackReceipts(eventId!)).toBe(false)
    const { listPendingArrivals } = await import('../../work-streams/arrivals')
    expect((await listPendingArrivals(id)).map((row) => row.integrationDeliveryId)).toContain(delivery!.id)
  } finally {
    await h.close()
  }
})

test('ordinary acceptance-before-ack crash settles the exact receipt even after revocation, without resending', async () => {
  const h = await fixture()
  const update = InboxMessage.prototype.update
  const ack = spyOn(InboxMessage.prototype, 'update').mockImplementation(async function (this: InboxMessage, input) {
    if (input.deliveredAt) throw new Error('Injected acknowledgement crash')
    return update.call(this, input)
  })
  try {
    await h.trust()
    h.useRealSend()
    const eventId = await publishIntegrationOutput('github', h.fact(), h.authority)
    const [notice] = await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))
    expect(notice!.deliveredAt).toBeNull()
    expect(await hasAcceptedGitHubFeedbackReceipts(eventId!)).toBe(true)
    ack.mockRestore()
    await db.delete(githubTrustedAuthors).where(eq(githubTrustedAuthors.squadId, h.squadId))
    await db
      .update(githubOutputProofs)
      .set({ expiresAt: new Date(0) })
      .where(eq(githubOutputProofs.eventId, eventId!))
    h.read.mockClear()
    await deliverInboxMessagesToAgent(h.managerId)
    const [settled] = await db.select().from(inbox).where(eq(inbox.id, notice!.id))
    expect(settled!.deliveredAt).not.toBeNull()
    expect(await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))).toHaveLength(1)
    expect(h.read.mock.calls).toHaveLength(0)
  } finally {
    ack.mockRestore()
    await h.close()
  }
})

test('observed ordinary automatic-trust revocation becomes pending history, not a future trust replay', async () => {
  const h = await fixture()
  try {
    await h.trust()
    const eventId = await publishIntegrationOutput('github', h.fact(), h.authority)
    await db.delete(githubTrustedAuthors).where(eq(githubTrustedAuthors.squadId, h.squadId))
    h.read.mockClear()
    expect((await renewal.renewKnownGitHubOutputs([eventId!])).withheld).toEqual([eventId!])
    const [revision] = await db
      .select()
      .from(githubFeedbackRevisions)
      .where(eq(githubFeedbackRevisions.squadId, h.squadId))
    expect(revision!.decision).toBe('pending')
    expect(revision!.releaseState).toBe('held')
    expect(revision!.reason).toBe('trust_revoked')
    await h.trust()
    h.useRealSend()
    await deliverInboxMessagesToAgent(h.managerId)
    expect(await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))).toHaveLength(0)
    expect(h.read.mock.calls).toHaveLength(0)
  } finally {
    await h.close()
  }
})

for (const revoked of ['resource', 'material'] as const)
  test(`expired ordinary proof cannot renew through ${revoked} revocation`, async () => {
    const h = await fixture()
    try {
      await h.trust()
      const eventId = await publishIntegrationOutput('github', h.fact(), h.authority)
      await db
        .update(githubOutputProofs)
        .set({ expiresAt: new Date(0) })
        .where(eq(githubOutputProofs.eventId, eventId!))
      if (revoked === 'resource') h.read.mockResolvedValue(null)
      else
        await db
          .update(integrationConnections)
          .set({ materialRevision: crypto.randomUUID() })
          .where(eq(integrationConnections.id, h.authority.connectionId))
      h.read.mockClear()
      h.useRealSend()
      await deliverInboxMessagesToAgent(h.managerId)
      expect(await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))).toHaveLength(0)
      const [notice] = await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))
      expect(notice!.deliveredAt).toBeNull()
      expect(await isCurrentIntegrationNotification(db, h.managerId, notice!.id)).toBe(false)
      if (revoked === 'resource') expect(h.read.mock.calls.length).toBeLessThanOrEqual(3)
      else expect(h.read.mock.calls).toHaveLength(0)
    } finally {
      await h.close()
    }
  })

test('renewal rejects oversized or malformed known-record requests without provider work', async () => {
  const h = await fixture()
  try {
    await expect(
      renewal.renewKnownGitHubOutputs(Array.from({ length: 26 }, () => crypto.randomUUID()))
    ).rejects.toThrow('invalid_github_renewal_batch')
    await expect(renewal.renewKnownGitHubOutputs(['not-a-uuid'])).rejects.toThrow('invalid_github_renewal_batch')
    expect(h.read.mock.calls).toHaveLength(0)
  } finally {
    await h.close()
  }
})

for (const warm of [false, true])
  test(`native proof expiry during ${warm ? 'warm' : 'cold'} message persistence rolls back actual acceptance`, async () => {
    const h = await fixture()
    try {
      await h.trust()
      h.useRealSend()
      if (warm) {
        await publishIntegrationOutput('github', h.fact(), h.authority)
        h.native.body = 'A new revision expiring during persistence'
        h.native.updated_at = '2026-10-02T10:01:00Z'
      }
      let shifted = false
      setDatabaseQueryObserverForTest((query) => {
        if (!shifted && query.startsWith('insert into "messages"')) {
          shifted = true
          setSystemTime(new Date(Date.now() + 61_000))
        }
      })
      await publishIntegrationOutput('github', h.fact(), h.authority)
      expect(shifted).toBe(true)
      expect(await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))).toHaveLength(
        warm ? 1 : 0
      )
      if (!warm) expect(await (await Agent.mustFind(h.managerId)).getActiveExecution()).toBeNull()
    } finally {
      setDatabaseQueryObserverForTest(undefined)
      setSystemTime()
      await h.close()
    }
  })

test('a concurrent first-proof source adoption cannot exceed the known-renewal provider budget', async () => {
  const h = await fixture()
  try {
    await h.trust()
    const eventId = await publishIntegrationOutput('github', h.fact(), h.authority)
    const [proof] = await db.select().from(githubOutputProofs).where(eq(githubOutputProofs.eventId, eventId!))
    const fact = h.fact()
    fact.eventKey = crypto.randomUUID()
    const [second] = await db
      .insert(integrationOutputEvents)
      .values({
        integration: 'github',
        sourceKey: crypto.randomUUID(),
        eventKey: fact.eventKey,
        authority: h.authority,
        fact,
      })
      .returning()
    await captureGitHubFeedback(second!.id, { authorizeSource: async () => true })
    await db.delete(githubOutputProofs).where(eq(githubOutputProofs.eventId, eventId!))
    let adopted = false
    h.read.mockClear()
    h.read.mockImplementation(async <T>(path: string): Promise<T | null> => {
      if (!adopted) {
        adopted = true
        await db.insert(githubOutputProofs).values({
          ...proof!,
          sourceEventId: second!.id,
          sourceHash: githubContentHash([second!.fact, second!.authority, second!.sourceKey, second!.eventKey]),
        })
      }
      return (path === '/repositories/10' ? { id: 10, full_name: 'acme/project' } : h.native) as T
    })
    await renewal.renewKnownGitHubOutputs([eventId!])
    expect(adopted).toBe(true)
    expect(h.read.mock.calls.length).toBeLessThanOrEqual(3)
  } finally {
    await h.close()
  }
})

test('a different source material cannot first materialize an approval captured under original authority', async () => {
  const h = await fixture()
  const { createTestGitHubConnection } = await import('../../../test-utils/github-connection')
  const other = await createTestGitHubConnection({ squadId: h.squadId, isDefault: false })
  try {
    await publishIntegrationOutput('github', h.fact(), h.authority)
    const [revision] = await db
      .select()
      .from(githubFeedbackRevisions)
      .where(eq(githubFeedbackRevisions.squadId, h.squadId))
    await db
      .update(githubFeedbackRevisions)
      .set({
        decision: 'allow_once',
        decisionVersion: 1,
        decidedByUserId: h.userId,
        decidedAt: new Date(),
        releaseState: 'ready',
      })
      .where(eq(githubFeedbackRevisions.id, revision!.id))
    const [connection] = await db.select().from(integrationConnections).where(eq(integrationConnections.id, other.id))
    const source = await recordIntegrationOutput('github', h.fact(), {
      ...h.authority,
      connectionId: other.id,
      connectionRevision: connection!.materialRevision,
    })
    await captureGitHubFeedback(source.id, { authorizeSource: async () => true })
    await expect(recordCanonicalGitHubFeedback(revision!.id, source.id, async () => true)).rejects.toThrow(
      'feedback_source_unavailable'
    )
    expect(
      await db
        .select()
        .from(integrationOutputEvents)
        .where(sql`${integrationOutputEvents.sourceKey} LIKE 'github-feedback:' || ${h.squadId} || ':%'`)
    ).toHaveLength(0)
  } finally {
    await h.close()
    await other.dispose()
  }
})

test('one root pass shares renewal limits across calls and retries, without duplicate provider reads', async () => {
  const pass = await import('./feedback-pass')
  const h = await fixture()
  try {
    await h.trust()
    const ids: string[] = []
    h.read.mockImplementation(
      async <T>(path: string): Promise<T | null> =>
        (path === '/repositories/10'
          ? { id: 10, full_name: 'acme/project' }
          : { ...h.native, id: Number(path.split('/').at(-1)) }) as T
    )
    for (let i = 0; i < 10; i++) {
      h.native.id = 30 + i
      ids.push((await publishIntegrationOutput('github', h.fact(), h.authority))!)
    }
    await db
      .update(githubOutputProofs)
      .set({ expiresAt: new Date(0) })
      .where(inArray(githubOutputProofs.eventId, ids))
    h.read.mockClear()
    await pass.withGitHubOutputPass(async () => {
      await renewal.renewKnownGitHubOutputs(ids.slice(0, 5))
      await renewal.renewKnownGitHubOutputs(ids.slice(0, 5))
      await renewal.renewKnownGitHubOutputs(ids.slice(5))
    })
    expect(h.read.mock.calls.length).toBeLessThanOrEqual(24)
    expect(
      await db
        .select()
        .from(githubOutputProofs)
        .where(sql`${githubOutputProofs.eventId} IN ${ids} AND ${githubOutputProofs.expiresAt} > clock_timestamp()`)
    ).toHaveLength(8)
  } finally {
    await h.close()
  }
}, 20_000)

test('production root reconcile releases a selected held revision to its original ordinary agent once', async () => {
  const { reconcileFlows } = await import('../../workflows/execution')
  const h = await fixture()
  h.useRealSend()
  try {
    await publishIntegrationOutput('github', h.fact(), h.authority)
    const [held] = await db.select().from(githubFeedbackRevisions).where(eq(githubFeedbackRevisions.squadId, h.squadId))
    expect(held!.decision).toBe('pending')
    expect((await h.effects()).inbox).toBe(0)
    await h.allow(held!.id)
    await reconcileFlows()
    const receipts = await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))
    expect(receipts).toHaveLength(1)
    const [released] = await db.select().from(githubFeedbackRevisions).where(eq(githubFeedbackRevisions.id, held!.id))
    expect(released!.releaseState).toBe('delivered')
    expect(receipts[0]!.acceptedAt).toBeTruthy()
    await reconcileFlows()
    expect(await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))).toHaveLength(1)
    expect((await h.effects()).agents).toBe(1)
  } finally {
    await h.close()
  }
}, 20_000)

test('root reconcile shares one provider budget across many paused streams and eventually visits the tail', async () => {
  const { reconcileFlows } = await import('../../workflows/execution')
  const h = await fixture()
  try {
    await h.trust()
    const ids: string[] = [],
      streamIds: string[] = []
    h.read.mockImplementation(
      async <T>(path: string): Promise<T | null> =>
        (path === '/repositories/10'
          ? { id: 10, full_name: 'acme/project' }
          : { ...h.native, id: Number(path.split('/').at(-1)) }) as T
    )
    for (let i = 0; i < 10; i++) {
      const streamId = await h.stream(true)
      streamIds.push(streamId)
      await db
        .update(workStreams)
        .set({ pause: { reason: 'Test', pausedAt: new Date().toISOString(), pausedBy: 'test' } as any })
        .where(eq(workStreams.id, streamId))
      h.native.id = 30 + i
      ids.push((await publishIntegrationOutput('github', h.fact(), h.authority))!)
    }
    await db
      .update(githubOutputProofs)
      .set({ expiresAt: new Date(0) })
      .where(inArray(githubOutputProofs.eventId, ids))
    h.read.mockClear()
    await reconcileFlows()
    expect(h.read.mock.calls.length).toBeLessThanOrEqual(24)
    await reconcileFlows()
    const tail = await db
      .select()
      .from(githubOutputProofs)
      .where(eq(githubOutputProofs.eventId, ids.at(-1)!))
    expect(tail[0]!.expiresAt.getTime()).toBeGreaterThan(Date.now())
    expect((await h.effects()).inbox).toBe(0)
    expect(await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))).toHaveLength(0)
  } finally {
    await h.close()
  }
}, 120_000)

test('unmatched raw status aliases with existing safe proofs cost zero renewal work', async () => {
  const h = await fixture()
  try {
    await h.stream()
    await db
      .update(squads)
      .set({
        metadata: {
          integrationRules: {
            github: [
              {
                id: 'rule',
                enabled: true,
                source: { integration: 'github', output: 'pull_request.closed', version: 1 },
                filters: { audience: 'any' },
                predicates: [],
                action: { type: 'notify-manager' },
              },
            ],
          },
        },
      })
      .where(eq(squads.id, h.squadId))
    const fact = githubOutputAdapter.normalize({
      type: 'pull_request',
      githubObservation: { kind: 'webhook' },
      payload: {
        action: 'closed',
        repository: { id: 10, full_name: 'acme/project' },
        pull_request: {
          ...parent,
          state: 'closed',
          html_url: 'https://github.com/acme/project/pull/3',
          user: { id: 99, login: 'unknown', type: 'User' },
          title: 'UNREVIEWED_TITLE',
          body: 'UNREVIEWED_BODY',
          updated_at: '2026-10-02T10:00:00Z',
          closed_at: '2026-10-02T10:00:00Z',
        },
      },
    })[0]!
    h.read.mockImplementation(
      async <T>(path: string): Promise<T | null> =>
        (path === '/repositories/10'
          ? { id: 10, full_name: 'acme/project' }
          : { id: 20, number: 3, html_url: 'https://github.com/acme/project/pull/3' }) as T
    )
    const id = await publishIntegrationOutput('github', fact, h.authority)
    const [proof] = await db.select().from(githubOutputProofs).where(eq(githubOutputProofs.eventId, id!))
    expect(proof).toBeTruthy()
    h.read.mockClear()
    await reconcileUnmatchedOutputs()
    await reconcileUnmatchedOutputs()
    expect(h.read.mock.calls).toHaveLength(0)
  } finally {
    await h.close()
  }
})

test('ambiguous current-content reads also consume the aggregate fixed provider budget', async () => {
  const { withGitHubOutputPass } = await import('./feedback-pass')
  const { prepareGitHubOutput } = await import('./feedback-routing')
  const h = await fixture()
  try {
    await h.trust()
    h.read.mockImplementation(
      async <T>(path: string): Promise<T | null> =>
        (path === '/repositories/10'
          ? { id: 10, full_name: 'acme/project' }
          : { ...h.native, id: Number(path.split('/').at(-1)) }) as T
    )
    const sources: Awaited<ReturnType<typeof recordIntegrationOutput>>[] = []
    for (let i = 0; i < 8; i++) {
      h.native.id = 30 + i
      h.native.body = 'ORIGINAL'
      await publishIntegrationOutput('github', h.fact(), h.authority)
      h.native.body = 'EDITED AT SAME CLOCK'
      sources.push(await recordIntegrationOutput('github', h.fact(), h.authority))
    }
    h.read.mockClear()
    await withGitHubOutputPass(async () => {
      for (const source of sources) await prepareGitHubOutput(source)
    })
    expect(h.read.mock.calls.length).toBeLessThanOrEqual(24)
  } finally {
    await h.close()
  }
}, 30_000)

for (const changed of ['manager', 'rule', 'material', 'resource'] as const) {
  test(`mounted selected release after ${changed} revocation delivers nothing and settles truthfully`, async () => {
    const { reconcileFlows } = await import('../../workflows/execution')
    const h = await fixture()
    h.useRealSend()
    try {
      await publishIntegrationOutput('github', h.fact(), h.authority)
      const [held] = await db
        .select()
        .from(githubFeedbackRevisions)
        .where(eq(githubFeedbackRevisions.squadId, h.squadId))
      await h.allow(held!.id)
      if (changed === 'manager') await db.update(squads).set({ managerAgentId: null }).where(eq(squads.id, h.squadId))
      if (changed === 'rule') await db.update(squads).set({ metadata: {} }).where(eq(squads.id, h.squadId))
      if (changed === 'material')
        await db
          .update(integrationConnections)
          .set({ materialRevision: crypto.randomUUID() })
          .where(eq(integrationConnections.id, h.authority.connectionId))
      if (changed === 'resource') h.read.mockResolvedValue(null)
      h.read.mockClear()
      await reconcileFlows()
      expect(await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))).toHaveLength(0)
      expect((await h.effects()).inbox).toBe(0)
      const [after] = await db.select().from(githubFeedbackRevisions).where(eq(githubFeedbackRevisions.id, held!.id))
      // Routing runs at release time: with no current manager or rule nobody receives it, and the
      // revision is terminal instead of retrying forever. Lost access stays retained for retry.
      expect(after!.releaseState).toBe(changed === 'rule' || changed === 'manager' ? 'obsolete' : 'retained')
      if (changed === 'rule' || changed === 'manager') expect(after!.reason).toBe('no_current_recipient')
      if (changed === 'material') expect(h.read.mock.calls).toHaveLength(0)
      else expect(h.read.mock.calls.length).toBeLessThanOrEqual(3)
    } finally {
      await h.close()
    }
  })
}

test('mounted release never substitutes later provider text for the exact human-approved snapshot', async () => {
  const { reconcileFlows } = await import('../../workflows/execution')
  const h = await fixture()
  h.useRealSend()
  try {
    await publishIntegrationOutput('github', h.fact(), h.authority)
    const [held] = await db.select().from(githubFeedbackRevisions).where(eq(githubFeedbackRevisions.squadId, h.squadId))
    await h.allow(held!.id)
    h.native.body = 'LATER_UNREVIEWED_TEXT'
    h.native.updated_at = '2026-10-02T10:01:00Z'
    await reconcileFlows()
    const notices = await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))
    expect(notices).toHaveLength(1)
    expect(notices[0]!.content).toContain('HELD_SENTINEL')
    expect(notices[0]!.content).not.toContain('LATER_UNREVIEWED_TEXT')
    expect(await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))).toHaveLength(1)
  } finally {
    await h.close()
  }
})

test('mounted factory prepares provider evidence before authority locking and refuses expiry behind that lock', async () => {
  const { reconcileFlows } = await import('../../workflows/execution')
  const h = await fixture(),
    entered = barrier(),
    unblock = barrier(),
    waiting = barrier()
  h.useRealSend()
  let owner: Promise<unknown> | undefined, tick: Promise<unknown> | undefined
  try {
    await publishIntegrationOutput('github', h.fact(), h.authority)
    const [held] = await db.select().from(githubFeedbackRevisions).where(eq(githubFeedbackRevisions.squadId, h.squadId))
    await h.allow(held!.id)
    h.read.mockClear()
    owner = db.transaction(async (tx) => {
      await lockGitHubTrustAuthority(tx)
      entered.resolve()
      await unblock.promise
    })
    await entered.promise
    setDatabaseQueryObserverForTest((query) => {
      if (/pg_advisory_xact_lock(?:_shared)?\(438, 5\)/.test(query)) waiting.resolve()
    })
    tick = reconcileFlows()
    await waiting.promise
    // Both native reads finished while the factory was still waiting to acquire authority.
    expect(h.read.mock.calls).toHaveLength(2)
    setSystemTime(new Date(Date.now() + 90_000))
    unblock.resolve()
    await owner
    await tick
    expect(h.read.mock.calls).toHaveLength(2)
    expect((await h.effects()).inbox).toBe(0)
    expect(await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))).toHaveLength(0)
    const [after] = await db.select().from(githubFeedbackRevisions).where(eq(githubFeedbackRevisions.id, held!.id))
    expect(after!.releaseState).toBe('retry')
  } finally {
    unblock.resolve()
    await Promise.allSettled([owner, tick].filter(Boolean))
    setDatabaseQueryObserverForTest(undefined)
    setSystemTime()
    await h.close()
  }
})

test('mounted release accepts newly routed feedback through the original actual flow participant in the same tick', async () => {
  const { reconcileFlows, getFlow } = await import('../../workflows/execution')
  const h = await fixture()
  try {
    const streamId = await h.stream(true)
    const [manager] = await db.select().from(agents).where(eq(agents.id, h.managerId))
    await db.transaction(async (tx) => {
      const [stream] = await tx.select().from(workStreams).where(eq(workStreams.id, streamId))
      const [run] = await tx.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, streamId))
      const definition = run!.state.definition
      definition.participants.worker!.agentTypeId = manager!.agentTypeId
      await tx.delete(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, streamId))
      const attached = await attachFlow(tx, stream!, { kind: 'inline', definition })
      await dispatchFlow(tx, stream!, attached, [])
    })
    const original = (await getFlow(streamId))!.attemptAgents['1']!
    await publishIntegrationOutput('github', h.fact(), h.authority)
    const [held] = await db.select().from(githubFeedbackRevisions).where(eq(githubFeedbackRevisions.squadId, h.squadId))
    await h.allow(held!.id)
    h.useRealSend()
    await reconcileFlows()
    const receipts = await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, original))
    expect(receipts.filter((row) => row.clientId.startsWith('integration-output:'))).toHaveLength(1)
    const run = await getFlow(streamId)
    expect(run!.attemptAgents['1']).toBe(original)
    const [after] = await db.select().from(githubFeedbackRevisions).where(eq(githubFeedbackRevisions.id, held!.id))
    expect(after!.releaseState).toBe('delivered')
    await reconcileFlows()
    expect(
      (await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, original))).filter((row) =>
        row.clientId.startsWith('integration-output:')
      )
    ).toHaveLength(1)
  } finally {
    await h.close()
  }
})

test('mounted retained canonical work with a fresh native proof does not reread its raw alias', async () => {
  const { reconcileFlows } = await import('../../workflows/execution')
  const h = await fixture()
  try {
    await h.trust()
    const id = await publishIntegrationOutput('github', h.fact(), h.authority)
    expect(await hasAcceptedGitHubFeedbackReceipts(id!)).toBe(false)
    h.read.mockClear()
    await reconcileFlows()
    expect(h.read.mock.calls).toHaveLength(0)
    const [revision] = await db
      .select()
      .from(githubFeedbackRevisions)
      .where(eq(githubFeedbackRevisions.squadId, h.squadId))
    expect(revision!.releaseState).toBe('retained')
  } finally {
    await h.close()
  }
})

test('exhausted root work slots select no GitHub delivery bodies before reservation', async () => {
  const { withGitHubOutputPass, reserveGitHubEvent, githubOutputPass } = await import('./feedback-pass')
  const { prepareOutputDeliveryPass } = await import('../outputs/runtime')
  const h = await fixture()
  try {
    await h.trust()
    const streamId = await h.stream(true)
    await db
      .update(workStreams)
      .set({ pause: { reason: 'Test', pausedAt: new Date().toISOString() } as any })
      .where(eq(workStreams.id, streamId))
    await publishIntegrationOutput('github', h.fact(), h.authority)
    await withGitHubOutputPass(async () => {
      for (let i = 0; i < 25; i++) expect(reserveGitHubEvent(crypto.randomUUID())).toBe(true)
      const reads: string[] = []
      setDatabaseQueryObserverForTest((query) => {
        if (query.startsWith('select') && /"fact"(?:,|$)/.test(query.split(' from ')[0]!)) reads.push(query)
      })
      await prepareOutputDeliveryPass()
      expect(reads).toHaveLength(0)
      expect([...(githubOutputPass()!.deliveries?.values() ?? [])].flat()).toHaveLength(0)
    })
  } finally {
    setDatabaseQueryObserverForTest(undefined)
    await h.close()
  }
})

test('repeated known renewal in one root pass bounds body reads but rechecks source mutations', async () => {
  const { withGitHubOutputPass } = await import('./feedback-pass')
  const h = await fixture()
  try {
    await h.trust()
    const id = (await publishIntegrationOutput('github', h.fact(), h.authority))!
    const [proof] = await db.select().from(githubOutputProofs).where(eq(githubOutputProofs.eventId, id))
    await withGitHubOutputPass(async () => {
      let bodies = 0
      setDatabaseQueryObserverForTest((query) => {
        if (
          query.startsWith('select') &&
          /"fact"(?:,|$)/.test(query.split(' from ')[0]!) &&
          query.includes('from "integration_output_events"')
        )
          bodies++
      })
      for (let i = 0; i < 20; i++) await renewal.renewKnownGitHubOutputs([id])
      expect(bodies).toBeLessThanOrEqual(25)
      await db
        .update(integrationOutputEvents)
        .set({ fact: { ...h.fact(), body: 'CHANGED_AFTER_CACHE' } })
        .where(eq(integrationOutputEvents.id, proof!.sourceEventId))
      const { isGitHubOutputAdmitted } = await import('./feedback-routing')
      const [event] = await db.select().from(integrationOutputEvents).where(eq(integrationOutputEvents.id, id))
      expect(await isGitHubOutputAdmitted(db, event!)).toBe(false)
    })
  } finally {
    setDatabaseQueryObserverForTest(undefined)
    await h.close()
  }
})

test('exhausted root body budget withholds history before any full event row read', async () => {
  const { withGitHubOutputPass, githubOutputPass } = await import('./feedback-pass')
  const h = await fixture()
  try {
    await h.trust()
    const streamId = await h.stream(true)
    await publishIntegrationOutput('github', h.fact(), h.authority)
    await withGitHubOutputPass(async () => {
      githubOutputPass()!.bodyRows = 25
      const bodies: string[] = []
      setDatabaseQueryObserverForTest((query) => {
        if (query.startsWith('select') && /"fact"(?:,|$)/.test(query.split(' from ')[0]!)) bodies.push(query)
      })
      expect(await outputDeliveryHistory(streamId)).toHaveLength(0)
      expect(bodies).toHaveLength(0)
    })
  } finally {
    setDatabaseQueryObserverForTest(undefined)
    await h.close()
  }
})

test('more than 25 paused delivery heads cannot consume all body slots before source authorization', async () => {
  const { reconcileFlows } = await import('../../workflows/execution')
  const h = await fixture()
  try {
    await h.trust()
    const streamId = await h.stream(true)
    await db
      .update(workStreams)
      .set({ pause: { reason: 'Test', pausedAt: new Date().toISOString() } as any })
      .where(eq(workStreams.id, streamId))
    h.read.mockImplementation(
      async <T>(path: string): Promise<T | null> =>
        (path === '/repositories/10'
          ? { id: 10, full_name: 'acme/project' }
          : { ...h.native, id: Number(path.split('/').at(-1)) }) as T
    )
    const ids: string[] = []
    for (let i = 0; i < 26; i++) {
      h.native.id = 30 + i
      ids.push((await publishIntegrationOutput('github', h.fact(), h.authority))!)
    }
    await db
      .update(githubOutputProofs)
      .set({ expiresAt: new Date(0) })
      .where(inArray(githubOutputProofs.eventId, ids))
    h.read.mockClear()
    const { withGitHubOutputPass, githubOutputPass } = await import('./feedback-pass')
    for (let tick = 0; tick < 4; tick++) {
      h.read.mockClear()
      let bodySelects = 0
      setDatabaseQueryObserverForTest((query) => {
        if (query.startsWith('select') && /"fact"(?:,|$)/.test(query.split(' from ')[0]!)) bodySelects++
      })
      await withGitHubOutputPass(async () => {
        await reconcileFlows()
        expect(githubOutputPass()!.bodyRows).toBeLessThanOrEqual(25)
      })
      setDatabaseQueryObserverForTest(undefined)
      // Every event SELECT in this tick is scalar or a single-ID body read; no hidden batch.
      expect(bodySelects).toBeLessThanOrEqual(25)
      if (tick === 0) expect(h.read.mock.calls.length).toBeGreaterThan(0)
      expect(h.read.mock.calls.length).toBeLessThanOrEqual(24)
    }
    const [tail] = await db
      .select()
      .from(githubOutputProofs)
      .where(eq(githubOutputProofs.eventId, ids.at(-1)!))
    expect(tail!.expiresAt.getTime()).toBeGreaterThan(Date.now())
    expect((await h.effects()).inbox).toBe(0)
  } finally {
    setDatabaseQueryObserverForTest(undefined)
    await h.close()
  }
}, 120_000)

test('exhausted candidate WORK stops root selection before revision/source/history queries', async () => {
  const { withGitHubOutputPass, withGitHubCandidate, githubOutputPass } = await import('./feedback-pass')
  const { prepareOutputDeliveryPass, reconcileApprovedGitHubFeedback } = await import('../outputs/runtime')
  const h = await fixture()
  try {
    await h.trust()
    const streamId = await h.stream(true)
    await publishIntegrationOutput('github', h.fact(), h.authority)
    await withGitHubOutputPass(async () => {
      for (let i = 0; i < 25; i++) await withGitHubCandidate(async () => {}, undefined)
      const queries: string[] = []
      setDatabaseQueryObserverForTest((query) => queries.push(query))
      await prepareOutputDeliveryPass()
      await reconcileApprovedGitHubFeedback()
      await reconcileUnmatchedOutputs()
      expect(await outputDeliveryHistory(streamId)).toEqual([])
      // Only the unchanged non-GitHub history query may run after GitHub exhaustion.
      expect(queries.filter((query) => !query.includes('"integration" <>'))).toEqual([])
      expect(githubOutputPass()!.lookaheadQueries).toBe(0)
    })
  } finally {
    setDatabaseQueryObserverForTest(undefined)
    await h.close()
  }
})

test('standalone cache-hit renewal attempts still exhaust root WORK and stop predicate reads', async () => {
  const { withGitHubOutputPass, githubOutputPass } = await import('./feedback-pass')
  const h = await fixture()
  try {
    await h.trust()
    const id = (await publishIntegrationOutput('github', h.fact(), h.authority))!
    await withGitHubOutputPass(async () => {
      for (let i = 0; i < 25; i++) await renewal.renewKnownGitHubOutputs([id])
      expect(githubOutputPass()!.work).toBe(25)
      const queries: string[] = []
      setDatabaseQueryObserverForTest((query) => queries.push(query))
      expect((await renewal.renewKnownGitHubOutputs([id])).deferred).toEqual([id])
      expect(queries).toEqual([])
    })
  } finally {
    setDatabaseQueryObserverForTest(undefined)
    await h.close()
  }
})

test('root materialization counts reviewed revision images as well as canonical/source event bodies', async () => {
  const { withGitHubOutputPass, githubOutputPass } = await import('./feedback-pass')
  const { reconcileFlows } = await import('../../workflows/execution')
  const h = await fixture()
  try {
    await h.trust()
    const streamId = await h.stream(true)
    await db
      .update(workStreams)
      .set({ pause: { reason: 'Test', pausedAt: new Date().toISOString() } as any })
      .where(eq(workStreams.id, streamId))
    h.read.mockImplementation(
      async <T>(path: string): Promise<T | null> =>
        (path === '/repositories/10'
          ? { id: 10, full_name: 'acme/project' }
          : { ...h.native, id: Number(path.split('/').at(-1)) }) as T
    )
    for (let i = 0; i < 9; i++) {
      h.native.id = 50 + i
      await publishIntegrationOutput('github', h.fact(), h.authority)
    }
    const images: string[] = []
    setDatabaseQueryObserverForTest((query) => {
      const projection = query.split(' from ')[0]!
      if (
        (query.startsWith('select') && (projection.includes('"envelope"') || /"fact"(?:,|$)/.test(projection))) ||
        (query.includes('returning') &&
          (query.split('returning')[1]!.includes('"envelope"') || query.split('returning')[1]!.includes('"fact"')))
      )
        images.push(query)
    })
    await withGitHubOutputPass(async () => {
      await reconcileFlows()
      expect(images.length).toBeGreaterThan(0)
      expect(images.length).toBeLessThanOrEqual(25)
      expect(githubOutputPass()!.bodyRows).toBeGreaterThanOrEqual(images.length)
      expect(githubOutputPass()!.work).toBeLessThanOrEqual(25)
      expect(githubOutputPass()!.lookaheadRows).toBeLessThanOrEqual(100)
      expect(githubOutputPass()!.lookaheadQueries).toBeLessThanOrEqual(12)
    })
    expect((await h.effects()).inbox).toBe(0)
  } finally {
    setDatabaseQueryObserverForTest(undefined)
    await h.close()
  }
}, 120_000)

test('ordinary GitHub mail drains charge per message before materializing a bounded page', async () => {
  const { withGitHubOutputPass, githubOutputPass } = await import('./feedback-pass')
  const h = await fixture()
  try {
    await h.trust()
    const id = (await publishIntegrationOutput('github', h.fact(), h.authority))!
    const [notice] = await db
      .select()
      .from(inbox)
      .where(sql`${inbox.metadata}->>'integrationEventId' = ${id}`)
    expect(notice).toBeDefined()
    const { id: _id, ...copy } = notice!
    await db
      .insert(inbox)
      .values(Array.from({ length: 26 }, () => ({ ...copy, id: crypto.randomUUID(), idempotencyKey: null })))
    const mailboxQueries: string[] = []
    setDatabaseQueryObserverForTest((query) => {
      if (
        query.startsWith('select') &&
        query.split(' from ')[0]!.includes('"content"') &&
        query.includes('from "inbox"') &&
        query.includes('"recipient_type" =')
      )
        mailboxQueries.push(query)
    })
    await withGitHubOutputPass(async () => {
      await deliverInboxMessagesToAgent(h.managerId)
      expect(
        mailboxQueries.every((query) => query.includes('limit') || query.includes('integration_output_events'))
      ).toBe(true)
      expect(githubOutputPass()!.work).toBeGreaterThan(0)
      expect(githubOutputPass()!.work).toBeLessThanOrEqual(25)
      expect(githubOutputPass()!.lookaheadRows).toBeLessThanOrEqual(100)
      expect(githubOutputPass()!.bodyRows).toBeLessThanOrEqual(25)
    })
  } finally {
    setDatabaseQueryObserverForTest(undefined)
    await h.close()
  }
}, 120_000)

test('GitHub work exhaustion does not change Linear history behavior', async () => {
  const { withGitHubOutputPass, withGitHubCandidate } = await import('./feedback-pass')
  const h = await fixture()
  try {
    const streamId = await h.stream(true)
    const [event] = await db
      .insert(integrationOutputEvents)
      .values({
        integration: 'linear',
        sourceKey: crypto.randomUUID(),
        eventKey: crypto.randomUUID(),
        fact: { ...h.fact(), body: 'LINEAR_HISTORY' },
        authority: { kind: 'instance' },
      })
      .returning()
    await db.insert(integrationOutputDeliveries).values({
      eventId: event!.id,
      workStreamId: streamId,
      subscriptionId: 'linear',
      subscription: {
        id: 'linear',
        source: { integration: 'linear', output: 'issue.comment', version: 1 },
        match: {},
        deliver: { to: 'active', whenInactive: 'retain' },
      },
    })
    await withGitHubOutputPass(async () => {
      for (let i = 0; i < 25; i++) await withGitHubCandidate(async () => {}, undefined)
      expect((await outputDeliveryHistory(streamId)).map((row) => row.fact.body)).toContain('LINEAR_HISTORY')
    })
  } finally {
    await h.close()
  }
})

test('reviewed payload caching refreshes decisions and rejects retention edits in the same pass', async () => {
  const { withGitHubOutputPass, githubOutputPass } = await import('./feedback-pass')
  const { readFeedbackRevision } = await import('./feedback-pass-read')
  const h = await fixture()
  try {
    await h.trust()
    const eventId = (await publishIntegrationOutput('github', h.fact(), h.authority))!
    const [event] = await db.select().from(integrationOutputEvents).where(eq(integrationOutputEvents.id, eventId))
    const revisionId = event!.fact.github!.revisionId!
    await withGitHubOutputPass(async () => {
      const original = await readFeedbackRevision(db, revisionId)
      expect(original!.decision).toBe('automatic')
      await db
        .update(githubFeedbackRevisions)
        .set({ decision: 'pending', releaseState: 'held' })
        .where(eq(githubFeedbackRevisions.id, revisionId))
      expect((await readFeedbackRevision(db, revisionId))!.decision).toBe('pending')
      expect(
        await isCurrentIntegrationNotification(
          db,
          h.managerId,
          (await db.select({ id: inbox.id }).from(inbox).where(eq(inbox.recipientId, h.managerId)))[0]!.id
        )
      ).toBe(false)
      await db.update(githubFeedbackRevisions).set({ envelope: null }).where(eq(githubFeedbackRevisions.id, revisionId))
      expect(await readFeedbackRevision(db, revisionId)).toBeUndefined()
      expect(githubOutputPass()!.bodyRows).toBeLessThanOrEqual(25)
    })
  } finally {
    await h.close()
  }
})

test('persisted notification caching rejects edited payload instead of substituting it into acceptance', async () => {
  const { withGitHubOutputPass, githubOutputPass } = await import('./feedback-pass')
  const { readOutputInbox } = await import('./feedback-pass-read')
  const h = await fixture()
  try {
    await h.trust()
    await publishIntegrationOutput('github', h.fact(), h.authority)
    const [notice] = await db.select({ id: inbox.id }).from(inbox).where(eq(inbox.recipientId, h.managerId))
    await withGitHubOutputPass(async () => {
      expect(await readOutputInbox(db, notice!.id)).toBeDefined()
      expect(await isCurrentIntegrationNotification(db, h.managerId, notice!.id)).toBe(true)
      await db.update(inbox).set({ content: 'UNSEEN_EDIT' }).where(eq(inbox.id, notice!.id))
      expect(await readOutputInbox(db, notice!.id)).toBeUndefined()
      expect(await isCurrentIntegrationNotification(db, h.managerId, notice!.id)).toBe(false)
      expect(githubOutputPass()!.bodyRows).toBeLessThanOrEqual(25)
    })
  } finally {
    await h.close()
  }
})

test('recording repeated GitHub sources charges root WORK before any insert or authority read', async () => {
  const { withGitHubOutputPass, githubOutputPass } = await import('./feedback-pass')
  const h = await fixture()
  try {
    const fact = h.fact()
    await withGitHubOutputPass(async () => {
      for (let i = 0; i < 25; i++) await recordIntegrationOutput('github', fact, h.authority)
      const queries: string[] = []
      setDatabaseQueryObserverForTest((query) => queries.push(query))
      await expect(recordIntegrationOutput('github', fact, h.authority)).rejects.toThrow('github_output_pass_exhausted')
      expect(queries).toEqual([])
      expect(githubOutputPass()!.work).toBe(25)
    })
  } finally {
    setDatabaseQueryObserverForTest(undefined)
    await db.delete(integrationOutputEvents).where(sql`${integrationOutputEvents.authority}->>'squadId' = ${h.squadId}`)
    await h.close()
  }
})

test('recording sources reserves every returned logical image and uses only ID RETURNING', async () => {
  const { withGitHubOutputPass, githubOutputPass } = await import('./feedback-pass')
  const { reserveOutputBody } = await import('./feedback-pass-read')
  const h = await fixture()
  try {
    await withGitHubOutputPass(async () => {
      const images: string[] = []
      setDatabaseQueryObserverForTest((query) => {
        if (!query.includes('integration_output_events')) return
        if (
          (query.startsWith('select') && /"fact"(?:,|$)/.test(query.split(' from ')[0]!)) ||
          (query.includes('returning') && query.split('returning')[1]!.includes('"fact"'))
        )
          images.push(query)
      })
      const first = await recordIntegrationOutput('github', h.fact(), h.authority)
      expect(first.fact.body).toContain('HELD_SENTINEL')
      const again = await recordIntegrationOutput('github', h.fact(), h.authority)
      expect(again.id).toBe(first.id)
      expect(images).toHaveLength(1)
      expect(githubOutputPass()!.bodyRows).toBe(1)
      while (reserveOutputBody()) {
        /* Exhaust remaining logical body capacity. */
      }
      images.length = 0
      h.native.id++
      await expect(recordIntegrationOutput('github', h.fact(), h.authority)).rejects.toThrow(
        'github_output_pass_exhausted'
      )
      expect(images).toEqual([])
      expect(githubOutputPass()!.bodyRows).toBe(25)
    })
  } finally {
    setDatabaseQueryObserverForTest(undefined)
    await db.delete(integrationOutputEvents).where(sql`${integrationOutputEvents.authority}->>'squadId' = ${h.squadId}`)
    await h.close()
  }
})

test('history pagination traverses withheld equal-clock heads without skipping body-deferred records', async () => {
  const runtime = await import('../outputs/runtime')
  const { withGitHubOutputPass, githubOutputPass } = await import('./feedback-pass')
  const h = await fixture()
  try {
    await h.trust()
    const streamId = await h.stream(true)
    await db
      .update(workStreams)
      .set({ pause: { reason: 'Test', pausedAt: new Date().toISOString() } as any })
      .where(eq(workStreams.id, streamId))
    h.read.mockImplementation(
      async <T>(path: string): Promise<T | null> =>
        (path === '/repositories/10'
          ? { id: 10, full_name: 'acme/project' }
          : { ...h.native, id: Number(path.split('/').at(-1)) }) as T
    )
    const ids: string[] = []
    for (let i = 0; i < 26; i++) {
      h.native.id = 500 + i
      ids.push((await publishIntegrationOutput('github', h.fact(), h.authority))!)
    }
    await db
      .update(integrationOutputDeliveries)
      .set({ createdAt: new Date('2026-10-03T00:00:00Z') })
      .where(eq(integrationOutputDeliveries.workStreamId, streamId))
    // Only one tail review remains admitted after trust revocation. Held history must not
    // disappear silently merely because every item in the first visible page is filtered.
    const ordered = await db
      .select({ eventId: integrationOutputDeliveries.eventId })
      .from(integrationOutputDeliveries)
      .where(eq(integrationOutputDeliveries.workStreamId, streamId))
      .orderBy(sql`${integrationOutputDeliveries.id} DESC`)
    const tailId = ordered.at(-1)!.eventId
    const [tail] = await db.select().from(integrationOutputEvents).where(eq(integrationOutputEvents.id, tailId))
    const revisionId = tail!.fact.github!.revisionId!
    await db
      .update(githubFeedbackRevisions)
      .set({ decision: 'pending', releaseState: 'held' })
      .where(eq(githubFeedbackRevisions.id, revisionId))
    await h.allow(revisionId)
    await db.delete(githubTrustedAuthors).where(eq(githubTrustedAuthors.squadId, h.squadId))
    let cursor: string | undefined
    const seen: string[] = []
    let pages = 0
    do {
      const page = await withGitHubOutputPass(async () => {
        const page = await runtime.outputDeliveryHistoryPage(streamId, { cursor })
        expect(githubOutputPass()!.work).toBeLessThanOrEqual(25)
        expect(githubOutputPass()!.bodyRows).toBeLessThanOrEqual(25)
        expect(githubOutputPass()!.lookaheadQueries).toBeLessThanOrEqual(12)
        return page
      })
      if (pages === 0) {
        expect(page.items).toEqual([])
        expect(page.hasMore).toBe(true)
      }
      seen.push(...page.items.map((item) => item.fact.eventKey))
      if (!page.hasMore) break
      expect(page.nextCursor).toBeDefined()
      expect(page.nextCursor).not.toBe(cursor)
      cursor = page.nextCursor
      pages++
    } while (pages < 10)
    expect(pages).toBeLessThan(10)
    expect(seen).toEqual([revisionId])
    expect((await h.effects()).inbox).toBe(0)
    expect(h.read.mock.calls.length).toBe(52) // original 26 native verifications, no pagination sweeps
    const queries: string[] = []
    setDatabaseQueryObserverForTest((query) => queries.push(query))
    await expect(runtime.outputDeliveryHistoryPage(crypto.randomUUID(), { cursor })).rejects.toThrow(
      'invalid_output_history_cursor'
    )
    expect(queries).toEqual([])
  } finally {
    setDatabaseQueryObserverForTest(undefined)
    await h.close()
  }
}, 120_000)

test('production poll runner/plugin/durable cursor publisher holds feedback then releases the original real Agent once', async () => {
  // Isolate the HTTP preload so the singleton's captured transport cannot call a provider
  // or contaminate any other test. No runner/plugin/DB/Agent method is replaced.
  if (process.env.FICUS_TEST_GITHUB_POLL_CHILD !== '1') {
    const child = Bun.spawn(
      [
        process.execPath,
        'test',
        '--preload',
        './src/test-utils/github-poll-http-preload.ts',
        'src/services/integrations/github/feedback-routing.test.ts',
        '--test-name-pattern',
        'production poll runner',
      ],
      { env: { ...process.env, FICUS_TEST_GITHUB_POLL_CHILD: '1' }, stdout: 'pipe', stderr: 'pipe' }
    )
    try {
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      // Prefix the child's lines: its own bun summary must not read as this file's final summary.
      const prefixed = (text: string) =>
        text
          .trim()
          .split('\n')
          .map((line) => `[poll child] ${line}`)
          .join('\n')
      if (code !== 0) console.error(prefixed(out + err))
      else console.info(prefixed(err.trim().split('\n').slice(-8).join('\n')))
      expect(code).toBe(0)
    } finally {
      child.kill()
      await child.exited
    }
    return
  }
  expect((globalThis as typeof globalThis & { __githubPollHttpFenced?: boolean }).__githubPollHttpFenced).toBe(true)
  const { integrationEventPollingRuntime } = await import('../runtime')
  const { createTestGitHubConnection } = await import('../../../test-utils/github-connection')
  const { integrationEventPollingCursors, integrationEventPollingDispatches } = await import('../../../db')
  const { reconcileFlows } = await import('../../workflows/execution')
  const h = await fixture()
  let connection: Awaited<ReturnType<typeof createTestGitHubConnection>> | undefined
  let transport: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>> | undefined
  const resourceKey = () => `${h.squadId}:${connection!.id}:acme/project#3`
  try {
    // Real watch discovery and plugin resolve the encrypted assigned account; only HTTP is fake.
    h.native.id = 100_000 + Math.floor(Math.random() * 100_000_000)
    h.native.html_url = `https://github.com/acme/project/pull/3#issuecomment-${h.native.id}`
    h.read.mockRestore()
    await db.delete(integrationConnectionAssignments).where(eq(integrationConnectionAssignments.squadId, h.squadId))
    connection = await createTestGitHubConnection({ squadId: h.squadId })
    await h.stream(false)
    let comments: (typeof h.native)[] = []
    let serverDate = 'Fri, 02 Oct 2026 09:59:00 GMT'
    const paths: string[] = []
    transport = spyOn(globalThis, 'fetch').mockImplementation((async (
      input: Parameters<typeof fetch>[0],
      init?: RequestInit
    ) => {
      const path = new URL(String(input)).pathname
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer test-access-${connection!.id}`)
      paths.push(path)
      // The checks watch that decides on this stream's CI notices; without an answer it says nothing.
      if (path === '/graphql') return Response.json({ data: { repository: null } })
      const repo = { id: 10, full_name: 'acme/project' }
      const body =
        path === '/repositories/10' || path === '/repos/acme/project'
          ? repo
          : path === '/repos/acme/project/pulls/3'
            ? {
                id: 20,
                number: 3,
                state: 'open',
                merged: false,
                head: { sha: 'a'.repeat(40) },
                base: { repo },
                user: { id: 9, login: 'parent' },
                title: 'PARENT_SENTINEL',
                body: 'PARENT_BODY_SENTINEL',
              }
            : path === '/repos/acme/project/issues/3'
              ? { id: 20, number: 3, pull_request: {}, title: 'PARENT_SENTINEL' }
              : path === '/repos/acme/project/issues/3/comments'
                ? comments
                : path === `/repos/acme/project/issues/comments/${h.native.id}`
                  ? h.native
                  : path.endsWith('/reviews') || path.endsWith('/comments')
                    ? []
                    : undefined
      if (body === undefined) throw new Error(`Unexpected GitHub HTTP endpoint: ${path}`)
      return Response.json(body, { headers: { date: serverDate } })
    }) as typeof fetch)
    const transportState = globalThis as typeof globalThis & { __githubPollTestHttp?: typeof fetch }
    transportState.__githubPollTestHttp = globalThis.fetch
    const due = async () => {
      await db
        .update(integrationEventPollingCursors)
        .set({ nextPollAt: new Date(0) })
        .where(eq(integrationEventPollingCursors.resourceKey, resourceKey()))
      await integrationEventPollingRuntime.runOnce()
    }
    await integrationEventPollingRuntime.runOnce() // empty baseline, no backfill
    // Five feedback reads, and one read of the pull request's checks: a stream without a flow is told
    // about CI through that watch too.
    expect(paths.filter((path) => path === '/graphql')).toHaveLength(1)
    expect(paths).toHaveLength(6)
    expect((await h.effects()).inbox).toBe(0)
    comments = [h.native]
    serverDate = 'Fri, 02 Oct 2026 10:01:00 GMT'
    await due()
    const revisions = await db
      .select()
      .from(githubFeedbackRevisions)
      .where(eq(githubFeedbackRevisions.squadId, h.squadId))
    expect(revisions).toHaveLength(1)
    expect(revisions[0]!.decision).toBe('pending')
    expect(revisions[0]!.envelope!.body).toBe(`${h.native.html_url}\n\nHELD_SENTINEL`)
    expect((await h.effects()).inbox).toBe(0)
    const [cursor] = await db
      .select()
      .from(integrationEventPollingCursors)
      .where(eq(integrationEventPollingCursors.resourceKey, resourceKey()))
    expect(cursor!.leaseToken).toBeNull()
    expect(cursor!.cursor!.issueComments).toBeDefined()
    await due() // duplicate scan cannot create a second reviewed version
    expect(
      await db.select().from(githubFeedbackRevisions).where(eq(githubFeedbackRevisions.squadId, h.squadId))
    ).toHaveLength(1)
    await h.allow(revisions[0]!.id)
    h.useRealSend()
    await reconcileFlows()
    await reconcileFlows()
    const receipts = await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))
    expect(receipts).toHaveLength(1)
    expect(receipts[0]!.messageId).toBeTruthy()
    expect(receipts[0]!.executionId).toBeTruthy()
    expect(receipts[0]!.acceptedAt).toBeTruthy()
    const [notice] = await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))
    expect(notice!.content).toContain('HELD_SENTINEL')
    expect(notice!.content).not.toContain('PARENT_SENTINEL')
    h.native.body = 'UNAPPROVED_EDIT_SENTINEL'
    h.native.updated_at = '2026-10-02T10:02:00Z'
    serverDate = 'Fri, 02 Oct 2026 10:03:00 GMT'
    await due()
    expect(
      await db.select().from(githubFeedbackRevisions).where(eq(githubFeedbackRevisions.squadId, h.squadId))
    ).toHaveLength(2)
    await reconcileFlows()
    expect(await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))).toHaveLength(1)
    expect(JSON.stringify(await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId)))).not.toContain(
      'UNAPPROVED_EDIT_SENTINEL'
    )
    await h.trust() // future trust must NOT replay the held edit
    await reconcileFlows()
    expect(await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))).toHaveLength(1)
    // Poll edits lack verified editor identity even when the original author is trusted.
    // A genuinely NEW native comment with an unchanged creation clock is unambiguous.
    h.native.id++
    h.native.html_url = `https://github.com/acme/project/pull/3#issuecomment-${h.native.id}`
    h.native.body = 'TRUSTED_FRESH_FEEDBACK'
    h.native.created_at = '2026-10-02T10:04:00Z'
    h.native.updated_at = h.native.created_at
    serverDate = 'Fri, 02 Oct 2026 10:05:00 GMT'
    await due()
    await reconcileFlows()
    const resumed = await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))
    expect(resumed).toHaveLength(2)
    expect(resumed.every((receipt) => receipt.executionId === receipts[0]!.executionId)).toBe(true)
    expect((await h.effects()).agents).toBe(1)
    await due()
    await reconcileFlows()
    expect(await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))).toHaveLength(2)
  } finally {
    delete (globalThis as typeof globalThis & { __githubPollTestHttp?: typeof fetch }).__githubPollTestHttp
    transport?.mockRestore()
    if (connection) {
      // Poll logical-event keys differ from output normalization keys. Delete only dispatches
      // owned by this isolated fixture squad, never all provider dispatch history.
      await db
        .delete(integrationEventPollingDispatches)
        .where(sql`${h.squadId}::uuid = ANY(${integrationEventPollingDispatches.activitySquadIds})`)
      await db
        .delete(integrationEventPollingCursors)
        .where(eq(integrationEventPollingCursors.resourceKey, resourceKey()))
      await db
        .delete(integrationOutputEvents)
        .where(sql`${integrationOutputEvents.authority}->>'connectionId' = ${connection.id}`)
      await connection.dispose()
    }
    await h.close()
  }
}, 120_000)

test('native webhook refinement charges a new full image and exhausted capacity cannot alter the source', async () => {
  const { withGitHubOutputPass, githubOutputPass } = await import('./feedback-pass')
  const { reserveOutputBody } = await import('./feedback-pass-read')
  const h = await fixture()
  try {
    const native = githubOutputAdapter.normalize({
      type: 'dependabot_alert',
      githubObservation: { kind: 'webhook' },
      payload: {
        action: 'created',
        repository: { id: 10, full_name: 'acme/project' },
        alert: {
          number: 7,
          state: 'open',
          updated_at: '2026-10-02T10:00:00Z',
          dependency: { package: { name: 'widget', ecosystem: 'npm' } },
          security_advisory: { ghsa_id: 'GHSA-abcd-efgh-ijkl', severity: 'high' },
        },
      },
    })[0]!
    const observed = { ...native, data: { ...native.data, action: 'observed' } }
    let sourceId = ''
    await withGitHubOutputPass(async () => {
      sourceId = (await recordIntegrationOutput('github', observed, h.authority)).id
      while (reserveOutputBody()) {
        /* No capacity for a changed immutable source image. */
      }
      const mutations: string[] = []
      setDatabaseQueryObserverForTest((query) => {
        if (query.startsWith('update "integration_output_events"')) mutations.push(query)
      })
      await expect(recordIntegrationOutput('github', native, h.authority)).rejects.toThrow(
        'github_output_pass_exhausted'
      )
      expect(mutations).toEqual([])
    })
    setDatabaseQueryObserverForTest(undefined)
    const [unchanged] = await db.select().from(integrationOutputEvents).where(eq(integrationOutputEvents.id, sourceId))
    expect(unchanged!.fact.data.action).toBe('observed')
    await withGitHubOutputPass(async () => {
      await recordIntegrationOutput('github', observed, h.authority)
      const refined = await recordIntegrationOutput('github', native, h.authority)
      expect(refined.id).toBe(sourceId)
      expect(refined.fact.data.action).toBe('created')
      expect(githubOutputPass()!.bodyRows).toBe(2)
      expect(githubOutputPass()!.work).toBe(2)
    })
    expect(h.read.mock.calls).toHaveLength(0) // recording is not a polling or native-discovery path
  } finally {
    setDatabaseQueryObserverForTest(undefined)
    await db.delete(integrationOutputEvents).where(sql`${integrationOutputEvents.authority}->>'squadId' = ${h.squadId}`)
    await h.close()
  }
})

async function grantSquadUpdate(squadId: string, userId: string) {
  const roleId = crypto.randomUUID()
  await db.insert(roles).values({ id: roleId, slug: roleId, name: roleId, permissions: ['squads:update'] })
  await db.insert(roleAssignments).values({ subjectType: 'user', subjectId: userId, roleId, scope: 'squad', squadId })
  return async () => {
    await db.delete(roleAssignments).where(eq(roleAssignments.roleId, roleId))
    await db.delete(roles).where(eq(roles.id, roleId))
  }
}
const filterOf = async (squadId: string) =>
  (await db.select({ enabled: squads.githubAuthorFilter }).from(squads).where(eq(squads.id, squadId)))[0]!.enabled

test('author filter OFF routes an untrusted comment unchanged: freshness bookkeeping only, no hold or provider witness', async () => {
  const h = await fixture()
  try {
    expect(await filterOf(h.squadId)).toBe(true) // squads created after rollout default ON
    await db.update(squads).set({ githubAuthorFilter: false }).where(eq(squads.id, h.squadId))
    const eventId = await publishIntegrationOutput('github', h.fact(), h.authority)
    const messages = await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))
    expect(messages).toHaveLength(1)
    expect(messages[0]!.metadata).toMatchObject({ source: 'integration-notification', integrationEventId: eventId })
    expect(messages[0]!.content).toContain('HELD_SENTINEL')
    const observations = await db
      .select()
      .from(githubFeedbackRevisions)
      .where(eq(githubFeedbackRevisions.squadId, h.squadId))
    expect(observations).toHaveLength(1)
    expect(observations[0]).toMatchObject({
      decision: 'historical',
      releaseState: 'retained',
      reason: 'filter_disabled',
    })
    expect(await db.select().from(githubOutputProofs).where(eq(githubOutputProofs.sourceEventId, eventId!))).toEqual([])
    expect(h.read).not.toHaveBeenCalled()
    // Webhook/poll duplicates and retries stay single-delivery.
    expect(await publishIntegrationOutput('github', h.fact(), h.authority)).toBe(eventId)
    await reconcileUnmatchedOutputs()
    expect(await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))).toHaveLength(1)
    // Connection authority is still exact when the filter is off.
    await db
      .update(integrationConnections)
      .set({ materialRevision: crypto.randomUUID() })
      .where(eq(integrationConnections.id, h.authority.connectionId))
    expect(await isCurrentIntegrationNotification(db, h.managerId, messages[0]!.id)).toBe(false)
  } finally {
    await h.close()
  }
})

test('only an enabled human with squads:update can switch the author filter; agents and generic updates cannot', async () => {
  const h = await fixture()
  const revoke = { run: async () => {} }
  try {
    const refused: Array<Parameters<typeof setGitHubAuthorFilter>[0]> = [
      { type: 'agent', agentId: h.managerId, squadId: h.squadId, userId: h.userId },
      { type: 'system', systemTokenId: crypto.randomUUID(), name: 'admin', scopes: ['*'] },
      { type: 'legacy' },
      undefined,
      { type: 'user', userId: h.userId }, // human without squads:update in this squad
    ]
    for (const identity of refused)
      await expect(setGitHubAuthorFilter(identity, h.squadId, false)).rejects.toMatchObject({ status: 403 })
    await expect(Squad.update(h.squadId, { githubAuthorFilter: false } as never)).rejects.toThrow(
      'Reserved GitHub author filter'
    )
    expect(await filterOf(h.squadId)).toBe(true)
    revoke.run = await grantSquadUpdate(h.squadId, h.userId)
    expect(await setGitHubAuthorFilter({ type: 'user', userId: h.userId }, h.squadId, false)).toEqual({
      enabled: false,
      released: 0,
    })
    expect(await filterOf(h.squadId)).toBe(false)
    const audit = await db.select().from(integrationAuditEvents).where(eq(integrationAuditEvents.targetId, h.squadId))
    const filterAudit = audit.filter((row) => row.action.startsWith('github.author_filter.'))
    expect(filterAudit.filter((row) => row.outcome === 'denied')).toHaveLength(refused.length)
    expect(filterAudit.filter((row) => row.outcome === 'allowed').map((row) => row.actorKey)).toEqual([
      `user:${h.userId}`,
    ])
  } finally {
    await revoke.run()
    await h.close()
  }
})

test('turning the filter OFF releases held events once through normal routing; turning it ON never re-holds them', async () => {
  const { reconcileFlows } = await import('../../workflows/execution')
  const h = await fixture()
  h.useRealSend()
  const revoke = await grantSquadUpdate(h.squadId, h.userId)
  try {
    const eventId = await publishIntegrationOutput('github', h.fact(), h.authority)
    expect((await h.effects()).inbox).toBe(0)
    const human = { type: 'user' as const, userId: h.userId }
    expect(await setGitHubAuthorFilter(human, h.squadId, false)).toEqual({ enabled: false, released: 1 })
    const [released] = await db
      .select()
      .from(githubFeedbackRevisions)
      .where(eq(githubFeedbackRevisions.squadId, h.squadId))
    expect(released).toMatchObject({ decision: 'allow_once', reason: 'filter_disabled', decidedByUserId: h.userId })
    await reconcileFlows()
    await reconcileFlows()
    const receipts = await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))
    expect(receipts).toHaveLength(1)
    const notices = await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))
    expect(notices).toHaveLength(1)
    expect(notices[0]!.content).toContain('HELD_SENTINEL')
    expect(notices[0]!.metadata?.integrationEventId).not.toBe(eventId) // the reviewed canonical event
    expect(await setGitHubAuthorFilter(human, h.squadId, true)).toEqual({ enabled: true, released: 0 })
    expect(await publishIntegrationOutput('github', h.fact(), h.authority)).toBe(eventId)
    await reconcileFlows()
    expect(await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))).toHaveLength(1)
    const [after] = await db.select().from(githubFeedbackRevisions).where(eq(githubFeedbackRevisions.id, released!.id))
    expect(after!.decision).toBe('allow_once')
  } finally {
    await revoke()
    await h.close()
  }
})

test('approved held feedback reaches the CURRENT manager when ownership changed while it was held', async () => {
  const { reconcileFlows } = await import('../../workflows/execution')
  const h = await fixture()
  h.useRealSend()
  try {
    await publishIntegrationOutput('github', h.fact(), h.authority)
    const [held] = await db.select().from(githubFeedbackRevisions).where(eq(githubFeedbackRevisions.squadId, h.squadId))
    const [old] = await db.select().from(agents).where(eq(agents.id, h.managerId))
    const [replacement] = await db
      .insert(agents)
      .values({ squadId: h.squadId, agentTypeId: old!.agentTypeId, status: 'idle' })
      .returning()
    await db.update(squads).set({ managerAgentId: replacement!.id }).where(eq(squads.id, h.squadId))
    await h.allow(held!.id)
    // Shared root budgets may defer acceptance to a later tick; delivery is still exactly once.
    for (let tick = 0; tick < 3; tick++) await reconcileFlows()
    expect(await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))).toHaveLength(0)
    expect(await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))).toHaveLength(0)
    const [notice] = await db.select().from(inbox).where(eq(inbox.recipientId, replacement!.id))
    expect(notice!.content).toContain('HELD_SENTINEL')
    const receipts = await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, replacement!.id))
    expect(receipts).toHaveLength(1)
    // Settled now, or on the next release attempt from the durable receipt; never terminal/dropped.
    const [after] = await db.select().from(githubFeedbackRevisions).where(eq(githubFeedbackRevisions.id, held!.id))
    expect(['delivered', 'retained']).toContain(after!.releaseState)
  } finally {
    await h.close()
  }
})

for (const first of ['off', 'on'] as const)
  test(`switching the filter ${first === 'off' ? 'ON after OFF' : 'OFF after ON'} never delivers one observation twice`, async () => {
    const h = await fixture()
    try {
      if (first === 'off') await db.update(squads).set({ githubAuthorFilter: false }).where(eq(squads.id, h.squadId))
      else await h.trust()
      const eventId = await publishIntegrationOutput('github', h.fact(), h.authority)
      expect(await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))).toHaveLength(1)
      await db
        .update(squads)
        .set({ githubAuthorFilter: first === 'on' ? false : true })
        .where(eq(squads.id, h.squadId))
      const again = await publishIntegrationOutput('github', h.fact(), h.authority)
      // OFF-first returns the same raw observation; ON-first resolves to its reviewed canonical event.
      if (first === 'off') expect(again).toBe(eventId)
      await reconcileUnmatchedOutputs()
      expect(await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))).toHaveLength(1)
      if (first === 'off') {
        const history = await db
          .select()
          .from(githubFeedbackRevisions)
          .where(eq(githubFeedbackRevisions.squadId, h.squadId))
        expect(history).toHaveLength(1)
        expect(history[0]!.decision).toBe('historical') // bookkeeping never turns into an approval
      }
    } finally {
      await h.close()
    }
  })

test('a human deny stays final when the filter is later turned OFF', async () => {
  const { reconcileFlows } = await import('../../workflows/execution')
  const { moderateGitHubFeedback } = await import('./feedback-moderation')
  const h = await fixture()
  const revoke = await grantSquadUpdate(h.squadId, h.userId)
  try {
    await publishIntegrationOutput('github', h.fact(), h.authority)
    const [held] = await db.select().from(githubFeedbackRevisions).where(eq(githubFeedbackRevisions.squadId, h.squadId))
    const human = { type: 'user' as const, userId: h.userId }
    await moderateGitHubFeedback(human, h.squadId, {
      requestId: crypto.randomUUID(),
      action: 'deny',
      selections: [{ revisionId: held!.id, contentHash: held!.contentHash, decisionVersion: held!.decisionVersion }],
    })
    expect(await setGitHubAuthorFilter(human, h.squadId, false)).toEqual({ enabled: false, released: 0 })
    await publishIntegrationOutput('github', h.fact(), h.authority)
    await reconcileUnmatchedOutputs()
    await reconcileFlows()
    expect((await h.effects()).inbox).toBe(0)
    const [after] = await db.select().from(githubFeedbackRevisions).where(eq(githubFeedbackRevisions.id, held!.id))
    expect(after!.decision).toBe('deny')
  } finally {
    await revoke()
    await h.close()
  }
})

// Assignments, review requests and labels are authored by the verified webhook actor. Their
// delivery is a fixed factual projection: no parent title/body, whoever wrote the PR or issue.
describe('trusted actor actions with the author filter ON (default squad rules)', () => {
  const trustedActor = { id: 2, login: 'author', type: 'User' }
  const outsider = { id: 5, login: 'outsider', type: 'User' }
  const parentAuthor = { id: 7, login: 'drive-by', type: 'User' }
  const pr = {
    id: 20,
    number: 3,
    title: 'UNTRUSTED_TITLE_SENTINEL',
    body: 'UNTRUSTED_BODY_SENTINEL',
    user: parentAuthor,
    state: 'open',
    html_url: 'https://github.com/acme/project/pull/3',
    updated_at: '2026-10-02T11:00:00Z',
    head: { sha: 'a'.repeat(40), ref: 'feature' },
    base: { ref: 'main', repo: { full_name: 'acme/project' } },
  }
  const issue = {
    id: 40,
    number: 4,
    title: 'UNTRUSTED_TITLE_SENTINEL',
    body: 'UNTRUSTED_BODY_SENTINEL',
    user: parentAuthor,
    state: 'open',
    html_url: 'https://github.com/acme/project/issues/4',
    updated_at: '2026-10-02T11:00:00Z',
  }
  const reviewRequested = (sender: object, observation: 'webhook' | 'poll' = 'webhook') =>
    githubOutputAdapter.normalize({
      type: 'pull_request',
      githubObservation:
        observation === 'webhook' ? { kind: 'webhook', deliveryId: crypto.randomUUID() } : { kind: 'poll' },
      payload: {
        action: 'review_requested',
        repository: { id: 10, full_name: 'acme/project' },
        pull_request: pr,
        requested_reviewer: { id: 99, login: 'ficus-bot', type: 'User' },
        sender,
      },
    })[0]!
  const assigned = (sender: object, observation: 'webhook' | 'poll' = 'webhook') =>
    githubOutputAdapter.normalize({
      type: 'issues',
      githubObservation:
        observation === 'webhook' ? { kind: 'webhook', deliveryId: crypto.randomUUID() } : { kind: 'poll' },
      payload: {
        action: 'assigned',
        repository: { id: 10, full_name: 'acme/project' },
        issue,
        assignee: { id: 99, login: 'ficus-bot', type: 'User' },
        sender,
      },
    })[0]!

  async function defaultRulesFixture() {
    const h = await fixture()
    // No stored GitHub rules: the squad gets the built-in defaults (assigned -> manager,
    // review_requested -> start-workstream), scoped to its routed repository.
    const [manager] = await db.select().from(agents).where(eq(agents.id, h.managerId))
    const workflow = createBlankWorkflow()
    workflow.participants.worker!.agentTypeId = manager!.agentTypeId
    await db
      .update(squads)
      .set({ metadata: { github: [{ repo: 'acme/project' }], workflow: { kind: 'inline', definition: workflow } } })
      .where(eq(squads.id, h.squadId))
    await db
      .update(integrationConnections)
      .set({ configuration: { login: 'ficus-bot' } })
      .where(eq(integrationConnections.id, h.authority.connectionId))
    h.read.mockImplementation(
      async <T>(path: string): Promise<T | null> =>
        (path === '/repositories/10'
          ? { id: 10, full_name: 'acme/project' }
          : path === '/repos/acme/project/pulls/3'
            ? pr
            : path === '/repos/acme/project/issues/4'
              ? issue
              : null) as T | null
    )
    return h
  }
  const revisions = (squadId: string) =>
    db.select().from(githubFeedbackRevisions).where(eq(githubFeedbackRevisions.squadId, squadId))
  const sentinelFree = async (squadId: string, managerId: string) => {
    const messages = await db.select().from(inbox).where(eq(inbox.recipientId, managerId))
    const streams = await db.select().from(workStreams).where(eq(workStreams.squadId, squadId))
    expect(JSON.stringify([messages, streams])).not.toContain('SENTINEL')
  }

  test('PR-author manager routing agrees with preview but never bypasses actor admission', async () => {
    const { effectiveSquadEventRules, previewSquadEventRules } = await import('@ficus/shared')
    const h = await defaultRulesFixture()
    const originalAuthor = pr.user
    const originalTime = pr.updated_at
    try {
      await h.trust()
      pr.user = { id: 99, login: 'Dependabot[bot]', type: 'Bot' }
      const [squad] = await db.select().from(squads).where(eq(squads.id, h.squadId))
      const metadata = {
        ...(squad!.metadata as object),
        integrationRules: {
          github: [
            {
              id: 'dependabot-review',
              enabled: true,
              source: { integration: 'github', output: 'pull_request.review_requested', version: 1 },
              filters: { audience: 'connected-account', squadRouting: true },
              predicates: [{ field: 'pullRequest.author', op: 'eq', value: 'dependabot[bot]' }],
              action: { type: 'notify-manager' },
            },
            ...effectiveSquadEventRules(squad!.metadata, 'github'),
          ],
        },
      }
      await db.update(squads).set({ metadata }).where(eq(squads.id, h.squadId))
      const before = await h.effects()
      // The PR matches, but the untrusted sender still prevents delivery.
      const held = reviewRequested(outsider)
      expect(previewSquadEventRules(metadata, 'github', held, 'ficus-bot').selectedRuleId).toBe('dependabot-review')
      await publishIntegrationOutput('github', held, h.authority)
      expect(await h.effects()).toEqual(before)
      expect((await revisions(h.squadId))[0]).toMatchObject({ decision: 'pending', releaseState: 'held' })

      pr.updated_at = '2026-10-02T12:00:00Z'
      const admitted = reviewRequested(trustedActor)
      expect(previewSquadEventRules(metadata, 'github', admitted, 'ficus-bot').action).toBe('notify-manager')
      await publishIntegrationOutput('github', admitted, h.authority)
      const after = await h.effects()
      expect(after.inbox).toBe(before.inbox + 1)
      expect(after.streams).toBe(before.streams)
      const automatic = (await revisions(h.squadId)).find((row) => row.decision === 'automatic')!
      expect(automatic.author).toMatchObject({ accountId: '2', accountType: 'User' })
      expect(automatic.envelope!.data.pullRequest).toMatchObject({ author: 'Dependabot[bot]', authorType: 'Bot' })
      await sentinelFree(h.squadId, h.managerId)
    } finally {
      pr.user = originalAuthor
      pr.updated_at = originalTime
      await h.close()
    }
  })

  test('a trusted review request starts the default work stream without any untrusted PR prose', async () => {
    const h = await defaultRulesFixture()
    try {
      expect((await db.select().from(squads).where(eq(squads.id, h.squadId)))[0]!.githubAuthorFilter).toBe(true)
      await h.trust()
      const before = await h.effects()
      await publishIntegrationOutput('github', reviewRequested(trustedActor), h.authority)
      const after = await h.effects()
      expect(after.streams).toBe(before.streams + 1)
      expect(after.triggers).toBe(before.triggers + 1)
      const [revision] = await revisions(h.squadId)
      expect(revision).toMatchObject({ decision: 'automatic', reason: 'trusted_author', attribution: 'creation' })
      expect(revision!.author).toMatchObject({ accountId: '2' })
      const [stream] = await db.select().from(workStreams).where(eq(workStreams.squadId, h.squadId))
      expect(stream!.description).toContain('Requested reviewer: @ficus-bot')
      expect(stream!.description).toContain('https://github.com/acme/project/pull/3')
      await sentinelFree(h.squadId, h.managerId)
    } finally {
      await h.close()
    }
  })

  test('terminal review re-requests keep the author filter and notify the manager only once', async () => {
    const h = await defaultRulesFixture()
    const originalTime = pr.updated_at
    try {
      await h.trust()
      await publishIntegrationOutput('github', reviewRequested(trustedActor), h.authority)
      const [stream] = await db.select().from(workStreams).where(eq(workStreams.squadId, h.squadId))
      expect(stream).toBeDefined()
      await db.update(workStreams).set({ status: 'done' }).where(eq(workStreams.id, stream!.id))
      const before = await h.effects()
      await publishIntegrationOutput('github', reviewRequested(trustedActor), h.authority)
      expect((await h.effects()).inbox).toBe(before.inbox)
      pr.updated_at = '2026-10-02T12:00:00Z'
      await publishIntegrationOutput('github', reviewRequested(trustedActor), h.authority)
      expect((await h.effects()).inbox).toBe(before.inbox + 1)
      expect((await h.effects()).streams).toBe(before.streams)
      await publishIntegrationOutput('github', reviewRequested(trustedActor), h.authority)
      expect((await h.effects()).inbox).toBe(before.inbox + 1)
      await sentinelFree(h.squadId, h.managerId)
      pr.updated_at = '2026-10-02T13:00:00Z'
      await publishIntegrationOutput('github', reviewRequested(outsider), h.authority)
      expect((await h.effects()).inbox).toBe(before.inbox + 1)
      expect((await revisions(h.squadId)).some((row) => row.releaseState === 'held')).toBe(true)
    } finally {
      pr.updated_at = originalTime
      await h.close()
    }
  })

  test('a trusted assignment notifies the manager through the default rule', async () => {
    const h = await defaultRulesFixture()
    try {
      await h.trust()
      const before = await h.effects()
      await publishIntegrationOutput('github', assigned(trustedActor), h.authority)
      const after = await h.effects()
      expect(after.inbox).toBe(before.inbox + 1)
      expect(after.streams).toBe(before.streams)
      const [message] = await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))
      expect(message!.content).toContain('Assignee: @ficus-bot')
      await sentinelFree(h.squadId, h.managerId)
      // A redelivered webhook is the same reviewed action: no second notice.
      const replay = assigned(trustedActor)
      await publishIntegrationOutput('github', replay, h.authority)
      await reconcileUnmatchedOutputs()
      expect((await h.effects()).inbox).toBe(after.inbox)
    } finally {
      await h.close()
    }
  })

  test('an untrusted actor is held with zero effects, even on a trusted squad member’s issue', async () => {
    const h = await defaultRulesFixture()
    try {
      await h.trust()
      const before = await h.effects()
      await publishIntegrationOutput('github', assigned(outsider), h.authority)
      await publishIntegrationOutput('github', reviewRequested(outsider), h.authority)
      await reconcileUnmatchedOutputs()
      expect(await h.effects()).toEqual(before)
      const held = await revisions(h.squadId)
      expect(held).toHaveLength(2)
      for (const revision of held)
        expect(revision).toMatchObject({ decision: 'pending', reason: 'untrusted_author', releaseState: 'held' })
      // What a moderator approves is the factual projection, not the parent title/body.
      expect(JSON.stringify(held.map((revision) => revision.envelope))).not.toContain('SENTINEL')
    } finally {
      await h.close()
    }
  })

  test('rule predicates still match source fields the projection omits, such as issue.title', async () => {
    const h = await defaultRulesFixture()
    try {
      await h.trust()
      const rule = (title: string) => ({
        id: 'by-title',
        enabled: true,
        source: { integration: 'github', output: 'issue.assigned', version: 1 },
        filters: { audience: 'connected-account' },
        predicates: [{ field: 'issue.title', op: 'eq', value: title }],
        action: { type: 'notify-manager' },
      })
      const [squad] = await db.select().from(squads).where(eq(squads.id, h.squadId))
      const setRule = (title: string) =>
        db
          .update(squads)
          .set({ metadata: { ...(squad!.metadata as object), integrationRules: { github: [rule(title)] } } })
          .where(eq(squads.id, h.squadId))
      await setRule('some other title')
      const before = await h.effects()
      await publishIntegrationOutput('github', assigned(trustedActor), h.authority)
      expect((await h.effects()).inbox).toBe(before.inbox)
      await setRule('UNTRUSTED_TITLE_SENTINEL')
      issue.updated_at = '2026-10-02T11:05:00Z'
      try {
        await publishIntegrationOutput('github', assigned(trustedActor), h.authority)
      } finally {
        issue.updated_at = '2026-10-02T11:00:00Z'
      }
      expect((await h.effects()).inbox).toBe(before.inbox + 1)
      await sentinelFree(h.squadId, h.managerId)
    } finally {
      await h.close()
    }
  })

  test('a polled assignment has no verified actor and stays held for review', async () => {
    const h = await defaultRulesFixture()
    try {
      await h.trust()
      const before = await h.effects()
      await publishIntegrationOutput('github', assigned(trustedActor, 'poll'), h.authority)
      expect(await h.effects()).toEqual(before)
      const [revision] = await revisions(h.squadId)
      expect(revision).toMatchObject({ decision: 'pending', reason: 'unknown_editor' })
    } finally {
      await h.close()
    }
  })

  test('approving a held action delivers only the factual projection', async () => {
    const h = await defaultRulesFixture()
    try {
      const before = await h.effects()
      await publishIntegrationOutput('github', assigned(outsider), h.authority)
      const [revision] = await revisions(h.squadId)
      await h.allow(revision!.id)
      await (await import('../../workflows/execution')).reconcileFlows()
      const after = await h.effects()
      expect(after.inbox).toBe(before.inbox + 1)
      await sentinelFree(h.squadId, h.managerId)
    } finally {
      await h.close()
    }
  })

  // ── Parent text: the parent's title and description ride along only when ITS author is trusted ──
  const trustedIssue = {
    ...issue,
    title: 'PARENT_TITLE_TEXT',
    body: 'PARENT_BODY_TEXT',
    created_at: '2026-10-02T11:00:00Z',
  }
  // The default rule notifies the manager of assignments to the connected account; distinct times
  // make distinct assignment actions on the same issue.
  const at = (minute: number) => {
    const time = `2026-10-02T11:${String(minute).padStart(2, '0')}:00Z`
    return { created_at: time, updated_at: time }
  }
  const assignedTo = (
    login: string,
    sender: object = trustedActor,
    overrides: Record<string, unknown> = {},
    observation: 'webhook' | 'poll' = 'webhook'
  ) =>
    githubOutputAdapter.normalize({
      type: 'issues',
      githubObservation:
        observation === 'webhook' ? { kind: 'webhook', deliveryId: crypto.randomUUID() } : { kind: 'poll' },
      payload: {
        action: 'assigned',
        repository: { id: 10, full_name: 'acme/project' },
        issue: { ...trustedIssue, ...overrides },
        assignee: { id: 99, login, type: 'User' },
        sender,
      },
    })[0]!
  const trustParentAuthor = (squadId: string, userId: string) =>
    db
      .insert(githubTrustedAuthors)
      .values({ squadId, accountId: '7', login: 'drive-by', accountType: 'User', addedByUserId: userId })
  const managerMessages = (managerId: string) =>
    db.select().from(inbox).where(eq(inbox.recipientId, managerId)).orderBy(inbox.createdAt)

  test('a trusted parent author (linked identity) has the current title and description included', async () => {
    const h = await defaultRulesFixture()
    const linkedUser = crypto.randomUUID()
    await db.insert(users).values({ id: linkedUser, email: `${linkedUser}@routing.test` })
    const { githubPersonalIdentities } = await import('../../../db')
    await db.insert(githubPersonalIdentities).values({ userId: linkedUser, accountId: '7', login: 'drive-by' })
    const revoke = await grantSquadUpdate(h.squadId, linkedUser)
    try {
      await h.trust()
      const fact = assignedTo('ficus-bot')
      await publishIntegrationOutput('github', fact, h.authority)
      const [message] = await managerMessages(h.managerId)
      expect(message!.content).toContain('Assignee: @ficus-bot')
      expect(message!.content).toContain('written by @drive-by:\n\nPARENT_TITLE_TEXT\n\nPARENT_BODY_TEXT')
      const [revision] = await revisions(h.squadId)
      expect(revision).toMatchObject({ decision: 'automatic', reason: 'trusted_author' })
      // The approval-bound hash is the parent-text variant's, covering the title and body.
      expect(revision!.contentHash).toBe(fact.github!.content!.parentText!.contentHash)
      expect(revision!.envelope!.data.parentContent).toMatchObject({
        author: { accountId: '7' },
        title: 'PARENT_TITLE_TEXT',
        body: 'PARENT_BODY_TEXT',
      })
      // The same live check as comment authors: without squads:update the link grants nothing.
      await revoke()
      await publishIntegrationOutput('github', assignedTo('ficus-bot', trustedActor, at(1)), h.authority)
      const messages = await managerMessages(h.managerId)
      expect(messages).toHaveLength(2)
      expect(messages[1]!.content).toContain('Assignee: @ficus-bot')
      expect(messages[1]!.content).not.toContain('PARENT_')
    } finally {
      await revoke()
      await h.close()
      await db.delete(users).where(eq(users.id, linkedUser))
    }
  })

  test('an untrusted, missing or unverifiable parent author ID gives the factual message only', async () => {
    const h = await defaultRulesFixture()
    try {
      await h.trust()
      // Trusted by LOGIN only: a different numeric ID with the same login is not the trusted author.
      await db
        .insert(githubTrustedAuthors)
        .values({ squadId: h.squadId, accountId: '8', login: 'drive-by', accountType: 'User', addedByUserId: h.userId })
      await publishIntegrationOutput('github', assignedTo('ficus-bot'), h.authority)
      await publishIntegrationOutput(
        'github',
        assignedTo('ficus-bot', trustedActor, { ...at(1), user: { login: 'drive-by' } }),
        h.authority
      )
      await publishIntegrationOutput(
        'github',
        assignedTo('ficus-bot', trustedActor, { ...at(2), user: { id: '7', login: 'drive-by', type: 'User' } }),
        h.authority
      )
      const messages = await managerMessages(h.managerId)
      expect(messages).toHaveLength(3)
      for (const message of messages) expect(message.content).not.toContain('PARENT_')
      for (const revision of await revisions(h.squadId)) {
        expect(revision.decision).toBe('automatic')
        expect(revision.envelope!.data.parentContent).toBeUndefined()
      }
    } finally {
      await h.close()
    }
  })

  test('text that may have been edited since creation is included only when a captured creation by its author proves it', async () => {
    const h = await defaultRulesFixture()
    try {
      await h.trust()
      await trustParentAuthor(h.squadId, h.userId)
      const edited = (minute: number) => ({ updated_at: `2026-10-02T12:0${minute}:00Z` })
      // The payload names the creator but not who last edited the text, and its clock moved.
      await publishIntegrationOutput('github', assignedTo('ficus-bot', trustedActor, edited(0)), h.authority)
      // The squad captured the issue's creation, by the same author, with exactly this text.
      const opened = githubOutputAdapter.normalize({
        type: 'issues',
        githubObservation: { kind: 'webhook', deliveryId: crypto.randomUUID() },
        payload: {
          action: 'opened',
          repository: { id: 10, full_name: 'acme/project' },
          issue: trustedIssue,
          sender: parentAuthor,
        },
      })[0]!
      const source = await recordIntegrationOutput('github', opened, h.authority)
      const creation = await captureGitHubFeedback(source.id, {
        authorizeSource: async () => true,
        decideFresh: (await import('./feedback-trust')).isTrustedGitHubFeedbackContent,
      })
      expect(creation.revision).toMatchObject({ decision: 'automatic', attribution: 'creation' })
      await publishIntegrationOutput('github', assignedTo('ficus-bot', trustedActor, edited(1)), h.authority)
      // Someone rewrote the description: it no longer matches what the author wrote.
      await publishIntegrationOutput(
        'github',
        assignedTo('ficus-bot', trustedActor, { ...edited(2), body: 'REWRITTEN_BY_SOMEONE' }),
        h.authority
      )
      const messages = await managerMessages(h.managerId)
      expect(messages.map((message) => message.content.includes('PARENT_BODY_TEXT'))).toEqual([false, true, false])
      expect(JSON.stringify(messages)).not.toContain('REWRITTEN_BY_SOMEONE')
    } finally {
      await h.close()
    }
  })

  test('parent author trust revoked after the notice is queued, before the model reads it, gives the factual message only', async () => {
    const { reconcileFlows } = await import('../../workflows/execution')
    const { isGitHubOutputAdmitted } = await import('./feedback-routing')
    const h = await defaultRulesFixture()
    try {
      await h.trust()
      await trustParentAuthor(h.squadId, h.userId)
      await publishIntegrationOutput('github', assignedTo('ficus-bot'), h.authority)
      const canonical = () =>
        db
          .select()
          .from(integrationOutputEvents)
          .where(sql`${integrationOutputEvents.sourceKey} LIKE 'github-feedback:' || ${h.squadId} || ':%'`)
      const [first] = await canonical()
      // Queued with the parent text, but no agent has accepted it (sendMessage is stubbed here).
      const [queued] = await managerMessages(h.managerId)
      expect(queued!.content).toContain('PARENT_BODY_TEXT')
      expect(queued!.deliveredAt).toBeNull()
      await db
        .delete(githubTrustedAuthors)
        .where(sql`${githubTrustedAuthors.squadId} = ${h.squadId} AND ${githubTrustedAuthors.accountId} = '7'`)
      // Final acceptance refuses the parent text now; the observed revocation replaces it.
      expect(await isGitHubOutputAdmitted(db, first!)).toBe(false)
      expect((await renewal.renewKnownGitHubOutputs([first!.id])).withheld).toEqual([first!.id])
      const rows = await revisions(h.squadId)
      expect(rows.find((row) => row.id === first!.eventKey)).toMatchObject({
        releaseState: 'obsolete',
        reason: 'parent_trust_revoked',
      })
      expect(rows.find((row) => row.id !== first!.eventKey)).toMatchObject({
        decision: 'automatic',
        releaseState: 'ready',
      })
      await reconcileFlows()
      const replacement = (await canonical()).find((event) => event.id !== first!.id)!
      expect(replacement.fact.data.parentContent).toBeUndefined()
      expect(await isGitHubOutputAdmitted(db, first!)).toBe(false)
      const messages = await managerMessages(h.managerId)
      expect(messages).toHaveLength(2)
      expect(messages[1]!.content).toContain('Assignee: @ficus-bot')
      expect(messages[1]!.content).not.toContain('PARENT_')
    } finally {
      await h.close()
    }
  })

  test('parent author trust revoked between capture and acceptance gives the factual message only', async () => {
    const { reconcileFlows } = await import('../../workflows/execution')
    const { captureRelevantGitHubFeedback } = await import('./feedback-admission')
    const { planOutputRouting } = await import('../outputs/routing-plan')
    const h = await defaultRulesFixture()
    try {
      await h.trust()
      await trustParentAuthor(h.squadId, h.userId)
      const fact = assignedTo('ficus-bot')
      const source = await recordIntegrationOutput('github', fact, h.authority)
      const captured = await captureRelevantGitHubFeedback(source, {
        authorizeSource: async () => true,
        routingProvenance: (await planOutputRouting(source, async () => true)).routes,
      })
      expect(captured.revision).toMatchObject({ decision: 'automatic', releaseState: 'ready' })
      expect(captured.revision.contentHash).toBe(fact.github!.content!.parentText!.contentHash)
      // Only the parent text's author loses trust; the actor (id 2) stays trusted.
      await db
        .delete(githubTrustedAuthors)
        .where(sql`${githubTrustedAuthors.squadId} = ${h.squadId} AND ${githubTrustedAuthors.accountId} = '7'`)
      await reconcileFlows()
      await reconcileFlows()
      const rows = await revisions(h.squadId)
      const original = rows.find((row) => row.id === captured.revision.id)!
      expect(original).toMatchObject({
        decision: 'automatic',
        releaseState: 'obsolete',
        reason: 'parent_trust_revoked',
      })
      const replacement = rows.find((row) => row.id !== captured.revision.id)!
      expect(replacement).toMatchObject({ decision: 'automatic', sequence: 2 })
      // Exactly the factual message normalization produced, under its own complete hash.
      expect(replacement.contentHash).toBe(fact.github!.content!.contentHash)
      expect(replacement.envelope).toEqual(fact.github!.content!.delivery)
      const messages = await managerMessages(h.managerId)
      expect(messages).toHaveLength(1)
      expect(messages[0]!.content).toContain('Assignee: @ficus-bot')
      expect(messages[0]!.content).not.toContain('PARENT_')
      // Restored trust and a redelivered webhook replay the factual revision; history is not upgraded.
      await trustParentAuthor(h.squadId, h.userId)
      await publishIntegrationOutput('github', assignedTo('ficus-bot'), h.authority)
      await reconcileFlows()
      expect(await revisions(h.squadId)).toHaveLength(2)
      expect(await managerMessages(h.managerId)).toHaveLength(1)
    } finally {
      await h.close()
    }
  })

  test.each(['webhook', 'poll'] as const)(
    'OFF action parent freshness uses content clocks/sequence, never actor trust (%s)',
    async (observation) => {
      const h = await defaultRulesFixture()
      try {
        await db.update(squads).set({ githubAuthorFilter: false }).where(eq(squads.id, h.squadId))
        const newer = assignedTo('ficus-bot', outsider, { ...at(2), body: 'CURRENT_RAW_PARENT' }, observation)
        await publishIntegrationOutput('github', newer, h.authority)
        const older = assignedTo('ficus-bot', outsider, { ...at(1), body: 'OLD_RAW_PARENT' }, observation)
        const oldId = await publishIntegrationOutput('github', older, h.authority)
        const messages = await managerMessages(h.managerId)
        // These are authentic snapshot clocks, not lifecycle-restated payloads. Both transports
        // withhold the old prose while preserving that separate assignment as immutable facts.
        expect(messages).toHaveLength(2)
        expect(messages[0]!.content).toContain(newer.body)
        expect(messages[0]!.content).not.toContain('OLD_RAW_PARENT')
        expect(messages[1]!.content).toContain('Assignee: @ficus-bot')
        expect(messages[1]!.content).not.toContain('OLD_RAW_PARENT')
        const audit = await revisions(h.squadId)
        expect(
          audit.some((row) => row.releaseState === 'obsolete' && row.envelope!.body!.includes('OLD_RAW_PARENT'))
        ).toBe(true)
        expect(audit.every((row) => row.decision === 'historical')).toBe(true)
        const [old] = await db.select().from(integrationOutputEvents).where(eq(integrationOutputEvents.id, oldId!))
        expect(old!.matchedAt).not.toBeNull()
        expect(old!.lastErrorCode).toBe('github_factual_parent_obsolete')
        expect(older.github!.rawParent!.providerVersion).toBe('2026-10-02T11:01:00.000Z')
        expect(older.github!.rawParent!.objectKind).toBe('issue')
        if (observation === 'poll') expect(older.github!.content!.parentText).toBeUndefined()
      } finally {
        await h.close()
      }
    }
  )

  test('OFF recovery finishes a partially recorded raw action instead of hiding it from unmatched reconciliation', async () => {
    const h = await defaultRulesFixture()
    try {
      await db.update(squads).set({ githubAuthorFilter: false }).where(eq(squads.id, h.squadId))
      const fact = assignedTo('ficus-bot', outsider)
      const event = await recordIntegrationOutput('github', fact, h.authority)
      await captureGitHubFeedback(event.id, { unfiltered: 'content', authorizeSource: async () => true })
      expect(await managerMessages(h.managerId)).toHaveLength(0)
      await reconcileUnmatchedOutputs()
      expect(await managerMessages(h.managerId)).toHaveLength(1)
      expect(await revisions(h.squadId)).toHaveLength(2)
    } finally {
      await h.close()
    }
  })

  test('a held action carries the trusted author’s text into review, bound to that exact hash', async () => {
    const { reconcileFlows } = await import('../../workflows/execution')
    const { moderateGitHubFeedback } = await import('./feedback-moderation')
    const { getGitHubFeedbackDetail } = await import('./feedback-review')
    const h = await defaultRulesFixture()
    const roleId = crypto.randomUUID()
    try {
      await trustParentAuthor(h.squadId, h.userId)
      await db
        .insert(roles)
        .values({ id: roleId, slug: roleId, name: roleId, permissions: ['squads:read', 'squads:update'] })
      await db
        .insert(roleAssignments)
        .values({ subjectType: 'user', subjectId: h.userId, roleId, scope: 'squad', squadId: h.squadId })
      const fact = assignedTo('ficus-bot', outsider)
      await publishIntegrationOutput('github', fact, h.authority)
      expect(await managerMessages(h.managerId)).toHaveLength(0)
      const [held] = await revisions(h.squadId)
      expect(held).toMatchObject({ decision: 'pending', reason: 'untrusted_author' })
      expect(held!.contentHash).toBe(fact.github!.content!.parentText!.contentHash)
      const human = { type: 'user' as const, userId: h.userId }
      // The reviewer sees the whole message, parent text included, as plain text.
      const detail = await getGitHubFeedbackDetail(human, h.squadId, held!.id)
      expect(detail.content!.body).toContain('Assignee: @ficus-bot')
      expect(detail.content!.body).toContain('PARENT_TITLE_TEXT\n\nPARENT_BODY_TEXT')
      expect(detail.content!.deliveryText).toBe(held!.envelope!.body)
      // An approval for the factual hash is not an approval of the text that would be delivered.
      await expect(
        moderateGitHubFeedback(human, h.squadId, {
          requestId: crypto.randomUUID(),
          action: 'allow_once',
          selections: [
            {
              revisionId: held!.id,
              contentHash: fact.github!.content!.contentHash,
              decisionVersion: held!.decisionVersion,
            },
          ],
        })
      ).rejects.toThrow('moderation_selection_conflict')
      await moderateGitHubFeedback(human, h.squadId, {
        requestId: crypto.randomUUID(),
        action: 'allow_once',
        selections: [{ revisionId: held!.id, contentHash: held!.contentHash, decisionVersion: held!.decisionVersion }],
      })
      await reconcileFlows()
      const [message] = await managerMessages(h.managerId)
      expect(message!.content).toContain('PARENT_BODY_TEXT')
    } finally {
      await db.delete(roleAssignments).where(eq(roleAssignments.roleId, roleId))
      await db.delete(roles).where(eq(roles.id, roleId))
      await h.close()
    }
  })

  test('title and description edits stay held even when the author and editor are trusted', async () => {
    const h = await defaultRulesFixture()
    try {
      await h.trust()
      const before = await h.effects()
      const edit = githubOutputAdapter.normalize({
        type: 'issues',
        githubObservation: { kind: 'webhook', deliveryId: crypto.randomUUID() },
        payload: {
          action: 'edited',
          repository: { id: 10, full_name: 'acme/project' },
          issue: { ...trustedIssue, user: trustedActor },
          changes: { body: { from: 'old' } },
          sender: trustedActor,
        },
      })[0]!
      expect(edit.github!.content).toMatchObject({ objectKind: 'issue', attribution: 'unknown' })
      expect(edit.github!.content!.parentText).toBeUndefined()
      await captureGitHubFeedback((await recordIntegrationOutput('github', edit, h.authority)).id, {
        authorizeSource: async () => true,
        decideFresh: (await import('./feedback-trust')).isTrustedGitHubFeedbackContent,
        decideParent: (await import('./feedback-parent')).isGitHubParentTextAdmissible,
      })
      const [held] = await revisions(h.squadId)
      expect(held).toMatchObject({ decision: 'pending', reason: 'unknown_editor', releaseState: 'held' })
      expect(await h.effects()).toEqual(before)
    } finally {
      await h.close()
    }
  })
})

describe('run read uses stored GitHub proof only', () => {
  async function runApi() {
    const { Hono } = await import('hono')
    const { identityMiddleware } = await import('../../../middleware/identity')
    const { workflowsRouter } = await import('../../../routes/workflows')
    const { createTestAdmin, authHeaders, cleanupTestRbac } = await import('../../../test-utils/rbac')
    const prefix = `run-read-${crypto.randomUUID()}`
    const admin = await createTestAdmin({ prefix, canonicalAdmin: true })
    const app = new Hono().use('*', identityMiddleware).route('/api/workflows', workflowsRouter)
    return {
      get: async (path: string) => {
        const response = await app.request(`/api/workflows${path}`, { headers: authHeaders(admin.token) })
        expect(response.status).toBe(200)
        return response.json()
      },
      close: () => cleanupTestRbac(prefix),
    }
  }

  test('a stale proof is withheld from the run response without renewal or provider calls', async () => {
    const h = await fixture()
    const api = await runApi()
    const renew = spyOn(renewal, 'renewKnownGitHubOutputs')
    try {
      await h.trust()
      const streamId = await h.stream(true)
      const eventId = await publishIntegrationOutput('github', h.fact(), h.authority)
      const fresh = await api.get(`/runs/${streamId}`)
      expect(fresh.integrationDeliveries).toHaveLength(1)
      expect(fresh.integrationDeliveries[0].fact.body).toContain('HELD_SENTINEL')
      await db
        .update(githubOutputProofs)
        .set({ expiresAt: new Date(0) })
        .where(eq(githubOutputProofs.eventId, eventId!))
      h.read.mockClear()
      renew.mockClear()
      const stale = await api.get(`/runs/${streamId}`)
      expect(stale.integrationDeliveries).toEqual([])
      expect(JSON.stringify(stale)).not.toContain('HELD_SENTINEL')
      expect(renew).not.toHaveBeenCalled()
      expect(h.read).not.toHaveBeenCalled()
      // Opting out skips the history entirely; the rest of the run is unchanged.
      const lean = await api.get(`/runs/${streamId}?integrationDeliveries=0`)
      expect(lean).not.toHaveProperty('integrationDeliveries')
      const { integrationDeliveries: _omitted, ...rest } = stale
      expect(lean).toEqual(rest)
      expect(renew).not.toHaveBeenCalled()
      expect(h.read).not.toHaveBeenCalled()
      // Explicit paging still renews known records, which then show again in the run read.
      const page = await api.get(`/runs/${streamId}/integration-deliveries`)
      expect(page.items).toHaveLength(1)
      expect(renew).toHaveBeenCalled()
      expect(h.read).toHaveBeenCalled()
      expect((await api.get(`/runs/${streamId}`)).integrationDeliveries).toHaveLength(1)
    } finally {
      renew.mockRestore()
      await api.close()
      await h.close()
    }
  })

  test('with the author filter OFF, feedback that no longer matches its reviewed envelope stays hidden', async () => {
    const h = await fixture()
    try {
      await h.trust()
      const streamId = await h.stream(true)
      const eventId = await publishIntegrationOutput('github', h.fact(), h.authority)
      await db.update(squads).set({ githubAuthorFilter: false }).where(eq(squads.id, h.squadId))
      expect(await outputDeliveryHistory(streamId)).toHaveLength(1)
      const [event] = await db.select().from(integrationOutputEvents).where(eq(integrationOutputEvents.id, eventId!))
      // Filter-OFF admission does not compare the envelope; the stored-proof read still must.
      await db
        .update(integrationOutputEvents)
        .set({ fact: { ...event!.fact, body: 'TAMPERED_BODY' } })
        .where(eq(integrationOutputEvents.id, eventId!))
      h.read.mockClear()
      expect(JSON.stringify(await outputDeliveryHistory(streamId))).not.toContain('TAMPERED_BODY')
      expect(await outputDeliveryHistory(streamId)).toEqual([])
      expect(h.read).not.toHaveBeenCalled()
    } finally {
      await h.close()
    }
  })
})

test('automatic newer capture refreshes Pending counts and obsolete raw replay settles without materialization', async () => {
  const { eventEmitter } = await import('../../../lib/infra/event-emitter')
  const { prepareGitHubOutputOutcome } = await import('./feedback-routing')
  const h = await fixture()
  let changed = 0
  const unsubscribe = eventEmitter.on('githubFeedback.updated', ({ squadId }) => {
    if (squadId === h.squadId) changed++
  })
  try {
    const oldId = await publishIntegrationOutput('github', h.fact(), h.authority)
    changed = 0
    await h.trust()
    h.native.body = 'Newest content'
    h.native.updated_at = '2026-10-02T10:01:00Z'
    await publishIntegrationOutput('github', h.fact(), h.authority)
    expect(changed).toBeGreaterThan(0)
    const [oldSource] = await db.select().from(integrationOutputEvents).where(eq(integrationOutputEvents.id, oldId))
    expect(await prepareGitHubOutputOutcome(oldSource!)).toEqual({ kind: 'settle', reason: 'github_feedback_obsolete' })
  } finally {
    unsubscribe()
    await h.close()
  }
})

test('turning the author filter OFF never revives obsolete pending audit revisions', async () => {
  const h = await fixture()
  const revoke = await grantSquadUpdate(h.squadId, h.userId)
  try {
    await publishIntegrationOutput('github', h.fact(), h.authority)
    h.native.body = 'Newest held content'
    h.native.updated_at = '2026-10-02T10:01:00Z'
    await publishIntegrationOutput('github', h.fact(), h.authority)
    expect(await setGitHubAuthorFilter({ type: 'user', userId: h.userId }, h.squadId, false)).toEqual({
      enabled: false,
      released: 1,
    })
    const rows = await db.select().from(githubFeedbackRevisions).where(eq(githubFeedbackRevisions.squadId, h.squadId))
    expect(rows.filter((row) => row.releaseState === 'obsolete')).toHaveLength(1)
    expect(rows.filter((row) => row.decision === 'allow_once')).toHaveLength(1)
  } finally {
    await revoke()
    await h.close()
  }
})

test.each([false, true])(
  'freshness is independent of author filtering: delayed raw/captured version leaves audit, never a notification (OFF: %s)',
  async (off) => {
    const h = await fixture()
    try {
      if (off) await db.update(squads).set({ githubAuthorFilter: false }).where(eq(squads.id, h.squadId))
      else await h.trust()
      h.native.body = 'NEWEST_RAW_TEXT'
      h.native.updated_at = '2026-10-02T10:02:00Z'
      const newerFact = h.fact()
      const newerId = await publishIntegrationOutput('github', newerFact, h.authority)
      h.native.body = 'STALE_RAW_SENTINEL'
      h.native.updated_at = '2026-10-02T10:01:00Z'
      const olderId = await publishIntegrationOutput('github', h.fact(), h.authority)
      const notices = await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))
      expect(notices).toHaveLength(1)
      expect(notices[0]!.content).toContain('NEWEST_RAW_TEXT')
      expect(notices[0]!.content).not.toContain('STALE_RAW_SENTINEL')
      const audit = await db
        .select()
        .from(githubFeedbackRevisions)
        .where(eq(githubFeedbackRevisions.squadId, h.squadId))
      expect(audit).toHaveLength(2)
      expect(audit.find((row) => row.envelope!.body!.includes('STALE_RAW_SENTINEL'))).toMatchObject({
        releaseState: 'obsolete',
        ...(off ? { decision: 'historical' } : {}),
      })
      const [old] = await db.select().from(integrationOutputEvents).where(eq(integrationOutputEvents.id, olderId!))
      expect(old!.fact.body).toContain('STALE_RAW_SENTINEL') // raw audit is not rewritten
      h.native.body = 'NEXT_RAW_TEXT'
      h.native.updated_at = '2026-10-02T10:03:00Z'
      const nextId = await publishIntegrationOutput('github', h.fact(), h.authority)
      const after = await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))
      expect(after).toHaveLength(2)
      if (off) {
        const [source] = await db.select().from(integrationOutputEvents).where(eq(integrationOutputEvents.id, newerId!))
        expect(source!.fact).toEqual(newerFact)
        expect(notices[0]!.content).toContain(newerFact.body)
        expect(notices[0]!.metadata?.integrationEventId).toBe(newerId)
        expect(after.find((notice) => notice.metadata?.integrationEventId === nextId)!.content).toContain(h.fact().body)
        expect(audit.every((row) => row.decision === 'historical')).toBe(true)
        expect(h.read).not.toHaveBeenCalled()
      }
    } finally {
      await h.close()
    }
  }
)

test('raw OFF identical-text replay preserves revision and advances the freshness watermark', async () => {
  const h = await fixture()
  try {
    await db.update(squads).set({ githubAuthorFilter: false }).where(eq(squads.id, h.squadId))
    const first = await publishIntegrationOutput('github', h.fact(), h.authority)
    const [original] = await db
      .select()
      .from(githubFeedbackRevisions)
      .where(eq(githubFeedbackRevisions.squadId, h.squadId))
    h.native.updated_at = '2026-10-02T10:03:00Z'
    await publishIntegrationOutput('github', h.fact(), h.authority)
    h.native.body = 'DELAYED_INTERMEDIATE'
    h.native.updated_at = '2026-10-02T10:02:00Z'
    await publishIntegrationOutput('github', h.fact(), h.authority)
    const rows = await db.select().from(githubFeedbackRevisions).where(eq(githubFeedbackRevisions.squadId, h.squadId))
    expect(rows).toHaveLength(2)
    expect(rows.find((r) => r.id === original!.id)!.envelope).toEqual(original!.envelope)
    expect(rows.find((r) => r.id !== original!.id)!.releaseState).toBe('obsolete')
    expect(await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))).toHaveLength(2)
    await expect(recordCanonicalGitHubFeedback(original!.id, first!, async () => true)).rejects.toThrow(
      'feedback_not_admitted'
    )
    expect(h.read).not.toHaveBeenCalled()
  } finally {
    await h.close()
  }
})

test.each([false, true])(
  'cross-mode freshness reconciles the same object without granting trust (OFF first: %s)',
  async (offFirst) => {
    const h = await fixture()
    try {
      await h.trust()
      await db.update(squads).set({ githubAuthorFilter: !offFirst }).where(eq(squads.id, h.squadId))
      h.native.body = 'CURRENT_ACROSS_MODES'
      h.native.updated_at = '2026-10-02T10:02:00Z'
      await publishIntegrationOutput('github', h.fact(), h.authority)
      await db.update(squads).set({ githubAuthorFilter: offFirst }).where(eq(squads.id, h.squadId))
      h.native.body = 'STALE_ACROSS_MODES'
      h.native.updated_at = '2026-10-02T10:01:00Z'
      await publishIntegrationOutput('github', h.fact(), h.authority)
      const notices = await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))
      expect(notices).toHaveLength(1)
      expect(notices[0]!.content).toContain('CURRENT_ACROSS_MODES')
      const rows = await db.select().from(githubFeedbackRevisions).where(eq(githubFeedbackRevisions.squadId, h.squadId))
      expect(rows.find((r) => r.envelope!.body!.includes('STALE_ACROSS_MODES'))!.releaseState).toBe('obsolete')
    } finally {
      await h.close()
    }
  }
)

test('OFF final acceptance rejects a raw snapshot after a newer raw capture wins the authority lock', async () => {
  const { prepareGitHubOutputOutcome, isGitHubOutputAdmitted, lockGitHubOutputAuthority } =
    await import('./feedback-routing')
  const h = await fixture()
  try {
    await db.update(squads).set({ githubAuthorFilter: false }).where(eq(squads.id, h.squadId))
    const oldId = await publishIntegrationOutput('github', h.fact(), h.authority)
    const [old] = await db.select().from(integrationOutputEvents).where(eq(integrationOutputEvents.id, oldId!))
    expect((await prepareGitHubOutputOutcome(old!)).kind).toBe('ready')
    h.native.body = 'NEW_RAW_BEFORE_FINAL_ACCEPTANCE'
    h.native.updated_at = '2026-10-02T10:02:00Z'
    await publishIntegrationOutput('github', h.fact(), h.authority)
    await db.transaction(async (tx) => {
      await lockGitHubOutputAuthority(tx, old!)
      expect(await isGitHubOutputAdmitted(tx, old!)).toBe(false)
      const [notice] = await tx
        .select({ id: inbox.id })
        .from(inbox)
        .where(sql`${inbox.metadata}->>'integrationEventId' = ${oldId}`)
      expect(await isCurrentIntegrationNotification(tx, h.managerId, notice!.id)).toBe(false)
    })
  } finally {
    await h.close()
  }
})

test('newer raw OFF capture supersedes unfinished raw flow deliveries without rewriting their audit event', async () => {
  const h = await fixture()
  try {
    await db.update(squads).set({ githubAuthorFilter: false }).where(eq(squads.id, h.squadId))
    await h.stream(true)
    const oldId = await publishIntegrationOutput('github', h.fact(), h.authority)
    const before = await db
      .select()
      .from(integrationOutputDeliveries)
      .where(eq(integrationOutputDeliveries.eventId, oldId!))
    expect(before.length).toBeGreaterThan(0)
    h.native.body = 'RAW_FLOW_FINAL'
    h.native.updated_at = '2026-10-02T10:02:00Z'
    await publishIntegrationOutput('github', h.fact(), h.authority)
    const rows = await db
      .select()
      .from(integrationOutputDeliveries)
      .where(eq(integrationOutputDeliveries.eventId, oldId!))
    expect(rows.every((row) => ['delivered', 'superseded'].includes(row.status))).toBe(true)
    expect(rows.some((row) => row.status === 'superseded')).toBe(true)
    const [audit] = await db.select().from(integrationOutputEvents).where(eq(integrationOutputEvents.id, oldId!))
    expect(audit!.fact.body).toContain('HELD_SENTINEL')
  } finally {
    await h.close()
  }
})

test('OFF withholds unbound legacy raw prose with an audit reason, but bound raw feedback still routes unchanged', async () => {
  const h = await fixture()
  try {
    await db.update(squads).set({ githubAuthorFilter: false }).where(eq(squads.id, h.squadId))
    const legacy = h.fact()
    delete legacy.github
    const legacyId = await publishIntegrationOutput('github', legacy, h.authority)
    expect(await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))).toHaveLength(0)
    const [audit] = await db.select().from(integrationOutputEvents).where(eq(integrationOutputEvents.id, legacyId!))
    expect(audit!.lastErrorCode).toBe('github_freshness_unbound')
    expect(audit!.fact).toEqual(legacy)
    h.native.body = 'BOUND_RAW_STILL_ROUTES'
    h.native.updated_at = '2026-10-02T10:02:00Z'
    const bound = h.fact()
    await publishIntegrationOutput('github', bound, h.authority)
    const notices = await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))
    expect(notices).toHaveLength(1)
    expect(notices[0]!.content).toContain(bound.body)
    expect(await isCurrentIntegrationNotification(db, h.managerId, notices[0]!.id)).toBe(true)
    expect(h.read).not.toHaveBeenCalled()
  } finally {
    await h.close()
  }
})

test.each([false, true])(
  'OFF stale parent preserves immutable facts only for the unaccepted recipient (ack=%s)',
  async (ack) => {
    const h = await fixture()
    const byInboxId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id)
    const trust = spyOn(await import('./feedback-trust'), 'resolveGitHubAuthorTrust').mockImplementation(() => {
      throw new Error('OFF must not resolve author trust')
    })
    try {
      await db.update(squads).set({ githubAuthorFilter: false }).where(eq(squads.id, h.squadId))
      const manager = await Agent.mustFind(h.managerId)
      const [other] = await db
        .insert(agents)
        .values({ squadId: h.squadId, agentTypeId: manager.agentTypeId, status: 'idle' })
        .returning()
      const parent = {
        id: 20,
        number: 3,
        title: 'OLD_PARENT_TITLE',
        body: 'OLD_PARENT_BODY',
        user: { id: 2, login: 'author', type: 'User' },
        created_at: '2026-10-01T10:00:00Z',
        updated_at: '2026-10-02T10:00:00Z',
      }
      const rawFact = githubOutputAdapter.normalize({
        type: 'pull_request',
        githubObservation: { kind: 'webhook' },
        payload: {
          action: 'review_requested',
          repository: { id: 10, full_name: 'acme/project' },
          sender: parent.user,
          requested_reviewer: { id: 3, login: 'reviewer', type: 'User' },
          pull_request: parent,
        },
      })[0]!
      const raw = await recordIntegrationOutput('github', rawFact, h.authority)
      expect((await prepareGitHubOutputOutcome(raw)).kind).toBe('ready')
      await db
        .update(integrationOutputEvents)
        .set({ matchedAt: new Date() })
        .where(eq(integrationOutputEvents.id, raw.id))
      const notices = await db
        .insert(inbox)
        .values(
          [h.managerId, other!.id].map((recipientId) => ({
            recipientType: 'agent' as const,
            recipientId,
            senderType: 'system' as const,
            subject: rawFact.subject,
            content: rawFact.body!,
            idempotencyKey: `raw-recipient:${raw.id}:${recipientId}`,
            metadata: { source: 'integration-notification', integrationEventId: raw.id, wakeEligible: true },
          }))
        )
        .returning()
      expect(notices).toHaveLength(2)
      const managerNotice = notices.find((row) => row.recipientId === h.managerId)!
      const otherNotice = notices.find((row) => row.recipientId === other!.id)!
      expect(managerNotice).toBeDefined()
      expect(otherNotice).toBeDefined()
      h.useRealSend()
      await deliverInboxMessagesToAgent(h.managerId, [managerNotice.id])
      expect(await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))).toHaveLength(1)
      if (!ack) await db.update(inbox).set({ deliveredAt: null }).where(eq(inbox.id, managerNotice.id))
      // Force opposite raw SELECT orders so whole-row immutability never relies on scan order.
      const originalRows = (
        await db
          .select()
          .from(inbox)
          .where(
            inArray(
              inbox.id,
              notices.map((n) => n.id)
            )
          )
          .orderBy(inbox.id)
      ).sort(byInboxId)
      const originalReceipts = await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))
      await publishIntegrationOutput(
        'github',
        githubOutputAdapter.normalize({
          type: 'pull_request',
          githubObservation: { kind: 'webhook' },
          payload: {
            action: 'edited',
            repository: { id: 10, full_name: 'acme/project' },
            sender: parent.user,
            pull_request: {
              ...parent,
              title: 'NEW_PARENT_TITLE',
              body: 'NEW_PARENT_BODY',
              updated_at: '2026-10-02T10:01:00Z',
            },
          },
        })[0]!,
        h.authority
      )
      const [variant] = await db
        .select()
        .from(integrationOutputEvents)
        .where(eq(integrationOutputEvents.sourceKey, `github-raw-facts:${raw.id}`))
      expect(variant).toBeDefined()
      expect(variant!.lastErrorCode).toBe('github_factual_parent_obsolete')
      expect(JSON.stringify(variant!.fact)).not.toContain('OLD_PARENT')
      expect(JSON.stringify(variant!.fact)).not.toContain('NEW_PARENT')
      const replacements = await db
        .select()
        .from(inbox)
        .where(sql`${inbox.metadata}->>'integrationEventId' = ${variant!.id}`)
      expect(replacements.map((row) => row.recipientId)).toEqual([other!.id])
      expect(replacements[0]!.content).toContain('review requested')
      expect(await InboxMessage.isWithheldGitHubNotification(otherNotice.id)).toBe(true)
      expect(await isCurrentIntegrationNotification(db, other!.id, replacements[0]!.id)).toBe(true)
      await deliverInboxMessagesToAgent(other!.id)
      await reconcileUnmatchedOutputs()
      const [duplicate] = await db
        .insert(inbox)
        .values({
          recipientType: 'agent',
          recipientId: other!.id,
          senderType: 'system',
          content: replacements[0]!.content,
          metadata: { source: 'integration-notification', integrationEventId: variant!.id, wakeEligible: true },
        })
        .returning()
      expect(await isCurrentIntegrationNotification(db, other!.id, duplicate!.id)).toBe(false)
      expect(await InboxMessage.isWithheldGitHubNotification(duplicate!.id)).toBe(true)
      await deliverInboxMessagesToAgent(other!.id, [replacements[0]!.id, duplicate!.id])
      expect(await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, other!.id))).toHaveLength(1)
      expect(await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))).toEqual(
        originalReceipts
      )
      expect(
        (
          await db
            .select()
            .from(inbox)
            .where(
              inArray(
                inbox.id,
                notices.map((n) => n.id)
              )
            )
            .orderBy(desc(inbox.id))
        ).sort(byInboxId)
      ).toEqual(originalRows)
      const [savedSource] = await db
        .select()
        .from(integrationOutputEvents)
        .where(eq(integrationOutputEvents.id, raw.id))
      expect(savedSource!.fact).toEqual(rawFact)
      expect(savedSource!.lastErrorCode).toBe('github_feedback_obsolete')
      expect(h.read).not.toHaveBeenCalled()
    } finally {
      trust.mockRestore()
      await h.close()
    }
  }
)

test('OFF partial flow acceptance replaces only unfinished consumers and recovers factual acceptance before ack', async () => {
  const h = await fixture()
  try {
    await db.update(squads).set({ githubAuthorFilter: false }).where(eq(squads.id, h.squadId))
    const manager = await Agent.mustFind(h.managerId)
    const [other] = await db
      .insert(agents)
      .values({ squadId: h.squadId, agentTypeId: manager.agentTypeId, status: 'idle' })
      .returning()
    const streams = [
      await h.stream(true, 'pull_request.review_requested'),
      await h.stream(true, 'pull_request.review_requested'),
    ]
    for (const [index, id] of streams.entries())
      await db
        .update(workStreamFlowRuns)
        .set({ attemptAgents: { '1': index ? other!.id : h.managerId } })
        .where(eq(workStreamFlowRuns.workStreamId, id))
    const parent = {
      id: 20,
      number: 3,
      title: 'STALE_FLOW_TITLE',
      body: 'STALE_FLOW_BODY',
      user: { id: 2, login: 'author', type: 'User' },
      created_at: '2026-10-01T10:00:00Z',
      updated_at: '2026-10-02T10:00:00Z',
    }
    const event = (action: string, body: string, updated_at: string) =>
      githubOutputAdapter.normalize({
        type: 'pull_request',
        githubObservation: { kind: 'webhook' },
        payload: {
          action,
          repository: { id: 10, full_name: 'acme/project' },
          sender: parent.user,
          requested_reviewer: { id: 3, login: 'reviewer', type: 'User' },
          pull_request: { ...parent, body, updated_at },
        },
      })[0]!
    const sourceId = await publishIntegrationOutput(
      'github',
      event('review_requested', parent.body, parent.updated_at),
      h.authority
    )
    const originalNotices = await db
      .select()
      .from(inbox)
      .where(sql`${inbox.metadata}->>'integrationEventId' = ${sourceId}`)
    expect(originalNotices).toHaveLength(2)
    h.useRealSend()
    await reconcileOutputDeliveries(streams[0]!)
    expect(await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))).toHaveLength(1)
    const accepted = (
      await db
        .select()
        .from(inbox)
        .where(eq(inbox.id, originalNotices.find((row) => row.recipientId === h.managerId)!.id))
    )[0]!
    await publishIntegrationOutput('github', event('edited', 'NEW_FLOW_PARENT', '2026-10-02T10:01:00Z'), h.authority)
    const [variant] = await db
      .select()
      .from(integrationOutputEvents)
      .where(eq(integrationOutputEvents.sourceKey, `github-raw-facts:${sourceId}`))
    expect(variant).toBeDefined()
    for (const id of streams) await reconcileOutputDeliveries(id)
    const facts = await db
      .select()
      .from(inbox)
      .where(sql`${inbox.metadata}->>'integrationEventId' = ${variant!.id}`)
    expect(facts.map((row) => row.recipientId)).toEqual([other!.id])
    expect(facts[0]!.content).toContain('review requested')
    expect(facts[0]!.content).not.toContain('STALE_FLOW')
    expect(facts[0]!.content).not.toContain('NEW_FLOW_PARENT')
    const [pending] = await db
      .select()
      .from(integrationOutputDeliveries)
      .where(
        and(
          eq(integrationOutputDeliveries.eventId, variant!.id),
          eq(integrationOutputDeliveries.workStreamId, streams[1]!)
        )
      )
    expect(await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, other!.id))).toHaveLength(1)
    // Simulate the receipt committing before the acknowledgement; retry must settle, not repeat.
    await db.update(inbox).set({ deliveredAt: null }).where(eq(inbox.id, facts[0]!.id))
    await reconcileOutputDeliveries(streams[1]!)
    expect(
      (await db.select().from(integrationOutputDeliveries).where(eq(integrationOutputDeliveries.id, pending!.id)))[0]!
        .status
    ).toBe('delivered')
    expect(await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, other!.id))).toHaveLength(1)
    expect((await db.select().from(inbox).where(eq(inbox.id, accepted.id)))[0]).toEqual(accepted)
    expect(await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))).toHaveLength(1)
    expect(h.read).not.toHaveBeenCalled()
  } finally {
    await h.close()
  }
})

async function rawFactualFixture() {
  const h = await fixture()
  await db.update(squads).set({ githubAuthorFilter: false }).where(eq(squads.id, h.squadId))
  const parent = {
    id: 20,
    number: 3,
    title: 'OLD_FACT_TITLE',
    body: 'OLD_FACT_BODY',
    user: { id: 2, login: 'author', type: 'User' },
    created_at: '2026-10-01T10:00:00Z',
    updated_at: '2026-10-02T10:00:00Z',
  }
  const event = (action: string, update = false, sender = parent.user) =>
    githubOutputAdapter.normalize({
      type: 'pull_request',
      githubObservation: { kind: 'webhook' },
      payload: {
        action,
        repository: { id: 10, full_name: 'acme/project' },
        sender,
        requested_reviewer: { id: 3, login: 'reviewer', type: 'User' },
        pull_request: update ? { ...parent, body: 'NEW_FACT_BODY', updated_at: '2026-10-02T10:01:00Z' } : parent,
      },
    })[0]!
  const source = await recordIntegrationOutput('github', event('review_requested'), h.authority)
  expect((await prepareGitHubOutputOutcome(source)).kind).toBe('ready')
  await db
    .update(integrationOutputEvents)
    .set({ matchedAt: new Date() })
    .where(eq(integrationOutputEvents.id, source.id))
  return {
    ...h,
    source,
    event,
    async stale() {
      await publishIntegrationOutput('github', event('edited', true), h.authority)
      return (
        await db
          .select()
          .from(integrationOutputEvents)
          .where(eq(integrationOutputEvents.sourceKey, `github-raw-facts:${source.id}`))
      )[0]
    },
  }
}

test.each(['automatic', 'screened', 'allow_once'] as const)(
  'OFF factual replacement never transfers a filtered %s source decision',
  async (decision) => {
    const h = await rawFactualFixture()
    try {
      const { githubFeedbackSources } = await import('../../../db')
      const associations = await db
        .select()
        .from(githubFeedbackSources)
        .where(eq(githubFeedbackSources.eventId, h.source.id))
      await db
        .update(githubFeedbackSources)
        .set({ unfiltered: false })
        .where(eq(githubFeedbackSources.eventId, h.source.id))
      await db
        .update(githubFeedbackRevisions)
        .set({
          decision,
          ...(decision === 'allow_once' ? { decidedByUserId: h.userId, decidedAt: new Date() } : {}),
          releaseState: 'ready',
        })
        .where(eq(githubFeedbackRevisions.id, associations[0]!.revisionId))
      expect(await h.stale()).toBeUndefined()
      expect(
        (
          await db
            .select()
            .from(githubFeedbackRevisions)
            .where(eq(githubFeedbackRevisions.id, associations[0]!.revisionId))
        )[0]!.decision
      ).toBe(decision)
      expect(h.read).not.toHaveBeenCalled()
    } finally {
      await h.close()
    }
  }
)

test('OFF factual aliases bind exact immutable source and authority; ON cannot upgrade them or read providers', async () => {
  const h = await rawFactualFixture()
  try {
    const { isGitHubOutputAdmitted } = await import('./feedback-routing')
    const { rawGitHubFactsOrigin } = await import('./feedback-raw-facts')
    const variant = (await h.stale())!
    expect(await isGitHubOutputAdmitted(db, variant)).toBe(true)
    expect((await rawGitHubFactsOrigin(db, variant))!.id).toBe(h.source.id)
    expect(await isGitHubOutputAdmitted(db, { ...variant, fact: { ...variant.fact, body: 'FORGED_FACT' } })).toBe(false)
    expect(await isGitHubOutputAdmitted(db, { ...variant, sourceKey: `github-raw-facts:${crypto.randomUUID()}` })).toBe(
      false
    )
    expect(
      await isGitHubOutputAdmitted(db, {
        ...variant,
        authority: { ...h.authority, connectionRevision: crypto.randomUUID() },
      })
    ).toBe(false)
    const before = await db.select().from(githubFeedbackRevisions).where(eq(githubFeedbackRevisions.squadId, h.squadId))
    await db.update(squads).set({ githubAuthorFilter: true }).where(eq(squads.id, h.squadId))
    expect((await prepareGitHubOutputOutcome(variant)).kind).toBe('defer')
    expect(await isGitHubOutputAdmitted(db, variant)).toBe(false)
    expect(
      await db.select().from(githubFeedbackRevisions).where(eq(githubFeedbackRevisions.squadId, h.squadId))
    ).toEqual(before)
    await db.update(squads).set({ githubAuthorFilter: false }).where(eq(squads.id, h.squadId))
    expect(await isGitHubOutputAdmitted(db, variant)).toBe(true)
    expect(h.read).not.toHaveBeenCalled()
  } finally {
    await h.close()
  }
})

test.each([false, true])(
  'factual recipient dedupe requires actual accepted inbox membership, not just a receipt client ID (%s)',
  async (bound) => {
    const h = await rawFactualFixture()
    try {
      const { executions, messages } = await import('../../../db')
      const { mayReceiveRawGitHubFacts } = await import('./feedback-raw-facts')
      const [notice] = await db
        .insert(inbox)
        .values({
          recipientType: 'agent',
          recipientId: h.managerId,
          senderType: 'system',
          content: h.source.fact.body!,
          metadata: { source: 'integration-notification', integrationEventId: h.source.id },
        })
        .returning()
      const [execution] = await db.insert(executions).values({ agentId: h.managerId }).returning()
      const clientId = `github-feedback:${h.source.id}:${notice!.id}`
      const [message] = await db
        .insert(messages)
        .values({
          agentId: h.managerId,
          role: 'human',
          content: 'Accepted synthetic message',
          metadata: {
            source: 'inbox',
            clientId,
            executionId: execution!.id,
            inboxMessageIds: [bound ? notice!.id : crypto.randomUUID()],
          },
        })
        .returning()
      await db.insert(chatSendReceipts).values({
        agentId: h.managerId,
        clientId,
        requestHash: 'a'.repeat(64),
        state: 'accepted',
        messageId: message!.id,
        executionId: execution!.id,
        acceptedAt: new Date(),
        disposition: 'turn',
      })
      const variant = (await h.stale())!
      expect(await mayReceiveRawGitHubFacts(db, variant, h.managerId)).toBe(!bound)
      expect(
        (
          await db
            .select()
            .from(inbox)
            .where(sql`${inbox.metadata}->>'integrationEventId' = ${variant.id}`)
        ).length
      ).toBe(bound ? 0 : 1)
      expect((await db.select().from(messages).where(eq(messages.id, message!.id)))[0]).toEqual(message)
    } finally {
      await h.close()
    }
  }
)

test('factual receipt dedupe spans native aliases for the same action but never another squad', async () => {
  const h = await rawFactualFixture()
  let aliasId: string | undefined
  try {
    const { mayReceiveRawGitHubFacts } = await import('./feedback-raw-facts')
    const variant = (await h.stale())!
    const [alias] = await db
      .insert(integrationOutputEvents)
      .values({
        integration: 'github',
        sourceKey: `native-alias:${crypto.randomUUID()}`,
        eventKey: h.source.eventKey,
        fact: h.source.fact,
        authority: h.authority,
      })
      .returning()
    aliasId = alias!.id
    await db.insert(inbox).values({
      recipientType: 'agent',
      recipientId: h.managerId,
      senderType: 'system',
      content: h.source.fact.body!,
      deliveredAt: new Date(),
      metadata: { source: 'integration-notification', integrationEventId: aliasId },
    })
    expect(await mayReceiveRawGitHubFacts(db, variant, h.managerId)).toBe(false)
    await db
      .update(integrationOutputEvents)
      .set({ authority: { ...h.authority, squadId: crypto.randomUUID() } })
      .where(eq(integrationOutputEvents.id, aliasId))
    expect(await mayReceiveRawGitHubFacts(db, variant, h.managerId)).toBe(true)
  } finally {
    if (aliasId) await db.delete(integrationOutputEvents).where(eq(integrationOutputEvents.id, aliasId))
    await h.close()
  }
})

test('stale OFF creation preserves its existing paused stream and owner setup, even before the original notice persisted', async () => {
  const h = await rawFactualFixture()
  try {
    const streamId = await h.stream(true, 'pull_request.review_requested')
    await db.update(workStreams).set({ ownerAgentId: h.managerId }).where(eq(workStreams.id, streamId))
    await db.insert(integrationOutputTriggerRuns).values({
      squadId: h.squadId,
      triggerId: 'existing-trigger',
      sourceKey: 'github:any-account',
      resourceKey: h.source.fact.resourceKey,
      eventId: h.source.id,
      workStreamId: streamId,
    })
    const variant = (await h.stale())!
    const notices = await db
      .select()
      .from(inbox)
      .where(sql`${inbox.metadata}->>'integrationEventId' = ${variant.id}`)
    expect(notices).toHaveLength(1)
    expect(notices[0]!.metadata?.integrationCreationNotice).toBe(true)
    expect(notices[0]!.content).toContain('workflow is paused')
    expect(notices[0]!.content).toContain('ficus workstream resume')
    expect(notices[0]!.content).toContain('review requested')
    expect(notices[0]!.content).not.toContain('OLD_FACT')
    expect(notices[0]!.content).not.toContain('NEW_FACT_BODY')
    // A notice that names no real stream is refused, also inside the transaction of other checks.
    await db
      .update(inbox)
      .set({ metadata: { ...notices[0]!.metadata, workStreamId: 'no such ID' } })
      .where(eq(inbox.id, notices[0]!.id))
    expect(await db.transaction((tx) => isCurrentIntegrationNotification(tx, h.managerId, notices[0]!.id))).toBe(false)
    await db.update(inbox).set({ metadata: notices[0]!.metadata }).where(eq(inbox.id, notices[0]!.id))
    await reconcileUnmatchedOutputs()
    expect((await h.effects()).triggers).toBe(1)
    expect((await h.effects()).streams).toBe(1)
    expect(h.read).not.toHaveBeenCalled()
  } finally {
    await h.close()
  }
})

test('OFF factual final acceptance rejects raw prose even when a system inbox row names the valid factual alias', async () => {
  const h = await rawFactualFixture()
  try {
    const variant = (await h.stale())!
    const [notice] = await db
      .insert(inbox)
      .values({
        recipientType: 'agent',
        recipientId: h.managerId,
        senderType: 'system',
        subject: variant.fact.subject,
        content: h.source.fact.body!,
        metadata: { source: 'integration-notification', integrationEventId: variant.id, wakeEligible: true },
      })
      .returning()
    expect(await isCurrentIntegrationNotification(db, h.managerId, notice!.id)).toBe(false)
    expect(await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))).toHaveLength(0)
  } finally {
    await h.close()
  }
})

test('pre-upgrade OFF action provenance without rawParent stays unbound; it cannot manufacture factual recovery', async () => {
  const h = await fixture()
  try {
    await db.update(squads).set({ githubAuthorFilter: false }).where(eq(squads.id, h.squadId))
    const legacy = githubOutputAdapter.normalize({
      type: 'pull_request',
      githubObservation: { kind: 'webhook' },
      payload: {
        action: 'review_requested',
        repository: { id: 10, full_name: 'acme/project' },
        sender: { id: 2, login: 'outside', type: 'User' },
        pull_request: {
          id: 20,
          number: 3,
          title: 'LEGACY_PARENT',
          body: 'LEGACY_PARENT_BODY',
          user: { id: 2, login: 'outside', type: 'User' },
          updated_at: '2026-10-02T10:00:00Z',
        },
      },
    })[0]!
    expect(legacy.github!.content!.nativeId).toBeTruthy()
    delete legacy.github!.rawParent
    const id = await publishIntegrationOutput('github', legacy, h.authority)
    const [source] = await db.select().from(integrationOutputEvents).where(eq(integrationOutputEvents.id, id!))
    expect(source!.lastErrorCode).toBe('github_freshness_unbound')
    expect(source!.fact).toEqual(legacy)
    expect((await h.effects()).inbox).toBe(0)
    expect(
      await db
        .select()
        .from(integrationOutputEvents)
        .where(eq(integrationOutputEvents.sourceKey, `github-raw-facts:${id}`))
    ).toHaveLength(0)
    expect(h.read).not.toHaveBeenCalled()
  } finally {
    await h.close()
  }
})

test('a factual candidate reserves its original source atomically, so body-budget saturation cannot strand every alias', async () => {
  const h = await rawFactualFixture()
  try {
    const variant = (await h.stale())!
    const { readOutputCandidate } = await import('./feedback-pass-read')
    const { withGitHubOutputPass, githubOutputPass } = await import('./feedback-pass')
    const { isGitHubOutputAdmitted } = await import('./feedback-routing')
    await withGitHubOutputPass(async () => {
      githubOutputPass()!.bodyRows = 24
      expect(await readOutputCandidate(db, variant.id)).toBeUndefined()
      expect(githubOutputPass()!.bodyRows).toBe(24)
    })
    await withGitHubOutputPass(async () => {
      githubOutputPass()!.bodyRows = 23
      expect((await readOutputCandidate(db, variant.id))!.id).toBe(variant.id)
      expect(githubOutputPass()!.bodyRows).toBe(25)
      expect(githubOutputPass()!.bodies.has(`event:${h.source.id}`)).toBe(true)
      expect(await isGitHubOutputAdmitted(db, variant)).toBe(true)
    })
    expect(h.read).not.toHaveBeenCalled()
  } finally {
    await h.close()
  }
})

test('a body-budget-deferred OFF factual intent keeps its queued flow recoverable while old prose stays fenced', async () => {
  const h = await rawFactualFixture()
  try {
    const streamId = await h.stream(true, 'pull_request.review_requested')
    await db
      .update(workStreamFlowRuns)
      .set({ attemptAgents: { '1': h.managerId } })
      .where(eq(workStreamFlowRuns.workStreamId, streamId))
    const [run] = await db.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, streamId))
    const [intent] = await db
      .insert(integrationOutputDeliveries)
      .values({
        eventId: h.source.id,
        workStreamId: streamId,
        subscriptionId: 'feedback',
        subscription: run!.state.definition.subscriptions![0]!,
        status: 'pending',
      })
      .returning()
    const { withGitHubOutputPass, githubOutputPass } = await import('./feedback-pass')
    const { isGitHubOutputAdmitted } = await import('./feedback-routing')
    await withGitHubOutputPass(async () => {
      githubOutputPass()!.bodyRows = 22
      expect(await h.stale()).toBeUndefined()
      expect(githubOutputPass()!.bodyRows).toBeLessThanOrEqual(25)
    })
    expect(
      (await db.select().from(integrationOutputDeliveries).where(eq(integrationOutputDeliveries.id, intent!.id)))[0]!
        .status
    ).toBe('pending')
    expect(await isGitHubOutputAdmitted(db, h.source)).toBe(false)
    h.useRealSend()
    await reconcileOutputDeliveries(streamId)
    await reconcileOutputDeliveries(streamId)
    const [variant] = await db
      .select()
      .from(integrationOutputEvents)
      .where(eq(integrationOutputEvents.sourceKey, `github-raw-facts:${h.source.id}`))
    expect(variant).toBeDefined()
    const notices = await db
      .select()
      .from(inbox)
      .where(sql`${inbox.metadata}->>'integrationEventId' = ${variant!.id}`)
    expect(notices).toHaveLength(1)
    expect(notices[0]!.content).not.toContain('OLD_FACT')
    expect(notices[0]!.deliveredAt).not.toBeNull()
    expect(await db.select().from(chatSendReceipts).where(eq(chatSendReceipts.agentId, h.managerId))).toHaveLength(1)
    expect(h.read).not.toHaveBeenCalled()
  } finally {
    await h.close()
  }
})

// More recipients than the full-image budget: intent persistence must stay body-free, not
// roll back the newer parent or strand the tail of an otherwise valid factual replacement.
test('OFF factual fanout persists more than 25 original recipients without exceeding the shared body budget', async () => {
  const h = await rawFactualFixture()
  try {
    const typeId = (await Agent.mustFind(h.managerId)).agentTypeId
    const recipients = await db
      .insert(agents)
      .values(Array.from({ length: 30 }, () => ({ squadId: h.squadId, agentTypeId: typeId, status: 'idle' as const })))
      .returning({ id: agents.id })
    await db.insert(inbox).values(
      recipients.map(({ id }) => ({
        recipientType: 'agent' as const,
        recipientId: id,
        senderType: 'system' as const,
        content: h.source.fact.body!,
        idempotencyKey: `fanout:${h.source.id}:${id}`,
        metadata: { source: 'integration-notification', integrationEventId: h.source.id },
      }))
    )
    const { withGitHubOutputPass, githubOutputPass } = await import('./feedback-pass')
    await withGitHubOutputPass(async () => {
      githubOutputPass()!.bodyRows = 18
      const variant = await h.stale()
      expect(variant).toBeDefined()
      expect(githubOutputPass()!.bodyRows).toBeLessThanOrEqual(25)
      const notices = await db
        .select({ id: inbox.id })
        .from(inbox)
        .where(sql`${inbox.metadata}->>'integrationEventId' = ${variant!.id}`)
      expect(notices).toHaveLength(30)
    })
    expect(h.read).not.toHaveBeenCalled()
  } finally {
    await h.close()
  }
}, 30_000)

test.each([false, true])(
  'obsolete raw factual aliases leave the unmatched queue even when filtering changes (ON: %s)',
  async (filterEnabled) => {
    const h = await rawFactualFixture()
    try {
      // The parent becomes stale before the original action has routed. Its factual alias
      // must remain routable while the action itself is current.
      await db
        .update(integrationOutputEvents)
        .set({ matchedAt: null })
        .where(eq(integrationOutputEvents.id, h.source.id))
      const variant = (await h.stale())!
      expect(variant.matchedAt).toBeNull()
      expect((await prepareGitHubOutputOutcome(variant)).kind).toBe('ready')
      await db.update(squads).set({ githubAuthorFilter: filterEnabled }).where(eq(squads.id, h.squadId))
      // A corrected actor changes this same native action's immutable revision, not its parent.
      const corrected = h.event('review_requested', false, { id: 4, login: 'corrected-actor', type: 'User' })
      corrected.eventKey += ':corrected'
      const newer = await recordIntegrationOutput('github', corrected, h.authority)
      expect(newer.fact.github!.content!.nativeId).toBe(h.source.fact.github!.content!.nativeId)
      const captured = await captureGitHubFeedback(newer.id, {
        ...(filterEnabled
          ? { readCurrent: async () => ({ contentHash: corrected.github!.content!.contentHash }) }
          : { unfiltered: 'content' as const }),
        authorizeSource: async () => true,
      })
      expect(captured.obsoleteCount).toBeGreaterThan(0)
      const [settled] = await db
        .select()
        .from(integrationOutputEvents)
        .where(eq(integrationOutputEvents.id, variant.id))
      expect(settled!.lastErrorCode).toBe('github_feedback_obsolete')
      expect(settled!.matchedAt).not.toBeNull()
      expect(settled!.fact).toEqual(variant.fact) // Keep immutable audit evidence.
      // A later pass must not spend an event/body reservation on the obsolete alias again.
      const { withGitHubOutputPass, githubOutputPass } = await import('./feedback-pass')
      await withGitHubOutputPass(async () => {
        await reconcileUnmatchedOutputs()
        expect(githubOutputPass()!.bodies.has(`event:${variant.id}`)).toBe(false)
      })
      expect(h.read).not.toHaveBeenCalled()
    } finally {
      await h.close()
    }
  }
)

describe('delivery readiness with the author filter ON', () => {
  // Regression for a production gap: with the author filter on (the default), a routed review keeps
  // only its content projection, which omits the review commit and the reviewer's association, so an
  // exact-head approval could never be proven and the "Delivery pull request ready" wake never fired.
  const HEAD = 'c'.repeat(40)
  const author = { id: 2, login: 'author', type: 'User' }
  const pr = {
    id: 20,
    number: 3,
    title: 'Delivery',
    body: '',
    user: author,
    state: 'open',
    html_url: 'https://github.com/acme/project/pull/3',
    updated_at: new Date(Date.now() - 120_000).toISOString(),
    head: { sha: HEAD, ref: 'work' },
    base: { ref: 'main', repo: { full_name: 'acme/project' } },
    auto_merge: null,
  }
  const review = {
    id: 50,
    node_id: 'PRR_fixture50',
    user: author,
    body: '',
    state: 'approved',
    commit_id: HEAD,
    author_association: 'MEMBER',
    html_url: 'https://github.com/acme/project/pull/3#pullrequestreview-50',
    submitted_at: new Date(Date.now() - 120_000).toISOString(),
  }

  // A stream parked while it waits only for its pull request hears too: the wake is recorded and asks for capacity.
  test.each(['active', 'queued'] as const)(
    'an author-filtered approval on the exact head makes the delivery actionable and wakes its participant (%s)',
    async (status) => {
      const h = await fixture()
      try {
        await h.trust()
        h.read.mockImplementation(
          async <T>(path: string): Promise<T | null> =>
            (path === '/repositories/10'
              ? { id: 10, full_name: 'acme/project' }
              : path === '/repos/acme/project/pulls/3'
                ? pr
                : path === '/repos/acme/project/pulls/3/reviews/50'
                  ? { ...review, state: 'APPROVED' }
                  : null) as T | null
        )
        const [squad] = await db.select().from(squads).where(eq(squads.id, h.squadId))
        expect(squad!.githubAuthorFilter).toBe(true)
        await db
          .update(squads)
          .set({ metadata: { ...(squad!.metadata as object), policies: { allowAutoMerge: true } } })
          .where(eq(squads.id, h.squadId))
        const [stream] = await db
          .insert(workStreams)
          .values({
            squadId: h.squadId,
            title: 'Delivery',
            status,
            metadata: {
              codeHost: { integration: 'github', repository: 'acme/project', changeRequest: { number: 3 } },
              git: { branch: 'work', baseBranch: 'main' },
            },
          })
          .returning()
        const definition = createBlankWorkflow()
        definition.completion = { mode: 'auto-merge', followChanges: true }
        const initial = createWorkflowRun(definition)
        const { advanceWorkflowRun } = await import('@ficus/shared')
        const state = advanceWorkflowRun(initial, {
          action: 'complete',
          expectedVersion: initial.version,
          attemptId: initial.activeAttemptId,
          outcome: 'completed',
          evidence: 'PR open',
        })
        expect(state.status).toBe('completion-ready')
        await db.insert(workStreamFlowRuns).values({
          workStreamId: stream!.id,
          version: state.version,
          activated: true,
          state,
          attemptAgents: { '1': h.managerId },
          createRequestId: crypto.randomUUID(),
          createRequestHash: 'a'.repeat(64),
          createdBy: 'test',
          source: { schemaVersion: 1, definition, source: { kind: 'inline' } },
        })
        const approval = githubOutputAdapter.normalize({
          type: 'pull_request_review',
          githubObservation: { kind: 'webhook', deliveryId: crypto.randomUUID() },
          payload: {
            action: 'submitted',
            repository: { id: 10, full_name: 'acme/project' },
            pull_request: pr,
            review,
            sender: author,
          },
        })[0]!
        await publishIntegrationOutput('github', approval, h.authority)

        const { loadDeliveryEvidence } = await import('../../workflows/delivery-state')
        const { deliveryMergeReadiness, wakeDeliveryParticipantIfReady } =
          await import('../../workflows/delivery-readiness')
        const [evidence] = await loadDeliveryEvidence(db, [stream!.id])
        const routed = evidence!.events.find((event) => event.output === 'pull_request.reviewed')!
        // The routed fact is the reviewed content projection, never the raw webhook data...
        expect(routed.data.projection).toBe('content')
        // ...but delivery evidence carries the commit and association its raw source proved.
        expect(routed.data).toMatchObject({ reviewedHeadSha: HEAD, authorAssociation: 'MEMBER', actor: 'author' })

        // GitHub's mergeability turning clean arrives only through the delivery poller's snapshot.
        const resourceKey = `${h.squadId}:${h.authority.connectionId}:acme/project#3`
        await db.insert(integrationEventPollingCursors).values({
          providerKey: 'github',
          resourceKey,
          cursor: {
            deliveryPresentation: {
              version: 1,
              squadId: h.squadId,
              connectionId: h.authority.connectionId,
              repository: 'acme/project',
              number: 3,
              observedAt: new Date().toISOString(),
              source: 'graphql',
              headSha: HEAD,
              headBranch: 'work',
              baseBranch: 'main',
              state: 'open',
              draft: false,
              mergeState: 'clean',
              reviewDecision: 'approved',
              checksState: 'success',
              pendingHumanReview: false,
            },
          },
        })
        try {
          const [ready] = await loadDeliveryEvidence(db, [stream!.id])
          expect(deliveryMergeReadiness(ready!.state, ready!.metadata, ready!.events, ready!.policies)).toMatchObject({
            ready: true,
            pullRequests: [{ number: 3, headSha: HEAD, approvalCommit: HEAD, approverAssociation: 'MEMBER' }],
          })
          expect(await wakeDeliveryParticipantIfReady(stream!.id)).toBe('woken')
          const [wake] = await db
            .select()
            .from(inbox)
            .where(
              sql`${inbox.metadata}->>'source' = 'delivery-readiness' AND ${inbox.metadata}->>'workStreamId' = ${stream!.id}`
            )
          expect(wake!.recipientId).toBe(h.managerId)
          expect(wake!.content).toContain(`Approval commit: ${HEAD} (approved by @author`)
        } finally {
          await db
            .delete(integrationEventPollingCursors)
            .where(
              and(
                eq(integrationEventPollingCursors.providerKey, 'github'),
                eq(integrationEventPollingCursors.resourceKey, resourceKey)
              )
            )
        }
      } finally {
        await h.close()
      }
    }
  )
})

describe('notices that arrived late together', () => {
  type Fixture = Awaited<ReturnType<typeof fixture>>
  async function publishLate(h: Fixture, ids: number[]) {
    await db.update(squads).set({ githubAuthorFilter: false }).where(eq(squads.id, h.squadId))
    for (const id of ids) {
      const [fact] = githubOutputAdapter.normalize({
        type: 'issue_comment',
        githubObservation: { kind: 'webhook', late: true },
        payload: {
          action: 'created',
          repository: { id: 10, full_name: 'acme/project' },
          issue: { id: 20, number: 3, title: 'Parent', body: '', pull_request: {} },
          comment: {
            ...h.native,
            id,
            body: `Late comment ${id}`,
            html_url: `https://github.com/acme/project/pull/3#issuecomment-${id}`,
          },
        },
      })
      await publishIntegrationOutput('github', fact!, h.authority)
    }
    // No more have arrived for a while.
    await db
      .update(inbox)
      .set({ createdAt: new Date(Date.now() - 120_000) })
      .where(eq(inbox.recipientId, h.managerId))
    return db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))
  }
  const sent = (h: Fixture) =>
    db
      .select()
      .from(messages)
      .where(and(eq(messages.agentId, h.managerId), eq(messages.role, 'human')))

  test('wake a dormant agent once, and only when they are wake-eligible', async () => {
    const h = await fixture()
    const send = Agent.prototype.sendMessage as unknown as ReturnType<typeof spyOn>
    try {
      const notices = await publishLate(h, [41, 42])
      expect(notices).toHaveLength(2)
      // A person's words always reach somebody: the notices ask to wake their recipient.
      expect(notices.every((notice) => notice.metadata?.wakeEligible === true)).toBe(true)
      await db.update(agents).set({ status: 'dormant' }).where(eq(agents.id, h.managerId))
      const eligible = (value: boolean) =>
        db
          .update(inbox)
          .set({ metadata: sql`${inbox.metadata} || ${JSON.stringify({ wakeEligible: value })}::jsonb` })
          .where(eq(inbox.recipientId, h.managerId))
      await eligible(false)
      await deliverInboxMessagesToAgent(h.managerId)
      expect(send).not.toHaveBeenCalled()
      await eligible(true)
      await deliverInboxMessagesToAgent(h.managerId)
      expect(send).toHaveBeenCalledTimes(1)
      expect(String(send.mock.calls[0]![0])).toContain('Late comment 41')
      expect(String(send.mock.calls[0]![0])).toContain('Late comment 42')
    } finally {
      await h.close()
    }
  })

  test('are delivered although some were accepted before', async () => {
    const h = await fixture()
    try {
      h.useRealSend()
      const [accepted] = await publishLate(h, [51])
      await deliverInboxMessagesToAgent(h.managerId)
      expect(await sent(h)).toHaveLength(1)
      // The process stopped after the agent accepted it, before the notice was marked.
      await db.update(inbox).set({ deliveredAt: null }).where(eq(inbox.id, accepted!.id))
      const notices = await publishLate(h, [52, 53, 54])
      // This one was accepted too, and then cleared from the agent's queue: a receipt without a message.
      const cleared = notices.find((notice) => notice.content.includes('Late comment 52'))!
      await db.insert(chatSendReceipts).values({
        agentId: h.managerId,
        clientId: `github-feedback:${cleared.metadata!.integrationEventId}:${cleared.id}`,
        requestHash: 'cleared',
        state: 'accepted',
        acceptedAt: new Date(),
      })
      await deliverInboxMessagesToAgent(h.managerId)
      const after = await db.select().from(inbox).where(eq(inbox.recipientId, h.managerId))
      for (const id of [51, 53, 54])
        expect(after.find((notice) => notice.content.includes(`Late comment ${id}`))!.deliveredAt).not.toBeNull()
      const texts = (await sent(h)).map((message) => JSON.stringify(message.content))
      expect(texts.filter((text) => text.includes('Late comment 51'))).toHaveLength(1)
      const together = texts.filter((text) => text.includes('Late comment 53'))
      expect(together).toHaveLength(1)
      expect(together[0]).toContain('Late comment 54')
    } finally {
      await h.close()
    }
  })
})

// 2026-12-25: a holder of the authority lock asked the global pool for a second connection while
// every other connection belonged to a transaction waiting for that lock. Nothing could move.
describe('the authority lock never waits for a second pool connection', () => {
  test('concurrent captures wait for the lock with one connection, and all finish', async () => {
    const h = await fixture()
    const outside = createPostgresConnection(getConnectionString(), { max: 2, onnotice: () => {} })
    const waiters = () =>
      outside<{ pid: number }[]>`
        select l.pid from pg_locks l join pg_database d on d.oid = l.database
        where d.datname = current_database() and l.locktype = 'advisory' and l.classid = 438 and l.objid = 5 and not l.granted`
    try {
      await db.update(squads).set({ githubAuthorFilter: false }).where(eq(squads.id, h.squadId))
      const events: Awaited<ReturnType<typeof recordIntegrationOutput>>[] = []
      for (let index = 0; index < getPoolMax() * 2; index++) {
        h.native.id = 1_000 + index
        events.push(await recordIntegrationOutput('github', h.fact(), h.authority))
      }
      let captures: Promise<PromiseSettledResult<boolean>[]> | undefined
      // Another process holds the lock. One capture waits for it in the database, the others in this process.
      await outside.begin(async (tx) => {
        await tx`select pg_advisory_xact_lock(438, 5)`
        captures = Promise.allSettled(events.map((event) => observeUnfilteredGitHubFeedback(event)))
        const deadline = Date.now() + 10_000
        while (!(await waiters()).length) {
          if (Date.now() > deadline) throw new Error('no capture ever waited for the lock')
          await Bun.sleep(20)
        }
        // The other captures had the same time to get here; the rest of the pool still answers.
        for (let index = 0; index < 10; index++) {
          await Promise.all(Array.from({ length: getPoolMax() - 1 }, () => db.execute(sql`select pg_sleep(0.02)`)))
          expect(await waiters()).toHaveLength(1)
        }
      })
      const outcome = await Promise.race([captures!, Bun.sleep(8_000).then(() => 'stuck' as const)])
      if (outcome === 'stuck') {
        // Free the pool so the failure is this assertion, not every later test.
        while ((await waiters()).length) {
          await outside`
            select pg_terminate_backend(l.pid) from pg_locks l join pg_database d on d.oid = l.database
            where d.datname = current_database() and l.locktype = 'advisory' and l.classid = 438 and l.objid = 5 and not l.granted`
          await Bun.sleep(50)
        }
        await captures
      }
      expect(outcome).not.toBe('stuck')
      expect(outcome).toEqual(events.map(() => ({ status: 'fulfilled', value: true })))
    } finally {
      await outside.end({ timeout: 5 })
      await h.close()
    }
  }, 40_000)

  for (const action of ['notify-manager', 'notify-consultant', 'start-workstream'] as const)
    for (const filter of ['off', 'on'] as const)
      test(`${action} feedback with the author filter ${filter} needs one connection at a time`, async () => {
        const h = await fixture(action)
        try {
          if (filter === 'off')
            await db.update(squads).set({ githubAuthorFilter: false }).where(eq(squads.id, h.squadId))
          else await h.trust()
          const before = await h.effects()
          await withOnePoolConnection(() => publishIntegrationOutput('github', h.fact(), h.authority))
          expect(await h.effects()).not.toEqual(before)
        } finally {
          await h.close()
        }
      }, 20_000)

  test('withholding feedback whose author lost trust needs one connection at a time', async () => {
    const h = await fixture()
    try {
      await h.trust()
      const eventId = await publishIntegrationOutput('github', h.fact(), h.authority)
      await db.delete(githubTrustedAuthors).where(eq(githubTrustedAuthors.squadId, h.squadId))
      const result = await withOnePoolConnection(() => renewal.renewKnownGitHubOutputs([eventId!]))
      expect(result.withheld).toEqual([eventId!])
    } finally {
      await h.close()
    }
  }, 20_000)
})
