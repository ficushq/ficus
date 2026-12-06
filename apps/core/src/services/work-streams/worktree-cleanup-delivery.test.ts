import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import {
  CodeHostingRegistry,
  type CodeHostingAdapter,
  type RecoveryTarget,
} from '../integrations/code-hosting/registry'
import { githubCodeHostingAdapter } from '../integrations/github/code-hosting'
import * as resolveConnection from '../integrations/github/resolve-connection'
import * as delivery from './worktree-cleanup-delivery'
const head = 'a'.repeat(40)
const metadata = {
  git: { repository: '/workspace/repo', branch: 'feature', baseBranch: 'main', remote: 'origin' },
  codeHost: { integration: 'github', repository: 'example/repo', changeRequest: { number: 42 } },
}

function fixture(
  overrides: {
    merged?: boolean
    headSha?: string
    remoteHead?: string | null
    remote?: string
    contains?: boolean
    baseBranch?: string
    headBranch?: string
    branchHead?: string
  } = {}
) {
  const adapter: CodeHostingAdapter = {
    integration: 'github',
    validateRepository: () => true,
    changeRequest: async () => ({
      merged: overrides.merged ?? true,
      headSha: overrides.headSha ?? head,
      headBranch: overrides.headBranch ?? 'feature',
      baseBranch: overrides.baseBranch ?? 'main',
    }),
    changeRequestsByHead: async () => [],
    containsCommit: async () => overrides.contains ?? true,
    recoveryHead: async (_reference, _squadId, target) => {
      targets.push(target)
      return overrides.remoteHead === undefined ? head : overrides.remoteHead
    },
    subscriptions: () => [],
    deliveryOutputs: [],
  }
  const calls: string[][] = []
  const targets: RecoveryTarget[] = []
  const exec = async (args: string[]) => {
    calls.push(args)
    if (args.includes('get-url')) return overrides.remote ?? 'git@github.com:example/repo.git\n'
    if (args.includes('check-ref-format')) return ''
    if (args[0] === 'sh' && args[2]?.includes('rev-parse')) return `${overrides.branchHead ?? head}\n`
    throw new Error('Unexpected command')
  }
  return { registry: new CodeHostingRegistry([adapter]), exec, calls, targets }
}

test('merged squash delivery uses the exact recoverable PR head, not local ancestry', async () => {
  expect(delivery.verifyWorktreeCleanupDelivery).toBeDefined()
  const f = fixture()
  expect(
    await delivery.verifyWorktreeCleanupDelivery(
      { squadId: 'squad', metadata, mode: 'auto-merge', deliveredHead: head, repository: '/workspace/repo' },
      f.exec,
      f.registry
    )
  ).toBe(head)
  expect(f.targets).toEqual([{ changeRequest: 42 }])
  expect(f.calls.some((args) => args.includes('merge-base') || args.includes('ls-remote'))).toBe(false)
})

test('a delivery matched by name never reads the local branch', async () => {
  const f = fixture({ branchHead: 'b'.repeat(40) })
  expect(
    await delivery.verifyWorktreeCleanupDelivery(
      { squadId: 'squad', metadata, mode: 'reviewed-merge', deliveredHead: head, repository: '/workspace/repo' },
      f.exec,
      f.registry
    )
  ).toBe(head)
  expect(f.calls.every((args) => args.includes('get-url'))).toBe(true)
})

describe('a delivery pull request finish matched by commit', () => {
  const key = 'github:example/repo:pull_request:42'
  const record = {
    state: 'merged',
    at: '2026-12-03T00:00:00.000Z',
    headSha: head,
    matchedBy: 'commit',
    headBranch: 'renamed',
  }
  const matched = (entry: Record<string, unknown> = record) => ({
    ...metadata,
    delivery: { pullRequests: { [key]: entry } },
  })
  const verify = (entry: Record<string, unknown> | null, f: ReturnType<typeof fixture>) =>
    delivery.verifyWorktreeCleanupDelivery(
      {
        squadId: 'squad',
        metadata: entry ? matched(entry) : metadata,
        mode: 'auto-merge',
        deliveredHead: head,
        repository: '/workspace/repo',
      },
      f.exec,
      f.registry
    )

  test('is proven when the recorded match and the stream branch still name the delivered head', async () => {
    const f = fixture({ headBranch: 'renamed' })
    expect(await verify(record, f)).toBe(head)
    expect(f.targets).toEqual([{ changeRequest: 42 }])
    expect(f.calls).toContainEqual(['git', '-C', '/workspace/repo', 'check-ref-format', 'refs/heads/feature'])
    expect(f.calls.some((args) => args[0] === 'sh' && args.at(-1) === 'feature')).toBe(true)
  })

  test('retains the worktree when the stream branch moved after delivery', async () => {
    const f = fixture({ headBranch: 'renamed', branchHead: 'b'.repeat(40) })
    await expect(verify(record, f)).rejects.toThrow('The stream branch has moved since its commit-matched delivery')
    const missing = fixture({ headBranch: 'renamed', branchHead: 'missing' })
    await expect(verify(record, missing)).rejects.toThrow('The stream branch has moved')
  })

  for (const [name, entry] of [
    ['no recorded match', null],
    ['a match recorded by name', { ...record, matchedBy: undefined }],
    ['a match recorded for an earlier head', { ...record, headSha: 'b'.repeat(40) }],
    ['a match recorded for another head branch', { ...record, headBranch: 'other' }],
    ['a match whose recorded state is not merged', { ...record, state: 'open' }],
  ] as const) {
    test(`retains the worktree with ${name}`, async () => {
      const f = fixture({ headBranch: 'renamed' })
      const error = await verify(entry, f).catch((e) => e)
      expect(error).toBeInstanceOf(delivery.WorktreeDeliveryUnprovenError)
      expect(error.message).toContain('no commit match was recorded for this exact head')
      // The branch is never read without a recorded match.
      expect(f.calls.every((args) => args.includes('get-url'))).toBe(true)
    })
  }

  test('reads the stream branch head with real git', async () => {
    const { mkdtemp, realpath, rm, writeFile } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'ficus-cleanup-commit-')))
    const run = async (args: string[]) => {
      const child = Bun.spawn(args, {
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      })
      const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
      if (code !== 0) throw new Error(`failed: ${args.join(' ')}`)
      return out
    }
    const git = (...args: string[]) =>
      run(['git', '-C', dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args]).then((out) => out.trim())
    try {
      await run(['git', 'init', '-q', '-b', 'feature', dir])
      await git('remote', 'add', 'origin', 'git@github.com:example/repo.git')
      await writeFile(join(dir, 'a'), 'a\n')
      await git('add', 'a')
      await git('commit', '-qm', 'a')
      const delivered = await git('rev-parse', 'HEAD')
      const f = fixture({ headBranch: 'renamed', headSha: delivered, remoteHead: delivered })
      const input = {
        squadId: 'squad',
        metadata: { ...matched({ ...record, headSha: delivered }), git: { ...metadata.git, repository: dir } },
        mode: 'auto-merge',
        deliveredHead: delivered,
        repository: dir,
      }
      expect(await delivery.verifyWorktreeCleanupDelivery(input, run, f.registry)).toBe(delivered)
      await writeFile(join(dir, 'b'), 'b\n')
      await git('add', 'b')
      await git('commit', '-qm', 'b')
      await expect(delivery.verifyWorktreeCleanupDelivery(input, run, f.registry)).rejects.toThrow(
        'The stream branch has moved since its commit-matched delivery'
      )
      await git('checkout', '-q', '--detach')
      await git('branch', '-qD', 'feature')
      await expect(delivery.verifyWorktreeCleanupDelivery(input, run, f.registry)).rejects.toThrow(
        'The stream branch has moved since its commit-matched delivery'
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

for (const defect of [
  'unmerged',
  'changed-head',
  'unrecoverable',
  'unavailable-recovery-ref',
  'wrong-remote',
  'missing-delivered-head',
  'wrong-base',
  'wrong-branch',
] as const) {
  test(`retains worktree when delivery is ${defect}`, async () => {
    expect(delivery.verifyWorktreeCleanupDelivery).toBeDefined()
    const f = fixture({
      merged: defect !== 'unmerged',
      baseBranch: defect === 'wrong-base' ? 'other' : 'main',
      headBranch: defect === 'wrong-branch' ? 'other' : 'feature',
      headSha: defect === 'changed-head' ? 'b'.repeat(40) : head,
      remoteHead: defect === 'unrecoverable' ? 'b'.repeat(40) : defect === 'unavailable-recovery-ref' ? null : head,
      remote: defect === 'wrong-remote' ? 'git@github.com:other/repo.git' : undefined,
    })
    await expect(
      delivery.verifyWorktreeCleanupDelivery(
        {
          squadId: 'squad',
          metadata,
          mode: 'reviewed-merge',
          deliveredHead: defect === 'missing-delivered-head' ? null : head,
          repository: '/workspace/repo',
        },
        f.exec,
        f.registry
      )
    ).rejects.toBeInstanceOf(delivery.WorktreeDeliveryUnprovenError)
  })
}

test('direct merge requires both live containment and remote base availability', async () => {
  expect(delivery.verifyWorktreeCleanupDelivery).toBeDefined()
  const f = fixture()
  expect(
    await delivery.verifyWorktreeCleanupDelivery(
      { squadId: 'squad', metadata, mode: 'direct-merge', deliveredHead: head, repository: '/workspace/repo' },
      f.exec,
      f.registry
    )
  ).toBe(head)
  expect(f.targets).toEqual([{ branch: 'main' }])
  const missing = fixture({ contains: false })
  await expect(
    delivery.verifyWorktreeCleanupDelivery(
      { squadId: 'squad', metadata, mode: 'direct-merge', deliveredHead: head, repository: '/workspace/repo' },
      missing.exec,
      missing.registry
    )
  ).rejects.toThrow()
})

const spies: Array<{ mockRestore(): void }> = []
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
})

/** A private repository: every API read 404s unless it carries the squad connection's token. */
function privateGitHub(token: string | undefined) {
  spies.push(
    spyOn(resolveConnection, 'resolveGitHubConnection').mockResolvedValue(
      (token ? { credential: { accessToken: token } } : undefined) as any
    )
  )
  const urls: string[] = []
  spies.push(
    spyOn(globalThis, 'fetch').mockImplementation((async (input: URL, init: RequestInit) => {
      const url = String(input)
      urls.push(url)
      if (new Headers(init.headers).get('authorization') !== 'Bearer private-token')
        return new Response('not found', { status: 404 })
      if (url === 'https://api.github.com/repos/example/repo/pulls/42')
        return Response.json({ merged: true, head: { ref: 'feature', sha: head }, base: { ref: 'main' } })
      if (url === 'https://api.github.com/repos/example/repo/git/ref/pull/42/head')
        return Response.json({ ref: 'refs/pull/42/head', object: { sha: head, type: 'commit' } })
      return new Response('not found', { status: 404 })
    }) as any)
  )
  const calls: string[][] = []
  const exec = async (args: string[]) => {
    calls.push(args)
    if (args.includes('get-url')) return 'https://github.com/example/repo.git\n'
    throw new Error('Unexpected command')
  }
  return { exec, calls, urls, registry: new CodeHostingRegistry([githubCodeHostingAdapter]) }
}

const privateInput = {
  squadId: 'squad',
  metadata,
  mode: 'reviewed-merge',
  deliveredHead: head,
  repository: '/workspace/repo',
}

test('a private repository is proven through the squad connection, never a git credential', async () => {
  const f = privateGitHub('private-token')
  expect(await delivery.verifyWorktreeCleanupDelivery(privateInput, f.exec, f.registry)).toBe(head)
  expect(f.urls).toContain('https://api.github.com/repos/example/repo/git/ref/pull/42/head')
  // Local git only reads remote identity; no network git call and no token in any argv.
  expect(f.calls.every((args) => args.includes('get-url'))).toBe(true)
  expect(JSON.stringify(f.calls)).not.toContain('private-token')
})

test('a private repository fails closed with a sanitized reason when the connection cannot read it', async () => {
  for (const [token, reason] of [
    [undefined, 'Change request 42 could not be read: the code host did not answer (no_token)'],
    [
      'wrong-token',
      "Merged change request no longer proves this exact delivered head: change request 42 was not found or the squad's connection cannot read it",
    ],
  ] as const) {
    const f = privateGitHub(token)
    const error = await delivery.verifyWorktreeCleanupDelivery(privateInput, f.exec, f.registry).catch((e) => e)
    expect(error).toBeInstanceOf(delivery.WorktreeDeliveryUnprovenError)
    expect(error.message).toBe(reason)
    expect(error.message).not.toContain('private-token')
    expect(error.message).not.toContain('wrong-token')
    for (const spy of spies.splice(0)) spy.mockRestore()
  }
})

test('the GitHub recovery head requires the exact ref, a commit object and a full sha', async () => {
  const reference = { integration: 'github', repository: 'example/repo' }
  const answer = (body: unknown) => {
    for (const spy of spies.splice(0)) spy.mockRestore()
    spies.push(
      spyOn(resolveConnection, 'resolveGitHubConnection').mockResolvedValue({
        credential: { accessToken: 'private-token' },
      } as any)
    )
    const urls: string[] = []
    spies.push(
      spyOn(globalThis, 'fetch').mockImplementation((async (input: URL) => {
        urls.push(String(input))
        return Response.json(body)
      }) as any)
    )
    return urls
  }
  let urls = answer({ ref: 'refs/heads/release/v1', object: { sha: head, type: 'commit' } })
  expect(await githubCodeHostingAdapter.recoveryHead(reference, 'squad', { branch: 'release/v1' })).toBe(head)
  expect(urls).toEqual(['https://api.github.com/repos/example/repo/git/ref/heads/release/v1'])
  for (const body of [
    { ref: 'refs/heads/main-other', object: { sha: head, type: 'commit' } },
    { ref: 'refs/heads/main', object: { sha: head, type: 'tag' } },
    { ref: 'refs/heads/main', object: { sha: 'abc', type: 'commit' } },
    [{ ref: 'refs/heads/main', object: { sha: head, type: 'commit' } }],
  ]) {
    answer(body)
    expect(await githubCodeHostingAdapter.recoveryHead(reference, 'squad', { branch: 'main' })).toBeNull()
  }
  for (const target of [{ branch: '../main' }, { branch: 'a b' }, { branch: '' }, { changeRequest: 0 }]) {
    urls = answer({ ref: 'refs/heads/main', object: { sha: head, type: 'commit' } })
    expect(await githubCodeHostingAdapter.recoveryHead(reference, 'squad', target)).toBeNull()
    expect(urls).toEqual([])
  }
})

test('local merge is proven by local containment in the base branch, with no code host', async () => {
  const { mkdtemp, realpath, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'ficus-cleanup-local-')))
  const run = async (args: string[]) => {
    const child = Bun.spawn(args, {
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    })
    const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
    if (code !== 0) throw new Error(`failed: ${args.join(' ')}`)
    return out
  }
  const git = (...args: string[]) =>
    run(['git', '-C', dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args]).then((out) => out.trim())
  try {
    await run(['git', 'init', '-q', '-b', 'main', dir])
    await writeFile(join(dir, 'a'), 'a\n')
    await git('add', 'a')
    await git('commit', '-qm', 'a')
    await git('checkout', '-q', '-b', 'feature')
    await writeFile(join(dir, 'b'), 'b\n')
    await git('add', 'b')
    await git('commit', '-qm', 'b')
    const delivered = await git('rev-parse', 'HEAD')
    await git('checkout', '-q', 'main')
    // A registry with no adapters: nothing may consult a code host.
    const registry = new CodeHostingRegistry([])
    const local = { git: { repository: dir, branch: 'feature', baseBranch: 'main' } }
    const input = { squadId: 'squad', metadata: local, mode: 'local-merge', deliveredHead: delivered, repository: dir }
    await expect(delivery.verifyWorktreeCleanupDelivery(input, run, registry)).rejects.toThrow(
      'Local base branch does not contain the delivered commit'
    )
    // The receipt's base wins over metadata that points the base at the stream's own branch.
    const edited = { ...input, metadata: { git: { ...local.git, baseBranch: 'feature' } } }
    await expect(delivery.verifyWorktreeCleanupDelivery(edited, run, registry)).rejects.toThrow("stream's own branch")
    await expect(
      delivery.verifyWorktreeCleanupDelivery({ ...edited, baseBranch: 'main' }, run, registry)
    ).rejects.toThrow('Local base branch does not contain the delivered commit')
    await git('merge', '-q', '--no-edit', 'feature')
    expect(await delivery.verifyWorktreeCleanupDelivery(input, run, registry)).toBe(delivered)
    // A finished stream of a flow that selected local-merge (now auto-merge), in a repository whose
    // GitHub remote setup recorded as codeHost, with no delivery pull request: verified locally.
    const codeHost = { integration: 'github', repository: 'example/repo' }
    for (const streamMetadata of [
      {
        ...local,
        codeHost,
        completion: {
          mode: 'auto-merge',
          merge: { method: 'local', reason: 'flow-selected-local-merge', resolvedAt: '' },
        },
      },
      { ...local, codeHost, completion: { mode: 'auto-merge' }, delivery: { localMerge: { commit: delivered } } },
    ]) {
      const mode = delivery.cleanupDeliveryMode({ completionMode: 'auto-merge', metadata: streamMetadata })
      expect(mode).toBe('local-merge')
      expect(
        await delivery.verifyWorktreeCleanupDelivery({ ...input, metadata: streamMetadata, mode }, run, registry)
      ).toBe(delivered)
    }
    // A pull request stream is still verified through its code host.
    expect(
      delivery.cleanupDeliveryMode({
        completionMode: 'auto-merge',
        metadata: { ...local, codeHost: { ...codeHost, changeRequest: { number: 4 } } },
      })
    ).toBe('auto-merge')
    expect(await delivery.verifyWorktreeCleanupDelivery({ ...edited, baseBranch: 'main' }, run, registry)).toBe(
      delivered
    )
    // Any doubt retains: a vanished base, or incomplete bindings.
    await expect(
      delivery.verifyWorktreeCleanupDelivery(
        { ...input, metadata: { git: { ...local.git, baseBranch: 'gone' } } },
        run,
        registry
      )
    ).rejects.toThrow('Local base branch no longer exists')
    await expect(
      delivery.verifyWorktreeCleanupDelivery({ ...input, metadata: { git: { repository: dir } } }, run, registry)
    ).rejects.toThrow('Delivery branch bindings are incomplete')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/**
 * GitHub as it answered for two merged deliveries whose head branches were deleted after merge:
 * the single pull request read and the hidden refs/pull/<n>/head ref both still name the exact
 * delivered head, while the branch ref is gone. `overrides` replaces one route's answer.
 */
function mergedGitHub(
  pr: { repository: string; number: number; branch: string; head: string },
  overrides: Record<string, () => Response> = {},
  token: string | null = 'squad-token'
) {
  spies.push(
    spyOn(resolveConnection, 'resolveGitHubConnection').mockResolvedValue(
      (token ? { credential: { accessToken: token } } : undefined) as any
    )
  )
  const api = `https://api.github.com/repos/${pr.repository}`
  const routes: Record<string, () => Response> = {
    [`${api}/pulls/${pr.number}`]: () =>
      Response.json({
        number: pr.number,
        state: 'closed',
        merged: true,
        merge_commit_sha: 'f'.repeat(40),
        head: { ref: pr.branch, sha: pr.head, repo: { full_name: pr.repository } },
        base: { ref: 'main', sha: 'e'.repeat(40) },
      }),
    [`${api}/git/ref/pull/${pr.number}/head`]: () =>
      Response.json({ ref: `refs/pull/${pr.number}/head`, object: { sha: pr.head, type: 'commit' } }),
    [`${api}/git/ref/heads/${pr.branch}`]: () => Response.json({ message: 'Not Found' }, { status: 404 }),
    ...overrides,
  }
  const urls: string[] = []
  spies.push(
    spyOn(globalThis, 'fetch').mockImplementation((async (input: URL) => {
      const url = String(input)
      urls.push(url)
      return (routes[url] ?? (() => Response.json({ message: 'Not Found' }, { status: 404 })))()
    }) as any)
  )
  const exec = async (args: string[]) => {
    if (args.includes('get-url')) return `https://github.com/${pr.repository}.git\n`
    throw new Error('Unexpected command')
  }
  const input = {
    squadId: 'squad',
    mode: 'auto-merge',
    deliveredHead: pr.head,
    repository: '/workspace/repo',
    metadata: {
      git: { repository: '/workspace/repo', branch: pr.branch, baseBranch: 'main', remote: 'origin' },
      codeHost: { integration: 'github', repository: pr.repository, changeRequest: { number: pr.number } },
      delivery: {
        pullRequests: {
          [`github:${pr.repository}:pull_request:${pr.number}`]: { state: 'merged', headSha: pr.head },
        },
      },
    },
  }
  const verify = () =>
    delivery.verifyWorktreeCleanupDelivery(input, exec, new CodeHostingRegistry([githubCodeHostingAdapter]))
  return { urls, verify, api }
}

const mobile = {
  repository: 'ficushq/ficus-mobile',
  number: 235,
  branch: 'work/913239eb-279a-4c61-9991-af70e0767f3a',
  head: '2d62e2d4e9ee0306f5defaf32863208e9d4cc111',
}
const core = {
  repository: 'ficushq/ficus',
  number: 1187,
  branch: 'work/01c1806b-9f64-4622-ae78-c84c442deead',
  head: 'df8fe7c4e6881d0468a378b2a953b5c09dc81775',
}
const unavailable =
  (status: number, headers: Record<string, string> = {}) =>
  () =>
    new Response('{"message":"unavailable"}', { status, headers })

describe('a merged delivery whose head branch was deleted after merge', () => {
  for (const pr of [mobile, core])
    test(`is proven through the pull request and its pull ref (${pr.repository} pull request ${pr.number})`, async () => {
      const f = mergedGitHub(pr)
      expect(await f.verify()).toBe(pr.head)
      expect(f.urls).toEqual([`${f.api}/pulls/${pr.number}`, `${f.api}/git/ref/pull/${pr.number}/head`])
    })

  test('a pull request read GitHub could not answer refuses as unavailable, not as a disproven head', async () => {
    for (const [answer, code] of [
      [unavailable(502), 'http_502'],
      [unavailable(403, { 'x-ratelimit-remaining': '0' }), 'http_403'],
      [unavailable(401), 'http_401'],
    ] as const) {
      for (const spy of spies.splice(0)) spy.mockRestore()
      const f = mergedGitHub(mobile, { [`https://api.github.com/repos/ficushq/ficus-mobile/pulls/235`]: answer })
      const error = await f.verify().catch((e) => e)
      expect(error).toBeInstanceOf(delivery.WorktreeDeliveryUnprovenError)
      expect(error.message).toBe(`Change request 235 could not be read: the code host did not answer (${code})`)
    }
  })

  test('a pull ref read GitHub could not answer names the ref and the failure', async () => {
    const f = mergedGitHub(core, {
      'https://api.github.com/repos/ficushq/ficus/git/ref/pull/1187/head': unavailable(503),
    })
    const error = await f.verify().catch((e) => e)
    expect(error).toBeInstanceOf(delivery.WorktreeDeliveryUnprovenError)
    expect(error.message).toBe(
      'Exact remote recovery reference (the head ref of change request 1187) could not be read: the code host did not answer (http_503)'
    )
  })

  test('no usable squad credential refuses with that reason and never a token', async () => {
    const f = mergedGitHub(core, {}, null)
    const error = await f.verify().catch((e) => e)
    expect(error.message).toBe('Change request 1187 could not be read: the code host did not answer (no_token)')
    expect(f.urls).toEqual([])
  })
})

describe('GitHub that does not prove the exact delivered head still retains the worktree', () => {
  const other = '0123456789ab'.padEnd(40, 'c')
  const pull = (body: Record<string, unknown>) => () =>
    Response.json({
      state: 'closed',
      merged: true,
      head: { ref: core.branch, sha: core.head },
      base: { ref: 'main' },
      ...body,
    })
  const cases: Array<[string, Record<string, () => Response>, string]> = [
    [
      'the pull request head moved',
      { 'https://api.github.com/repos/ficushq/ficus/pulls/1187': pull({ head: { ref: core.branch, sha: other } }) },
      'Merged change request no longer proves this exact delivered head: change request 1187 reports merged true, head 0123456789ab, base "main"; cleanup expects merged true, head df8fe7c4e688, base "main"',
    ],
    [
      'the pull request was closed unmerged against another base',
      { 'https://api.github.com/repos/ficushq/ficus/pulls/1187': pull({ merged: false, base: { ref: 'release' } }) },
      'Merged change request no longer proves this exact delivered head: change request 1187 reports merged false, head df8fe7c4e688, base "release"; cleanup expects merged true, head df8fe7c4e688, base "main"',
    ],
    [
      'the pull request is gone or unreadable',
      { 'https://api.github.com/repos/ficushq/ficus/pulls/1187': unavailable(404) },
      "Merged change request no longer proves this exact delivered head: change request 1187 was not found or the squad's connection cannot read it",
    ],
    [
      'the pull ref is missing',
      { 'https://api.github.com/repos/ficushq/ficus/git/ref/pull/1187/head': unavailable(404) },
      'Exact remote recovery reference is unavailable: the code host reports no commit at the head ref of change request 1187',
    ],
    [
      'the pull ref names another commit',
      {
        'https://api.github.com/repos/ficushq/ficus/git/ref/pull/1187/head': () =>
          Response.json({ ref: 'refs/pull/1187/head', object: { sha: other, type: 'commit' } }),
      },
      'Remote recovery head differs from delivered head: the head ref of change request 1187 is at 0123456789ab, delivered df8fe7c4e688',
    ],
  ]
  for (const [name, overrides, reason] of cases)
    test(`when ${name}`, async () => {
      const error = await mergedGitHub(core, overrides)
        .verify()
        .catch((e) => e)
      expect(error).toBeInstanceOf(delivery.WorktreeDeliveryUnprovenError)
      expect(error.message).toBe(reason)
    })
})
