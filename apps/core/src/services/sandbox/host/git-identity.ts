/**
 * Last-resort git author for the host runtime (Ficus Desktop).
 *
 * Host shells run as the operator with the operator's real HOME, so the
 * operator's own git config decides who commits. That must never change: the
 * container runtimes export `GIT_AUTHOR_*` / `GIT_COMMITTER_*`, but those
 * outrank every git config file, so exporting them here would replace the
 * person's real identity on every commit, including a repository's own
 * `[user]` section.
 *
 * Only when the operator's git config resolves no name or no email (a fresh
 * machine) does this supply the Ficus fallback, and it does so at the LOWEST
 * precedence git has: the system config scope. `GIT_CONFIG_SYSTEM` points at a
 * Ficus-owned file that sets the fallback `[user]` and then `[include]`s the
 * real system config, so:
 *
 *  - every setting from the real system config still applies, and a `[user]`
 *    there still wins, because it is read after the fallback in the same scope;
 *  - global (`~/.gitconfig`, `~/.config/git/config`) and repo-local config are
 *    read after the system scope and win over it, so a repository's own
 *    `[user]` still decides who commits inside it;
 *  - `GIT_AUTHOR_*` / `GIT_COMMITTER_*` and git's `EMAIL` fallback in the
 *    operator's login env are untouched.
 *
 * Known edge cases: a login env with `GIT_CONFIG_NOSYSTEM` set skips the system
 * scope, so the fallback does not apply there (git behaves as it did before).
 * The decision is taken once per base env, so an identity the operator removes
 * after Core starts does not bring the fallback in until Core restarts; one
 * they add later always wins because it sits at a higher scope.
 */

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

const log = createLogger('sandbox-host')

export interface HostGitIdentityDeps {
  /** Runs git with the given env (default: spawnSync from `/`, outside any repository). */
  runGit?: GitRun
  /** Directory for the generated config file (default: `<HOME_DIR>/host/git`). */
  dir?: string
}

function configured(run: GitRun, env: Record<string, string>, key: 'user.name' | 'user.email'): boolean {
  const result = run(['config', '--get', key], env)
  return result.exitCode === 0 && result.stdout.trim().length > 0
}

/** The host file sets both halves: anything the operator configured is read later and wins. */
export function renderFallbackGitConfig(includePath: string | null): string {
  return renderGitConfig(
    { name: FICUS_FALLBACK_GIT_IDENTITY.gitUserName, email: FICUS_FALLBACK_GIT_IDENTITY.gitUserEmail },
    includePath
  )
}

/**
 * The env to add to a host shell so a commit always has an author: empty when
 * the operator's git config already names both halves, or when the fallback
 * cannot be applied without dropping their system config.
 */
export function computeHostGitIdentityEnv(
  base: Record<string, string>,
  deps: HostGitIdentityDeps = {}
): Record<string, string> {
  const run = deps.runGit ?? defaultRunGit
  // Git's own identity variables already outrank any config, and `EMAIL` is
  // git's fallback for an unset user.email: the operator chose these.
  const nameSet = Boolean(base.GIT_AUTHOR_NAME && base.GIT_COMMITTER_NAME) || configured(run, base, 'user.name')
  const emailSet =
    Boolean(base.GIT_AUTHOR_EMAIL && base.GIT_COMMITTER_EMAIL) ||
    Boolean(base.EMAIL) ||
    configured(run, base, 'user.email')
  if (nameSet && emailSet) return {}
  if (base.GIT_CONFIG_NOSYSTEM) return {}

  const systemPath = gitSystemConfigPath(run, base)
  if (!systemPath) {
    log.warn('Host runtime: could not locate the git system config; not applying the Ficus fallback git identity')
    return {}
  }
  try {
    const dir = deps.dir ?? join(getHomeDir(), 'host', 'git')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'fallback-identity.gitconfig')
    // Including a missing file is a no-op for git, so the path is kept even
    // when no system config exists yet; one created later is then honored.
    writeFileIfChanged(file, renderFallbackGitConfig(systemPath))
    return { GIT_CONFIG_SYSTEM: file }
  } catch (err) {
    log.warn('Host runtime: could not write the Ficus fallback git identity:', err)
    return {}
  }
}

const cache = new Map<string, Record<string, string>>()

/** Cached {@link computeHostGitIdentityEnv}, keyed by the parts of the env git reads its identity from. */
export function hostGitIdentityEnv(
  base: Record<string, string>,
  deps: HostGitIdentityDeps = {}
): Record<string, string> {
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
  let env = cache.get(key)
  if (!env) {
    env = computeHostGitIdentityEnv(base, deps)
    cache.set(key, env)
  }
  return { ...env }
}

export function resetHostGitIdentityCache(): void {
  cache.clear()
}
