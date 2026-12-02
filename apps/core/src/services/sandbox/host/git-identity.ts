/**
 * Git author for the host runtime (Ficus Desktop).
 *
 * Host shells run as the operator with the operator's real HOME, so the
 * operator's own git config decides who commits. That must never change: the
 * container runtimes export `GIT_AUTHOR_*` / `GIT_COMMITTER_*`, but those
 * outrank every git config file, so exporting them here would replace the
 * person's real identity on every commit, including a repository's own
 * `[user]` section.
 *
 * Only when the operator's git config resolves no name or no email (a fresh
 * machine) does this supply an author, and it does so at the LOWEST precedence
 * git has: the system config scope. The author is the one the other runtimes
 * use, resolved by `resolveGitIdentity` (squad `githubIdentity` metadata, then
 * the `GIT_USER_*` secrets, then the connected GitHub account), with the Ficus
 * fallback author only when none of those names one. `GIT_CONFIG_SYSTEM` points
 * at a Ficus-owned file that sets that `[user]` and then `[include]`s the real
 * system config, so:
 *
 *  - every setting from the real system config still applies, and a `[user]`
 *    there still wins, because it is read after the generated one in the same
 *    scope;
 *  - global (`~/.gitconfig`, `~/.config/git/config`) and repo-local config are
 *    read after the system scope and win over it, so a repository's own
 *    `[user]` still decides who commits inside it;
 *  - `GIT_AUTHOR_*` / `GIT_COMMITTER_*` and git's `EMAIL` fallback in the
 *    operator's login env are untouched.
 *
 * The env is built synchronously for every command, but the identity chain
 * reads the database (and GitHub's profile API), so the resolved author is
 * cached per squad. The async entry points (the agent bash tool and the host
 * manager's ensure/exec paths) call {@link primeHostGitIdentity} first: the
 * first command for a squad waits for the chain (bounded), and later commands
 * use the cached author while a background refresh runs once it is older than
 * {@link HOST_GIT_IDENTITY_TTL_MS}. A change to the squad identity, the secrets
 * or the GitHub connection therefore reaches host commits within about a
 * minute, without any invalidation hook. When the operator's config already
 * names both halves (the usual developer machine), the resolved author would
 * never be applied, so priming checks the same cached operator probe first and
 * skips the chain entirely.
 *
 * Known edge cases: a login env with `GIT_CONFIG_NOSYSTEM` set skips the system
 * scope, so nothing applies there (git behaves as it did before). Whether the
 * operator's config names an author is decided once per base env, so an
 * identity the operator removes after Core starts does not bring the resolved
 * author in until Core restarts; one they add later always wins because it
 * sits at a higher scope.
 */

import { createHash } from 'crypto'
import { mkdirSync } from 'fs'
import { join } from 'path'
import {
  FICUS_FALLBACK_GIT_IDENTITY,
  defaultRunGit,
  gitSystemConfigPath,
  renderFallbackGitConfig as renderGitConfig,
  writeFileIfChanged,
  type GitRun,
} from '@ficus/shared/git-fallback-identity'
import { getHomeDir } from '../../../lib/utils/home'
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

export interface HostGitIdentityDeps {
  /** Runs git with the given env (default: spawnSync from `/`, outside any repository). */
  runGit?: GitRun
  /** Directory for the generated config files (default: `<HOME_DIR>/host/git`). */
  dir?: string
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
 *
 * Pass the `base` env the command's env will be built from: when the operator
 * probe for it (cached, shared with {@link hostGitIdentityEnv}) says no
 * generated config applies (the operator's git already names both halves, or
 * the system scope cannot be used), the author would never be read, so nothing
 * is resolved. Without `base` the author is always resolved.
 */
export async function primeHostGitIdentity(
  squadId?: string | null,
  opts: { base?: Record<string, string>; runGit?: GitRun; now?: () => number; waitMs?: number } = {}
): Promise<void> {
  if (opts.base && !cachedOperatorProbe(opts.base, opts.runGit ?? defaultRunGit)) return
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

// --- Operator config probe and the generated system config ---

function configured(run: GitRun, env: Record<string, string>, key: 'user.name' | 'user.email'): boolean {
  const result = run(['config', '--get', key], env)
  return result.exitCode === 0 && result.stdout.trim().length > 0
}

/**
 * Whether the generated config applies with this base env: `null` when the
 * operator's git already names both halves, or when it cannot be applied
 * without dropping their system config; otherwise the real system config path
 * to include.
 */
function probeOperatorGit(base: Record<string, string>, run: GitRun): { systemPath: string } | null {
  // Git's own identity variables already outrank any config, and `EMAIL` is
  // git's fallback for an unset user.email: the operator chose these.
  const nameSet = Boolean(base.GIT_AUTHOR_NAME && base.GIT_COMMITTER_NAME) || configured(run, base, 'user.name')
  const emailSet =
    Boolean(base.GIT_AUTHOR_EMAIL && base.GIT_COMMITTER_EMAIL) ||
    Boolean(base.EMAIL) ||
    configured(run, base, 'user.email')
  if (nameSet && emailSet) return null
  if (base.GIT_CONFIG_NOSYSTEM) return null

  const systemPath = gitSystemConfigPath(run, base)
  if (!systemPath) {
    log.warn('Host runtime: could not locate the git system config; not applying a git identity')
    return null
  }
  return { systemPath }
}

/** The generated file sets both halves: anything the operator configured is read later and wins. */
export function renderFallbackGitConfig(includePath: string | null, author: HostGitAuthor = FICUS_AUTHOR): string {
  return renderGitConfig(author, includePath)
}

/**
 * Write the generated system config and return the env pointing at it. Files
 * are named by their content, so a squad whose author changes gets a new file
 * while commands already running keep reading the old one, and squads with
 * different authors never share a file.
 */
function systemConfigEnv(
  systemPath: string,
  author: HostGitAuthor,
  deps: HostGitIdentityDeps,
  written?: Set<string>
): Record<string, string> {
  try {
    const dir = deps.dir ?? join(getHomeDir(), 'host', 'git')
    // Including a missing file is a no-op for git, so the path is kept even
    // when no system config exists yet; one created later is then honored.
    const content = renderFallbackGitConfig(systemPath, author)
    const file = join(dir, `identity-${createHash('sha256').update(content).digest('hex').slice(0, 16)}.gitconfig`)
    if (!written?.has(file)) {
      mkdirSync(dir, { recursive: true })
      writeFileIfChanged(file, content)
      written?.add(file)
    }
    return { GIT_CONFIG_SYSTEM: file }
  } catch (err) {
    log.warn('Host runtime: could not write the generated git identity config:', err)
    return {}
  }
}

/**
 * The env to add to a host shell so a commit always has an author: empty when
 * the operator's git config already names both halves, or when the generated
 * config cannot be applied without dropping their system config. Uncached.
 */
export function computeHostGitIdentityEnv(
  base: Record<string, string>,
  deps: HostGitIdentityDeps & { author?: HostGitAuthor } = {}
): Record<string, string> {
  const probe = probeOperatorGit(base, deps.runGit ?? defaultRunGit)
  if (!probe) return {}
  return systemConfigEnv(probe.systemPath, deps.author ?? FICUS_AUTHOR, deps)
}

const probes = new Map<string, { systemPath: string } | null>()
const writtenFiles = new Set<string>()

/** {@link probeOperatorGit}, cached per base env (keyed by the parts of it git reads identity from). */
function cachedOperatorProbe(base: Record<string, string>, run: GitRun): { systemPath: string } | null {
  const key = JSON.stringify(
    [
      'HOME',
      'PATH',
      'XDG_CONFIG_HOME',
      'GIT_CONFIG_GLOBAL',
      'GIT_CONFIG_SYSTEM',
      'GIT_CONFIG_NOSYSTEM',
      'EMAIL',
      'GIT_AUTHOR_NAME',
      'GIT_AUTHOR_EMAIL',
      'GIT_COMMITTER_NAME',
      'GIT_COMMITTER_EMAIL',
    ].map((name) => base[name] ?? null)
  )
  let probe = probes.get(key)
  if (probe === undefined) {
    probe = probeOperatorGit(base, run)
    probes.set(key, probe)
  }
  return probe
}

/**
 * Cached {@link computeHostGitIdentityEnv} for a squad's shells: the operator
 * probe is cached per base env, and the author is the squad's cached resolution.
 */
export function hostGitIdentityEnv(
  base: Record<string, string>,
  squadId?: string | null,
  deps: HostGitIdentityDeps = {}
): Record<string, string> {
  const probe = cachedOperatorProbe(base, deps.runGit ?? defaultRunGit)
  if (!probe) return {}
  return systemConfigEnv(probe.systemPath, cachedHostGitAuthor(squadId), deps, writtenFiles)
}

export function resetHostGitIdentityCache(): void {
  probes.clear()
  writtenFiles.clear()
  authors.clear()
  inflight.clear()
}
