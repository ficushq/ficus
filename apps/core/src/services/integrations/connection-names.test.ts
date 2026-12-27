import { useEnabledIntegrationFixtures } from '../../test-utils/enabled-integrations'
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { eq, inArray, like, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import {
  db,
  integrationConnections,
  integrationCredentialCleanupJobs,
  integrationRevocationJobs,
  secrets,
  users,
} from '../../db'
import { createPostgresConnection, getDirectConnectionString } from '../../db/connection'
import { createIntegrationsRouter, type IntegrationRoutesService } from '../../routes/integrations'
import { getSecretStore, resetSecretStore } from '../secrets'
import { OAuthConnectionAuthorizer } from './authorization/connection-authorizer'
import { parseOAuthCredential } from './authorization/credential-bundle'
import { RevocationArtifactStager } from './authorization/revocation-artifact-stager'
import type { OAuthStateRecord } from './authorization/state-repository'
import { firstFreeConnectionName, reconnectedConnectionName } from './connection-names'
import { IntegrationConnectionService } from './connection-service'
import { DbIntegrationConnectionRepository } from './db-connection-repository'
import { createNotionPlugin } from './notion/plugin'

// Provider keys of this file only, so that rows other files leave behind cannot matter.
const OAUTH = 'names-oauth'
const MANUAL = 'names-manual'
const NAME_INDEX = 'uq_integration_connections_provider_display_name'
useEnabledIntegrationFixtures(OAUTH, MANUAL)

const CREDENTIALS = '\\_\\_integration-credential:%'
let userId: string
let priorCredentials: string[] = []
let createdIndex = false
let priorKey: string | undefined

async function credentialKeys(): Promise<string[]> {
  return (await db.select({ key: secrets.key }).from(secrets).where(like(secrets.key, CREDENTIALS))).map(
    (row) => row.key
  )
}

beforeAll(async () => {
  // Production has this index on every row. `drizzle-kit push` can leave it out of the test database.
  const existing = await db.execute(sql`SELECT 1 FROM pg_indexes WHERE indexname = ${NAME_INDEX}`)
  if (existing.length) return
  await db.execute(
    sql.raw(
      `CREATE UNIQUE INDEX "${NAME_INDEX}" ON "integration_connections" ("provider_key", "display_name") ` +
        `WHERE "provider_key" IN ('${OAUTH}', '${MANUAL}')`
    )
  )
  createdIndex = true
})
afterAll(async () => {
  if (createdIndex) await db.execute(sql.raw(`DROP INDEX "${NAME_INDEX}"`))
})
beforeEach(async () => {
  priorKey = process.env.FICUS_ENCRYPTION_KEY
  process.env.FICUS_ENCRYPTION_KEY = '0123456789abcdef'.repeat(4)
  resetSecretStore()
  await getSecretStore().initialize()
  priorCredentials = await credentialKeys()
  userId = crypto.randomUUID()
  await db.insert(users).values({ id: userId, email: `names-${userId}@example.test` })
})
afterEach(async () => {
  await db.delete(integrationConnections).where(inArray(integrationConnections.providerKey, [OAUTH, MANUAL]))
  await db.delete(integrationRevocationJobs).where(eq(integrationRevocationJobs.providerKey, OAUTH))
  const created = (await credentialKeys()).filter((key) => !priorCredentials.includes(key))
  await db
    .delete(integrationCredentialCleanupJobs)
    .where(inArray(integrationCredentialCleanupJobs.credentialRef, created))
  await db.delete(secrets).where(inArray(secrets.key, created))
  await db.delete(users).where(eq(users.id, userId))
  if (priorKey === undefined) delete process.env.FICUS_ENCRYPTION_KEY
  else process.env.FICUS_ENCRYPTION_KEY = priorKey
  resetSecretStore()
})

interface Workspace {
  id: string
  name: string
  token?: string
}

const credential = (accessToken: string) => ({
  version: 1 as const,
  accessToken,
  refreshToken: null,
  expiresAt: null,
  tokenRevision: 1,
})
const configuration = (workspace: Workspace) => ({
  version: 1 as const,
  workspaceId: workspace.id,
  workspaceName: workspace.name,
  workspaceIcon: null,
  botId: 'bot-1',
})

/**
 * The real repository, connection service and secret store. The provider is a fake, and the lease is left out:
 * it covers one account at a time and limits how many connects of one process overlap.
 */
function harness(options: { afterList?: () => Promise<void> } = {}) {
  const repository = new DbIntegrationConnectionRepository()
  const notion = createNotionPlugin({
    currentBot: async ({ accessToken }) => ({ botId: accessToken === 'refused-token' ? 'another-bot' : 'bot-1' }),
  })
  const plugin = { ...notion, key: OAUTH } as unknown as typeof notion
  const credentials = {
    get: (key: string) => getSecretStore().get(key),
    set: (key: string, value: string, actor: string) => getSecretStore().set(key, value, actor),
    delete: (key: string) => getSecretStore().delete(key),
  }
  const connectionService = new IntegrationConnectionService({
    repository,
    assignments: repository,
    credentials,
    resolveProvider: (key) =>
      key === OAUTH
        ? { ...notion.runtime.provider, key: OAUTH }
        : {
            key: MANUAL,
            adapterVersion: 1,
            parseConfig: () => ({ version: 1 }),
            validate: async () => ({ ok: true, grantedScopes: [] }),
            capabilities: {},
          },
  })
  const authorizer = new OAuthConnectionAuthorizer({
    identity: (value) => ({ workspaceId: value.workspaceId }),
    repository: {
      get: (id) => repository.get(id),
      getByAuthorizationFlow: (id) => repository.getByAuthorizationFlow(id),
      list: async (key) => {
        const rows = await repository.list(key)
        await options.afterList?.()
        return rows
      },
      installAuthorizedMaterial: (input) => repository.installAuthorizedMaterial(input),
      enqueueRevocation: (input) => repository.scheduleRevocation(input),
      ownsRevocation: (input) => repository.ownsRevocation(input),
      abandonPendingAuthorization: (input) => repository.abandonPendingAuthorization(input),
    },
    flowReceipts: {} as never, // Only for flows of the hosted broker.
    stageRevocationArtifact: (input) => new RevocationArtifactStager(getSecretStore()).stage(input),
    connectionService,
    credentials,
    plugin,
    transport: { authority: 'local', revoke: async () => {} },
    lease: { runExclusiveMany: (_resources, operation) => operation() },
  })
  const install = (workspace: Workspace, target?: { id: string; materialRevision: string }) =>
    authorizer.install({
      userId,
      grant: {
        configuration: configuration(workspace),
        credential: credential(workspace.token ?? `token-${workspace.id}`),
        displayName: workspace.name,
      },
      intent: {
        stateHash: 'hash',
        localFlowId: null,
        authority: 'local',
        completionHandleHash: null,
        recoveryExpiresAt: null,
        providerKey: OAUTH,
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
  return { repository, connectionService, install }
}

/** The stored account of a workspace, with the token that Ficus would use for it now. */
async function account(workspaceId: string) {
  const [row] = await db
    .select()
    .from(integrationConnections)
    .where(sql`${integrationConnections.configuration}->>'workspaceId' = ${workspaceId}`)
  const stored = getSecretStore().get(row!.credentialRef)
  return { ...row!, token: stored && parseOAuthCredential(stored).accessToken }
}

/** A second database session, for changes that overlap with the one under test. */
async function withOtherSession(
  run: (session: Awaited<ReturnType<ReturnType<typeof createPostgresConnection>['reserve']>>) => Promise<void>
) {
  const connection = createPostgresConnection(getDirectConnectionString(), { max: 1, onnotice: () => {} })
  try {
    const session = await connection.reserve()
    try {
      await run(session)
    } finally {
      await session`ROLLBACK`
      session.release()
    }
  } finally {
    await connection.end({ timeout: 5 })
  }
}

/** Resolves once some session waits for a lock that `pid` holds. */
async function untilBlockedBy(pid: number) {
  const deadline = Date.now() + 4_000
  while (Date.now() < deadline) {
    const waiting = await db.execute(sql`SELECT 1 FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))`)
    if (waiting.length) return
    await Bun.sleep(10)
  }
  throw new Error('No session waited for the lock')
}

test('reconnecting an account that got a number installs the new authorization and keeps its name', async () => {
  const { install } = harness()
  await install({ id: 'w1', name: 'Acme' })
  await install({ id: 'w2', name: 'Acme' })
  const before = await account('w2')
  expect(before).toMatchObject({ displayName: 'Acme (2)', enabled: true, token: 'token-w2' })

  await install({ id: 'w2', name: 'Acme', token: 'new-token' }, before)

  expect(await account('w2')).toMatchObject({
    id: before.id,
    displayName: 'Acme (2)',
    enabled: true,
    token: 'new-token',
  })
  expect(await account('w1')).toMatchObject({ displayName: 'Acme', token: 'token-w1' })
})

test('a numbered account keeps its name on reconnect even when the plain name is free again', async () => {
  const { install, connectionService } = harness()
  await install({ id: 'w1', name: 'Acme' })
  await install({ id: 'w2', name: 'Acme' })
  await connectionService.remove((await account('w1')).id)

  await install({ id: 'w2', name: 'Acme' }, await account('w2'))

  expect((await account('w2')).displayName).toBe('Acme (2)')
})

test('a reconnect takes a new provider name when it is free and keeps the current name when it is not', async () => {
  const { install } = harness()
  await install({ id: 'w1', name: 'Acme' })
  await install({ id: 'w2', name: 'Globex' })

  await install({ id: 'w2', name: 'Initech', token: 'second-token' }, await account('w2'))
  expect(await account('w2')).toMatchObject({ displayName: 'Initech', token: 'second-token' })

  await install({ id: 'w2', name: 'Acme', token: 'third-token' }, await account('w2'))
  expect(await account('w2')).toMatchObject({ displayName: 'Initech', token: 'third-token' })
})

test('a reconnect survives another account taking its new name at the same moment', async () => {
  const { install } = harness()
  await install({ id: 'w1', name: 'Acme' })
  await install({ id: 'w2', name: 'Globex' })
  const [first, second] = [await account('w1'), await account('w2')]
  await withOtherSession(async (session) => {
    const [{ pid }] = await session<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
    await session`BEGIN`
    await session`UPDATE integration_connections SET display_name = 'Initech' WHERE id = ${first.id}`
    const reconnect = install({ id: 'w2', name: 'Initech', token: 'new-token' }, second)
    await Promise.race([untilBlockedBy(pid), reconnect])
    await session`COMMIT`
    await reconnect
  })
  expect(await account('w2')).toMatchObject({ displayName: 'Globex', token: 'new-token' })
})

test('a reconnect survives a deadlock between two renames', async () => {
  const { install } = harness()
  await install({ id: 'w1', name: 'Acme' })
  await install({ id: 'w2', name: 'Globex' })
  const [first, second] = [await account('w1'), await account('w2')]
  await withOtherSession(async (session) => {
    const [{ pid }] = await session<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
    await session`BEGIN`
    // Postgres ends the session that notices the deadlock first, which must be the reconnect.
    await session`SET LOCAL deadlock_timeout = '30s'`
    await session`UPDATE integration_connections SET display_name = 'Initech' WHERE id = ${first.id}`
    const reconnect = install({ id: 'w2', name: 'Acme', token: 'new-token' }, second)
    await Promise.race([untilBlockedBy(pid), reconnect])
    await session`UPDATE integration_connections SET updated_at = now() WHERE id = ${second.id}`
    await reconnect
  })
  expect(await account('w2')).toMatchObject({ displayName: 'Globex', token: 'new-token' })
})

test('accounts with the same name that are connected at the same moment all get a name of their own', async () => {
  const count = 3
  let listed = 0
  const everyoneListed = Promise.withResolvers<void>()
  const { install } = harness({
    // Every connect picks its name before any of them stores it.
    afterList: async () => {
      if (++listed === count) everyoneListed.resolve()
      await everyoneListed.promise
    },
  })
  const ids = Array.from({ length: count }, (_, index) => `w${index}`)
  await Promise.all(ids.map((id) => install({ id, name: 'Acme' })))

  const accounts = await Promise.all(ids.map(account))
  expect(accounts.map((row) => row.displayName).sort()).toEqual(['Acme', 'Acme (2)', 'Acme (3)'])
  expect(accounts.map((row) => row.token)).toEqual(ids.map((id) => `token-${id}`))
  expect(accounts.every((row) => row.enabled)).toBe(true)
})

test.each([
  ['the provider refuses the new authorization', 'refused-token', false],
  ['the account changed while the person was at the provider', 'new-token', true],
])('a failed reconnect leaves the old authorization working: %s', async (_reason, token, stale) => {
  const { install, connectionService } = harness()
  await install({ id: 'w1', name: 'Acme' })
  const before = await account('w1')
  const materialRevision = stale ? crypto.randomUUID() : before.materialRevision

  await expect(install({ id: 'w1', name: 'Renamed', token }, { id: before.id, materialRevision })).rejects.toThrow()

  expect(await account('w1')).toEqual(before)
  const revoked = await db
    .select({ ref: integrationRevocationJobs.credentialRef })
    .from(integrationRevocationJobs)
    .where(eq(integrationRevocationJobs.providerKey, OAUTH))
  expect(revoked.map((job) => job.ref)).not.toContain(before.credentialRef)
  expect(await connectionService.validate(before.id)).toMatchObject({ enabled: true, authState: 'authenticated' })
})

test('a database failure while a reconnect is stored leaves the old authorization working', async () => {
  const { install, repository, connectionService } = harness()
  await install({ id: 'w1', name: 'Acme' })
  const before = await account('w1')
  // Only the rename may fail quietly. A name longer than the column fails for another reason.
  const failed = repository.installAuthorizedMaterial({
    id: before.id,
    expectedMaterialRevision: before.materialRevision,
    expectedProviderKey: OAUTH,
    expectedAdapterVersion: 1,
    expectedIdentity: { workspaceId: 'w1' },
    configuration: configuration({ id: 'w1', name: 'Renamed' }),
    credentialRef: 'never-stored',
    materialRevision: crypto.randomUUID(),
    displayName: 'x'.repeat(5_000),
    updatedByUserId: userId,
    clientAuthority: 'local',
  })
  await expect(failed).rejects.toThrow()

  expect(await account('w1')).toEqual(before)
  expect(
    await db.select().from(integrationRevocationJobs).where(eq(integrationRevocationJobs.providerKey, OAUTH))
  ).toEqual([])
  expect(await connectionService.validate(before.id)).toMatchObject({ enabled: true, authState: 'authenticated' })
})

function postManualAccount(displayName: string) {
  const { connectionService } = harness()
  const app = new Hono()
  app.use('*', async (c, next) => {
    c.set('identity' as never, { type: 'system', systemTokenId: 'names', name: 'names', scopes: ['*'] } as never)
    await next()
  })
  app.route('/integrations', createIntegrationsRouter(connectionService as unknown as IntegrationRoutesService))
  return app.request('/integrations/connections', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: MANUAL, displayName, credential: 'synthetic-credential' }),
  })
}
const nameTaken = { error: 'An account named “Production” already exists. Choose another name.', code: 'name_taken' }

test('adding an account by hand under a taken name is refused with a clear message and leaves nothing behind', async () => {
  expect((await postManualAccount('Production')).status).toBe(201)
  const stored = await credentialKeys()

  const response = await postManualAccount(' Production ')

  expect(response.status).toBe(409)
  expect(await response.json()).toEqual(nameTaken)
  expect(
    await db.select().from(integrationConnections).where(eq(integrationConnections.providerKey, MANUAL))
  ).toHaveLength(1)
  // The refused credential is not kept: the cleanup worker owns whatever is left of it.
  const left = (await credentialKeys()).filter((key) => !stored.includes(key))
  const cleanups = await db
    .select({ ref: integrationCredentialCleanupJobs.credentialRef })
    .from(integrationCredentialCleanupJobs)
    .where(inArray(integrationCredentialCleanupJobs.credentialRef, left))
  expect(cleanups.map((job) => job.ref).sort()).toEqual(left.sort())
  expect((await postManualAccount('Staging')).status).toBe(201)
})

test('two accounts added by hand under one name at the same moment: one is stored, the other is refused', async () => {
  const responses = await Promise.all([postManualAccount('Production'), postManualAccount('Production')])
  expect(responses.map((response) => response.status).sort()).toEqual([201, 409])
  expect(await responses.find((response) => response.status === 409)!.json()).toEqual(nameTaken)
})

test('a free name is numbered and stays within the length limit', () => {
  expect(firstFreeConnectionName('Acme', [])).toBe('Acme')
  expect(firstFreeConnectionName('Acme', ['Acme', 'Acme (3)'])).toBe('Acme (2)')
  const long = 'x'.repeat(200)
  const numbered = firstFreeConnectionName(long, [long])
  expect(numbered).toBe(`${'x'.repeat(196)} (2)`)
  expect(reconnectedConnectionName({ id: 'id', displayName: numbered }, long)).toBe(numbered)
})

test.each([
  ['Acme (2)', 'Acme', 'Acme (2)'],
  ['Acme (12)', ' Acme ', 'Acme (12)'],
  ['Acme (Growth 1a2b3c4d)', 'Acme', 'Acme (Growth 1a2b3c4d)'],
  ['Acme', '  ', 'Acme'],
  ['Acme', 'Acme (2)', 'Acme (2)'],
  ['Acme (2)', 'Globex', 'Globex'],
  ['Acme (1)', 'Acme', 'Acme'],
  ['Acme (staging)', 'Acme', 'Acme'],
])('reconnecting %p when the provider says %p gives %p', (displayName, providerName, expected) => {
  const current = { id: '1a2b3c4d-0000-4000-8000-000000000000', displayName }
  expect(reconnectedConnectionName(current, providerName)).toBe(expected)
})
