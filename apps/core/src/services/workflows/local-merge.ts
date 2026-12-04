import {
  canonicalCompletionMode,
  hasDeliveryPullRequestBinding,
  isMergeCompletionMode,
  resolveCodeHostReference,
  readLocalMergeResolution,
  remoteIsClearlyNotGitHub,
  type LocalMergeResolution,
  type WorkflowCompletion,
} from '@ficus/shared'
import type { RepositoryExec } from '../work-streams/repository-setup'

/** What resolution needs to know about the squad, injectable for tests. */
export interface LocalMergeResolutionDeps {
  /** Whether the squad has a GitHub account assigned in any state. */
  hasGitHubAccount(squadId: string): Promise<boolean>
}

const defaultDeps: LocalMergeResolutionDeps = {
  async hasGitHubAccount(squadId) {
    const { hasGitHubAssignment } = await import('../integrations/github/resolve-connection')
    return hasGitHubAssignment(squadId)
  },
}

/**
 * Decide whether a reviewed-merge or auto-merge stream must merge locally instead of through a pull
 * request, because no code host can carry that pull request:
 * - the squad has no GitHub account assigned in any state (`no-github-connection`), or
 * - repository setup just observed no remote, or a remote that is clearly not GitHub, and no code
 *   host is bound (`no-code-host-remote`). Only setup passes that observation; agent-written git
 *   metadata never triggers it.
 *
 * Nothing changes when the flow uses another mode, when a delivery pull request is bound, or when
 * the account lookup fails: doubt keeps the pull request, exactly as before.
 */
export async function resolveLocalMerge(
  squadId: string,
  mode: WorkflowCompletion['mode'],
  metadata: unknown,
  options: { setupFoundNoCodeHostRemote?: boolean } = {},
  deps: LocalMergeResolutionDeps = defaultDeps,
  now: Date = new Date()
): Promise<LocalMergeResolution | undefined> {
  const resolved = await resolve(squadId, mode, metadata, options, deps, now)
  return resolved === 'lookup-failed' ? undefined : resolved
}

/**
 * The local merge record repository setup writes on a stream that already has a flow: a record,
 * null to clear any recorded one, or undefined to keep the recorded one. A failed account lookup
 * keeps it, as finish does, so a setup re-run during an outage never turns a local merge back into
 * a pull request (nor a pull request into a local merge).
 */
export async function resolveSetupLocalMerge(
  squadId: string,
  mode: WorkflowCompletion['mode'],
  metadata: unknown,
  options: { setupFoundNoCodeHostRemote?: boolean } = {},
  deps: LocalMergeResolutionDeps = defaultDeps,
  now: Date = new Date()
): Promise<LocalMergeResolution | null | undefined> {
  const resolved = await resolve(squadId, mode, metadata, options, deps, now)
  return resolved === 'lookup-failed' ? undefined : (resolved ?? null)
}

async function resolve(
  squadId: string,
  mode: WorkflowCompletion['mode'],
  metadata: unknown,
  options: { setupFoundNoCodeHostRemote?: boolean },
  deps: LocalMergeResolutionDeps,
  now: Date
): Promise<LocalMergeResolution | undefined | 'lookup-failed'> {
  if (!isMergeCompletionMode(mode)) return undefined
  if (hasDeliveryPullRequestBinding(metadata)) return undefined
  // A stream that started on a flow which selected local-merge keeps its local merge whatever the
  // account or remote says; only a bound delivery pull request ends it.
  const recorded = readLocalMergeResolution(metadata)
  if (recorded?.reason === 'flow-selected-local-merge') return recorded
  const resolvedAt = now.toISOString()
  let hasAccount: boolean | undefined
  try {
    hasAccount = await deps.hasGitHubAccount(squadId)
  } catch {
    hasAccount = undefined
  }
  if (hasAccount === false) return { method: 'local', reason: 'no-github-connection', resolvedAt }
  // Setup's observation holds whatever the account state is: no code host can carry a pull request.
  if (options.setupFoundNoCodeHostRemote && !resolveCodeHostReference(metadata))
    return { method: 'local', reason: 'no-code-host-remote', resolvedAt }
  return hasAccount === undefined ? 'lookup-failed' : undefined
}

/**
 * Whether a repository could deliver through GitHub: its selected remote exists and is not clearly
 * a non-GitHub host. A repository without that remote, or whose push URLs are all clearly not
 * GitHub, answers false, the same observation repository setup makes. Throws when git cannot read
 * the repository; callers treat that as doubt.
 */
export async function repositoryHasPossibleGitHubRemote(
  exec: RepositoryExec,
  repository: string,
  remote: string
): Promise<boolean> {
  const git = (...args: string[]) => exec(['git', '-C', repository, ...args])
  const remotes = (await git('remote')).split('\n').map((name) => name.trim())
  if (!remotes.includes(remote)) return false
  const urls = (await git('remote', 'get-url', '--push', '--all', remote))
    .split('\n')
    .map((url) => url.trim())
    .filter(Boolean)
  return urls.some((url) => !remoteIsClearlyNotGitHub(url))
}

/**
 * The `metadata.completion` value for a flow mode: always the flow's own mode, plus the local merge
 * record while the stream is a reviewed-merge or auto-merge stream that merges locally. `resolution`
 * replaces whatever was stored (null clears it); undefined keeps the stored record.
 */
export function completionMetadata(
  metadata: unknown,
  mode: WorkflowCompletion['mode'],
  resolution?: LocalMergeResolution | null
): { mode: WorkflowCompletion['mode']; merge?: LocalMergeResolution } {
  const current = canonicalCompletionMode(mode)
  const kept = resolution === undefined ? readLocalMergeResolution(metadata) : (resolution ?? undefined)
  if (!kept || !isMergeCompletionMode(current)) return { mode: current }
  // A revision between the merge modes keeps the record: the reason is about the repository.
  return { mode: current, merge: { method: 'local', reason: kept.reason, resolvedAt: kept.resolvedAt } }
}

export class LocalMergeUnprovenError extends Error {}

const SHA = /^[a-f0-9]{40}$/

/**
 * Prove with local git, in the squad runtime, that a stream's work is contained in its local base
 * branch. Checks the recorded deliverable commit and, when the stream's branch still exists, its
 * current head too, so commits added after the merge cannot be left behind silently. No remote,
 * code host or network is involved. Returns the commit to record as the delivered head.
 */
export async function verifyLocalMerge(
  exec: RepositoryExec,
  input: {
    /** The squad workspace root; the repository must resolve inside it. */
    workspace: string
    repository: string
    baseBranch: string
    /** metadata.git.commit, when recorded. */
    commit?: string
    /** metadata.git.branch, when recorded. */
    branch?: string
    /** The stream's registered worktree, whose HEAD must be merged too while it exists. */
    worktree?: string
    /** metadata.git.mergeCommit, the merge the agent made; reported only when the base contains it. */
    mergeCommit?: string
  }
): Promise<{
  /** The recorded deliverable commit (git.commit), or the branch head when none was recorded. */
  commit: string
  /** What worktree cleanup must find checked out: the branch head when it exists, else the commit. */
  deliveredHead: string
  baseHead: string
  /** The recorded merge commit, when it is a full SHA contained in the base. */
  mergeCommit?: string
}> {
  const refuse = (reason: string): never => {
    throw new LocalMergeUnprovenError(reason)
  }
  const physical = async (dir: string) =>
    (await exec(['sh', '-c', 'cd -- "$1" && pwd -P', 'ficus-local-merge', dir])).trim()
  const root = await physical(input.workspace)
  let repo: string
  try {
    repo = await physical(input.repository)
  } catch {
    return refuse(`The recorded repository ${input.repository} is not available in the squad workspace`)
  }
  if (repo !== root && !repo.startsWith(`${root}/`)) refuse('The recorded repository is outside the squad workspace')
  const git = (...args: string[]) => exec(['git', '-C', repo, ...args]).then((out) => out.trim())
  try {
    await git('check-ref-format', `refs/heads/${input.baseBranch}`)
  } catch {
    refuse(`Base branch '${input.baseBranch}' is not a valid branch name`)
  }
  let baseHead: string
  try {
    baseHead = await git('rev-parse', '--verify', '--quiet', `refs/heads/${input.baseBranch}^{commit}`)
  } catch {
    return refuse(`Local base branch '${input.baseBranch}' does not exist in ${repo}`)
  }
  // is-ancestor exits 0 (contained), 1 (not contained) or something else (an error such as an
  // unknown commit); the status is printed so every outcome is distinguishable.
  const contained = async (commit: string) => {
    const status = (
      await exec([
        'sh',
        '-c',
        'git -C "$1" merge-base --is-ancestor "$2" "$3" >/dev/null 2>&1; printf %s "$?"',
        'ficus-local-merge',
        repo,
        commit,
        baseHead,
      ])
    ).trim()
    if (status === '0') return true
    if (status === '1') return false
    return refuse(`Commit ${commit} is not available in ${repo}`)
  }
  if (input.branch && input.branch === input.baseBranch)
    refuse(`The base branch '${input.baseBranch}' is the stream's own branch; it cannot prove a merge`)
  let branchHead: string | undefined
  if (input.branch) {
    try {
      branchHead = await git('rev-parse', '--verify', '--quiet', `refs/heads/${input.branch}^{commit}`)
    } catch {
      branchHead = undefined
    }
  }
  // The worktree's HEAD carries the stream's latest commits even if the branch ref is gone.
  let worktreeHead: string | undefined
  if (input.worktree) {
    try {
      worktreeHead = (await exec(['git', '-C', input.worktree, 'rev-parse', '--verify', 'HEAD^{commit}'])).trim()
    } catch {
      worktreeHead = undefined
    }
  }
  if (input.branch && !branchHead && !worktreeHead)
    refuse(
      `Branch '${input.branch}' no longer exists, so its later commits cannot be checked; restore the branch rather than deleting it`
    )
  const commit = input.commit
  if (commit !== undefined && !SHA.test(commit)) refuse('git.commit must be the full 40-character deliverable SHA')
  const recorded = commit ?? branchHead ?? worktreeHead
  if (!recorded || !SHA.test(recorded))
    refuse('Local merge requires git.commit (the full deliverable SHA) or the stream branch to prove delivery')
  if (!(await contained(recorded!)))
    refuse(
      `The deliverable commit ${recorded} is not contained in local base branch '${input.baseBranch}'; merge it first`
    )
  for (const head of new Set([branchHead, worktreeHead]))
    if (head && head !== recorded && !(await contained(head)))
      refuse(
        `Branch '${input.branch ?? 'of this stream'}' has commits (head ${head}) that are not merged into '${input.baseBranch}'; merge them or request rework`
      )
  const merge =
    input.mergeCommit && SHA.test(input.mergeCommit) ? await contained(input.mergeCommit).catch(() => false) : false
  return {
    commit: recorded!,
    deliveredHead: worktreeHead ?? branchHead ?? recorded!,
    baseHead,
    ...(merge ? { mergeCommit: input.mergeCommit } : {}),
  }
}

/** Runs git in the squad runtime, the same execution path repository setup uses. */
export async function squadRepositoryExec(squadId: string): Promise<{ exec: RepositoryExec; workspace: string }> {
  const { ensureSquadSandboxForCommands } = await import('../sandbox/squad-sandbox-fast-path')
  const { getSandboxManager } = await import('../sandbox/factory')
  const { Squad } = await import('../../entities/Squad')
  const check = await ensureSquadSandboxForCommands(squadId)
  const manager = getSandboxManager()
  const sandboxId = Squad.getSandboxId(squadId)
  return {
    workspace: check.workspacePath,
    exec: async (args, options) => (await manager.exec(sandboxId, args, options)).toString(),
  }
}
