import type { RepositoryExec } from '../work-streams/repository-setup'

const SHA = /^[a-f0-9]{40}$/

export class ChangeRequestCommitUnprovenError extends Error {}

/**
 * Prove, with local git in the stream's own repository, that a delivery pull request whose head
 * branch has a different name still carries this stream's work: its head commit must be the
 * stream's branch (or worktree) head, or one of the commits on its first-parent history since the
 * base the stream started from. A pull request that holds none of the stream's
 * commits, or commits the stream's branch does not have, is refused.
 *
 * The repository, branch, worktree and base commit come from the ownership receipt when there is
 * one (the caller decides), exactly as the local merge proof does.
 */
export async function verifyChangeRequestCommit(
  exec: RepositoryExec,
  input: {
    workspace: string
    repository: string
    /** The stream's provisioned branch. */
    branch?: string
    worktree?: string
    /** The commit the stream's branch was created from, when setup recorded it. */
    baseCommit?: string
    /** The pull request's head commit as the code host reports it. */
    headSha: string | undefined
    /** The pull request's head branch, only for messages. */
    headBranch: string
  }
): Promise<{ streamHead: string; relation: 'head' | 'ancestor' }> {
  const refuse = (reason: string): never => {
    throw new ChangeRequestCommitUnprovenError(reason)
  }
  const branchLabel = input.branch ? `'${input.branch}'` : 'of this stream'
  const mismatch = `The pull request's head branch '${input.headBranch}' is not this stream's branch ${branchLabel}`
  const headSha = input.headSha
  if (!headSha || !SHA.test(headSha))
    return refuse(`${mismatch}, and the code host reported no head commit to compare instead`)
  const physical = async (dir: string) =>
    (await exec(['sh', '-c', 'cd -- "$1" && pwd -P', 'ficus-change-request', dir])).trim()
  const root = await physical(input.workspace)
  let repo: string
  try {
    repo = await physical(input.repository)
  } catch {
    return refuse(`${mismatch}, and the stream's repository ${input.repository} is not available to compare commits`)
  }
  if (repo !== root && !repo.startsWith(`${root}/`)) refuse('The recorded repository is outside the squad workspace')
  const read = async (args: string[]) => {
    try {
      const out = (await exec(args)).trim()
      return SHA.test(out) ? out : undefined
    } catch {
      return undefined
    }
  }
  const heads = new Set<string>()
  if (input.branch) {
    const branchHead = await read([
      'git',
      '-C',
      repo,
      'rev-parse',
      '--verify',
      '--quiet',
      `refs/heads/${input.branch}^{commit}`,
    ])
    if (branchHead) heads.add(branchHead)
  }
  if (input.worktree) {
    const worktreeHead = await read(['git', '-C', input.worktree, 'rev-parse', '--verify', 'HEAD^{commit}'])
    if (worktreeHead) heads.add(worktreeHead)
  }
  if (!heads.size) return refuse(`${mismatch}, and the stream's branch no longer exists locally to compare commits`)
  // is-ancestor exits 0 (contained), 1 (not contained) or something else (such as an unknown
  // commit); the status is printed so every outcome is distinguishable.
  const contains = async (commit: string, tip: string) => {
    const status = (
      await exec([
        'sh',
        '-c',
        'git -C "$1" merge-base --is-ancestor "$2" "$3" >/dev/null 2>&1; printf %s "$?"',
        'ficus-change-request',
        repo,
        commit,
        tip,
      ])
    ).trim()
    return status === '0' ? true : status === '1' ? false : null
  }
  if ((await read(['git', '-C', repo, 'rev-parse', '--verify', '--quiet', `${headSha}^{commit}`])) !== headSha)
    refuse(`${mismatch}, and its head commit ${headSha} is not in this stream's repository`)
  const baseCommit = input.baseCommit && SHA.test(input.baseCommit) ? input.baseCommit : undefined
  // Equal to the base (or older) means the pull request carries none of the stream's commits.
  if (baseCommit && (await contains(headSha, baseCommit)) !== false)
    refuse(`${mismatch}, and its head commit ${headSha} contains none of this stream's commits`)
  for (const head of heads) if (head === headSha) return { streamHead: head, relation: 'head' }
  // An earlier commit is proof only when it is on the stream's own first-parent history since the
  // base: reachability alone would also match commits the stream inherited by merging the base
  // branch, such as another stream's merged work.
  if (baseCommit)
    for (const head of heads) {
      let own: string[]
      try {
        own = (await exec(['git', '-C', repo, 'rev-list', '--first-parent', `${baseCommit}..${head}`])).split('\n')
      } catch {
        continue
      }
      if (own.some((line) => line.trim() === headSha)) return { streamHead: head, relation: 'ancestor' }
    }
  return refuse(
    `${mismatch}, and its head commit ${headSha} is not this stream's branch head${
      baseCommit ? ' or one of its commits' : ''
    }, so it cannot be proven to be this stream's work`
  )
}
