import { describe, expect, test } from 'bun:test'
import { daysInRange, formatCacheHitRate, formatEffectivePrice, formatTokens, periodRange } from './spendUi'

const now = new Date('2026-03-15T18:30:00Z')

describe('periodRange', () => {
  test('rolling periods end after today (UTC) and include it', () => {
    expect(periodRange('7d', now)).toEqual({ from: '2026-03-09T00:00:00.000Z', to: '2026-03-16T00:00:00.000Z' })
    expect(periodRange('30d', now).from).toBe('2026-02-14T00:00:00.000Z')
  })

  test('calendar months follow UTC month boundaries, across a year', () => {
    expect(periodRange('month', now)).toEqual({ from: '2026-03-01T00:00:00.000Z', to: '2026-04-01T00:00:00.000Z' })
    expect(periodRange('last-month', now)).toEqual({
      from: '2026-02-01T00:00:00.000Z',
      to: '2026-03-01T00:00:00.000Z',
    })
    expect(periodRange('last-month', new Date('2026-01-03T00:00:00Z')).from).toBe('2025-12-01T00:00:00.000Z')
  })

  test('a custom range includes its last day, and never ends before it starts', () => {
    expect(periodRange('custom', now, { from: '2026-01-10', to: '2026-01-12' })).toEqual({
      from: '2026-01-10T00:00:00.000Z',
      to: '2026-01-13T00:00:00.000Z',
    })
    expect(periodRange('custom', now, { from: '2026-01-10', to: '2026-01-01' }).to).toBe('2026-01-11T00:00:00.000Z')
  })
})

test('daysInRange lists each UTC day', () => {
  expect(daysInRange('2026-02-27T00:00:00.000Z', '2026-03-02T00:00:00.000Z')).toEqual([
    '2026-02-27',
    '2026-02-28',
    '2026-03-01',
  ])
})

test('formatTokens is compact', () => {
  expect([formatTokens(950), formatTokens(12_300), formatTokens(4_560_000), formatTokens(2e9)]).toEqual([
    '950',
    '12.3k',
    '4.6M',
    '2.0B',
  ])
})

const split = { inputTokens: 100, cacheReadTokens: 250, cacheWriteTokens: 50, outputTokens: 600 }
const none = { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }

test('the cache hit rate is cache reads over prompt tokens, without output', () => {
  expect(formatCacheHitRate(split)).toBe('62.5%')
  expect(formatCacheHitRate({ ...none, inputTokens: 10 })).toBe('0.0%')
  // Output alone (or nothing at all) has no prompt to hit.
  expect(formatCacheHitRate({ ...none, outputTokens: 10 })).toBe('—')
  expect(formatCacheHitRate(none)).toBe('—')
})

test('the effective price divides list cost by every token', () => {
  expect(formatEffectivePrice({ ...split, listUsd: 0.003, approximate: false })).toBe('$3.00')
  expect(formatEffectivePrice({ ...split, listUsd: 0.003, approximate: true })).toBe('≈ $3.00')
  expect(formatEffectivePrice({ ...split, listUsd: 0, approximate: false })).toBe('$0.00')
  // No call has a known price, so $0 would be wrong.
  expect(formatEffectivePrice({ ...split, listUsd: 0, approximate: true })).toBe('—')
  // Audio billed by the second has a cost and no tokens.
  expect(formatEffectivePrice({ ...none, listUsd: 1, approximate: false })).toBe('—')
})
