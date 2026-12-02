import { deliveryPullRequests } from './code-hosting'
import { PULL_REQUEST_MERGE_COMPLETION_MODES, type WorkflowCompletion } from './workflows'

/**
 * Why a pull request flow delivers by local merge instead:
 * - `no-github-connection`: the squad has no GitHub account assigned, so no pull request can be
 *   opened or verified.
 * - `no-code-host-remote`: the stream's repository was set up without a supported code-host
 *   remote (for example a local repository with no remote, or a non-GitHub remote).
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
 * only while its recorded fallback matches the flow's mode and no delivery pull request is bound.
 * Every other stream, including every stream without a fallback record, keeps the flow's mode
 * unchanged.
 */
export function effectiveCompletionMode(
  mode: WorkflowCompletion['mode'],
  metadata: unknown
): WorkflowCompletion['mode'] {
  if (!PULL_REQUEST_MERGE_COMPLETION_MODES.includes(mode)) return mode
  const fallback = readLocalMergeFallback(metadata)
  if (!fallback || fallback.from !== mode) return mode
  return hasDeliveryPullRequestBinding(metadata) ? mode : 'local-merge'
}

/** `completion` with its mode replaced by the effective one, for consumers that take the whole object. */
export function effectiveCompletion<T extends Pick<WorkflowCompletion, 'mode'>>(completion: T, metadata: unknown): T {
  const mode = effectiveCompletionMode(completion.mode, metadata)
  return mode === completion.mode ? completion : { ...completion, mode }
}

/** People-facing explanation of a fallback, used in create warnings and delivery instructions. */
export function describeLocalMergeFallback(fallback: Pick<LocalMergeFallback, 'from' | 'reason'>): string {
  const why =
    fallback.reason === 'no-github-connection'
      ? 'this squad has no GitHub account connected'
      : "this stream's repository has no supported code-host remote"
  return `This flow delivers with ${fallback.from}, but ${why}, so this stream delivers by local merge instead: the delivery participant merges the stream's branch into its local base branch and finish verifies that with local git. A pull request bound to the stream later (codeHost.changeRequest, or a tracked delivery pull request) switches it back to ${fallback.from}.`
}

/** The create-time notice for a stream that resolved to local merge; empty otherwise. */
export function localMergeFallbackWarnings(metadata: unknown): string[] {
  const fallback = readLocalMergeFallback(metadata)
  return fallback && effectiveCompletionMode(fallback.from, metadata) === 'local-merge'
    ? [describeLocalMergeFallback(fallback)]
    : []
}
