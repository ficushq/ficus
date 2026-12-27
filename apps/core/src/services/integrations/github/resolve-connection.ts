import type { PublicVoiceGitHubAccount } from '@ficus/shared'
import { reconcileSquadIntegration } from '../scope-settings'
import { integrationEnabledPredicate } from '../provider-state'
import { and, eq, gt, inArray, sql } from 'drizzle-orm'
import { db, integrationConnections, integrationConnectionAssignments } from '../../../db'
import { getSecretStore } from '../../secrets'
import { resolveOAuthAuthority } from '../authorization/authority'
import { parseOAuthCredential } from '../authorization/credential-bundle'
import { parseGitHubConfiguration } from '@ficus/shared/oauth-providers/github/config'

async function assignedGitHubConnection(
  squadId: string,
  expectedConnectionId: string | undefined,
  requireFreshValidation: boolean
) {
  await reconcileSquadIntegration(squadId, 'github')
  const [row] = await db
    .select({ connection: integrationConnections })
    .from(integrationConnectionAssignments)
    .innerJoin(integrationConnections, eq(integrationConnections.id, integrationConnectionAssignments.connectionId))
    .where(
      and(
        eq(integrationConnectionAssignments.squadId, squadId),
        eq(integrationConnectionAssignments.providerKey, 'github'),
        liveGitHubConnectionPredicate(requireFreshValidation),
        expectedConnectionId
          ? eq(integrationConnections.id, expectedConnectionId)
          : eq(integrationConnectionAssignments.isDefault, true)
      )
    )
    .limit(1)
  return row?.connection
}

/** Identity of the squad's validated account, across validation expiry; never returns credentials or authorizes delivery. */
export async function resolveGitHubRelayAssignment(squadId: string, expectedConnectionId?: string) {
  const connection = await assignedGitHubConnection(squadId, expectedConnectionId, false)
  return connection ? { id: connection.id } : undefined
}

/**
 * An enabled, authorized account, through the states a healthy one passes while its token is refreshed
 * or cannot be validated for a moment. Not for calling GitHub: {@link liveGitHubConnectionPredicate}.
 */
function lastingGitHubConnectionPredicate() {
  return and(
    eq(integrationConnections.providerKey, 'github'),
    eq(integrationConnections.adapterVersion, 1),
    eq(integrationConnections.clientAuthority, resolveOAuthAuthority()),
    eq(integrationConnections.enabled, true),
    integrationEnabledPredicate(),
    inArray(integrationConnections.authState, ['authenticated', 'invalid']),
    inArray(integrationConnections.healthState, ['healthy', 'degraded'])
  )
}

/**
 * The account a squad's hosted relay subscription belongs to. It must outlast a token refresh: an
 * interest that disappears for a moment unsubscribes the account, and the platform then deletes what
 * it had queued and does not queue what GitHub sends until the account is subscribed again. Pulling
 * and publishing still need the live account ({@link resolveGitHubConnection}).
 */
export async function resolveGitHubRelayInterest(squadId: string, expectedConnectionId?: string) {
  await reconcileSquadIntegration(squadId, 'github')
  const [row] = await db
    .select({ id: integrationConnections.id })
    .from(integrationConnectionAssignments)
    .innerJoin(integrationConnections, eq(integrationConnections.id, integrationConnectionAssignments.connectionId))
    .where(
      and(
        eq(integrationConnectionAssignments.squadId, squadId),
        eq(integrationConnectionAssignments.providerKey, 'github'),
        lastingGitHubConnectionPredicate(),
        expectedConnectionId
          ? eq(integrationConnections.id, expectedConnectionId)
          : eq(integrationConnectionAssignments.isDefault, true)
      )
    )
    .limit(1)
  return row
}

/**
 * The squad's default GitHub account for git AUTHOR ATTRIBUTION only: the row's
 * non-secret configuration, never a credential, and never authority to call
 * GitHub (that is {@link resolveGitHubConnection}, unchanged and strict).
 *
 * Who a squad commits as is decided by which enabled account is assigned to it,
 * not by whether that account's token happens to be mid-refresh. So this keeps
 * resolving through the transient states a healthy connection passes through:
 * `refresh_validation_pending` (authState `invalid`, health `degraded`, for the
 * few seconds a rotated token is being validated), a failed periodic validation
 * (health `degraded`, validation cleared) and a lapsed validation window.
 * Resolving them to nothing dropped the author from every box env and
 * reprovisioned the squad's boxes on each token refresh.
 *
 * It still resolves to nothing when the account must not be used: unassigned,
 * disabled (connection or provider), a different client authority, never
 * authorized (`pending`), `reauthorization_required`, or rejected by GitHub
 * (`unreachable`, which is how `invalid_auth` is recorded).
 */
export async function resolveGitHubAuthorAssignment(squadId: string) {
  await reconcileSquadIntegration(squadId, 'github')
  const [row] = await db
    .select({ id: integrationConnections.id, configuration: integrationConnections.configuration })
    .from(integrationConnectionAssignments)
    .innerJoin(integrationConnections, eq(integrationConnections.id, integrationConnectionAssignments.connectionId))
    .where(
      and(
        eq(integrationConnectionAssignments.squadId, squadId),
        eq(integrationConnectionAssignments.providerKey, 'github'),
        eq(integrationConnectionAssignments.isDefault, true),
        lastingGitHubConnectionPredicate()
      )
    )
    .limit(1)
  if (!row) return undefined
  try {
    return { id: row.id, configuration: parseGitHubConfiguration(row.configuration) }
  } catch {
    return undefined
  }
}

/** Runtime authority comes only from the squad's live, validated assignment. */
export async function resolveGitHubConnection(squadId: string, expectedConnectionId?: string) {
  const connection = await assignedGitHubConnection(squadId, expectedConnectionId, true)
  if (!connection) return undefined
  const store = getSecretStore()
  await store.refreshKey(connection.credentialRef)
  try {
    const credential = parseOAuthCredential(store.get(connection.credentialRef))
    if (credential.expiresAt !== null && Date.parse(credential.expiresAt) <= Date.now()) return undefined
    return {
      connection,
      configuration: parseGitHubConfiguration(connection.configuration),
      credential,
    }
  } catch {
    return undefined
  }
}

/** Non-secret identities used by onboarding and compatibility webhook routing. */
export async function connectedGitHubLogins(): Promise<string[]> {
  const rows = await db
    .select({ configuration: integrationConnections.configuration })
    .from(integrationConnections)
    .where(
      and(
        eq(integrationConnections.providerKey, 'github'),
        eq(integrationConnections.enabled, true),
        integrationEnabledPredicate(),
        eq(integrationConnections.authState, 'authenticated'),
        eq(integrationConnections.healthState, 'healthy'),
        eq(integrationConnections.clientAuthority, resolveOAuthAuthority()),
        eq(integrationConnections.validatedRevision, integrationConnections.materialRevision),
        gt(integrationConnections.validationExpiresAt, sql`clock_timestamp()`)
      )
    )
  return [
    ...new Set(
      rows.flatMap((row) => {
        try {
          return [parseGitHubConfiguration(row.configuration).login.toLowerCase()]
        } catch {
          return []
        }
      })
    ),
  ]
}

/** Persisted authority only. This predicate never reconciles assignments or touches credentials. */
export function liveGitHubConnectionPredicate(requireFreshValidation = true) {
  return and(
    eq(integrationConnections.providerKey, 'github'),
    eq(integrationConnections.adapterVersion, 1),
    eq(integrationConnections.clientAuthority, resolveOAuthAuthority()),
    eq(integrationConnections.enabled, true),
    integrationEnabledPredicate(),
    eq(integrationConnections.authState, 'authenticated'),
    eq(integrationConnections.healthState, 'healthy'),
    eq(integrationConnections.validatedRevision, integrationConnections.materialRevision),
    requireFreshValidation ? gt(integrationConnections.validationExpiresAt, sql`clock_timestamp()`) : undefined
  )
}

function instanceGitHubAvailability(connectionId?: string) {
  return and(liveGitHubConnectionPredicate(), connectionId ? eq(integrationConnections.id, connectionId) : undefined)
}

/** Local credential freshness only; this never probes GitHub or refreshes an OAuth token. */
async function instanceGitHubCredential(credentialRef: string) {
  const store = getSecretStore()
  await store.refreshKey(credentialRef)
  try {
    const credential = parseOAuthCredential(store.get(credentialRef))
    if (credential.expiresAt !== null && Date.parse(credential.expiresAt) <= Date.now()) return undefined
    return credential
  } catch {
    return undefined
  }
}

/** Minimal non-secret identities for the public-voice picker. No installation, usage or credential DTOs. */
export async function listPublicVoiceGitHubAccounts(): Promise<PublicVoiceGitHubAccount[]> {
  const rows = await db
    .select({
      id: integrationConnections.id,
      configuration: integrationConnections.configuration,
      displayName: integrationConnections.displayName,
      credentialRef: integrationConnections.credentialRef,
    })
    .from(integrationConnections)
    .where(instanceGitHubAvailability())
    .orderBy(integrationConnections.id)
  const accounts: PublicVoiceGitHubAccount[] = []
  for (const row of rows) {
    if (!(await instanceGitHubCredential(row.credentialRef))) continue
    try {
      const { login } = parseGitHubConfiguration(row.configuration)
      accounts.push({
        id: row.id,
        login,
        ...(row.displayName && row.displayName !== login ? { displayName: row.displayName } : {}),
      })
    } catch {
      // A malformed identity cannot prefill a usable account selection.
    }
  }
  return accounts
}

/** Privileged instance operations select explicitly when the pool is ambiguous. */
export async function resolveInstanceGitHubConnection(connectionId?: string) {
  const rows = await db.select().from(integrationConnections).where(instanceGitHubAvailability(connectionId)).limit(2)
  if (rows.length !== 1) return undefined
  const connection = rows[0]!
  const credential = await instanceGitHubCredential(connection.credentialRef)
  return credential ? { connection, credential } : undefined
}

/**
 * Whether the squad has a GitHub account assigned at all, in any state: pending, unhealthy,
 * awaiting reauthorization or disabled all count. Used only to decide that a squad has no GitHub
 * (so reviewed-merge and auto-merge streams merge locally); an account that is merely unusable right now
 * must not change a stream's delivery policy. Never returns credentials.
 */
export async function hasGitHubAssignment(squadId: string): Promise<boolean> {
  await reconcileSquadIntegration(squadId, 'github')
  const [row] = await db
    .select({ id: integrationConnectionAssignments.connectionId })
    .from(integrationConnectionAssignments)
    .innerJoin(integrationConnections, eq(integrationConnections.id, integrationConnectionAssignments.connectionId))
    .where(
      and(
        eq(integrationConnectionAssignments.squadId, squadId),
        eq(integrationConnectionAssignments.providerKey, 'github'),
        eq(integrationConnections.providerKey, 'github')
      )
    )
    .limit(1)
  return !!row
}
