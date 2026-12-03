import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { FICUS_FALLBACK_GIT_IDENTITY } from '../git-identity-fallback'
import { buildHostCommandEnv } from './env'
import type { GitIdentity } from '../git-identity'
import {
  HOST_GIT_IDENTITY_TTL_MS,
  cachedHostGitAuthor,
  primeHostGitIdentity,
  readOperatorGitAuthor,
  resetHostGitIdentityCache,
  setHostGitIdentityResolverForTest,
} from './git-identity'

const FALLBACK = `${FICUS_FALLBACK_GIT_IDENTITY.gitUserName} <${FICUS_FALLBACK_GIT_IDENTITY.gitUserEmail}>`
const SQUAD = '11111111-2222-4333-8444-555555555555'
const OTHER_SQUAD = '66666666-7777-4888-8999-000000000000'
/** What resolveGitIdentity returns when nothing in the chain names an author. */
const NOTHING_RESOLVES: GitIdentity = {
  gitUserName: FICUS_FALLBACK_GIT_IDENTITY.gitUserName,
  gitUserEmail: FICUS_FALLBACK_GIT_IDENTITY.gitUserEmail,
  fallback: { gitUserName: true, gitUserEmail: true },
}
/** What resolveGitIdentity returns for a squad whose GitHub account is connected. */
const GITHUB_AUTHOR: GitIdentity = { gitUserName: 'Octo Cat', gitUserEmail: '1+octocat@users.noreply.github.com' }

describe('host runtime git author', () => {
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
    setHostGitIdentityResolverForTest(async () => NOTHING_RESOLVES)
  })

  afterEach(() => {
    resetHostGitIdentityCache()
    setHostGitIdentityResolverForTest(undefined)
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

  test('an agent commit uses the resolved author, whatever this computer’s git config says', async () => {
    writeGlobal('[user]\n\tname = Real Person\n\temail = real@example.com\n')
    setHostGitIdentityResolverForTest(async () => GITHUB_AUTHOR)
    await primeHostGitIdentity(SQUAD)

    const env = buildHostCommandEnv({ base, squadId: SQUAD })
    expect(env.GIT_AUTHOR_NAME).toBe('Octo Cat')
    expect(env.GIT_COMMITTER_EMAIL).toBe('1+octocat@users.noreply.github.com')
    // The operator's own config files are left exactly as they were.
    expect(env.GIT_CONFIG_SYSTEM).toBe(systemConfig)
    const result = commitAs(repo(), env)
    expect(result.exitCode).toBe(0)
    expect(result.author).toBe('Octo Cat <1+octocat@users.noreply.github.com>')
    expect(git(['log', '-1', '--format=%cn <%ce>'], env, join(root, 'repo')).stdout).toBe(
      'Octo Cat <1+octocat@users.noreply.github.com>'
    )
  })

  test('a repository’s own [user] section does not replace the resolved author', async () => {
    setHostGitIdentityResolverForTest(async () => GITHUB_AUTHOR)
    await primeHostGitIdentity(SQUAD)
    const dir = repo()
    expect(git(['config', '--local', 'user.name', 'Repo Person'], base, dir).exitCode).toBe(0)
    expect(git(['config', '--local', 'user.email', 'repo@example.com'], base, dir).exitCode).toBe(0)
    expect(commitAs(dir, buildHostCommandEnv({ base, squadId: SQUAD })).author).toBe(
      'Octo Cat <1+octocat@users.noreply.github.com>'
    )
  })

  test('with nothing in the chain, commits are the Ficus author and not the operator', async () => {
    writeGlobal('[user]\n\tname = Real Person\n\temail = real@example.com\n')
    // Before any resolution, and when the chain itself names nobody.
    expect(commitAs(repo(), buildHostCommandEnv({ base, squadId: SQUAD })).author).toBe(FALLBACK)
    await primeHostGitIdentity(SQUAD)
    expect(cachedHostGitAuthor(SQUAD)).toEqual({
      name: FICUS_FALLBACK_GIT_IDENTITY.gitUserName,
      email: FICUS_FALLBACK_GIT_IDENTITY.gitUserEmail,
    })
    const result = commitAs(join(root, 'repo'), buildHostCommandEnv({ base, squadId: SQUAD }))
    expect(result.author).toBe(FALLBACK)
    expect(result.output).not.toContain('configured automatically')
  })

  test('a machine with no git identity at all still commits', async () => {
    await primeHostGitIdentity(SQUAD)
    const result = commitAs(repo(), buildHostCommandEnv({ base, squadId: SQUAD }))
    expect(result.exitCode).toBe(0)
    expect(result.author).toBe(FALLBACK)
  })

  test('the human terminal opts out, so commits typed there are the person’s own', async () => {
    writeGlobal('[user]\n\tname = Real Person\n\temail = real@example.com\n')
    setHostGitIdentityResolverForTest(async () => GITHUB_AUTHOR)
    await primeHostGitIdentity(SQUAD)
    const env = buildHostCommandEnv({ base, squadId: SQUAD, gitIdentityFallback: false })
    expect(env.GIT_AUTHOR_NAME).toBeUndefined()
    expect(env.GIT_COMMITTER_NAME).toBeUndefined()
    expect(commitAs(repo(), env).author).toBe('Real Person <real@example.com>')
  })

  test('each squad commits as its own author, and one without a source uses Ficus', async () => {
    setHostGitIdentityResolverForTest(async (squadId) => (squadId === SQUAD ? GITHUB_AUTHOR : NOTHING_RESOLVES))
    await primeHostGitIdentity(SQUAD)
    await primeHostGitIdentity(OTHER_SQUAD)
    const dir = repo()
    expect(commitAs(dir, buildHostCommandEnv({ base, squadId: SQUAD })).author).toBe(
      'Octo Cat <1+octocat@users.noreply.github.com>'
    )
    expect(commitAs(dir, buildHostCommandEnv({ base, squadId: OTHER_SQUAD })).author).toBe(FALLBACK)
  })

  test('readOperatorGitAuthor reads this computer’s git config, one half at a time', () => {
    expect(readOperatorGitAuthor(base)).toEqual({})
    writeGlobal('[user]\n\tname = Real Person\n')
    expect(readOperatorGitAuthor(base)).toEqual({ gitUserName: 'Real Person' })
    writeGlobal('[user]\n\tname = Real Person\n\temail = real@example.com\n')
    expect(readOperatorGitAuthor(base)).toEqual({ gitUserName: 'Real Person', gitUserEmail: 'real@example.com' })
    // A repository's own [user] is not this computer's identity.
    const dir = repo()
    expect(git(['config', '--local', 'user.name', 'Repo Person'], base, dir).exitCode).toBe(0)
    expect(readOperatorGitAuthor(base).gitUserName).toBe('Real Person')
  })

  test('a changed identity is picked up once the cached one is older than the refresh interval', async () => {
    let current: GitIdentity = GITHUB_AUTHOR
    let resolutions = 0
    setHostGitIdentityResolverForTest(async () => {
      resolutions++
      return current
    })
    let clock = 1_000_000
    const now = () => clock
    await primeHostGitIdentity(SQUAD, { now })
    current = { gitUserName: 'Squad Bot', gitUserEmail: 'bot@example.com' }

    // Fresh: no new resolution, the cached author keeps serving.
    clock += HOST_GIT_IDENTITY_TTL_MS - 1
    await primeHostGitIdentity(SQUAD, { now })
    expect(resolutions).toBe(1)
    expect(cachedHostGitAuthor(SQUAD).name).toBe('Octo Cat')

    // Stale: the prime returns at once and the refresh lands in the background.
    clock += 1
    await primeHostGitIdentity(SQUAD, { now })
    expect(resolutions).toBe(2)
    await Bun.sleep(0)
    expect(cachedHostGitAuthor(SQUAD)).toEqual({ name: 'Squad Bot', email: 'bot@example.com' })
    expect(commitAs(repo(), buildHostCommandEnv({ base, squadId: SQUAD })).author).toBe('Squad Bot <bot@example.com>')
  })

  test('a failed resolution keeps the last author, and with none uses Ficus and retries soon', async () => {
    let fail = true
    let resolutions = 0
    setHostGitIdentityResolverForTest(async () => {
      resolutions++
      if (fail) throw new Error('database unavailable')
      return GITHUB_AUTHOR
    })
    let clock = 1_000_000
    const now = () => clock
    await primeHostGitIdentity(SQUAD, { now })
    expect(cachedHostGitAuthor(SQUAD).name).toBe(FICUS_FALLBACK_GIT_IDENTITY.gitUserName)

    fail = false
    clock += 5_000
    await primeHostGitIdentity(SQUAD, { now })
    await Bun.sleep(0)
    expect(resolutions).toBe(2)
    expect(cachedHostGitAuthor(SQUAD).name).toBe('Octo Cat')

    fail = true
    clock += HOST_GIT_IDENTITY_TTL_MS
    await primeHostGitIdentity(SQUAD, { now })
    await Bun.sleep(0)
    expect(resolutions).toBe(3)
    expect(cachedHostGitAuthor(SQUAD).name).toBe('Octo Cat')
  })

  test('the first command waits only a bounded time for a slow chain', async () => {
    let release!: (identity: GitIdentity) => void
    setHostGitIdentityResolverForTest(() => new Promise<GitIdentity>((resolve) => (release = resolve)))
    await primeHostGitIdentity(SQUAD, { waitMs: 10 })
    expect(cachedHostGitAuthor(SQUAD).name).toBe(FICUS_FALLBACK_GIT_IDENTITY.gitUserName)
    release(GITHUB_AUTHOR)
    await Bun.sleep(0)
    expect(cachedHostGitAuthor(SQUAD).name).toBe('Octo Cat')
  })
})
