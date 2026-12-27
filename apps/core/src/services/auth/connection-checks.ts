import { and, gt, inArray, isNull, or } from 'drizzle-orm'
import { ACCESS_ENDED_CLOSE_CODE, ACCESS_REMOVED_CLOSE_CODE } from '@ficus/shared'
import { db } from '../../db'
import { agentTokens, sessions, systemTokens, users } from '../../db/schema'
import { isBootstrapCredentialCurrent } from './bootstrap-credential'
import { findActiveDeviceTokenIds } from './device-tokens'
import type { AuthContext } from './resolve-token'

/** Why Core closes a connection: the WebSocket close code and the reason a person reads. */
export interface ConnectionEnd {
  code: number
  reason: string
}

export const CONNECTION_ENDS = {
  account: { code: ACCESS_ENDED_CLOSE_CODE, reason: 'This account can no longer sign in.' },
  session: { code: ACCESS_ENDED_CLOSE_CODE, reason: 'Your session ended. Sign in again.' },
  device: { code: ACCESS_ENDED_CLOSE_CODE, reason: 'This device is no longer paired. Pair it again.' },
  token: { code: ACCESS_ENDED_CLOSE_CODE, reason: 'This access token was revoked or has expired.' },
  access: { code: ACCESS_REMOVED_CLOSE_CODE, reason: 'You no longer have access to this.' },
  restarting: { code: 1012, reason: 'Ficus is restarting' },
  unavailable: { code: 1013, reason: 'Access could not be checked. Try again.' },
  failed: { code: 1011, reason: 'The connection could not be opened' },
} as const satisfies Record<string, ConnectionEnd>

/** Finds which of these no longer authenticate; answers in the order asked, null for those that still do. */
export type FindEndedConnections = (auths: AuthContext[]) => Promise<(ConnectionEnd | null)[]>

const distinct = (ids: (string | null | undefined)[]) => [...new Set(ids.filter((id): id is string => !!id))]

/**
 * Asks the database about every open connection at once, with at most one query per kind of
 * credential. The rules are those of resolveTokenContext, which HTTP requests go through.
 */
export const findEndedConnections: FindEndedConnections = async (auths) => {
  const now = new Date()
  const credentialIds = (kind: string) =>
    distinct(auths.map(({ credential }) => (credential?.kind === kind ? credential.id : null)))
  const userIds = distinct(auths.map(({ identity }) => ('userId' in identity ? identity.userId : null)))
  const sessionIds = credentialIds('session')
  const deviceIds = distinct(auths.map((auth) => auth.deviceTokenId))
  const agentTokenIds = credentialIds('agent-token')
  const systemTokenIds = credentialIds('system-token')
  const live = async (ids: string[], read: () => Promise<{ id: string }[]>) =>
    new Set(ids.length ? (await read()).map((row) => row.id) : [])

  const [liveUsers, liveSessions, liveDevices, liveAgentTokens, liveSystemTokens] = await Promise.all([
    live(userIds, () =>
      db
        .select({ id: users.id })
        .from(users)
        .where(and(inArray(users.id, userIds), isNull(users.disabledAt)))
    ),
    live(sessionIds, () =>
      db
        .select({ id: sessions.id })
        .from(sessions)
        .where(and(inArray(sessions.id, sessionIds), gt(sessions.expiresAt, now)))
    ),
    findActiveDeviceTokenIds(deviceIds),
    live(agentTokenIds, () =>
      db
        .select({ id: agentTokens.id })
        .from(agentTokens)
        .where(
          and(
            inArray(agentTokens.id, agentTokenIds),
            isNull(agentTokens.revokedAt),
            or(isNull(agentTokens.expiresAt), gt(agentTokens.expiresAt, now))
          )
        )
    ),
    live(systemTokenIds, () =>
      db
        .select({ id: systemTokens.id })
        .from(systemTokens)
        .where(and(inArray(systemTokens.id, systemTokenIds), isNull(systemTokens.revokedAt)))
    ),
  ])

  const bootstrap = new Map<string, boolean>()
  for (const id of credentialIds('bootstrap')) bootstrap.set(id, await isBootstrapCredentialCurrent(id))

  return auths.map(({ identity, credential, deviceTokenId }) => {
    if ('userId' in identity && identity.userId && !liveUsers.has(identity.userId)) return CONNECTION_ENDS.account
    if (deviceTokenId && !liveDevices.has(deviceTokenId)) return CONNECTION_ENDS.device
    switch (credential?.kind) {
      case 'session':
        return liveSessions.has(credential.id) ? null : CONNECTION_ENDS.session
      case 'agent-token':
        return liveAgentTokens.has(credential.id) ? null : CONNECTION_ENDS.token
      case 'system-token':
        return liveSystemTokens.has(credential.id) ? null : CONNECTION_ENDS.token
      case 'bootstrap':
        return bootstrap.get(credential.id) ? null : CONNECTION_ENDS.session
      default:
        return null
    }
  })
}
