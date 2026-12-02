import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { FICUS_FALLBACK_GIT_IDENTITY } from '../git-identity-fallback'
import { buildHostCommandEnv } from './env'
import { computeHostGitIdentityEnv, hostGitIdentityEnv, resetHostGitIdentityCache } from './git-identity'

const FALLBACK = `${FICUS_FALLBACK_GIT_IDENTITY.gitUserName} <${FICUS_FALLBACK_GIT_IDENTITY.gitUserEmail}>`

describe('host runtime fallback git identity', () => {
  let root: string
  let home: string
  let systemConfig: string
  let base: Record<string, string>
  let prevHomeDir: string | undefined

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ficus-host-git-identity-'))
    home = join(root, 'home')
    mkdirSync(home)
    // A hermetic stand-in for the operator's machine: its own HOME, XDG dir and
    // system config, and none of the GIT_AUTHOR_* a Ficus box itself exports.
    systemConfig = join(root, 'etc-gitconfig')
    base = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      GIT_CONFIG_SYSTEM: systemConfig,
    }
    prevHomeDir = process.env.HOME_DIR
    process.env.HOME_DIR = join(root, 'ficus-home')
    resetHostGitIdentityCache()
  })

  afterEach(() => {
    resetHostGitIdentityCache()
    if (prevHomeDir === undefined) delete process.env.HOME_DIR
    else process.env.HOME_DIR = prevHomeDir
    rmSync(root, { recursive: true, force: true })
  })

  function git(args: string[], env: Record<string, string>, cwd = root) {
    const result = Bun.spawnSync(['git', ...args], { env, cwd, stdout: 'pipe', stderr: 'pipe' })
    const stdout = result.stdout.toString()
    const stderr = result.stderr.toString()
    // Apple git prints its "configured automatically" notice on stdout when not on a terminal.
    return { exitCode: result.exitCode, stdout: stdout.trim(), stderr, output: stdout + stderr }
  }

  function repo(name = 'repo'): string {
    const dir = join(root, name)
    mkdirSync(dir)
    expect(git(['init', '-q', '.'], base, dir).exitCode).toBe(0)
    return dir
  }

  /** Commit in `dir` with the env a host shell would get, and return the author line. */
  function commitAs(dir: string, env: Record<string, string>) {
    const result = git(['-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'probe'], env, dir)
    const author = git(['log', '-1', '--format=%an <%ae>'], env, dir).stdout
    return { ...result, author }
  }

  function writeGlobal(content: string) {
    writeFileSync(join(home, '.gitconfig'), content)
  }

  test('a configured global identity is left alone: no env is added and commits stay the user’s', () => {
    writeGlobal('[user]\n\tname = Real Person\n\temail = real@example.com\n')
    expect(computeHostGitIdentityEnv(base)).toEqual({})

    const env = buildHostCommandEnv({ base })
    expect(env.GIT_CONFIG_SYSTEM).toBe(systemConfig)
    expect(env.GIT_AUTHOR_NAME).toBeUndefined()
    expect(env.GIT_AUTHOR_EMAIL).toBeUndefined()
    expect(commitAs(repo(), env).author).toBe('Real Person <real@example.com>')
  })

  test('with no identity anywhere, a commit succeeds as the Ficus fallback without warnings', () => {
    const dir = repo()
    // The failure this fixes: no identity, so git refuses (or guesses one with a warning).
    const without = commitAs(dir, base)
    // Without -q, git either refuses or warns that it guessed (Apple git guesses).
    expect(without.exitCode !== 0 || without.output.includes('configured automatically')).toBe(true)

    const env = { ...base, ...computeHostGitIdentityEnv(base) }
    expect(env.GIT_CONFIG_SYSTEM).not.toBe(systemConfig)
    const result = commitAs(dir, env)
    expect(result.exitCode).toBe(0)
    expect(result.author).toBe(FALLBACK)
    expect(result.output).not.toContain('configured automatically')
  })

  test('a repository’s own [user] section still wins over the fallback', () => {
    const dir = repo()
    expect(git(['config', '--local', 'user.name', 'Repo Person'], base, dir).exitCode).toBe(0)
    expect(git(['config', '--local', 'user.email', 'repo@example.com'], base, dir).exitCode).toBe(0)

    const env = { ...base, ...computeHostGitIdentityEnv(base) }
    expect(env.GIT_CONFIG_SYSTEM).not.toBe(systemConfig)
    expect(commitAs(dir, env).author).toBe('Repo Person <repo@example.com>')
  })

  test('only the missing half falls back; a global name set later still wins', () => {
    writeGlobal('[user]\n\tname = Real Person\n')
    const env = { ...base, ...computeHostGitIdentityEnv(base) }
    expect(commitAs(repo(), env).author).toBe(`Real Person <${FICUS_FALLBACK_GIT_IDENTITY.gitUserEmail}>`)

    writeGlobal('[user]\n\tname = Real Person\n\temail = real@example.com\n')
    expect(commitAs(join(root, 'repo'), env).author).toBe('Real Person <real@example.com>')
  })

  test('the real system config is still read, and its [user] beats the fallback', () => {
    writeFileSync(systemConfig, '[user]\n\tname = System Person\n[ficus]\n\tprobe = kept\n')
    const added = computeHostGitIdentityEnv(base)
    expect(added.GIT_CONFIG_SYSTEM).toBeDefined()
    expect(readFileSync(added.GIT_CONFIG_SYSTEM!, 'utf8')).toContain(systemConfig)

    const env = { ...base, ...added }
    expect(git(['config', '--get', 'ficus.probe'], env).stdout).toBe('kept')
    expect(commitAs(repo(), env).author).toBe(`System Person <${FICUS_FALLBACK_GIT_IDENTITY.gitUserEmail}>`)
  })

  test('identity the operator set through git’s own env is respected', () => {
    expect(computeHostGitIdentityEnv({ ...base, EMAIL: 'env@example.com' })).not.toEqual({})
    expect(
      computeHostGitIdentityEnv({
        ...base,
        GIT_AUTHOR_NAME: 'A',
        GIT_COMMITTER_NAME: 'A',
        GIT_AUTHOR_EMAIL: 'a@example.com',
        GIT_COMMITTER_EMAIL: 'a@example.com',
      })
    ).toEqual({})
    writeGlobal('[user]\n\tname = Real Person\n')
    expect(computeHostGitIdentityEnv({ ...base, EMAIL: 'env@example.com' })).toEqual({})
  })

  test('a login env that disables the system scope gets nothing added', () => {
    expect(computeHostGitIdentityEnv({ ...base, GIT_CONFIG_NOSYSTEM: '1' })).toEqual({})
  })

  test('an undeterminable system config path drops the fallback rather than the user’s system config', () => {
    const runGit = () => ({ exitCode: 1, stdout: '' })
    expect(computeHostGitIdentityEnv(base, { runGit, dir: join(root, 'out') })).toEqual({})
  })

  test('older git without `git var GIT_CONFIG_SYSTEM` locates the system config through the editor probe', () => {
    const calls: string[][] = []
    const runGit = (args: string[], env: Record<string, string>) => {
      calls.push(args)
      if (args[0] === 'var') return { exitCode: 128, stdout: '' }
      if (args.includes('--edit'))
        return { exitCode: env.GIT_EDITOR === 'echo' ? 0 : 1, stdout: '/opt/git/etc/gitconfig\n' }
      return { exitCode: 1, stdout: '' }
    }
    const added = computeHostGitIdentityEnv(base, { runGit, dir: join(root, 'out') })
    expect(readFileSync(added.GIT_CONFIG_SYSTEM!, 'utf8')).toContain('path = "/opt/git/etc/gitconfig"')
    expect(calls.some((args) => args.includes('--edit'))).toBe(true)
  })

  test('the human terminal opts out, so commits typed there are never attributed to Ficus', () => {
    expect(buildHostCommandEnv({ base, gitIdentityFallback: false }).GIT_CONFIG_SYSTEM).toBe(systemConfig)
    expect(buildHostCommandEnv({ base }).GIT_CONFIG_SYSTEM).not.toBe(systemConfig)
  })

  test('the decision is cached per base env', () => {
    let probes = 0
    const runGit = () => {
      probes++
      return { exitCode: 0, stdout: 'set\n' }
    }
    expect(hostGitIdentityEnv(base, { runGit })).toEqual({})
    expect(hostGitIdentityEnv(base, { runGit })).toEqual({})
    expect(probes).toBe(2)
  })
})
