import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { eq, inArray } from 'drizzle-orm'
import type { SpendTokenSplit } from '@ficus/shared'
import { db, inferenceUsage, inferenceUsageDaily } from '../../db'
import type { Account, AccountStoreV1 } from '../agent/account-store'
import { detailCutoff, spendBreakdown, spendSummary } from './query'

// Fixed clock: 2026-09-20 12:00 UTC, 180-day retention, so detail rows start 2026-03-24.
const now = new Date('2026-09-20T12:00:00Z')
const retentionDays = 180
const squadA = crypto.randomUUID()
const squadB = crypto.randomUUID()
/** A token split with the given counts and zeros for the rest. */
const split = (counts: Partial<SpendTokenSplit> = {}): SpendTokenSplit => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  ...counts,
})
let marker: string

const store = (): AccountStoreV1 => ({
  version: 1,
  accounts: {
    'openai-codex': [
      {
        id: `acc_${marker}`,
        label: 'Work ChatGPT',
        enabled: true,
        credential: { type: 'oauth', access: 'a', refresh: 'r', expires: 1 } as never,
        createdAt: Date.parse('2026-01-01T00:00:00Z'),
        subscription: { plan: 'pro', planSource: 'detected', detectedPlan: 'pro' },
      },
    ],
    anthropic: [
      {
        id: `cc_${marker}`,
        label: 'Claude Code',
        enabled: true,
        kind: 'claude-code',
        credential: { type: 'api_key', key: 'x' } as never,
        createdAt: Date.parse('2026-01-01T00:00:00Z'),
        subscription: { detectedPlan: 'max' },
      },
    ],
  },
})

// As if pruning had run up to the 180-day cutoff.
const options = () => ({ now, retentionDays, store: store(), prunedBefore: '2026-03-24' })
const september = { from: new Date('2026-09-01T00:00:00Z'), to: new Date('2026-10-01T00:00:00Z') }

beforeEach(async () => {
  marker = crypto.randomUUID().slice(0, 8)
  await db.insert(inferenceUsage).values([
    {
      occurredAt: new Date('2026-09-20T08:00:00Z'),
      feature: 'agent-turn',
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      billing: 'api',
      inputTokens: 1000,
      costNanodollars: 3_000_000_000,
      listCostNanodollars: 3_000_000_000,
      squadId: squadA,
      source: { marker },
    },
    {
      occurredAt: new Date('2026-09-19T08:00:00Z'),
      feature: 'agent-turn',
      provider: 'anthropic',
      model: 'claude-opus-4-5',
      billing: 'api',
      outputTokens: 500,
      costNanodollars: 1_000_000_000,
      listCostNanodollars: 1_000_000_000,
      squadId: squadA,
      source: { marker },
    },
    {
      occurredAt: new Date('2026-09-19T09:00:00Z'),
      feature: 'agent-turn',
      provider: 'openai-codex',
      model: 'gpt-5.5',
      accountId: `acc_${marker}`,
      billing: 'subscription',
      inputTokens: 2000,
      costNanodollars: 0,
      listCostNanodollars: 5_000_000_000,
      squadId: squadB,
      source: { marker },
    },
  ])
  // A rolled-up day before the retention window, and a stale rollup row inside it that must be ignored.
  await db.insert(inferenceUsageDaily).values([
    {
      day: '2026-02-10',
      feature: 'agent-turn',
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      billing: 'api',
      squadId: squadA,
      calls: 7,
      inputTokens: 70,
      costNanodollars: 2_000_000_000,
      listCostNanodollars: 2_000_000_000,
    },
    {
      day: '2026-09-19',
      feature: 'agent-turn',
      billing: 'api',
      squadId: squadA,
      calls: 99,
      costNanodollars: 99_000_000_000,
    },
  ])
})

afterEach(async () => {
  await db.delete(inferenceUsage).where(inArray(inferenceUsage.squadId, [squadA, squadB]))
  await db.delete(inferenceUsageDaily).where(inArray(inferenceUsageDaily.squadId, [squadA, squadB]))
})

describe('spend queries', () => {
  test('the retention cutoff is a whole UTC day', () => {
    expect(detailCutoff(now, 180).toISOString()).toBe('2026-03-24T00:00:00.000Z')
  })

  test('inside the retention window only per-call rows count, never rollups', async () => {
    const summary = await spendSummary(september, { squadId: squadA }, options())
    expect(summary.totals).toMatchObject({ calls: 2, billedUsd: 4, listUsd: 4, inputTokens: 1000, outputTokens: 500 })
    expect(summary.series).toEqual([
      { day: '2026-09-19', billedUsd: 1, listUsd: 1, calls: 1, tokens: 500, ...split({ outputTokens: 500 }) },
      { day: '2026-09-20', billedUsd: 3, listUsd: 3, calls: 1, tokens: 1000, ...split({ inputTokens: 1000 }) },
    ])
    // A squad filter is a slice of the calls: subscription fees cannot be split by it.
    expect(summary.subscriptions).toEqual([])
    expect(summary.meta).toMatchObject({ retentionDays: 180, feesIncluded: false })
  })

  test('before the retention window, daily rollups answer', async () => {
    const summary = await spendSummary(
      { from: new Date('2026-02-01T00:00:00Z'), to: new Date('2026-09-21T00:00:00Z') },
      { squadId: squadA },
      options()
    )
    expect(summary.totals).toMatchObject({ calls: 9, billedUsd: 6 })
    expect(summary.series[0]).toEqual({
      day: '2026-02-10',
      billedUsd: 2,
      listUsd: 2,
      calls: 7,
      tokens: 70,
      ...split({ inputTokens: 70 }),
    })
  })

  test('subscription calls bill nothing, fees are line items, and the preview prices every call', async () => {
    const summary = await spendSummary(september, { accountId: `openai-codex/acc_${marker}` }, options())
    expect(summary.totals).toMatchObject({
      calls: 1,
      billedUsd: 0,
      listUsd: 5,
      subscriptionFeesUsd: 133.33,
      totalUsd: 133.33,
    })
    expect(summary.subscriptions).toEqual([
      expect.objectContaining({
        provider: 'openai-codex',
        accountId: `acc_${marker}`,
        plan: 'pro',
        planLabel: 'ChatGPT Pro 200',
        monthlyPriceUsd: 200,
        priceSource: 'default',
        needsChoice: false,
        // September up to and including today (20 of 30 days); the rest has not happened yet.
        feeUsd: Math.round(((200 * 20) / 30) * 100) / 100,
        calls: 1,
        listUsd: 5,
      }),
    ])
  })

  test('each ChatGPT Pro tier counts its own fee in line items and the month projection', async () => {
    const codexAccount = (id: string, subscription: NonNullable<Account['subscription']>): Account => ({
      id: `${id}_${marker}`,
      enabled: true,
      credential: { type: 'oauth', access: 'a', refresh: 'r', expires: 1 } as never,
      createdAt: Date.parse('2026-01-01T00:00:00Z'),
      subscription,
    })
    const tiers: AccountStoreV1 = {
      version: 1,
      accounts: {
        'openai-codex': [
          codexAccount('lite', { plan: 'prolite', planSource: 'detected', detectedPlan: 'prolite' }),
          // Stored before the tiers existed: the plain pro plan is the $200 tier.
          codexAccount('legacy', { plan: 'pro', planSource: 'detected', detectedPlan: 'pro' }),
          codexAccount('max', { plan: 'promax', planSource: 'manual', detectedPlan: 'pro' }),
        ],
      },
    }
    // Subscription calls bill nothing, so the projection is the three monthly fees alone.
    const summary = await spendSummary(
      september,
      { provider: 'openai-codex', billing: 'subscription' },
      { ...options(), store: tiers }
    )
    const lines = summary.subscriptions.map((line) => [line.plan, line.planLabel, line.monthlyPriceUsd, line.feeUsd])
    expect(lines).toEqual([
      ['prolite', 'ChatGPT Pro 100', 100, 66.67],
      ['pro', 'ChatGPT Pro 200', 200, 133.33],
      ['promax', 'ChatGPT Pro 500', 500, 333.33],
    ])
    expect(summary.totals.subscriptionFeesUsd).toBeCloseTo(533.33, 2)
    expect(summary.projection.monthUsd).toBe(800)
  })

  test('an unknown plan is listed for a choice and counts no fee', async () => {
    const summary = await spendSummary(september, { provider: 'anthropic' }, options())
    const claudeCode = summary.subscriptions.find((line) => line.accountId === `cc_${marker}`)
    expect(claudeCode).toMatchObject({ plan: null, detectedPlan: 'max', needsChoice: true, feeUsd: 0 })
  })

  test('breaks spend down by one or two dimensions with labels', async () => {
    const byModel = await spendBreakdown(september, { squadId: squadA }, 'model', undefined, 50, options())
    expect(byModel.rows.map((row) => [row.key, row.billedUsd])).toEqual([
      ['claude-sonnet-4-5', 3],
      ['claude-opus-4-5', 1],
    ])
    const twoWay = await spendBreakdown(
      september,
      { feature: 'agent-turn', squadId: undefined },
      'billing',
      'provider',
      50,
      options()
    )
    const mine = twoWay.rows.filter((row) => row.key === 'subscription' && row.key2 === 'openai-codex')
    expect(mine[0]).toMatchObject({ label: 'Subscription', label2: 'OpenAI Codex' })

    const limited = await spendBreakdown(september, { squadId: squadA }, 'model', undefined, 1, options())
    expect(limited.rows).toHaveLength(1)
    expect(limited.truncated).toBe(true)

    const bySquad = await spendBreakdown(september, { model: 'gpt-5.5' }, 'squad', undefined, 50, options())
    expect(bySquad.rows.find((row) => row.key === squadB)?.label).toBe(`Deleted (${squadB.slice(0, 8)})`)
  })

  test('ordering by tokens counts all four kinds, across rollups and per-call rows, before the row limit', async () => {
    const cached = split({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 9000, cacheWriteTokens: 300 })
    const rolledUp = split({ inputTokens: 10, cacheReadTokens: 600 })
    await db.insert(inferenceUsage).values({
      occurredAt: new Date('2026-09-18T08:00:00Z'),
      feature: 'agent-turn',
      provider: 'openai-codex',
      model: 'cached-model',
      billing: 'subscription',
      ...cached,
      costNanodollars: 0,
      listCostNanodollars: 500_000_000,
      squadId: squadA,
      source: { marker },
    })
    await db.insert(inferenceUsageDaily).values({
      day: '2026-02-11',
      feature: 'agent-turn',
      provider: 'openai-codex',
      model: 'cached-model',
      billing: 'subscription',
      squadId: squadA,
      calls: 2,
      ...rolledUp,
    })
    const range = { from: new Date('2026-02-01T00:00:00Z'), to: september.to }
    const breakdown = (limit: number, sort?: 'cost' | 'tokens') =>
      spendBreakdown(range, { squadId: squadA }, 'model', undefined, limit, options(), sort)

    // It bills nothing, so by cost it is last and a short list drops it. By tokens it leads.
    const byCost = await breakdown(50)
    expect(byCost.rows.map((row) => row.key)).toEqual(['claude-sonnet-4-5', 'claude-opus-4-5', 'cached-model'])
    expect((await breakdown(2)).rows.map((row) => row.key)).not.toContain('cached-model')
    const byTokens = await breakdown(1, 'tokens')
    expect(byTokens.truncated).toBe(true)
    expect(byTokens.rows).toEqual([
      expect.objectContaining({
        key: 'cached-model',
        calls: 3,
        tokens: 10_030,
        billedUsd: 0,
        listUsd: 0.5,
        ...split({ inputTokens: 110, outputTokens: 20, cacheReadTokens: 9600, cacheWriteTokens: 300 }),
      }),
    ])
    const all = await breakdown(50, 'tokens')
    expect(all.rows.map((row) => [row.key, row.tokens])).toEqual([
      ['cached-model', 10_030],
      ['claude-sonnet-4-5', 1070],
      ['claude-opus-4-5', 500],
    ])

    const summary = await spendSummary(range, { squadId: squadA }, options())
    expect(summary.series.find((point) => point.day === '2026-09-18')).toMatchObject({ tokens: 9420, ...cached })
    expect(summary.series.find((point) => point.day === '2026-02-11')).toMatchObject({ tokens: 610, ...rolledUp })
  })

  test('a range with no calls has zero tokens, no series and no rows', async () => {
    const empty = { squadId: crypto.randomUUID() }
    const summary = await spendSummary(september, empty, options())
    expect(summary.totals).toMatchObject({ calls: 0, listUsd: 0, approximate: false, ...split() })
    expect(summary.series).toEqual([])
    const breakdown = await spendBreakdown(september, empty, 'model', undefined, 50, options(), 'tokens')
    expect(breakdown).toEqual({ by: 'model', rows: [], truncated: false })
  })

  test('backfilled agent turns count at list price only, under a before-tracking label', async () => {
    const agentId = crypto.randomUUID()
    await db.insert(inferenceUsage).values({
      occurredAt: new Date('2026-09-02T08:00:00Z'),
      feature: 'agent-turn',
      billing: 'unknown',
      inputTokens: 4000,
      costNanodollars: 0,
      listCostNanodollars: 7_000_000_000,
      costEstimated: true,
      squadId: squadB,
      agentId,
      source: { marker, backfilled: true, from: 'executions' },
      dedupeKey: `exec:${crypto.randomUUID()}`,
    })
    const byAgent = await spendBreakdown(september, { squadId: squadB }, 'agent', undefined, 5, options())
    // Ranked by billed spend: the backfilled agent bills nothing, so it comes after anything that does.
    expect(byAgent.rows.find((row) => row.key === agentId)).toMatchObject({
      calls: 1,
      billedUsd: 0,
      listUsd: 7,
      approximate: true,
    })
    const byBilling = await spendBreakdown(september, { squadId: squadB }, 'billing', undefined, 50, options())
    expect(byBilling.rows.find((row) => row.key === 'unknown')).toMatchObject({
      label: 'Before tracking: billing unknown',
      billedUsd: 0,
      listUsd: 7,
    })
    const summary = await spendSummary(september, { squadId: squadB }, options())
    expect(summary.totals).toMatchObject({ calls: 2, billedUsd: 0, listUsd: 12 })
  })

  test('the account filter matches provider and id', async () => {
    const other = await spendSummary(september, { accountId: `anthropic/acc_${marker}` }, options())
    expect(other.totals.calls).toBe(0)
    await db.delete(inferenceUsage).where(eq(inferenceUsage.squadId, squadB))
  })
})
