import { createHash, timingSafeEqual } from 'crypto'
import { eq, and, gt, inArray, isNull, or } from 'drizzle-orm'
import { db } from '../../db'
import { sessions, agentTokens, monitors, users } from '../../db/schema'
import { Monitor } from '../../entities/Monitor'
import { getSecretStore } from '../secrets'
import type { Identity } from '../rbac'
import { adminHasPasskey } from './admin-users'
import { bootstrapCredentialId } from './bootstrap-credential'
import { resolveSystemToken } from './system-tokens'
import { findActiveDeviceTokenIds, resolveDeviceToken } from './device-tokens'
import { AGENT_TOKEN_PREFIX, SESSION_TOKEN_PREFIX } from './token-prefixes'

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/** The stored credential behind an authentication, by row id: never the token or its hash. */
export interface CredentialRef {
  /** `bootstrap` is the instance password; its id is made up per process (bootstrap-credential.ts). */
  kind: 'session' | 'agent-token' | 'system-token' | 'bootstrap'
  id: string
  /** When it stops authenticating by itself; null when it does not. */
  expiresAt: Date | null
}

export interface AuthContext {
  identity: Identity
  deviceTokenId: string | null
  /** What must stay valid for a connection opened with it. Absent for a paired device: see `deviceTokenId`. */
  credential?: CredentialRef
  /**
   * For browser sessions: the allowlisted origin the session was minted at (null when
   * unknown). Absent for every other credential. Only step-up ceremonies read it.
   */
  signInOrigin?: string | null
}

export interface ResolveTokenOptions {
  /**
   * Accept read-only monitor tokens. Only the HTTP identity middleware sets
   * this, after which it confines them to the requests monitor-tokens.ts
   * allows; every other caller (WebSockets, terminals, log streams) rejects them.
   */
  allowMonitorTokens?: boolean
}

/** Resolve a raw token while retaining credential provenance beside its RBAC identity. */
export async function resolveTokenContext(
  token: string,
  options: ResolveTokenOptions = {}
): Promise<AuthContext | null> {
  const tokenHash = hashToken(token)

  // Sessions and agent tokens are looked up only under their own prefix, so a value minted as
  // another kind (or under an earlier product prefix) never matches a row here.
  // 1. Check sessions table
  const [session] = token.startsWith(SESSION_TOKEN_PREFIX)
    ? await db
        .select({
          id: sessions.id,
          expiresAt: sessions.expiresAt,
          userId: sessions.userId,
          deviceTokenId: sessions.deviceTokenId,
          signInOrigin: sessions.signInOrigin,
        })
        .from(sessions)
        .where(and(eq(sessions.tokenHash, tokenHash), gt(sessions.expiresAt, new Date())))
        .limit(1)
    : []

  if (session) {
    // Check if user is disabled
    const [user] = await db
      .select({ disabledAt: users.disabledAt })
      .from(users)
      .where(eq(users.id, session.userId))
      .limit(1)
    if (user?.disabledAt) {
      return null // Disabled users can't authenticate
    }
    // A session a paired device handed to its web view lives only while the device
    // stays paired, and carries the device so revoking it also cuts live connections.
    if (
      session.deviceTokenId &&
      !(await findActiveDeviceTokenIds([session.deviceTokenId])).has(session.deviceTokenId)
    ) {
      return null
    }
    return {
      identity: { type: 'user', userId: session.userId },
      deviceTokenId: session.deviceTokenId,
      credential: { kind: 'session', id: session.id, expiresAt: session.expiresAt },
      signInOrigin: session.signInOrigin,
    }
  }

  // 2. Check agent tokens table
  const [agentToken] = token.startsWith(AGENT_TOKEN_PREFIX)
    ? await db
        .select({
          id: agentTokens.id,
          expiresAt: agentTokens.expiresAt,
          agentId: agentTokens.agentId,
          squadId: agentTokens.squadId,
          userId: agentTokens.userId,
          monitorId: agentTokens.monitorId,
        })
        .from(agentTokens)
        .where(
          and(
            eq(agentTokens.tokenHash, tokenHash),
            isNull(agentTokens.revokedAt),
            or(isNull(agentTokens.expiresAt), gt(agentTokens.expiresAt, new Date()))
          )
        )
        .limit(1)
    : []

  if (agentToken) {
    if (agentToken.monitorId) {
      if (!options.allowMonitorTokens) return null
      // Revocation at the monitor's end is the primary control; this keeps a
      // token whose revocation was interrupted from outliving its monitor.
      const [live] = await db
        .select({ id: monitors.id })
        .from(monitors)
        .where(
          and(
            eq(monitors.id, agentToken.monitorId),
            eq(monitors.agentId, agentToken.agentId),
            inArray(monitors.status, Monitor.activeStatuses())
          )
        )
        .limit(1)
      if (!live) return null
    }
    if (agentToken.userId) {
      const [owner] = await db
        .select({ disabledAt: users.disabledAt })
        .from(users)
        .where(eq(users.id, agentToken.userId))
        .limit(1)
      if (!owner || owner.disabledAt) return null
    }

    return {
      identity: {
        type: 'agent',
        agentId: agentToken.agentId,
        squadId: agentToken.squadId,
        ...(agentToken.userId ? { userId: agentToken.userId } : {}),
        ...(agentToken.monitorId ? { monitorId: agentToken.monitorId } : {}),
      },
      deviceTokenId: null,
      credential: { kind: 'agent-token', id: agentToken.id, expiresAt: agentToken.expiresAt },
    }
  }

  // 2b. Check system API tokens (user-less automation identity with explicit scopes)
  const system = await resolveSystemToken(token)
  if (system) {
    return {
      identity: { type: 'system', systemTokenId: system.id, name: system.name, scopes: system.scopes },
      deviceTokenId: null,
      credential: { kind: 'system-token', id: system.id, expiresAt: null },
    }
  }

  // 2c. Check mobile device tokens (a paired phone authenticates as its owning user)
  const device = await resolveDeviceToken(token)
  if (device) {
    return {
      identity: { type: 'user', userId: device.userId },
      deviceTokenId: device.id,
    }
  }

  // 3. Check FICUS_PASSWORD (legacy auth, only while no admin user has a passkey).
  // Gating on "no usable admin credential" rather than "no admin user" lets the
  // env-held bootstrap password recover a cross-subdomain restore, where the
  // admin/role rows survive but every origin-bound WebAuthn credential is dead.
  const secretStore = getSecretStore()
  const ficusPassword = secretStore.get('FICUS_PASSWORD')
  if (ficusPassword) {
    const tokenDigest = Buffer.from(tokenHash, 'hex')
    const passwordDigest = Buffer.from(hashToken(ficusPassword), 'hex')
    if (tokenDigest.length === passwordDigest.length && timingSafeEqual(tokenDigest, passwordDigest)) {
      const passkeyExists = await adminHasPasskey()
      if (!passkeyExists) {
        return {
          identity: { type: 'legacy' },
          deviceTokenId: null,
          credential: { kind: 'bootstrap', id: bootstrapCredentialId(ficusPassword), expiresAt: null },
        }
      }
    }
  }

  return null
}

/** Compatibility wrapper for callers that need authorization identity only. */
export async function resolveToken(token: string): Promise<Identity | null> {
  return (await resolveTokenContext(token))?.identity ?? null
}
