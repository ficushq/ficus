/**
 * "Compare models": the period's recorded language-model calls, and what they would cost on other models. It
 * only reads the ledger; recorded costs never change.
 */
import { sql } from 'drizzle-orm'
import {
  featureLabel,
  INFERENCE_FEATURES,
  providerLabel,
  type SpendCatalogPrice,
  type SpendCompareModel,
  type SpendCompareScenario,
  type SpendCompareUsage,
  type SpendComparison,
  type SpendFilters,
} from '@ficus/shared'
import { db } from '../../db'
import { catalogModelOf, catalogPriceOf, priceScenario, promptThresholds, type UsageGroup } from './compare-pricing'
import type { ModelLookup } from './pricing'
import {
  boundarySql,
  MEASURES,
  measures,
  sourceSql,
  type MeasureRow,
  type SpendQueryOptions,
  type SpendRange,
} from './query'

const DAY_MS = 24 * 60 * 60 * 1000

const EXCLUDED_FEATURES = INFERENCE_FEATURES.filter((feature) => feature.notLanguageModel).map((feature) => feature.id)

const emptyUsage = (): SpendCompareUsage => ({
  calls: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  billedUsd: 0,
  listUsd: 0,
  approximate: false,
})

function addUsage(total: SpendCompareUsage, part: SpendCompareUsage): void {
  total.calls += part.calls
  total.inputTokens += part.inputTokens
  total.outputTokens += part.outputTokens
  total.cacheReadTokens += part.cacheReadTokens
  total.cacheWriteTokens += part.cacheWriteTokens
  total.billedUsd += part.billedUsd
  total.listUsd += part.listUsd
  total.approximate ||= part.approximate
}

const tokensOf = (usage: SpendCompareUsage) =>
  usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens

function modelLabel(provider: string | null, model: string | null): string {
  const name = model ?? 'Unknown model'
  return provider ? `${name} · ${providerLabel(provider)}` : name
}

/** When the ledger's first record is from, imported ones included. */
async function firstRecord(): Promise<number | null> {
  const [row] = [
    ...(await db.execute<{ first: string | null }>(sql`
      SELECT least(
        (SELECT min(occurred_at) FROM inference_usage),
        (SELECT min(day)::timestamp AT TIME ZONE 'UTC' FROM inference_usage_daily)
      ) AS first
    `)),
  ]
  return row?.first ? new Date(row.first).getTime() : null
}

/**
 * The calls in the range by model, and each scenario's cost. Every per-call row is sorted by its own prompt size
 * between the targets' long-prompt thresholds in SQL, then the groups are priced, so a tier applies exactly to
 * the calls it covers without reading every row into memory.
 */
export async function spendComparison(
  range: SpendRange,
  filters: SpendFilters,
  scenarios: SpendCompareScenario[],
  lookupModel: ModelLookup,
  options: SpendQueryOptions = {}
): Promise<SpendComparison> {
  const thresholds = promptThresholds(scenarios, lookupModel)
  const source = sourceSql(range, filters, boundarySql(options))
  const list = (values: Array<string | number>) =>
    sql.join(
      values.map((value) => sql`${value}`),
      sql`, `
    )
  type Row = MeasureRow & {
    provider: string | null
    model: string | null
    excluded: string | null
    summed: boolean
    band: number
    empty_calls: string | number
  }
  const [rows, first] = await Promise.all([
    db.execute<Row>(sql`
      SELECT provider, model, CASE WHEN feature IN (${list(EXCLUDED_FEATURES)}) THEN feature END AS excluded, summed,
        -- How many thresholds the prompt is above (a prompt of exactly the threshold is not).
        width_bucket(
          input_tokens + cache_read_tokens + cache_write_tokens - 1, ARRAY[${list(thresholds)}]::bigint[]
        ) AS band,
        coalesce(sum(calls) FILTER (
          WHERE input_tokens + output_tokens + cache_read_tokens + cache_write_tokens = 0
        ), 0)::bigint AS empty_calls,
        ${MEASURES}
      FROM (${source}) src
      GROUP BY 1, 2, 3, 4, 5
    `),
    firstRecord(),
  ])

  const usage = emptyUsage()
  const models = new Map<string, SpendCompareModel>()
  const excluded = new Map<string, SpendComparison['excluded'][number]>()
  const groups: UsageGroup[] = []
  for (const row of rows) {
    const measured = measures(row)
    if (row.excluded) {
      const entry = excluded.get(row.excluded) ?? {
        feature: row.excluded,
        label: featureLabel(row.excluded),
        calls: 0,
        billedUsd: 0,
      }
      entry.calls += measured.calls
      entry.billedUsd += measured.billedUsd
      excluded.set(row.excluded, entry)
      continue
    }
    const { provider, model } = row
    const key = JSON.stringify([provider, model])
    const entry = models.get(key) ?? {
      provider,
      model,
      label: modelLabel(provider, model),
      catalog: catalogModelOf({ provider, model }, lookupModel),
      ...emptyUsage(),
    }
    addUsage(entry, measured)
    addUsage(usage, measured)
    models.set(key, entry)
    groups.push({
      ...measured,
      provider,
      model,
      promptAbove: row.band > 0 ? thresholds[row.band - 1]! : 0,
      summed: row.summed,
      emptyCalls: Number(row.empty_calls),
    })
  }

  const start = Math.max(range.from.getTime(), first ?? Infinity)
  const end = Math.min(range.to.getTime(), (options.now ?? new Date()).getTime())
  return {
    from: range.from.toISOString(),
    to: range.to.toISOString(),
    usage,
    models: [...models.values()].sort((a, b) => tokensOf(b) - tokensOf(a) || b.calls - a.calls),
    excluded: [...excluded.values()].sort((a, b) => b.calls - a.calls || a.label.localeCompare(b.label)),
    elapsedDays: Math.max(0, (end - start) / DAY_MS),
    scenarios: scenarios.map((scenario) => priceScenario(groups, scenario, lookupModel)),
  }
}

/** Every model in the catalog with its prices, for choosing what to compare with. */
export async function spendCatalogPrices(): Promise<SpendCatalogPrice[]> {
  const { getModelRuntime } = await import('../agent/auth-backend')
  return (await getModelRuntime())
    .getModels()
    .map(catalogPriceOf)
    .sort((a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name))
}

/** The live catalog, as the ledger looks prices up in it. */
export async function catalogLookup(): Promise<ModelLookup> {
  const { getModelRuntime } = await import('../agent/auth-backend')
  const runtime = await getModelRuntime()
  return (provider, model) => runtime.getModel(provider, model)
}
