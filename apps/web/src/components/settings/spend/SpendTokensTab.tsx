import { useQuery } from '@tanstack/react-query'
import type { SpendSummary } from '@ficus/shared'
import type { SpendQuery } from '../../../api/spend'
import { queries } from '../../../queryOptions'
import { TokenBreakdownTable } from './TokenBreakdownTable'
import { TokenDailyChart } from './TokenDailyChart'
import { TokenTotals } from './TokenTotals'
import { filterFrom, type SpendAddFilter, type SpendGrouping } from './spendUi'

/** The Tokens tab: the same calls as the Spend tab, counted by kind of token and ordered by tokens. */
export function SpendTokensTab({
  query,
  summary,
  periodLabel,
  grouping,
  onAddFilter,
}: {
  query: SpendQuery
  summary?: SpendSummary
  periodLabel: string
  grouping: SpendGrouping
  onAddFilter: SpendAddFilter
}) {
  const { by, by2 } = grouping
  const breakdown = useQuery(queries.spend.breakdown({ ...query, by, by2, limit: 50, sort: 'tokens' }))
  return (
    <>
      {summary && (
        <>
          <TokenTotals totals={summary.totals} periodLabel={periodLabel} />
          <TokenDailyChart series={summary.series} from={query.from} to={query.to} />
        </>
      )}
      <TokenBreakdownTable
        breakdown={breakdown.data}
        loading={breakdown.isPending}
        {...grouping}
        onFilter={filterFrom(breakdown.data, onAddFilter)}
      />
    </>
  )
}
