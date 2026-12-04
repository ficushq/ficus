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
  for (const token of [undefined, 'wrong-token']) {
    const f = privateGitHub(token)
    const error = await delivery.verifyWorktreeCleanupDelivery(privateInput, f.exec, f.registry).catch((e) => e)
    expect(error).toBeInstanceOf(delivery.WorktreeDeliveryUnprovenError)
    expect(error.message).toBe('Merged change request no longer proves this exact delivered head')
    expect(error.message).not.toContain('token')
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
