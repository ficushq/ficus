import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { FICUS_FALLBACK_GIT_IDENTITY } from '../git-identity-fallback'
import { buildHostCommandEnv } from './env'
import type { GitIdentity } from '../git-identity'
import {
  HOST_GIT_IDENTITY_TTL_MS,
  cachedHostGitAuthor,
  computeHostGitIdentityEnv,
  hostGitIdentityEnv,
  primeHostGitIdentity,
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
    expect(hostGitIdentityEnv(base, SQUAD, { runGit })).toEqual({})
    expect(hostGitIdentityEnv(base, SQUAD, { runGit })).toEqual({})
    expect(probes).toBe(2)
  })

  test('priming skips the identity chain when the operator’s git config already names both halves', async () => {
    let resolutions = 0
    setHostGitIdentityResolverForTest(async () => {
      resolutions++
      return GITHUB_AUTHOR
    })
    writeGlobal('[user]\n\tname = Real Person\n\temail = real@example.com\n')
    await primeHostGitIdentity(SQUAD, { base })
    await primeHostGitIdentity(SQUAD, { base })
    expect(resolutions).toBe(0)
    expect(cachedHostGitAuthor(SQUAD).name).toBe(FICUS_FALLBACK_GIT_IDENTITY.gitUserName)
    const env = buildHostCommandEnv({ base, squadId: SQUAD })
    expect(env.GIT_CONFIG_SYSTEM).toBe(systemConfig)
    expect(commitAs(repo(), env).author).toBe('Real Person <real@example.com>')

    // Git's own identity env names both halves too.
    resetHostGitIdentityCache()
    const viaEnv = { ...base, GIT_AUTHOR_NAME: 'A', GIT_COMMITTER_NAME: 'A', EMAIL: 'a@example.com' }
    rmSync(join(home, '.gitconfig'))
    await primeHostGitIdentity(SQUAD, { base: viaEnv })
    expect(resolutions).toBe(0)
  })

  test('priming still resolves the squad author when the operator config is missing or partial', async () => {
    let resolutions = 0
    setHostGitIdentityResolverForTest(async () => {
      resolutions++
      return GITHUB_AUTHOR
    })
    await primeHostGitIdentity(SQUAD, { base })
    expect(resolutions).toBe(1)
    expect(commitAs(repo(), buildHostCommandEnv({ base, squadId: SQUAD })).author).toBe(
      'Octo Cat <1+octocat@users.noreply.github.com>'
    )

    resetHostGitIdentityCache()
    writeGlobal('[user]\n\tname = Real Person\n')
    await primeHostGitIdentity(SQUAD, { base })
    expect(resolutions).toBe(2)
    expect(commitAs(join(root, 'repo'), buildHostCommandEnv({ base, squadId: SQUAD })).author).toBe(
      'Real Person <1+octocat@users.noreply.github.com>'
    )
  })

  test('priming and the env builder share one operator probe per base env', async () => {
    let probes = 0
    const runGit = (args: string[]) => {
      if (args[0] === 'config') probes++
      return { exitCode: 0, stdout: 'set\n' }
    }
    await primeHostGitIdentity(SQUAD, { base, runGit })
    await primeHostGitIdentity(OTHER_SQUAD, { base, runGit })
    expect(hostGitIdentityEnv(base, SQUAD, { runGit })).toEqual({})
    expect(probes).toBe(2)
  })

  test('a squad’s GitHub author commits on the host when the operator has no git identity', async () => {
    setHostGitIdentityResolverForTest(async (squadId) => (squadId === SQUAD ? GITHUB_AUTHOR : NOTHING_RESOLVES))
    await primeHostGitIdentity(SQUAD)

    const env = buildHostCommandEnv({ base, squadId: SQUAD })
    expect(env.GIT_CONFIG_SYSTEM).not.toBe(systemConfig)
    // Delivered at config precedence, never through git's own env.
    expect(env.GIT_AUTHOR_NAME).toBeUndefined()
    expect(env.GIT_AUTHOR_EMAIL).toBeUndefined()
    const result = commitAs(repo(), env)
    expect(result.exitCode).toBe(0)
    expect(result.author).toBe('Octo Cat <1+octocat@users.noreply.github.com>')
    expect(result.output).not.toContain('configured automatically')
  })

  test('the operator’s git config still wins over the squad’s resolved author', async () => {
    setHostGitIdentityResolverForTest(async () => GITHUB_AUTHOR)
    await primeHostGitIdentity(SQUAD)

    writeGlobal('[user]\n\tname = Real Person\n\temail = real@example.com\n')
    const full = buildHostCommandEnv({ base, squadId: SQUAD })
    expect(full.GIT_CONFIG_SYSTEM).toBe(systemConfig)
    expect(commitAs(repo(), full).author).toBe('Real Person <real@example.com>')

    // Half configured: only the missing half comes from the squad.
    resetHostGitIdentityCache()
    await primeHostGitIdentity(SQUAD)
    writeGlobal('[user]\n\tname = Real Person\n')
    const half = buildHostCommandEnv({ base, squadId: SQUAD })
    expect(commitAs(join(root, 'repo'), half).author).toBe('Real Person <1+octocat@users.noreply.github.com>')

    // A repository's own [user] still decides who commits inside it.
    const dir = repo('own-user')
    expect(git(['config', '--local', 'user.name', 'Repo Person'], base, dir).exitCode).toBe(0)
    expect(git(['config', '--local', 'user.email', 'repo@example.com'], base, dir).exitCode).toBe(0)
    expect(commitAs(dir, half).author).toBe('Repo Person <repo@example.com>')
  })

  test('the Ficus author is used only when nothing in the chain resolves', async () => {
    // Before any resolution, and when the chain itself names nobody.
    expect(commitAs(repo(), buildHostCommandEnv({ base, squadId: SQUAD })).author).toBe(FALLBACK)
    await primeHostGitIdentity(SQUAD)
    expect(cachedHostGitAuthor(SQUAD)).toEqual({
      name: FICUS_FALLBACK_GIT_IDENTITY.gitUserName,
      email: FICUS_FALLBACK_GIT_IDENTITY.gitUserEmail,
    })
    expect(commitAs(join(root, 'repo'), buildHostCommandEnv({ base, squadId: SQUAD })).author).toBe(FALLBACK)
  })

  test('squads with different authors get different files, and a squad without a source falls back', async () => {
    setHostGitIdentityResolverForTest(async (squadId) => (squadId === SQUAD ? GITHUB_AUTHOR : NOTHING_RESOLVES))
    await primeHostGitIdentity(SQUAD)
    await primeHostGitIdentity(OTHER_SQUAD)
    const mine = buildHostCommandEnv({ base, squadId: SQUAD })
    const theirs = buildHostCommandEnv({ base, squadId: OTHER_SQUAD })
    expect(mine.GIT_CONFIG_SYSTEM).not.toBe(theirs.GIT_CONFIG_SYSTEM)
    const dir = repo()
    expect(commitAs(dir, mine).author).toBe('Octo Cat <1+octocat@users.noreply.github.com>')
    expect(commitAs(dir, theirs).author).toBe(FALLBACK)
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
