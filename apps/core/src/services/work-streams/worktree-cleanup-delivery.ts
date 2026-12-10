import {
  effectiveCompletionMode,
  primaryDeliveryPullRequest,
  readDeliveryState,
  type WorkStreamCompletionMode,
} from '@ficus/shared'
import type { CodeHostingRegistry, RecoveryTarget } from '../integrations/code-hosting/registry'
import { codeHostFromRemote, type RepositoryExec } from './repository-setup'
import { codeHostDidNotAnswer } from './worktree-cleanup-reasons'

export class WorktreeDeliveryUnprovenError extends Error {}

/** A commit for a refusal reason: 12 hex characters, or a fixed word, never raw provider text. */
function shortSha(value: unknown): string {
  if (typeof value !== 'string' || !value) return 'none'
  return /^[a-f0-9]{40}$/.test(value) ? value.slice(0, 12) : 'malformed'
}

/** A branch name for a refusal reason, quoted and bounded so it cannot forge the surrounding text. */
function quoted(value: unknown): string {
  if (typeof value !== 'string' || !value) return 'none'
  return JSON.stringify(value.length > 100 ? `${value.slice(0, 100)}...` : value)
}

/** The sanitized reason code an adapter attaches when the code host could not answer. */
function unavailableReason(error: unknown): string {
  const reason = (error as { reason?: unknown } | null)?.reason
  return typeof reason === 'string' && /^[a-z0-9_]{1,40}$/.test(reason) ? reason : 'unavailable'
}

/** Revalidate live delivery and recovery of the exact head captured at finish.
 * PR refs preserve squash-merged feature commits without requiring ancestry.
 *
 * The remote recovery reference is read through the code-hosting adapter with the squad's
 * connection, not `git ls-remote`: cleanup's sandbox exec carries no git credential and has no
 * environment channel, so private repositories could never be proven, and passing a token any
 * other way would put it in argv or shared files. Local git is only used for the configured
 * remote's identity, which must match the delivered code-host repository. */
export async function verifyWorktreeCleanupDelivery(
  input: {
    metadata: Record<string, unknown>
    mode: string
    deliveredHead: string | null
    repository: string
    squadId: string
    /** The base recorded in the ownership receipt at setup; local merge verifies against it. */
    baseBranch?: string
  },
  exec: RepositoryExec,
  registry: CodeHostingRegistry
): Promise<string> {
  function refuse(reason: string): never {
    throw new WorktreeDeliveryUnprovenError(reason)
  }
  const head = input.deliveredHead
  if (!head || !/^[a-f0-9]{40}$/.test(head)) refuse('No authoritative delivered head was captured; retain the worktree')
  if (input.mode === 'local-merge') return verifyLocalMergeCleanup(input, head!, exec, refuse)
  const binding = registry.resolve(input.metadata)
  if (!binding || !['reviewed-merge', 'auto-merge', 'direct-merge'].includes(input.mode))
    refuse('Cleanup requires independently verified code-host delivery')
  const { reference, adapter } = binding!
  const git = input.metadata.git as Record<string, unknown> | undefined
  const remote = git?.remote ?? 'origin'
  if (typeof remote !== 'string' || !/^[\w][\w.-]*$/.test(remote)) refuse('Git remote selection is invalid')
  for (const args of [
    ['remote', 'get-url', remote],
    ['remote', 'get-url', '--push', '--all', remote],
  ]) {
    const urls = (await exec(['git', '-C', input.repository, ...args])).trim().split('\n')
    const identity = urls.length === 1 ? codeHostFromRemote(urls[0]!) : undefined
    if (
      !identity ||
      identity.integration !== reference.integration ||
      identity.repository.toLowerCase() !== reference.repository.toLowerCase()
    )
      refuse('Git remote does not match the delivered code-host repository')
  }
  const base = git?.baseBranch
  if (typeof base !== 'string' || !base || typeof git?.branch !== 'string')
    refuse('Delivery branch bindings are incomplete')
  // A code host that could not answer (credential, network, rate limit, 5xx) refuses with that
  // fact and its reason code, so a transient failure never reads as a disproven delivery.
  async function read<T>(what: string, call: () => Promise<T>): Promise<T> {
    try {
      return await call()
    } catch (error) {
      return refuse(codeHostDidNotAnswer(what, unavailableReason(error)))
    }
  }
  let target: RecoveryTarget
  let targetName: string
  if (input.mode === 'direct-merge') {
    target = { branch: base as string }
    targetName = `branch ${quoted(base)}`
  } else {
    if (!reference.changeRequest) refuse('Delivery change request is missing')
    const number = reference.changeRequest!.number
    const change = await read(`Change request ${number}`, () =>
      adapter.changeRequest(reference, input.squadId, { distinguishUnavailable: true })
    )
    if (!change)
      refuse(
        `Merged change request no longer proves this exact delivered head: change request ${number} was not found or the squad's connection cannot read it`
      )
    if (!change!.merged || change!.headSha !== head || change!.baseBranch !== base)
      refuse(
        `Merged change request no longer proves this exact delivered head: change request ${number} reports ` +
          `merged ${change!.merged === true}, head ${shortSha(change!.headSha)}, base ${quoted(change!.baseBranch)}; ` +
          `cleanup expects merged true, head ${shortSha(head)}, base ${quoted(base)}`
      )
    if (change!.headBranch !== git!.branch)
      await verifyCommitMatchedDelivery(
        input,
        { branch: git!.branch as string, headBranch: change!.headBranch },
        head!,
        exec,
        refuse
      )
    target = { changeRequest: number }
    targetName = `the head ref of change request ${number}`
  }
  const remoteHead = await read(`Exact remote recovery reference (${targetName})`, () =>
    adapter.recoveryHead(reference, input.squadId, target)
  )
  if (!remoteHead || !/^[a-f0-9]{40}$/.test(remoteHead))
    refuse(`Exact remote recovery reference is unavailable: the code host reports no commit at ${targetName}`)
  if (input.mode === 'direct-merge') {
    // Verify containment in the immutable advertised commit, not a moving base.
    const contained = await read(`Containment of the delivered commit in ${targetName}`, () =>
      adapter.containsCommit(reference, input.squadId, remoteHead!, head!, { distinguishUnavailable: true })
    )
    if (!contained)
      refuse(
        `Remote base does not retain the delivered commit: ${targetName} at ${shortSha(remoteHead)} does not contain ${shortSha(head)}`
      )
  } else if (remoteHead !== head)
    refuse(
      `Remote recovery head differs from delivered head: ${targetName} is at ${shortSha(remoteHead)}, delivered ${shortSha(head)}`
    )
  return head!
}

/**
 * A delivery pull request pushed from a branch with another name proves this stream's delivery
 * only through what finish recorded when it proved the commit: the primary delivery entry must say
 * `matchedBy: 'commit'` for this exact merged head and this head branch. The stream's own branch
 * must also still point at that head, so a match recorded for a head that has since moved never
 * counts. The removal runner separately requires the worktree on that branch at that head with no
 * uncommitted or unpushed work.
 */
async function verifyCommitMatchedDelivery(
  input: { metadata: Record<string, unknown>; repository: string },
  names: { branch: string; headBranch: string },
  head: string,
  exec: RepositoryExec,
  refuse: (reason: string) => never
): Promise<void> {
  const primary = primaryDeliveryPullRequest(input.metadata)
  const recorded = primary ? readDeliveryState(input.metadata).pullRequests[primary.key] : undefined
  if (
    recorded?.matchedBy !== 'commit' ||
    recorded.state !== 'merged' ||
    recorded.headSha !== head ||
    recorded.headBranch !== names.headBranch
  )
    refuse('Merged change request comes from another branch and no commit match was recorded for this exact head')
  let branchHead: string
  try {
    await exec(['git', '-C', input.repository, 'check-ref-format', `refs/heads/${names.branch}`])
    branchHead = (
      await exec([
        'sh',
        '-c',
        'git -C "$1" rev-parse --verify --quiet "refs/heads/$2^{commit}" || printf missing',
        'ficus-cleanup',
        input.repository,
        names.branch,
      ])
    ).trim()
  } catch {
    return refuse('The stream branch could not be read; retain the worktree')
  }
  if (branchHead !== head) refuse('The stream branch has moved since its commit-matched delivery')
}

/**
 * Local merge has no code host to vouch for delivery, so the proof is local git in the squad
 * runtime: the delivered head must be contained in the recorded local base branch of the
 * registered repository right now. Any doubt (missing base, unknown commit, git error) retains.
 */
async function verifyLocalMergeCleanup(
  input: { metadata: Record<string, unknown>; repository: string; baseBranch?: string },
  head: string,
  exec: RepositoryExec,
  refuse: (reason: string) => never
): Promise<string> {
  const git = input.metadata.git as Record<string, unknown> | undefined
  // The receipt's base wins over editable metadata; older receipts fall back to metadata.
  const base = input.baseBranch ?? git?.baseBranch
  if (typeof base !== 'string' || !base || typeof git?.branch !== 'string')
    refuse('Delivery branch bindings are incomplete')
  if (base === git!.branch) refuse("The base branch is the stream's own branch; it cannot prove a merge")
  let status: string
  try {
    await exec(['git', '-C', input.repository, 'check-ref-format', `refs/heads/${base}`])
    status = (
      await exec([
        'sh',
        '-c',
        'base=$(git -C "$1" rev-parse --verify --quiet "refs/heads/$3^{commit}") || { printf missing; exit 0; }; git -C "$1" merge-base --is-ancestor "$2" "$base" >/dev/null 2>&1; printf %s "$?"',
        'ficus-cleanup',
        input.repository,
        head,
        base as string,
      ])
    ).trim()
  } catch {
    return refuse('Local base branch could not be read; retain the worktree')
  }
  if (status === 'missing') refuse('Local base branch no longer exists')
  if (status !== '0') refuse('Local base branch does not contain the delivered commit')
  return head
}

/**
 * The delivery procedure cleanup verifies: local git for a stream that finish verified as a local
 * merge (metadata.delivery.localMerge) or that still merges locally, the stream's own mode otherwise.
 */
export function cleanupDeliveryMode(stream: { completionMode: WorkStreamCompletionMode; metadata: unknown }) {
  if ((stream.metadata as { delivery?: { localMerge?: unknown } } | null)?.delivery?.localMerge) return 'local-merge'
  return effectiveCompletionMode(stream.completionMode, stream.metadata)
}
