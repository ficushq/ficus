/**
 * Delivery mode names. `reviewed-merge` and `auto-merge` describe the outcome a flow asks for;
 * whether a stream reaches it through a pull request or a local merge is decided per stream.
 * Their former names, `pr-merge` and `pr-auto-merge`, are accepted wherever a mode is read
 * (stored and customized flows, preset files, API and CLI input) and are never written.
 * `local-merge` is no longer a mode a flow selects: as input it reads as `auto-merge` (a stream with
 * no code host merges locally under either merge mode). Inside Core, `local-merge` remains only the
 * name of the local merge procedure that `effectiveCompletionMode` returns; it is never stored.
 *
 * This module imports nothing from the rest of the package so that `types.ts` and
 * `workflows.ts` can both depend on it.
 */

/** Former spellings, accepted wherever a mode is read and never written. */
export const FORMER_COMPLETION_MODE_NAMES = {
  'pr-merge': 'reviewed-merge',
  'pr-auto-merge': 'auto-merge',
  'local-merge': 'auto-merge',
} as const

export type FormerCompletionModeName = keyof typeof FORMER_COMPLETION_MODE_NAMES

/** Modes that finish when this stream's branch is merged, through a pull request or locally. */
export const MERGE_COMPLETION_MODES = ['reviewed-merge', 'auto-merge'] as const
export type MergeCompletionMode = (typeof MERGE_COMPLETION_MODES)[number]

/**
 * Both spellings of the merge modes, for SQL that reads stored JSON directly. `local-merge` is not
 * included: a flow still stored with it predates the conversion and keeps its old behaviour there.
 */
export const STORED_MERGE_COMPLETION_MODE_NAMES = ['reviewed-merge', 'auto-merge', 'pr-merge', 'pr-auto-merge'] as const

/** Returns the current name for a former one; every other value, of any type, is returned unchanged. */
export function canonicalCompletionMode<T>(value: T): T | MergeCompletionMode {
  if (typeof value === 'string' && Object.hasOwn(FORMER_COMPLETION_MODE_NAMES, value)) {
    return FORMER_COMPLETION_MODE_NAMES[value as FormerCompletionModeName]
  }
  return value
}

/**
 * Whether `mode` is reviewed-merge or auto-merge, in either spelling. The local merge procedure
 * (`local-merge`, as `effectiveCompletionMode` returns it) is not a merge mode.
 */
export function isMergeCompletionMode(mode: unknown): mode is MergeCompletionMode {
  return (STORED_MERGE_COMPLETION_MODE_NAMES as readonly unknown[]).includes(mode)
}

/**
 * The pr- spelling of a merge mode; every other value is returned unchanged. Used only to keep
 * workflow revision hashes stable across the rename; never serialized. (A flow converted from
 * local-merge to auto-merge changed its definition, so its revision changes too.)
 */
export function formerCompletionModeName(mode: string): string {
  if (mode === 'reviewed-merge') return 'pr-merge'
  if (mode === 'auto-merge') return 'pr-auto-merge'
  return mode
}
