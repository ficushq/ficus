import { expect, test } from 'bun:test'
import { eq, inArray } from 'drizzle-orm'
import {
  db,
  githubGhcrCapabilities,
  integrationAuditEvents,
  integrationConnections,
  settings,
  squads,
} from '../../../db'
import { createTestGitHubConnection } from '../../../test-utils/github-connection'
import { resolveAssignedIntegrationRefs } from '../projection/agent-refs'
import { DbIntegrationConnectionRepository } from '../db-connection-repository'
import { resolveGitHubConnection } from '../github/resolve-connection'
import { INTEGRATION_ENABLED_PREFIX, setIntegrationEnabled } from '../provider-state'
import { INTEGRATION_DEFAULT_PREFIX, INTEGRATION_SQUAD_PREFIX, reconcileSquadIntegration } from '../scope-settings'
import {
  MANAGED_GHCR_SKILL,
  readGhcrPat,
  readGitHubGhcrSettings,
  resolveGhcrGrant,
  squadHasManagedGhcrPulls,
  updateGitHubGhcrSettings,
} from './accounts'

const providerKey = INTEGRATION_ENABLED_PREFIX + 'github'
const defaultKey = INTEGRATION_DEFAULT_PREFIX + 'github'
const ref = `ghcr.io/example-org/example-image@sha256:${'a'.repeat(64)}`
const otherRef = `ghcr.io/example-org/example-image@sha256:${'b'.repeat(64)}`
const tagRef = 'ghcr.io/example-org/example-image:latest'
const otherTagRef = 'ghcr.io/example-org/other-image:v1'
const pat = `ghp_${'SYNTHETIC'.repeat(4)}`
const replacement = `ghp_${'FIXTURE'.repeat(5)}`
const credential = { pat, expiresAt: '2099-01-01T00:00:00Z' }

async function withAccounts(
  run: (fixture: {
    squadId: string
    otherId: string
    primary: string
    additional: string
    third: string
    login: string
  }) => Promise<void>
) {
  const before = await db
    .select()
    .from(settings)
    .where(inArray(settings.key, [providerKey, defaultKey]))
  await db.delete(settings).where(eq(settings.key, defaultKey))
  await setIntegrationEnabled('github', true, 'fixture')
  const created = await db
    .insert(squads)
    .values(['primary', 'other'].map((purpose) => ({ name: crypto.randomUUID(), purpose })))
    .returning()
  const squadId = created[0]!.id
  const otherId = created[1]!.id
  const login = `fixture-${crypto.randomUUID().slice(0, 8)}`
  const a = await createTestGitHubConnection({ squadId, login })
  const b = await createTestGitHubConnection({
    squadId,
    isDefault: false,
    login: `fixture-${crypto.randomUUID().slice(0, 8)}`,
  })
  const c = await createTestGitHubConnection({
    squadId,
    isDefault: false,
    login: `fixture-${crypto.randomUUID().slice(0, 8)}`,
  })
  try {
    await run({ squadId, otherId, primary: a.id, additional: b.id, third: c.id, login })
  } finally {
    await db.delete(integrationAuditEvents).where(inArray(integrationAuditEvents.connectionId, [a.id, b.id, c.id]))
    for (const account of [c, b, a]) await account.dispose()
    await db.delete(squads).where(inArray(squads.id, [squadId, otherId]))
    await db
      .delete(settings)
      .where(
        inArray(settings.key, [
          providerKey,
          defaultKey,
          ...created.map((row) => `${INTEGRATION_SQUAD_PREFIX}github:${row.id}`),
        ])
      )
    if (before.length) await db.insert(settings).values(before)
  }
}

const configure = (id: string, username: string, images = [ref]) =>
  updateGitHubGhcrSettings(id, { username, images, enabled: true, credential }, 'fixture')

test('only reference-approved attached GitHub accounts qualify; default wins, two matching additional accounts deny', async () => {
  await withAccounts(async ({ squadId, otherId, primary, additional, third }) => {
    expect(await readGitHubGhcrSettings(primary)).toMatchObject({
      enabled: false,
      revision: null,
      credential: { present: false },
    })
    expect(await resolveGhcrGrant(squadId, ref)).toBeNull()
    await configure(additional, 'additional-reader')
    expect(await resolveGhcrGrant(squadId, ref)).toMatchObject({ username: 'additional-reader' })
    expect(await resolveGhcrGrant(otherId, ref)).toBeNull()
    expect(await resolveGhcrGrant(squadId, otherRef)).toBeNull()
    await configure(third, 'third-reader', [ref, otherRef])
    expect(await resolveGhcrGrant(squadId, ref)).toBeNull()
    expect(await resolveGhcrGrant(squadId, otherRef)).toMatchObject({ username: 'third-reader' })
    await configure(primary, 'default-reader')
    expect(await resolveGhcrGrant(squadId, ref)).toMatchObject({ username: 'default-reader' })
    await new DbIntegrationConnectionRepository().disable(primary, true)
    expect(await resolveGhcrGrant(squadId, ref)).toBeNull()
    await updateGitHubGhcrSettings(third, { enabled: false }, 'fixture')
    expect(await resolveGhcrGrant(squadId, ref)).toMatchObject({ username: 'additional-reader' })
    await db
      .update(integrationConnections)
      .set({ authState: 'reauthorization_required' })
      .where(eq(integrationConnections.id, additional))
    expect(await resolveGhcrGrant(squadId, ref)).toBeNull()
  })
})

test('rotation, clear, disable and assignment changes fence prior grants without changing GitHub OAuth', async () => {
  await withAccounts(async ({ squadId, primary }) => {
    const oauth = await resolveGitHubConnection(squadId)
    expect(oauth?.credential.accessToken).toBe(`test-access-${primary}`)
    const first = await configure(primary, 'example-reader')
    const grant = (await resolveGhcrGrant(squadId, ref))!
    expect(await readGhcrPat(squadId, ref, grant.revision)).toBe(pat)
    const edits = await Promise.allSettled([
      updateGitHubGhcrSettings(
        primary,
        { expectedRevision: first!.revision, credential: { ...credential, pat: replacement } },
        'fixture'
      ),
      updateGitHubGhcrSettings(
        primary,
        { expectedRevision: first!.revision, credential: { ...credential, pat: replacement } },
        'fixture'
      ),
    ])
    expect(edits.map((edit) => edit.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(await readGhcrPat(squadId, ref, grant.revision)).toBeUndefined()
    const rotated = (await resolveGhcrGrant(squadId, ref))!
    expect(await readGhcrPat(squadId, ref, rotated.revision)).toBe(replacement)
    expect((await resolveGitHubConnection(squadId))?.credential).toEqual(oauth?.credential)
    await expect(updateGitHubGhcrSettings(primary, { username: 'wrong-reader' }, 'fixture')).rejects.toThrow(
      'Replace or clear'
    )
    await reconcileSquadIntegration(squadId, 'github', { enabled: false })
    expect(await resolveGhcrGrant(squadId, ref)).toBeNull()
    await reconcileSquadIntegration(squadId, 'github', { enabled: true })
    expect(await readGhcrPat(squadId, ref, rotated.revision)).toBeUndefined()
    const reassigned = (await resolveGhcrGrant(squadId, ref))!
    await setIntegrationEnabled('github', false, 'fixture')
    expect(await resolveGhcrGrant(squadId, ref)).toBeNull()
    await setIntegrationEnabled('github', true, 'fixture')
    expect(await readGhcrPat(squadId, ref, reassigned.revision)).toBeUndefined()
    await db
      .update(githubGhcrCapabilities)
      .set({ patExpiresAt: new Date(0) })
      .where(eq(githubGhcrCapabilities.connectionId, primary))
    expect(await resolveGhcrGrant(squadId, ref)).toBeNull()
    expect(await readGitHubGhcrSettings(primary)).toMatchObject({ credential: { present: true, expired: true } })
    await expect(updateGitHubGhcrSettings(primary, { images: [ref, otherRef] }, 'fixture')).rejects.toThrow(
      'The stored token has expired'
    )
    const cleared = await updateGitHubGhcrSettings(primary, { credential: null }, 'fixture')
    expect(cleared).toMatchObject({ enabled: false, credential: { present: false, expiresAt: null } })
    await db.delete(integrationConnections).where(eq(integrationConnections.id, primary))
    expect(
      await db.select().from(githubGhcrCapabilities).where(eq(githubGhcrCapabilities.connectionId, primary))
    ).toEqual([])
  })
})

test('an inherited assignment cannot authorize in the gap before a global default change is reconciled', async () => {
  await withAccounts(async ({ squadId, primary, additional }) => {
    await configure(primary, 'example-reader')
    await db.insert(settings).values({ key: defaultKey, value: primary })
    await reconcileSquadIntegration(squadId, 'github', { enabled: true, inheritDefault: true })
    const original = (await resolveGhcrGrant(squadId, ref))!
    expect(original.username).toBe('example-reader')
    await db.update(settings).set({ value: additional }).where(eq(settings.key, defaultKey))
    expect(await readGhcrPat(squadId, ref, original.revision)).toBeUndefined()
    expect(await resolveGhcrGrant(squadId, ref)).toBeNull()
    expect((await readGitHubGhcrSettings(primary))?.assignments).toEqual([])
  })
})

async function withRuntime(runtime: string, run: () => Promise<void>) {
  const previous = process.env.FICUS_SANDBOX_RUNTIME
  process.env.FICUS_SANDBOX_RUNTIME = runtime
  try {
    await run()
  } finally {
    if (previous === undefined) delete process.env.FICUS_SANDBOX_RUNTIME
    else process.env.FICUS_SANDBOX_RUNTIME = previous
  }
}

test('an empty approved list allows every tag and digest; a non-empty list allows only its exact references', async () => {
  await withAccounts(async ({ squadId, otherId, primary, additional, third }) => {
    // Enabling needs no approved images.
    await configure(additional, 'additional-reader', [])
    expect(await readGitHubGhcrSettings(additional)).toMatchObject({ enabled: true, images: [] })
    for (const reference of [ref, otherRef, tagRef, otherTagRef])
      expect(await resolveGhcrGrant(squadId, reference)).toMatchObject({ username: 'additional-reader' })
    expect(await resolveGhcrGrant(otherId, tagRef)).toBeNull()
    // Two allow-all additional accounts are ambiguous for every reference.
    await configure(third, 'third-reader', [])
    for (const reference of [ref, tagRef]) expect(await resolveGhcrGrant(squadId, reference)).toBeNull()
    await updateGitHubGhcrSettings(third, { enabled: false }, 'fixture')
    // An explicit list is a real restriction: tags and digests match only themselves.
    await updateGitHubGhcrSettings(additional, { images: [ref, tagRef] }, 'fixture')
    expect(await resolveGhcrGrant(squadId, ref)).toMatchObject({ username: 'additional-reader' })
    expect(await resolveGhcrGrant(squadId, tagRef)).toMatchObject({ username: 'additional-reader' })
    for (const reference of [otherRef, otherTagRef, 'ghcr.io/example-org/example-image:v2'])
      expect(await resolveGhcrGrant(squadId, reference)).toBeNull()
    // The default account wins, also when it allows everything.
    await configure(primary, 'default-reader', [])
    for (const reference of [ref, tagRef, otherTagRef])
      expect(await resolveGhcrGrant(squadId, reference)).toMatchObject({ username: 'default-reader' })
    const grant = (await resolveGhcrGrant(squadId, otherTagRef))!
    expect(await readGhcrPat(squadId, otherTagRef, grant.revision)).toBe(pat)
  })
})

test('a token without expiry is present, unexpired and can enable pulls; an expiring token still expires', async () => {
  await withAccounts(async ({ squadId, primary }) => {
    await expect(
      updateGitHubGhcrSettings(primary, { username: 'example-reader', enabled: true }, 'fixture')
    ).rejects.toThrow('Enabling pulls requires a registry login and an unexpired token.')
    const saved = await updateGitHubGhcrSettings(
      primary,
      { username: 'example-reader', enabled: true, credential: { pat } },
      'fixture'
    )
    expect(saved).toMatchObject({
      enabled: true,
      images: [],
      credential: { present: true, expiresAt: null, expired: false },
    })
    const grant = (await resolveGhcrGrant(squadId, tagRef))!
    expect(await readGhcrPat(squadId, tagRef, grant.revision)).toBe(pat)
    // Settings-only edits keep a non-expiring token usable.
    expect(await updateGitHubGhcrSettings(primary, { images: [tagRef] }, 'fixture')).toMatchObject({
      enabled: true,
      credential: { present: true, expiresAt: null },
    })
    await updateGitHubGhcrSettings(primary, { credential: { pat, expiresAt: null } }, 'fixture')
    expect(await readGitHubGhcrSettings(primary)).toMatchObject({ credential: { present: true, expiresAt: null } })
    await expect(
      updateGitHubGhcrSettings(primary, { credential: { pat, expiresAt: '2001-01-01T00:00:00Z' } }, 'fixture')
    ).rejects.toThrow('Enter a future token expiry')
    const expiring = await updateGitHubGhcrSettings(primary, { credential }, 'fixture')
    expect(expiring?.credential).toEqual({ present: true, expiresAt: '2099-01-01T00:00:00.000Z', expired: false })
    await db
      .update(githubGhcrCapabilities)
      .set({ patExpiresAt: new Date(0) })
      .where(eq(githubGhcrCapabilities.connectionId, primary))
    expect(await resolveGhcrGrant(squadId, tagRef)).toBeNull()
    expect(await readGitHubGhcrSettings(primary)).toMatchObject({ credential: { present: true, expired: true } })
  })
})

test('the registry login defaults to the connected account for a new token and stays editable', async () => {
  await withAccounts(async ({ primary, additional, login }) => {
    expect(await readGitHubGhcrSettings(primary)).toMatchObject({ accountLogin: login, username: null })
    const defaulted = await updateGitHubGhcrSettings(primary, { enabled: true, credential: { pat } }, 'fixture')
    expect(defaulted).toMatchObject({ enabled: true, username: login, accountLogin: login })
    // An explicit, different reader is kept, also for a later token rotation.
    await updateGitHubGhcrSettings(additional, { username: 'package-reader', credential }, 'fixture')
    await updateGitHubGhcrSettings(additional, { credential: { pat: replacement } }, 'fixture')
    expect(await readGitHubGhcrSettings(additional)).toMatchObject({ username: 'package-reader' })
    await expect(
      updateGitHubGhcrSettings(additional, { username: null, credential: { pat } }, 'fixture')
    ).rejects.toThrow('Enter a registry login')
  })
})

test('the agent hint and skill follow whether any enabled, assigned account offers pulls on the VM runtime', async () => {
  await withAccounts(async ({ squadId, otherId, additional }) => {
    await withRuntime('vm', async () => {
      expect(await squadHasManagedGhcrPulls(squadId)).toBe(false)
      await updateGitHubGhcrSettings(additional, { username: 'reader', credential: { pat } }, 'fixture')
      expect(await squadHasManagedGhcrPulls(squadId)).toBe(false)
      await updateGitHubGhcrSettings(additional, { enabled: true, images: [tagRef] }, 'fixture')
      expect(await squadHasManagedGhcrPulls(squadId)).toBe(true)
      expect(await squadHasManagedGhcrPulls(otherId)).toBe(false)
      expect((await resolveAssignedIntegrationRefs(squadId)).skills).toContain(MANAGED_GHCR_SKILL)
      expect((await resolveAssignedIntegrationRefs(otherId)).skills).not.toContain(MANAGED_GHCR_SKILL)
      await updateGitHubGhcrSettings(additional, { enabled: false }, 'fixture')
      expect((await resolveAssignedIntegrationRefs(squadId)).skills).not.toContain(MANAGED_GHCR_SKILL)
    })
    await withRuntime('docker-sysbox', async () => {
      expect(await squadHasManagedGhcrPulls(squadId)).toBe(false)
    })
  })
})
