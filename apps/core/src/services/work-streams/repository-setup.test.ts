import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  codeHostFromRemote,
  GITHUB_FETCH_TOKEN_ENV,
  githubFetchCredentialConfig,
  prepareRepository,
  type RepositoryExec,
} from './repository-setup'

let root: string
let repo: string
const exec: RepositoryExec = async (args, options) => {
  const child = Bun.spawn(args, {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', ...options?.env },
  })
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (code !== 0) throw new Error(err)
  return out
}
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ficus-repository-')))
  repo = join(root, 'repo')
  await mkdir(repo)
  await exec(['git', 'init', '-b', 'main', repo])
  await writeFile(join(repo, 'README'), 'test\n')
  await exec(['git', '-C', repo, 'add', 'README'])
  await exec([
    'git',
    '-C',
    repo,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-m',
    'initial',
  ])
  const upstream = join(root, 'upstream.git')
  await exec(['git', 'clone', '--bare', repo, upstream])
  await exec(['git', '-C', repo, 'remote', 'add', 'origin', upstream])
  await exec(['git', '-C', repo, 'remote', 'set-url', '--push', 'origin', 'git@github.com:example/repo.git'])
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

test('provisions a real isolated worktree and detects code host before returning metadata', async () => {
  const metadata = await prepareRepository(
    exec,
    root,
    { repository: 'repo', branch: 'feature/test', baseBranch: 'main' },
    'stream',
    { sources: [] }
  )
  expect(metadata).toEqual({
    sources: [],
    codeHost: { integration: 'github', repository: 'example/repo' },
    git: {
      repository: repo,
      worktree: join(root, 'worktrees/stream'),
      branch: 'feature/test',
      baseBranch: 'main',
      remote: 'origin',
      baseSource: 'remote',
      baseCommit: await oid(repo),
    },
  })
  expect((await exec(['git', '-C', join(root, 'worktrees/stream'), 'branch', '--show-current'])).trim()).toBe(
    'feature/test'
  )
  expect((await exec(['git', '-C', repo, 'branch', '--show-current'])).trim()).toBe('main')
  expect(
    await prepareRepository(
      exec,
      root,
      { repository: 'repo', branch: 'feature/test', baseBranch: 'main' },
      'stream',
      metadata
    )
  ).toEqual(metadata)
})

test('detects default base from the selected remote and retains explicit account metadata', async () => {
  await exec(['git', '-C', repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD'])
  await exec(['git', '-C', repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'])
  const codeHost = { integration: 'github', repository: 'example/repo', connectionId: crypto.randomUUID() }
  const result = await prepareRepository(exec, root, { repository: 'repo' }, 'stream', { codeHost })
  expect(result.codeHost).toEqual(codeHost)
  expect(result.git).toMatchObject({ baseBranch: 'main', branch: 'work/stream' })
})

test('rejects an existing worktree on another branch without switching it', async () => {
  await prepareRepository(exec, root, { repository: 'repo', branch: 'feature/one', baseBranch: 'main' }, 'stream', {})
  await expect(
    prepareRepository(exec, root, { repository: 'repo', branch: 'feature/two', baseBranch: 'main' }, 'stream', {})
  ).rejects.toThrow('Existing worktree')
  expect((await exec(['git', '-C', join(root, 'worktrees/stream'), 'branch', '--show-current'])).trim()).toBe(
    'feature/one'
  )
})

test('rejects missing base, resource mismatches, and path escapes', async () => {
  await expect(prepareRepository(exec, root, { repository: 'repo' }, 'stream', {})).rejects.toThrow(
    'default branch is unknown'
  )
  await expect(
    prepareRepository(exec, root, { repository: 'repo', baseBranch: 'main' }, 'stream', {
      codeHost: { integration: 'github', repository: 'other/repo' },
    })
  ).rejects.toThrow('does not match')
  await expect(prepareRepository(exec, root, { repository: '../elsewhere' }, 'stream', {})).rejects.toThrow('inside')
  await symlink(tmpdir(), join(root, 'escape'))
  await expect(
    prepareRepository(exec, root, { repository: 'repo', baseBranch: 'main', worktree: 'escape/target' }, 'stream', {})
  ).rejects.toThrow('outside')
})

test('does not infer unsupported hosts or credential-bearing URLs', () => {
  expect(codeHostFromRemote('https://github.com/example/repo.git')).toEqual({
    integration: 'github',
    repository: 'example/repo',
  })
  expect(codeHostFromRemote('https://token@github.com/example/repo.git')).toBeUndefined()
  expect(codeHostFromRemote('https://github.com.evil.test/example/repo.git')).toBeUndefined()
  expect(codeHostFromRemote('https://gitlab.com/example/repo.git')).toBeUndefined()
})

test('rejects ambiguous fetch/push repositories and unignored nested worktrees', async () => {
  await exec(['git', '-C', repo, 'remote', 'set-url', 'origin', 'git@github.com:example/repo.git'])
  await exec(['git', '-C', repo, 'remote', 'set-url', '--push', 'origin', 'git@github.com:other/repo.git'])
  await expect(prepareRepository(exec, root, { repository: 'repo', baseBranch: 'main' }, 'stream', {})).rejects.toThrow(
    'fetch and push'
  )
  await exec(['git', '-C', repo, 'remote', 'set-url', '--push', 'origin', 'git@github.com:example/repo.git'])
  await exec(['git', '-C', repo, 'remote', 'set-url', 'origin', join(root, 'upstream.git')])
  await expect(
    prepareRepository(exec, root, { repository: 'repo', baseBranch: 'main', worktree: 'repo/nested' }, 'stream', {})
  ).rejects.toThrow('Git-ignored')
})

test('creates missing parent directories and preserves an existing feature branch', async () => {
  await exec(['git', '-C', repo, 'branch', 'existing-feature'])
  const metadata = await prepareRepository(
    exec,
    root,
    { repository: 'repo', branch: 'existing-feature', baseBranch: 'main', worktree: 'nested/trees/feature' },
    'stream',
    {}
  )
  expect(metadata.git).toMatchObject({ worktree: join(root, 'nested/trees/feature'), branch: 'existing-feature' })
})

test('only newly platform-created worktrees produce an ownership receipt', async () => {
  const receipts: unknown[] = []
  const input = { repository: 'repo', branch: 'feature/owned', baseBranch: 'main' }
  const metadata = await prepareRepository(exec, root, input, 'owned', {}, (receipt) => receipts.push(receipt))
  expect(receipts).toHaveLength(1)
  expect(receipts[0]).toEqual(
    expect.objectContaining({
      workspace: root,
      repository: repo,
      commonDirectory: join(repo, '.git'),
      worktree: join(root, 'worktrees/owned'),
      branch: 'feature/owned',
    })
  )
  expect(receipts[0]).toHaveProperty('directoryIdentity', expect.stringMatching(/^\d+:\d+$/))
  expect(receipts[0]).toHaveProperty('gitDirectory', expect.stringContaining('/.git/worktrees/'))
  expect(metadata).not.toHaveProperty('ownership')
  await prepareRepository(exec, root, input, 'owned', { ...metadata, ownership: receipts[0] }, (receipt) =>
    receipts.push(receipt)
  )
  expect(receipts).toHaveLength(1)
})

test('canonical target admission runs before creating directories or worktrees', async () => {
  const targets: string[] = []
  await expect(
    prepareRepository(
      exec,
      root,
      { repository: repo, baseBranch: 'main', worktree: 'new-parent/owned' },
      'blocked',
      {},
      undefined,
      (target) => {
        targets.push(target)
        throw new Error('target reserved by another work stream')
      }
    )
  ).rejects.toThrow('target reserved')
  expect(targets).toEqual([join(root, 'new-parent/owned')])
  expect(await exec(['sh', '-c', 'if [ -e "$1" ]; then printf exists; fi', 'fixture', join(root, 'new-parent')])).toBe(
    ''
  )
})

const oid = async (checkout: string, ref = 'HEAD') => (await exec(['git', '-C', checkout, 'rev-parse', ref])).trim()

async function advanceRemote(branch = 'main') {
  const author = join(root, 'author')
  await exec(['git', 'clone', join(root, 'upstream.git'), author])
  await exec(['git', '-C', author, 'checkout', '-B', branch])
  await writeFile(join(author, 'README'), 'advanced upstream\n')
  await exec(['git', '-C', author, 'add', 'README'])
  await exec([
    'git',
    '-C',
    author,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-m',
    'advance',
  ])
  await exec(['git', '-C', author, 'push', 'origin', branch])
  return oid(author)
}

for (const cached of [false, true]) {
  test(`fresh remote OID wins over stale local main${cached ? ' and cached remote ref' : ''}`, async () => {
    const stale = await oid(repo)
    if (cached) await exec(['git', '-C', repo, 'fetch', 'origin'])
    const fetchHeadBefore = cached ? await Bun.file(join(repo, '.git/FETCH_HEAD')).text() : undefined
    const fresh = await advanceRemote()
    await writeFile(join(repo, 'README'), 'dirty source\n')
    const before = await exec(['git', '-C', repo, 'status', '--porcelain'])
    const receipts: unknown[] = []
    const metadata = await prepareRepository(
      exec,
      root,
      { repository: 'repo', baseBranch: 'main' },
      'fresh',
      {},
      (receipt) => receipts.push(receipt)
    )
    expect(await oid(join(root, 'worktrees/fresh'))).toBe(fresh)
    expect(metadata.git).toMatchObject({ baseCommit: fresh, baseSource: 'remote' })
    expect(receipts[0]).toMatchObject({ baseCommit: fresh, baseSource: 'remote' })
    expect(await oid(repo)).toBe(stale)
    if (cached) {
      if (fetchHeadBefore === undefined) throw new Error('Cached fixture must capture FETCH_HEAD before provisioning')
      expect(await oid(repo, 'refs/remotes/origin/main')).toBe(stale)
      expect(await Bun.file(join(repo, '.git/FETCH_HEAD')).text()).toBe(fetchHeadBefore)
    } else {
      expect(await exec(['git', '-C', repo, 'for-each-ref', 'refs/remotes/origin/main'])).toBe('')
      expect(await Bun.file(join(repo, '.git/FETCH_HEAD')).exists()).toBe(false)
    }
    expect(await exec(['git', '-C', repo, 'status', '--porcelain'])).toBe(before)
    expect(await exec(['git', '-C', repo, 'for-each-ref', 'refs/ficus/provisioning/'])).toBe('')
  })
}

test('uses the selected custom remote and actual base, not origin/main', async () => {
  const fresh = await advanceRemote('release')
  await exec(['git', '-C', repo, 'remote', 'rename', 'origin', 'upstream'])
  await exec(['git', '-C', repo, 'symbolic-ref', 'refs/remotes/upstream/HEAD', 'refs/remotes/upstream/release'])
  const metadata = await prepareRepository(exec, root, { repository: 'repo', gitRemote: 'upstream' }, 'custom', {})
  expect(await oid(join(root, 'worktrees/custom'))).toBe(fresh)
  expect(metadata.git).toMatchObject({ remote: 'upstream', baseBranch: 'release', baseCommit: fresh })
})

test('pins the fetched OID even if mutable refs move before worktree add', async () => {
  const stale = await oid(repo)
  const fresh = await advanceRemote()
  const racingExec: RepositoryExec = async (args) => {
    if (args.includes('worktree') && args.includes('add')) {
      await exec(['git', '-C', repo, 'update-ref', 'refs/remotes/origin/main', stale])
      await writeFile(join(repo, '.git/FETCH_HEAD'), `${stale}\n`)
      expect(args.at(-1)).toBe(fresh)
    }
    return exec(args)
  }
  await prepareRepository(racingExec, root, { repository: 'repo', baseBranch: 'main' }, 'race', {})
  expect(await oid(join(root, 'worktrees/race'))).toBe(fresh)
})

test('fetch failure never falls back to a cached or local base or leaks credentials', async () => {
  await exec(['git', '-C', repo, 'fetch', 'origin'])
  const failingExec: RepositoryExec = (args) => {
    if (args.includes('fetch')) throw new Error('auth denied https://secret@github.com/example/repo')
    return exec(args)
  }
  const error = await prepareRepository(
    failingExec,
    root,
    { repository: 'repo', baseBranch: 'main' },
    'failed',
    {}
  ).catch((error) => error as Error)
  expect(error).toBeInstanceOf(Error)
  expect(error.message).toContain('Could not refresh Git base')
  expect(error.message).not.toContain('secret')
  expect(await exec(['git', '-C', repo, 'branch', '--list', 'work/failed'])).toBe('')
  expect(await exec(['git', '-C', repo, 'for-each-ref', 'refs/ficus/provisioning/'])).toBe('')
  expect(await exec(['sh', '-c', 'test ! -e "$1"', 'fixture', join(root, 'worktrees/failed')])).toBe('')
})

test('missing remote branch fails rather than silently using a same-named local branch', async () => {
  await exec(['git', '-C', repo, 'branch', 'initiative'])
  await expect(
    prepareRepository(exec, root, { repository: 'repo', baseBranch: 'initiative' }, 'missing', {})
  ).rejects.toThrow('Could not refresh Git base')
})

test('explicit local initiative base is pinned without contacting a remote', async () => {
  await exec(['git', '-C', repo, 'branch', 'initiative'])
  const local = await oid(repo, 'initiative')
  const offlineExec: RepositoryExec = (args) => {
    if (args.includes('fetch')) throw new Error('should not fetch a deliberate local base')
    return exec(args)
  }
  const metadata = await prepareRepository(
    offlineExec,
    root,
    { repository: 'repo', baseBranch: 'initiative', baseSource: 'local' },
    'local',
    {}
  )
  expect(await oid(join(root, 'worktrees/local'))).toBe(local)
  expect(metadata.git).toMatchObject({ baseCommit: local, baseSource: 'local', baseBranch: 'initiative' })
  await expect(
    prepareRepository(offlineExec, root, { repository: 'repo', baseSource: 'local' }, 'ambiguous', {})
  ).rejects.toThrow('Local base requires')
})

test('existing dirty branch/worktree attachments do not fetch, resolve a missing base, or reset', async () => {
  await exec(['git', '-C', repo, 'branch', 'existing'])
  const offlineExec: RepositoryExec = (args) => {
    if (args.includes('fetch')) throw new Error('offline')
    return exec(args)
  }
  const input = { repository: 'repo', branch: 'existing', baseBranch: 'missing' }
  const metadata = await prepareRepository(offlineExec, root, input, 'existing', {})
  const target = join(root, 'worktrees/existing')
  await writeFile(join(target, 'README'), 'dirty feature\n')
  const before = await exec(['git', '-C', target, 'status', '--porcelain'])
  expect(await prepareRepository(offlineExec, root, input, 'existing', metadata)).toEqual(metadata)
  expect(await exec(['git', '-C', target, 'status', '--porcelain'])).toBe(before)
  expect(await oid(target)).toBe(await oid(repo))
  expect(metadata.git).not.toHaveProperty('baseCommit')
})

test('an add failure cleans its fetch ref, records no receipt, and can be retried', async () => {
  const receipts: unknown[] = []
  const failingExec: RepositoryExec = (args) => {
    if (args.includes('worktree') && args.includes('add')) throw new Error('fixture add failure')
    return exec(args)
  }
  const input = { repository: 'repo', baseBranch: 'main' }
  await expect(
    prepareRepository(failingExec, root, input, 'retry', {}, (receipt) => receipts.push(receipt))
  ).rejects.toThrow('fixture add failure')
  expect(receipts).toEqual([])
  expect(await exec(['git', '-C', repo, 'for-each-ref', 'refs/ficus/provisioning/'])).toBe('')
  const metadata = await prepareRepository(exec, root, input, 'retry', {}, (receipt) => receipts.push(receipt))
  expect(receipts).toHaveLength(1)
  await expect(
    prepareRepository(exec, root, input, 'retry', metadata, (receipt) => receipts.push(receipt))
  ).resolves.toEqual(metadata)
  expect(receipts).toHaveLength(1)
})

test('a pre-existing branch checked out in a dirty source checkout is never moved', async () => {
  await exec(['git', '-C', repo, 'checkout', '-b', 'existing'])
  await writeFile(join(repo, 'README'), 'dirty source\n')
  const before = await exec(['git', '-C', repo, 'status', '--porcelain'])
  await expect(
    prepareRepository(exec, root, { repository: 'repo', branch: 'existing', baseBranch: 'missing' }, 'busy', {})
  ).rejects.toThrow(/already (checked out|used by worktree)/)
  expect(await exec(['git', '-C', repo, 'status', '--porcelain'])).toBe(before)
  expect((await exec(['git', '-C', repo, 'branch', '--show-current'])).trim()).toBe('existing')
})

// Synthetic credential: never a real token.
const TOKEN = 'ghs_fixtureCredential0123456789'
const PRIVATE_URL = 'https://github.com/example/repo.git'

/** Records every call and redirects the private GitHub URL to the local bare repo for fetch only. */
function recordingExec() {
  const calls: { args: string[]; env?: Record<string, string> }[] = []
  const recording: RepositoryExec = (args, options) => {
    calls.push({ args, env: options?.env })
    if (!args.includes('fetch')) return exec(args, options)
    return exec(args, {
      env: {
        ...options?.env,
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: `url.${join(root, 'upstream.git')}.insteadOf`,
        GIT_CONFIG_VALUE_0: PRIVATE_URL,
      },
    })
  }
  return { calls, recording, fetch: () => calls.find((call) => call.args.includes('fetch'))! }
}

async function credentialFill(host: string, env: Record<string, string>, globalConfig = '/dev/null') {
  const child = Bun.spawn(['git', ...githubFetchCredentialConfig, 'credential', 'fill'], {
    stdin: new TextEncoder().encode(`protocol=https\nhost=${host}\n\n`),
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: globalConfig,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      ...env,
    },
  })
  const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
  return { out, code }
}

test('private GitHub base fetch uses the squad credential via env, never argv', async () => {
  await exec(['git', '-C', repo, 'remote', 'set-url', 'origin', PRIVATE_URL])
  const fresh = await advanceRemote()
  const { calls, recording, fetch } = recordingExec()
  let resolved = 0
  const metadata = await prepareRepository(
    recording,
    root,
    { repository: 'repo', baseBranch: 'main' },
    'private',
    {},
    undefined,
    undefined,
    async () => {
      resolved++
      return TOKEN
    }
  )
  expect(resolved).toBe(1)
  expect(metadata.git).toMatchObject({ baseCommit: fresh, baseSource: 'remote' })
  expect(await oid(join(root, 'worktrees/private'))).toBe(fresh)
  expect(JSON.stringify(metadata)).not.toContain(TOKEN)
  for (const call of calls) expect(call.args.join(' ')).not.toContain(TOKEN)
  expect(fetch().args).toEqual(expect.arrayContaining([...githubFetchCredentialConfig]))
  expect(fetch().env).toEqual({ GIT_TERMINAL_PROMPT: '0', [GITHUB_FETCH_TOKEN_ENV]: TOKEN })
  // Only the fetch carries the credential.
  expect(calls.filter((call) => call.env?.[GITHUB_FETCH_TOKEN_ENV])).toHaveLength(1)
  expect(await exec(['git', '-C', repo, 'config', '--list', '--show-origin'])).not.toContain(TOKEN)
  expect(await exec(['git', '-C', repo, 'remote', 'get-url', 'origin'])).toBe(`${PRIVATE_URL}\n`)
})

test('the fetch credential helper answers github.com only and shadows inherited helpers', async () => {
  const log = join(root, 'inherited-helper.log')
  const globalConfig = join(root, 'global.gitconfig')
  await writeFile(
    globalConfig,
    `[credential]\n\thelper = "!f() { echo generic:$1 >> ${log}; }; f"\n` +
      `[credential "https://github.com"]\n\thelper = "!f() { echo scoped:$1 >> ${log}; }; f"\n`
  )
  const github = await credentialFill('github.com', { [GITHUB_FETCH_TOKEN_ENV]: TOKEN }, globalConfig)
  expect(github.code).toBe(0)
  expect(github.out).toContain('username=x-access-token\n')
  expect(github.out).toContain(`password=${TOKEN}\n`)
  expect(await Bun.file(log).exists()).toBe(false)
  const other = await credentialFill('gitlab.example', { [GITHUB_FETCH_TOKEN_ENV]: TOKEN })
  expect(other.code).not.toBe(0)
  expect(other.out).not.toContain(TOKEN)
})

test('public and non-GitHub base fetches stay unauthenticated', async () => {
  // Fixture fetch URL is a local path: no credential is resolved or offered.
  const local = recordingExec()
  let resolved = 0
  const resolve = async () => {
    resolved++
    return TOKEN
  }
  await prepareRepository(
    local.recording,
    root,
    { repository: 'repo', baseBranch: 'main' },
    'local-remote',
    {},
    undefined,
    undefined,
    resolve
  )
  expect(resolved).toBe(0)
  expect(local.fetch().env).toEqual({ GIT_TERMINAL_PROMPT: '0' })
  expect(local.fetch().args).not.toContain(githubFetchCredentialConfig[1])

  // A GitHub remote with no squad credential still fetches anonymously (public repos).
  await exec(['git', '-C', repo, 'remote', 'set-url', 'origin', PRIVATE_URL])
  const fresh = await advanceRemote()
  const anonymous = recordingExec()
  const metadata = await prepareRepository(
    anonymous.recording,
    root,
    { repository: 'repo', baseBranch: 'main' },
    'public',
    {},
    undefined,
    undefined,
    async () => undefined
  )
  expect(metadata.git).toMatchObject({ baseCommit: fresh })
  expect(anonymous.fetch().env).toEqual({ GIT_TERMINAL_PROMPT: '0' })
  expect(anonymous.fetch().args).not.toContain(githubFetchCredentialConfig[1])
})

test('authenticated fetch failures stay sanitized with no local fallback', async () => {
  await exec(['git', '-C', repo, 'remote', 'set-url', 'origin', PRIVATE_URL])
  const failures: [string, RepositoryExec, () => Promise<string | undefined>][] = [
    [
      'transport',
      (args, options) => {
        if (args.includes('fetch')) throw new Error(`denied https://x-access-token:${TOKEN}@github.com/example/repo`)
        return exec(args, options)
      },
      async () => TOKEN,
    ],
    ['resolver', exec, async () => Promise.reject(new Error(`store failure ${TOKEN}`))],
    ['malformed credential', exec, async () => `${TOKEN}\nprotocol=http`],
  ]
  for (const [key, failing, resolve] of failures) {
    const error = await prepareRepository(
      failing,
      root,
      { repository: 'repo', baseBranch: 'main' },
      `failed-${key.replace(' ', '-')}`,
      {},
      undefined,
      undefined,
      resolve
    ).catch((error) => error as Error)
    expect(error).toBeInstanceOf(Error)
    expect(error.message).toContain('Could not refresh Git base')
    expect(error.message).not.toContain(TOKEN)
  }
  expect(await exec(['git', '-C', repo, 'for-each-ref', 'refs/ficus/provisioning/'])).toBe('')
  expect(await exec(['git', '-C', repo, 'branch', '--list', 'work/*'])).toBe('')
})

test('a repository with no remote uses its current branch as a local base without fetching', async () => {
  await exec(['git', '-C', repo, 'remote', 'remove', 'origin'])
  await exec(['git', '-C', repo, 'checkout', '-q', '-b', 'trunk'])
  const offlineExec: RepositoryExec = (args) => {
    if (args.includes('fetch')) throw new Error('a repository without a remote must not fetch')
    return exec(args)
  }
  const metadata = await prepareRepository(offlineExec, root, { repository: 'repo' }, 'stream', { sources: [] })
  expect(metadata).toEqual({
    sources: [],
    git: {
      repository: repo,
      worktree: join(root, 'worktrees/stream'),
      branch: 'work/stream',
      baseBranch: 'trunk',
      baseSource: 'local',
      baseCommit: await oid(repo, 'trunk'),
    },
  })
  // An explicit base still wins, and an explicit remote base is refused rather than faked.
  const explicit = await prepareRepository(offlineExec, root, { repository: 'repo', baseBranch: 'main' }, 'other', {})
  expect(explicit.git).toMatchObject({ baseBranch: 'main', baseSource: 'local' })
  await expect(
    prepareRepository(offlineExec, root, { repository: 'repo', baseSource: 'remote' }, 'remote', {})
  ).rejects.toThrow("Git remote 'origin' does not exist")
})

test('a selected remote that does not exist falls back to a local base; a detached source uses its default branch', async () => {
  await exec(['git', '-C', repo, 'checkout', '-q', '--detach', 'HEAD'])
  const metadata = await prepareRepository(exec, root, { repository: 'repo', gitRemote: 'missing' }, 'stream', {})
  expect(metadata.git).toMatchObject({ baseBranch: 'main', baseSource: 'local', baseCommit: await oid(repo, 'main') })
  expect((metadata.git as Record<string, unknown>).remote).toBeUndefined()
  expect(metadata.codeHost).toBeUndefined()
})

test('a repository whose current branch has no commits reports how to choose a base', async () => {
  const empty = join(root, 'empty')
  await exec(['git', 'init', '-q', '-b', 'fresh', empty])
  await expect(prepareRepository(exec, root, { repository: 'empty' }, 'stream', {})).rejects.toThrow(
    "current branch 'fresh' has no commits yet"
  )
})

test('an existing remote whose fetch fails still never falls back to a local base', async () => {
  await exec(['git', '-C', repo, 'remote', 'set-url', 'origin', join(root, 'gone.git')])
  await expect(prepareRepository(exec, root, { repository: 'repo', baseBranch: 'main' }, 'stream', {})).rejects.toThrow(
    'Could not refresh Git base'
  )
})

test('a workspace that is itself the repository gets an excluded Ficus-owned worktree and keeps the working copy intact', async () => {
  // The user's own working copy: no remote, uncommitted edits, and Ficus files in .ficus.
  const workspace = repo
  await exec(['git', '-C', repo, 'remote', 'remove', 'origin'])
  await writeFile(join(repo, '.gitignore'), 'node_modules\n')
  await exec(['git', '-C', repo, 'add', '.gitignore'])
  await exec(['git', '-C', repo, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qm', 'ignore'])
  await writeFile(join(repo, 'README'), 'uncommitted edit\n')
  await mkdir(join(repo, '.ficus'))
  await writeFile(join(repo, '.ficus', '.env'), 'SECRET=1\n')
  const metadata = await prepareRepository(exec, workspace, { repository: '.' }, 'stream', {})
  expect(metadata.git).toMatchObject({
    repository: repo,
    worktree: join(repo, '.ficus/worktrees/stream'),
    baseBranch: 'main',
    baseSource: 'local',
  })
  expect((await exec(['git', '-C', join(repo, '.ficus/worktrees/stream'), 'branch', '--show-current'])).trim()).toBe(
    'work/stream'
  )
  // Excluded locally, never through the tracked .gitignore, and idempotent across setups.
  await prepareRepository(exec, workspace, { repository: '.' }, 'second', {})
  const exclude = await Bun.file(join(repo, '.git/info/exclude')).text()
  expect(exclude.split('\n').filter((line) => line === '/.ficus/')).toHaveLength(1)
  expect(await Bun.file(join(repo, '.gitignore')).text()).toBe('node_modules\n')
  // .ficus (secrets and worktrees) never shows as dirty; the user's edit is untouched.
  expect((await exec(['git', '-C', repo, 'status', '--porcelain'])).trim()).toBe('M README')
  expect(await Bun.file(join(repo, 'README')).text()).toBe('uncommitted edit\n')
  expect((await exec(['git', '-C', repo, 'branch', '--show-current'])).trim()).toBe('main')
})

test('a folder of repositories keeps default worktrees beside the repositories, without touching their excludes', async () => {
  await exec(['git', '-C', repo, 'remote', 'remove', 'origin'])
  const metadata = await prepareRepository(exec, root, { repository: 'repo' }, 'stream', {})
  expect(metadata.git).toMatchObject({ worktree: join(root, 'worktrees/stream'), baseSource: 'local' })
  const exclude = await Bun.file(join(repo, '.git/info/exclude'))
    .text()
    .catch(() => '')
  expect(exclude).not.toContain('/.ficus/')
})

test('only a remote that is clearly not GitHub is recorded as having no code host', async () => {
  const offline = (args: string[]) => (args.includes('fetch') ? Promise.reject(new Error('no fetch')) : exec(args))
  await exec(['git', '-C', repo, 'remote', 'set-url', '--push', 'origin', 'git@gitlab.com:example/repo.git'])
  const gitlab = await prepareRepository(
    offline,
    root,
    { repository: 'repo', baseBranch: 'main', baseSource: 'local' },
    'gitlab',
    {}
  )
  expect(gitlab.git).toMatchObject({ remote: 'origin', remoteCodeHost: 'none' })
  expect(gitlab.codeHost).toBeUndefined()
  // An SSH host alias may well be GitHub: record nothing and keep pull request delivery.
  await exec(['git', '-C', repo, 'remote', 'set-url', '--push', 'origin', 'git@github-work:example/repo.git'])
  const alias = await prepareRepository(
    offline,
    root,
    { repository: 'repo', baseBranch: 'main', baseSource: 'local' },
    'alias',
    {}
  )
  expect((alias.git as Record<string, unknown>).remoteCodeHost).toBeUndefined()
})

test('the ownership receipt records the base branch local merge verifies against', async () => {
  let receipt: Record<string, unknown> | undefined
  await prepareRepository(
    exec,
    root,
    { repository: 'repo', baseBranch: 'main', baseSource: 'local' },
    'owned',
    {},
    (ownership) => {
      receipt = ownership as unknown as Record<string, unknown>
    }
  )
  expect(receipt).toMatchObject({ branch: 'work/owned', baseBranch: 'main', baseSource: 'local' })
})

test('a setup that fails after creating the worktree removes the worktree and the branch it made', async () => {
  // The runtime has no bun: the step that identifies the new worktree fails after `git worktree add`.
  const withoutBun: RepositoryExec = (args, options) =>
    args[0] === 'bun' ? Promise.reject(new Error('Executable not found in $PATH: "bun"')) : exec(args, options)
  const receipts: unknown[] = []
  await expect(
    prepareRepository(withoutBun, root, { repository: 'repo', baseBranch: 'main' }, 'half-made', {}, (receipt) =>
      receipts.push(receipt)
    )
  ).rejects.toThrow('Executable not found')
  expect(receipts).toHaveLength(0)
  expect(await Bun.file(join(root, 'worktrees/half-made/README')).exists()).toBe(false)
  expect((await exec(['git', '-C', repo, 'worktree', 'list', '--porcelain'])).match(/^worktree /gm)).toHaveLength(1)
  expect((await exec(['git', '-C', repo, 'branch', '--list', 'work/half-made'])).trim()).toBe('')
})

test('a failed setup keeps a branch it did not create', async () => {
  await exec(['git', '-C', repo, 'branch', 'existing', 'main'])
  const withoutBun: RepositoryExec = (args, options) =>
    args[0] === 'bun' ? Promise.reject(new Error('Executable not found in $PATH: "bun"')) : exec(args, options)
  await expect(
    prepareRepository(
      withoutBun,
      root,
      { repository: 'repo', branch: 'existing', baseBranch: 'main' },
      'kept',
      {},
      () => {}
    )
  ).rejects.toThrow('Executable not found')
  expect((await exec(['git', '-C', repo, 'worktree', 'list', '--porcelain'])).match(/^worktree /gm)).toHaveLength(1)
  expect((await exec(['git', '-C', repo, 'branch', '--list', 'existing'])).trim()).toBe('existing')
})
