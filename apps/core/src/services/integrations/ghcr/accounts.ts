import { GHCR_MAX_APPROVED_IMAGES, parseGhcrReference, type GitHubGhcrSettings } from '@ficus/shared'
import { and, desc, eq, gt, ne, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { z } from 'zod'
import {
  db,
  githubGhcrCapabilities as capability,
  integrationConnections as account,
  integrationConnectionAssignments as assignment,
  integrationProjectionStates as projection,
  settings,
  squads,
} from '../../../db'
import { decrypt, encrypt, getEncryptionKey } from '../../secrets/crypto'
import { insertIntegrationAuditEvent } from '../db-audit'
import { liveGitHubConnectionPredicate } from '../github/resolve-connection'
import { INTEGRATION_DEFAULT_PREFIX, INTEGRATION_SQUAD_PREFIX } from '../scope-settings'
import { classicPatSchema } from './reference'

export const ghcrUpdateSchema = z
  .strictObject({
    expectedRevision: z.uuid().nullable().optional(),
    enabled: z.boolean().optional(),
    username: z
      .string()
      .max(39)
      .regex(/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/)
      .refine((value) => value === value.trim())
      .nullable()
      .optional(),
    images: z
      .array(
        z
          .string()
          .max(320)
          .refine((ref) => parseGhcrReference(ref) !== null)
      )
      .max(GHCR_MAX_APPROVED_IMAGES)
      .refine((refs) => new Set(refs).size === refs.length)
      .optional(),
    credential: z.strictObject({ pat: classicPatSchema, expiresAt: z.iso.datetime() }).nullable().optional(),
  })
  .refine(({ enabled, username, images, credential }) =>
    [enabled, username, images, credential].some((value) => value !== undefined)
  )

type GhcrUpdate = z.infer<typeof ghcrUpdateSchema>
type Reader = Pick<typeof db, 'select'>

const preference = alias(settings, 'ghcr_squad_preference')
const globalDefault = alias(settings, 'ghcr_global_default')
const preferenceForAssignment = eq(
  preference.key,
  sql`${INTEGRATION_SQUAD_PREFIX + 'github:'} || ${assignment.squadId}::text`
)
const instanceDefault = eq(globalDefault.key, INTEGRATION_DEFAULT_PREFIX + 'github')
const inherited = sql`${preference.value}::jsonb -> 'inheritDefault' = 'true'::jsonb`
// Global default changes commit before the reconciler has visited every squad.
// A stale materialized inherited assignment may not authorize in that interval.
const currentAssignment = sql`(${preference.key} is null or (
  ${preference.value}::jsonb -> 'enabled' = 'true'::jsonb and (
    ${preference.value}::jsonb -> 'inheritDefault' = 'false'::jsonb or
    (${inherited} and ${assignment.isDefault} and ${globalDefault.value} = ${assignment.connectionId}::text)
  )
))`

export async function readGitHubGhcrSettings(
  connectionId: string,
  reader: Reader = db
): Promise<GitHubGhcrSettings | undefined> {
  const [row] = await reader
    .select({
      connectionAvailable: sql<boolean>`coalesce((${liveGitHubConnectionPredicate()}), false)`,
      isGlobalDefault: sql<boolean>`coalesce(${globalDefault.value} = ${account.id}::text, false)`,
      revision: capability.revision,
      enabled: capability.enabled,
      username: capability.username,
      images: capability.images,
      credentialPresent: sql<boolean>`${capability.patCiphertext} is not null`,
      expiresAt: capability.patExpiresAt,
      expired: sql<boolean>`coalesce(${capability.patExpiresAt} <= clock_timestamp(), false)`,
    })
    .from(account)
    .leftJoin(capability, eq(capability.connectionId, account.id))
    .leftJoin(globalDefault, instanceDefault)
    .where(eqGitHubAccount(connectionId))
  if (!row) return undefined
  const assignments = await reader
    .select({ squadId: squads.id, name: squads.name, isDefault: assignment.isDefault })
    .from(assignment)
    .innerJoin(squads, eq(squads.id, assignment.squadId))
    .leftJoin(preference, preferenceForAssignment)
    .leftJoin(globalDefault, instanceDefault)
    .where(
      and(
        eq(assignment.connectionId, connectionId),
        eq(assignment.providerKey, 'github'),
        ne(squads.status, 'archived'),
        currentAssignment
      )
    )
    .orderBy(squads.name, squads.id)
  return {
    connectionId,
    connectionAvailable: row.connectionAvailable,
    isGlobalDefault: row.isGlobalDefault,
    assignments,
    revision: row.revision,
    enabled: row.enabled ?? false,
    username: row.username,
    images: row.images ?? [],
    credential: {
      present: row.credentialPresent,
      expiresAt: row.expiresAt?.toISOString() ?? null,
      expired: row.expired,
    },
  }
}

function eqGitHubAccount(connectionId: string) {
  return and(eq(account.id, connectionId), eq(account.providerKey, 'github'), eq(account.adapterVersion, 1))
}

export class GhcrSettingsConflict extends Error {}

export async function updateGitHubGhcrSettings(connectionId: string, input: GhcrUpdate, actorKey: string) {
  return db.transaction(async (tx) => {
    // Account mutations/deletion already take this lock. GHCR is atomic without
    // rewriting GitHub OAuth configuration, its credential or projection.
    const [connection] = await tx
      .select({ id: account.id })
      .from(account)
      .where(eqGitHubAccount(connectionId))
      .for('update')
    if (!connection) return undefined
    const [current] = await tx
      .select({
        revision: capability.revision,
        enabled: capability.enabled,
        username: capability.username,
        images: capability.images,
        patExpiresAt: capability.patExpiresAt,
      })
      .from(capability)
      .where(eq(capability.connectionId, connectionId))
    if (input.expectedRevision !== undefined && input.expectedRevision !== (current?.revision ?? null))
      throw new GhcrSettingsConflict('GHCR settings changed. Reload them before saving again.')
    const username = input.username === undefined ? (current?.username ?? null) : input.username
    const images = input.images ?? current?.images ?? []
    const enabled = input.credential === null ? false : (input.enabled ?? current?.enabled ?? false)
    let patExpiresAt = current?.patExpiresAt ?? null
    let credential: { patCiphertext: string | null; patIv: string | null; patExpiresAt: Date | null } | undefined
    if (input.credential) {
      patExpiresAt = new Date(input.credential.expiresAt)
      if (!username || !(patExpiresAt.getTime() > Date.now()))
        throw new GhcrSettingsConflict('Enter a registry login and a future token expiry.')
      const { encrypted, iv } = encrypt(input.credential.pat, getEncryptionKey())
      credential = { patCiphertext: encrypted, patIv: iv, patExpiresAt }
    } else if (input.credential === null) {
      patExpiresAt = null
      credential = { patCiphertext: null, patIv: null, patExpiresAt: null }
    } else if (patExpiresAt && username !== current?.username) {
      throw new GhcrSettingsConflict('Replace or clear the token when changing the registry login.')
    }
    if (enabled && !input.credential && patExpiresAt && patExpiresAt.getTime() <= Date.now())
      throw new GhcrSettingsConflict(
        'The stored token has expired. Replace the token or turn off pulls to save changes.'
      )
    if (enabled && (!username || !images.length || !patExpiresAt || patExpiresAt.getTime() <= Date.now()))
      throw new GhcrSettingsConflict(
        'Enabling pulls requires a registry login, approved image digests and an unexpired token.'
      )
    if (input.credential === null && input.enabled === true)
      throw new GhcrSettingsConflict('Clearing the token turns off GHCR pulls.')
    const values = { enabled, username, images, revision: crypto.randomUUID(), ...credential }
    await tx
      .insert(capability)
      .values({ connectionId, ...values })
      .onConflictDoUpdate({ target: capability.connectionId, set: values })
    await insertIntegrationAuditEvent(tx, {
      connectionId,
      actorKey,
      action:
        input.credential === null
          ? 'ghcr_credential_cleared'
          : input.credential
            ? 'ghcr_credential_set'
            : 'ghcr_settings_changed',
      outcome: 'succeeded',
      at: new Date(),
    })
    return readGitHubGhcrSettings(connectionId, tx)
  })
}

function eligibleGrant(squadId: string, ref: string) {
  const winner = db
    .select({
      connectionId: account.id,
      username: capability.username,
      isDefault: assignment.isDefault,
      matches: sql<number>`count(*) over ()`.mapWith(Number).as('match_count'),
      // All authorization facts come from one statement snapshot. Projection generation
      // changes with lifecycle operations even if an assignment is removed and restored.
      revision: sql<string>`jsonb_build_array(
      ${account.id}, ${account.materialRevision}, ${capability.revision},
      ${assignment.isDefault}, ${assignment.createdAt}, ${projection.generation},
      case when ${inherited} then ${globalDefault.updatedAt} end
    )::text`.as('grant_revision'),
    })
    .from(assignment)
    .innerJoin(account, eq(account.id, assignment.connectionId))
    .innerJoin(capability, eq(capability.connectionId, account.id))
    .innerJoin(squads, eq(squads.id, assignment.squadId))
    .leftJoin(projection, and(eq(projection.squadId, assignment.squadId), eq(projection.providerKey, 'github')))
    .leftJoin(preference, preferenceForAssignment)
    .leftJoin(globalDefault, instanceDefault)
    .where(
      and(
        eq(assignment.squadId, squadId),
        eq(assignment.providerKey, 'github'),
        ne(squads.status, 'archived'),
        currentAssignment,
        liveGitHubConnectionPredicate(),
        eq(capability.enabled, true),
        gt(capability.patExpiresAt, sql`clock_timestamp()`),
        sql`${ref} = any(${capability.images})`
      )
    )
    .orderBy(desc(assignment.isDefault), assignment.connectionId)
    .limit(1)
    .as('ghcr_candidate')
  return { winner, unambiguous: or(eq(winner.isDefault, true), eq(winner.matches, 1)) }
}

export async function resolveGhcrGrant(squadId: string, ref: string) {
  const { winner, unambiguous } = eligibleGrant(squadId, ref)
  const [row] = await db
    .select({ username: winner.username, revision: winner.revision })
    .from(winner)
    .where(unambiguous)
  return row?.username ? { username: row.username, revision: row.revision } : null
}

export async function readGhcrPat(squadId: string, ref: string, revision: string) {
  const { winner, unambiguous } = eligibleGrant(squadId, ref)
  const [sealed] = await db
    .select({ ciphertext: capability.patCiphertext, iv: capability.patIv })
    .from(winner)
    .innerJoin(capability, eq(capability.connectionId, winner.connectionId))
    .where(and(unambiguous, eq(winner.revision, revision)))
  return sealed?.ciphertext && sealed.iv ? decrypt(sealed.ciphertext, sealed.iv, getEncryptionKey()) : undefined
}
