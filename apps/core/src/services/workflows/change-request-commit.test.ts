import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RepositoryExec } from '../work-streams/repository-setup'
import { ChangeRequestCommitUnprovenError, verifyChangeRequestCommit } from './change-request-commit'

let root: string
let repo: string
let base: string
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
const verify = (headSha: string | undefined, extra: { baseCommit?: string; branch?: string; worktree?: string } = {}) =>
  verifyChangeRequestCommit(exec, {
    workspace: root,
    repository: repo,
    branch: 'work/s',
    baseCommit: base,
    headSha,
    headBranch: 'renamed',
    ...extra,
  })

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ficus-change-request-')))
  repo = join(root, 'repo')
  await mkdir(repo)
  await exec(['git', 'init', '-q', '-b', 'main', repo])
  base = await commit('README', 'base\n')
  await git('checkout', '-q', '-b', 'work/s')
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

test("a pull request whose head is the stream branch head is the stream's work under another name", async () => {
  const head = await commit('feature', 'one\n')
  expect(await verify(head)).toEqual({ streamHead: head, relation: 'head' })
  // Equality needs no base anchor.
  expect(await verify(head, { baseCommit: undefined })).toEqual({ streamHead: head, relation: 'head' })
})

test("an earlier commit of the stream's own branch is accepted only with the base anchor", async () => {
  const first = await commit('feature', 'one\n')
  const head = await commit('feature', 'two\n')
  expect(await verify(first)).toEqual({ streamHead: head, relation: 'ancestor' })
  await expect(verify(first, { baseCommit: undefined })).rejects.toThrow("is not this stream's branch head")
})

test("a pull request without the stream's commits is refused", async () => {
  await commit('feature', 'one\n')
  // Another branch's work, made from the same base.
  await git('checkout', '-q', '-b', 'other', base)
  const other = await commit('other', 'x\n')
  await git('checkout', '-q', 'work/s')
  const refusal = verify(other)
  await expect(refusal).rejects.toBeInstanceOf(ChangeRequestCommitUnprovenError)
  await expect(verify(other)).rejects.toThrow("cannot be proven to be this stream's work")
  // The base itself is reachable from the stream branch, yet carries none of its commits.
  await expect(verify(base)).rejects.toThrow("contains none of this stream's commits")
})

test('a commit the stream only inherited by merging the base branch is refused', async () => {
  await commit('mine', 'one\n')
  // Another stream's work, merged into main, then main merged into this stream's branch.
  await git('checkout', '-q', '-b', 'other', base)
  const other = await commit('theirs', 'x\n')
  await git('checkout', '-q', 'main')
  await git('merge', '-q', '--no-ff', '-m', 'merge other', 'other')
  await git('checkout', '-q', 'work/s')
  await git('merge', '-q', '--no-edit', 'main')
  await expect(verify(other)).rejects.toThrow("cannot be proven to be this stream's work")
  // The merge commit itself is the stream's own head, so it still matches.
  const head = await git('rev-parse', 'HEAD')
  expect(await verify(head)).toEqual({ streamHead: head, relation: 'head' })
})

test('a head commit missing from the repository, a missing branch, or no head sha is refused', async () => {
  await commit('feature', 'one\n')
  await expect(verify('f'.repeat(40))).rejects.toThrow("is not in this stream's repository")
  await expect(verify(undefined)).rejects.toThrow('reported no head commit')
  await expect(verify(base, { branch: 'gone', baseCommit: undefined })).rejects.toThrow(
    "the stream's branch no longer exists locally"
  )
})

test('a repository outside the squad workspace is refused', async () => {
  const head = await commit('feature', 'one\n')
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'ficus-change-request-workspace-')))
  try {
    await expect(
      verifyChangeRequestCommit(exec, {
        workspace,
        repository: repo,
        branch: 'work/s',
        headSha: head,
        headBranch: 'renamed',
      })
    ).rejects.toThrow('outside the squad workspace')
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a worktree inside the squad workspace proves the head even when the branch is gone, and a missing one is skipped', async () => {
  const head = await commit('feature', 'one\n')
  const worktree = join(root, 'worktree')
  await git('worktree', 'add', '-q', '--detach', worktree, head)
  expect(await verify(head, { branch: 'gone', worktree })).toEqual({ streamHead: head, relation: 'head' })
  // A worktree that no longer exists is skipped; the branch still proves the head.
  expect(await verify(head, { worktree: join(root, 'removed') })).toEqual({ streamHead: head, relation: 'head' })
})

test('a worktree outside the squad workspace is refused, even through a symlink', async () => {
  const head = await commit('feature', 'one\n')
  // A checkout elsewhere on the box whose HEAD is the pull request's head commit.
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'ficus-change-request-outside-')))
  try {
    const worktree = join(outside, 'checkout')
    await git('worktree', 'add', '-q', '--detach', worktree, head)
    await expect(verify(head, { branch: 'gone', worktree })).rejects.toThrow(
      'The recorded worktree is outside the squad workspace'
    )
    // Refused even when the branch alone would have proven the head.
    await expect(verify(head, { worktree })).rejects.toThrow('The recorded worktree is outside the squad workspace')
    const link = join(root, 'link')
    await symlink(worktree, link)
    await expect(verify(head, { branch: 'gone', worktree: link })).rejects.toThrow(
      'The recorded worktree is outside the squad workspace'
    )
  } finally {
    await rm(outside, { recursive: true, force: true })
  }
})

test("after a rebase onto a newer base, the base branch's first-parent commits since the stream started are accepted", async () => {
  // Pins the documented assumption: the first-parent walk from the recorded base commit cannot
  // tell the stream's own commits from base branch commits the branch was rebased onto. GitHub's
  // merge strategies never make those commits another pull request's head.
  const original = await commit('mine', 'one\n')
  await git('checkout', '-q', 'main')
  const newer = await commit('upstream', 'x\n')
  await git('checkout', '-q', 'work/s')
  await git('rebase', '-q', 'main')
  const head = await git('rev-parse', 'HEAD')
  expect(head).not.toBe(original)
  expect(await verify(newer)).toEqual({ streamHead: head, relation: 'ancestor' })
  // The stream's commit from before the rebase is no longer on its history and is refused.
  await expect(verify(original)).rejects.toThrow("cannot be proven to be this stream's work")
})
