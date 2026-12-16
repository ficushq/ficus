const MiB = 1024 ** 2
export const GHCR_MAX_IMAGE_BYTES = 4 * 1024 * MiB
// The staged tar also holds the original manifest (up to 1 MiB), its index,
// and headers/padding for up to 128 layers. Those bytes need transfer time too.
const MAX_ARCHIVE_BYTES = GHCR_MAX_IMAGE_BYTES + 2 * MiB
export const GHCR_DOWNLOAD_TIMEOUT_MS = 240_000

export function ghcrImportBudget(archiveBytes: number) {
  if (!Number.isSafeInteger(archiveBytes) || archiveBytes <= 0 || archiveBytes > MAX_ARCHIVE_BYTES)
    throw new Error('Invalid GHCR archive size')
  // In addition to startup / expansion slack, budget one second per 8 MiB
  // of verified archive and leave SSH time for connection, host lock and inspect.
  const dockerSeconds = 75 + Math.ceil(archiveBytes / (8 * MiB))
  return { dockerSeconds, sshTimeoutMs: (dockerSeconds + 35) * 1000 }
}

export const GHCR_SERVER_TIMEOUT_S =
  (GHCR_DOWNLOAD_TIMEOUT_MS + ghcrImportBudget(MAX_ARCHIVE_BYTES).sshTimeoutMs) / 1000 + 30
export const GHCR_CLI_TIMEOUT_MS = (GHCR_SERVER_TIMEOUT_S + 30) * 1000
export const GHCR_BASH_TIMEOUT_S = Math.ceil((GHCR_CLI_TIMEOUT_MS / 1000 + 30) / 60) * 60

// Canonical lowercase paths, not Docker's more permissive URL/tag grammar. A reference
// names either a tag (resolved to a manifest digest at pull time) or an exact digest.
const pathComponent = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*'
const ghcrReferencePattern = new RegExp(
  `^ghcr\\.io/(${pathComponent}(?:/${pathComponent})+)(?::([A-Za-z0-9_][A-Za-z0-9_.-]{0,127})|@(sha256:[0-9a-f]{64}))$`
)

export type GhcrReference =
  | { ref: string; repository: string; tag: string; digest: null }
  | { ref: string; repository: string; tag: null; digest: string }

export function parseGhcrReference(ref: string): GhcrReference | null {
  if (ref.length > 320) return null
  const match = ghcrReferencePattern.exec(ref)
  const repository = match?.[1]
  if (match?.[0] !== ref || !repository) return null
  const [, , tag, digest] = match
  if (digest) return { ref, repository, tag: null, digest }
  return tag ? { ref, repository, tag, digest: null } : null
}

/** The squad-local tag for a verified image manifest, whatever reference resolved to it. */
export function ghcrLocalImage(repository: string, manifestDigest: string) {
  return `ghcr.io/${repository}:ficus-sha256-${manifestDigest.slice(7)}`
}

export const GHCR_MAX_APPROVED_IMAGES = 64

export interface GitHubGhcrSettings {
  connectionId: string
  connectionAvailable: boolean
  isGlobalDefault: boolean
  assignments: { squadId: string; name: string; isDefault: boolean }[]
  revision: string | null
  enabled: boolean
  /** The connected GitHub account's login, the default registry reader login. */
  accountLogin: string | null
  username: string | null
  /** Approved references (tags or digests). Empty allows every image the token can read. */
  images: string[]
  /** `expiresAt` is null for a token that does not expire. */
  credential: { present: boolean; expiresAt: string | null; expired: boolean }
}

export interface GitHubGhcrUpdate {
  expectedRevision?: string | null
  enabled?: boolean
  username?: string | null
  images?: string[]
  /** Write-only. Null removes the PAT and turns the capability off. Omit expiresAt for a token without expiry. */
  credential?: { pat: string; expiresAt?: string | null } | null
}
