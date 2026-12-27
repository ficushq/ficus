import { useEnabledIntegrationFixtures } from '../../../test-utils/enabled-integrations'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { eq, inArray, like } from 'drizzle-orm'
import {
  db,
  integrationAuditEvents,
  integrationAuthorizationFlowReceipts,
  integrationConnections,
  integrationCredentialCleanupJobs,
  integrationOauthStates,
  integrationRevocationJobs,
  secrets,
  users,
} from '../../../db'
import { getSecretStore, resetSecretStore } from '../../secrets'
import { IntegrationConnectionService } from '../connection-service'
import { DbIntegrationAuditRecorder } from '../db-audit'
import { DbIntegrationConnectionRepository } from '../db-connection-repository'
import { createNotionPlugin } from '../notion/plugin'
import { OAuthConnectionAuthorizer } from './connection-authorizer'
import { ConnectionAuthorizationLease } from './connection-lease'
import { parseOAuthCredential } from './credential-bundle'
import { findSharedAccess } from './credential-use'
import { DbOAuthStateRepository } from './db-state-repository'
import { DbAuthorizationFlowReceiptRepository } from './flow-repository'
import { RevocationArtifactStager } from './revocation-artifact-stager'
import { DbIntegrationRevocationRepository, IntegrationRevocationWorker } from './revocation-worker'
import type { OAuthStateRecord } from './state-repository'

// A provider key of this file only, so that rows other files leave behind cannot matter.
const PROVIDER = 'revocation-in-use'
useEnabledIntegrationFixtures(PROVIDER)

const CREDENTIALS = '\\_\\_integration-credential:%'
const startedAt = new Date()
let userId: string
let priorCredentials: string[] = []
let priorKey: string | undefined

async function credentialKeys(): Promise<string[]> {
  return (await db.select({ key: secrets.key }).from(secrets).where(like(secrets.key, CREDENTIALS))).map(
    (row) => row.key
  )
}

beforeEach(async () => {
  priorKey = process.env.FICUS_ENCRYPTION_KEY
  process.env.FICUS_ENCRYPTION_KEY = '0123456789abcdef'.repeat(4)
  resetSecretStore()
  await getSecretStore().initialize()
  priorCredentials = await credentialKeys()
  userId = crypto.randomUUID()
  await db.insert(users).values({ id: userId, email: `in-use-${userId}@example.test` })
})
afterEach(async () => {
  await db.delete(integrationConnections).where(eq(integrationConnections.providerKey, PROVIDER))
  await db.delete(integrationRevocationJobs).where(eq(integrationRevocationJobs.providerKey, PROVIDER))
  const created = (await credentialKeys()).filter((key) => !priorCredentials.includes(key))
  await db
    .delete(integrationCredentialCleanupJobs)
    .where(inArray(integrationCredentialCleanupJobs.credentialRef, created))
  await db.delete(integrationOauthStates).where(eq(integrationOauthStates.providerKey, PROVIDER))
  await db
    .delete(integrationAuthorizationFlowReceipts)
    .where(eq(integrationAuthorizationFlowReceipts.providerKey, PROVIDER))
  await db.delete(secrets).where(inArray(secrets.key, created))
  await db.delete(users).where(eq(users.id, userId))
  if (priorKey === undefined) delete process.env.FICUS_ENCRYPTION_KEY
  else process.env.FICUS_ENCRYPTION_KEY = priorKey
  resetSecretStore()
})

/**
 * A provider like Slack: authorizing a workspace again returns its current token, and revoking a
 * token ends the whole installation. With `freshTokens`, every authorization gets a new token instead.
 */
class FakeProvider {
  readonly #tokens = new Map<string, string>()
  readonly revoked: string[] = []
  #count = 0
  freshTokens = false
  beforeRevoke: () => Promise<void> = async () => {}

  authorize(workspace: string): string {
    const current = [...this.#tokens].find(([, owner]) => owner === workspace)
    if (current && !this.freshTokens) return current[0]
    const token = `token-${workspace}-${++this.#count}`
    this.#tokens.set(token, workspace)
    return token
  }

  isValid(token: string): boolean {
    return this.#tokens.has(token)
  }

  workspaceOf(token: string): string {
    const workspace = this.#tokens.get(token)
    if (!workspace) throw new Error('invalid_auth')
    return workspace
  }

  async revoke(token: string): Promise<void> {
    await this.beforeRevoke()
    this.revoked.push(token)
    const workspace = this.#tokens.get(token)
    for (const [other, owner] of this.#tokens) if (owner === workspace) this.#tokens.delete(other)
  }
}

/** The real repositories, secret store, connection service, lease and worker around the fake provider. */
function harness() {
  const provider = new FakeProvider()
  const repository = new DbIntegrationConnectionRepository()
  const notion = createNotionPlugin({
    currentBot: async ({ accessToken }) => ({ botId: `bot-${provider.workspaceOf(accessToken)}` }),
  })
  const plugin = { ...notion, key: PROVIDER } as unknown as typeof notion
  const secretsOf = getSecretStore()
  const states = new DbOAuthStateRepository()
  const receipts = new DbAuthorizationFlowReceiptRepository()
  let failInstall = false
  const connectionService = new IntegrationConnectionService({
    repository,
    assignments: repository,
    credentials: secretsOf,
    resolveProvider: () => ({ ...notion.runtime.provider, key: PROVIDER }),
    requiresRemoteRevocation: () => true,
    sharedAccess: async (connection, credential) =>
      findSharedAccess({
        connection,
        credential,
        connections: await repository.list(PROVIDER),
        credentials: secretsOf,
        installation: (value) =>
          plugin.authorization.kind === 'oauth2'
            ? (plugin.authorization.installation?.(plugin.connection.parseConfiguration(value)) ?? null)
            : null,
      }),
  })
  const authorizerFor = (authority: 'local' | 'platform_broker') =>
    new OAuthConnectionAuthorizer({
      identity: (value) => ({ workspaceId: value.workspaceId }),
      repository: {
        get: (id) => repository.get(id),
        getByAuthorizationFlow: (id) => repository.getByAuthorizationFlow(id),
        list: (key) => repository.list(key),
        installAuthorizedMaterial: async (input) =>
          failInstall ? { status: 'changed' } : repository.installAuthorizedMaterial(input),
        enqueueRevocation: (input) => repository.scheduleRevocation(input),
        ownsRevocation: (input) => repository.ownsRevocation(input),
        abandonPendingAuthorization: (input) => repository.abandonPendingAuthorization(input),
      },
      flowReceipts: receipts,
      stageRevocationArtifact: (input) => new RevocationArtifactStager(secretsOf).stage(input),
      connectionService,
      credentials: secretsOf,
      plugin,
      transport: { authority, revoke: async () => {} },
      lease: new ConnectionAuthorizationLease(),
    })
  const grantOf = (workspace: string, accessToken: string) => ({
    configuration: {
      version: 1 as const,
      workspaceId: workspace,
      workspaceName: workspace,
      workspaceIcon: null,
      botId: `bot-${workspace}`,
    },
    credential: { version: 1 as const, accessToken, refreshToken: null, expiresAt: null, tokenRevision: 1 },
    displayName: workspace,
  })
  async function install(
    workspace: string,
    options: {
      target?: { id: string; materialRevision: string }
      fails?: boolean
      afterExchange?: () => Promise<void>
    } = {}
  ) {
    const { target } = options
    failInstall = options.fails ?? false
    await authorizerFor('local').install({
      userId,
      exchange: async () => {
        const accessToken = provider.authorize(workspace)
        await options.afterExchange?.()
        return grantOf(workspace, accessToken)
      },
      intent: {
        stateHash: 'hash',
        localFlowId: null,
        authority: 'local',
        completionHandleHash: null,
        recoveryExpiresAt: null,
        providerKey: PROVIDER,
        userId,
        intent: target ? 'reconnect' : 'connect',
        connectionId: target?.id ?? null,
        expectedMaterialRevision: target?.materialRevision ?? null,
        redirectUri: 'https://ficus.example/callback',
        returnTo: '/settings/integrations',
        expiresAt: new Date(),
        createdAt: new Date(),
      } satisfies OAuthStateRecord,
    })
  }
  /** What Core stores when a person sets off to the provider through the hosted broker. */
  async function startHosted(): Promise<string> {
    const localFlowId = crypto.randomUUID()
    await states.create({
      stateHash: new Bun.CryptoHasher('sha256').update(localFlowId).digest('hex'),
      localFlowId,
      authority: 'platform_broker',
      providerKey: PROVIDER,
      userId,
      intent: 'connect',
      connectionId: null,
      expectedMaterialRevision: null,
      redirectUri: 'https://ficus.example/callback',
      returnTo: '/settings/integrations',
      expiresAt: new Date(Date.now() + 10 * 60_000),
    })
    return localFlowId
  }
  const handleHash = 'a'.repeat(64)
  const claimHosted = (localFlowId: string) =>
    states.claimByFlow({ localFlowId, providerKey: PROVIDER, userId, authority: 'platform_broker', handleHash })
  /** The browser is back: Core redeems the token that the Platform got from the provider earlier. */
  async function completeHosted(localFlowId: string, workspace: string, token: string) {
    const intent = (await claimHosted(localFlowId))!
    await authorizerFor('platform_broker').install({ userId, intent, exchange: async () => grantOf(workspace, token) })
    expect(await states.finishByFlow({ localFlowId, handleHash })).toBe(true)
  }
  /** A hosted account that was connected and removed again, so its grant waits to be revoked. */
  async function removedHostedAccount(workspace: string): Promise<string> {
    const token = provider.authorize(workspace)
    await completeHosted(await startHosted(), workspace, token)
    await connectionService.remove((await accounts())[0]!.id)
    expect(await jobs()).toMatchObject([{ clientAuthority: 'platform_broker' }])
    return token
  }

  /** Works through this file's due jobs. */
  async function revokeRetired() {
    const refs = (await jobs()).map((job) => job.credentialRef)
    const worker = new IntegrationRevocationWorker({
      repository: new DbIntegrationRevocationRepository(refs),
      credentials: secretsOf,
      connections: repository,
      hasOpenBrokerAuthorization: (key) => states.hasOpenBrokerAuthorization(key),
      lease: new ConnectionAuthorizationLease(),
      resolvePlugin: () => plugin as never,
      revocationTransports: {
        resolve: (authority) => ({ authority, revoke: ({ token }) => provider.revoke(token) }),
      },
      audit: new DbIntegrationAuditRecorder(),
    })
    while (refs.length && (await worker.runOnce())) {
      // Drain.
    }
  }
  return {
    provider,
    connectionService,
    receipts,
    install,
    startHosted,
    claimHosted,
    completeHosted,
    removedHostedAccount,
    revokeRetired,
  }
}

const jobs = () =>
  db.select().from(integrationRevocationJobs).where(eq(integrationRevocationJobs.providerKey, PROVIDER))

/** Lets waiting jobs run now instead of after their delay. */
const makeDue = () =>
  db
    .update(integrationRevocationJobs)
    .set({ nextAttemptAt: new Date(0) })
    .where(eq(integrationRevocationJobs.providerKey, PROVIDER))

const past = new Date(Date.now() - 60_000)
const setState = (localFlowId: string, values: { expiresAt?: Date; recoveryExpiresAt?: Date }) =>
  db.update(integrationOauthStates).set(values).where(eq(integrationOauthStates.localFlowId, localFlowId))

async function accounts() {
  const rows = await db
    .select()
    .from(integrationConnections)
    .where(eq(integrationConnections.providerKey, PROVIDER))
    .orderBy(integrationConnections.displayName)
  return rows.map((row) => ({
    ...row,
    token: parseOAuthCredential(getSecretStore().get(row.credentialRef)).accessToken,
  }))
}

async function skipReasons(connectionId: string) {
  const rows = await db
    .select({
      action: integrationAuditEvents.action,
      code: integrationAuditEvents.code,
      at: integrationAuditEvents.createdAt,
    })
    .from(integrationAuditEvents)
    .where(eq(integrationAuditEvents.connectionId, connectionId))
  return rows.filter((row) => row.action === 'oauth_revoke_skipped' && row.at >= startedAt).map((row) => row.code)
}

function gate() {
  let open!: () => void
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { open, opened }
}

test('a failed reconnect that got the same token leaves the account connected', async () => {
  const { provider, install, revokeRetired } = harness()
  await install('w1')
  const [before] = await accounts()

  await expect(install('w1', { target: before!, fails: true })).rejects.toThrow('Reconnect target changed')
  expect(await jobs()).toHaveLength(1)
  await revokeRetired()

  expect(provider.revoked).toEqual([])
  expect(await accounts()).toMatchObject([{ id: before!.id, token: before!.token, enabled: true }])
  expect(provider.isValid(before!.token)).toBe(true)
  expect(await jobs()).toEqual([])
  expect(await skipReasons(before!.id)).toEqual(['token_in_use'])
})

test('a successful reconnect that got the same token leaves the account connected', async () => {
  const { provider, install, revokeRetired } = harness()
  await install('w1')
  const [before] = await accounts()

  await install('w1', { target: before! })
  expect(await jobs()).toMatchObject([{ credentialRef: before!.credentialRef }])
  await revokeRetired()

  const [after] = await accounts()
  expect(provider.revoked).toEqual([])
  expect(provider.isValid(after!.token)).toBe(true)
  expect(after!.credentialRef).not.toBe(before!.credentialRef)
  expect(await jobs()).toEqual([])
})

test('an older token of the installation waits until the account is removed, then both are revoked', async () => {
  const { provider, install, revokeRetired, connectionService } = harness()
  await install('w1')
  const [before] = await accounts()
  provider.freshTokens = true
  await install('w1', { target: before! })
  await revokeRetired()

  const [after] = await accounts()
  expect(after!.token).not.toBe(before!.token)
  expect(provider.revoked).toEqual([])
  expect(provider.isValid(after!.token)).toBe(true)
  expect(await jobs()).toMatchObject([{ lastErrorCode: 'installation_in_use', attempts: 0, terminalAt: null }])
  expect(await skipReasons(after!.id)).toEqual(['installation_in_use'])

  expect(await connectionService.remove(after!.id)).toEqual({})
  await revokeRetired()
  expect([...provider.revoked].sort()).toEqual([before!.token, after!.token].sort())
  expect(await jobs()).toEqual([])
})

test('a retired grant is revoked while an account of another workspace stays connected', async () => {
  const { provider, install, revokeRetired, connectionService } = harness()
  await install('w1')
  await install('w2')
  const [first, second] = await accounts()

  expect(await connectionService.remove(first!.id)).toEqual({})
  await revokeRetired()

  expect(provider.revoked).toEqual([first!.token])
  expect(provider.isValid(second!.token)).toBe(true)
})

test('of two accounts in one workspace, removing the first keeps the token and says so; the second ends it', async () => {
  const { provider, install, revokeRetired, connectionService } = harness()
  await install('w1')
  await install('w1')
  const [first, second] = await accounts()
  expect(second!.token).toBe(first!.token)

  expect(await connectionService.remove(first!.id)).toEqual({ accessKeptFor: second!.displayName })
  await revokeRetired()
  expect(provider.revoked).toEqual([])
  expect(await skipReasons(second!.id)).toEqual(['token_in_use'])

  expect(await connectionService.remove(second!.id)).toEqual({})
  await revokeRetired()
  expect(provider.revoked).toEqual([first!.token])
})

test('two accounts in one workspace with different tokens also say that the access stays', async () => {
  const { provider, install, connectionService } = harness()
  await install('w1')
  provider.freshTokens = true
  await install('w1')
  const [first, second] = await accounts()
  expect(second!.token).not.toBe(first!.token)

  expect(await connectionService.remove(first!.id)).toEqual({ accessKeptFor: second!.displayName })
})

test('connecting again before a queued revocation runs keeps the new account connected', async () => {
  const { provider, install, revokeRetired, connectionService } = harness()
  await install('w1')
  await connectionService.remove((await accounts())[0]!.id)
  expect(await jobs()).toHaveLength(1)

  await install('w1')
  await revokeRetired()

  expect(provider.revoked).toEqual([])
  expect(provider.isValid((await accounts())[0]!.token)).toBe(true)
})

test('self-hosted: a revocation waits for a connect that already received the token', async () => {
  const { provider, install, revokeRetired, connectionService } = harness()
  await install('w1')
  await connectionService.remove((await accounts())[0]!.id)

  let worker: Promise<void> | undefined
  await install('w1', {
    // The provider has answered with the old token, and no connection holds it yet.
    afterExchange: async () => {
      worker = revokeRetired()
      await Bun.sleep(300)
      expect(provider.revoked).toEqual([])
    },
  })
  await worker

  expect(provider.revoked).toEqual([])
  expect(provider.isValid((await accounts())[0]!.token)).toBe(true)
})

test('self-hosted: a connect waits for a revocation that is on its way, and gets a new token', async () => {
  const { provider, install, revokeRetired, connectionService } = harness()
  await install('w1')
  const [old] = await accounts()
  await connectionService.remove(old!.id)
  const calling = gate()
  const answer = gate()
  provider.beforeRevoke = async () => {
    calling.open()
    await answer.opened
  }

  const worker = revokeRetired()
  await calling.opened
  let exchanged = false
  const connecting = install('w1', {
    afterExchange: async () => {
      exchanged = true
    },
  })
  await Bun.sleep(300)
  expect(exchanged).toBe(false)
  answer.open()
  await Promise.all([worker, connecting])

  const [account] = await accounts()
  expect(account!.token).not.toBe(old!.token)
  expect(provider.isValid(account!.token)).toBe(true)
})

test('hosted: a token that the Platform already received is not revoked before Core redeems it', async () => {
  const h = harness()
  const old = await h.removedHostedAccount('w1')
  const flow = await h.startHosted()
  // The Platform exchanges the code now, before any install in Core takes the lease.
  const token = h.provider.authorize('w1')
  expect(token).toBe(old)

  await h.revokeRetired()
  expect(h.provider.revoked).toEqual([])
  expect(await jobs()).toMatchObject([{ lastErrorCode: 'authorization_in_progress', attempts: 0 }])

  await h.completeHosted(flow, 'w1', token)
  await makeDue()
  await h.revokeRetired()
  const [account] = await accounts()
  expect(account).toMatchObject({ token, enabled: true })
  expect(h.provider.revoked).toEqual([])
  expect(h.provider.isValid(token)).toBe(true)
  expect(await jobs()).toEqual([])
  expect(await skipReasons(account!.id)).toEqual(['token_in_use'])
})

test('hosted: an abandoned authorization holds the revocation up only until it expires', async () => {
  const h = harness()
  const old = await h.removedHostedAccount('w1')
  const flow = await h.startHosted()
  await h.revokeRetired()
  expect(h.provider.revoked).toEqual([])

  await setState(flow, { expiresAt: past })
  await makeDue()
  await h.revokeRetired()
  expect(h.provider.revoked).toEqual([old])
  expect(await jobs()).toEqual([])
})

test.each(['its recovery period ends', 'it fails for good'])(
  'hosted: a claimed authorization that can still be retried holds the revocation up until %s',
  async (ending) => {
    const h = harness()
    const old = await h.removedHostedAccount('w1')
    const flow = await h.startHosted()
    await h.claimHosted(flow)
    await setState(flow, { expiresAt: past })
    await h.revokeRetired()
    expect(h.provider.revoked).toEqual([])

    if (ending === 'it fails for good') await h.receipts.markTerminal(flow, 'completion_not_found')
    else await setState(flow, { recoveryExpiresAt: past })
    await makeDue()
    await h.revokeRetired()
    expect(h.provider.revoked).toEqual([old])
  }
)
