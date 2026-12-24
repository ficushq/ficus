import { describe, expect, test } from 'bun:test'
import { calculateCost } from '@earendil-works/pi-ai'
import { getModel } from '@earendil-works/pi-ai/compat'
import {
  spendCompareCostAt,
  spendPerMonth,
  type SpendCompareScenario,
  type SpendCompareTarget,
  type SpendTokenPrices,
} from '@ficus/shared'
import { catalogModelOf, catalogPriceOf, priceScenario, promptThresholds, type UsageGroup } from './compare-pricing'
import type { ModelLookup, PricedModel } from './pricing'

const M = 1_000_000

const model = (provider: string, id: string, cost: Partial<PricedModel['cost']>) =>
  ({ provider, id, name: id, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...cost } }) as PricedModel
const catalog = [
  model('anthropic', 'claude-test', { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 }),
  // OpenAI, Google: cache reads have a price, writes have none of their own.
  model('openai', 'no-write-price', { input: 2, output: 10, cacheRead: 0.5, cacheWrite: 0 }),
  model('x', 'no-cache-prices', { input: 3, output: 6 }),
  model('x', 'unpriced', {}),
  model('openai', 'tiered', {
    input: 1,
    output: 2,
    cacheRead: 0.1,
    cacheWrite: 0,
    tiers: [
      { inputTokensAbove: 200_000, input: 10, output: 20, cacheRead: 1, cacheWrite: 0 },
      { inputTokensAbove: 100_000, input: 5, output: 10, cacheRead: 0.5, cacheWrite: 0 },
    ],
  }),
]
const lookup: ModelLookup = (provider, id) => catalog.find((entry) => entry.provider === provider && entry.id === id)
/** pi's real catalog. */
const lookupPi = getModel as unknown as ModelLookup

const at = (provider: string, id: string): SpendCompareTarget => ({ kind: 'catalog', provider, model: id })
const custom = (prices: Partial<SpendTokenPrices>): SpendCompareTarget => ({
  kind: 'custom',
  prices: { input: 2, output: 8, cacheRead: null, cacheWrite: null, ...prices },
})
const all = (target: SpendCompareTarget): SpendCompareScenario => ({ id: 's', all: target })

/** Per-call usage with a known one-hour split, unless said otherwise. */
const group = (counts: Partial<UsageGroup> = {}): UsageGroup => ({
  provider: 'anthropic',
  model: 'claude-test',
  promptAbove: 0,
  summed: false,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  cacheWrite1hTokens: 0,
  cacheWriteUnsplitTokens: 0,
  emptyCalls: 0,
  listUsd: 0,
  approximate: false,
  ...counts,
})
const mixed = group({ inputTokens: M, cacheWriteTokens: 3 * M, cacheReadTokens: 6 * M, outputTokens: M })
const actual = (groups: UsageGroup[], target: SpendCompareTarget) =>
  priceScenario(groups, all(target), lookup).cost?.actualUsd

describe('reference figures: work stream 546 at base catalog prices', () => {
  const usage = group({
    inputTokens: 1_938,
    outputTokens: 456_785,
    cacheReadTokens: 168_919_625,
    cacheWriteTokens: 2_965_292,
    // Rolled up, so base prices apply; its one-hour split was never recorded.
    summed: true,
    cacheWriteUnsplitTokens: 2_965_292,
  })
  test.each([
    ['anthropic', 'claude-opus-5-6', 58, 126],
    ['anthropic', 'claude-sonnet-5-6', 29, 63],
    ['zai', 'glm-5.4', 50, 66],
  ])('%s %s', (provider, id, usd, usdAt90) => {
    const result = priceScenario([usage], all(at(provider, id)), lookupPi)
    expect(Math.round(spendCompareCostAt(result, null)!)).toBe(usd)
    expect(Math.round(spendCompareCostAt(result, 0.9)!)).toBe(usdAt90)
    expect(result.hitRate).toBeCloseTo(0.9827, 4)
  })
})

describe('cache hit rate', () => {
  const claude = at('anthropic', 'claude-test')
  const result = priceScenario([mixed], all(claude), lookup)

  test('the actual rate uses the recorded counts exactly', () => {
    expect(result.hitRate).toBe(0.6)
    expect(spendCompareCostAt(result, null)).toBeCloseTo(4 + 3 * 5 + 6 * 0.4 + 20, 9)
    expect(spendCompareCostAt(result, 0.6)).toBe(spendCompareCostAt(result, null)!)
  })

  test.each([
    // 10M prompt tokens; what is not read from cache stays 1 part input to 3 parts writes.
    [0, 10],
    [0.2, 8],
    [0.8, 2],
    [1, 0],
  ])('at %p the rest keeps its proportion of input to cache writes', (rate, restM) => {
    const expected = restM * 0.25 * 4 + restM * 0.75 * 5 + (10 - restM) * 0.4 + 20
    expect(spendCompareCostAt(result, rate)).toBeCloseTo(expected, 9)
  })

  test('the proportion is that of all repriced calls together, one-hour writes included', () => {
    const groups = [
      group({ inputTokens: M, model: 'a' }),
      group({ cacheWriteTokens: M, cacheWrite1hTokens: M, model: 'b' }),
      group({ cacheReadTokens: 2 * M, model: 'c' }),
    ]
    const priced = priceScenario(groups, all(claude), lookup)
    expect(priced.hitRate).toBe(0.5)
    // 4M prompt tokens: 2M input, 2M written for an hour at twice the input price.
    expect(spendCompareCostAt(priced, 0)).toBeCloseTo(2 * 4 + 2 * 8, 9)
    expect(spendCompareCostAt(priced, 0.75)).toBeCloseTo(0.5 * 4 + 0.5 * 8 + 3 * 0.4, 9)
  })

  test('usage without cache reads, only cache reads, or no prompt at all', () => {
    const uncached = priceScenario([group({ inputTokens: M })], all(claude), lookup)
    const costs = (result: typeof uncached) =>
      [null, 0, 0.5, 1].map((rate) => Number(spendCompareCostAt(result, rate)!.toFixed(9)))
    expect(costs(uncached)).toEqual([4, 4, 2.2, 0.4])
    const cached = priceScenario([group({ cacheReadTokens: M })], all(claude), lookup)
    expect(costs(cached)).toEqual([0.4, 4, 2.2, 0.4])
    const none = priceScenario([group({ outputTokens: M })], all(claude), lookup)
    expect(none.hitRate).toBeNull()
    expect(spendCompareCostAt(none, 0.5)).toBe(20)
    expect(priceScenario([], all(claude), lookup).cost?.actualUsd).toBe(0)
  })
})

describe('cache prices', () => {
  test('custom prices: a blank cache price costs the input price, a typed 0 is free', () => {
    expect(actual([mixed], custom({}))).toBeCloseTo(10 * 2 + 8, 9)
    expect(actual([mixed], custom({ cacheRead: 0, cacheWrite: 0 }))).toBeCloseTo(1 * 2 + 8, 9)
    expect(actual([mixed], custom({ cacheRead: 0 }))).toBeCloseTo(4 * 2 + 8, 9)
    expect(actual([mixed], custom({ cacheRead: 0.5, cacheWrite: 3 }))).toBeCloseTo(2 + 9 + 3 + 8, 9)
    expect(priceScenario([mixed], all(custom({})), lookup).notes).toEqual([])
  })

  test('a zero cache price in the catalog costs the input price, and says so', () => {
    const noWrite = priceScenario([mixed], all(at('openai', 'no-write-price')), lookup)
    expect(noWrite.cost!.actualUsd).toBeCloseTo((1 + 3) * 2 + 6 * 0.5 + 10, 9)
    expect(noWrite.notes).toEqual(['cache-write-as-input'])
    const neither = priceScenario([mixed], all(at('x', 'no-cache-prices')), lookup)
    expect(neither.cost!.actualUsd).toBeCloseTo(10 * 3 + 6, 9)
    expect(neither.notes).toEqual(['cache-read-as-input', 'cache-write-as-input'])
  })

  test('a model without a price has no cost, rather than costing nothing', () => {
    expect(priceScenario([mixed], all(at('x', 'unpriced')), lookup).cost).toBeNull()
    expect(priceScenario([mixed], all(at('x', 'missing')), lookup).cost).toBeNull()
    expect(spendCompareCostAt({ cost: null, hitRate: 0.5 }, 0.9)).toBeNull()
  })

  test('the catalog view carries the same rules', () => {
    expect(catalogPriceOf(lookup('openai', 'tiered')!)).toMatchObject({
      prices: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: null },
      longPromptAbove: 100_000,
    })
    expect(catalogPriceOf(lookup('x', 'unpriced')!)).toMatchObject({ prices: null, longPromptAbove: null })
    expect(catalogModelOf({ provider: 'claude-code', model: 'claude-test' }, lookup)).toEqual({
      provider: 'anthropic',
      model: 'claude-test',
    })
    expect(catalogModelOf({ provider: 'x', model: 'unpriced' }, lookup)).toBeNull()
    expect(catalogModelOf({ provider: null, model: null }, lookup)).toBeNull()
  })
})

describe('one-hour cache writes', () => {
  const writes = group({ cacheWriteTokens: 2 * M, cacheWrite1hTokens: M })
  const unsplit = group({ cacheWriteTokens: 2 * M, cacheWriteUnsplitTokens: M })

  test('cost twice the input price only where the target has that rate', () => {
    expect(actual([writes], at('anthropic', 'claude-test'))).toBeCloseTo(5 + 8, 9)
    expect(actual([writes], at('openai', 'no-write-price'))).toBeCloseTo(4, 9)
    // Typed prices are taken as typed.
    expect(actual([writes], custom({ cacheWrite: 5 }))).toBeCloseTo(10, 9)
    const luna = lookupPi('openai', 'gpt-5.6-luna')!
    expect(luna.cost.cacheWrite).toBeGreaterThan(0)
    expect(priceScenario([writes], all(at('openai', luna.id)), lookupPi).cost!.actualUsd).toBeCloseTo(
      2 * luna.cost.cacheWrite,
      9
    )
  })

  test('an unknown split makes a Claude result approximate, at the ordinary rate, and no other', () => {
    const claude = priceScenario([unsplit], all(at('anthropic', 'claude-test')), lookup)
    expect(claude.cost!.actualUsd).toBeCloseTo(10, 9)
    expect(claude.notes).toEqual(['one-hour-unknown'])
    expect(priceScenario([unsplit], all(at('openai', 'tiered')), lookup).notes).toEqual(['cache-write-as-input'])
    expect(priceScenario([writes], all(at('anthropic', 'claude-test')), lookup).notes).toEqual([])
  })
})

describe('long-prompt tiers', () => {
  const tiered = at('openai', 'tiered')

  test('thresholds come from every target, once each and ascending', () => {
    const swaps: SpendCompareScenario = { id: 'b', swaps: [{ provider: 'a', model: 'b', target: tiered }] }
    expect(promptThresholds([all(at('anthropic', 'claude-test')), all(tiered), swaps], lookup)).toEqual([
      100_000, 200_000,
    ])
    expect(promptThresholds([all(custom({}))], lookup)).toEqual([])
  })

  test('per-call groups are priced as pi prices each call', () => {
    const calls = [50_000, 100_000, 100_001, 200_000, 200_001, 900_000].map((prompt) => ({
      input: prompt - 20_000,
      cacheRead: 20_000,
      cacheWrite: 0,
      output: 1_000,
    }))
    const expected = calls.reduce((sum, call) => {
      const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
      return sum + calculateCost(lookup('openai', 'tiered')!, { ...call, totalTokens: 0, cost }).total
    }, 0)
    const groups = calls.map((call) => {
      const prompt = call.input + call.cacheRead
      return group({
        inputTokens: call.input,
        cacheReadTokens: call.cacheRead,
        outputTokens: call.output,
        promptAbove: [200_000, 100_000].find((threshold) => prompt > threshold) ?? 0,
      })
    })
    const result = priceScenario(groups, all(tiered), lookup)
    expect(result.cost!.actualUsd).toBeCloseTo(expected, 9)
    expect(result.notes).toEqual(['cache-write-as-input'])
  })

  test('summed tokens keep base prices, approximate only when a call could have passed a tier', () => {
    const summed = (promptAbove: number) =>
      priceScenario([group({ inputTokens: M, promptAbove, summed: true })], all(tiered), lookup)
    expect(summed(200_000).cost!.actualUsd).toBeCloseTo(1, 9)
    expect(summed(200_000).notes).toContain('long-prompts-unknown')
    expect(summed(0).notes).not.toContain('long-prompts-unknown')
    const flat = priceScenario([group({ inputTokens: M, promptAbove: 200_000, summed: true })], all(custom({})), lookup)
    expect(flat.notes).toEqual([])
  })
})

describe('individual swaps', () => {
  const groups = [
    group({ model: 'a', inputTokens: M, listUsd: 7 }),
    group({ model: 'b', inputTokens: M, listUsd: 11, approximate: true }),
    group({ provider: null, model: null, cacheReadTokens: M, listUsd: 13 }),
  ]

  test('each model gets its own target; the rest keep their list price', () => {
    const swaps = (kept: string) => ({
      id: 's',
      swaps: [
        { provider: 'anthropic', model: kept === 'a' ? 'b' : 'a', target: at('openai', 'no-write-price') },
        { provider: null, model: null, target: custom({ cacheRead: 1 }) },
      ],
    })
    const keptB = priceScenario(groups, swaps('b'), lookup)
    expect(keptB.cost!.actualUsd).toBeCloseTo(2 + 11 + 1, 9)
    expect(keptB.notes).toEqual(['kept-approximate', 'cache-write-as-input'])
    // The hit rate is that of the swapped calls, and moves only them.
    expect(keptB.hitRate).toBe(0.5)
    expect(spendCompareCostAt(keptB, 0)).toBeCloseTo(2 + 11 + 2, 9)
    const keptA = priceScenario(groups, swaps('a'), lookup)
    expect(keptA.cost!.actualUsd).toBeCloseTo(7 + 2 + 1, 9)
    expect(keptA.notes).not.toContain('kept-approximate')
  })

  test('moving everything includes calls with an unknown model', () => {
    expect(actual(groups, custom({ cacheRead: 1 }))).toBeCloseTo(2 + 2 + 1, 9)
  })

  test('one target without a price leaves the total unknown', () => {
    const swaps = [{ provider: 'anthropic', model: 'a', target: at('x', 'unpriced') }]
    expect(priceScenario(groups, { id: 's', swaps }, lookup).cost).toBeNull()
  })
})

test('calls that reported no tokens make a result approximate', () => {
  expect(priceScenario([group({ emptyCalls: 2 })], all(custom({})), lookup).notes).toEqual(['no-tokens'])
})

test('a month is the daily average over an average month, once there is a day to go by', () => {
  expect(spendPerMonth(29.5, 29.5)).toBeCloseTo(365 / 12, 9)
  expect(spendPerMonth(5, 0.4)).toBeNull()
})
