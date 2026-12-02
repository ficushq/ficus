import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RepositoryExec } from '../work-streams/repository-setup'
import { completionMetadata, LocalMergeUnprovenError, resolveLocalMergeFallback, verifyLocalMerge } from './local-merge'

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

const deps = (hasGitHub: boolean) => ({
  hasGitHubAccount: async () => hasGitHub,
  hasCodeHostReference: (metadata: unknown) =>
    !!(metadata as { codeHost?: { repository?: string } } | null)?.codeHost?.repository,
})
const now = new Date('2026-12-02T00:00:00Z')

test('pull request flows resolve to local merge without GitHub, and keep their mode with it', async () => {
  const resolvedAt = now.toISOString()
  // No GitHub account: always local merge, whatever the repository.
  expect(await resolveLocalMergeFallback('s', 'pr-merge', {}, deps(false), now)).toEqual({
    from: 'pr-merge',
    reason: 'no-github-connection',
    resolvedAt,
  })
  const githubRepo = { git: { repository: '/w/repo' }, codeHost: { integration: 'github', repository: 'o/r' } }
  expect(await resolveLocalMergeFallback('s', 'pr-auto-merge', githubRepo, deps(false), now)).toMatchObject({
    from: 'pr-auto-merge',
    reason: 'no-github-connection',
  })
  // GitHub connected: a GitHub repository, or no repository set up yet, is unchanged.
  expect(await resolveLocalMergeFallback('s', 'pr-merge', githubRepo, deps(true), now)).toBeUndefined()
  expect(await resolveLocalMergeFallback('s', 'pr-merge', {}, deps(true), now)).toBeUndefined()
  // GitHub connected but the repository has no code-host remote.
  expect(await resolveLocalMergeFallback('s', 'pr-merge', { git: { repository: '/w/repo' } }, deps(true), now)).toEqual(
    { from: 'pr-merge', reason: 'no-code-host-remote', resolvedAt }
  )
  // A bound delivery pull request always wins, and other modes never resolve.
  const bound = { codeHost: { integration: 'github', repository: 'o/r', changeRequest: { number: 4 } } }
  expect(await resolveLocalMergeFallback('s', 'pr-merge', bound, deps(false), now)).toBeUndefined()
  for (const mode of ['deliverable', 'review-approval', 'direct-merge', 'pr-review', 'local-merge'] as const)
    expect(await resolveLocalMergeFallback('s', mode, {}, deps(false), now)).toBeUndefined()
})

test('completion metadata records, keeps and clears the fallback with the flow mode', () => {
  const fallback = { from: 'pr-merge' as const, reason: 'no-github-connection' as const, resolvedAt: 'x' }
  expect(completionMetadata({}, 'pr-merge', fallback)).toEqual({ mode: 'local-merge', localMergeFallback: fallback })
  // Unchanged GitHub-connected streams are written exactly as before.
  expect(completionMetadata({}, 'pr-merge')).toEqual({ mode: 'pr-merge' })
  expect(completionMetadata({}, 'pr-merge', null)).toEqual({ mode: 'pr-merge' })
  const stored = { completion: { mode: 'local-merge', localMergeFallback: fallback } }
  expect(completionMetadata(stored, 'pr-auto-merge')).toEqual({
    mode: 'local-merge',
    localMergeFallback: { ...fallback, from: 'pr-auto-merge' },
  })
  expect(completionMetadata(stored, 'deliverable')).toEqual({ mode: 'deliverable' })
})
