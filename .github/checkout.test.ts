/**
 * What CI downloads from git, and what happens when a download stalls.
 *
 * On 25 December 2026 two full-history checkouts hung until the job limit and turned the run red.
 * Jobs now take one commit, the changed-path gates fetch the history their diff needs, and a
 * stalled transfer fails early enough to be tried again (docs/wiki/ci-cd.md).
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { changedPaths } from './macos-ci-gate'

const root = mkdtempSync(join(tmpdir(), 'ficus-checkout-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
}
function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(['git', ...args], { cwd, env: gitEnv, stdout: 'pipe', stderr: 'pipe' })
  if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
  return result.stdout.toString().trim()
}

describe('changed paths from a one-commit checkout', () => {
  const upstream = join(root, 'upstream')
  mkdirSync(upstream)
  git(upstream, 'init', '--quiet', '-b', 'main')
  // GitHub allows both; a local upstream has to be told.
  git(upstream, 'config', 'uploadpack.allowFilter', 'true')
  git(upstream, 'config', 'uploadpack.allowAnySHA1InWant', 'true')

  const commit = (...files: string[]) => {
    for (const file of files) {
      mkdirSync(dirname(join(upstream, file)), { recursive: true })
      writeFileSync(join(upstream, file), `${file} ${Math.random()}\n`)
    }
    git(upstream, 'add', '-A')
    git(upstream, 'commit', '--quiet', '-m', files.join(' ') || 'change')
    return git(upstream, 'rev-parse', 'HEAD')
  }
  const merge = (branch: string) => {
    git(upstream, 'merge', '--quiet', '--no-ff', '--no-edit', branch)
    return git(upstream, 'rev-parse', 'HEAD')
  }
  /** The commit GitHub checks out for a pull request: its head merged into its base. */
  const pullRequestMerge = (base: string, head: string) => {
    git(upstream, 'checkout', '--quiet', '--detach', base)
    const merged = merge(head)
    git(upstream, 'checkout', '--quiet', 'main')
    return merged
  }

  // Every history below holds one file version that no checked-out commit has.
  commit('rewritten.txt')
  const superseded = git(upstream, 'rev-parse', 'HEAD:rewritten.txt')
  const first = commit('rewritten.txt', 'shared.txt', 'old/moved.txt')
  // A long branch that moves a file and takes main in half way.
  git(upstream, 'checkout', '--quiet', '-b', 'long')
  for (let index = 0; index < 60; index++) commit(`long/${index % 7}.txt`)
  git(upstream, 'checkout', '--quiet', 'main')
  const pushBase = commit('main/1.txt')
  git(upstream, 'checkout', '--quiet', 'long')
  merge('main')
  mkdirSync(join(upstream, 'new'))
  git(upstream, 'mv', 'old/moved.txt', 'new/moved.txt')
  const longHead = commit('shared.txt')
  // A plain branch from the first commit, never updated.
  git(upstream, 'checkout', '--quiet', '-b', 'stale', first)
  const staleHead = commit('stale/only.txt')
  // Two branches that merged each other, so their diff has two merge bases.
  git(upstream, 'checkout', '--quiet', '-b', 'left', first)
  const left = commit('left/1.txt')
  git(upstream, 'checkout', '--quiet', '-b', 'right', first)
  const right = commit('right/1.txt')
  merge(left)
  const rightHead = commit('right/2.txt')
  git(upstream, 'checkout', '--quiet', 'left')
  merge(right)
  const leftHead = commit('left/2.txt')
  // Main moves on after every branch point, once by a merge.
  git(upstream, 'checkout', '--quiet', 'main')
  commit('main/2.txt')
  merge('stale')
  const mainHead = commit('main/3.txt')

  let clones = 0
  function clone(sha: string, ...what: string[]): string {
    const path = join(root, `clone-${++clones}`)
    mkdirSync(path)
    git(path, 'init', '--quiet')
    git(path, 'remote', 'add', 'origin', `file://${upstream}`)
    git(path, 'fetch', '--quiet', '--no-tags', 'origin', ...what, sha)
    git(path, 'checkout', '--quiet', '--detach', sha)
    return path
  }
  /** As actions/checkout leaves it with its defaults: the tested commit alone. */
  const checkout = (sha: string) => clone(sha, '--depth=1')
  /** As it left it with `fetch-depth: 0`. */
  const fullClone = (sha: string) => clone(sha, '+refs/heads/*:refs/remotes/origin/*')

  test.each([
    ['a long pull request that merged main', '...', mainHead, longHead, 'new/moved.txt', 'main/1.txt'],
    ['a pull request behind main', '...', mainHead, leftHead, 'left/2.txt', 'main/3.txt'],
    ['a pull request with two merge bases', '...', rightHead, leftHead, 'left/2.txt', 'right/2.txt'],
    ['a push of several commits and a merge', '..', pushBase, mainHead, 'stale/only.txt', 'main/1.txt'],
    ['a merge group', '..', pushBase, mainHead, 'main/3.txt', 'long/1.txt'],
  ] as const)('%s: same paths as a full clone', async (_name, separator, base, head, included, excluded) => {
    const tested = separator === '...' ? pullRequestMerge(base, head) : head
    const shallow = checkout(tested)
    expect(git(shallow, 'rev-list', '--count', 'HEAD')).toBe('1')
    const full = fullClone(tested)
    const expected = git(full, 'diff', '--name-only', '--no-renames', `${base}${separator}${head}`).split('\n')

    const paths = await changedPaths({ mode: 'diff', base, head, separator }, shallow)
    expect(paths).toEqual(expected)
    expect(paths).toContain(included)
    expect(paths).not.toContain(excluded)
    // Old file contents were neither fetched up front nor picked up while comparing.
    const objects = git(shallow, 'rev-list', '--objects', '--missing=print', head).split('\n')
    expect(objects).toContain(`?${superseded}`)
  })

  test('both sides of a move count', async () => {
    const paths = await changedPaths(
      { mode: 'diff', base: mainHead, head: longHead, separator: '...' },
      checkout(longHead)
    )
    expect(paths).toContain('old/moved.txt')
    expect(paths).toContain('new/moved.txt')
  })

  test('a full clone is compared as it is, without its remote', async () => {
    const full = fullClone(mainHead)
    git(full, 'remote', 'set-url', 'origin', 'file:///nowhere')
    expect(await changedPaths({ mode: 'diff', base: mainHead, head: staleHead, separator: '...' }, full)).toEqual([])
  })

  test('history that cannot be fetched is an error, so the gates run everything', async () => {
    const shallow = checkout(mainHead)
    git(shallow, 'remote', 'set-url', 'origin', `file://${join(root, 'nowhere')}`)
    process.env.FETCH_RETRY_DELAY_SECONDS = '0'
    try {
      const range = { mode: 'diff', base: pushBase, head: mainHead, separator: '..' } as const
      await expect(changedPaths(range, shallow)).rejects.toThrow('fetch-with-retry.sh')
    } finally {
      delete process.env.FETCH_RETRY_DELAY_SECONDS
    }
  })
})

describe('a stalled download', () => {
  const script = join(import.meta.dir, 'fetch-with-retry.sh')

  test('is given up on and fetched again', async () => {
    const source = join(root, 'served')
    mkdirSync(source)
    git(source, 'init', '--quiet', '-b', 'main')
    writeFileSync(join(source, 'file.txt'), 'content\n')
    git(source, 'add', '-A')
    git(source, 'commit', '--quiet', '-m', 'only')
    git(source, 'update-server-info')

    let stalled = 0
    // Plain files over HTTP are enough for git to fetch from. The first request never gets an answer.
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      idleTimeout: 0,
      fetch: async (request) => {
        if (stalled++ === 0) return new Promise<Response>(() => {})
        const file = Bun.file(join(source, '.git', new URL(request.url).pathname))
        return (await file.exists()) ? new Response(file) : new Response(null, { status: 404 })
      },
    })
    try {
      const target = join(root, 'target')
      mkdirSync(target)
      git(target, 'init', '--quiet')
      const child = Bun.spawn(['bash', script, '--quiet', `http://127.0.0.1:${server.port}/`, 'main'], {
        cwd: target,
        env: {
          ...gitEnv,
          no_proxy: '127.0.0.1',
          GIT_HTTP_LOW_SPEED_LIMIT: '1000',
          GIT_HTTP_LOW_SPEED_TIME: '1',
          FETCH_RETRY_DELAY_SECONDS: '0',
        },
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 20_000,
      })
      const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited])
      expect(stderr).toContain('attempt 1 of 3')
      expect(stderr).not.toContain('attempt 2 of 3')
      expect(exitCode).toBe(0)
      expect(git(target, 'show', 'FETCH_HEAD:file.txt')).toBe('content')
    } finally {
      await server.stop(true)
    }
  }, 30_000)

  test('fails after three attempts, with the status git gave', () => {
    const bin = join(root, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'git'), `#!/bin/sh\necho "$@" >>"${bin}/calls"\nexit 128\n`)
    chmodSync(join(bin, 'git'), 0o755)
    const result = Bun.spawnSync(['bash', script, '--depth=1', 'origin', 'a b'], {
      env: { PATH: `${bin}:${process.env.PATH}`, FETCH_RETRY_DELAY_SECONDS: '0' },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(result.exitCode).toBe(128)
    expect(readFileSync(join(bin, 'calls'), 'utf8')).toBe('fetch --depth=1 origin a b\n'.repeat(3))
  })
})

describe('workflows', () => {
  interface Step {
    uses?: string
    run?: string
    with?: Record<string, unknown>
  }
  interface Workflow {
    env?: Record<string, string>
    jobs: Record<string, { steps?: Step[] }>
  }
  const directory = join(import.meta.dir, 'workflows')
  const workflows = readdirSync(directory)
    .filter((file) => /\.ya?ml$/.test(file))
    .map((file) => ({ file, workflow: Bun.YAML.parse(readFileSync(join(directory, file), 'utf8')) as Workflow }))
  const steps = workflows.flatMap(({ file, workflow }) =>
    Object.entries(workflow.jobs).flatMap(([job, { steps = [] }]) => steps.map((step) => ({ file, job, step })))
  )
  const checkouts = steps.filter(({ step }) => step.uses?.startsWith('actions/checkout@'))

  test('every workflow that checks out gives up on a stalled transfer', () => {
    const files = new Set(checkouts.map(({ file }) => file))
    expect(files.size).toBeGreaterThan(5)
    for (const { file, workflow } of workflows.filter(({ file }) => files.has(file))) {
      expect({ file, env: workflow.env }).toMatchObject({
        file,
        env: { GIT_HTTP_LOW_SPEED_LIMIT: '1000', GIT_HTTP_LOW_SPEED_TIME: '30' },
      })
    }
  })

  test('only local-setup, which updates a real clone, downloads every branch and commit', () => {
    const full = checkouts.filter(({ step }) => step.with?.['fetch-depth'] === 0)
    expect(full.map(({ file, job }) => `${file} ${job}`)).toEqual(['ci.yml local-setup'])
  })

  test('no checkout uses a filter: git would download the files outside the fetch that is retried', () => {
    expect(checkouts.filter(({ step }) => step.with?.filter || step.with?.['sparse-checkout'])).toEqual([])
  })

  test('steps fetch through the retrying script', () => {
    expect(steps.filter(({ step }) => /^\s*git fetch\b/m.test(step.run ?? ''))).toEqual([])
    expect(steps.filter(({ step }) => step.run?.includes('.github/fetch-with-retry.sh')).length).toBeGreaterThan(0)
  })
})
