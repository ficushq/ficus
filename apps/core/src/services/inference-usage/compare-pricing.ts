/**
 * Reprices recorded usage as if other models had served it (Settings → Spend → Compare models). Pure: the
 * ledger read is in compare.ts. Prices and arithmetic are pi's (`calculateCost`); see "Compare models" in
 * docs/wiki/inference-usage.md for the rules.
 */
import { calculateCost } from '@earendil-works/pi-ai'
import type {
  SpendCatalogPrice,
  SpendCompareNote,
  SpendCompareResult,
  SpendCompareScenario,
  SpendCompareTarget,
  SpendModelRef,
  SpendTokenPrices,
} from '@ficus/shared'
import { listPriceProvider, type ModelLookup, type PricedModel } from './pricing'

/** Calls of one model whose prompts fall between the same two long-prompt thresholds, added up. */
export interface UsageGroup extends SpendModelRef {
  /**
   * The highest threshold the prompts are above; 0 for none. For `summed` rows (several calls' tokens in one)
   * it is only an upper bound for each call.
   */
  promptAbove: number
  summed: boolean
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheWrite1hTokens: number
  cacheWriteUnsplitTokens: number
  /** Calls with no tokens recorded at all. */
  emptyCalls: number
  listUsd: number
  /** `listUsd` has estimates or unknown prices in it. */
  approximate: boolean
}

type Rates = Pick<PricedModel['cost'], 'input' | 'output' | 'cacheRead' | 'cacheWrite'>

/** A target's prices with every cache price filled in, so nothing is free by accident. */
interface TargetPrices {
  base: Rates
  tiers: Array<Rates & { inputTokensAbove: number }>
  oneHourWrites: boolean
  notes: SpendCompareNote[]
}

const flatRates = (prices: SpendTokenPrices): Rates => ({
  input: prices.input,
  output: prices.output,
  cacheRead: prices.cacheRead ?? prices.input,
  cacheWrite: prices.cacheWrite ?? prices.input,
})

/** Catalogs write "no separate price" as 0: those tokens are ordinary input, not free. */
function catalogPrices(rates: Rates): SpendTokenPrices {
  const { input, output, cacheRead, cacheWrite } = rates
  return {
    input,
    output,
    cacheRead: cacheRead > 0 ? cacheRead : null,
    cacheWrite: cacheWrite > 0 ? cacheWrite : null,
  }
}

function isPriced(model: PricedModel | undefined): model is PricedModel {
  return !!model?.cost && (model.cost.input > 0 || model.cost.output > 0)
}

/** Only Claude has a one-hour cache write price, whoever serves it: twice the input price, as pi has it. */
function hasOneHourWrites(model: PricedModel): boolean {
  return /claude/i.test(model.id) && model.cost.cacheWrite > 0
}

/** Undefined when the catalog has no price for it. */
function targetPrices(target: SpendCompareTarget, lookupModel: ModelLookup): TargetPrices | undefined {
  if (target.kind === 'custom') return { base: flatRates(target.prices), tiers: [], oneHourWrites: false, notes: [] }
  const model = lookupModel(listPriceProvider(target.provider), target.model)
  if (!isPriced(model)) return undefined
  const base = catalogPrices(model.cost)
  return {
    base: flatRates(base),
    tiers: (model.cost.tiers ?? []).map((tier) => ({
      ...flatRates(catalogPrices(tier)),
      inputTokensAbove: tier.inputTokensAbove,
    })),
    oneHourWrites: hasOneHourWrites(model),
    notes: [
      ...(base.cacheRead === null ? (['cache-read-as-input'] as const) : []),
      ...(base.cacheWrite === null ? (['cache-write-as-input'] as const) : []),
    ],
  }
}

/** The catalog model a recorded model's list price comes from, if the catalog prices it. */
export function catalogModelOf(ref: SpendModelRef, lookupModel: ModelLookup) {
  if (!ref.provider || !ref.model) return null
  const provider = listPriceProvider(ref.provider)
  return isPriced(lookupModel(provider, ref.model)) ? { provider, model: ref.model } : null
}

/** A catalog model as the target picker shows it. */
export function catalogPriceOf(model: PricedModel): SpendCatalogPrice {
  const thresholds = (model.cost.tiers ?? []).map((tier) => tier.inputTokensAbove)
  const priced = isPriced(model)
  return {
    provider: model.provider,
    model: model.id,
    name: model.name,
    prices: priced ? catalogPrices(model.cost) : null,
    longPromptAbove: priced && thresholds.length > 0 ? Math.min(...thresholds) : null,
  }
}

function targetsOf(scenario: SpendCompareScenario): SpendCompareTarget[] {
  return 'all' in scenario ? [scenario.all] : scenario.swaps.map((swap) => swap.target)
}

/** Every prompt size at which some target's price changes, ascending: usage is grouped between them. */
export function promptThresholds(scenarios: SpendCompareScenario[], lookupModel: ModelLookup): number[] {
  const thresholds = scenarios
    .flatMap(targetsOf)
    .flatMap((target) => targetPrices(target, lookupModel)?.tiers ?? [])
    .map((tier) => tier.inputTokensAbove)
  return [...new Set(thresholds)].sort((a, b) => a - b)
}

/** The rates for prompts above `promptAbove`: the highest tier they pass, as in pi's `calculateCost`. */
function ratesAbove(prices: TargetPrices, promptAbove: number): Rates {
  let rates = prices.base
  let matched = -1
  for (const tier of prices.tiers) {
    if (promptAbove >= tier.inputTokensAbove && tier.inputTokensAbove > matched) {
      rates = tier
      matched = tier.inputTokensAbove
    }
  }
  return rates
}

interface PromptTokens {
  input: number
  cacheRead: number
  cacheWrite: number
  cacheWrite1h: number
}

function costUsd(rates: Rates, prompt: PromptTokens, output: number, oneHourWrites: boolean): number {
  // The tier is already chosen (per call, before summing), so pi gets flat rates here.
  const model = { cost: { ...rates } } as PricedModel
  return calculateCost(model, {
    ...prompt,
    cacheWrite1h: oneHourWrites ? prompt.cacheWrite1h : 0,
    output,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }).total
}

const sameModel = (a: SpendModelRef, b: SpendModelRef) => a.provider === b.provider && a.model === b.model

/**
 * One scenario's cost at the actual cache hit rate, at none and at 100%. Prompt size decides the tier and does
 * not change with the hit rate, so between those points the cost is linear (`spendCompareCostAt`).
 */
export function priceScenario(
  groups: UsageGroup[],
  scenario: SpendCompareScenario,
  lookupModel: ModelLookup
): SpendCompareResult {
  const notes = new Set<SpendCompareNote>()
  const swapped: Array<{ group: UsageGroup; prices: TargetPrices }> = []
  let keptUsd = 0
  let unpriced = false
  const priced = new Map<SpendCompareTarget, TargetPrices | undefined>(
    targetsOf(scenario).map((target) => [target, targetPrices(target, lookupModel)])
  )
  for (const group of groups) {
    const target = 'all' in scenario ? scenario.all : scenario.swaps.find((swap) => sameModel(swap, group))?.target
    if (!target) {
      keptUsd += group.listUsd
      if (group.approximate) notes.add('kept-approximate')
      continue
    }
    const prices = priced.get(target)
    if (prices) swapped.push({ group, prices })
    else unpriced = true
  }
  if ('all' in scenario && !priced.get(scenario.all)) unpriced = true

  const total = (key: 'inputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'cacheWrite1hTokens') =>
    swapped.reduce((sum, { group }) => sum + group[key], 0)
  const cacheRead = total('cacheReadTokens')
  const rest = total('inputTokens') + total('cacheWriteTokens')
  const hitRate = cacheRead + rest > 0 ? cacheRead / (cacheRead + rest) : null
  if (unpriced) return { id: scenario.id, cost: null, hitRate, notes: [] }

  // Tokens no longer read from cache split like the rest does; with nothing to go by, they are plain input.
  const writeShare = rest > 0 ? total('cacheWriteTokens') / rest : 0
  const write1hShare = rest > 0 ? total('cacheWrite1hTokens') / rest : 0

  const cost = { actualUsd: keptUsd, noCacheUsd: keptUsd, allCacheUsd: keptUsd }
  for (const { group, prices } of swapped) {
    const { inputTokens, cacheReadTokens, cacheWriteTokens, cacheWrite1hTokens, outputTokens } = group
    const tier = ratesAbove(prices, group.promptAbove)
    // Several calls' tokens together say nothing about one call's prompt, except that it was no larger.
    const rates = group.summed ? prices.base : tier
    if (rates !== tier) notes.add('long-prompts-unknown')
    if (prices.oneHourWrites && group.cacheWriteUnsplitTokens > 0) notes.add('one-hour-unknown')
    if (group.emptyCalls > 0) notes.add('no-tokens')
    for (const note of prices.notes) notes.add(note)
    const price = (prompt: PromptTokens) => costUsd(rates, prompt, outputTokens, prices.oneHourWrites)
    cost.actualUsd += price({
      input: inputTokens,
      cacheRead: cacheReadTokens,
      cacheWrite: cacheWriteTokens,
      cacheWrite1h: cacheWrite1hTokens,
    })
    cost.noCacheUsd += price({
      input: inputTokens + cacheReadTokens * (1 - writeShare),
      cacheRead: 0,
      cacheWrite: cacheWriteTokens + cacheReadTokens * writeShare,
      cacheWrite1h: cacheWrite1hTokens + cacheReadTokens * write1hShare,
    })
    cost.allCacheUsd += price({
      input: 0,
      cacheRead: inputTokens + cacheReadTokens + cacheWriteTokens,
      cacheWrite: 0,
      cacheWrite1h: 0,
    })
  }
  return { id: scenario.id, cost, hitRate, notes: [...notes] }
}
