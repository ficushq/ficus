import { describe, expect, test } from 'bun:test'
import { assertLogPattern, resolveLogSearch } from './log-search'

const NOW = Date.parse('2026-12-25T18:00:00Z')
const iso = (ms: number) => new Date(ms).toISOString()

describe('resolveLogSearch', () => {
  test('resolves durations against the given clock and defaults the end to now', () => {
    const search = resolveLogSearch({ since: '24h' }, NOW)
    expect([iso(search.sinceMs), iso(search.untilMs)]).toEqual(['2026-12-24T18:00:00.000Z', '2026-12-25T18:00:00.000Z'])
    expect(resolveLogSearch({ since: '90m', until: '30s' }, NOW)).toEqual({
      sinceMs: NOW - 90 * 60_000,
      untilMs: NOW - 30_000,
    })
  })

  test('reads ISO times without a zone as UTC and honours an offset', () => {
    expect(iso(resolveLogSearch({ since: '2026-12-25' }, NOW).sinceMs)).toBe('2026-12-25T00:00:00.000Z')
    expect(iso(resolveLogSearch({ since: '2026-12-25T08:30' }, NOW).sinceMs)).toBe('2026-12-25T08:30:00.000Z')
    expect(iso(resolveLogSearch({ since: '2026-12-25T08:30:00+02:00' }, NOW).sinceMs)).toBe('2026-12-25T06:30:00.000Z')
  })

  test('searches the 24 hours before the end when only a pattern or an end is given', () => {
    expect(resolveLogSearch({ grep: 'pool' }, NOW)).toEqual({ sinceMs: NOW - 86_400_000, untilMs: NOW, grep: 'pool' })
    expect(iso(resolveLogSearch({ until: '2026-12-20' }, NOW).sinceMs)).toBe('2026-12-19T00:00:00.000Z')
  })

  test('treats a future end as now and refuses a future or reversed start', () => {
    expect(resolveLogSearch({ since: '1h', until: '2027-01-01' }, NOW).untilMs).toBe(NOW)
    expect(() => resolveLogSearch({ since: '2027-01-01' }, NOW)).toThrow('before')
    expect(() => resolveLogSearch({ since: '1h', until: '2h' }, NOW)).toThrow('before')
  })

  test('allows exactly the maximum range and refuses more', () => {
    expect(resolveLogSearch({ since: '7d' }, NOW).sinceMs).toBe(NOW - 7 * 86_400_000)
    expect(() => resolveLogSearch({ since: '8d' }, NOW)).toThrow('7 days')
    // The limit is on the width of the range, not on how old it is.
    expect(() => resolveLogSearch({ since: '30d', until: '25d' }, NOW)).not.toThrow()
  })

  test.each(['', 'yesterday', '24', '1w', '-5h', '2026-13-45', '12/25/2026', '$(date)'])(
    'refuses %p as a time',
    (raw) => {
      expect(() => resolveLogSearch({ since: raw }, NOW)).toThrow('Invalid since value')
    }
  )
})

describe('assertLogPattern', () => {
  test.each([
    'pool',
    'freeze|stall',
    '^2026.*\\[db\\]',
    'a\\\\1',
    'x\\{2}',
    '{"level":"warn"}',
    '{}',
    '--help',
    '$(id); `id`',
  ])('accepts %p', (pattern) => {
    expect(() => assertLogPattern(pattern)).not.toThrow()
  })

  test.each([
    ['', 'empty'],
    ['a\nb', 'single line'],
    ['a\0b', 'single line'],
    ['(a+)\\1', 'Back-references'],
    ['\\\\\\1', 'Back-references'],
    ['(a{1000}){1000}', 'Repeat counts'],
    ['a{,5}', 'Repeat counts'],
    ['a'.repeat(257), 'longer than 256'],
  ])('refuses %p', (pattern, reason) => {
    expect(() => assertLogPattern(pattern)).toThrow(reason)
  })
})
