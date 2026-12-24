import { useMemo, useState } from 'react'
import { hashKey, useQuery } from '@tanstack/react-query'
import { SPEND_COMPARE_MAX_SCENARIOS, type SpendCatalogPrice, type SpendSummary } from '@ficus/shared'
import type { SpendQuery } from '../../../api/spend'
import { queries } from '../../../queryOptions'
import { SegmentedControl } from '../../SegmentedControl'
import type { PickerOption } from '../../popover'
import { CompareResults, type CompareRow } from './CompareResults'
import { CompareTargetPicker } from './CompareTargetPicker'
import { CustomPriceModal, type PriceDraft } from './CustomPriceModal'
import {
  catalogId,
  defaultTargets,
  describeTarget,
  formatRate,
  modelKey,
  newCustomId,
  priceLine,
  scenariosFor,
  SWAPS_SCENARIO,
  type CompareMode,
  type CompareTargetId,
} from './compareUi'
import { formatCacheHitRate, formatSpend, formatTokens, totalTokens } from './spendUi'
import type { CompareSelection } from './useCompareSelection'

const KEEP = 'keep'
const NEW = 'new'
const MODES: ReadonlyArray<{ value: CompareMode; label: string }> = [
  { value: 'all', label: 'Move everything to one model' },
  { value: 'swaps', label: 'Swap individual models' },
]
const SMALL_BUTTON = 'ficus-button ficus-button-ghost px-1.5 py-0.5 text-xs'

/** The Compare models tab: the period's calls, repriced as if other models had served them. */
export function SpendCompareTab({
  query,
  summary,
  periodLabel,
  selection,
}: {
  query: SpendQuery
  summary?: SpendSummary
  periodLabel: string
  selection: CompareSelection
}) {
  const { mode, setMode, swaps, swap, hitRate, setHitRate, saved, savePrices, removePrices } = selection
  /** The prices being typed in, and the swap they are for, if any. */
  const [draft, setDraft] = useState<(PriceDraft & { swapFor?: string }) | null>(null)

  // The usage on its own first: it names the models in use, which the choices below start from.
  const usage = useQuery(queries.spend.comparison(query, []))
  const catalogPrices = useQuery(queries.spend.catalogPrices())
  const catalog = useMemo(
    () =>
      new Map<CompareTargetId, SpendCatalogPrice>((catalogPrices.data ?? []).map((entry) => [catalogId(entry), entry])),
    [catalogPrices.data]
  )
  const models = useMemo(() => usage.data?.models ?? [], [usage.data])
  const targets = selection.targets ?? defaultTargets(saved, models)
  const scenarios = scenariosFor(mode, targets, swaps, models, saved)
  const priced = useQuery({
    ...queries.spend.comparison(query, scenarios),
    enabled: usage.data !== undefined && scenarios.length > 0,
    // Keep the figures while a changed choice is priced, but never those of another period or filter.
    placeholderData: (previous, previousQuery) =>
      hashKey([previousQuery?.queryKey[2]]) === hashKey([query]) ? previous : undefined,
  })
  const resultOf = (id: string) => priced.data?.scenarios.find((scenario) => scenario.id === id)

  const options = useMemo((): PickerOption<string>[] => {
    const inUse = new Set(models.flatMap((model) => (model.catalog ? [catalogId(model.catalog)] : [])))
    const ids = [...new Set([...saved.map((entry) => entry.id), ...inUse, ...catalog.keys()])]
    return ids.map((id) => {
      const target = describeTarget(id, saved, catalog)
      return {
        value: id,
        label: target.name,
        description: [target.detail, inUse.has(id) && 'in use', priceLine(target)].filter(Boolean).join(' · '),
        keywords: id,
      }
    })
  }, [saved, models, catalog])

  const editPrices = (id: CompareTargetId, swapFor?: string) => {
    const { name, prices, saved: own } = describeTarget(id, saved, catalog)
    setDraft({ id, name, prices, saved: own, swapFor })
  }
  const newPrices = (swapFor?: string) => setDraft({ id: newCustomId(), name: '', prices: null, saved: false, swapFor })
  const addTarget = (id: CompareTargetId) => {
    if (!targets.includes(id)) selection.setTargets([...targets, id].slice(-SPEND_COMPARE_MAX_SCENARIOS))
  }
  const editButton = (id: CompareTargetId, swapFor?: string) => {
    const target = describeTarget(id, saved, catalog)
    return (
      <button
        type="button"
        className={SMALL_BUTTON}
        aria-label={`${target.saved ? 'Edit' : 'Set your own'} prices for ${target.name}`}
        onClick={() => editPrices(id, swapFor)}
      >
        {target.saved ? 'Edit prices' : 'Set your own prices'}
      </button>
    )
  }

  const failed = usage.error ?? catalogPrices.error ?? priced.error
  if (!usage.data)
    return failed ? (
      <p role="alert" className="text-sm text-status-danger-400">
        {failed.message}
      </p>
    ) : (
      <p className="text-sm text-muted">Loading models…</p>
    )

  const rows: CompareRow[] =
    mode === 'all'
      ? targets.map((id) => {
          const target = describeTarget(id, saved, catalog)
          return {
            id,
            name: target.name,
            result: resultOf(id),
            detail: (
              <>
                <span className="block text-xs text-muted">
                  {[target.detail, priceLine(target)].filter(Boolean).join(' · ')}
                </span>
                <span className="-ml-1.5 flex flex-wrap">
                  {editButton(id)}
                  <button
                    type="button"
                    className={SMALL_BUTTON}
                    aria-label={`Remove ${target.name}`}
                    onClick={() => selection.setTargets(targets.filter((other) => other !== id))}
                  >
                    Remove
                  </button>
                </span>
              </>
            ),
          }
        })
      : scenarios.length > 0
        ? [
            {
              id: SWAPS_SCENARIO,
              name: 'With your swaps',
              result: resultOf(SWAPS_SCENARIO),
              detail: <span className="block text-xs text-muted">Models you keep count at their list price</span>,
            },
          ]
        : []

  // The rate of the calls being repriced: all of them, or only the swapped ones.
  const actualRate = rows.length > 0 ? (rows.find((row) => row.result)?.result?.hitRate ?? null) : null

  return (
    <div className="min-w-0 space-y-6" data-setting-target="spend-compare">
      <SegmentedControl
        ariaLabel="Compare by"
        size="compact"
        className="max-w-full flex-wrap"
        options={MODES}
        value={mode}
        onChange={setMode}
      />

      {failed && (
        <p role="alert" className="text-sm text-status-danger-400">
          {failed.message}
        </p>
      )}

      {mode === 'all' ? (
        <div className="flex flex-wrap items-center gap-2">
          <CompareTargetPicker
            label="Add a model to compare"
            value=""
            options={options.filter((option) => !targets.includes(option.value))}
            onChange={addTarget}
            disabled={targets.length >= SPEND_COMPARE_MAX_SCENARIOS}
            className="ficus-button ficus-button-secondary px-3 py-1 text-sm"
          >
            Add a model
          </CompareTargetPicker>
          <button
            type="button"
            className="ficus-button ficus-button-secondary px-3 py-1 text-sm"
            disabled={targets.length >= SPEND_COMPARE_MAX_SCENARIOS}
            onClick={() => newPrices()}
          >
            Add custom prices
          </button>
        </div>
      ) : (
        <section aria-labelledby="compare-swaps" className="min-w-0 space-y-2">
          <h3 id="compare-swaps" className="text-sm font-medium text-primary">
            Models in use
          </h3>
          {models.length === 0 ? (
            <p className="text-sm text-muted">No language-model calls in this period.</p>
          ) : (
            <ul className="divide-y divide-th-border border-y border-th-border text-sm">
              {models.map((model) => {
                const key = modelKey(model)
                const id = swaps[key]
                const target = id ? describeTarget(id, saved, catalog) : null
                return (
                  <li key={key} className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 py-2">
                    <span className="min-w-0 wrap-break-word text-primary">
                      {model.label}
                      <span className="block text-xs text-muted">
                        {formatTokens(totalTokens(model))} tokens · {formatCacheHitRate(model)} hit rate ·{' '}
                        {formatSpend(model.listUsd, model.approximate)} at list price
                      </span>
                    </span>
                    <span className="flex min-w-0 max-w-full flex-col items-start gap-1 sm:max-w-sm sm:items-end">
                      <CompareTargetPicker
                        label={`Swap ${model.label} for`}
                        value={id ?? KEEP}
                        options={[
                          { value: KEEP, label: 'Keep as it is' },
                          { value: NEW, label: 'Custom prices…' },
                          ...options,
                        ]}
                        onChange={(value) =>
                          value === NEW ? newPrices(key) : swap(key, value === KEEP ? null : value)
                        }
                        className="ficus-field max-w-full px-2 py-1 text-left text-sm"
                      >
                        {target ? target.name : 'Keep as it is'}
                      </CompareTargetPicker>
                      {target && (
                        <span className="text-xs text-muted sm:text-right">
                          {[target.detail, priceLine(target)].filter(Boolean).join(' · ')}
                        </span>
                      )}
                      {target && editButton(target.id, key)}
                    </span>
                  </li>
                )
              })}
            </ul>
          )}
        </section>
      )}

      <div className="max-w-md space-y-1 text-sm">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3">
          <label htmlFor="compare-hit-rate" className="text-secondary">
            Cache hit rate
          </label>
          <span className="tabular-nums text-primary">
            {hitRate !== null ? formatRate(hitRate) : actualRate !== null ? `${formatRate(actualRate)} (actual)` : '—'}
          </span>
        </div>
        <input
          id="compare-hit-rate"
          type="range"
          className="block w-full"
          min="0"
          max="100"
          step="0.5"
          disabled={actualRate === null}
          value={(hitRate ?? actualRate ?? 0) * 100}
          aria-valuetext={formatRate(hitRate ?? actualRate ?? 0)}
          onChange={(event) => setHitRate(Number(event.target.value) / 100)}
        />
        <p className="text-xs text-muted">
          The share of prompt tokens read from cache{mode === 'swaps' ? ' by the models you swap' : ''}. Another
          provider may cache less.
          {hitRate !== null && (
            <button type="button" className={`${SMALL_BUTTON} ml-1`} onClick={() => setHitRate(null)}>
              Use the actual rate{actualRate !== null ? ` (${formatRate(actualRate)})` : ''}
            </button>
          )}
        </p>
      </div>

      <CompareResults
        comparison={usage.data}
        summary={summary}
        rows={rows}
        hitRate={hitRate}
        periodLabel={periodLabel}
        pending={priced.isPlaceholderData || priced.isLoading}
      />

      {draft && (
        <CustomPriceModal
          key={draft.id}
          draft={draft}
          onClose={() => setDraft(null)}
          onSave={(entry) => {
            savePrices(entry)
            if (draft.swapFor) swap(draft.swapFor, entry.id)
            else addTarget(entry.id)
            setDraft(null)
          }}
          onRemove={(id) => {
            removePrices(id)
            setDraft(null)
          }}
        />
      )}
    </div>
  )
}
