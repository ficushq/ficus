/**
 * Instance setting for the pi hard-compaction ceiling. Kept free of runtime
 * imports so the settings registry (`services/settings/store.ts`) can import
 * the key and validator without an import cycle.
 */

export const COMPACTION_CEILING_SETTING_KEY = 'COMPACTION_CEILING_TOKENS'

/** Default ceiling: 1M-token windows compact once context passes 800k. */
export const DEFAULT_COMPACTION_CEILING_TOKENS = 800_000

/**
 * Lowest accepted ceiling. Below about 100k a compaction would keep firing
 * soon after the previous one (pi keeps the most recent 20k tokens plus the
 * summary), so lower values are rejected rather than silently thrashing.
 */
export const MIN_COMPACTION_CEILING_TOKENS = 100_000

/** Highest accepted ceiling; anything above every real context window is a typo, not a policy. */
export const MAX_COMPACTION_CEILING_TOKENS = 10_000_000

/** Write-boundary validator: an error message for a rejected value, or `null`. */
export function compactionCeilingError(value: string): string | null {
  const trimmed = value.trim()
  const n = Number(trimmed)
  return /^\d+$/.test(trimmed) && n >= MIN_COMPACTION_CEILING_TOKENS && n <= MAX_COMPACTION_CEILING_TOKENS
    ? null
    : `Use a whole number of tokens from ${MIN_COMPACTION_CEILING_TOKENS.toLocaleString('en-US')} to ${MAX_COMPACTION_CEILING_TOKENS.toLocaleString('en-US')}.`
}

/**
 * The ceiling to apply for a stored setting value (already parsed by
 * `getTyped`). Falls back to the default for anything outside the accepted
 * range; the write boundary validates, so this only guards a hand-edited row.
 */
export function resolveCompactionCeiling(value: unknown): number {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_COMPACTION_CEILING_TOKENS &&
    value <= MAX_COMPACTION_CEILING_TOKENS
    ? value
    : DEFAULT_COMPACTION_CEILING_TOKENS
}
