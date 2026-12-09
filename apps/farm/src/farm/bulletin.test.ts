import { describe, expect, it } from 'bun:test'
import { FARM_BULLETIN_SEEN_MAX, type SquadPeopleResponse, type SquadPerson } from '@ficus/shared'
import { fromStoredSeen, hasNewSince, mergeSeen, newestSummaryAt, toStoredSeen } from './bulletin'

const person = (userId: string, summaryAt: string | null): SquadPerson => ({
  userId,
  name: userId,
  look: null,
  lastActiveAt: '2026-12-09T12:00:00.000Z',
  counts: { chats: 1, answers: 0, reviews: 0, started: 0 },
  summary: summaryAt ? { text: `${userId} is working on something`, generatedAt: summaryAt } : null,
  timeline: [],
})

const board = (...people: SquadPerson[]): SquadPeopleResponse => ({
  squadId: 'sq',
  window: '7d',
  summariesEnabled: true,
  people,
})

describe('bulletin board marker', () => {
  const at = (iso: string) => Date.parse(iso)

  it('is the newest summary on the board, ignoring people without one', () => {
    expect(
      newestSummaryAt(
        board(person('a', '2026-12-09T10:00:00Z'), person('b', null), person('c', '2026-12-09T11:00:00Z'))
      )
    ).toBe(at('2026-12-09T11:00:00Z'))
    expect(newestSummaryAt(board(person('b', null)))).toBe(0)
    expect(newestSummaryAt(null)).toBe(0)
    expect(newestSummaryAt(undefined)).toBe(0)
  })

  it('shows while a summary is newer than your last look, and never for a board without summaries', () => {
    const bulletin = board(person('a', '2026-12-09T10:00:00Z'), person('b', '2026-12-09T11:00:00Z'))
    expect(hasNewSince(bulletin, undefined)).toBe(true)
    expect(hasNewSince(bulletin, at('2026-12-09T10:30:00Z'))).toBe(true)
    expect(hasNewSince(bulletin, at('2026-12-09T11:00:00Z'))).toBe(false)
    expect(hasNewSince(bulletin, at('2026-12-09T12:00:00Z'))).toBe(false)
    expect(hasNewSince(board(person('a', null)), undefined)).toBe(false)
    // A board you can't read (null) never shows one.
    expect(hasNewSince(null, undefined)).toBe(false)
  })
})

describe('when each board was last opened', () => {
  it('keeps the later time for each board across the account and this browser', () => {
    expect(mergeSeen({ a: 5, b: 9 }, { a: 7, c: 1 }, null, undefined)).toEqual({ a: 7, b: 9, c: 1 })
  })

  it('stores ISO times for only the most recently opened boards, and reads them back', () => {
    const many = Object.fromEntries(
      Array.from({ length: FARM_BULLETIN_SEEN_MAX + 5 }, (_, k) => [`sq-${k}`, Date.UTC(2026, 11, 1) + k * 60_000])
    )
    const stored = toStoredSeen(many)
    expect(Object.keys(stored)).toHaveLength(FARM_BULLETIN_SEEN_MAX)
    // The five opened longest ago are the ones dropped.
    expect(stored['sq-0']).toBeUndefined()
    expect(stored['sq-4']).toBeUndefined()
    expect(stored[`sq-${FARM_BULLETIN_SEEN_MAX + 4}`]).toBe(
      new Date(many[`sq-${FARM_BULLETIN_SEEN_MAX + 4}`]!).toISOString()
    )
    expect(fromStoredSeen(stored)).toEqual(Object.fromEntries(Object.entries(many).slice(5)))
  })

  it('ignores a stored map it cannot read', () => {
    expect(fromStoredSeen({ 'sq-a': 'soon' })).toEqual({})
    expect(fromStoredSeen('sq-a')).toEqual({})
    expect(fromStoredSeen(undefined)).toEqual({})
    expect(toStoredSeen({ a: Number.NaN, b: 0 })).toEqual({})
  })
})
