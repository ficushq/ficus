import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { SPEND_DIMENSION_FILTER, type SpendDimension, type SpendFilters } from '@ficus/shared'
import { useTick } from '../../../hooks/useTick'
import { useURLStringState } from '../../../hooks/useURLState'
import { queries } from '../../../queryOptions'
import { SegmentedControl } from '../../SegmentedControl'
import { SpendCompareTab } from './SpendCompareTab'
import { SpendCostTab } from './SpendCostTab'
import { SpendTokensTab } from './SpendTokensTab'
import {
  DIMENSION_LABELS,
  periodRange,
  SPEND_PERIOD_LABELS,
  SPEND_PERIODS,
  SPEND_TABS,
  utcDay,
  type SpendAddFilter,
  type SpendGrouping,
  type SpendPeriod,
  type SpendTab,
} from './spendUi'
import { useCompareSelection } from './useCompareSelection'

const TAB_LABELS: Record<SpendTab, string> = { spend: 'Spend', tokens: 'Tokens', compare: 'Compare models' }

const TAB_INTRO: Record<SpendTab, string> = {
  spend:
    'What model calls cost across this instance, by squad, work stream, agent, person, feature, model and account. Subscription fees count as their own line.',
  tokens: 'The tokens model calls used across this instance, split by how providers price them.',
  compare: 'What the recorded usage would have cost on other models, at API prices from the catalog or your own.',
}

type ActiveFilters = Partial<Record<SpendDimension, { key: string | null; label: string }>>

function toQueryFilters(active: ActiveFilters): SpendFilters {
  const filters: SpendFilters = {}
  for (const [dimension, value] of Object.entries(active) as Array<[SpendDimension, { key: string | null }]>) {
    // An empty value asks for calls with no value (no squad, no agent, ...).
    ;(filters as Record<string, string>)[SPEND_DIMENSION_FILTER[dimension]] = value.key ?? ''
  }
  return filters
}

/**
 * Settings → Spend: what model usage costs, the tokens behind it and what other models would cost, from the
 * inference cost ledger. The period, filters and choices live here, so switching tabs keeps them. Needs usage:read.
 */
export function SpendSection() {
  const [tab, setTab] = useURLStringState<SpendTab>('tab', 'spend', SPEND_TABS)
  const [period, setPeriod] = useState<SpendPeriod>('30d')
  // Re-read the clock each minute so the default ranges roll over at UTC midnight.
  const today = utcDay(useTick(60_000))
  const [custom, setCustom] = useState({ from: today, to: today })
  const [active, setActive] = useState<ActiveFilters>({})
  const [by, setBy] = useState<SpendDimension>('feature')
  const [by2, setBy2] = useState<SpendDimension | undefined>(undefined)
  const [preview, setPreview] = useState(false)
  const compareSelection = useCompareSelection()

  const range = useMemo(
    () => periodRange(period, new Date(`${today}T12:00:00Z`), custom),
    // Recomputed per UTC day, so query keys stay stable within a day.
    [period, today, custom]
  )
  const query = useMemo(() => ({ ...range, filters: toQueryFilters(active) }), [range, active])
  const summary = useQuery(queries.spend.summary(query))

  const addFilter: SpendAddFilter = (dimension, key, label) =>
    setActive((current) => ({ ...current, [dimension]: { key, label: label ?? key ?? 'none' } }))
  const grouping: SpendGrouping = {
    by,
    by2,
    onByChange: (next) => {
      setBy(next)
      if (by2 === next) setBy2(undefined)
    },
    onBy2Change: setBy2,
  }

  const periodLabel = period === 'custom' ? `${custom.from} – ${custom.to}` : SPEND_PERIOD_LABELS[period].toLowerCase()

  return (
    // min-w-0 throughout: nothing on this page may widen it past a phone's viewport. Wide tables scroll inside
    // their own container instead.
    <section className="min-w-0 space-y-6" aria-labelledby="spend-heading">
      <div className="space-y-1">
        <h2 id="spend-heading" className="text-lg font-semibold text-primary">
          Spend
        </h2>
        <p className="text-sm text-secondary">{TAB_INTRO[tab]}</p>
      </div>

      <SegmentedControl
        ariaLabel="Spend view"
        size="compact"
        options={SPEND_TABS.map((value) => ({ value, label: TAB_LABELS[value] }))}
        value={tab}
        onChange={setTab}
      />

      <div className="flex min-w-0 flex-wrap items-center gap-3">
        {/* On a phone the six periods are wider than the screen: they wrap inside their tray. */}
        <SegmentedControl
          ariaLabel="Period"
          size="compact"
          className="max-w-full flex-wrap"
          options={SPEND_PERIODS.map((value) => ({ value, label: SPEND_PERIOD_LABELS[value] }))}
          value={period}
          onChange={setPeriod}
        />
        {period === 'custom' && (
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
            <label className="flex items-center gap-1">
              <span className="text-secondary">From</span>
              <input
                type="date"
                className="ficus-field px-2 py-1"
                value={custom.from}
                max={custom.to}
                onChange={(event) => event.target.value && setCustom((c) => ({ ...c, from: event.target.value }))}
              />
            </label>
            <label className="flex items-center gap-1">
              <span className="text-secondary">to</span>
              <input
                type="date"
                className="ficus-field px-2 py-1"
                value={custom.to}
                min={custom.from}
                onChange={(event) => event.target.value && setCustom((c) => ({ ...c, to: event.target.value }))}
              />
            </label>
          </div>
        )}
      </div>

      {Object.keys(active).length > 0 && (
        <div className="flex flex-wrap items-center gap-2" aria-label="Filters">
          {(Object.entries(active) as Array<[SpendDimension, { label: string }]>).map(([dimension, value]) => (
            <span
              key={dimension}
              className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border border-th-border px-2 py-0.5 text-xs text-primary"
            >
              <span className="min-w-0 wrap-break-word">
                {DIMENSION_LABELS[dimension]}: {value.label}
              </span>
              <button
                type="button"
                className="ficus-button ficus-button-ghost px-1 text-xs"
                aria-label={`Remove the ${DIMENSION_LABELS[dimension]} filter`}
                onClick={() =>
                  setActive((current) => {
                    const next = { ...current }
                    delete next[dimension]
                    return next
                  })
                }
              >
                ✕
              </button>
            </span>
          ))}
          <button
            type="button"
            className="ficus-button ficus-button-ghost px-2 py-0.5 text-xs"
            onClick={() => setActive({})}
          >
            Clear filters
          </button>
        </div>
      )}

      {summary.isError ? (
        <p role="alert" className="text-sm text-status-danger-400">
          {summary.error.message}
        </p>
      ) : (
        !summary.data && <p className="text-sm text-muted">Loading spend…</p>
      )}

      {tab === 'compare' ? (
        <SpendCompareTab
          query={query}
          summary={summary.isError ? undefined : summary.data}
          periodLabel={periodLabel}
          selection={compareSelection}
        />
      ) : tab === 'tokens' ? (
        <SpendTokensTab
          query={query}
          summary={summary.isError ? undefined : summary.data}
          periodLabel={periodLabel}
          grouping={grouping}
          onAddFilter={addFilter}
        />
      ) : (
        <SpendCostTab
          query={query}
          summary={summary.isError ? undefined : summary.data}
          periodLabel={periodLabel}
          preview={preview}
          onPreviewChange={setPreview}
          grouping={grouping}
          onAddFilter={addFilter}
        />
      )}
    </section>
  )
}
