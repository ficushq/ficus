import { afterAll, afterEach, beforeAll, describe, expect, mock, spyOn, test } from 'bun:test'
import { Hono } from 'hono'
import { eq } from 'drizzle-orm'
import {
  agentExtraScopes,
  agents,
  db,
  githubGhcrCapabilities,
  integrationAuditEvents,
  roleAssignments,
  roles,
  squads,
  users,
} from '../db'
import { authzSentinel } from '../middleware/authz-sentinel'
import { csrfProtection } from '../middleware/csrf'
import { BigbrainSetupError } from '../services/integrations/bigbrain/local-setup'
import { managedVaultStore } from '../services/integrations/bigbrain/managed/store'
import type { IntegrationRemoval } from '../services/integrations/connection-service'
import { IntegrationConnectionNameTakenError } from '../services/integrations/connection-names'
import type { Identity } from '../services/rbac'
import { createTestGitHubConnection } from '../test-utils/github-connection'
import {
  BIGBRAIN_EXECUTE_ENVIRONMENT_GUIDANCE,
  createIntegrationsRouter,
  createSquadIntegrationsRouter,
} from './integrations'
import type { SafeOAuthAppSettings } from '../services/integrations/authorization/client-credentials'
import { AuthorizationFlowError } from '../services/integrations/authorization/service'
import type { OAuthAuthorizationPurpose } from '../services/integrations/authorization/state-repository'
import { GitHubOAuthError } from '@ficus/shared/oauth-providers/github/client'
import type { LinearTeamDirectory } from '@ficus/shared'
import {
  GitHubSignRefused,
  GitHubSigningError,
  type GitHubSignResult,
} from '../services/integrations/github/commit-signing'

const summary = {
  id: '00000000-0000-4000-8000-000000000001',
  providerKey: 'bigbrain',
  displayName: 'Brain',
  enabled: true,
  healthState: 'healthy' as const,
}

function createApp(identity?: Identity, loadedProvider = 'bigbrain', options: { csrf?: boolean } = {}) {
  const catalog = mock(() => [
    {
      key: 'bigbrain',
      adapterVersion: 1,
      label: 'BigBrain',
      description: 'Safe',
      icon: 'bigbrain',
      connectionMode: 'manual',
      assignable: true,
      requiredCapabilities: [],
    },
  ])
  const localList = mock(async () => ({
    state: 'available',
    bindings: [{ id: 'approved', label: 'Approved', vaultPath: '/vault', executablePath: '/bin/bigbrain' }],
  }))
  const localCreate = mock(async () => get())
  const localSetupState = mock(async () => ({ state: 'ready', vaults: [] }))
  const localSetupConnect = mock(async (_input: unknown, _actor: string): Promise<unknown> => ({
    connection: await get(),
    enabled: true,
  }))
  const localSetupRelease = mock(async (_bindingId: string) => {})
  const setEnabled = mock(async (_provider: string, enabled: boolean, _actor: string) => ({ enabled }))
  const list = mock(async () => [{ ...summary, configuration: { apiBase: 'secret' }, credentialRef: 'secret' }])
  const get = mock(async () => ({ ...summary, configuration: { version: 1 }, usage: { squadCount: 0, squads: [] } }))
  const create = mock(async (_input: unknown) => get())
  const validate = mock(async () => get())
  const enable = mock(async () => get())
  const disable = mock(async () => {})
  const replaceCredential = mock(async (_id: string, _credential: string, _actor: string, _confirm?: boolean) => get())
  const remove = mock(async (): Promise<IntegrationRemoval> => ({}))
  const providerFor = mock(async () => loadedProvider)
  const githubRepositoryAccess = mock(async () => ({
    status: 'missing' as const,
    personalAccountInstalled: false,
    complete: true,
    installations: [],
  }))
  const oauthAppGet = mock((_providerKey: string): SafeOAuthAppSettings => ({
    authority: 'local',
    configured: true,
    clientId: 'client-id',
    callbackUrl: 'https://ficus.example/settings/integrations/oauth/callback',
    requiredCapabilities: ['read_content', 'insert_content', 'update_content'],
  }))
  const channelGet = mock((_provider: string) => ({ fields: [] }))
  const channelConfigure = mock(async (_provider: string, _input: unknown, _actor: string) => ({ fields: [] }))
  const webhookGet = mock(() => ({ configured: true, webhookUrl: 'https://ficus.example/api/webhooks/github' }))
  const webhookConfigure = mock(async (_input: unknown, _actor: string) => webhookGet())
  const oauthAppConfigure = mock(async () => oauthAppGet('notion'))
  const authorizationStart = mock(async () => ({ authorizationUrl: 'https://provider.example/authorize' }))
  const authorizationPurpose = mock(async (): Promise<OAuthAuthorizationPurpose | null> => 'integration')
  const authorizationProvider = mock(async (_input: unknown): Promise<string | null> => 'linear')
  const authorizationCallback = mock(async () => ({ returnTo: '/settings/integrations' }))
  const authorizationComplete = mock(async () => ({ returnTo: '/settings/integrations' }))
  const authorizationPollDevice = mock(async () => ({ status: 'pending' as const, retryAfterSeconds: 5 }))
  const authorizationCancelDevice = mock(async () => {})
  const selection = mock(async () => ({ providerKey: 'bigbrain', assignment: summary, connections: [summary] }))
  const assign = mock(async () => summary)
  const unassign = mock(async () => true)
  const executionEnvironment = mock(async () => ({ GH_TOKEN: 'execution-only-token' }))
  const retryProjection = mock(async () => ({ status: 'pending' as const, lastErrorCode: null }))
  const linearTeams = mock(async (_squadId: string): Promise<LinearTeamDirectory> => ({
    teams: [{ id: 'team-eng', key: 'ENG', name: 'Engineering', connectionIds: [summary.id] }],
    connections: [{ id: summary.id, displayName: 'Linear', isDefault: true, status: 'ok' }],
  }))
  const githubCommitSigning = mock(async () => ({ state: 'off' as const }))
  const setGitHubCommitSigning = mock(async (_id: string, enabled: boolean, _actor: string) =>
    enabled ? { state: 'on' as const, fingerprint: 'SHA256:abc', registeredOnGitHub: true } : { state: 'off' as const }
  )
  const signGitObject = mock(
    async (_squadId: string, _agentId: string, _payload: Buffer): Promise<GitHubSignResult> => ({
      signed: true,
      signature: '-----BEGIN SSH SIGNATURE-----\n',
    })
  )
  const app = new Hono()
  if (options.csrf) app.use('/api/*', csrfProtection)
  if (identity) {
    app.use('/api/*', async (c, next) => {
      c.set('identity', identity)
      await next()
    })
  }
  app.use('/api/*', authzSentinel)
  app.route(
    '/api/integrations',
    createIntegrationsRouter({
      catalog,
      localBigbrain: { list: localList, create: localCreate },
      localBigbrainSetup: { state: localSetupState, connect: localSetupConnect, release: localSetupRelease },
      setEnabled,
      list,
      get,
      create,
      validate,
      enable,
      disable,
      replaceCredential,
      remove,
      providerFor,
      githubRepositoryAccess,
      githubCommitSigning,
      setGitHubCommitSigning,
      channelSettings: { get: channelGet, configure: channelConfigure },
      serviceSettings: { get: channelGet, configure: channelConfigure },
      githubWebhook: { get: webhookGet, configure: webhookConfigure },
      oauthApp: { get: oauthAppGet, configure: oauthAppConfigure },
      authorization: {
        start: authorizationStart,
        resolvePurpose: authorizationPurpose,
        resolveProvider: authorizationProvider,
        callback: authorizationCallback,
        complete: authorizationComplete,
        pollDevice: authorizationPollDevice,
        cancelDevice: authorizationCancelDevice,
      },
    } as any)
  )
  app.route(
    '/api/squads',
    createSquadIntegrationsRouter({
      selection,
      assign,
      unassign,
      retryProjection,
      executionEnvironment,
      executionVariableNames: () => ['GH_TOKEN', 'GITHUB_TOKEN', 'GITHUB_USER', 'LINEAR_API_KEY'],
      signGitObject,
      linearTeams,
    })
  )
  return {
    app,
    calls: {
      localList,
      localCreate,
      localSetupState,
      localSetupConnect,
      localSetupRelease,
      catalog,
      setEnabled,
      list,
      get,
      create,
      validate,
      enable,
      disable,
      replaceCredential,
      remove,
      providerFor,
      githubRepositoryAccess,
      channelGet,
      channelConfigure,
      webhookGet,
      webhookConfigure,
      oauthAppGet,
      oauthAppConfigure,
      authorizationStart,
      authorizationPurpose,
      authorizationProvider,
      authorizationCallback,
      authorizationComplete,
      authorizationPollDevice,
      authorizationCancelDevice,
      selection,
      assign,
      retryProjection,
      executionEnvironment,
      linearTeams,
      githubCommitSigning,
      setGitHubCommitSigning,
      signGitObject,
    },
  }
}

describe('integration routes', () => {
  test('repository access checks require GitHub read permission and the matching provider', async () => {
    for (const [scope, provider, expected] of [
      ['integrations:read:github', 'github', 200],
      ['integrations:read:notion', 'github', 403],
      ['integrations:read:github', 'notion', 404],
    ] as const) {
      const { app, calls } = createApp(
        { type: 'system', systemTokenId: 'check', name: 'check', scopes: [scope] },
        provider
      )
      const response = await app.request(`/api/integrations/connections/${summary.id}/github-repository-access`)
      expect(response.status).toBe(expected)
      expect(calls.githubRepositoryAccess).toHaveBeenCalledTimes(expected === 200 ? 1 : 0)
      if (expected === 200)
        expect(await response.json()).toEqual({
          status: 'missing',
          personalAccountInstalled: false,
          complete: true,
          installations: [],
        })
    }
  })
  // The squad guards resolve their route param, so these need a real squad: a placeholder shorter
  // than a full id is rejected before the scopes are ever consulted.
  let squadId: string

  beforeAll(async () => {
    const [squad] = await db
      .insert(squads)
      .values({ name: `integrations-routes-${crypto.randomUUID()}`, purpose: 'route guard fixture' })
      .returning()
    squadId = squad.id
  })

  afterAll(async () => {
    if (squadId) await db.delete(squads).where(eq(squads.id, squadId))
  })

  test('execution credentials require use permission and never enter cacheable read responses', async () => {
    for (const scope of ['integrations:read', 'integrations:use']) {
      const { app, calls } = createApp({ type: 'system', systemTokenId: 'exec-test', name: 'test', scopes: [scope] })
      const response = await app.request(`/api/squads/${squadId}/integrations/github/execute-environment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ connectionId: summary.id }),
      })
      if (scope === 'integrations:read') {
        expect(response.status).toBe(403)
        expect(calls.executionEnvironment).not.toHaveBeenCalled()
      } else {
        expect(response.status).toBe(200)
        expect(response.headers.get('cache-control')).toBe('no-store')
        expect(calls.executionEnvironment).toHaveBeenCalledWith(squadId, 'github', summary.id)
        expect(await response.json()).toEqual({
          environment: { GH_TOKEN: 'execution-only-token' },
          scrubVariables: ['GH_TOKEN', 'GITHUB_TOKEN', 'GITHUB_USER', 'LINEAR_API_KEY'],
          selection: { providerKey: 'github', squadId, connectionId: summary.id },
        })
      }
    }
  })

  test('execution matches inherited intent only to the authorized canonical squad/provider', async () => {
    for (const routeId of [squadId, squadId.slice(0, 8)]) {
      for (const [inheritedSelection, explicit, expected] of [
        [{ providerKey: 'github', squadId, connectionId: summary.id }, undefined, summary.id],
        [{ providerKey: 'linear', squadId, connectionId: summary.id }, undefined, undefined],
        [{ providerKey: 'github', squadId: crypto.randomUUID(), connectionId: summary.id }, undefined, undefined],
        [{ providerKey: 'github', squadId, connectionId: crypto.randomUUID() }, summary.id, summary.id],
      ] as const) {
        const { app, calls } = createApp({
          type: 'system',
          systemTokenId: 'canonical-exec',
          name: 'test',
          scopes: ['integrations:use'],
        })
        const response = await app.request(`/api/squads/${routeId}/integrations/github/execute-environment`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ inheritedSelection, ...(explicit ? { connectionId: explicit } : {}) }),
        })
        expect(response.status).toBe(200)
        expect(response.headers.get('cache-control')).toBe('no-store')
        expect(calls.executionEnvironment).toHaveBeenCalledWith(squadId, 'github', expected)
        expect((await response.json()).selection).toEqual(
          expected ? { providerKey: 'github', squadId, connectionId: expected } : null
        )
      }
    }
  })

  test('ambiguous or absent squad prefixes never apply inherited execution selection', async () => {
    const prefix = crypto.randomUUID().slice(0, 8)
    const ids = [`${prefix}-1111-4111-8111-111111111111`, `${prefix}-2222-4222-8222-222222222222`]
    try {
      await db.insert(squads).values(ids.map((id) => ({ id, name: 'Ambiguous exec scope', purpose: 'test' })))
      for (const routeId of [prefix, crypto.randomUUID()]) {
        const { app, calls } = createApp({
          type: 'system',
          systemTokenId: 'ambiguous-exec',
          name: 'test',
          scopes: ['integrations:use'],
        })
        const response = await app.request(`/api/squads/${routeId}/integrations/github/execute-environment`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            inheritedSelection: { providerKey: 'github', squadId: ids[0], connectionId: summary.id },
          }),
        })
        expect(response.status).toBe(404)
        expect(calls.executionEnvironment).not.toHaveBeenCalled()
      }
    } finally {
      for (const id of ids) await db.delete(squads).where(eq(squads.id, id))
    }
  })

  test('a noncanonical inherited squad prefix is rejected before credential resolution', async () => {
    const { app, calls } = createApp({
      type: 'system',
      systemTokenId: 'invalid-exec',
      name: 'test',
      scopes: ['integrations:use'],
    })
    const response = await app.request(`/api/squads/${squadId}/integrations/github/execute-environment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        inheritedSelection: { providerKey: 'github', squadId: squadId.slice(0, 8), connectionId: summary.id },
      }),
    })
    expect(response.status).toBe(400)
    expect(calls.executionEnvironment).not.toHaveBeenCalled()
  })

  test('commit signing status needs GitHub read access and only exists for GitHub connections', async () => {
    for (const [scope, provider, expected] of [
      ['integrations:read:github', 'github', 200],
      ['integrations:read:notion', 'github', 403],
      ['integrations:read:github', 'notion', 404],
    ] as const) {
      const { app, calls } = createApp({ type: 'system', systemTokenId: 'sig', name: 'sig', scopes: [scope] }, provider)
      const response = await app.request(`/api/integrations/connections/${summary.id}/github-commit-signing`)
      expect(response.status).toBe(expected)
      expect(calls.githubCommitSigning).toHaveBeenCalledTimes(expected === 200 ? 1 : 0)
      if (expected === 200) {
        expect(response.headers.get('cache-control')).toBe('no-store')
        expect(await response.json()).toEqual({ state: 'off' })
      }
    }
  })

  test('turning commit signing on or off takes a signed-in person with GitHub write access', async () => {
    const post = (app: Hono, body: unknown) =>
      app.request(`/api/integrations/connections/${summary.id}/github-commit-signing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    const system = createApp(
      { type: 'system', systemTokenId: 'sig', name: 'sig', scopes: ['integrations:write:github'] },
      'github'
    )
    const denied = await post(system.app, { enabled: true })
    expect(denied.status).toBe(403)
    expect(system.calls.setGitHubCommitSigning).not.toHaveBeenCalled()

    const readOnly = createApp(
      { type: 'system', systemTokenId: 'sig', name: 'sig', scopes: ['integrations:read:github'] },
      'github'
    )
    expect((await post(readOnly.app, { enabled: true })).status).toBe(403)
    expect(readOnly.calls.setGitHubCommitSigning).not.toHaveBeenCalled()
  })

  test('commit signing failures come back as actionable codes', async () => {
    const [user] = await db
      .insert(users)
      .values({ email: `signing-${crypto.randomUUID()}@example.com` })
      .returning()
    const [role] = await db
      .insert(roles)
      .values({
        name: 'Signing writer',
        slug: `signing-${crypto.randomUUID()}`,
        permissions: ['integrations:write:github'],
      })
      .returning()
    await db
      .insert(roleAssignments)
      .values({ subjectType: 'user', subjectId: user.id, roleId: role.id, scope: 'system' })
    try {
      const { app, calls } = createApp({ type: 'user', userId: user.id }, 'github')
      const post = (body: unknown) =>
        app.request(`/api/integrations/connections/${summary.id}/github-commit-signing`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
      const on = await post({ enabled: true })
      expect(on.status).toBe(200)
      expect(await on.json()).toEqual({ state: 'on', fingerprint: 'SHA256:abc', registeredOnGitHub: true })
      expect(calls.setGitHubCommitSigning.mock.calls[0]?.slice(0, 2)).toEqual([summary.id, true])

      calls.setGitHubCommitSigning.mockImplementation(async () => {
        throw new GitHubSigningError('permission_missing', 'approve the updated permissions')
      })
      const missing = await post({ enabled: true })
      expect(missing.status).toBe(409)
      expect(await missing.json()).toEqual({ error: 'approve the updated permissions', code: 'permission_missing' })

      calls.setGitHubCommitSigning.mockImplementation(async () => {
        throw new GitHubSigningError('github_unavailable', 'GitHub could not be reached.')
      })
      expect((await post({ enabled: false })).status).toBe(502)
      expect((await post({ enabled: 'yes' })).status).toBe(400)
    } finally {
      await db.delete(roleAssignments).where(eq(roleAssignments.roleId, role.id))
      await db.delete(roles).where(eq(roles.id, role.id))
      await db.delete(users).where(eq(users.id, user.id))
    }
  })

  test("only the squad's agents can have commits signed, and refusals explain themselves", async () => {
    const payload = Buffer.from('tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\n').toString('base64')
    const sign = (app: Hono) =>
      app.request(`/api/squads/${squadId}/integrations/github/sign`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ payload }),
      })

    // A system token with the permission still is not an agent.
    const system = createApp({ type: 'system', systemTokenId: 'sig', name: 'sig', scopes: ['integrations:use'] })
    expect((await sign(system.app)).status).toBe(403)
    expect(system.calls.signGitObject).not.toHaveBeenCalled()
    const noUse = createApp({ type: 'system', systemTokenId: 'sig', name: 'sig', scopes: ['integrations:read'] })
    expect((await sign(noUse.app)).status).toBe(403)

    const [agent] = await db.insert(agents).values({ agentTypeId: 'engineer', squadId }).returning()
    // The same grant squad agents rely on for `ficus integration exec github`.
    await db.insert(agentExtraScopes).values({ agentId: agent.id, permission: 'integrations:use' })
    try {
      const { app, calls } = createApp({ type: 'agent', agentId: agent.id, squadId })
      const signed = await sign(app)
      expect(signed.status).toBe(200)
      expect(signed.headers.get('cache-control')).toBe('no-store')
      expect(await signed.json()).toEqual({ signature: '-----BEGIN SSH SIGNATURE-----\n' })
      const [calledSquad, calledAgent, calledPayload] = calls.signGitObject.mock.calls[0]!
      expect([calledSquad, calledAgent, calledPayload.toString()]).toEqual([
        squadId,
        agent.id,
        'tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\n',
      ])

      // Deliberately unsigned is a success with an EMPTY signature, which any CLI version writes as is.
      calls.signGitObject.mockImplementation(async () => ({
        signed: false,
        reason: 'signing_off',
        login: 'octo',
        message: 'Not signed: commit signing is off for @octo.',
      }))
      const unsigned = await sign(app)
      expect(unsigned.status).toBe(200)
      expect(await unsigned.json()).toEqual({
        signature: '',
        unsigned: { reason: 'signing_off', login: 'octo', message: 'Not signed: commit signing is off for @octo.' },
      })

      for (const [code, status] of [
        ['identity_mismatch', 403],
        ['invalid_payload', 400],
        ['signing_off', 409],
        ['not_configured', 409],
      ] as const) {
        calls.signGitObject.mockImplementation(async () => {
          throw new GitHubSignRefused(code, `refused: ${code}`)
        })
        const refused = await sign(app)
        expect(refused.status).toBe(status)
        expect(await refused.json()).toEqual({ error: `refused: ${code}`, code })
      }
    } finally {
      await db.delete(agents).where(eq(agents.id, agent.id))
    }
  })

  test('squad selection shows which attached accounts sign, and nothing but the public signing state', async () => {
    const { app, calls } = createApp({
      type: 'system',
      systemTokenId: 'signing-read',
      name: 'test',
      scopes: ['integrations:read'],
    })
    const account = {
      connectionId: summary.id,
      isDefault: true,
      login: 'octo',
      state: 'on' as const,
      signsFor: ['7+octo@users.noreply.github.com'],
      fingerprint: 'SHA256:abc',
    }
    calls.selection.mockImplementation(
      async () =>
        ({
          providerKey: 'github',
          assignment: summary,
          connections: [summary],
          commitSigning: {
            defaultConnectionId: summary.id,
            accounts: [{ ...account, privateKey: 'PRIVATE KEY', publicKey: 'ssh-ed25519 AAAA', githubKeyId: 5 }],
          },
        }) as any
    )
    const response = await app.request(`/api/squads/${squadId}/integrations/github`)
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(JSON.parse(text).commitSigning).toEqual({ defaultConnectionId: summary.id, accounts: [account] })
    expect(text).not.toMatch(/PRIVATE KEY|privateKey|ssh-ed25519|githubKeyId/)
  })

  test('missing GitHub account reports actionable configuration guidance instead of forbidden', async () => {
    const { app, calls } = createApp({
      type: 'system',
      systemTokenId: 'exec-test',
      name: 'test',
      scopes: ['integrations:use'],
    })
    calls.executionEnvironment.mockImplementation(async () => null as never)
    const response = await app.request(`/api/squads/${squadId}/integrations/github/execute-environment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
    expect(response.status).toBe(409)
    expect((await response.json()).error).toContain('No usable GitHub account is configured for this squad')
  })

  test('missing Linear account keeps the existing configuration guidance', async () => {
    const { app, calls } = createApp({
      type: 'system',
      systemTokenId: 'exec-test-linear',
      name: 'test',
      scopes: ['integrations:use'],
    })
    calls.executionEnvironment.mockImplementation(async () => null as never)
    const response = await app.request(`/api/squads/${squadId}/integrations/linear/execute-environment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
    expect(response.status).toBe(409)
    expect((await response.json()).error).toBe(
      'No usable linear account is configured for this squad. Enable the integration and connect an account in Settings → Integrations, then check this squad’s integration settings.'
    )
  })

  test('BigBrain execute-environment points agents at the bigbrain_* tools, never a default account', async () => {
    const { app, calls } = createApp({
      type: 'system',
      systemTokenId: 'exec-test-bigbrain',
      name: 'test',
      scopes: ['integrations:use'],
    })
    calls.executionEnvironment.mockImplementation(async () => ({ SHOULD_NOT: 'leak' }) as never)
    const response = await app.request(`/api/squads/${squadId}/integrations/bigbrain/execute-environment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
    expect(response.status).toBe(409)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const { error } = await response.json()
    expect(error).toBe(BIGBRAIN_EXECUTE_ENVIRONMENT_GUIDANCE)
    expect(error).toContain('bigbrain_* tools')
    expect(error).not.toMatch(/default|connect an account|No usable/i)
    expect(calls.executionEnvironment).not.toHaveBeenCalled()
  })

  test('channel credentials require provider-specific integration access, not legacy secret or channel access', async () => {
    for (const scopes of [
      ['integrations:read:slack'],
      ['channels:read', 'secrets:read'],
      ['integrations:read:discord'],
    ]) {
      const { app, calls } = createApp({ type: 'system', systemTokenId: 'channel-read', name: 'test', scopes })
      const response = await app.request('/api/integrations/providers/slack/channel-settings')
      expect(response.status).toBe(scopes.includes('integrations:read:slack') ? 200 : 403)
      if (response.ok) {
        expect(response.headers.get('cache-control')).toBe('no-store')
        expect(calls.channelGet).toHaveBeenCalledWith('slack')
      } else expect(calls.channelGet).not.toHaveBeenCalled()
      const write = await app.request('/api/integrations/providers/slack/channel-settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
      expect(write.status).toBe(403)
      expect(calls.channelConfigure).not.toHaveBeenCalled()
    }
  })

  test('legacy deployment-settings endpoints no longer exist, even for an operator', async () => {
    const { app, calls } = createApp({ type: 'system', systemTokenId: 'operator', name: 'test', scopes: ['*'] })
    for (const method of ['GET', 'PUT']) {
      const response = await app.request('/api/integrations/providers/vercel/deployment-settings', {
        method,
        ...(method === 'PUT' ? { headers: { 'Content-Type': 'application/json' }, body: '{}' } : {}),
      })
      expect(response.status).toBe(404)
    }
    expect(calls.channelGet).not.toHaveBeenCalled()
    expect(calls.channelConfigure).not.toHaveBeenCalled()
  })

  test('service credentials require provider-specific integration access, not legacy secret or channel access', async () => {
    for (const scopes of [
      ['integrations:read:google-cloud'],
      ['channels:read', 'secrets:read'],
      ['integrations:read:openai-services'],
    ]) {
      const { app, calls } = createApp({ type: 'system', systemTokenId: 'channel-read', name: 'test', scopes })
      const response = await app.request('/api/integrations/providers/google-cloud/service-settings')
      expect(response.status).toBe(scopes.includes('integrations:read:google-cloud') ? 200 : 403)
      if (response.ok) {
        expect(response.headers.get('cache-control')).toBe('no-store')
        expect(calls.channelGet).toHaveBeenCalledWith('google-cloud')
      } else expect(calls.channelGet).not.toHaveBeenCalled()
      const write = await app.request('/api/integrations/providers/google-cloud/service-settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
      expect(write.status).toBe(403)
      expect(calls.channelConfigure).not.toHaveBeenCalled()
    }
  })

  test('deny before invoking services without an identity', async () => {
    const { app, calls } = createApp()
    expect((await app.request('/api/integrations/connections?provider=bigbrain')).status).toBe(401)
    expect((await app.request(`/api/squads/${squadId}/integrations/bigbrain`)).status).toBe(401)
    expect(calls.list).not.toHaveBeenCalled()
    expect(calls.selection).not.toHaveBeenCalled()
  })

  test('webhook settings use integration permissions and never allow system-token writes', async () => {
    const path = '/api/integrations/providers/github/webhook'
    for (const scopes of [
      [],
      ['secrets:read', 'secrets:write'],
      ['integrations:read:notion'],
      ['integrations:read:github'],
      ['integrations:write:github'],
    ]) {
      const { app, calls } = createApp({ type: 'system', systemTokenId: 'webhook-settings', name: 'test', scopes })
      const response = await app.request(path)
      expect(response.status).toBe(scopes.includes('integrations:read:github') ? 200 : 403)
      const write = await app.request(path, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ secret: 'candidate-secret' }),
      })
      expect(write.status).toBe(403)
      expect(calls.webhookConfigure).not.toHaveBeenCalled()
    }
    const { app, calls } = createApp()
    expect((await app.request(path)).status).toBe(401)
    expect(calls.webhookGet).not.toHaveBeenCalled()
  })

  test('integration writers can rotate webhook secrets without secret permissions; errors stay generic', async () => {
    const [user] = await db
      .insert(users)
      .values({ email: `${crypto.randomUUID()}@example.com` })
      .returning()
    const [role] = await db
      .insert(roles)
      .values({
        name: 'Webhook writer',
        slug: `webhook-${crypto.randomUUID()}`,
        permissions: ['integrations:write:github'],
      })
      .returning()
    await db
      .insert(roleAssignments)
      .values({ subjectType: 'user', subjectId: user.id, roleId: role.id, scope: 'system' })
    try {
      const { app, calls } = createApp({ type: 'user', userId: user.id })
      const request = () =>
        app.request('/api/integrations/providers/github/webhook', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ secret: 'candidate-secret' }),
        })
      const response = await request()
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({
        configured: true,
        webhookUrl: 'https://ficus.example/api/webhooks/github',
      })
      expect(calls.webhookConfigure).toHaveBeenCalledWith({ secret: 'candidate-secret' }, `user:${user.id}`)
      calls.webhookConfigure.mockImplementation(async () => {
        throw new Error('candidate-secret')
      })
      const rejected = await request()
      expect(rejected.status).toBe(400)
      expect(await rejected.json()).toEqual({ error: 'Webhook configuration failed' })
    } finally {
      await db.delete(roleAssignments).where(eq(roleAssignments.roleId, role.id))
      await db.delete(roles).where(eq(roles.id, role.id))
      await db.delete(users).where(eq(users.id, user.id))
    }
  })

  test('OAuth app settings expose client ID and setup guidance but never the client secret', async () => {
    const { app } = createApp({
      type: 'system',
      systemTokenId: 'token-1',
      name: 'test',
      scopes: ['integrations:read:notion'],
    })
    const response = await app.request('/api/integrations/providers/notion/oauth-app')
    expect(response.status).toBe(200)
    const body = (await response.json()) as Record<string, unknown>
    expect(body.authority).toBe('local')
    expect(body.clientId).toBe('client-id')
    expect(body.requiredCapabilities).toContain('read_content')
    expect(JSON.stringify(body)).not.toContain('client-secret')
  })

  test('OAuth app PUT retains self-hosted success and generic configuration failures', async () => {
    const [user] = await db
      .insert(users)
      .values({ email: `${crypto.randomUUID()}@example.com` })
      .returning()
    const [role] = await db
      .insert(roles)
      .values({
        name: `OAuth app writer ${crypto.randomUUID()}`,
        slug: `oauth-app-writer-${crypto.randomUUID()}`,
        permissions: ['integrations:write'],
      })
      .returning()
    await db.insert(roleAssignments).values({
      subjectType: 'user',
      subjectId: user.id,
      roleId: role.id,
      scope: 'system',
    })
    try {
      const { app, calls } = createApp({ type: 'user', userId: user.id })
      const request = () =>
        app.request('/api/integrations/providers/notion/oauth-app', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            clientId: 'client-id',
            clientSecret: 'client-secret',
            capabilitiesAcknowledged: true,
          }),
        })

      const configured = await request()
      expect(configured.status).toBe(200)
      expect(await configured.json()).toMatchObject({ authority: 'local', configured: true })

      calls.oauthAppConfigure.mockRejectedValueOnce(new Error('must-not-cross-the-route'))
      const rejected = await request()
      expect(rejected.status).toBe(400)
      expect(await rejected.json()).toEqual({ error: 'OAuth application configuration failed' })

      calls.oauthAppGet.mockReturnValue({
        authority: 'platform_broker',
        configured: true,
        clientId: null,
        callbackUrl: 'https://ficus.example/settings/integrations/oauth/callback',
        requiredCapabilities: [],
      })
      const configureCalls = calls.oauthAppConfigure.mock.calls.length
      const hosted = await app.request('/api/integrations/providers/notion/oauth-app', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ clientSecret: 'must-not-be-parsed', capabilitiesAcknowledged: false }),
      })
      expect(hosted.status).toBe(400)
      expect(await hosted.json()).toEqual({ error: 'OAuth application configuration failed' })
      expect(calls.oauthAppConfigure).toHaveBeenCalledTimes(configureCalls)

      calls.oauthAppGet.mockImplementation((providerKey: string) => {
        if (providerKey === 'github') throw new Error('Unsupported OAuth application provider')
        return {
          authority: 'platform_broker',
          configured: true,
          clientId: null,
          callbackUrl: 'https://ficus.example/settings/integrations/oauth/callback',
          requiredCapabilities: [],
        }
      })
      const unsupported = await app.request('/api/integrations/providers/github/oauth-app', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
      expect(unsupported.status).toBe(400)
      expect(await unsupported.json()).toEqual({ error: 'OAuth application configuration failed' })
      expect(calls.oauthAppConfigure).toHaveBeenCalledTimes(configureCalls)
    } finally {
      await db.delete(roleAssignments).where(eq(roleAssignments.roleId, role.id))
      await db.delete(roles).where(eq(roles.id, role.id))
      await db.delete(users).where(eq(users.id, user.id))
    }
  })

  test('authorization routes require an initiating user even when a system token has provider write scope', async () => {
    const { app, calls } = createApp({
      type: 'system',
      systemTokenId: 'token-1',
      name: 'test',
      scopes: ['integrations:write:notion'],
    })
    const response = await app.request('/api/integrations/providers/notion/authorization/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ returnTo: '/settings/integrations' }),
    })
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({
      error: 'Sign in with your Ficus account to connect Notion.',
      code: 'user_session_required',
    })
    expect(calls.authorizationStart).not.toHaveBeenCalled()
  })

  test('the bootstrap password session is told to finish admin setup before connecting an account', async () => {
    // No admin holds a passkey in this suite's database, so FICUS_PASSWORD is still a
    // live identity: it passes admin RBAC, but there is no person to connect for.
    const { app, calls } = createApp({ type: 'legacy' })
    const response = await app.request('/api/integrations/providers/github/authorization/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ returnTo: '/settings/integrations' }),
    })
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({
      error: 'Finish setting up your admin account to connect GitHub.',
      code: 'first_admin_incomplete',
    })
    expect(calls.authorizationStart).not.toHaveBeenCalled()
  })

  test('safe catalog is available to any authenticated caller without global pool access', async () => {
    const { app } = createApp({ type: 'system', systemTokenId: 'token-1', name: 'test', scopes: [] })
    expect((await app.request('/api/integrations/catalog')).status).toBe(200)
    expect((await app.request('/api/integrations/connections?provider=bigbrain')).status).toBe(403)
  })

  test('provider-exact instance grant cannot read another provider', async () => {
    const { app, calls } = createApp({
      type: 'system',
      systemTokenId: 'token-1',
      name: 'test',
      scopes: ['integrations:read:bigbrain'],
    })
    expect((await app.request('/api/integrations/connections?provider=bigbrain')).status).toBe(200)
    const catalog = await app.request('/api/integrations/catalog')
    expect(catalog.status).toBe(200)
    expect(await catalog.json()).toEqual({ integrations: createApp().calls.catalog() })
    expect((await app.request('/api/integrations/connections?provider=github')).status).toBe(403)
    expect(calls.list).toHaveBeenCalledTimes(1)
  })

  test('bare instance grant can create a provider-subselected connection', async () => {
    const { app, calls } = createApp({
      type: 'system',
      systemTokenId: 'token-1',
      name: 'test',
      scopes: ['integrations:write'],
    })
    const response = await app.request('/api/integrations/connections', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'example',
        displayName: 'Brain',
        configuration: { version: 1 },
        credential: 'synthetic-bearer',
      }),
    })
    expect(response.status).toBe(201)
    expect(calls.create).toHaveBeenCalledWith(expect.objectContaining({ providerKey: 'example' }))
  })

  test('provider-exact write grant is denied for a loaded connection from another provider', async () => {
    const { app, calls } = createApp(
      { type: 'system', systemTokenId: 'token-1', name: 'test', scopes: ['integrations:write:bigbrain'] },
      'github'
    )
    const response = await app.request(`/api/integrations/connections/${summary.id}/disable`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    expect(response.status).toBe(403)
    expect(calls.disable).not.toHaveBeenCalled()
  })

  test.each(['bigbrain', 'github'])('bare instance write grant authorizes loaded %s connections', async (provider) => {
    const { app, calls } = createApp(
      { type: 'system', systemTokenId: 'token-1', name: 'test', scopes: ['integrations:write'] },
      provider
    )
    const response = await app.request(`/api/integrations/connections/${summary.id}/disable`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    expect(response.status).toBe(200)
    expect(calls.disable).toHaveBeenCalled()
  })

  test('malformed persisted provider metadata fails closed before lifecycle authorization', async () => {
    const { app, calls } = createApp(
      { type: 'system', systemTokenId: 'token-1', name: 'test', scopes: ['integrations:write'] },
      'BIGBRAIN:*'
    )
    const response = await app.request(`/api/integrations/connections/${summary.id}/disable`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    expect(response.status).toBe(404)
    expect(calls.disable).not.toHaveBeenCalled()
  })

  test('Linear team listing needs squad integration read access and returns the directory uncached', async () => {
    for (const [scopes, expected] of [
      [['integrations:read'], 200],
      [['squads:read'], 403],
      [['integrations:use'], 403],
    ] as const) {
      const { app, calls } = createApp({
        type: 'system',
        systemTokenId: 'linear-teams',
        name: 'test',
        scopes: [...scopes],
      })
      const response = await app.request(`/api/squads/${squadId}/integrations/linear/teams`)
      expect(response.status).toBe(expected)
      expect(calls.linearTeams).toHaveBeenCalledTimes(expected === 200 ? 1 : 0)
      if (expected !== 200) continue
      expect(calls.linearTeams).toHaveBeenCalledWith(squadId)
      expect(calls.selection).not.toHaveBeenCalled()
      expect(response.headers.get('cache-control')).toBe('private, no-store')
      expect(await response.json()).toEqual({
        teams: [{ id: 'team-eng', key: 'ENG', name: 'Engineering', connectionIds: [summary.id] }],
        connections: [{ id: summary.id, displayName: 'Linear', isDefault: true, status: 'ok' }],
      })
    }
    const anonymous = createApp()
    expect((await anonymous.app.request(`/api/squads/${squadId}/integrations/linear/teams`)).status).toBe(401)
    expect(anonymous.calls.linearTeams).not.toHaveBeenCalled()
  })

  test('reading Linear settings never rewrites team keys stored in squad metadata', async () => {
    // A reader holding only integrations:read must not trigger a squad metadata write or squad.updated,
    // even when the stored routes and event-rule filters hold keys a Linear listing could resolve.
    const { squadIntegrationRoutesService } = await import('../services/integrations/runtime')
    const store = await import('../services/integrations/linear/team-route-store')
    const team = { id: crypto.randomUUID(), key: 'FIC', name: 'Ficus', connectionIds: ['c1'] }
    const directory: LinearTeamDirectory = {
      teams: [team],
      connections: [{ id: 'c1', displayName: 'Linear', isDefault: true, status: 'ok' }],
    }
    const realReconcile = store.reconcileSquadLinearTeamRoutes
    const reconcile = spyOn(store, 'reconcileSquadLinearTeamRoutes').mockImplementation((id) =>
      realReconcile(id, async () => directory)
    )
    const metadata = {
      linear: [{ teamId: 'FIC' }],
      integrationRules: {
        linear: [
          {
            id: 'keyed',
            enabled: true,
            source: { integration: 'linear', output: 'issue.assigned', version: 1 },
            filters: { squadRouting: false, audience: 'any', teamId: 'FIC' },
            action: { type: 'notify-manager' },
          },
        ],
      },
    }
    const [squad] = await db
      .insert(squads)
      .values({ name: `integrations-linear-read-${crypto.randomUUID()}`, purpose: 'read-only fixture', metadata })
      .returning()
    const updates: string[] = []
    const { eventEmitter } = await import('../lib/infra/event-emitter')
    const unsubscribe = eventEmitter.on('squad.updated', (data) => {
      if (data.squadId === squad!.id) updates.push(data.squadId)
    })
    try {
      const app = new Hono()
      app.use('/api/*', async (c, next) => {
        c.set('identity', {
          type: 'system',
          systemTokenId: 'linear-read',
          name: 'test',
          scopes: ['integrations:read'],
        } as Identity)
        await next()
      })
      app.use('/api/*', authzSentinel)
      app.route('/api/squads', createSquadIntegrationsRouter(squadIntegrationRoutesService))
      const response = await app.request(`/api/squads/${squad!.id}/integrations/linear`)
      expect(response.status).toBe(200)
      expect(reconcile).not.toHaveBeenCalled()
      const [stored] = await db.select().from(squads).where(eq(squads.id, squad!.id))
      expect(stored!.metadata).toEqual(metadata)
      expect(stored!.updatedAt).toEqual(squad!.updatedAt)
      expect(updates).toEqual([])
    } finally {
      unsubscribe()
      reconcile.mockRestore()
      await db.delete(squads).where(eq(squads.id, squad!.id))
    }
  })

  test('picker response contains only redacted summaries', async () => {
    const { app } = createApp({
      type: 'system',
      systemTokenId: 'token-1',
      name: 'test',
      scopes: ['integrations:read'],
    })
    const response = await app.request(`/api/squads/${squadId}/integrations/bigbrain`)
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(JSON.parse(text)).toEqual({
      providerKey: 'bigbrain',
      assignment: summary,
      connections: [summary],
    })
    for (const forbidden of [
      'configuration',
      'credentialRef',
      'grantedScopes',
      'validatedAt',
      'lastErrorCode',
      'materialRevision',
      'usage',
    ]) {
      expect(text).not.toContain(forbidden)
    }
  })
})

describe('instance versus squad permission scope', () => {
  let cleanup: (() => Promise<void>) | undefined
  afterEach(async () => cleanup?.())

  test('user instance role with bare write can mutate a loaded provider-qualified connection', async () => {
    const [user] = await db
      .insert(users)
      .values({ email: `${crypto.randomUUID()}@example.com` })
      .returning()
    const [role] = await db
      .insert(roles)
      .values({
        name: `Pool writer ${crypto.randomUUID()}`,
        slug: `pool-writer-${crypto.randomUUID()}`,
        permissions: ['integrations:write'],
      })
      .returning()
    await db.insert(roleAssignments).values({
      subjectType: 'user',
      subjectId: user.id,
      roleId: role.id,
      scope: 'system',
    })
    cleanup = async () => {
      await db.delete(roleAssignments).where(eq(roleAssignments.roleId, role.id))
      await db.delete(roles).where(eq(roles.id, role.id))
      await db.delete(users).where(eq(users.id, user.id))
    }

    const { app, calls } = createApp({ type: 'user', userId: user.id }, 'github')
    const response = await app.request(`/api/integrations/connections/${summary.id}/disable`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    expect(response.status).toBe(200)
    expect(calls.disable).toHaveBeenCalled()
  })

  test("the shared callback asks which provider started the signed-in person's own flow", async () => {
    const userId = crypto.randomUUID()
    const { app, calls } = createApp({ type: 'user', userId })
    const ask = (body: unknown) =>
      app.request('/api/integrations/authorization/provider', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    const localFlowId = crypto.randomUUID()

    // A hosted broker flow, named by its flow ID (the Desktop-to-browser path carries nothing else).
    const hosted = await ask({ localFlowId })
    expect(hosted.status).toBe(200)
    expect(hosted.headers.get('cache-control')).toBe('no-store')
    expect(await hosted.json()).toEqual({ provider: 'linear' })
    expect(calls.authorizationProvider).toHaveBeenLastCalledWith({
      userId,
      source: { kind: 'complete', localFlowId },
    })

    // A self-hosted callback, named by its state.
    calls.authorizationProvider.mockResolvedValueOnce('slack')
    const local = await ask({ state: 's'.repeat(43) })
    expect(await local.json()).toEqual({ provider: 'slack' })
    expect(calls.authorizationProvider).toHaveBeenLastCalledWith({
      userId,
      source: { kind: 'callback', state: 's'.repeat(43) },
    })

    // Someone else's flow, an expired flow and an unknown flow all look the same: terminal.
    calls.authorizationProvider.mockResolvedValueOnce(null)
    const unknown = await ask({ localFlowId })
    expect(unknown.status).toBe(400)
    expect(await unknown.json()).toEqual({ error: 'invalid_or_expired_state', code: 'invalid_or_expired_state' })

    // A stored value that is not a provider key never reaches the browser.
    calls.authorizationProvider.mockResolvedValueOnce('../notion')
    expect((await ask({ localFlowId })).status).toBe(400)

    // Malformed bodies are refused before any lookup.
    const before = calls.authorizationProvider.mock.calls.length
    for (const body of [
      {},
      { localFlowId: 'not-a-uuid' },
      { state: 'short' },
      { localFlowId, state: 's'.repeat(43) },
    ]) {
      expect((await ask(body)).status).toBe(400)
    }
    expect(calls.authorizationProvider.mock.calls.length).toBe(before)
  })

  test('only a signed-in person can ask which provider started a flow', async () => {
    const { app, calls } = createApp({
      type: 'system',
      systemTokenId: 'check',
      name: 'check',
      scopes: ['integrations:write:linear'],
    })
    const response = await app.request('/api/integrations/authorization/provider', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ localFlowId: crypto.randomUUID() }),
    })
    expect(response.status).toBe(403)
    expect(calls.authorizationProvider).not.toHaveBeenCalled()
  })

  test('user instance provider write role can start and complete authenticated authorization', async () => {
    const [user] = await db
      .insert(users)
      .values({ email: `${crypto.randomUUID()}@example.com` })
      .returning()
    const [role] = await db
      .insert(roles)
      .values({
        name: `Notion authorizer ${crypto.randomUUID()}`,
        slug: `notion-authorizer-${crypto.randomUUID()}`,
        permissions: ['integrations:write:notion'],
      })
      .returning()
    await db.insert(roleAssignments).values({
      subjectType: 'user',
      subjectId: user.id,
      roleId: role.id,
      scope: 'system',
    })
    cleanup = async () => {
      await db.delete(roleAssignments).where(eq(roleAssignments.roleId, role.id))
      await db.delete(roles).where(eq(roles.id, role.id))
      await db.delete(users).where(eq(users.id, user.id))
    }

    const { app, calls } = createApp({ type: 'user', userId: user.id })
    const start = await app.request('/api/integrations/providers/notion/authorization/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ returnTo: '/settings/integrations' }),
    })
    expect(start.status).toBe(200)
    expect(calls.authorizationStart).toHaveBeenCalledWith({
      providerKey: 'notion',
      userId: user.id,
      returnTo: '/settings/integrations',
      connectionId: undefined,
    })

    calls.authorizationStart.mockImplementationOnce(async () => {
      throw new AuthorizationFlowError('broker_unconfigured')
    })
    const unconfigured = await app.request('/api/integrations/providers/notion/authorization/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ returnTo: '/settings/integrations' }),
    })
    expect(unconfigured.status).toBe(503)
    expect(await unconfigured.json()).toEqual({ error: 'broker_unconfigured', code: 'broker_unconfigured' })

    const callback = await app.request('/api/integrations/providers/notion/authorization/callback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: 's'.repeat(43), code: 'provider-code' }),
    })
    expect(callback.status).toBe(200)
    expect(calls.authorizationCallback).toHaveBeenCalledWith({
      providerKey: 'notion',
      userId: user.id,
      state: 's'.repeat(43),
      code: 'provider-code',
      error: undefined,
      denied: undefined,
    })

    const localFlowId = crypto.randomUUID()
    const completionHandle = 'c'.repeat(43)
    const malformed = await app.request('/api/integrations/providers/notion/authorization/complete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ localFlowId, handle: 'truncated' }),
    })
    expect(malformed.status).toBe(400)
    expect(calls.authorizationComplete).not.toHaveBeenCalled()

    const complete = await app.request('/api/integrations/providers/notion/authorization/complete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ localFlowId, handle: completionHandle }),
    })
    expect(complete.status).toBe(200)
    expect(calls.authorizationComplete).toHaveBeenCalledWith({
      providerKey: 'notion',
      userId: user.id,
      localFlowId,
      handle: completionHandle,
    })
  })

  test('GitHub authorization failures return typed, user-safe errors and are logged at warn', async () => {
    const [user] = await db
      .insert(users)
      .values({ email: `${crypto.randomUUID()}@example.com` })
      .returning()
    const [role] = await db
      .insert(roles)
      .values({
        name: `GitHub authorizer ${crypto.randomUUID()}`,
        slug: `github-authorizer-${crypto.randomUUID()}`,
        permissions: ['integrations:write:github'],
      })
      .returning()
    await db.insert(roleAssignments).values({
      subjectType: 'user',
      subjectId: user.id,
      roleId: role.id,
      scope: 'system',
    })
    cleanup = async () => {
      await db.delete(roleAssignments).where(eq(roleAssignments.roleId, role.id))
      await db.delete(roles).where(eq(roles.id, role.id))
      await db.delete(users).where(eq(users.id, user.id))
    }
    const warnings: string[] = []
    const warn = spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(' '))
    })
    try {
      const { app, calls } = createApp({ type: 'user', userId: user.id }, 'github')
      const start = () =>
        app.request('/api/integrations/providers/github/authorization/start', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ returnTo: '/onboarding' }),
        })
      const cases = [
        [new GitHubOAuthError('provider_unavailable'), 502, "GitHub couldn't be reached from this computer."],
        [new GitHubOAuthError('provider_timeout'), 504, "GitHub couldn't be reached from this computer."],
        [new GitHubOAuthError('device_flow_disabled', 400), 400, 'Device authorization is disabled'],
        [new GitHubOAuthError('incorrect_client_credentials', 400), 400, "GitHub rejected this app's client ID"],
        [new GitHubOAuthError('capability_or_resource_denied', 404), 502, 'GitHub refused the request'],
        [new GitHubOAuthError('invalid_response'), 502, 'GitHub returned an unexpected response'],
        [new GitHubOAuthError('provider_error', 422), 502, "GitHub couldn't complete the authorization request"],
      ] as const
      for (const [error, status, message] of cases) {
        calls.authorizationStart.mockImplementationOnce(async () => {
          throw error
        })
        const response = await start()
        expect(response.status).toBe(status)
        const body = (await response.json()) as { error: string; code: string }
        expect(body.code).toBe(error.code)
        expect(body.error).toContain(message)
        expect(warnings.at(-1)).toContain(`github authorization start failed at GitHub: ${error.code}`)
      }

      calls.authorizationStart.mockImplementationOnce(async () => {
        throw new GitHubOAuthError('rate_limited', 429, 30, true)
      })
      const limited = await start()
      expect(limited.status).toBe(429)
      expect(limited.headers.get('retry-after')).toBe('30')
      expect(((await limited.json()) as { code: string }).code).toBe('rate_limited')

      calls.authorizationStart.mockImplementationOnce(async () => {
        throw new AuthorizationFlowError('oauth_app_unconfigured')
      })
      const unconfigured = await start()
      expect(unconfigured.status).toBe(400)
      expect(await unconfigured.json()).toEqual({ error: 'oauth_app_unconfigured', code: 'oauth_app_unconfigured' })
      expect(warnings.at(-1)).toContain('github authorization start rejected: oauth_app_unconfigured (HTTP 400)')

      calls.authorizationPollDevice.mockImplementationOnce(async () => {
        throw new AuthorizationFlowError('invalid_or_expired_state')
      })
      const poll = await app.request(`/api/integrations/providers/github/authorization/device/${summary.id}/poll`, {
        method: 'POST',
      })
      expect(poll.status).toBe(400)
      expect(((await poll.json()) as { code: string }).code).toBe('invalid_or_expired_state')
      expect(warnings.at(-1)).toContain('github authorization poll rejected: invalid_or_expired_state')
    } finally {
      warn.mockRestore()
    }
  })

  test('squad-only write can assign but cannot invoke global lifecycle', async () => {
    const [squad] = await db
      .insert(squads)
      .values({ name: `Routes ${crypto.randomUUID()}`, purpose: 'test' })
      .returning()
    const [user] = await db
      .insert(users)
      .values({ email: `${crypto.randomUUID()}@example.com` })
      .returning()
    const [role] = await db
      .insert(roles)
      .values({
        name: `Picker ${crypto.randomUUID()}`,
        slug: `picker-${crypto.randomUUID()}`,
        permissions: ['integrations:read', 'integrations:write'],
      })
      .returning()
    await db.insert(roleAssignments).values({
      subjectType: 'user',
      subjectId: user.id,
      roleId: role.id,
      scope: 'squad',
      squadId: squad.id,
    })
    cleanup = async () => {
      await db.delete(roleAssignments).where(eq(roleAssignments.roleId, role.id))
      await db.delete(roles).where(eq(roles.id, role.id))
      await db.delete(users).where(eq(users.id, user.id))
      await db.delete(squads).where(eq(squads.id, squad.id))
    }
    const { app, calls } = createApp({ type: 'user', userId: user.id })
    const assignment = await app.request(`/api/squads/${squad.id}/integrations/bigbrain/assignment`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectionId: summary.id }),
    })
    expect(assignment.status).toBe(200)
    expect(calls.assign).toHaveBeenCalledWith(squad.id, 'bigbrain', summary.id, { userId: user.id })
    const ghcr = `/api/integrations/connections/${summary.id}/ghcr`
    expect((await app.request(ghcr)).status).toBe(403)
    expect((await app.request(ghcr, { method: 'PATCH' })).status).toBe(403)
    const retry = await app.request(`/api/squads/${squad.id}/integrations/bigbrain/projection/retry`, {
      method: 'POST',
    })
    expect(retry.status).toBe(200)
    expect(await retry.json()).toEqual({ projection: { status: 'pending', lastErrorCode: null } })
    expect(calls.retryProjection).toHaveBeenCalledWith(squad.id, 'bigbrain')

    const global = await app.request(`/api/integrations/connections/${summary.id}/disable`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    expect(global.status).toBe(403)
    expect(calls.disable).not.toHaveBeenCalled()
  })
})

test('provider switches require provider write permission and a strict boolean body', async () => {
  for (const writable of [false, true]) {
    const { app, calls } = createApp({
      type: 'system',
      systemTokenId: 'switch-test',
      name: 'test',
      scopes: [writable ? 'integrations:write:bigbrain' : 'integrations:read:bigbrain'],
    })
    const response = await app.request('/api/integrations/providers/bigbrain/enabled', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    })
    expect(response.status).toBe(writable ? 200 : 403)
    expect(calls.setEnabled.mock.calls.length).toBe(writable ? 1 : 0)
    if (writable) {
      expect(await response.json()).toEqual({ enabled: false })
      const invalid = await app.request('/api/integrations/providers/bigbrain/enabled', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: 'false' }),
      })
      expect(invalid.status).toBe(400)
      expect(calls.setEnabled.mock.calls.length).toBe(1)
    }
  }
})

test('output catalog exposes event-specific predicate types only to authenticated callers', async () => {
  expect((await createApp().app.request('/api/integrations/outputs')).status).toBe(401)
  const { app, calls } = createApp({ type: 'system', systemTokenId: 'token-1', name: 'test', scopes: [] })
  const response = await app.request('/api/integrations/outputs')
  expect(response.status).toBe(200)
  const catalog: import('@ficus/shared').IntegrationOutputDescriptor[] = await response.json()
  const assigned = catalog.find((event) => event.integration === 'github' && event.output === 'issue.assigned')!
  expect(assigned.predicateFields!['issue.number'].type).toBe('number')
  expect(assigned.predicateFields!.labels.type).toBe('string[]')
  expect(assigned.predicateFields!['pullRequest.number']).toBeUndefined()
  expect(assigned.predicateFields!.body).toBeUndefined()
  expect(calls.list).not.toHaveBeenCalled()
  expect(calls.get).not.toHaveBeenCalled()
})

test('common GitHub callback/completion select self-human authority only from stored personal purpose', async () => {
  const [user] = await db
    .insert(users)
    .values({ email: `${crypto.randomUUID()}@personal-callback.test` })
    .returning()
  const identity = { type: 'user' as const, userId: user!.id }
  try {
    const { app, calls } = createApp(identity, 'github')
    calls.authorizationPurpose.mockResolvedValue('github_identity')
    const state = 's'.repeat(43),
      localFlowId = crypto.randomUUID(),
      handle = 'h'.repeat(43)
    const callback = await app.request('/api/integrations/providers/github/authorization/callback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state, code: 'code' }),
    })
    expect(callback.status).toBe(200)
    expect(calls.authorizationPurpose).toHaveBeenCalledWith({
      providerKey: 'github',
      userId: user!.id,
      source: { kind: 'callback', state },
    })
    expect(calls.authorizationCallback).toHaveBeenCalledWith(expect.objectContaining({ userId: user!.id, identity }))
    const complete = await app.request('/api/integrations/providers/github/authorization/complete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ localFlowId, handle }),
    })
    expect(complete.status).toBe(200)
    expect(calls.authorizationPurpose).toHaveBeenCalledWith({
      providerKey: 'github',
      userId: user!.id,
      source: { kind: 'complete', localFlowId },
    })
    expect(calls.authorizationComplete).toHaveBeenCalledWith(expect.objectContaining({ userId: user!.id, identity }))
    calls.authorizationPurpose.mockResolvedValue('integration')
    expect(
      (
        await app.request('/api/integrations/providers/github/authorization/callback', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ state, code: 'code' }),
        })
      ).status
    ).toBe(403)
    expect(calls.authorizationCallback).toHaveBeenCalledTimes(1)
  } finally {
    await db.delete(users).where(eq(users.id, user!.id))
  }
})

test('personal-purpose callback authority cannot be selected by body/path or inherited agent/system ownership', async () => {
  const [user] = await db
    .insert(users)
    .values({ email: `${crypto.randomUUID()}@personal-callback.test` })
    .returning()
  try {
    for (const identity of [
      { type: 'agent' as const, agentId: crypto.randomUUID(), squadId: crypto.randomUUID(), userId: user!.id },
      { type: 'system' as const, systemTokenId: crypto.randomUUID(), name: 'admin', scopes: ['*'] },
    ]) {
      const { app, calls } = createApp(identity, 'github')
      calls.authorizationPurpose.mockResolvedValue('github_identity')
      expect(
        (
          await app.request('/api/integrations/providers/github/authorization/callback', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ state: 's'.repeat(43), code: 'code' }),
          })
        ).status
      ).toBe(403)
      expect(calls.authorizationPurpose).not.toHaveBeenCalled()
      expect(calls.authorizationCallback).not.toHaveBeenCalled()
    }
    const { app, calls } = createApp({ type: 'user', userId: user!.id })
    calls.authorizationPurpose.mockResolvedValue('github_identity')
    expect(
      (
        await app.request('/api/integrations/providers/notion/authorization/callback', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ state: 's'.repeat(43), code: 'code' }),
        })
      ).status
    ).toBe(403)
    expect(
      (
        await app.request('/api/integrations/providers/github/authorization/callback', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ state: 's'.repeat(43), code: 'code', purpose: 'github_identity' }),
        })
      ).status
    ).toBe(400)
    expect(calls.authorizationCallback).not.toHaveBeenCalled()
  } finally {
    await db.delete(users).where(eq(users.id, user!.id))
  }
})

test('common personal callback reports generation/ownership domain refusals without a generic server error', async () => {
  const { GitHubFeedbackError } = await import('../services/integrations/github/feedback-trust')
  const [user] = await db
    .insert(users)
    .values({ email: `${crypto.randomUUID()}@personal-callback.test` })
    .returning()
  try {
    const { app, calls } = createApp({ type: 'user', userId: user!.id }, 'github')
    calls.authorizationPurpose.mockResolvedValue('github_identity')
    calls.authorizationCallback.mockImplementationOnce(async () => {
      throw new GitHubFeedbackError('identity_proof_changed', 409)
    })
    const response = await app.request('/api/integrations/providers/github/authorization/callback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: 's'.repeat(43), code: 'code' }),
    })
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'identity_proof_changed', code: 'identity_proof_changed' })
  } finally {
    await db.delete(users).where(eq(users.id, user!.id))
  }
})

test('local BigBrain endpoints require instance provider permissions before resolving bindings', async () => {
  const denied = createApp({
    type: 'system',
    systemTokenId: 'token-local-denied',
    name: 'local',
    scopes: ['integrations:read:github'],
  })
  expect((await denied.app.request('/api/integrations/providers/bigbrain/local-bindings')).status).toBe(403)
  expect(denied.calls.localList).not.toHaveBeenCalled()
  const allowed = createApp({
    type: 'system',
    systemTokenId: 'token-local',
    name: 'local',
    scopes: ['integrations:read:bigbrain', 'integrations:write:bigbrain'],
  })
  expect((await allowed.app.request('/api/integrations/providers/bigbrain/local-bindings')).status).toBe(200)
  const post = (body: unknown) =>
    allowed.app.request('/api/integrations/providers/bigbrain/local-connections', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  expect((await post({ bindingId: 'approved', displayName: 'Memory', executablePath: '/evil' })).status).toBe(400)
  expect(allowed.calls.localCreate).not.toHaveBeenCalled()
  expect((await post({ bindingId: 'approved', displayName: 'Memory' })).status).toBe(201)
  expect(allowed.calls.localCreate).toHaveBeenCalledWith(
    { bindingId: 'approved', displayName: 'Memory' },
    expect.any(String)
  )
  allowed.calls.localCreate.mockRejectedValueOnce(new IntegrationConnectionNameTakenError('Memory'))
  const taken = await post({ bindingId: 'approved', displayName: 'Memory' })
  expect(taken.status).toBe(409)
  expect(await taken.json()).toEqual({
    error: 'An account named “Memory” already exists. Choose another name.',
    code: 'name_taken',
  })
})

describe('one-click local BigBrain setup', () => {
  const SETUP = '/api/integrations/providers/bigbrain/local-setup'
  const post = (app: Hono, body: unknown, headers: Record<string, string> = {}) =>
    app.request(SETUP, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
  const valid = { vaultId: 'a'.repeat(16), confirmVaultAccess: true }
  async function withUser(permissions: string[], run: (userId: string) => Promise<void>) {
    const [user] = await db
      .insert(users)
      .values({ email: `${crypto.randomUUID()}@example.com` })
      .returning()
    const [role] = await db
      .insert(roles)
      .values({ name: 'BigBrain setup', slug: `bigbrain-setup-${crypto.randomUUID()}`, permissions })
      .returning()
    await db
      .insert(roleAssignments)
      .values({ subjectType: 'user', subjectId: user!.id, roleId: role!.id, scope: 'system' })
    try {
      await run(user!.id)
    } finally {
      await db.delete(roleAssignments).where(eq(roleAssignments.roleId, role!.id))
      await db.delete(roles).where(eq(roles.id, role!.id))
      await db.delete(users).where(eq(users.id, user!.id))
    }
  }

  test('state needs read permission; setup needs write permission and a signed-in person', async () => {
    const reader = createApp({ type: 'system', systemTokenId: 't', name: 't', scopes: ['integrations:read:github'] })
    expect((await reader.app.request(SETUP)).status).toBe(403)
    expect(reader.calls.localSetupState).not.toHaveBeenCalled()
    const token = createApp({
      type: 'system',
      systemTokenId: 't',
      name: 't',
      scopes: ['integrations:read:bigbrain', 'integrations:write:bigbrain'],
    })
    expect((await token.app.request(SETUP)).status).toBe(200)
    // A fully permitted system token is still not a person: it cannot run the host command.
    const refused = await post(token.app, valid)
    expect(refused.status).toBe(403)
    expect((await refused.json()).code).toBe('user_session_required')
    expect(token.calls.localSetupConnect).not.toHaveBeenCalled()
    await withUser(['integrations:read:bigbrain'], async (userId) => {
      const { app, calls } = createApp({ type: 'user', userId })
      expect((await post(app, valid)).status).toBe(403)
      expect(calls.localSetupConnect).not.toHaveBeenCalled()
    })
    await withUser(['integrations:write:bigbrain'], async (userId) => {
      const { app, calls } = createApp({ type: 'user', userId })
      expect((await post(app, valid)).status).toBe(200)
      expect(calls.localSetupConnect).toHaveBeenCalledWith(valid, `user:${userId}`)
    })
  })

  test('accepts only a vault selection and explicit access confirmation, never argv/executable/env', async () => {
    await withUser(['integrations:write:bigbrain'], async (userId) => {
      const { app, calls } = createApp({ type: 'user', userId })
      for (const body of [
        { ...valid, executablePath: '/tmp/evil' },
        { ...valid, args: ['mcp', 'config', '--client', 'deadbeef'] },
        { ...valid, env: { BIGBRAIN_TOKENS: '/tmp/x' } },
        { ...valid, vaultPath: '/vault' }, // both selections
        { confirmVaultAccess: true }, // neither
        { vaultId: 'a'.repeat(16) }, // no confirmation
        { vaultId: 'a'.repeat(16), confirmVaultAccess: false },
        { vaultId: '$(touch /tmp/pwned)', confirmVaultAccess: true },
        { vaultPath: 'x'.repeat(5000), confirmVaultAccess: true },
      ])
        expect((await post(app, body)).status).toBe(400)
      expect(calls.localSetupConnect).not.toHaveBeenCalled()
      expect(
        (await post(app, { vaultPath: '/Users/me/My Vault', confirmVaultAccess: true, replaceExisting: true })).status
      ).toBe(200)
      expect(calls.localSetupConnect).toHaveBeenCalledWith(
        { vaultPath: '/Users/me/My Vault', confirmVaultAccess: true, replaceExisting: true },
        `user:${userId}`
      )
    })
  })

  test('maps setup refusals to fixed codes and statuses', async () => {
    await withUser(['integrations:write:bigbrain'], async (userId) => {
      const { app, calls } = createApp({ type: 'user', userId })
      for (const [code, status] of [
        ['unsupported_host', 403],
        ['confirmation_required', 409],
        ['busy', 409],
        ['executable_missing', 400],
        ['upstream_failed', 400],
      ] as const) {
        calls.localSetupConnect.mockImplementationOnce(async () => {
          throw new BigbrainSetupError(code, code === 'unsupported_host' ? 'Unavailable on Ficus Cloud.' : undefined)
        })
        const response = await post(app, valid)
        expect(response.status).toBe(status)
        expect((await response.json()).code).toBe(code)
      }
      calls.localSetupConnect.mockImplementationOnce(async () => {
        throw new Error('raw upstream detail /private/path')
      })
      const unexpected = await post(app, valid)
      expect(unexpected.status).toBe(500)
      expect(await unexpected.text()).not.toContain('/private/path')
    })
  })

  test('cookie sessions without the CSRF header are refused before setup runs', async () => {
    await withUser(['integrations:write:bigbrain'], async (userId) => {
      const { app, calls } = createApp({ type: 'user', userId }, 'bigbrain', { csrf: true })
      const forged = await post(app, valid, { cookie: 'ficus_session=session' })
      expect(forged.status).toBe(403)
      expect(calls.localSetupConnect).not.toHaveBeenCalled()
      const crossOrigin = await post(app, valid, { authorization: 'Bearer device', origin: 'null' })
      expect(crossOrigin.status).toBe(403)
      expect(calls.localSetupConnect).not.toHaveBeenCalled()
      expect((await post(app, valid, { cookie: 'ficus_session=session', 'x-ficus-csrf': '1' })).status).toBe(200)
    })
  })

  test('removing a local connection releases its managed binding', async () => {
    const { app, calls } = createApp({
      type: 'system',
      systemTokenId: 't',
      name: 't',
      scopes: ['integrations:write:bigbrain'],
    })
    calls.get.mockImplementation(async () => ({
      ...summary,
      configuration: { version: 2, bindingId: 'vault-0123456789ab' },
      usage: { squadCount: 0, squads: [] },
    }))
    expect((await app.request(`/api/integrations/connections/${summary.id}`, { method: 'DELETE' })).status).toBe(204)
    expect(calls.localSetupRelease).toHaveBeenCalledWith('vault-0123456789ab')
  })

  test('a removal names the account that keeps the access alive at the provider', async () => {
    const { app, calls } = createApp({
      type: 'system',
      systemTokenId: 't',
      name: 't',
      scopes: ['integrations:write:bigbrain'],
    })
    calls.remove.mockImplementation(async () => ({ accessKeptFor: 'Acme (2)' }))
    const response = await app.request(`/api/integrations/connections/${summary.id}`, { method: 'DELETE' })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ accessKeptFor: 'Acme (2)' })
  })
})

test('unsupported catalog state is public and rejects API enable before persisting, but permits disable', async () => {
  const { app, calls } = createApp({
    type: 'system',
    systemTokenId: 'test',
    name: 'test',
    scopes: ['integrations:write:bigbrain'],
  })
  const reason = 'BigBrain is unavailable on Ficus Cloud.'
  calls.catalog.mockImplementation(
    () => [{ key: 'bigbrain', availability: { available: false, reason }, enabled: false }] as any
  )
  const catalog = await app.request('/api/integrations/catalog')
  expect((await catalog.json()).integrations[0].availability).toEqual({ available: false, reason })
  const request = (enabled: boolean) =>
    app.request('/api/integrations/providers/bigbrain/enabled', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled }),
    })
  const response = await request(true)
  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({ error: reason, code: 'unsupported_host' })
  expect(calls.setEnabled).not.toHaveBeenCalled()
  expect((await request(false)).status).toBe(200)
})

describe('managed shared BigBrain on Ficus Cloud', () => {
  const previousManaged = process.env.FICUS_MANAGED
  const cleanups: Array<() => Promise<void>> = []
  beforeAll(() => {
    process.env.FICUS_MANAGED = '1'
  })
  afterAll(() => {
    if (previousManaged === undefined) delete process.env.FICUS_MANAGED
    else process.env.FICUS_MANAGED = previousManaged
  })
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup()
  })
  async function human(permissions: string[], squadPermissions: string[] = []) {
    const [user] = await db
      .insert(users)
      .values({ email: `${crypto.randomUUID()}@example.com` })
      .returning()
    const [squad] = await db
      .insert(squads)
      .values({ name: `Managed BigBrain ${crypto.randomUUID()}`, purpose: 'test' })
      .returning()
    const roleIds: string[] = []
    for (const [scope, granted] of [
      ['system', permissions],
      ['squad', squadPermissions],
    ] as const) {
      if (!granted.length) continue
      const [role] = await db
        .insert(roles)
        .values({
          name: `Managed ${crypto.randomUUID()}`,
          slug: `managed-${crypto.randomUUID()}`,
          permissions: granted,
        })
        .returning()
      roleIds.push(role.id)
      await db.insert(roleAssignments).values({
        subjectType: 'user',
        subjectId: user.id,
        roleId: role.id,
        scope,
        squadId: scope === 'squad' ? squad.id : null,
      })
    }
    const { invalidatePermissionCache } = await import('../services/rbac/permissions')
    invalidatePermissionCache()
    cleanups.push(async () => {
      for (const roleId of roleIds) {
        await db.delete(roleAssignments).where(eq(roleAssignments.roleId, roleId))
        await db.delete(roles).where(eq(roles.id, roleId))
      }
      await db.delete(squads).where(eq(squads.id, squad.id))
      await db.delete(users).where(eq(users.id, user.id))
      invalidatePermissionCache()
    })
    return { identity: { type: 'user' as const, userId: user.id }, squadId: squad.id }
  }
  const wildcardAutomation: Identity = { type: 'system', systemTokenId: 'auto', name: 'auto', scopes: ['*'] }
  const json = (body: unknown, method = 'POST') => ({
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

  test('generic lifecycle mutations cannot bypass the managed vault lifecycle, even for admins', async () => {
    const { identity } = await human(['*'])
    for (const actor of [identity, wildcardAutomation]) {
      const { app, calls } = createApp(actor, 'bigbrain')
      for (const [path, init] of [
        [`/api/integrations/connections/${summary.id}/enable`, { method: 'POST' }],
        [`/api/integrations/connections/${summary.id}/validate`, { method: 'POST' }],
        [`/api/integrations/connections/${summary.id}/refresh`, { method: 'POST' }],
        [`/api/integrations/connections/${summary.id}`, { method: 'DELETE' }],
        ['/api/integrations/providers/bigbrain/default', json({ connectionId: summary.id }, 'PUT')],
      ] as const) {
        const response = await app.request(path, init)
        expect([path, response.status]).toEqual([path, 409])
        expect((await response.json()).code).toBe('managed_lifecycle')
      }
      expect(calls.enable).not.toHaveBeenCalled()
      expect(calls.validate).not.toHaveBeenCalled()
      expect(calls.remove).not.toHaveBeenCalled()
      // Disabling is an immediate access fence, never a lifecycle bypass: still allowed.
      const disable = await app.request(`/api/integrations/connections/${summary.id}/disable`, json({}))
      expect(disable.status).toBe(200)
    }
  })

  test('only enabled humans with BigBrain read authority enumerate or open managed vault connections', async () => {
    const reader = await human(['integrations:read:bigbrain'])
    const allowed = createApp(reader.identity, 'bigbrain')
    expect((await allowed.app.request('/api/integrations/connections?provider=bigbrain')).status).toBe(200)
    expect((await allowed.app.request(`/api/integrations/connections/${summary.id}`)).status).toBe(200)
    // Wildcard automation passes the generic permission but is not a human: refused, and an
    // unassigned vault is indistinguishable from a missing one. Unscoped agents never pass at all.
    for (const [actor, expected] of [
      [wildcardAutomation, [403, 404]],
      [{ type: 'agent', agentId: crypto.randomUUID(), squadId: crypto.randomUUID() } as Identity, [403, 403]],
    ] as const) {
      const { app, calls } = createApp(actor, 'bigbrain')
      const list = await app.request('/api/integrations/connections?provider=bigbrain')
      const detail = await app.request(`/api/integrations/connections/${summary.id}`)
      expect([list.status, detail.status]).toEqual([...expected])
      expect(calls.list).not.toHaveBeenCalled()
      expect(calls.get).not.toHaveBeenCalled()
    }
  })

  test('the managed connection list holds only live vaults: a deleted vault connection is never listed', async () => {
    const reader = await human(['integrations:read:bigbrain'])
    const live = spyOn(managedVaultStore, 'liveConnectionIds')
    try {
      live.mockResolvedValueOnce(new Set())
      const retired = await createApp(reader.identity, 'bigbrain').app.request(
        '/api/integrations/connections?provider=bigbrain'
      )
      expect(retired.status).toBe(200)
      expect(await retired.json()).toEqual([])
      live.mockResolvedValueOnce(new Set([summary.id]))
      const current = await createApp(reader.identity, 'bigbrain').app.request(
        '/api/integrations/connections?provider=bigbrain'
      )
      expect((await current.json()).map((row: { id: string }) => row.id)).toEqual([summary.id])
    } finally {
      live.mockRestore()
    }
  })

  test('squad readers see only assigned vaults; managers see the pool', async () => {
    const reader = await human([], ['integrations:read'])
    const squadView = createApp(reader.identity, 'bigbrain')
    await squadView.app.request(`/api/squads/${reader.squadId}/integrations/bigbrain`)
    expect(squadView.calls.selection).toHaveBeenCalledWith(reader.squadId, 'bigbrain', { audience: 'assigned' })
    const manager = await human(['integrations:read:bigbrain'], ['integrations:read'])
    const managerView = createApp(manager.identity, 'bigbrain')
    await managerView.app.request(`/api/squads/${manager.squadId}/integrations/bigbrain`)
    expect(managerView.calls.selection).toHaveBeenCalledWith(manager.squadId, 'bigbrain', { audience: 'manager' })
  })

  test('attaching a vault needs a literal human with instance and squad write; inherit-default is refused', async () => {
    const squadOnly = await human([], ['integrations:write', 'integrations:read'])
    const refused = createApp(squadOnly.identity, 'bigbrain')
    const attempt = await refused.app.request(
      `/api/squads/${squadOnly.squadId}/integrations/bigbrain/assignment`,
      json({ connectionId: summary.id }, 'PUT')
    )
    expect(attempt.status).toBe(403)
    expect(refused.calls.assign).not.toHaveBeenCalled()
    const manager = await human(['integrations:write:bigbrain'], ['integrations:write', 'integrations:read'])
    const allowed = createApp(manager.identity, 'bigbrain')
    const attach = await allowed.app.request(
      `/api/squads/${manager.squadId}/integrations/bigbrain/assignment`,
      json({ connectionId: summary.id }, 'PUT')
    )
    expect(attach.status).toBe(200)
    expect(allowed.calls.assign).toHaveBeenCalled()
    const inherit = await allowed.app.request(
      `/api/squads/${manager.squadId}/integrations/bigbrain/scope`,
      json({ inheritDefault: true }, 'PUT')
    )
    expect(inherit.status).toBe(409)
  })
})

test('manual credential create and replacement reject values shorter than eight characters', async () => {
  const { app, calls } = createApp(
    { type: 'system', systemTokenId: 'min-test', name: 'test', scopes: ['*'] },
    'example'
  )
  for (const credential of ['x', '1234567', '    1234567   ', '          ']) {
    const created = await app.request('/api/integrations/connections', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'example', displayName: 'Example', credential }),
    })
    expect(created.status).toBe(400)
    const replaced = await app.request(`/api/integrations/connections/${summary.id}/credential`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ credential }),
    })
    expect(replaced.status).toBe(400)
  }
  expect(calls.create).not.toHaveBeenCalled()
  expect(calls.replaceCredential).not.toHaveBeenCalled()
})

test('manual credential routes pass normalized valid input to create and replace', async () => {
  const { app, calls } = createApp(
    { type: 'system', systemTokenId: 'normalization-test', name: 'test', scopes: ['*'] },
    'example'
  )
  const created = await app.request('/api/integrations/connections', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      provider: 'example',
      displayName: 'Example',
      credential: '  synthetic-effective-route-token  ',
    }),
  })
  expect(created.status).toBe(201)
  expect(calls.create.mock.calls[0]?.[0]).toMatchObject({ credential: 'synthetic-effective-route-token' })
  const replaced = await app.request(`/api/integrations/connections/${summary.id}/credential`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ credential: '  synthetic-effective-route-replacement  ' }),
  })
  expect(replaced.status).toBe(200)
  expect(calls.replaceCredential.mock.calls[0]?.[1]).toBe('synthetic-effective-route-replacement')
})

test('GHCR account settings are permission-checked before looking up a connection or parsing a PAT', async () => {
  const path = `/api/integrations/connections/${summary.id}/ghcr`
  const system = (scopes: string[]): Identity => ({ type: 'system', systemTokenId: 'fixture', name: 'fixture', scopes })
  const patch = { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: 'malformed' }
  expect((await createApp().app.request(path)).status).toBe(401)
  const squadOnly = createApp(system(['integrations:use']), 'github').app
  expect((await squadOnly.request(path)).status).toBe(403)
  expect((await squadOnly.request(path, patch)).status).toBe(403)
  const reader = createApp(system(['integrations:read:github']), 'github').app
  expect((await reader.request(path)).status).toBe(404)
  expect((await reader.request(path, patch)).status).toBe(403)
  const admin = createApp(system(['*']), 'github', { csrf: true }).app
  expect((await admin.request(path, patch)).status).toBe(400)
  const cookie = { ...patch, headers: { ...patch.headers, Cookie: 'ficus_session=fixture' } }
  expect((await admin.request(path, cookie)).status).toBe(403)
})

test('GHCR account settings persist a write-only encrypted token and return only safe status', async () => {
  const login = `ghcr-${crypto.randomUUID().slice(0, 8)}`
  const account = await createTestGitHubConnection({ login })
  const path = `/api/integrations/connections/${account.id}/ghcr`
  const system = (scopes: string[]): Identity => ({
    type: 'system',
    systemTokenId: 'ghcr-fixture',
    name: 'fixture',
    scopes,
  })
  const writer = createApp(system(['integrations:write:github']), 'github').app
  const reader = createApp(system(['integrations:read:github']), 'github').app
  const send = (body: unknown) =>
    writer.request(path, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  const pat = `ghp_${'SYNTHETIC'.repeat(4)}`
  const expiresAt = '2099-01-01T00:00:00.000Z'
  const approved = `ghcr.io/example-org/example-image@sha256:${'a'.repeat(64)}`
  const valid = { enabled: true, username: 'example-reader', images: [approved], credential: { pat, expiresAt } }
  try {
    expect(await (await reader.request(path)).json()).toMatchObject({
      enabled: false,
      assignments: [],
      credential: { present: false },
    })
    for (const [input, status] of [
      [{ ...valid, images: ['ghcr.io/example-org/example-image'] }, 400],
      [{ ...valid, images: ['docker.io/example-org/example-image:latest'] }, 400],
      [{ ...valid, credential: { pat: 'wrong-kind', expiresAt } }, 400],
      [{ ...valid, credential: { pat, expiresAt: '2000-01-01T00:00:00Z' } }, 409],
      [{ ...valid, extra: pat }, 400],
      [{ ...valid, extra: 'x'.repeat(32 * 1024) }, 413],
    ] as const) {
      const response = await send(input)
      expect(response.status).toBe(status)
      expect(await response.text()).not.toContain(pat)
    }
    const response = await send(valid)
    expect(response.status).toBe(200)
    const storedStatus = await response.json()
    expect(storedStatus).toMatchObject({
      enabled: true,
      connectionId: account.id,
      images: [approved],
      credential: { present: true, expiresAt },
    })
    expect(JSON.stringify(storedStatus)).not.toContain(pat)
    const read = await reader.request(path)
    expect(read.headers.get('Cache-Control')).toBe('no-store')
    expect(await read.json()).toEqual(storedStatus)
    const [row] = await db
      .select()
      .from(githubGhcrCapabilities)
      .where(eq(githubGhcrCapabilities.connectionId, account.id))
    expect(row?.patCiphertext).toBeTruthy()
    expect(JSON.stringify(row)).not.toContain(pat)
    const audit = await db
      .select()
      .from(integrationAuditEvents)
      .where(eq(integrationAuditEvents.connectionId, account.id))
    expect(audit).toMatchObject([{ action: 'ghcr_credential_set', actorKey: 'system-token:ghcr-fixture' }])
    expect(JSON.stringify(audit)).not.toContain(pat)
    expect(await (await send({ credential: null })).json()).toMatchObject({
      enabled: false,
      credential: { present: false },
    })
    // No approved images, no expiry and no login: the connected account reads every image the token can.
    const allowAll = await send({ enabled: true, images: [], username: null })
    expect(allowAll.status).toBe(409)
    const minimal = await writer.request(path, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, images: [], credential: { pat } }),
    })
    expect(minimal.status).toBe(200)
    expect(await minimal.json()).toMatchObject({
      enabled: true,
      accountLogin: login,
      username: 'example-reader',
      images: [],
      credential: { present: true, expiresAt: null, expired: false },
    })
  } finally {
    await db.delete(integrationAuditEvents).where(eq(integrationAuditEvents.connectionId, account.id))
    await account.dispose()
  }
})
