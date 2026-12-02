import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { buildSandboxChildEnv, fallbackGitConfigEnv, resetFallbackGitConfigCache } from './env'

const FALLBACK = { FICUS_GIT_FALLBACK_NAME: 'Ficus', FICUS_GIT_FALLBACK_EMAIL: 'ficus@noreply.ficus.sh' }

describe('Ficus fallback git author in a box', () => {
  let root: string
  let home: string
  let systemConfig: string
  let started: Record<string, string>

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ficus-box-git-fallback-'))
    home = join(root, 'home')
    mkdirSync(home)
    systemConfig = join(root, 'etc-gitconfig')
    // A box started with nothing resolved: Core sent only the fallback names.
    started = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      ...FALLBACK,
    }
    resetFallbackGitConfigCache()
  })

  afterEach(() => {
    resetFallbackGitConfigCache()
    rmSync(root, { recursive: true, force: true })
  })

  /**
   * The child env as the executor builds it, with the generated file kept
   * inside this test's dir. The stand-in system config goes in as an override:
   * the allowlist does not pass GIT_CONFIG_SYSTEM through from the started env.
   */
  function childEnv(source: Record<string, string> = started) {
    return buildSandboxChildEnv(
      source,
      { GIT_CONFIG_SYSTEM: systemConfig },
      {
        readGitIdentityFile: () => undefined,
        fallbackGitConfig: (env) => fallbackGitConfigEnv(env, { dir: () => root }),
      }
    )
  }

  function git(args: string[], env: Record<string, string>, cwd = root) {
    const result = Bun.spawnSync(['git', ...args], { env, cwd, stdout: 'pipe', stderr: 'pipe' })
    const stdout = result.stdout.toString()
    const stderr = result.stderr.toString()
    // Apple git prints its "configured automatically" notice on stdout when not on a terminal.
    return { exitCode: result.exitCode, stdout: stdout.trim(), output: stdout + stderr }
  }

  function repo(env: Record<string, string>): string {
    const dir = join(root, 'repo')
    mkdirSync(dir)
    expect(git(['init', '-q', '.'], env, dir).exitCode).toBe(0)
    return dir
  }

  function commitAs(dir: string, env: Record<string, string>) {
    const result = git(['-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'probe'], env, dir)
    return { ...result, author: git(['log', '-1', '--format=%an <%ae>|%cn <%ce>'], env, dir).stdout }
  }

  test('never exports git’s own identity variables for a fallback', () => {
    const env = childEnv()
    for (const key of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']) {
      expect(env[key]).toBeUndefined()
    }
    expect(env.GIT_CONFIG_SYSTEM).not.toBe(systemConfig)
    expect(readFileSync(env.GIT_CONFIG_SYSTEM!, 'utf8')).toContain(`path = "${systemConfig}"`)
  })

  test('with nothing configured, a commit succeeds as the fallback without warnings', () => {
    const env = childEnv()
    const result = commitAs(repo(env), env)
    expect(result.exitCode).toBe(0)
    expect(result.author).toBe('Ficus <ficus@noreply.ficus.sh>|Ficus <ficus@noreply.ficus.sh>')
    expect(result.output).not.toContain('configured automatically')
  })

  test('a repository with its own [user] still commits as that user', () => {
    const env = childEnv()
    const dir = repo(env)
    git(['config', '--local', 'user.name', 'Repo Person'], env, dir)
    git(['config', '--local', 'user.email', 'repo@example.com'], env, dir)
    expect(commitAs(dir, env).author).toBe('Repo Person <repo@example.com>|Repo Person <repo@example.com>')
  })

  test('a ~/.gitconfig seeded in the box still wins', () => {
    writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = Seeded Person\n\temail = seeded@example.com\n')
    const env = childEnv()
    expect(commitAs(repo(env), env).author).toBe(
      'Seeded Person <seeded@example.com>|Seeded Person <seeded@example.com>'
    )
  })

  test('the image’s system config is still read', () => {
    writeFileSync(systemConfig, '[ficus]\n\tprobe = kept\n')
    expect(git(['config', '--get', 'ficus.probe'], childEnv()).stdout).toBe('kept')
  })

  test('a chosen half keeps going through git’s env and only the other half falls back', () => {
    const env = childEnv({
      ...started,
      FICUS_GIT_FALLBACK_NAME: '',
      GIT_AUTHOR_NAME: 'Chosen',
      GIT_COMMITTER_NAME: 'Chosen',
      GIT_USER_NAME: 'Chosen',
    })
    expect(readFileSync(env.GIT_CONFIG_SYSTEM!, 'utf8')).not.toContain('name =')
    expect(commitAs(repo(env), env).author).toBe('Chosen <ficus@noreply.ficus.sh>|Chosen <ficus@noreply.ficus.sh>')
  })

  test('the generated file is readable by the command user, which is not always the server user', () => {
    // The Docker sandbox runs commands through su-exec, and git dies on an
    // unreadable system config. Use the real per-process directory here.
    const env = fallbackGitConfigEnv({ ...started, GIT_CONFIG_SYSTEM: systemConfig })
    const file = env.GIT_CONFIG_SYSTEM!
    try {
      expect(statSync(file).mode & 0o777).toBe(0o644)
      expect(statSync(join(file, '..')).mode & 0o777).toBe(0o755)
    } finally {
      rmSync(join(file, '..'), { recursive: true, force: true })
    }
  })

  test('a file removed by tmp cleanup is written again on the next command', () => {
    const first = childEnv().GIT_CONFIG_SYSTEM!
    rmSync(first)
    const second = childEnv().GIT_CONFIG_SYSTEM!
    expect(second).toBe(first)
    expect(readFileSync(second, 'utf8')).toContain(`path = "${systemConfig}"`)
  })

  test('a removed directory is replaced by a fresh one', () => {
    const first = fallbackGitConfigEnv({ ...started, GIT_CONFIG_SYSTEM: systemConfig }).GIT_CONFIG_SYSTEM!
    rmSync(join(first, '..'), { recursive: true, force: true })
    const second = fallbackGitConfigEnv({ ...started, GIT_CONFIG_SYSTEM: systemConfig }).GIT_CONFIG_SYSTEM!
    try {
      expect(readFileSync(second, 'utf8')).toContain('email = "ficus@noreply.ficus.sh"')
      expect(statSync(join(second, '..')).mode & 0o777).toBe(0o755)
    } finally {
      rmSync(join(second, '..'), { recursive: true, force: true })
    }
  })

  test('nothing changes without fallback names', () => {
    const { FICUS_GIT_FALLBACK_NAME: _n, FICUS_GIT_FALLBACK_EMAIL: _e, ...chosen } = started
    expect(childEnv(chosen).GIT_CONFIG_SYSTEM).toBe(systemConfig)
  })

  test('an unknown system config path falls back to git’s env rather than dropping the image’s settings', () => {
    const env = fallbackGitConfigEnv(
      { ...started, GIT_CONFIG_SYSTEM: systemConfig },
      { runGit: () => ({ exitCode: 1, stdout: '' }), dir: () => root }
    )
    expect(env).toEqual({
      GIT_AUTHOR_NAME: 'Ficus',
      GIT_COMMITTER_NAME: 'Ficus',
      GIT_AUTHOR_EMAIL: 'ficus@noreply.ficus.sh',
      GIT_COMMITTER_EMAIL: 'ficus@noreply.ficus.sh',
    })
  })
})
