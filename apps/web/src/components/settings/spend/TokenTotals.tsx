import type { SpendTotals } from '@ficus/shared'
import {
  formatCacheHitRate,
  formatEffectivePrice,
  formatTokens,
  SPEND_APPROXIMATE_NOTE,
  TOKEN_KINDS,
  totalTokens,
} from './spendUi'

/** The period's tokens by kind, how much of the prompts came from cache, and what a token cost at list price. */
export function TokenTotals({ totals, periodLabel }: { totals: SpendTotals; periodLabel: string }) {
  const all = totalTokens(totals)
  const price = formatEffectivePrice(totals)
  return (
    <section aria-labelledby="token-total-heading" className="space-y-3" data-setting-target="spend-tokens">
      <div>
        <h3 id="token-total-heading" className="text-sm font-medium text-secondary">
          Tokens for {periodLabel}
        </h3>
        <p className="whitespace-nowrap text-3xl font-semibold tabular-nums text-primary">{formatTokens(all)}</p>
        <p className="text-xs text-muted">
          {totals.calls.toLocaleString('en-US')} {totals.calls === 1 ? 'call' : 'calls'}
        </p>
      </div>
      <ul className="divide-y divide-th-border border-y border-th-border text-sm" aria-label="Tokens by kind">
        {TOKEN_KINDS.map((kind) => (
          <li key={kind.key} className="flex items-baseline justify-between gap-4 py-2">
            <span className="min-w-0 text-primary">{kind.label}</span>
            <span
              className="shrink-0 whitespace-nowrap tabular-nums text-primary"
              title={`${totals[kind.key].toLocaleString('en-US')} tokens`}
            >
              {formatTokens(totals[kind.key])}
            </span>
          </li>
        ))}
        <li className="flex items-baseline justify-between gap-4 py-2">
          <span className="min-w-0 text-primary">
            Cache hit rate
            <span className="block text-xs text-muted">
              Cache reads as a share of all prompt tokens: uncached input, cache reads and cache writes
            </span>
          </span>
          <span className="shrink-0 whitespace-nowrap tabular-nums text-primary">{formatCacheHitRate(totals)}</span>
        </li>
        <li className="flex items-baseline justify-between gap-4 py-2">
          <span className="min-w-0 text-primary">
            Effective list price per million tokens
            <span className="block text-xs text-muted">
              Every call at list price, divided by all tokens. Not what was billed: subscription calls bill $0
            </span>
          </span>
          <span className="shrink-0 whitespace-nowrap tabular-nums text-primary">{price}</span>
        </li>
      </ul>
      {totals.approximate && price !== '—' && <p className="text-xs text-muted">≈ {SPEND_APPROXIMATE_NOTE}</p>}
    </section>
  )
}
