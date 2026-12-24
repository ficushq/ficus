import { Fragment } from 'react'
import type { SpendBreakdown, SpendDimension } from '@ficus/shared'
import { BreakdownPickers } from './BreakdownPickers'
import {
  DIMENSION_LABELS,
  FIGURE,
  formatCacheHitRate,
  formatTokens,
  TOKEN_KINDS,
  WIDE_ONLY,
  type SpendGrouping,
} from './spendUi'

/** Over its figures: `ficus-table` aligns headings left, which strands them in a table this wide. */
const FIGURE_HEADING = `${FIGURE} text-right!`

/**
 * Tokens by kind, grouped by one dimension (and optionally split by a second), most tokens first. Each row
 * can narrow the whole view to its value. Like the spend table, it never widens the page: on a phone the
 * four counts sit under the row's label, and a wider table scrolls inside its own container.
 */
export function TokenBreakdownTable({
  breakdown,
  loading,
  by,
  by2,
  onByChange,
  onBy2Change,
  onFilter,
}: SpendGrouping & {
  breakdown?: SpendBreakdown
  loading?: boolean
  onFilter: (dimension: SpendDimension, key: string | null) => void
}) {
  const rows = breakdown?.rows ?? []
  const dimension = breakdown?.by ?? by
  const second = breakdown?.by2
  return (
    <section aria-labelledby="token-breakdown" className="min-w-0 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <h3 id="token-breakdown" className="text-sm font-medium text-primary">
          Breakdown
        </h3>
        <BreakdownPickers by={by} by2={by2} onByChange={onByChange} onBy2Change={onBy2Change} />
      </div>
      {rows.length === 0 ? (
        <p className="text-sm text-muted">{loading ? 'Loading…' : 'No tokens in this period.'}</p>
      ) : (
        <div className="max-w-full overflow-x-auto">
          <table className="ficus-table w-full text-sm">
            <thead>
              <tr>
                {/* Matches the padding of the filter buttons in this column, so labels line up. */}
                <th scope="col" className="pl-1.5 text-left">
                  {DIMENSION_LABELS[dimension]}
                </th>
                {second && (
                  <th scope="col" className="pl-1.5 text-left">
                    {DIMENSION_LABELS[second]}
                  </th>
                )}
                {TOKEN_KINDS.map((kind) => (
                  <th key={kind.key} scope="col" className={`${FIGURE_HEADING} ${WIDE_ONLY}`}>
                    {kind.label}
                  </th>
                ))}
                <th scope="col" className={FIGURE_HEADING}>
                  Total
                </th>
                <th scope="col" className={FIGURE_HEADING}>
                  Hit rate
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={`${row.key ?? ''}|${row.key2 ?? ''}`}>
                  <td className="wrap-break-word">
                    <button
                      type="button"
                      className="ficus-button ficus-button-ghost px-1.5 py-0.5 text-left"
                      title={`Show only ${row.label}`}
                      onClick={() => onFilter(dimension, row.key)}
                    >
                      {row.label}
                    </button>
                    <span className="block pl-1.5 text-xs text-muted sm:hidden">
                      {/* A count stays with its name and the "·" after it; lines break between them. */}
                      {TOKEN_KINDS.map((kind, index) => (
                        <Fragment key={kind.key}>
                          {index > 0 && ' '}
                          <span className="whitespace-nowrap">
                            {`${formatTokens(row[kind.key])} ${kind.short}${index < TOKEN_KINDS.length - 1 ? ' ·' : ''}`}
                          </span>
                        </Fragment>
                      ))}
                    </span>
                  </td>
                  {second && (
                    <td className="wrap-break-word">
                      <button
                        type="button"
                        className="ficus-button ficus-button-ghost px-1.5 py-0.5 text-left"
                        title={`Show only ${row.label2}`}
                        onClick={() => onFilter(second, row.key2 ?? null)}
                      >
                        {row.label2}
                      </button>
                    </td>
                  )}
                  {TOKEN_KINDS.map((kind) => (
                    <td key={kind.key} className={`${FIGURE} ${WIDE_ONLY}`}>
                      {formatTokens(row[kind.key])}
                    </td>
                  ))}
                  <td className={FIGURE}>{formatTokens(row.tokens)}</td>
                  <td className={FIGURE}>{formatCacheHitRate(row)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {breakdown?.truncated && (
            <p className="mt-1 text-xs text-muted">Showing the {rows.length} with the most tokens.</p>
          )}
        </div>
      )}
    </section>
  )
}
