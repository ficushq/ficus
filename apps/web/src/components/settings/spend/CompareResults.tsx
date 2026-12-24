import type { ReactNode } from 'react'
import {
  SPEND_MONTH_DAYS,
  spendCompareCostAt,
  spendPerMonth,
  type SpendCompareResult,
  type SpendComparison,
  type SpendSummary,
} from '@ficus/shared'
import { HIT_RATE_SPREAD, formatRange, isApproximate, NOTE_TEXT } from './compareUi'
import { FIGURE, formatSpend, formatUsd, SPEND_APPROXIMATE_NOTE } from './spendUi'

export interface CompareRow {
  id: string
  name: string
  /** Prices, and what can be done with the row. */
  detail?: ReactNode
  /** Undefined while it is being priced. */
  result: SpendCompareResult | undefined
}

function Figure({ usd, approximate, range }: { usd: number | null; approximate: boolean; range?: [number, number] }) {
  return (
    <td className={`${FIGURE} align-top`}>
      <span className="font-medium text-primary">{usd === null ? '—' : formatSpend(usd, approximate)}</span>
      {range && <span className="block text-xs text-muted">{formatRange(...range)}</span>}
    </td>
  )
}

/** The period and a month: what was paid, the usage at list price, and each option, one under the other. */
export function CompareResults({
  comparison,
  summary,
  rows,
  hitRate,
  periodLabel,
  pending,
}: {
  comparison: SpendComparison
  summary?: SpendSummary
  rows: CompareRow[]
  /** 0 to 1; null is the actual rate. */
  hitRate: number | null
  periodLabel: string
  /** The figures are for the choices before the latest change. */
  pending: boolean
}) {
  const { usage, excluded, elapsedDays } = comparison
  const perMonth = (usd: number) => spendPerMonth(usd, elapsedDays)
  const fees = summary?.meta.feesIncluded ? summary.subscriptions : []
  const monthlyFees = fees.reduce((sum, line) => sum + (line.monthlyPriceUsd ?? 0), 0)
  const unpricedFees = fees.filter((line) => line.needsChoice).length
  const billedPerMonth = perMonth(usage.billedUsd)
  const notes = new Set(rows.flatMap((row) => row.result?.notes ?? []))
  const projected = perMonth(0) !== null

  return (
    <section aria-labelledby="compare-results" className="min-w-0 space-y-3">
      <h3 id="compare-results" className="text-sm font-medium text-primary">
        Cost for {periodLabel}
      </h3>
      <div className="max-w-full overflow-x-auto">
        <table className="ficus-table w-full text-sm" aria-busy={pending}>
          <thead>
            <tr>
              <th scope="col" className="text-left">
                Option
              </th>
              <th scope="col" className={`${FIGURE} text-right!`}>
                Period
              </th>
              <th scope="col" className={`${FIGURE} text-right!`}>
                Per month
              </th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td className="wrap-break-word align-top">
                <span className="text-primary">Actually paid</span>
                <span className="block text-xs text-muted">
                  {!summary
                    ? 'Billed per call'
                    : !summary.meta.feesIncluded
                      ? 'Billed per call; subscription fees are left out of this narrowed view'
                      : `${formatUsd(usage.billedUsd)} billed per call and ${formatUsd(summary.totals.subscriptionFeesUsd)} in subscription fees`}
                  {unpricedFees > 0 &&
                    ` (${unpricedFees} ${unpricedFees === 1 ? 'subscription has' : 'subscriptions have'} no known price)`}
                </span>
              </td>
              <Figure
                usd={usage.billedUsd + (summary?.totals.subscriptionFeesUsd ?? 0)}
                approximate={usage.approximate}
              />
              <Figure
                usd={billedPerMonth === null ? null : billedPerMonth + monthlyFees}
                approximate={usage.approximate}
              />
            </tr>
            <tr>
              <td className="wrap-break-word align-top">
                <span className="text-primary">Same usage at list price</span>
                <span className="block text-xs text-muted">The models that were used, on API keys</span>
              </td>
              <Figure usd={usage.listUsd} approximate={usage.approximate} />
              <Figure usd={perMonth(usage.listUsd)} approximate={usage.approximate} />
            </tr>
            {rows.map(({ id, name, detail, result }) => {
              const usd = result ? spendCompareCostAt(result, hitRate) : null
              const approximate = isApproximate(result?.notes ?? [])
              const rate = hitRate ?? result?.hitRate ?? null
              const range =
                result?.cost && result.hitRate !== null && rate !== null
                  ? [Math.max(0, rate - HIT_RATE_SPREAD), Math.min(1, rate + HIT_RATE_SPREAD)].map((bound) =>
                      spendCompareCostAt(result, bound)!
                    )
                  : undefined
              const monthly = range?.map(perMonth)
              return (
                <tr key={id} data-option={id} className={pending ? 'opacity-60' : undefined}>
                  <td className="wrap-break-word align-top">
                    <span className="font-medium text-primary">{name}</span>
                    {detail}
                  </td>
                  <Figure usd={usd} approximate={approximate} range={range as [number, number] | undefined} />
                  <Figure
                    usd={usd === null ? null : perMonth(usd)}
                    approximate={approximate}
                    range={projected ? (monthly as [number, number] | undefined) : undefined}
                  />
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <div className="space-y-1 text-xs text-muted">
        <p>
          The smaller figures are the cost with a cache hit rate {HIT_RATE_SPREAD * 100} points higher and lower, never
          past 0% or 100%.
        </p>
        <p>
          {projected
            ? `Per month is the daily average over the ${elapsedDays.toFixed(1)} days with records in this period, times ${SPEND_MONTH_DAYS.toFixed(1)}. Today counts only up to now${monthlyFees > 0 ? ', and subscriptions count their full monthly price' : ''}.`
            : 'There is less than a day of records in this period, too little to project a month.'}
        </p>
        {usage.approximate && <p>≈ {SPEND_APPROXIMATE_NOTE}</p>}
        {[...notes].map((note) => (
          <p key={note}>
            {isApproximate([note]) && '≈ '}
            {NOTE_TEXT[note]}
          </p>
        ))}
        {excluded.length > 0 && (
          <p>
            Left out of every row, because a language model could not do them:{' '}
            {excluded
              .map(
                ({ label, calls, billedUsd }) =>
                  `${label} (${calls.toLocaleString('en-US')} ${calls === 1 ? 'call' : 'calls'}, ${formatUsd(billedUsd)})`
              )
              .join(', ')}
            .
          </p>
        )}
        <p>
          Another model would not use exactly the same number of tokens or turns. Subscription usage limits can’t be
          worked out from token counts, so this compares API prices with current subscription fees.
        </p>
      </div>
    </section>
  )
}
