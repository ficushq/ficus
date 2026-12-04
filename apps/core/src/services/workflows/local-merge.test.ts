import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RepositoryExec } from '../work-streams/repository-setup'
import {
  completionMetadata,
  LocalMergeUnprovenError,
  repositoryHasPossibleGitHubRemote,
  resolveLocalMerge,
  resolveSetupLocalMerge,
  verifyLocalMerge,
} from './local-merge'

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
const git = (...args: string[]) =>
  exec(['git', '-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args]).then((out) =>
    out.trim()
  )
async function commit(file: string, content: string) {
  await writeFile(join(repo, file), content)
  await git('add', file)
  await git('commit', '-qm', file)
  return git('rev-parse', 'HEAD')
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ficus-local-merge-')))
  repo = join(root, 'repo')
  await mkdir(repo)
  await exec(['git', 'init', '-q', '-b', 'main', repo])
  await commit('README', 'base\n')
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

test('a merged branch is proven with local git and reports the delivered head', async () => {
  await git('checkout', '-q', '-b', 'work/s')
  const head = await commit('feature', 'one\n')
  await git('checkout', '-q', 'main')
  await git('merge', '-q', '--no-ff', '--no-edit', 'work/s')
  const proof = await verifyLocalMerge(exec, {
    workspace: root,
    repository: repo,
    baseBranch: 'main',
    commit: head,
    branch: 'work/s',
  })
  expect(proof).toEqual({ commit: head, deliveredHead: head, baseHead: await git('rev-parse', 'main') })
  // Without a recorded commit the branch head proves delivery on its own.
  expect(
    (await verifyLocalMerge(exec, { workspace: root, repository: repo, baseBranch: 'main', branch: 'work/s' })).commit
  ).toBe(head)
})

test('unmerged work is refused with a clear reason', async () => {
  await git('checkout', '-q', '-b', 'work/s')
  const head = await commit('feature', 'one\n')
  await git('checkout', '-q', 'main')
  const input = { workspace: root, repository: repo, baseBranch: 'main', commit: head, branch: 'work/s' }
  await expect(verifyLocalMerge(exec, input)).rejects.toThrow(
    `The deliverable commit ${head} is not contained in local base branch 'main'`
  )
  // A merged commit with later, unmerged branch commits is not delivered either.
  await git('merge', '-q', '--no-edit', 'work/s')
  await git('checkout', '-q', 'work/s')
  await commit('later', 'two\n')
  await git('checkout', '-q', 'main')
  await expect(verifyLocalMerge(exec, input)).rejects.toThrow("Branch 'work/s' has commits")
})

test('missing bases, unknown commits and paths outside the workspace are refused, never guessed', async () => {
  const head = await git('rev-parse', 'HEAD')
  await expect(
    verifyLocalMerge(exec, { workspace: root, repository: repo, baseBranch: 'nope', commit: head })
  ).rejects.toThrow("Local base branch 'nope' does not exist")
  await expect(
    verifyLocalMerge(exec, { workspace: root, repository: repo, baseBranch: 'main', commit: 'a'.repeat(40) })
  ).rejects.toThrow('is not available')
  await expect(
    verifyLocalMerge(exec, { workspace: root, repository: repo, baseBranch: 'main', commit: 'abc' })
  ).rejects.toThrow('full 40-character')
  await expect(
    verifyLocalMerge(exec, { workspace: join(root, 'repo'), repository: root, baseBranch: 'main', commit: head })
  ).rejects.toBeInstanceOf(LocalMergeUnprovenError)
})

const deps = (hasGitHub: boolean | Error) => ({
  hasGitHubAccount: async () => {
    if (hasGitHub instanceof Error) throw hasGitHub
    return hasGitHub
  },
})
const now = new Date('2026-12-02T00:00:00Z')
const resolve = (
  mode: Parameters<typeof resolveLocalMerge>[1],
  metadata: unknown,
  hasGitHub: boolean | Error,
  setupFoundNoCodeHostRemote?: boolean
) => resolveLocalMerge('s', mode, metadata, { setupFoundNoCodeHostRemote }, deps(hasGitHub), now)

test('a squad with no GitHub account at all merges reviewed-merge and auto-merge streams locally', async () => {
  expect(await resolve('reviewed-merge', {}, false)).toEqual({
    method: 'local',
    reason: 'no-github-connection',
    resolvedAt: now.toISOString(),
  })
  const githubRepo = { git: { repository: '/w/repo' }, codeHost: { integration: 'github', repository: 'o/r' } }
  expect(await resolve('auto-merge', githubRepo, false)).toMatchObject({ reason: 'no-github-connection' })
  // A failed lookup is doubt, and doubt keeps the pull request mode.
  expect(await resolve('reviewed-merge', {}, new Error('settings unavailable'))).toBeUndefined()
})

test('a squad with GitHub keeps pull request delivery unless setup found no code-host remote', async () => {
  const github = {
    git: { repository: '/w/repo', remote: 'origin' },
    codeHost: { integration: 'github', repository: 'o/r' },
  }
  expect(await resolve('reviewed-merge', github, true)).toBeUndefined()
  expect(await resolve('reviewed-merge', {}, true)).toBeUndefined()
  // Agent-written git metadata without a codeHost is not an observation: bind it, as before.
  expect(
    await resolve('reviewed-merge', { git: { repository: '/w/repo', branch: 'b', baseBranch: 'main' } }, true)
  ).toBeUndefined()
  // Setup found no remote (or one that is clearly not GitHub) and no code host is bound.
  expect(await resolve('reviewed-merge', { git: { repository: '/w/repo' } }, true, true)).toEqual({
    method: 'local',
    reason: 'no-code-host-remote',
    resolvedAt: now.toISOString(),
  })
  expect(
    await resolve('reviewed-merge', { git: { repository: '/w/repo' }, codeHost: github.codeHost }, true, true)
  ).toBeUndefined()
})

test('bound pull requests and other modes never resolve', async () => {
  const bound = { codeHost: { integration: 'github', repository: 'o/r', changeRequest: { number: 4 } } }
  expect(await resolve('reviewed-merge', bound, false)).toBeUndefined()
  for (const mode of ['deliverable', 'review-approval', 'direct-merge', 'pr-review'] as const)
    expect(await resolve(mode, {}, false)).toBeUndefined()
})

test('a setup re-run keeps the recorded local merge when the account lookup fails, and decides otherwise', async () => {
  const setup = (metadata: unknown, hasGitHub: boolean | Error, setupFoundNoCodeHostRemote?: boolean) =>
    resolveSetupLocalMerge('s', 'reviewed-merge', metadata, { setupFoundNoCodeHostRemote }, deps(hasGitHub), now)
  const github = {
    git: { repository: '/w/repo', remote: 'origin' },
    codeHost: { integration: 'github', repository: 'o/r' },
  }
  // Doubt: undefined keeps whatever the stream has recorded, never clearing or adding a local merge.
  expect(await setup(github, new Error('settings unavailable'))).toBeUndefined()
  // Setup's own observation still holds without the account answer.
  expect(await setup({ git: { repository: '/w/repo' } }, new Error('settings unavailable'), true)).toEqual({
    method: 'local',
    reason: 'no-code-host-remote',
    resolvedAt: now.toISOString(),
  })
  // A definite answer records or clears, as before.
  expect(await setup(github, true)).toBeNull()
  expect(await setup(github, false)).toMatchObject({ reason: 'no-github-connection' })
  const bound = { codeHost: { ...github.codeHost, changeRequest: { number: 4 } } }
  expect(await setup(bound, new Error('settings unavailable'))).toBeNull()
  expect(await resolveSetupLocalMerge('s', 'deliverable', github, {}, deps(new Error('down')), now)).toBeNull()
})

test('a repository could deliver through GitHub only when its selected remote might be GitHub', async () => {
  // No remote at all, or not the selected one.
  expect(await repositoryHasPossibleGitHubRemote(exec, repo, 'origin')).toBe(false)
  await git('remote', 'add', 'upstream', 'git@github.com:o/r.git')
  expect(await repositoryHasPossibleGitHubRemote(exec, repo, 'origin')).toBe(false)
  expect(await repositoryHasPossibleGitHubRemote(exec, repo, 'upstream')).toBe(true)
  // Clearly not GitHub: a local path or another host.
  await git('remote', 'add', 'origin', '/srv/git/repo.git')
  expect(await repositoryHasPossibleGitHubRemote(exec, repo, 'origin')).toBe(false)
  await git('remote', 'set-url', 'origin', 'https://gitlab.example.com/o/r.git')
  expect(await repositoryHasPossibleGitHubRemote(exec, repo, 'origin')).toBe(false)
  // GitHub, or a host alias that might be GitHub, counts.
  await git('remote', 'set-url', 'origin', 'https://github.com/o/r.git')
  expect(await repositoryHasPossibleGitHubRemote(exec, repo, 'origin')).toBe(true)
  await git('remote', 'set-url', 'origin', 'gh:o/r.git')
  expect(await repositoryHasPossibleGitHubRemote(exec, repo, 'origin')).toBe(true)
  // A path git cannot read is an error for the caller to treat as doubt.
  await expect(repositoryHasPossibleGitHubRemote(exec, join(root, 'missing'), 'origin')).rejects.toThrow()
})

test('the base cannot be the stream branch, and a deleted branch without its worktree proves nothing', async () => {
  await git('checkout', '-q', '-b', 'work/s')
  const first = await commit('one', '1\n')
  await git('checkout', '-q', 'main')
  await git('merge', '-q', '--no-edit', 'work/s')
  await git('checkout', '-q', 'work/s')
  await commit('two', '2\n')
  await git('checkout', '-q', 'main')
  // Pointing the base at the stream's own branch "contains" everything; refuse it.
  await expect(
    verifyLocalMerge(exec, { workspace: root, repository: repo, baseBranch: 'work/s', commit: first, branch: 'work/s' })
  ).rejects.toThrow("is the stream's own branch")
  // An older merged commit with the branch deleted: the later commit could be lost, so refuse.
  await git('branch', '-q', '-D', 'work/s')
  await expect(
    verifyLocalMerge(exec, { workspace: root, repository: repo, baseBranch: 'main', commit: first, branch: 'work/s' })
  ).rejects.toThrow("Branch 'work/s' no longer exists")
})

test('the worktree head must be merged too, and a recorded merge commit is kept only when the base contains it', async () => {
  await git('checkout', '-q', '-b', 'work/s')
  const head = await commit('one', '1\n')
  await git('checkout', '-q', 'main')
  const worktree = join(root, 'wt')
  await git('worktree', 'add', '-q', worktree, 'work/s')
  await git('merge', '-q', '--no-ff', '--no-edit', 'work/s')
  const merge = await git('rev-parse', 'HEAD')
  const input = { workspace: root, repository: repo, baseBranch: 'main', commit: head, branch: 'work/s', worktree }
  expect(await verifyLocalMerge(exec, { ...input, mergeCommit: merge })).toMatchObject({
    deliveredHead: head,
    mergeCommit: merge,
  })
  expect((await verifyLocalMerge(exec, { ...input, mergeCommit: 'f'.repeat(40) })).mergeCommit).toBeUndefined()
  // A commit made in the worktree after the merge is caught even if git.commit is stale.
  await writeFile(join(worktree, 'later'), 'x\n')
  await exec(['git', '-C', worktree, 'add', 'later'])
  await exec(['git', '-C', worktree, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qm', 'later'])
  await expect(verifyLocalMerge(exec, input)).rejects.toThrow('that are not merged into')
})

test('completion metadata keeps the flow mode and records, keeps and clears the local merge beside it', () => {
  const merge = { method: 'local' as const, reason: 'no-github-connection' as const, resolvedAt: 'x' }
  expect(completionMetadata({}, 'reviewed-merge', merge)).toEqual({ mode: 'reviewed-merge', merge })
  // Unchanged GitHub-connected streams are written exactly as before.
  expect(completionMetadata({}, 'reviewed-merge')).toEqual({ mode: 'reviewed-merge' })
  expect(completionMetadata({}, 'reviewed-merge', null)).toEqual({ mode: 'reviewed-merge' })
  const stored = { completion: { mode: 'reviewed-merge', merge } }
  expect(completionMetadata(stored, 'auto-merge')).toEqual({ mode: 'auto-merge', merge })
  expect(completionMetadata(stored, 'deliverable')).toEqual({ mode: 'deliverable' })
  // The shape an older Core wrote is rewritten in the current one, and former names are never written.
  const preRename = {
    completion: {
      mode: 'local-merge',
      localMergeFallback: { from: 'pr-merge', reason: 'no-github-connection', resolvedAt: 'x' },
    },
  }
  expect(completionMetadata(preRename, 'pr-merge' as never)).toEqual({ mode: 'reviewed-merge', merge })
})
