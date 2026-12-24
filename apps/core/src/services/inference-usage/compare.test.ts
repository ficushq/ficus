import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { inArray } from 'drizzle-orm'
import { spendCompareCostAt, type SpendCompareScenario, type SpendCompareTarget } from '@ficus/shared'
import { db, inferenceUsage, inferenceUsageDaily } from '../../db'
import { spendComparison } from './compare'
import type { ModelLookup, PricedModel } from './pricing'
import { spendSummary } from './query'

const M = 1_000_000
const now = new Date('2026-09-20T12:00:00Z')
const options = { now, retentionDays: 180, prunedBefore: '2026-03-24', store: { version: 1 as const, accounts: {} } }
const september = { from: new Date('2026-09-01T00:00:00Z'), to: new Date('2026-10-01T00:00:00Z') }

const tiered = {
  provider: 'openai',
  id: 'tiered',
  cost: {
    input: 1,
    output: 2,
    cacheRead: 0.1,
    cacheWrite: 0,
    tiers: [{ inputTokensAbove: 200_000, input: 10, output: 20, cacheRead: 1, cacheWrite: 0 }],
  },
} as unknown as PricedModel
const claude = {
  provider: 'anthropic',
  id: 'claude-test',
  cost: { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 },
} as unknown as PricedModel
const lookup: ModelLookup = (provider, id) =>
  [tiered, claude].find((model) => model.provider === provider && model.id === id)

const toTiered: SpendCompareScenario = { id: 'tiered', all: { kind: 'catalog', provider: 'openai', model: 'tiered' } }
const toClaude: SpendCompareScenario = {
  id: 'claude',
  all: { kind: 'catalog', provider: 'anthropic', model: 'claude-test' },
}
const flat: SpendCompareTarget = { kind: 'custom', prices: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } }

let squadId: string
beforeEach(() => {
  squadId = crypto.randomUUID()
})
afterEach(async () => {
  await db.delete(inferenceUsage).where(inArray(inferenceUsage.squadId, [squadId]))
  await db.delete(inferenceUsageDaily).where(inArray(inferenceUsageDaily.squadId, [squadId]))
})

type Row = Partial<typeof inferenceUsage.$inferInsert>
const insert = (...rows: Row[]) =>
  db.insert(inferenceUsage).values(
    rows.map((row) => ({
      occurredAt: new Date('2026-09-10T08:00:00Z'),
      feature: 'agent-turn',
      provider: 'anthropic',
      model: 'claude-test',
      billing: 'api' as const,
      squadId,
      ...row,
    }))
  )
const compare = (scenarios: SpendCompareScenario[], range = september) =>
  spendComparison(range, { squadId }, scenarios, lookup, options)

describe('spendComparison', () => {
  test('a tier applies to each call by its own prompt, never to the sum', async () => {
    await insert(
      // Together far above 200k; only one call is.
      { inputTokens: 150_000, outputTokens: 1_000 },
      { inputTokens: 100_000, cacheReadTokens: 50_000 },
      { inputTokens: 200_000 },
      { inputTokens: 1, cacheReadTokens: 200_000, outputTokens: 1_000 }
    )
    const { scenarios } = await compare([toTiered, toClaude])
    const base = (450_000 * 1 + 1_000 * 2 + 50_000 * 0.1) / M
    const long = (1 * 10 + 200_000 * 1 + 1_000 * 20) / M
    expect(scenarios[0]!.cost!.actualUsd).toBeCloseTo(base + long, 9)
    expect(scenarios[0]!.notes).toEqual(['cache-write-as-input'])
    // Grouping by the first target's thresholds leaves the second's total unchanged.
    expect(scenarios[1]!.cost!.actualUsd).toBeCloseTo((450_001 * 4 + 250_000 * 0.4 + 2_000 * 20) / M, 9)
  })

  test('imported executions and rolled-up days keep base prices and are approximate', async () => {
    await insert({ inputTokens: M, dedupeKey: `exec:${crypto.randomUUID()}` })
    const imported = (await compare([toTiered])).scenarios[0]!
    expect(imported.cost!.actualUsd).toBeCloseTo(1, 9)
    expect(imported.notes).toContain('long-prompts-unknown')

    const rollup = { feature: 'agent-turn', billing: 'api' as const, squadId, calls: 9 }
    await db.insert(inferenceUsageDaily).values([
      { ...rollup, day: '2026-02-10', inputTokens: 2 * M },
      // Inside the detail window: read from per-call rows instead.
      { ...rollup, day: '2026-09-10', inputTokens: 50 * M },
    ])
    const february = { from: new Date('2026-02-01T00:00:00Z'), to: new Date('2026-03-01T00:00:00Z') }
    const rolledUp = await compare([toTiered, toClaude], february)
    expect(rolledUp.usage).toMatchObject({ calls: 9, inputTokens: 2 * M })
    expect(rolledUp.scenarios.map((scenario) => scenario.cost!.actualUsd)).toEqual([2, 8])
    expect(rolledUp.scenarios.map((scenario) => scenario.notes.includes('long-prompts-unknown'))).toEqual([true, false])
    const both = await compare([toTiered], { from: february.from, to: september.to })
    expect(both.scenarios[0]!.cost!.actualUsd).toBeCloseTo(3, 9)
  })

  test('an unknown one-hour split makes a Claude result approximate', async () => {
    await insert({ cacheWriteTokens: M, cacheWrite1hTokens: M })
    const known = (await compare([toClaude])).scenarios[0]!
    expect([known.cost!.actualUsd, known.notes]).toEqual([8, []])
    await insert({ cacheWriteTokens: M, cacheWrite1hTokens: null })
    const mixed = (await compare([toClaude, toTiered])).scenarios
    expect(mixed[0]!.cost!.actualUsd).toBeCloseTo(13, 9)
    expect(mixed[0]!.notes).toEqual(['one-hour-unknown'])
    expect(mixed[1]!.notes).not.toContain('one-hour-unknown')
  })

  test('speech and embeddings are left out and listed; every other call counts, unknown models included', async () => {
    const paid = { costNanodollars: 2e9, listCostNanodollars: 3e9 }
    await insert(
      { inputTokens: M, ...paid },
      { feature: 'decision:triage', provider: 'jev', model: 'jev-1', inputTokens: M, ...paid },
      { feature: 'agent-turn', provider: null, model: null, cacheReadTokens: 2 * M, billing: 'unknown', ...paid },
      { feature: 'embedding:index', provider: 'openai', model: 'e', inputTokens: 9 * M, ...paid },
      { feature: 'embedding:index', provider: 'openai', model: 'e2', inputTokens: 9 * M, ...paid },
      { feature: 'embedding:search', provider: 'openai', model: 'e', inputTokens: 9 * M, ...paid },
      { feature: 'transcription', provider: 'openai', model: 'whisper-1', units: { audioSeconds: 5 }, ...paid },
      { feature: 'tts', provider: 'google', model: 'voice', units: { characters: 5 }, ...paid }
    )
    const swaps: SpendCompareScenario = { id: 'swaps', swaps: [{ provider: null, model: null, target: flat }] }
    const result = await compare([{ id: 'flat', all: flat }, swaps])
    expect(result.usage).toMatchObject({
      calls: 3,
      inputTokens: 2 * M,
      cacheReadTokens: 2 * M,
      billedUsd: 6,
      listUsd: 9,
    })
    expect(result.excluded).toEqual([
      { feature: 'embedding:index', label: 'Memory indexing', calls: 2, billedUsd: 4 },
      ...['embedding:search', 'tts', 'transcription'].map((feature) =>
        expect.objectContaining({ feature, calls: 1, billedUsd: 2 })
      ),
    ])
    expect(result.models.map(({ label, catalog }) => [label, catalog])).toEqual([
      ['Unknown model', null],
      expect.anything(),
      expect.anything(),
    ])
    expect(result.models.find((model) => model.model === 'claude-test')!.catalog).toEqual({
      provider: 'anthropic',
      model: 'claude-test',
    })
    // Everything at $1 a million; and only the unknown model swapped, the others at their recorded list price.
    expect(result.scenarios.map((scenario) => scenario.cost!.actualUsd)).toEqual([4, 2 + 6])
    expect(spendCompareCostAt(result.scenarios[0]!, 0.9)).toBeCloseTo(4, 9)
  })

  test('projects from elapsed time: today counts up to now, a future or empty stretch not at all', async () => {
    // The ledger's first record bounds every range, so make sure one is older than these.
    await insert({ occurredAt: new Date('2025-01-01T00:00:00Z'), inputTokens: 1 })
    const day = (value: string) => new Date(`${value}T00:00:00Z`)
    const elapsed = async (from: string, to: string) =>
      (await compare([], { from: day(from), to: day(to) })).elapsedDays
    expect(await elapsed('2026-09-01', '2026-10-01')).toBe(19.5)
    expect(await elapsed('2026-08-01', '2026-09-01')).toBe(31)
    expect(await elapsed('2026-09-20', '2026-09-21')).toBe(0.5)
    expect(await elapsed('2026-09-25', '2026-09-27')).toBe(0)
  })

  test('matches the summary and never changes the ledger', async () => {
    await insert({ inputTokens: M, costNanodollars: 5e9, listCostNanodollars: 6e9 })
    const before = await db
      .select()
      .from(inferenceUsage)
      .where(inArray(inferenceUsage.squadId, [squadId]))
    const { usage } = await compare([{ id: 'flat', all: flat }])
    const { totals } = await spendSummary(september, { squadId }, options)
    expect(usage).toMatchObject({ calls: totals.calls, billedUsd: totals.billedUsd, listUsd: totals.listUsd })
    expect(
      await db
        .select()
        .from(inferenceUsage)
        .where(inArray(inferenceUsage.squadId, [squadId]))
    ).toEqual(before)
  })
})
