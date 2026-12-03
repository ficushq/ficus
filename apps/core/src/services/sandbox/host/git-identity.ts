/**
 * Git author for the host runtime (Ficus Desktop).
 *
 * Agent and `exec` shells on the host commit as the same author the other
 * runtimes use, resolved by `resolveGitIdentity`: the squad's `githubIdentity`
 * metadata, then the connected GitHub account, then the instance's Git Author
 * settings, then the Ficus author. It is exported as git's own `GIT_AUTHOR_*` /
 * `GIT_COMMITTER_*`, which outrank every git config file, so the operator's own
 * git config (and a repository's `[user]` section) does not decide who an
 * agent's commits are from. Someone who wants agents to commit as themselves
 * copies their git config into the Git Author settings (Settings →
 * Administration → Git offers it on the host runtime).
 *
 * The human web terminal is the exception: it gets none of this, because
 * commits typed there are the person's own (`gitIdentityFallback: false` in
 * ./env.ts).
 *
 * The env is built synchronously for every command, but the identity chain
 * reads the database (and GitHub's profile API), so the resolved author is
 * cached per squad. The async entry points (the agent bash tool and the host
 * manager's ensure/exec paths) call {@link primeHostGitIdentity} first: the
 * first command for a squad waits for the chain (bounded), and later commands
 * use the cached author while a background refresh runs once it is older than
 * {@link HOST_GIT_IDENTITY_TTL_MS}. A change to the squad identity, the
 * settings or the GitHub connection therefore reaches host commits within about
 * a minute, without any invalidation hook.
 */

import { FICUS_FALLBACK_GIT_IDENTITY, defaultRunGit, type GitRun } from '@ficus/shared/git-fallback-identity'
import { createLogger } from '../../../lib/infra/logger'
import type { GitIdentity } from '../git-identity'

const log = createLogger('sandbox-host')

/** How long a resolved author is used before a background refresh re-resolves it. */
export const HOST_GIT_IDENTITY_TTL_MS = 60_000
/** After a failed resolution with nothing cached, how soon the next command tries again. */
const RETRY_AFTER_FAILURE_MS = 5_000
/** The longest the first command for a squad waits for the chain before using the Ficus author. */
const FIRST_RESOLUTION_WAIT_MS = 5_000

export interface HostGitAuthor {
  name: string
  email: string
}

const FICUS_AUTHOR: HostGitAuthor = {
  name: FICUS_FALLBACK_GIT_IDENTITY.gitUserName,
  email: FICUS_FALLBACK_GIT_IDENTITY.gitUserEmail,
}

// --- Resolved author, cached per squad ---

type Resolver = (squadId?: string) => Promise<GitIdentity>

const defaultResolver: Resolver = async (squadId) => {
  // Imported lazily: the chain reads the database, which the env builder must not load.
  const { resolveGitIdentity } = await import('../git-identity')
  return resolveGitIdentity(squadId)
}

let resolver: Resolver = defaultResolver

/** Test seam: replace the identity chain (pass undefined to restore the real one). */
export function setHostGitIdentityResolverForTest(next: Resolver | undefined): void {
  resolver = next ?? defaultResolver
}

interface AuthorEntry {
  author: HostGitAuthor
  /** When this entry stops being fresh and the next prime refreshes it. */
  refreshAt: number
}

const authors = new Map<string, AuthorEntry>()
const inflight = new Map<string, Promise<void>>()

function squadKey(squadId?: string | null): string {
  return squadId || ''
}

function authorFrom(identity: GitIdentity): HostGitAuthor {
  return {
    name: identity.gitUserName?.trim() || FICUS_AUTHOR.name,
    email: identity.gitUserEmail?.trim() || FICUS_AUTHOR.email,
  }
}

function refresh(key: string, now: () => number): Promise<void> {
  const running = inflight.get(key)
  if (running) return running
  const promise = (async () => {
    try {
      const identity = await resolver(key || undefined)
      authors.set(key, { author: authorFrom(identity), refreshAt: now() + HOST_GIT_IDENTITY_TTL_MS })
    } catch (err) {
      log.warn(`Host runtime: could not resolve the git identity for ${key || 'the instance'}:`, err)
      // Keep serving what was resolved before; with nothing cached, retry soon.
      if (!authors.has(key)) authors.set(key, { author: FICUS_AUTHOR, refreshAt: now() + RETRY_AFTER_FAILURE_MS })
    } finally {
      inflight.delete(key)
    }
  })()
  inflight.set(key, promise)
  return promise
}

/**
 * Make sure the squad's resolved author is cached before a command's env is
 * built. Waits (at most a few seconds) only when nothing is cached yet; a stale
 * entry keeps serving while it refreshes in the background. Never throws.
 */
export async function primeHostGitIdentity(
  squadId?: string | null,
  opts: { now?: () => number; waitMs?: number } = {}
): Promise<void> {
  const now = opts.now ?? Date.now
  const key = squadKey(squadId)
  const entry = authors.get(key)
  if (entry && now() < entry.refreshAt) return
  const pending = refresh(key, now)
  if (entry) return
  let timer: ReturnType<typeof setTimeout> | undefined
  const waited = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, opts.waitMs ?? FIRST_RESOLUTION_WAIT_MS)
    timer.unref?.()
  })
  try {
    await Promise.race([pending, waited])
  } finally {
    clearTimeout(timer)
  }
}

/** The cached author for a squad, or the Ficus author when none has resolved yet. */
export function cachedHostGitAuthor(squadId?: string | null): HostGitAuthor {
  return authors.get(squadKey(squadId))?.author ?? FICUS_AUTHOR
}

/**
 * The env that makes a host shell commit as the squad's cached author. Git's
 * own variables, so neither the operator's git config nor a repository's
 * `[user]` section replaces it.
 */
export function hostGitIdentityEnv(squadId?: string | null): Record<string, string> {
  const { name, email } = cachedHostGitAuthor(squadId)
  return {
    GIT_AUTHOR_NAME: name,
    GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_NAME: name,
    GIT_COMMITTER_EMAIL: email,
  }
}

/**
 * The author this computer's own git config names (global and system scope, read
 * outside any repository), for the settings page to offer as the Git Author
 * settings. A half the config does not set is omitted. `base` is the operator's
 * login environment, so the config read is theirs and not the core process's.
 */
export function readOperatorGitAuthor(
  base: Record<string, string>,
  runGit: GitRun = defaultRunGit
): { gitUserName?: string; gitUserEmail?: string } {
  const read = (key: 'user.name' | 'user.email') => {
    const result = runGit(['config', '--get', key], base)
    return result.exitCode === 0 ? result.stdout.trim() || undefined : undefined
  }
  const gitUserName = read('user.name')
  const gitUserEmail = read('user.email')
  return { ...(gitUserName ? { gitUserName } : {}), ...(gitUserEmail ? { gitUserEmail } : {}) }
}

export function resetHostGitIdentityCache(): void {
  authors.clear()
  inflight.clear()
}
