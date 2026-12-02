/**
 * The Ficus fallback git author, delivered at git's LOWEST precedence.
 *
 * Used by the host runtime (Core) and by the sandbox server in Docker,
 * Kubernetes and VM boxes when nobody chose an author. git's own
 * `GIT_AUTHOR_*` / `GIT_COMMITTER_*` variables outrank every config file, so
 * delivering the fallback through them would replace an identity someone
 * configured in git (a repository's own `[user]`, a `~/.gitconfig`). Instead
 * `GIT_CONFIG_SYSTEM` points at a generated file that sets the fallback
 * `[user]` and then `[include]`s the real system config: the real system
 * config, global config and repo-local config are all read after it and win.
 */

import { spawnSync } from 'child_process'
import { chmodSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'fs'
import { randomUUID } from 'crypto'

/**
 * The last-resort author. The email is on a domain Ficus controls, so nobody
 * else can claim those commits.
 */
export const FICUS_FALLBACK_GIT_IDENTITY = {
  gitUserName: 'Ficus',
  gitUserEmail: 'ficus@noreply.ficus.sh',
} as const

/** Env names that carry a fallback half from Core into a box (never git's own names). */
export const GIT_FALLBACK_NAME_ENV = 'FICUS_GIT_FALLBACK_NAME'
export const GIT_FALLBACK_EMAIL_ENV = 'FICUS_GIT_FALLBACK_EMAIL'

export type GitRun = (args: string[], env: Record<string, string>) => { exitCode: number; stdout: string }

export const defaultRunGit: GitRun = (args, env) => {
  try {
    const result = spawnSync('git', args, {
      env,
      // The filesystem root is not a repository, so no repo-local config is read.
      cwd: '/',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
    })
    return { exitCode: result.status ?? 1, stdout: result.stdout?.toString() ?? '' }
  } catch {
    return { exitCode: 127, stdout: '' }
  }
}

/**
 * The system config file git would read with this env, or null when it cannot
 * be determined. `git var GIT_CONFIG_SYSTEM` needs git 2.42; older gits (Apple
 * git is 2.39) print the path through `config --system --edit` with `echo` as
 * the editor, which never creates or changes the file for the system scope.
 */
export function gitSystemConfigPath(run: GitRun, env: Record<string, string>): string | null {
  const fromVar = run(['var', 'GIT_CONFIG_SYSTEM'], env)
  if (fromVar.exitCode === 0 && fromVar.stdout.trim()) return fromVar.stdout.trim()
  const fromEdit = run(['config', '--system', '--edit'], { ...env, GIT_EDITOR: 'echo' })
  const path = fromEdit.stdout.trim().split('\n').pop()?.trim()
  return fromEdit.exitCode === 0 && path ? path : null
}

function gitConfigQuote(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/** The generated system config: the fallback halves, then the real system config. */
export function renderFallbackGitConfig(
  identity: { name?: string; email?: string },
  includePath: string | null
): string {
  const lines = [
    '# Written by Ficus. Used as the git system config only when nobody chose a',
    '# commit author. The real system config is included below, and it, global',
    '# and repository config all still win over these values.',
    '[user]',
  ]
  if (identity.name) lines.push(`\tname = ${gitConfigQuote(identity.name)}`)
  if (identity.email) lines.push(`\temail = ${gitConfigQuote(identity.email)}`)
  if (includePath) lines.push('[include]', `\tpath = ${gitConfigQuote(includePath)}`)
  return `${lines.join('\n')}\n`
}

/**
 * Atomic, world-readable (0644, whatever the umask) and a no-op when the
 * content is already there (commands read it concurrently). git dies on an
 * unreadable system config, so the mode is not optional.
 */
export function writeFileIfChanged(path: string, content: string): void {
  if (existsSync(path) && (statSync(path).mode & 0o777) === 0o644 && readFileSync(path, 'utf8') === content) return
  const tmp = `${path}.tmp-${randomUUID()}`
  writeFileSync(tmp, content, { mode: 0o644 })
  chmodSync(tmp, 0o644)
  renameSync(tmp, path)
}
