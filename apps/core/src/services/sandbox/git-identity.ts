import { getGitHubAuthorDefaults } from '../integrations/github/author-defaults'
import { eq } from 'drizzle-orm'
import { db, squads } from '../../db'
import { getSecretStore } from '../secrets'
import { FICUS_FALLBACK_GIT_IDENTITY, GIT_FALLBACK_EMAIL_ENV, GIT_FALLBACK_NAME_ENV } from './git-identity-fallback'

export interface GitIdentity {
  gitUserName?: string
  gitUserEmail?: string
  /**
   * Halves filled by the Ficus fallback because no source set them. They are
   * delivered at config precedence (see gitIdentityEnv), never through git's
   * own env, so they cannot replace an identity configured inside a box.
   */
  fallback?: { gitUserName?: boolean; gitUserEmail?: boolean }
}

export { FICUS_FALLBACK_GIT_IDENTITY }

/** Only the halves someone chose, without the fallback. */
function chosenHalves(identity: GitIdentity | undefined): GitIdentity | undefined {
  if (!identity) return undefined
  return {
    gitUserName: identity.fallback?.gitUserName ? undefined : identity.gitUserName,
    gitUserEmail: identity.fallback?.gitUserEmail ? undefined : identity.gitUserEmail,
  }
}

interface SquadGitIdentityMetadata {
  gitUserName?: unknown
  gitUserEmail?: unknown
}

export interface ResolveGitIdentityInput {
  metadata?: Record<string, unknown> | null
  getSecret: (key: string) => string | undefined
  githubDefaults?: GitIdentity
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/**
 * Who authors a commit, first match per half (name and email resolve separately):
 *
 *  1. the squad's own `githubIdentity` metadata;
 *  2. the connected GitHub account;
 *  3. the instance's Git Author settings (the `GIT_USER_*` secrets);
 *  4. the Ficus author, marked as `fallback`.
 *
 * A connected GitHub account outranks the Git Author settings on every runtime:
 * the settings are the author for an instance with no account, not an override
 * of one. A squad that needs a different author than its account sets (1).
 * The machine's own git config is never read here; on the host runtime a person
 * can copy it into the Git Author settings from the settings page.
 */
export function resolveGitIdentityFromMetadata(input: ResolveGitIdentityInput): GitIdentity {
  const candidate = input.metadata?.githubIdentity
  const metadataIdentity: SquadGitIdentityMetadata | undefined =
    candidate && typeof candidate === 'object' && !Array.isArray(candidate)
      ? (candidate as SquadGitIdentityMetadata)
      : undefined

  const github = chosenHalves(input.githubDefaults)
  const gitUserName =
    nonEmptyString(metadataIdentity?.gitUserName) ||
    github?.gitUserName ||
    nonEmptyString(input.getSecret('GIT_USER_NAME'))
  const gitUserEmail =
    nonEmptyString(metadataIdentity?.gitUserEmail) ||
    github?.gitUserEmail ||
    nonEmptyString(input.getSecret('GIT_USER_EMAIL'))
  const identity: GitIdentity = {
    gitUserName: gitUserName || FICUS_FALLBACK_GIT_IDENTITY.gitUserName,
    gitUserEmail: gitUserEmail || FICUS_FALLBACK_GIT_IDENTITY.gitUserEmail,
  }
  if (!gitUserName || !gitUserEmail) identity.fallback = { gitUserName: !gitUserName, gitUserEmail: !gitUserEmail }
  return identity
}

/**
 * Sandbox environment carrying the resolved git identity.
 *
 * Emits git's own `GIT_AUTHOR_*` / `GIT_COMMITTER_*` alongside the existing
 * `GIT_USER_*` pair. The distinction matters: `GIT_USER_*` are Ficus's own names,
 * which git ignores — they only work because the sandbox image translates them
 * into `git config --global`. Global config loses to a repo-local `[user]`
 * section, and agents clone repositories themselves (see the workspace prompt),
 * so Ficus has no per-repo hook to clean one up. A single stale clone therefore
 * silently reattributed every commit made inside it, failing CLA checks on the
 * resulting PRs while all 20 sandboxes reported the correct global identity.
 *
 * git's own variables outrank every config file, local included, so this cannot
 * be shadowed. Verified: with `user.email=stale@example.invalid` set at
 * `--local` scope, `git var GIT_AUTHOR_IDENT` still resolves to the env value.
 *
 * `GIT_USER_*` are kept for the image's existing translation step and for any
 * tooling already reading them.
 *
 * A half filled by the Ficus fallback is the exception: nobody chose it, so it
 * must not outrank an identity configured in git inside the box (a cloned
 * repository's own `[user]`, a seeded `~/.gitconfig`). It travels as
 * `FICUS_GIT_FALLBACK_*` only, and the sandbox server turns that into the
 * lowest-precedence git config (`fallbackGitConfigEnv` in
 * packages/sandbox-server/src/services/env.ts).
 */
export function gitIdentityEnv(identity: GitIdentity): Record<string, string> {
  const env: Record<string, string> = {}
  if (identity.gitUserName && identity.fallback?.gitUserName) {
    env[GIT_FALLBACK_NAME_ENV] = identity.gitUserName
  } else if (identity.gitUserName) {
    env.GIT_USER_NAME = identity.gitUserName
    env.GIT_AUTHOR_NAME = identity.gitUserName
    env.GIT_COMMITTER_NAME = identity.gitUserName
  }
  if (identity.gitUserEmail && identity.fallback?.gitUserEmail) {
    env[GIT_FALLBACK_EMAIL_ENV] = identity.gitUserEmail
  } else if (identity.gitUserEmail) {
    env.GIT_USER_EMAIL = identity.gitUserEmail
    env.GIT_AUTHOR_EMAIL = identity.gitUserEmail
    env.GIT_COMMITTER_EMAIL = identity.gitUserEmail
  }
  return env
}

export async function resolveDefaultGitIdentity(squadId?: string | null) {
  const github = await getGitHubAuthorDefaults(squadId)
  return {
    github: github ?? null,
    defaults: resolveGitIdentityFromMetadata({
      githubDefaults: github,
      getSecret: (key) => getSecretStore().get(key),
    }),
  }
}

/** Resolve git author identity independently of integration API credentials. */
export async function resolveGitIdentity(squadId?: string | null): Promise<GitIdentity> {
  const store = getSecretStore()
  let metadata: Record<string, unknown> | undefined

  if (squadId) {
    const [squad] = await db.select({ metadata: squads.metadata }).from(squads).where(eq(squads.id, squadId)).limit(1)
    metadata = squad?.metadata as Record<string, unknown> | undefined
  }

  return resolveGitIdentityFromMetadata({
    metadata,
    githubDefaults: await getGitHubAuthorDefaults(squadId),
    getSecret: (key) => store.get(key),
  })
}
