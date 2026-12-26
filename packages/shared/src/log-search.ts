/**
 * The time range and pattern of a `ficus system logs` search. The CLI checks
 * them before it connects; the server resolves them again against its own clock.
 */

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS
const UNIT_MS: Record<string, number> = { s: 1000, m: MINUTE_MS, h: HOUR_MS, d: DAY_MS }

/** The widest range one search may cover. */
export const LOG_SEARCH_MAX_RANGE_DAYS = 7
/** The range searched when `since` is not given. */
export const LOG_SEARCH_DEFAULT_RANGE_HOURS = 24
/** The longest `grep` pattern accepted. */
export const LOG_SEARCH_MAX_PATTERN_LENGTH = 256

export interface LogSearchInput {
  since?: string
  until?: string
  grep?: string
}

export interface LogSearch {
  sinceMs: number
  untilMs: number
  grep?: string
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/

/** A duration before now (`90s`, `30m`, `24h`, `7d`) or an ISO time. ISO times without a zone are UTC, like the logs. */
export function parseLogTime(value: string, name: string, nowMs: number): number {
  const text = value.trim()
  const duration = /^(\d{1,9})([smhd])$/.exec(text)
  if (duration) return nowMs - Number(duration[1]) * UNIT_MS[duration[2]!]!
  const iso = ISO_TIME.exec(text)
  const time = iso ? Date.parse(iso[1] && !iso[4] ? `${text}Z` : text) : Number.NaN
  if (Number.isNaN(time)) {
    throw new Error(
      `Invalid ${name} value: ${JSON.stringify(value.slice(0, 60))}. ` +
        'Use a duration such as 30m, 24h or 7d, or an ISO time such as 2026-12-25T08:00Z.'
    )
  }
  return time
}

/**
 * Accept only patterns `grep -E` matches in linear time and bounded memory:
 * back-references make it backtrack, and nested repeat counts can expand to
 * gigabytes.
 */
export function assertLogPattern(pattern: string): void {
  if (!pattern) throw new Error('The grep pattern is empty.')
  if (pattern.length > LOG_SEARCH_MAX_PATTERN_LENGTH) {
    throw new Error(`The grep pattern is longer than ${LOG_SEARCH_MAX_PATTERN_LENGTH} characters.`)
  }
  if (/[\0\r\n]/.test(pattern)) throw new Error('The grep pattern must be a single line.')
  // Drop escaped characters first, so \\1 (a backslash, then 1) and \{2} are not mistaken for the real thing.
  const unescaped = pattern.replace(/\\[^1-9]/g, '')
  if (/\\[1-9]/.test(unescaped)) {
    throw new Error(
      'Back-references such as \\1 are not supported in the grep pattern because they can take very long.'
    )
  }
  if (/\{(\d+(,\d*)?|,\d+)\}/.test(unescaped)) {
    throw new Error(
      'Repeat counts such as {3} are not supported in the grep pattern because they can use a lot of memory. ' +
        'Use * or +, repeat the part, or write \\{ for a literal brace.'
    )
  }
}

export function resolveLogSearch(input: LogSearchInput, nowMs: number): LogSearch {
  // Nothing newer than now exists, so a future end is the same search.
  const untilMs = input.until === undefined ? nowMs : Math.min(parseLogTime(input.until, 'until', nowMs), nowMs)
  const sinceMs =
    input.since === undefined
      ? untilMs - LOG_SEARCH_DEFAULT_RANGE_HOURS * HOUR_MS
      : parseLogTime(input.since, 'since', nowMs)
  if (sinceMs >= untilMs) throw new Error('The since time must be before the until time, and in the past.')
  if (untilMs - sinceMs > LOG_SEARCH_MAX_RANGE_DAYS * DAY_MS) {
    throw new Error(
      `The time range is longer than ${LOG_SEARCH_MAX_RANGE_DAYS} days. Search it in parts with since and until.`
    )
  }
  if (input.grep === undefined) return { sinceMs, untilMs }
  assertLogPattern(input.grep)
  return { sinceMs, untilMs, grep: input.grep }
}
