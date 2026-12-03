import { describe, expect, it, spyOn, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { db, squads, integrationConnections } from '../../db'
import { useEnabledIntegrationFixtures } from '../../test-utils/enabled-integrations'
import { createTestGitHubConnection } from '../../test-utils/github-connection'
import { DbIntegrationConnectionRepository } from '../integrations/db-connection-repository'
import {
  FICUS_FALLBACK_GIT_IDENTITY,
  gitIdentityEnv,
  resolveGitIdentity,
  resolveGitIdentityFromMetadata,
} from './git-identity'
import { dockerGitIdentityArgs } from './docker/manager'
import { buildSandboxPodSpec } from './k8s/pod-spec'
import { resolveBoxGitIdentityEnv } from './vm/file-sync'
import * as authorDefaultsModule from '../integrations/github/author-defaults'
import * as secretsModule from '../secrets'
useEnabledIntegrationFixtures('github')

function secretStore(values: Record<string, string | undefined>) {
  return (key: string) => values[key]
}

describe('resolveGitIdentityFromMetadata', () => {
  it('uses global fallbacks when no squad override is configured', () => {
    const identity = resolveGitIdentityFromMetadata({
      metadata: {},
      getSecret: secretStore({
        GITHUB_TOKEN: 'global-token',
        GIT_USER_NAME: 'Global Bot',
        GIT_USER_EMAIL: 'global@example.com',
      }),
    })

    expect(identity).toEqual({
      gitUserName: 'Global Bot',
      gitUserEmail: 'global@example.com',
    })
  })

  it('ignores retired global and per-squad token references and plaintext token metadata', () => {
    const identity = resolveGitIdentityFromMetadata({
      metadata: {
        githubIdentity: {
          githubTokenSecretKey: 'SQUAD_GITHUB_TOKEN',
          githubToken: 'must-not-be-used',
        },
      },
      getSecret: secretStore({
        SQUAD_GITHUB_TOKEN: 'squad-token',
        GITHUB_TOKEN: 'global-token',
      }),
    })

    expect(identity).not.toHaveProperty('githubToken')
  })

  it('gives squad git identity precedence over the Git Author settings', () => {
    const identity = resolveGitIdentityFromMetadata({
      metadata: {
        githubIdentity: {
          gitUserName: 'Squad Bot',
          gitUserEmail: 'squad@example.com',
        },
      },
      getSecret: secretStore({
        GIT_USER_NAME: 'Global Bot',
        GIT_USER_EMAIL: 'global@example.com',
      }),
    })

    expect(identity.gitUserName).toBe('Squad Bot')
    expect(identity.gitUserEmail).toBe('squad@example.com')
  })

  it('never reads the machine’s own git config', () => {
    // The core process's ~/.gitconfig used to be a tier here; it is not one on any runtime.
    const identity = resolveGitIdentityFromMetadata({ metadata: {}, getSecret: secretStore({}) })
    expect(identity.fallback).toEqual({ gitUserName: true, gitUserEmail: true })
  })
})

describe('Ficus fallback identity', () => {
  it('is used when nothing else resolves', () => {
    expect(resolveGitIdentityFromMetadata({ metadata: {}, getSecret: secretStore({}) })).toEqual({
      ...FICUS_FALLBACK_GIT_IDENTITY,
      fallback: { gitUserName: true, gitUserEmail: true },
    })
  })

  it('fills only the half that did not resolve', () => {
    expect(resolveGitIdentityFromMetadata({ getSecret: secretStore({ GIT_USER_NAME: 'Settings Name' }) })).toEqual({
      gitUserName: 'Settings Name',
      gitUserEmail: FICUS_FALLBACK_GIT_IDENTITY.gitUserEmail,
      fallback: { gitUserName: false, gitUserEmail: true },
    })
    expect(
      resolveGitIdentityFromMetadata({ getSecret: secretStore({ GIT_USER_EMAIL: 'secret@example.com' }) })
    ).toEqual({
      gitUserName: FICUS_FALLBACK_GIT_IDENTITY.gitUserName,
      gitUserEmail: 'secret@example.com',
      fallback: { gitUserName: true, gitUserEmail: false },
    })
  })

  it('a fallback inherited from the defaults pass stays a fallback', () => {
    const defaults = resolveGitIdentityFromMetadata({ getSecret: secretStore({ GIT_USER_NAME: 'Settings Name' }) })
    expect(
      resolveGitIdentityFromMetadata({
        metadata: { githubIdentity: { gitUserEmail: 'squad@example.com' } },
        getSecret: secretStore({}),
        githubDefaults: defaults,
      })
    ).toEqual({ gitUserName: 'Settings Name', gitUserEmail: 'squad@example.com' })
    expect(resolveGitIdentityFromMetadata({ getSecret: secretStore({}), githubDefaults: defaults }).fallback).toEqual({
      gitUserName: false,
      gitUserEmail: true,
    })
  })

  it('a fallback half reaches the box only as FICUS_GIT_FALLBACK_*, never as git’s own identity env', () => {
    const env = gitIdentityEnv(
      resolveGitIdentityFromMetadata({ getSecret: secretStore({ GIT_USER_NAME: 'Settings Name' }) })
    )
    expect(env).toEqual({
      GIT_USER_NAME: 'Settings Name',
      GIT_AUTHOR_NAME: 'Settings Name',
      GIT_COMMITTER_NAME: 'Settings Name',
      FICUS_GIT_FALLBACK_EMAIL: FICUS_FALLBACK_GIT_IDENTITY.gitUserEmail,
    })
  })

  it('loses to every configured source', () => {
    const sources = [
      { metadata: { githubIdentity: { gitUserName: 'Squad', gitUserEmail: 'squad@example.com' } } },
      { getSecret: secretStore({ GIT_USER_NAME: 'Squad', GIT_USER_EMAIL: 'squad@example.com' }) },
      { githubDefaults: { gitUserName: 'Squad', gitUserEmail: 'squad@example.com' } },
    ]
    for (const source of sources) {
      expect(resolveGitIdentityFromMetadata({ getSecret: secretStore({}), ...source })).toEqual({
        gitUserName: 'Squad',
        gitUserEmail: 'squad@example.com',
      })
    }
  })
})

describe('gitIdentityEnv', () => {
  test("emits git's own author/committer vars, not just ficus's GIT_USER_* names", () => {
    const env = gitIdentityEnv({ gitUserName: 'ficusagent', gitUserEmail: 'agent@users.noreply.github.com' })
    // GIT_USER_* are Ficus's names and git ignores them; only these four are honored by git.
    expect(env).toMatchObject({
      GIT_AUTHOR_NAME: 'ficusagent',
      GIT_AUTHOR_EMAIL: 'agent@users.noreply.github.com',
      GIT_COMMITTER_NAME: 'ficusagent',
      GIT_COMMITTER_EMAIL: 'agent@users.noreply.github.com',
    })
  })

  test("keeps GIT_USER_* so the image's existing translation step still works", () => {
    const env = gitIdentityEnv({ gitUserName: 'ficusagent', gitUserEmail: 'agent@example.com' })
    expect(env.GIT_USER_NAME).toBe('ficusagent')
    expect(env.GIT_USER_EMAIL).toBe('agent@example.com')
  })

  test('omits every variable when the identity is unresolved', () => {
    // Assert on KEYS, not toEqual({}): toEqual ignores undefined-valued properties,
    // so `{ GIT_USER_NAME: undefined }` would satisfy it and a guard regression
    // (emitting the vars unconditionally) would ship green.
    expect(Object.keys(gitIdentityEnv({}))).toEqual([])
  })

  test('emits only the half that resolved', () => {
    expect(Object.keys(gitIdentityEnv({ gitUserName: 'only-name' })).sort()).toEqual([
      'GIT_AUTHOR_NAME',
      'GIT_COMMITTER_NAME',
      'GIT_USER_NAME',
    ])
  })

  test('the emitted vars outrank a repo-local [user] section — the shadowing that caused #1005', async () => {
    // A stale `[user]` in a cloned repo silently reattributed every commit made in it,
    // while the sandbox's *global* identity was correct. Agents clone repos themselves,
    // so there is no per-repo hook to clean one up; only git's own env vars win.
    const dir = `${process.env.TMPDIR ?? '/tmp'}/ficus-git-identity-${Bun.hash(String(Math.random()))}`
    await Bun.$`mkdir -p ${dir}`.quiet()
    try {
      await Bun.$`git init -q .`.cwd(dir).quiet()
      await Bun.$`git config --local user.name Stale`.cwd(dir).quiet()
      await Bun.$`git config --local user.email stale@example.invalid`.cwd(dir).quiet()

      // Clear any ambient git identity: a git hook, `git rebase -x`, some CI
      // runners, or a Docker-runtime Ficus sandbox can already export these, and
      // they outrank the local [user] this probe is trying to demonstrate.
      const hermetic = {
        ...process.env,
        GIT_AUTHOR_NAME: undefined,
        GIT_AUTHOR_EMAIL: undefined,
        GIT_COMMITTER_NAME: undefined,
        GIT_COMMITTER_EMAIL: undefined,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
      } as Record<string, string | undefined>

      const shadowed = await Bun.$`git var GIT_AUTHOR_IDENT`.cwd(dir).env(hermetic).quiet()
      expect(shadowed.stdout.toString()).toContain('stale@example.invalid')

      const env = gitIdentityEnv({ gitUserName: 'ficusagent', gitUserEmail: 'agent@users.noreply.github.com' })
      const resolved = await Bun.$`git var GIT_AUTHOR_IDENT`
        .cwd(dir)
        .env({ ...hermetic, ...env })
        .quiet()
      expect(resolved.stdout.toString()).toContain('agent@users.noreply.github.com')
      expect(resolved.stdout.toString()).not.toContain('stale@example.invalid')
    } finally {
      await Bun.$`rm -rf ${dir}`.quiet()
    }
  })
})

test('the connected GitHub account beats the Git Author settings, and a squad identity beats both, per field', () => {
  const settings = secretStore({ GIT_USER_NAME: 'Settings Name', GIT_USER_EMAIL: 'settings@example.com' })
  const github = { gitUserName: 'GitHub Name', gitUserEmail: 'github@example.com' }
  // No account connected: the settings are the author.
  expect(resolveGitIdentityFromMetadata({ getSecret: settings })).toEqual({
    gitUserName: 'Settings Name',
    gitUserEmail: 'settings@example.com',
  })
  // Connected: the account wins over the settings.
  expect(resolveGitIdentityFromMetadata({ getSecret: settings, githubDefaults: github })).toEqual(github)
  // An account that names only one half leaves the other to the settings.
  expect(
    resolveGitIdentityFromMetadata({
      getSecret: settings,
      githubDefaults: { ...github, gitUserEmail: 'ignored@example.com', fallback: { gitUserEmail: true } },
    })
  ).toEqual({ gitUserName: 'GitHub Name', gitUserEmail: 'settings@example.com' })
  expect(
    resolveGitIdentityFromMetadata({
      getSecret: settings,
      githubDefaults: github,
      metadata: { githubIdentity: { gitUserEmail: 'squad@example.com' } },
    })
  ).toEqual({ gitUserName: 'GitHub Name', gitUserEmail: 'squad@example.com' })
})

test('the git identity env is identical before, during and after a GitHub token refresh', async () => {
  const squadId = crypto.randomUUID()
  await db.insert(squads).values({ id: squadId, name: 'Refresh identity', purpose: 'test' })
  const account = await createTestGitHubConnection({ squadId, login: 'refresher' })
  const [row] = await db.select().from(integrationConnections).where(eq(integrationConnections.id, account.id))
  const repository = new DbIntegrationConnectionRepository()
  const realFetch = globalThis.fetch
  globalThis.fetch = (async () =>
    Response.json({ id: 123, name: 'Refresh Person', email: 'refresh@example.com' })) as unknown as typeof fetch
  try {
    const before = gitIdentityEnv(await resolveGitIdentity(squadId))
    expect(before).toEqual({
      GIT_USER_NAME: 'Refresh Person',
      GIT_AUTHOR_NAME: 'Refresh Person',
      GIT_COMMITTER_NAME: 'Refresh Person',
      GIT_USER_EMAIL: 'refresh@example.com',
      GIT_AUTHOR_EMAIL: 'refresh@example.com',
      GIT_COMMITTER_EMAIL: 'refresh@example.com',
    })

    // Rotated token persisted, validation not finished yet.
    await repository.recordRefreshFailure({
      id: account.id,
      materialRevision: row!.materialRevision,
      code: 'refresh_validation_pending',
      invalidateAuthentication: true,
    })
    const during = gitIdentityEnv(await resolveGitIdentity(squadId))

    const now = new Date()
    await repository.recordValidation({
      id: account.id,
      materialRevision: row!.materialRevision,
      validation: { ok: true, grantedScopes: [] },
      now,
      expiresAt: new Date(now.getTime() + 15 * 60_000),
    })
    const after = gitIdentityEnv(await resolveGitIdentity(squadId))

    expect(during).toEqual(before)
    expect(after).toEqual(before)

    // Disabling the connection still removes the identity it supplied.
    await db.update(integrationConnections).set({ enabled: false }).where(eq(integrationConnections.id, account.id))
    const disabled = gitIdentityEnv(await resolveGitIdentity(squadId))
    expect(Object.values(disabled)).not.toContain('Refresh Person')
    expect(Object.values(disabled)).not.toContain('refresh@example.com')
  } finally {
    globalThis.fetch = realFetch
    await account.dispose()
    await db.delete(squads).where(eq(squads.id, squadId))
  }
})

test('Docker, Kubernetes and VM boxes carry only the config-precedence fallback when nothing resolves', async () => {
  const squadId = crypto.randomUUID()
  await db.insert(squads).values({ id: squadId, name: 'No identity', purpose: 'test' })
  // No squad metadata, no GIT_USER_* secrets, no GitHub connection, and no git
  // config on the machine running Core. The GitHub and secret lookups are
  // stubbed so a developer's own connection or secrets cannot leak in.
  const githubDefaults = spyOn(authorDefaultsModule, 'getGitHubAuthorDefaults').mockResolvedValue(undefined)
  const realStore = secretsModule.getSecretStore()
  const secrets = spyOn(secretsModule, 'getSecretStore').mockReturnValue(
    new Proxy(realStore, {
      get: (target, key) =>
        key === 'get'
          ? (name: string) => (name.startsWith('GIT_USER_') ? undefined : target.get(name))
          : Reflect.get(target, key),
    })
  )
  const saved = {
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
  }
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  try {
    const expected = {
      FICUS_GIT_FALLBACK_NAME: FICUS_FALLBACK_GIT_IDENTITY.gitUserName,
      FICUS_GIT_FALLBACK_EMAIL: FICUS_FALLBACK_GIT_IDENTITY.gitUserEmail,
    }
    // git's own identity variables would outrank a repository's [user] in the
    // box; the sandbox server turns these into system-scope config instead
    // (covered with real git in packages/sandbox-server env.git-fallback.test.ts).
    expect(gitIdentityEnv(await resolveGitIdentity(squadId))).toEqual(expected)

    // Docker: the `docker run -e` pairs.
    const dockerArgs = await dockerGitIdentityArgs(squadId)
    expect(dockerArgs).toEqual(Object.entries(expected).flatMap(([name, value]) => ['-e', `${name}=${value}`]))

    // Kubernetes: the pod's container env, through the real env builder.
    const pod = await buildSandboxPodSpec({
      sandboxId: `squad_${squadId}`,
      podName: 'p',
      namespace: 'ns',
      config: { squadId },
    })
    const podEnv = Object.fromEntries((pod.spec?.containers[0]?.env ?? []).map((e) => [e.name, e.value]))
    expect(podEnv).toMatchObject(expected)
    for (const key of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']) {
      expect(podEnv[key]).toBeUndefined()
    }

    // VM: the env behind the box's git-identity asset.
    expect(await resolveBoxGitIdentityEnv(squadId)).toEqual(expected)
  } finally {
    githubDefaults.mockRestore()
    secrets.mockRestore()
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await db.delete(squads).where(eq(squads.id, squadId))
  }
})
