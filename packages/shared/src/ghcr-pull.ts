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

// Canonical lowercase paths, not Docker's more permissive URL/tag grammar.
const ghcrReferencePattern =
  /^ghcr\.io\/([a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)+)@(sha256:[0-9a-f]{64})$/

export function parseGhcrReference(ref: string) {
  if (ref.length > 320) return null
  const match = ghcrReferencePattern.exec(ref)
  const repository = match?.[1]
  const digest = match?.[2]
  if (match?.[0] !== ref || !repository || !digest) return null
  return { ref, repository, digest, localImage: `ghcr.io/${repository}:ficus-sha256-${digest.slice(7)}` }
}

export const GHCR_MAX_APPROVED_IMAGES = 64

export interface GitHubGhcrSettings {
  connectionId: string
  connectionAvailable: boolean
  isGlobalDefault: boolean
  assignments: { squadId: string; name: string; isDefault: boolean }[]
  revision: string | null
  enabled: boolean
  username: string | null
  images: string[]
  credential: { present: boolean; expiresAt: string | null; expired: boolean }
}

export interface GitHubGhcrUpdate {
  expectedRevision?: string | null
  enabled?: boolean
  username?: string | null
  images?: string[]
  /** Write-only. Null removes the PAT and turns the capability off. */
  credential?: { pat: string; expiresAt: string } | null
}
