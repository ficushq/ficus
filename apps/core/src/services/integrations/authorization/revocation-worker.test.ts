import { describe, expect, test } from 'bun:test'
import type { ProviderValidation } from '../types'
import { ConnectionLeaseUnavailableError } from './connection-lease'
import { serializeOAuthCredential } from './credential-bundle'
import { IntegrationRevocationWorker, type IntegrationRevocationRepository } from './revocation-worker'
import { OAuthTransportError } from './transport'
import { PlatformRequestError } from '../../platform/instance-client'
import { oauthPluginView } from '../oauth-plugin-view'
import type { IntegrationPluginV1, ManagedOAuthDriver } from '../plugin'

const HOUR = 60 * 60_000
const bundle = (accessToken: string, changes: { refreshToken?: string; expiresAt?: string } = {}) =>
  serializeOAuthCredential({
    version: 1,
    accessToken,
    refreshToken: changes.refreshToken ?? null,
    expiresAt: changes.expiresAt ?? null,
    tokenRevision: 1,
  })

interface HarnessOptions {
  lastErrorCode?: string
  /** How many times the job's lease can be renewed; without a limit by default. */
  renewals?: number
  /** The retired grant. */
  grant?: string
  /** Live connections, with what each one stores. */
  live?: Array<{ id: string; stored: string; kind?: 'manual' | 'oauth2'; ref?: string; installation?: string }>
  /** What the provider says about the retired token, for a connection of this installation. */
  validate?: (installation: string) => ProviderValidation
  lease?: { runExclusive<T>(resource: string, operation: () => Promise<T>): Promise<T> }
  listFails?: boolean
  authority?: 'local' | 'platform_broker'
  authorizing?: boolean
}

function createHarness(error?: Error, options: HarnessOptions = {}) {
  const job = {
    id: 'job-1',
    providerKey: 'notion',
    adapterVersion: 1,
    clientAuthority: options.authority ?? ('local' as const),
    credentialRef: '__integration-credential:test',
    authorizationFlowId: null,
    attempts: 0,
    lastErrorCode: options.lastErrorCode ?? null,
    leaseToken: 'lease-1',
  }
  const completed: string[] = []
  const failed: Array<{ code: string; attempts: number }> = []
  const delays: number[] = []
  const leased: string[] = []
  let renewals = 0
  const live = (options.live ?? []).map((entry) => ({
    ...entry,
    ref: entry.ref ?? `live:${entry.id}`,
    kind: entry.kind ?? ('oauth2' as const),
  }))
  const cleanup: string[] = []
  const audits: unknown[] = []
  const revokeCalls: Array<{ providerKey: string; credentialRef: string; token: string }> = []
  let claimed = false
  const repository: IntegrationRevocationRepository = {
    claim: async () => {
      if (claimed) return null
      claimed = true
      return job
    },
    renew: async () => ++renewals <= (options.renewals ?? Infinity),
    complete: async (claimed) => {
      completed.push(claimed.id)
      cleanup.push(claimed.credentialRef)
    },
    fail: async (input) => {
      failed.push({ code: input.code, attempts: input.attempts })
      delays.push(input.backoffMs)
    },
    failTerminal: async (input) => void failed.push({ code: input.code, attempts: input.attempts }),
  }
  const worker = new IntegrationRevocationWorker({
    repository,
    connections: {
      list: async () => {
        if (options.listFails) throw new Error('database unavailable')
        return live.map((entry) => ({
          id: entry.id,
          displayName: entry.id,
          credentialRef: entry.ref,
          authorizationKind: entry.kind,
          configuration: { installation: entry.installation ?? 'one' },
        }))
      },
    },
    hasOpenBrokerAuthorization: async () => options.authorizing ?? false,
    lease: options.lease ?? {
      runExclusive: (resource, operation) => {
        leased.push(resource)
        return operation()
      },
    },
    credentials: {
      refreshKey: async () => undefined,
      get: (key) =>
        live.find((entry) => entry.ref === key)?.stored ??
        options.grant ??
        bundle('access-TOKEN-SENTINEL', { refreshToken: 'refresh-TOKEN-SENTINEL' }),
    },
    resolvePlugin: () => ({
      authorization: {
        kind: 'oauth2',
        adapter: 'notion',
        ...(options.validate
          ? {
              installation: (value: unknown) => ({ id: (value as { installation: string }).installation }),
              validate: async (input: { configuration: unknown }) =>
                options.validate!((input.configuration as { installation: string }).installation),
            }
          : {}),
      },
      connection: { parseConfiguration: (value: unknown) => value },
      classifyError: (value: unknown) =>
        value instanceof Error && value.message === 'invalid_grant'
          ? { code: 'invalid_grant', retryable: false }
          : { code: 'provider_unavailable', retryable: true },
    }),
    revocationTransports: {
      resolve: () => ({
        authority: 'local',
        revoke: async (input) => {
          revokeCalls.push(input)
          if (error) throw error
        },
      }),
    },
    audit: { record: async (event) => void audits.push(event) },
    uuid: () => 'lease-1',
    now: () => new Date('2026-08-29T00:00:00.000Z'),
  })
  return { worker, completed, failed, delays, leased, cleanup, audits, revokeCalls }
}

describe('IntegrationRevocationWorker', () => {
  test('revokes remotely before scheduling local credential cleanup', async () => {
    const harness = createHarness()
    expect(await harness.worker.runOnce()).toBe(true)
    expect(harness.cleanup).toEqual(['__integration-credential:test'])
    expect(harness.completed).toEqual(['job-1'])
    expect(harness.failed).toEqual([])
    expect(harness.revokeCalls).toEqual([
      {
        providerKey: 'notion',
        credentialRef: '__integration-credential:test',
        token: 'access-TOKEN-SENTINEL',
      },
    ])
    expect(JSON.stringify(harness.audits)).not.toContain('TOKEN-SENTINEL')
  })

  test('missing local client credentials retain the job with oauth_app_unconfigured', async () => {
    const harness = createHarness(new OAuthTransportError('oauth_app_unconfigured'))
    expect(await harness.worker.runOnce()).toBe(true)
    expect(harness.cleanup).toEqual([])
    expect(harness.completed).toEqual([])
    expect(harness.failed).toEqual([{ code: 'oauth_app_unconfigured', attempts: 1 }])
  })

  test('transient provider failure retains the job and secret for backoff', async () => {
    const harness = createHarness(new Error('raw provider body TOKEN-SENTINEL'))
    expect(await harness.worker.runOnce()).toBe(true)
    expect(harness.cleanup).toEqual([])
    expect(harness.completed).toEqual([])
    expect(harness.failed).toEqual([{ code: 'provider_unavailable', attempts: 1 }])
    expect(JSON.stringify(harness.audits)).not.toContain('TOKEN-SENTINEL')
  })

  test('a nonretryable terminal broker outcome completes and cleans up without leaking tokens', async () => {
    const harness = createHarness(new PlatformRequestError('already_revoked', false, 409))
    expect(await harness.worker.runOnce()).toBe(true)
    expect(harness.cleanup).toEqual(['__integration-credential:test'])
    expect(harness.completed).toEqual(['job-1'])
    expect(harness.failed).toEqual([])
    expect(harness.audits).toEqual([expect.objectContaining({ outcome: 'succeeded', code: 'already_revoked' })])
    expect(JSON.stringify(harness.audits)).not.toContain('TOKEN-SENTINEL')
  })

  test('a retryable broker outcome retains the job and credential with its safe code', async () => {
    const harness = createHarness(new PlatformRequestError('broker_unavailable', true, 503))
    expect(await harness.worker.runOnce()).toBe(true)
    expect(harness.cleanup).toEqual([])
    expect(harness.completed).toEqual([])
    expect(harness.failed).toEqual([{ code: 'broker_unavailable', attempts: 1 }])
    expect(harness.audits).toEqual([expect.objectContaining({ outcome: 'failed', code: 'broker_unavailable' })])
    expect(JSON.stringify(harness.audits)).not.toContain('TOKEN-SENTINEL')
  })

  test.each(['invalid_grant', 'invalid_auth', 'already_revoked'])(
    'retryable broker %s body retains the revocation job and credential',
    async (code) => {
      const harness = createHarness(new PlatformRequestError(code, true, 503))
      expect(await harness.worker.runOnce()).toBe(true)
      expect(harness.cleanup).toEqual([])
      expect(harness.completed).toEqual([])
      expect(harness.failed).toEqual([{ code, attempts: 1 }])
    }
  )

  test('routes revocation by persisted job authority rather than current deployment authority', async () => {
    let brokerCalls = 0
    let localCalls = 0
    let completed = false
    const repository: IntegrationRevocationRepository = {
      claim: async () => ({
        id: 'job-cross-authority',
        providerKey: 'notion',
        adapterVersion: 1,
        clientAuthority: 'platform_broker',
        credentialRef: '__integration-credential:historical',
        authorizationFlowId: null,
        attempts: 0,
        lastErrorCode: null,
        leaseToken: 'lease-cross-authority',
      }),
      renew: async () => true,
      complete: async () => void (completed = true),
      fail: async () => undefined,
      failTerminal: async () => undefined,
    }
    const worker = new IntegrationRevocationWorker({
      connections: { list: async () => [] },
      hasOpenBrokerAuthorization: async () => false,
      lease: { runExclusive: (_resource, operation) => operation() },
      repository,
      credentials: {
        refreshKey: async () => undefined,
        get: () =>
          serializeOAuthCredential({
            version: 1,
            accessToken: 'historical-access',
            refreshToken: null,
            expiresAt: null,
            tokenRevision: 1,
          }),
      },
      resolvePlugin: () => ({
        authorization: { kind: 'oauth2', adapter: 'notion' },
        classifyError: () => ({ code: 'provider_unavailable', retryable: true }),
      }),
      revocationTransports: {
        resolve: (authority) => ({
          authority,
          revoke: async () => {
            if (authority === 'platform_broker') brokerCalls += 1
            else localCalls += 1
          },
        }),
      },
    })

    expect(await worker.runOnce()).toBe(true)
    expect(brokerCalls).toBe(1)
    expect(localCalls).toBe(0)
    expect(completed).toBe(true)
  })

  test('already-invalid credentials are terminal success and proceed to cleanup', async () => {
    const harness = createHarness(new Error('invalid_grant'))
    expect(await harness.worker.runOnce()).toBe(true)
    expect(harness.cleanup).toEqual(['__integration-credential:test'])
    expect(harness.completed).toEqual(['job-1'])
  })

  test('a manual+managed provider (Slack-shaped) broker row resolves through the OAuth view and revokes', async () => {
    // Mirrors the real wiring in runtime.ts: resolvePlugin runs the registered
    // plugin through oauthPluginView(plugin, job.clientAuthority) so a manual
    // plugin's managed driver still gets its remote revoke call for a
    // broker-authority job, while its "kind" everywhere else stays 'manual'.
    const managed: ManagedOAuthDriver<{ version: 1 }> = {
      kind: 'oauth2',
      adapter: 'slack',
      authorities: ['platform_broker'],
      identity: () => ({ teamId: 'T1' }),
      validate: async () => ({ ok: true, grantedScopes: [] }),
    }
    const manualWithManagedPlugin: IntegrationPluginV1<{ version: 1 }, { botToken: string }> = {
      manifestVersion: 1,
      key: 'slack',
      adapterVersion: 1,
      presentation: {
        label: 'Slack',
        description: 'Slack',
        icon: 'slack',
        connectionMode: 'channel',
        assignable: false,
        requiredCapabilities: [],
      },
      connection: {
        parseConfiguration: (value) => value as { version: 1 },
        safeConfiguration: (value) => value,
        credential: { parse: (value) => value as { botToken: string }, serialize: (value) => JSON.stringify(value) },
      },
      authorization: { kind: 'manual', managed },
      runtime: {
        provider: {
          key: 'slack',
          adapterVersion: 1,
          parseConfig: (value) => value as { version: 1 },
          validate: async () => ({ ok: true, grantedScopes: [] }),
          capabilities: {},
        },
      },
      sandbox: {
        packages: [],
        setupSteps: [],
        initHooks: [],
        readiness: [],
        skills: [],
        extensions: [],
        protectedBindings: [],
      },
      lifecycle: { refresh: false, revoke: false },
      classifyError: () => ({ code: 'provider_unavailable', retryable: true }),
    }
    const resolvedAuthorities: string[] = []
    let completed = false
    const revokeCalls: Array<{ providerKey: string; credentialRef: string; token: string }> = []
    const repository: IntegrationRevocationRepository = {
      claim: async () => ({
        id: 'job-slack-managed',
        providerKey: 'slack',
        adapterVersion: 1,
        clientAuthority: 'platform_broker',
        credentialRef: '__integration-credential:slack-managed',
        authorizationFlowId: null,
        attempts: 0,
        lastErrorCode: null,
        leaseToken: 'lease-slack-managed',
      }),
      renew: async () => true,
      complete: async () => void (completed = true),
      fail: async () => undefined,
      failTerminal: async () => undefined,
    }
    const worker = new IntegrationRevocationWorker({
      connections: { list: async () => [] },
      hasOpenBrokerAuthorization: async () => false,
      lease: { runExclusive: (_resource, operation) => operation() },
      repository,
      credentials: {
        refreshKey: async () => undefined,
        get: () =>
          serializeOAuthCredential({
            version: 1,
            accessToken: 'xoxb-managed-token',
            refreshToken: null,
            expiresAt: null,
            tokenRevision: 1,
          }),
      },
      resolvePlugin: (providerKey, adapterVersion, clientAuthority) => {
        resolvedAuthorities.push(clientAuthority)
        return providerKey === 'slack' && adapterVersion === 1
          ? oauthPluginView(manualWithManagedPlugin, clientAuthority)
          : undefined
      },
      revocationTransports: {
        resolve: () => ({
          authority: 'platform_broker',
          revoke: async (input) => {
            revokeCalls.push(input)
          },
        }),
      },
    })

    expect(await worker.runOnce()).toBe(true)
    expect(resolvedAuthorities).toEqual(['platform_broker'])
    expect(revokeCalls).toEqual([
      { providerKey: 'slack', credentialRef: '__integration-credential:slack-managed', token: 'xoxb-managed-token' },
    ])
    expect(completed).toBe(true)
  })
})

describe('a retired grant and the live connections of its provider', () => {
  const same = (): ProviderValidation => ({ ok: true, grantedScopes: [] })
  const other = (): ProviderValidation => ({ ok: false, code: 'workspace_identity_mismatch' })
  const invalid = (): ProviderValidation => ({ ok: false, code: 'invalid_auth' })
  const newer = { id: 'live-1', stored: bundle('newer') }

  test.each([
    ['an OAuth connection with the same access token', bundle('access-TOKEN-SENTINEL'), 'oauth2'],
    [
      'an OAuth connection with the same refresh token',
      bundle('x', { refreshToken: 'refresh-TOKEN-SENTINEL' }),
      'oauth2',
    ],
    ['a manual connection with the same bot token', '{"botToken":"access-TOKEN-SENTINEL"}', 'manual'],
    ['a manual connection with the same bare key', 'access-TOKEN-SENTINEL', 'manual'],
  ] as const)('%s keeps the token, and only the copy is deleted', async (_name, stored, kind) => {
    const h = createHarness(undefined, { live: [{ id: 'live-1', stored, kind }] })
    expect(await h.worker.runOnce()).toBe(true)
    expect(h.revokeCalls).toEqual([])
    expect(h.completed).toEqual(['job-1'])
    expect(h.audits).toEqual([
      expect.objectContaining({ action: 'oauth_revoke_skipped', code: 'token_in_use', connectionId: 'live-1' }),
    ])
    expect(JSON.stringify(h.audits)).not.toContain('TOKEN-SENTINEL')
  })

  test('a connection that still points at this credential keeps it stored', async () => {
    const h = createHarness(undefined, {
      live: [{ id: 'live-1', stored: bundle('access-TOKEN-SENTINEL'), ref: '__integration-credential:test' }],
    })
    await h.worker.runOnce()
    expect(h.revokeCalls).toEqual([])
    expect(h.cleanup).toEqual([])
    expect(h.failed).toEqual([{ code: 'credential_in_use', attempts: 0 }])
  })

  test('another token of an installation in use waits, and does not count as a failure', async () => {
    const h = createHarness(undefined, { live: [newer], validate: same })
    await h.worker.runOnce()
    expect(h.revokeCalls).toEqual([])
    expect(h.cleanup).toEqual([])
    expect(h.failed).toEqual([{ code: 'installation_in_use', attempts: 0 }])
    expect(h.delays).toEqual([24 * HOUR])
    expect(h.audits).toEqual([expect.objectContaining({ code: 'installation_in_use', connectionId: 'live-1' })])
  })

  test('the reason for waiting is recorded once, not on every look', async () => {
    const h = createHarness(undefined, { live: [newer], validate: same, lastErrorCode: 'installation_in_use' })
    await h.worker.runOnce()
    expect(h.failed).toHaveLength(1)
    expect(h.audits).toEqual([])
  })

  test('every live connection is compared, not only the first', async () => {
    const h = createHarness(undefined, {
      live: [
        { id: 'live-1', stored: bundle('a'), installation: 'one' },
        { id: 'live-2', stored: bundle('b'), installation: 'two' },
      ],
      validate: (installation) => (installation === 'two' ? same() : other()),
    })
    await h.worker.runOnce()
    expect(h.revokeCalls).toEqual([])
    expect(h.audits).toEqual([expect.objectContaining({ connectionId: 'live-2' })])
  })

  test('a grant of an installation nobody uses is revoked', async () => {
    const h = createHarness(undefined, {
      live: [newer, { id: 'live-2', stored: 'an-api-key', kind: 'manual' }],
      validate: other,
    })
    await h.worker.runOnce()
    expect(h.revokeCalls).toHaveLength(1)
    expect(h.completed).toEqual(['job-1'])
    expect(h.leased).toEqual(['revocation:notion'])
  })

  test('a provider with independent tokens revokes a different token of the same account', async () => {
    const h = createHarness(undefined, { live: [newer] })
    await h.worker.runOnce()
    expect(h.revokeCalls).toHaveLength(1)
  })

  test('a token the provider already refuses needs no revocation', async () => {
    const h = createHarness(undefined, { live: [newer], validate: invalid })
    await h.worker.runOnce()
    expect(h.revokeCalls).toEqual([])
    expect(h.completed).toEqual(['job-1'])
    expect(h.audits).toEqual([expect.objectContaining({ action: 'oauth_revoke', code: 'invalid_auth' })])
  })

  test('an expired access token with a refresh token waits, because its installation is unknown', async () => {
    const h = createHarness(undefined, {
      grant: bundle('old', { refreshToken: 'old-refresh', expiresAt: '2026-08-28T00:00:00.000Z' }),
      live: [newer],
      validate: invalid,
    })
    await h.worker.runOnce()
    expect(h.revokeCalls).toEqual([])
    expect(h.failed).toEqual([{ code: 'installation_unknown', attempts: 0 }])
  })

  test.each([
    [
      'the provider cannot answer',
      { validate: () => ({ ok: false, code: 'provider_unavailable' }) },
      'provider_unavailable',
    ],
    ['the connections cannot be read', { listFails: true }, 'usage_check_failed'],
    [
      'an install holds the lease',
      { lease: { runExclusive: () => Promise.reject(new ConnectionLeaseUnavailableError()) } },
      'revocation_lease_unavailable',
    ],
  ] as Array<[string, HarnessOptions, string]>)('nothing is revoked when %s', async (_name, options, code) => {
    const h = createHarness(undefined, { live: [newer], ...options })
    await h.worker.runOnce()
    expect(h.revokeCalls).toEqual([])
    expect(h.completed).toEqual([])
    expect(h.failed).toEqual([{ code, attempts: 1 }])
  })

  test.each(['capability_or_resource_denied', 'invalid_response'])(
    'an answer that will not change (%s) waits instead of being retried',
    async (code) => {
      const h = createHarness(undefined, { live: [newer], validate: () => ({ ok: false, code }) })
      await h.worker.runOnce()
      expect(h.revokeCalls).toEqual([])
      expect(h.failed).toEqual([{ code: 'installation_unknown', attempts: 0 }])
      expect(h.delays).toEqual([24 * HOUR])
    }
  )

  test('a grant of the hosted app waits a minute for an open hosted authorization', async () => {
    const h = createHarness(undefined, { validate: other, authority: 'platform_broker', authorizing: true })
    await h.worker.runOnce()
    expect(h.revokeCalls).toEqual([])
    expect(h.cleanup).toEqual([])
    expect(h.failed).toEqual([{ code: 'authorization_in_progress', attempts: 0 }])
    expect(h.delays).toEqual([60_000])
    expect(h.audits).toEqual([
      expect.objectContaining({ action: 'oauth_revoke_skipped', code: 'authorization_in_progress' }),
    ])
  })

  test.each([
    ['a grant of a self-hosted app', { validate: other, authority: 'local', authorizing: true }],
    ['a provider with independent tokens', { authority: 'platform_broker', authorizing: true }],
  ] as Array<[string, HarnessOptions]>)('%s does not wait for a hosted authorization', async (_name, options) => {
    const h = createHarness(undefined, options)
    await h.worker.runOnce()
    expect(h.revokeCalls).toHaveLength(1)
  })

  test('a job whose lease ran out while it waited is left to its next owner', async () => {
    const h = createHarness(undefined, { renewals: 0 })
    expect(await h.worker.runOnce()).toBe(true)
    expect(h.revokeCalls).toEqual([])
    expect(h.completed).toEqual([])
    expect(h.failed).toEqual([])
  })
  test('the lease is renewed after each provider answer, and nothing is revoked once it is lost', async () => {
    const live = ['a', 'b'].map((id) => ({ id, stored: bundle(id) }))
    const kept = createHarness(undefined, { live, validate: other, renewals: 3 })
    await kept.worker.runOnce()
    expect(kept.revokeCalls).toHaveLength(1)

    const lost = createHarness(undefined, { live, validate: other, renewals: 2 })
    expect(await lost.worker.runOnce()).toBe(true)
    expect(lost.revokeCalls).toEqual([])
    expect(lost.completed).toEqual([])
    expect(lost.failed).toEqual([])
  })
})
