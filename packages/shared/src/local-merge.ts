import { deliveryPullRequests, resolveCodeHostReference } from './code-hosting'
import { PULL_REQUEST_MERGE_COMPLETION_MODES, type WorkflowCompletion } from './workflows'

/**
 * Why a pull request flow delivers by local merge instead:
 * - `no-github-connection`: the squad has no GitHub account assigned in any state, so no pull
 *   request can be opened or verified. An unhealthy account is still an account.
 * - `no-code-host-remote`: repository setup found no remote, or a remote that is clearly not a
 *   code host (a local path or a non-GitHub host). Unrecognised GitHub-like URLs do not count.
 */
export type LocalMergeFallbackReason = 'no-github-connection' | 'no-code-host-remote'

/**
 * Recorded at `metadata.completion.localMergeFallback` when a pull request flow resolves to
 * local-merge. `from` is the flow's own mode, so the original policy is never lost.
 */
export interface LocalMergeFallback {
  from: 'pr-merge' | 'pr-auto-merge'
  reason: LocalMergeFallbackReason
  resolvedAt: string
}

const REASONS: readonly LocalMergeFallbackReason[] = ['no-github-connection', 'no-code-host-remote']

/** The stored fallback record, or undefined when absent or malformed. */
export function readLocalMergeFallback(metadata: unknown): LocalMergeFallback | undefined {
  if (!metadata || typeof metadata !== 'object') return undefined
  const completion = (metadata as Record<string, unknown>).completion
  if (!completion || typeof completion !== 'object') return undefined
  const fallback = (completion as Record<string, unknown>).localMergeFallback
  if (!fallback || typeof fallback !== 'object') return undefined
  const { from, reason, resolvedAt } = fallback as Record<string, unknown>
  if (from !== 'pr-merge' && from !== 'pr-auto-merge') return undefined
  if (!REASONS.includes(reason as LocalMergeFallbackReason)) return undefined
  return {
    from,
    reason: reason as LocalMergeFallbackReason,
    resolvedAt: typeof resolvedAt === 'string' ? resolvedAt : '',
  }
}

/**
 * Whether the stream already carries a delivery pull request: a bound codeHost.changeRequest or
 * a tracked pull request designated as delivery. Such a binding always wins over the fallback, so
 * a user who connects GitHub later and opens a pull request gets ordinary pull request delivery.
 */
export function hasDeliveryPullRequestBinding(metadata: unknown): boolean {
  return deliveryPullRequests(metadata).length > 0
}

/**
 * The completion mode a stream actually delivers with. A pull request flow resolves to local-merge
 * only while its recorded fallback still applies: it matches the flow's mode, no delivery pull
 * request is bound, and, for a repository without a code-host remote, no code host has been bound
 * since. Every other stream, including every stream without a fallback record, keeps the flow's
 * mode unchanged. (A GitHub account connected later is re-evaluated at finish, which needs I/O.)
 */
export function effectiveCompletionMode(
  mode: WorkflowCompletion['mode'],
  metadata: unknown
): WorkflowCompletion['mode'] {
  if (!PULL_REQUEST_MERGE_COMPLETION_MODES.includes(mode)) return mode
  const fallback = readLocalMergeFallback(metadata)
  if (!fallback || fallback.from !== mode) return mode
  if (hasDeliveryPullRequestBinding(metadata)) return mode
  if (fallback.reason === 'no-code-host-remote' && resolveCodeHostReference(metadata)) return mode
  return 'local-merge'
}

/** `completion` with its mode replaced by the effective one, for consumers that take the whole object. */
export function effectiveCompletion<T extends Pick<WorkflowCompletion, 'mode'>>(completion: T, metadata: unknown): T {
  const mode = effectiveCompletionMode(completion.mode, metadata)
  return mode === completion.mode ? completion : { ...completion, mode }
}

/**
 * Whether this stream's local merge must be approved by a person before anything is merged. `mode`
 * is the flow definition's own mode and `policies` the squad's live `metadata.policies`.
 *
 * - A pr-merge flow that resolved to local merge always needs the review: its flow asks for a
 *   human-merged delivery, and without a code host nobody else would see the change.
 * - A pr-auto-merge flow that resolved to local merge needs it unless `allowAutoMerge` is
 *   explicitly true, exactly as auto-merge on a code host needs that policy.
 * - A flow that selects local-merge explicitly, and every other mode, is unchanged.
 */
export function localMergeNeedsReview(
  mode: WorkflowCompletion['mode'],
  metadata: unknown,
  policies: { allowAutoMerge?: unknown } | null | undefined
): boolean {
  if (mode !== 'pr-merge' && mode !== 'pr-auto-merge') return false
  if (effectiveCompletionMode(mode, metadata) !== 'local-merge') return false
  return mode === 'pr-merge' || policies?.allowAutoMerge !== true
}

/** People-facing explanation of a fallback, used in create warnings and delivery instructions. */
export function describeLocalMergeFallback(fallback: Pick<LocalMergeFallback, 'from' | 'reason'>): string {
  const why =
    fallback.reason === 'no-github-connection'
      ? 'this squad has no GitHub account connected'
      : "this stream's repository has no supported code-host remote"
  const review =
    fallback.from === 'pr-merge'
      ? ' A person reviews the changes, which Ficus computes from the branch, and approves the exact commit before anything is merged.'
      : " Unless the squad's policies.allowAutoMerge is true, a person reviews the changes, which Ficus computes from the branch, and approves the exact commit before anything is merged."
  return `This flow delivers with ${fallback.from}, but ${why}, so this stream delivers by local merge instead: the delivery participant merges the stream's branch into its local base branch and finish verifies that with local git.${review} Binding a pull request later (codeHost.changeRequest, or a tracked delivery pull request)${fallback.reason === 'no-code-host-remote' ? ' or a code host (codeHost)' : ', or connecting a GitHub account before the local merge,'} switches it back to ${fallback.from}.`
}

/** The create-time notice for a stream that resolved to local merge; empty otherwise. */
export function localMergeFallbackWarnings(metadata: unknown): string[] {
  const fallback = readLocalMergeFallback(metadata)
  return fallback && effectiveCompletionMode(fallback.from, metadata) === 'local-merge'
    ? [describeLocalMergeFallback(fallback)]
    : []
}

/**
 * Whether a remote URL is clearly not GitHub: a local path or file URL, or a host with a domain
 * that does not mention GitHub. SSH host aliases (no dot, such as `github-work`), any host naming
 * GitHub, and anything unparseable are not clearly anything, so they keep pull request delivery.
 */
export function remoteIsClearlyNotGitHub(url: string): boolean {
  const value = url.trim()
  if (!value) return false
  if (value.startsWith('/') || value.startsWith('./') || value.startsWith('../') || /^file:\/\//i.test(value))
    return true
  let host: string | undefined
  const scheme = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?(\[[^\]]+\]|[^/:?#]+)/i.exec(value)
  if (scheme) host = scheme[1]
  else {
    // scp-like syntax: [user@]host:path, where host has no slash before the colon.
    const scp = /^(?:[^@/]+@)?([^/:]+):/.exec(value)
    if (scp) host = scp[1]
  }
  if (!host) return false
  if (/github/i.test(host)) return false
  return host.includes('.')
}

/** What repository setup observed about the selected remote: none, or one that is clearly not GitHub. */
export function setupFoundNoCodeHostRemote(metadata: unknown): boolean {
  const git = (metadata as { git?: Record<string, unknown> } | null)?.git
  if (!git || typeof git.repository !== 'string' || !git.repository) return false
  return git.remote === undefined || git.remoteCodeHost === 'none'
}
