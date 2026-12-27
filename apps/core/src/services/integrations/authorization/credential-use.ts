import type { IntegrationConnectionRecord } from '../connection-repository'
import { parseOAuthCredential, type OAuthCredentialBundleV1 } from './credential-bundle'

/** Provider IDs that name one installation of one app, such as a Slack bot user in its workspace. */
export type InstallationIds = Readonly<Record<string, string | number>>

/**
 * Why a retired grant is kept instead of revoked, until a connection of its provider is removed:
 * - `credential_in_use`: a connection still points at this very credential.
 * - `installation_in_use`: a connection belongs to the installation that the revocation could end.
 * - `installation_unknown`: a connection might belong to it, and the provider can no longer tell.
 */
export const WAITING_REVOCATION_CODES = ['credential_in_use', 'installation_in_use', 'installation_unknown'] as const
export type WaitingRevocationCode = (typeof WAITING_REVOCATION_CODES)[number]

export type CredentialHolder = Pick<
  IntegrationConnectionRecord,
  'id' | 'displayName' | 'credentialRef' | 'authorizationKind' | 'configuration'
>

export interface CredentialReader {
  get(key: string): string | undefined
  refreshKey(key: string): Promise<void>
}

/**
 * The connection whose stored credential contains one of this grant's tokens. Manually entered
 * credentials count too: the provider ends a token for everyone who holds it. Tokens are compared in
 * memory only and never returned.
 */
export async function findTokenHolder<T extends CredentialHolder>(
  credential: Pick<OAuthCredentialBundleV1, 'accessToken' | 'refreshToken'>,
  connections: readonly T[],
  credentials: CredentialReader
): Promise<T | undefined> {
  for (const connection of connections) {
    await credentials.refreshKey(connection.credentialRef)
    const raw = credentials.get(connection.credentialRef)
    if (raw === undefined) continue
    const held = storedSecrets(raw)
    if (held.has(credential.accessToken) || (credential.refreshToken !== null && held.has(credential.refreshToken)))
      return connection
  }
  return undefined
}

/** Whether both configurations name the same installation. Unknown IDs never match. */
export function isSameInstallation(left: InstallationIds | null, right: InstallationIds | null): boolean {
  if (!left || !right) return false
  const keys = Object.keys(left)
  return (
    keys.length > 0 &&
    keys.length === Object.keys(right).length &&
    keys.every((key) => left[key] !== undefined && left[key] === right[key])
  )
}

/**
 * The other connection that keeps a connection's access alive at the provider after it is removed:
 * one with the same token, or one of the same installation.
 */
export async function findSharedAccess<T extends CredentialHolder>(input: {
  connection: CredentialHolder
  credential: string | undefined
  connections: readonly T[]
  credentials: CredentialReader
  installation(configuration: unknown): InstallationIds | null
}): Promise<T | undefined> {
  const others = input.connections.filter((other) => other.id !== input.connection.id)
  if (!others.length || input.credential === undefined) return undefined
  const holder = await findTokenHolder(parseOAuthCredential(input.credential), others, input.credentials)
  if (holder) return holder
  const installation = input.installation(input.connection.configuration)
  return others.find(
    (other) =>
      other.authorizationKind === 'oauth2' && isSameInstallation(installation, input.installation(other.configuration))
  )
}

/** Every secret in a stored credential: an OAuth pair, the fields of a manual credential, or a bare key. */
function storedSecrets(raw: string): Set<string> {
  try {
    const value: unknown = JSON.parse(raw)
    if (value && typeof value === 'object')
      return new Set(Object.values(value).filter((field): field is string => typeof field === 'string'))
  } catch {
    // A bare API key is not JSON.
  }
  return new Set([raw])
}
