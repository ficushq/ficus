import type { SpendBreakdown, SpendDimension, SpendTokenSplit } from '@ficus/shared'
import { formatSpend } from '../decisionUi'

export { formatSpend, formatUsd } from '../decisionUi'

export const SPEND_TABS = ['spend', 'tokens', 'compare'] as const
export type SpendTab = (typeof SPEND_TABS)[number]

export const SPEND_PERIODS = ['7d', '30d', 'month', 'last-month', '90d', 'custom'] as const
export type SpendPeriod = (typeof SPEND_PERIODS)[number]

export const SPEND_PERIOD_LABELS: Record<SpendPeriod, string> = {
  '7d': '7 days',
  '30d': '30 days',
  month: 'This month',
  'last-month': 'Last month',
  '90d': '90 days',
  custom: 'Custom',
}

const DAY_MS = 24 * 60 * 60 * 1000

/** YYYY-MM-DD for a UTC day. */
export function utcDay(time: number): string {
  return new Date(time).toISOString().slice(0, 10)
}

/**
 * A period as a `[from, to)` range of whole UTC days, including today. `custom` uses the given first and
 * last days (inclusive).
 */
export function periodRange(
  period: SpendPeriod,
  now: Date,
  custom?: { from: string; to: string }
): { from: string; to: string } {
  const today = Math.floor(now.getTime() / DAY_MS) * DAY_MS
  const tomorrow = today + DAY_MS
  const year = now.getUTCFullYear()
  const month = now.getUTCMonth()
  const iso = (time: number) => new Date(time).toISOString()
  switch (period) {
    case '7d':
      return { from: iso(today - 6 * DAY_MS), to: iso(tomorrow) }
    case '30d':
      return { from: iso(today - 29 * DAY_MS), to: iso(tomorrow) }
    case '90d':
      return { from: iso(today - 89 * DAY_MS), to: iso(tomorrow) }
    case 'month':
      return { from: iso(Date.UTC(year, month, 1)), to: iso(Date.UTC(year, month + 1, 1)) }
    case 'last-month':
      return { from: iso(Date.UTC(year, month - 1, 1)), to: iso(Date.UTC(year, month, 1)) }
    case 'custom': {
      const from = custom?.from ? Date.parse(`${custom.from}T00:00:00Z`) : today - 29 * DAY_MS
      const last = custom?.to ? Date.parse(`${custom.to}T00:00:00Z`) : today
      return { from: iso(from), to: iso(Math.max(last, from) + DAY_MS) }
    }
  }
}

/** Every UTC day in `[from, to)`, so a chart shows days without calls as empty. */
export function daysInRange(from: string, to: string): string[] {
  const days: string[] = []
  for (let time = Date.parse(from); time < Date.parse(to); time += DAY_MS) days.push(utcDay(time))
  return days
}

export function formatTokens(tokens: number): string {
  if (tokens >= 1e9) return `${(tokens / 1e9).toFixed(1)}B`
  if (tokens >= 1e6) return `${(tokens / 1e6).toFixed(1)}M`
  if (tokens >= 1e3) return `${(tokens / 1e3).toFixed(1)}k`
  return String(tokens)
}

/** The four kinds of token, in the order they are shown and stacked. Each has its own chart color. */
export const TOKEN_KINDS = [
  { key: 'inputTokens', label: 'Uncached input', short: 'uncached', chartColor: '--graph-chart-category-2' },
  { key: 'cacheReadTokens', label: 'Cache read', short: 'read', chartColor: '--graph-chart-category-1' },
  { key: 'cacheWriteTokens', label: 'Cache write', short: 'write', chartColor: '--graph-chart-category-4' },
  { key: 'outputTokens', label: 'Output', short: 'output', chartColor: '--graph-chart-category-7' },
] as const satisfies ReadonlyArray<{ key: keyof SpendTokenSplit; label: string; short: string; chartColor: string }>

export function totalTokens(split: SpendTokenSplit): number {
  return TOKEN_KINDS.reduce((sum, kind) => sum + split[kind.key], 0)
}

/** The share of prompt tokens read from cache, or a dash when there were no prompt tokens. */
export function formatCacheHitRate(split: SpendTokenSplit): string {
  const prompt = split.inputTokens + split.cacheReadTokens + split.cacheWriteTokens
  return prompt > 0 ? `${((split.cacheReadTokens / prompt) * 100).toFixed(1)}%` : '—'
}

/**
 * List cost per million tokens of any kind, or a dash when there is nothing to divide: no tokens, or no
 * call with a known price. Billed cost would mislead here, because subscription calls bill $0.
 */
export function formatEffectivePrice(split: SpendTokenSplit & { listUsd: number; approximate: boolean }): string {
  const tokens = totalTokens(split)
  if (tokens === 0 || (split.listUsd === 0 && split.approximate)) return '—'
  return formatSpend((split.listUsd / tokens) * 1e6, split.approximate)
}

/** Amounts, counts and shares never break inside (a "≈" stays with its amount), with a gap before each. */
export const FIGURE = 'whitespace-nowrap pl-3 text-right tabular-nums'
/** Columns shown from `sm` up; on a phone their figures sit under the row's label. */
export const WIDE_ONLY = 'hidden sm:table-cell'

export const DIMENSION_LABELS: Record<SpendDimension, string> = {
  feature: 'Feature',
  provider: 'Provider',
  model: 'Model',
  account: 'Account',
  billing: 'Billing',
  squad: 'Squad',
  workStream: 'Work stream',
  agent: 'Agent',
  user: 'Person',
}

/** How a breakdown is grouped. Both tabs share one choice. */
export interface SpendGrouping {
  by: SpendDimension
  by2?: SpendDimension
  onByChange: (dimension: SpendDimension) => void
  onBy2Change: (dimension: SpendDimension | undefined) => void
}

export type SpendAddFilter = (dimension: SpendDimension, key: string | null, label?: string) => void

/** A table's filter handler that names the filter after the clicked row. */
export function filterFrom(source: SpendBreakdown | undefined, addFilter: SpendAddFilter) {
  return (dimension: SpendDimension, key: string | null) => {
    if (!source) return addFilter(dimension, key)
    const first = dimension === source.by
    const row = source.rows.find((candidate) => (first ? candidate.key : candidate.key2) === key)
    addFilter(dimension, key, first ? row?.label : row?.label2)
  }
}

export const SPEND_APPROXIMATE_NOTE =
  "Some calls' costs are estimates: a provider didn't report its tokens, a price isn't known, or the call was recorded before costs were tracked by model."
