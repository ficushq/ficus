import type { CompactionResult } from '@earendil-works/pi-coding-agent'

export type PrecompactionLifecycleKind =
  'started' | 'succeeded' | 'failed' | 'aborted' | 'superseded' | 'consumed' | 'rejected'

/** Why a ready (baked) result was not served to pi's compaction. */
export type PrecompactionRejectReason = 'model' | 'settings' | 'cutpoint' | 'latestCompaction' | 'prefix'

/**
 * Why a bake was not attempted: there was no model, nothing after the last compaction that pi
 * would cut (`prepareCompaction` found nothing), or no usable auth. Reported as `rejected`.
 */
export type PrecompactionBakeRejectReason = 'no-model' | 'nothing-to-compact' | 'no-auth'

/**
 * Why an attempted bake produced no result. Reported as `failed`.
 * - `aborted`: the bake's signal was aborted before or during the summarize call.
 * - `internal-error`: a Ficus internal execution error from the summarize call.
 * - `provider-error`: the provider refused the call (the message names the classification).
 * - `failover-stopped`: a failover candidate was tried and failed, or its switch could not complete.
 * - `compact-error`: any other error from the summarize call.
 * - `timeout`, `thrown`, `empty-result`: set by the controller (wall-clock cap, the bake threw,
 *   or the bake resolved nothing).
 */
export type PrecompactionBakeFailureReason =
  | 'aborted'
  | 'internal-error'
  | 'provider-error'
  | 'failover-stopped'
  | 'compact-error'
  | 'timeout'
  | 'thrown'
  | 'empty-result'

const BAKE_REJECT_REASONS: ReadonlySet<string> = new Set<PrecompactionBakeRejectReason>([
  'no-model',
  'nothing-to-compact',
  'no-auth',
])

export function isBakeRejectReason(
  reason: PrecompactionBakeRejectReason | PrecompactionBakeFailureReason
): reason is PrecompactionBakeRejectReason {
  return BAKE_REJECT_REASONS.has(reason)
}

/** A bake that produced no compaction, with a stable reason code and a short message when there is one. */
export interface PrecompactionBakeMiss {
  miss: PrecompactionBakeRejectReason | PrecompactionBakeFailureReason
  message?: string
}

const MAX_MESSAGE_CHARS = 300

/** One line, bounded: error messages go into log lines, never prompt contents or credentials. */
export function missMessage(error: unknown): string | undefined {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : undefined
  if (!raw) return undefined
  const line = raw.replace(/\s+/g, ' ').trim()
  if (!line) return undefined
  return line.length > MAX_MESSAGE_CHARS ? `${line.slice(0, MAX_MESSAGE_CHARS)}…` : line
}

export interface PrecompactionLifecycleStats {
  contextTokens: number
  contextWindow: number
  reserveTokens: number
  earlyMarginTokens: number
}

export interface PrecompactionLifecycleResult {
  tokensBefore?: number
  firstKeptEntryId?: string
}

export type PrecompactionLifecycleEvent =
  | ({ kind: 'started' } & PrecompactionLifecycleStats)
  | ({ kind: 'succeeded'; elapsedMs: number; result?: PrecompactionLifecycleResult } & PrecompactionLifecycleStats)
  | ({
      kind: 'failed'
      elapsedMs: number
      reason: PrecompactionBakeFailureReason
      /** The error message, when there is one. */
      error?: string
    } & PrecompactionLifecycleStats)
  | ({ kind: 'aborted'; elapsedMs: number } & PrecompactionLifecycleStats)
  | ({ kind: 'superseded'; elapsedMs: number } & PrecompactionLifecycleStats)
  | { kind: 'consumed'; firstKeptEntryId: string }
  | { kind: 'rejected'; reason: PrecompactionRejectReason }
  | ({
      kind: 'rejected'
      reason: PrecompactionBakeRejectReason
      message?: string
      /** Set when the bake had started (and a started message was shown); absent for a pre-start check. */
      elapsedMs?: number
      /** Set only for `nothing-to-compact`: the context is above pi's compaction trigger, yet there is nothing to cut. */
      aboveTrigger?: boolean
    } & PrecompactionLifecycleStats)

export function compactionResultDebug(result: CompactionResult): PrecompactionLifecycleResult {
  return {
    tokensBefore: result.tokensBefore,
    firstKeptEntryId: result.firstKeptEntryId,
  }
}

/** Shown once when the context is above the compaction trigger but nothing after the last compaction can be cut. */
export const PRECOMPACTION_STUCK_MESSAGE =
  'Precompaction cannot reduce the context: it is above the compaction limit, but nothing since the last compaction can be summarized. Compact or reset the session if this persists.'

export function formatPrecompactionSystemMessage(event: PrecompactionLifecycleEvent): string | undefined {
  switch (event.kind) {
    case 'started':
      return 'Precompaction started'
    case 'succeeded':
      return 'Precompaction finished'
    case 'failed':
      return event.reason === 'timeout' ? 'Precompaction timed out' : 'Precompaction failed'
    case 'aborted':
      return 'Precompaction cancelled'
    case 'superseded':
      return 'Precompaction stopped — compacting now'
    case 'rejected':
      if (!('contextTokens' in event)) return undefined // a ready result was not served; log-only
      // Stuck above the trigger is shown whether or not a bake started; otherwise a started bake
      // needs a closing message and a pre-start check shows nothing.
      if (event.aboveTrigger) return PRECOMPACTION_STUCK_MESSAGE
      if (event.elapsedMs !== undefined) return 'Precompaction skipped'
      return undefined
    case 'consumed':
      return undefined // log-only; never shown as a chat system message
  }
}

export function formatPrecompactionLogLine(event: PrecompactionLifecycleEvent): string {
  if (event.kind === 'consumed') return `Precompaction consumed firstKeptEntryId=${event.firstKeptEntryId}`
  if (event.kind === 'rejected' && !('contextTokens' in event)) return `Precompaction rejected reason=${event.reason}`

  const earlyThreshold = event.contextWindow - event.reserveTokens - event.earlyMarginTokens
  const parts = [
    `Precompaction ${event.kind}`,
    ...(event.kind === 'failed' || event.kind === 'rejected' ? [`reason=${event.reason}`] : []),
    `contextTokens=${event.contextTokens}`,
    `contextWindow=${event.contextWindow}`,
    `reserveTokens=${event.reserveTokens}`,
    `earlyMarginTokens=${event.earlyMarginTokens}`,
    `earlyThreshold=${earlyThreshold}`,
  ]

  if ('elapsedMs' in event && event.elapsedMs !== undefined) {
    parts.push(`elapsedMs=${Math.round(event.elapsedMs)}`)
  }

  if (event.kind === 'succeeded' && event.result) {
    if (event.result.tokensBefore !== undefined) parts.push(`tokensBefore=${event.result.tokensBefore}`)
    if (event.result.firstKeptEntryId) parts.push(`firstKeptEntryId=${event.result.firstKeptEntryId}`)
  }

  if (event.kind === 'rejected' && event.aboveTrigger) parts.push('aboveTrigger=true')
  // Last, because a message may contain spaces.
  if (event.kind === 'failed' && event.error) parts.push(`error=${event.error}`)
  if (event.kind === 'rejected' && event.message) parts.push(`error=${event.message}`)

  return parts.join(' ')
}
