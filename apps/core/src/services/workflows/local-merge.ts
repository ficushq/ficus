import {
  PULL_REQUEST_MERGE_COMPLETION_MODES,
  hasDeliveryPullRequestBinding,
  readLocalMergeFallback,
  type LocalMergeFallback,
  type WorkflowCompletion,
} from '@ficus/shared'
import type { RepositoryExec } from '../work-streams/repository-setup'

/** What resolution needs to know about the squad, injectable for tests. */
export interface LocalMergeResolutionDeps {
  /** Whether the squad has a GitHub account assigned (transient token states still count). */
  hasGitHubAccount(squadId: string): Promise<boolean>
  /** Whether `metadata.codeHost` names a supported code host and a valid repository. */
  hasCodeHostReference(metadata: unknown): boolean | Promise<boolean>
}

const defaultDeps: LocalMergeResolutionDeps = {
  async hasGitHubAccount(squadId) {
    // The lenient assignment check, not the strict credential check: a token mid-refresh must not
    // flip a stream's delivery policy.
    const { resolveGitHubAuthorAssignment } = await import('../integrations/github/resolve-connection')
    return !!(await resolveGitHubAuthorAssignment(squadId))
  },
  async hasCodeHostReference(metadata) {
    // Lazy: the registry pulls in the database layer, which pure callers and tests do not need.
    const { codeHostingRegistry } = await import('../integrations/code-hosting')
    return !!codeHostingRegistry.resolve(metadata)
  },
}

/**
 * Decide whether a stream whose flow completes with a pull request mode must deliver by local merge
 * instead, because no code host can carry that pull request:
 * - the squad has no GitHub account connected, or
 * - the stream's repository was set up (metadata.git.repository) without a supported code-host
 *   remote, so there is no repository a pull request could be opened against.
 *
 * Nothing changes when the flow uses another mode, when a delivery pull request is already bound,
 * or when GitHub is connected and the stream either has a code-host repository or no repository
 * set up yet (an agent may still bind one, exactly as before).
 */
export async function resolveLocalMergeFallback(
  squadId: string,
  mode: WorkflowCompletion['mode'],
  metadata: unknown,
  deps: LocalMergeResolutionDeps = defaultDeps,
  now: Date = new Date()
): Promise<LocalMergeFallback | undefined> {
  if (!PULL_REQUEST_MERGE_COMPLETION_MODES.includes(mode)) return undefined
  if (hasDeliveryPullRequestBinding(metadata)) return undefined
  const from = mode as LocalMergeFallback['from']
  const resolvedAt = now.toISOString()
  if (!(await deps.hasGitHubAccount(squadId))) return { from, reason: 'no-github-connection', resolvedAt }
  const git = (metadata as { git?: { repository?: unknown } } | null)?.git
  const repositorySetUp = typeof git?.repository === 'string' && git.repository.length > 0
  if (repositorySetUp && !(await deps.hasCodeHostReference(metadata)))
    return { from, reason: 'no-code-host-remote', resolvedAt }
  return undefined
}

/**
 * The `metadata.completion` value for a flow mode. A fallback is kept only while it still applies
 * to the flow's mode; `fallback` replaces whatever was stored (null clears it).
 */
export function completionMetadata(
  metadata: unknown,
  mode: WorkflowCompletion['mode'],
  fallback?: LocalMergeFallback | null
): { mode: string; localMergeFallback?: LocalMergeFallback } {
  const kept = fallback === undefined ? readLocalMergeFallback(metadata) : (fallback ?? undefined)
  if (!kept || !PULL_REQUEST_MERGE_COMPLETION_MODES.includes(mode)) return { mode }
  // A revision between pull request modes keeps the reason; the record names the current mode.
  return { mode: 'local-merge', localMergeFallback: { ...kept, from: mode as LocalMergeFallback['from'] } }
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
  }
): Promise<{
  /** The recorded deliverable commit (git.commit), or the branch head when none was recorded. */
  commit: string
  /** What worktree cleanup must find checked out: the branch head when it exists, else the commit. */
  deliveredHead: string
  baseHead: string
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
  let branchHead: string | undefined
  if (input.branch) {
    try {
      branchHead = await git('rev-parse', '--verify', '--quiet', `refs/heads/${input.branch}^{commit}`)
    } catch {
      branchHead = undefined // Deleted after the merge: the recorded commit must prove delivery alone.
    }
  }
  const commit = input.commit
  if (commit !== undefined && !SHA.test(commit)) refuse('git.commit must be the full 40-character deliverable SHA')
  const recorded = commit ?? branchHead
  if (!recorded || !SHA.test(recorded))
    refuse('Local merge requires git.commit (the full deliverable SHA) or the stream branch to prove delivery')
  if (!(await contained(recorded!)))
    refuse(
      `The deliverable commit ${recorded} is not contained in local base branch '${input.baseBranch}'; merge it first`
    )
  if (branchHead && branchHead !== recorded && !(await contained(branchHead)))
    refuse(
      `Branch '${input.branch}' has commits (head ${branchHead}) that are not merged into '${input.baseBranch}'; merge them or request rework`
    )
  return { commit: recorded!, deliveredHead: branchHead ?? recorded!, baseHead }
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
