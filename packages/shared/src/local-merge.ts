import { deliveryPullRequests, resolveCodeHostReference } from './code-hosting'
import { canonicalCompletionMode, isMergeCompletionMode, type MergeCompletionMode } from './completion-modes'
import type { EffectiveCompletionMode, WorkflowCompletion } from './workflows'

/**
 * Why a reviewed-merge or auto-merge stream merges locally instead of through a pull request:
 * - `no-github-connection`: the squad has no GitHub account assigned in any state, so no pull
 *   request can be opened or verified. An unhealthy account is still an account.
 * - `no-code-host-remote`: repository setup found no remote, or a remote that is clearly not a
 *   code host (a local path or a non-GitHub host). Unrecognised GitHub-like URLs do not count.
 * - `flow-selected-local-merge`: the stream started on a flow that selected local-merge, which is
 *   now read as auto-merge. It keeps that flow's behaviour until it finishes: it merges locally with
 *   no review until a delivery pull request is bound; a code host that repository setup recorded
 *   does not end it. Written only by migration 0280 and the
 *   reader of the pre-rename shape, never for a new stream.
 */
export type LocalMergeReason = 'no-github-connection' | 'no-code-host-remote' | 'flow-selected-local-merge'

/**
 * Recorded at `metadata.completion.merge` while a reviewed-merge or auto-merge stream merges
 * locally. `metadata.completion.mode` keeps the flow's own mode.
 */
export interface LocalMergeResolution {
  method: 'local'
  reason: LocalMergeReason
  resolvedAt: string
}

/** How a merge-mode stream merges, decided per stream. */
export type WorkStreamMergeMethod = 'pull-request' | 'local'

const REASONS: readonly LocalMergeReason[] = [
  'no-github-connection',
  'no-code-host-remote',
  'flow-selected-local-merge',
]

/**
 * The stored local merge record, or undefined when absent or malformed. Also reads the shapes
 * written before the delivery modes were renamed, as migration 0280 converts them, so a row the
 * migration did not reach behaves the same:
 * - `mode: 'local-merge'` with a `localMergeFallback` naming the flow's former mode;
 * - `mode: 'local-merge'` alone, a flow that selected local-merge itself, which is now auto-merge
 *   merging locally for the reason `flow-selected-local-merge` (binding a delivery pull request
 *   switches it).
 */
export function readLocalMergeResolution(metadata: unknown): LocalMergeResolution | undefined {
  const completion = readCompletion(metadata)
  if (!completion) return undefined
  const merge = completion.merge
  if (merge && typeof merge === 'object') {
    const { method, reason, resolvedAt } = merge as Record<string, unknown>
    if (method !== 'local' || !REASONS.includes(reason as LocalMergeReason)) return undefined
    return { method, reason: reason as LocalMergeReason, resolvedAt: typeof resolvedAt === 'string' ? resolvedAt : '' }
  }
  const legacy = readPreRenameRecord(completion)
  if (legacy) return { method: 'local', reason: legacy.reason, resolvedAt: legacy.resolvedAt }
  if (completion.mode === 'local-merge' && completion.localMergeFallback === undefined)
    return { method: 'local', reason: 'flow-selected-local-merge', resolvedAt: '' }
  return undefined
}

/**
 * The flow's own merge mode recorded in a pre-rename `completion.mode: 'local-merge'`: the current
 * name of `localMergeFallback.from` when the record is valid, else auto-merge (the mode an explicit
 * local-merge flow became). Undefined for every other shape.
 */
export function preRenameLocalMergeMode(metadata: unknown): MergeCompletionMode | undefined {
  const completion = readCompletion(metadata)
  if (!completion || completion.mode !== 'local-merge') return undefined
  return readPreRenameRecord(completion)?.mode ?? 'auto-merge'
}

function readCompletion(metadata: unknown): Record<string, unknown> | undefined {
  if (!metadata || typeof metadata !== 'object') return undefined
  const completion = (metadata as Record<string, unknown>).completion
  return completion && typeof completion === 'object' ? (completion as Record<string, unknown>) : undefined
}

function readPreRenameRecord(
  completion: Record<string, unknown>
): { mode: MergeCompletionMode; reason: LocalMergeReason; resolvedAt: string } | undefined {
  const record = completion.localMergeFallback
  if (!record || typeof record !== 'object') return undefined
  const { from, reason, resolvedAt } = record as Record<string, unknown>
  if (!isMergeCompletionMode(from)) return undefined
  const mode = canonicalCompletionMode(from)
  if (!REASONS.includes(reason as LocalMergeReason)) return undefined
  return { mode, reason: reason as LocalMergeReason, resolvedAt: typeof resolvedAt === 'string' ? resolvedAt : '' }
}

/**
 * Whether the stream already carries a delivery pull request: a bound codeHost.changeRequest or
 * a tracked pull request designated as delivery. Such a binding always wins over a local merge, so
 * a user who connects GitHub later and opens a pull request gets ordinary pull request delivery.
 */
export function hasDeliveryPullRequestBinding(metadata: unknown): boolean {
  return deliveryPullRequests(metadata).length > 0
}

/**
 * The procedure a stream actually follows. A reviewed-merge or auto-merge stream follows
 * `local-merge` (the local merge procedure) only while its recorded local merge still applies: no
 * delivery pull request is bound, and, for a repository without a code-host remote, no code host
 * has been bound since. Every other stream, including every stream without a record, keeps the
 * flow's mode. (A GitHub account connected later is re-evaluated at finish, which needs I/O.)
 * Former mode names are read as the current ones.
 */
export function effectiveCompletionMode(mode: WorkflowCompletion['mode'], metadata: unknown): EffectiveCompletionMode {
  const current = canonicalCompletionMode(mode)
  if (!isMergeCompletionMode(current)) return current
  const resolution = readLocalMergeResolution(metadata)
  if (!resolution) return current
  if (hasDeliveryPullRequestBinding(metadata)) return current
  if (resolution.reason === 'no-code-host-remote' && resolveCodeHostReference(metadata)) return current
  return 'local-merge'
}

/** `completion` with its mode replaced by the effective one, for consumers that take the whole object. */
export function effectiveCompletion<T extends Pick<WorkflowCompletion, 'mode'>>(
  completion: T,
  metadata: unknown
): Omit<T, 'mode'> & { mode: EffectiveCompletionMode } {
  const mode = effectiveCompletionMode(completion.mode, metadata)
  return mode === completion.mode ? completion : { ...completion, mode }
}

/**
 * How a stream merges: for reviewed-merge and auto-merge, `local` while the local merge applies or
 * once finish has recorded a verified local merge (`metadata.delivery.localMerge`, which worktree
 * cleanup also trusts), and `pull-request` otherwise; undefined for every other mode, including
 * direct-merge, which names its own method. The recorded merge is what happened, so a finished
 * stream keeps showing it even if a code host was recorded for the repository afterwards; a bound
 * delivery pull request still wins, as it does everywhere else.
 */
export function mergeMethod(mode: WorkflowCompletion['mode'], metadata: unknown): WorkStreamMergeMethod | undefined {
  const current = canonicalCompletionMode(mode)
  if (!isMergeCompletionMode(current)) return undefined
  if (hasRecordedLocalMerge(metadata) && !hasDeliveryPullRequestBinding(metadata)) return 'local'
  return effectiveCompletionMode(current, metadata) === 'local-merge' ? 'local' : 'pull-request'
}

function hasRecordedLocalMerge(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== 'object') return false
  const delivery = (metadata as Record<string, unknown>).delivery
  if (!delivery || typeof delivery !== 'object') return false
  const localMerge = (delivery as Record<string, unknown>).localMerge
  return !!localMerge && typeof localMerge === 'object'
}

/**
 * Whether a merge in this mode needs a person: reviewed-merge always, auto-merge unless the
 * squad's `allowAutoMerge` policy is exactly true, every other mode never. The single statement
 * of that policy.
 */
export function mergeRequiresPerson(
  mode: WorkflowCompletion['mode'],
  policies: { allowAutoMerge?: unknown } | null | undefined
): boolean {
  const current = canonicalCompletionMode(mode)
  if (current === 'reviewed-merge') return true
  if (current === 'auto-merge') return policies?.allowAutoMerge !== true
  return false
}

/**
 * Whether this stream's local merge must be approved by a person before anything is merged. `mode`
 * is the flow definition's own mode and `policies` the squad's live `metadata.policies`.
 *
 * - A reviewed-merge stream that merges locally always needs the review: its flow asks for a
 *   human-approved merge, and without a code host nobody else would see the change.
 * - An auto-merge stream that merges locally needs it unless `allowAutoMerge` is explicitly true,
 *   exactly as auto-merge on a code host needs that policy.
 * - A stream that started on a flow which selected local-merge (reason `flow-selected-local-merge`)
 *   keeps that flow's old behaviour until it finishes: no review, as the product owner decided.
 * - Every other mode, and the local merge procedure name itself, never needs one here.
 */
export function localMergeNeedsReview(
  mode: WorkflowCompletion['mode'],
  metadata: unknown,
  policies: { allowAutoMerge?: unknown } | null | undefined
): boolean {
  const current = canonicalCompletionMode(mode)
  if (!isMergeCompletionMode(current)) return false
  if (effectiveCompletionMode(current, metadata) !== 'local-merge') return false
  if (readLocalMergeResolution(metadata)?.reason === 'flow-selected-local-merge') return false
  return mergeRequiresPerson(current, policies)
}

/** People-facing explanation of a local merge, used in create warnings and delivery instructions. */
export function describeLocalMerge(
  mode: MergeCompletionMode,
  resolution: Pick<LocalMergeResolution, 'reason'>
): string {
  const why =
    resolution.reason === 'no-github-connection'
      ? 'this squad has no GitHub account connected'
      : resolution.reason === 'flow-selected-local-merge'
        ? 'this stream started when its flow selected local-merge'
        : "this stream's repository has no supported code-host remote"
  const review =
    resolution.reason === 'flow-selected-local-merge'
      ? " It keeps its flow's former behaviour until it finishes, so no review is needed before the merge."
      : mode === 'reviewed-merge'
        ? ' A person reviews the changes, which Ficus computes from the branch, and approves the exact commit before anything is merged.'
        : " Unless the squad's policies.allowAutoMerge is true, a person reviews the changes, which Ficus computes from the branch, and approves the exact commit before anything is merged."
  return `This flow delivers with ${mode}. Because ${why}, this stream merges locally instead of through a pull request: the delivery participant merges the stream's branch into its local base branch and finish verifies that with local git.${review} Binding a pull request later (codeHost.changeRequest, or a tracked delivery pull request)${resolution.reason === 'no-code-host-remote' ? ' or a code host (codeHost)' : resolution.reason === 'no-github-connection' ? ', or connecting a GitHub account before the local merge,' : ''} switches it to a pull request.`
}

/** The create-time notice for a stream that merges locally; empty otherwise. */
export function localMergeWarnings(mode: WorkflowCompletion['mode'], metadata: unknown): string[] {
  const current = canonicalCompletionMode(mode)
  const resolution = readLocalMergeResolution(metadata)
  return resolution && isMergeCompletionMode(current) && effectiveCompletionMode(current, metadata) === 'local-merge'
    ? [describeLocalMerge(current, resolution)]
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
