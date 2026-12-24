import { useQuery } from '@tanstack/react-query'
import type { SpendSummary } from '@ficus/shared'
import type { SpendQuery } from '../../../api/spend'
import { usePermissions } from '../../../hooks/usePermissions'
import { queries } from '../../../queryOptions'
import { SpendBreakdownTable } from './SpendBreakdownTable'
import { SpendDailyChart } from './SpendDailyChart'
import { SpendRetentionSetting } from './SpendRetentionSetting'
import { SpendTotals } from './SpendTotals'
import { SubscriptionAccounts } from './SubscriptionAccounts'
import { filterFrom, type SpendAddFilter, type SpendGrouping } from './spendUi'

/** The Spend tab: what calls billed, subscription fees, and who and what they went to, by cost. */
export function SpendCostTab({
  query,
  summary,
  periodLabel,
  preview,
  onPreviewChange,
  grouping,
  onAddFilter,
}: {
  query: SpendQuery
  summary?: SpendSummary
  periodLabel: string
  preview: boolean
  onPreviewChange: (preview: boolean) => void
  grouping: SpendGrouping
  onAddFilter: SpendAddFilter
}) {
  const { can } = usePermissions()
  const { by, by2 } = grouping
  const breakdown = useQuery(queries.spend.breakdown({ ...query, by, by2, limit: 50 }))
  const topWorkStreams = useQuery(queries.spend.breakdown({ ...query, by: 'workStream', limit: 5 }))
  const topAgents = useQuery(queries.spend.breakdown({ ...query, by: 'agent', limit: 5 }))
  return (
    <>
      {summary && (
        <>
          <SpendTotals
            summary={summary}
            periodLabel={periodLabel}
            preview={preview}
            onPreviewChange={onPreviewChange}
          />
          <SpendDailyChart series={summary.series} from={query.from} to={query.to} showList={preview} />
        </>
      )}

      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        <SpendBreakdownTable
          title="Top work streams"
          breakdown={topWorkStreams.data}
          loading={topWorkStreams.isPending}
          showList={false}
          onFilter={filterFrom(topWorkStreams.data, onAddFilter)}
        />
        <SpendBreakdownTable
          title="Top agents"
          breakdown={topAgents.data}
          loading={topAgents.isPending}
          showList={false}
          onFilter={filterFrom(topAgents.data, onAddFilter)}
        />
      </div>

      <div data-setting-target="spend-breakdown">
        <SpendBreakdownTable
          title="Breakdown"
          breakdown={breakdown.data}
          loading={breakdown.isPending}
          showList={preview}
          {...grouping}
          onFilter={filterFrom(breakdown.data, onAddFilter)}
        />
      </div>

      {summary && (
        <SubscriptionAccounts
          subscriptions={summary.subscriptions}
          feesIncluded={summary.meta.feesIncluded}
          canWrite={can('provider-auth:write')}
        />
      )}

      {summary && can('settings:write') && <SpendRetentionSetting days={summary.meta.retentionDays} />}
    </>
  )
}
