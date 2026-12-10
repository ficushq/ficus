import { describe, expect, test } from 'bun:test'
import type { LightCompletionRequest } from '../model-tiers/light-completion'
import {
  currentSummary,
  decidePersonSummary,
  PERSON_SUMMARY_MAX_CALLS_PER_SWEEP,
  SquadPeopleScheduler,
  summaryKey,
  sweepSquadPeople,
  type PersonActionTime,
  type PersonSummaryDeps,
  type PersonSummaryInput,
  type SquadPeopleSweepResult,
  type StoredPersonSummary,
} from './service'
import { groupPersonActivity } from './timeline'
import type { PersonActionRow } from './actions'

const NOW = new Date('2026-12-09T12:00:00Z')
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000)
const SUMMARY = 'They are shaping the farm bulletin board.'

describe('decidePersonSummary', () => {
  const stored = (generatedMinutesAgo: number, throughMinutesAgo: number | null): StoredPersonSummary => ({
    text: SUMMARY,
    generatedAt: ago(generatedMinutesAgo),
    through: throughMinutesAgo === null ? null : ago(throughMinutesAgo),
  })

  test('an idle person, or one with only covered actions, needs nothing', () => {
    expect(decidePersonSummary({ window: '7d', stored: null, actions: [], now: NOW })).toEqual({ decision: 'no-input' })
    // Outside the window.
    expect(decidePersonSummary({ window: '24h', stored: null, actions: [ago(25 * 60)], now: NOW })).toEqual({
      decision: 'no-input',
    })
    expect(
      decidePersonSummary({ window: '7d', stored: stored(60, 10), actions: [ago(30), ago(10)], now: NOW })
    ).toEqual({ decision: 'not-due', retryAt: null })
  })

  test('three new actions are due at once', () => {
    expect(decidePersonSummary({ window: '7d', stored: null, actions: [ago(1), ago(2), ago(3)], now: NOW })).toEqual({
      decision: 'refresh',
      newest: ago(1),
    })
  })

  test('fewer actions wait until the oldest is 30 minutes old', () => {
    expect(decidePersonSummary({ window: '7d', stored: null, actions: [ago(10)], now: NOW })).toEqual({
      decision: 'not-due',
      retryAt: ago(-20),
    })
    expect(decidePersonSummary({ window: '7d', stored: null, actions: [ago(31), ago(5)], now: NOW })).toEqual({
      decision: 'refresh',
      newest: ago(5),
    })
  })

  test('at most once every 15 minutes, and every 3 hours for the month', () => {
    const many = [ago(1), ago(2), ago(3)]
    expect(decidePersonSummary({ window: '7d', stored: stored(10, 60), actions: many, now: NOW })).toEqual({
      decision: 'throttled',
      retryAt: ago(-5),
    })
    expect(decidePersonSummary({ window: '7d', stored: stored(16, 60), actions: many, now: NOW }).decision).toBe(
      'refresh'
    )
    expect(decidePersonSummary({ window: '30d', stored: stored(60, 120), actions: many, now: NOW })).toEqual({
      decision: 'throttled',
      retryAt: ago(-120),
    })
    expect(decidePersonSummary({ window: '30d', stored: stored(181, 240), actions: many, now: NOW }).decision).toBe(
      'refresh'
    )
  })
})

function fakeDeps(input: {
  actions: PersonActionTime[]
  stored?: Map<string, StoredPersonSummary>
  enabled?: () => boolean
  answer?: string | null
  /** The input each person and window reads; by default the same in every window. */
  input?: (userId: string, since: Date) => PersonSummaryInput
}) {
  const requests: LightCompletionRequest[] = []
  const saved: Array<{ userId: string; window: string; text: string }> = []
  let loads = 0
  const deps: PersonSummaryDeps = {
    isEnabled: input.enabled ?? (() => true),
    loadActionTimes: async () => {
      loads += 1
      return input.actions
    },
    loadStored: async () => input.stored ?? new Map(),
    loadInput: async (_squadId, userId, since) =>
      input.input?.(userId, since) ?? {
        chats: [{ agentTypeId: 'consultant', topic: null, messages: ['Sketch the bulletin board'], latestAt: null }],
        questions: [],
        work: [],
      },
    complete: async (request) => {
      requests.push(request)
      return input.answer === null ? null : { text: input.answer ?? SUMMARY, model: 'lite' }
    },
    save: async (_squadId, userId, window, summary) => {
      saved.push({ userId, window, text: summary.text })
      return true
    },
    now: () => NOW,
  }
  return { deps, requests, saved, loads: () => loads }
}

describe('sweepSquadPeople', () => {
  test('an idle squad asks the model for nothing', async () => {
    const { deps, requests } = fakeDeps({ actions: [] })
    const result = await sweepSquadPeople('squad', deps)
    expect(result).toEqual({ attempts: new Map(), nextAt: null })
    expect(requests).toEqual([])
  })

  test('does nothing at all while the switch is off', async () => {
    const { deps, requests, loads } = fakeDeps({
      actions: [1, 2, 3].map((minutes) => ({ userId: 'alice', at: ago(minutes) })),
      enabled: () => false,
    })
    expect((await sweepSquadPeople('squad', deps)).attempts.size).toBe(0)
    expect(loads()).toBe(0)
    expect(requests).toEqual([])
  })

  test('refreshes each due window once, on the Lite tier under its own cost label', async () => {
    const { deps, requests, saved } = fakeDeps({
      input: (_userId, since) => ({
        chats: [
          {
            agentTypeId: 'consultant',
            topic: null,
            messages: [`Board work since ${since.toISOString()}`],
            latestAt: null,
          },
        ],
        questions: [],
        work: [],
      }),
      actions: [...[1, 2, 3].map((minutes) => ({ userId: 'alice', at: ago(minutes) })), { userId: 'bob', at: ago(5) }],
    })
    const result = await sweepSquadPeople('squad', deps)
    expect([...result.attempts.keys()].sort()).toEqual([
      summaryKey('alice', '24h'),
      summaryKey('alice', '30d'),
      summaryKey('alice', '7d'),
    ])
    expect(saved.every((row) => row.userId === 'alice' && row.text === SUMMARY)).toBe(true)
    expect(requests.map((request) => [request.tier, request.purpose])).toEqual(
      Array(3).fill(['lite', 'person-summary'])
    )
    expect(requests[0].source).toEqual({ squadId: 'squad', userId: 'alice' })
    // Bob's one action is due when it is 30 minutes old.
    expect(result.nextAt).toEqual(ago(-25))
  })

  test('an invalid or missing answer keeps the previous summary', async () => {
    for (const answer of ['Approved 2 reviews.', null]) {
      const { deps, saved } = fakeDeps({
        actions: [1, 2, 3].map((minutes) => ({ userId: 'alice', at: ago(minutes) })),
        answer,
      })
      const result = await sweepSquadPeople('squad', deps)
      expect(new Set(result.attempts.values())).toEqual(new Set([answer ? 'invalid' : 'no-answer']))
      expect(saved).toEqual([])
    }
  })

  test('drops the answer when the switch is turned off mid-call', async () => {
    let on = true
    const { deps, saved } = fakeDeps({
      actions: [1, 2, 3].map((minutes) => ({ userId: 'alice', at: ago(minutes) })),
      enabled: () => on,
    })
    const complete = deps.complete
    deps.complete = async (request) => {
      on = false
      return complete(request)
    }
    const result = await sweepSquadPeople('squad', deps)
    expect([...result.attempts.values()]).toEqual(['disabled'])
    expect(saved).toEqual([])
  })

  test('one answer serves every window whose input is the same', async () => {
    const { deps, requests, saved } = fakeDeps({
      actions: [1, 2, 3].map((minutes) => ({ userId: 'alice', at: ago(minutes) })),
    })
    const result = await sweepSquadPeople('squad', deps)
    expect(requests).toHaveLength(1)
    expect([...result.attempts.values()].sort()).toEqual(['reused', 'reused', 'saved'])
    expect(saved.map((row) => row.window).sort()).toEqual(['24h', '30d', '7d'])
  })

  test('people with nothing to read use no call budget and are not looked at again each sweep', async () => {
    const actions = [
      ...Array.from({ length: 8 }, (_, person) =>
        [1, 2, 3].map((minutes) => ({ userId: `quiet-${person}`, at: ago(minutes) }))
      ).flat(),
      ...[1, 2, 3].map((minutes) => ({ userId: 'talker', at: ago(minutes) })),
    ]
    const { deps, requests } = fakeDeps({
      actions,
      input: (userId) =>
        userId === 'talker'
          ? {
              chats: [{ agentTypeId: 'manager', topic: null, messages: ['Start the board'], latestAt: null }],
              questions: [],
              work: [],
            }
          : { chats: [], questions: [], work: [] },
    })
    deps.attempts = new Map()
    const first = await sweepSquadPeople('squad', deps)
    expect(requests).toHaveLength(1)
    expect(first.attempts.get(summaryKey('talker', '7d'))).toBe('reused')
    expect(first.attempts.get(summaryKey('quiet-0', '7d'))).toBe('no-input')
    const second = await sweepSquadPeople('squad', deps)
    expect(second.attempts.size).toBe(0)
  })

  test('a summary whose actions have left the window is not carried forward', async () => {
    const { deps, requests } = fakeDeps({
      actions: [1, 2, 3].map((minutes) => ({ userId: 'alice', at: ago(minutes) })),
      stored: new Map([
        [
          summaryKey('alice', '24h'),
          { text: 'Old billing work.', generatedAt: ago(3 * 24 * 60), through: ago(3 * 24 * 60) },
        ],
        [summaryKey('alice', '7d'), { text: 'Recent board work.', generatedAt: ago(60), through: ago(60) }],
      ]),
      input: (_userId, since) => ({
        chats: [{ agentTypeId: 'consultant', topic: null, messages: [`since ${since.toISOString()}`], latestAt: null }],
        questions: [],
        work: [],
      }),
    })
    await sweepSquadPeople('squad', deps)
    const day = requests.find((request) => request.prompt.includes('Period: the last day.'))!
    const week = requests.find((request) => request.prompt.includes('Period: the last week.'))!
    expect(day.prompt).not.toContain('previous_summary')
    expect(day.system).not.toMatch(/previous summary/i)
    expect(week.prompt).toContain('<previous_summary>\nRecent board work.\n</previous_summary>')
    expect(week.system).toContain('Update the previous summary')
    expect(currentSummary({ text: 'x', generatedAt: ago(5), through: null }, ago(60))).toBeNull()
  })

  test('a stored summary that fails the validator is neither shown nor carried forward', async () => {
    const bad =
      "Previous summary was empty, so this is the first pass. The person is working through Edith's Chlea setup."
    const stored = { text: bad, generatedAt: ago(60), through: ago(60) }
    expect(currentSummary(stored, ago(24 * 60))).toBeNull()
    // A valid one passes through, normalized the way a new answer would be.
    expect(currentSummary({ ...stored, text: 'Fixed the board throttle.' }, ago(24 * 60))?.text).toBe(
      'Fixed the board throttle.'
    )
    const { deps, requests, saved } = fakeDeps({
      actions: [1, 2, 3].map((minutes) => ({ userId: 'alice', at: ago(minutes) })),
      stored: new Map([[summaryKey('alice', '7d'), stored]]),
      answer: "Dug into the Chlea setup in Edith's copy.",
      // A different input per window, so each window asks the model itself.
      input: (_userId, since) => ({
        chats: [{ agentTypeId: 'consultant', topic: null, messages: [`since ${since.toISOString()}`], latestAt: null }],
        questions: [],
        work: [],
      }),
    })
    await sweepSquadPeople('squad', deps)
    const week = requests.find((request) => request.prompt.includes('Period: the last week.'))!
    expect(week.prompt).not.toContain('first pass')
    expect(week.prompt).not.toContain('previous_summary')
    expect(week.system).not.toMatch(/previous summary/i)
    // The next refresh replaces the bad row, so it heals without a migration.
    expect(saved.find((row) => row.window === '7d')?.text).toBe("Dug into the Chlea setup in Edith's copy.")
  })

  test('caps the model calls of one sweep and looks again shortly', async () => {
    const actions = Array.from({ length: 5 }, (_, person) =>
      [1, 2, 3].map((minutes) => ({ userId: `person-${person}`, at: ago(minutes) }))
    ).flat()
    const { deps, requests } = fakeDeps({
      actions,
      input: (userId, since) => ({
        chats: [
          {
            agentTypeId: 'consultant',
            topic: null,
            messages: [`${userId} since ${since.toISOString()}`],
            latestAt: null,
          },
        ],
        questions: [],
        work: [],
      }),
    })
    const result = await sweepSquadPeople('squad', deps)
    expect(requests).toHaveLength(PERSON_SUMMARY_MAX_CALLS_PER_SWEEP)
    expect(result.nextAt).toEqual(ago(-1))
  })
})

describe('SquadPeopleScheduler', () => {
  function harness(results: SquadPeopleSweepResult[] = []) {
    let now = 0
    const timers: Array<{ at: number; fire: () => void; cancelled: boolean }> = []
    const sweeps: string[] = []
    const scheduler = new SquadPeopleScheduler({
      sweep: async (squadId) => {
        sweeps.push(squadId)
        return results.shift() ?? { attempts: new Map(), nextAt: null }
      },
      debounceMs: 1_000,
      minGapMs: 10_000,
      now: () => now,
      setTimer: (fire, ms) => {
        const timer = { at: now + ms, fire, cancelled: false }
        timers.push(timer)
        return () => {
          timer.cancelled = true
        }
      },
    })
    const advance = async (ms: number) => {
      now += ms
      for (const timer of timers.filter((entry) => !entry.cancelled && entry.at <= now)) {
        timer.cancelled = true
        timer.fire()
      }
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    const pending = () => timers.filter((timer) => !timer.cancelled).length
    return { scheduler, sweeps, advance, pending }
  }

  test('a burst of hints makes one debounced sweep, and an idle squad keeps no timer', async () => {
    const { scheduler, sweeps, advance, pending } = harness()
    for (let i = 0; i < 5; i += 1) scheduler.noteSquad('a')
    expect(pending()).toBe(1)
    await advance(1_000)
    expect(sweeps).toEqual(['a'])
    expect(pending()).toBe(0)
    expect(scheduler.size).toBe(0)
  })

  test('sweeps again when something pending becomes due', async () => {
    const { scheduler, sweeps, advance, pending } = harness([{ attempts: new Map(), nextAt: new Date(60_000) }])
    scheduler.noteSquad('a')
    await advance(1_000)
    expect(pending()).toBe(1)
    await advance(59_000)
    expect(sweeps).toEqual(['a', 'a'])
    expect(scheduler.size).toBe(0)
  })

  test('forget and clear drop timers', async () => {
    const { scheduler, pending } = harness()
    scheduler.noteSquad('a')
    scheduler.noteSquad('b')
    scheduler.forget('a')
    expect(pending()).toBe(1)
    scheduler.clear()
    expect(pending()).toBe(0)
  })
})

describe('groupPersonActivity', () => {
  const row = (userId: string, kind: PersonActionRow['kind'], minutes: number, agentId: string | null = null) => ({
    userId,
    kind,
    at: ago(minutes),
    workStreamId: null,
    agentId,
    refId: `${userId}-${kind}-${minutes}`,
    detail: null,
  })

  test("groups a day's messages per chat and counts the chips", () => {
    const people = groupPersonActivity([
      row('alice', 'chat', 1, 'consultant'),
      row('bob', 'review_approved', 2),
      row('alice', 'question_answered', 3),
      row('alice', 'chat', 4, 'consultant'),
      row('alice', 'chat', 5, 'manager'),
      row('alice', 'chat', 26 * 60, 'consultant'),
      row('alice', 'work_started', 30 * 60),
    ])
    expect(people.map((person) => person.userId)).toEqual(['alice', 'bob'])
    const [alice] = people
    expect(alice.counts).toEqual({ chats: 4, answers: 1, reviews: 0, started: 1 })
    expect(alice.timeline.map((item) => [item.kind, item.agentId, item.count])).toEqual([
      ['chat', 'consultant', 2],
      ['question_answered', null, 1],
      ['chat', 'manager', 1],
      ['chat', 'consultant', 1],
      ['work_started', null, 1],
    ])
  })
})

describe('failed attempts', () => {
  test('an invalid or missing answer is not retried within the interval, then is', async () => {
    for (const answer of ['Approved 2 reviews.', null]) {
      const { deps, requests } = fakeDeps({
        actions: [1, 2, 3].map((minutes) => ({ userId: 'alice', at: ago(minutes) })),
        answer,
      })
      deps.attempts = new Map()
      let now = NOW
      deps.now = () => now
      const first = await sweepSquadPeople('squad', deps)
      expect(requests).toHaveLength(3)
      // The scheduler is told to come back once the 15-minute interval has passed.
      expect(first.nextAt).toEqual(new Date(NOW.getTime() + 15 * 60_000))

      now = new Date(NOW.getTime() + 2 * 60_000)
      const second = await sweepSquadPeople('squad', deps)
      expect(second.attempts.size).toBe(0)
      expect(requests).toHaveLength(3)

      // After 15 minutes the day and week windows try again; the month waits 3 hours.
      now = new Date(NOW.getTime() + 16 * 60_000)
      const third = await sweepSquadPeople('squad', deps)
      expect([...third.attempts.keys()].sort()).toEqual([summaryKey('alice', '24h'), summaryKey('alice', '7d')])
      expect(requests).toHaveLength(5)

      now = new Date(NOW.getTime() + 2 * 60 * 60_000)
      await sweepSquadPeople('squad', deps)
      expect(requests.filter((request) => request.prompt.includes('Period: the last month.'))).toHaveLength(1)

      now = new Date(NOW.getTime() + 3 * 60 * 60_000 + 60_000)
      await sweepSquadPeople('squad', deps)
      expect(requests.filter((request) => request.prompt.includes('Period: the last month.'))).toHaveLength(2)
    }
  })

  test('the decision throttles on the last attempt as well as the last save', () => {
    expect(
      decidePersonSummary({
        window: '7d',
        stored: null,
        actions: [ago(1), ago(2), ago(3)],
        now: NOW,
        lastAttemptAt: ago(5),
      })
    ).toEqual({ decision: 'throttled', retryAt: ago(-10) })
  })
})
