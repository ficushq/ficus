import { beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { Command } from 'commander'
import type { PersonActivityResponse, SquadPeopleResponse, SquadPerson } from '@ficus/shared'
import { apiGet } from '../client'
import { isJsonMode, output, outputError } from '../output'
import {
  describeTimelineItem,
  formatPerson,
  matchPerson,
  parseWindowOption,
  PRINTED_TIMELINE_ROWS,
  squadPeopleCommand,
} from './people'
import { registerUserCommands } from './user'

const apiGetMock = apiGet as ReturnType<typeof mock>

const ALICE = '0c5698c6-2751-44e9-b1a4-67a052baf2d1'
const ALINA = '0c56aaaa-0000-4000-8000-000000000000'
const BOB = 'b0b00000-0000-4000-8000-000000000000'
const SQUAD_A = '47a874b8-c3fd-43bb-bd56-40b9e9f8b378'
const SQUAD_B = 'ffffffff-0000-4000-8000-000000000000'

function person(userId: string, name: string, overrides: Partial<SquadPerson> = {}): SquadPerson {
  return {
    userId,
    name,
    look: null,
    lastActiveAt: '2026-12-09T14:02:00.000Z',
    counts: { chats: 2, answers: 1, reviews: 0, started: 1 },
    summary: { text: `${name} is shaping the People tab.`, generatedAt: '2026-12-09T14:10:00.000Z' },
    timeline: [
      {
        id: 'chat:a:2026-12-09',
        kind: 'chat',
        at: '2026-12-09T14:02:00.000Z',
        count: 2,
        workStream: null,
        agent: { id: 'a', agentTypeId: 'consultant', name: null, purpose: 'Bulletin board ideas' },
        detail: null,
      },
      {
        id: 'work_started:w',
        kind: 'work_started',
        at: '2026-12-09T12:00:00.000Z',
        count: 1,
        workStream: { id: 'w', number: 12, title: 'People tab for squads' },
        agent: null,
        detail: null,
      },
    ],
    ...overrides,
  }
}

const squadPage: SquadPeopleResponse = {
  squadId: SQUAD_A,
  window: '7d',
  summariesEnabled: true,
  people: [person(BOB, 'Bob Reed'), person(ALICE, 'Alice Moss'), person(ALINA, 'Alina Moss')],
}

function routeGets(routes: Record<string, unknown>) {
  apiGetMock.mockImplementation(async (path: string) => {
    if (!(path in routes)) throw new Error(`unexpected GET ${path}`)
    return routes[path]
  })
}

async function runUser(args: string[]): Promise<void> {
  const program = new Command()
  program.exitOverride()
  registerUserCommands(program)
  await program.parseAsync(args, { from: 'user' })
}

async function captureLog(fn: () => Promise<void>): Promise<string> {
  const log = spyOn(console, 'log').mockImplementation(() => {})
  try {
    await fn()
    return log.mock.calls.map((call) => call.join(' ')).join('\n')
  } finally {
    log.mockRestore()
  }
}

beforeEach(() => {
  apiGetMock.mockReset()
  ;(output as ReturnType<typeof mock>).mockClear()
  ;(outputError as ReturnType<typeof mock>).mockClear()
  ;(isJsonMode as ReturnType<typeof mock>).mockReturnValue(true)
})

describe('matchPerson', () => {
  const people = squadPage.people

  it('finds a person by id, exact name, unique id prefix, or unique part of a name', () => {
    expect(matchPerson(people, ALICE.toUpperCase(), 'here').userId).toBe(ALICE)
    expect(matchPerson(people, 'alice moss', 'here').userId).toBe(ALICE)
    expect(matchPerson(people, '0c5698', 'here').userId).toBe(ALICE)
    expect(matchPerson(people, 'bob', 'here').userId).toBe(BOB)
  })

  it('lists the candidates when a name is ambiguous, and explains a miss', () => {
    expect(() => matchPerson(people, 'moss', 'here')).toThrow(
      `"moss" matches 2 people here: Alice Moss (${ALICE}), Alina Moss (${ALINA}). Use the user id.`
    )
    expect(() => matchPerson(people, '0c56', 'here')).toThrow('matches 2 people')
    expect(() => matchPerson(people, 'carol', 'in this squad')).toThrow(
      'No one matching "carol" was active in this squad'
    )
  })
})

describe('formatting', () => {
  it('describes each kind of timeline row in words', () => {
    const [chat, started] = person(ALICE, 'Alice Moss').timeline
    expect(describeTimelineItem(chat)).toBe('2 messages with consultant "Bulletin board ideas"')
    expect(describeTimelineItem(started)).toBe('started #12 People tab for squads')
    expect(describeTimelineItem({ ...started, kind: 'review_approved' })).toBe(
      'approved a review on #12 People tab for squads'
    )
    expect(describeTimelineItem({ ...chat, kind: 'recovery_decision', count: 1, detail: 'retry' })).toBe(
      'decided a recovery (retry) for consultant "Bulletin board ideas"'
    )
  })

  it('leads with the summary and keeps the timeline compact', () => {
    const many = person(ALICE, 'Alice Moss', {
      timeline: Array.from({ length: PRINTED_TIMELINE_ROWS + 3 }, () => person(ALICE, 'x').timeline[1]),
    })
    const lines = formatPerson(many, true)
    expect(lines[0]).toBe('Summary: Alice Moss is shaping the People tab.')
    expect(lines.filter((line) => line.includes('started #12'))).toHaveLength(PRINTED_TIMELINE_ROWS)
    expect(lines.at(-1)).toBe('  … 3 more (use --json for all)')
    expect(formatPerson({ ...many, summary: null }, false)[0]).toContain('switched off')
  })

  it('accepts only the known windows, defaulting to 7d', () => {
    expect(parseWindowOption(undefined)).toBe('7d')
    expect(parseWindowOption('30d')).toBe('30d')
    expect(() => parseWindowOption('1y')).toThrow('24h, 7d, 30d')
  })
})

describe('ficus squad people', () => {
  it('passes a user id to the API filter', async () => {
    const filtered = { ...squadPage, window: '30d' as const, people: [squadPage.people[1]] }
    routeGets({ [`/api/squads/47a874b8/people?window=30d&user=${ALICE}`]: filtered })
    await squadPeopleCommand('47a874b8', { user: ALICE, window: '30d' })
    expect(output).toHaveBeenCalledWith(filtered)
  })

  it('matches a name among the squad people and returns the API shape for that person', async () => {
    routeGets({ '/api/squads/47a874b8/people?window=7d': squadPage })
    await squadPeopleCommand('47a874b8', { user: 'bob' })
    expect(output).toHaveBeenCalledWith({ ...squadPage, people: [squadPage.people[0]] })
  })

  it('prints each person with their summary first', async () => {
    ;(isJsonMode as ReturnType<typeof mock>).mockReturnValue(false)
    routeGets({ '/api/squads/47a874b8/people?window=7d': squadPage })
    const text = await captureLog(() => squadPeopleCommand('47a874b8', {}))
    expect(text).toContain(`Bob Reed (${BOB})\n  Summary: Bob Reed is shaping the People tab.`)
    expect(text).toContain('  2026-12-09 12:00  started #12 People tab for squads')
  })
})

describe('ficus user activity', () => {
  const activity: PersonActivityResponse = {
    userId: ALICE,
    name: 'Alice Moss',
    window: '7d',
    summariesEnabled: true,
    squads: [
      { squadId: SQUAD_B, squadName: 'Chlea', person: person(ALICE, 'Alice Moss') },
      { squadId: SQUAD_A, squadName: 'Ficus', person: person(ALICE, 'Alice Moss', { summary: null }) },
    ],
  }

  it('reads the cross-squad endpoint directly for a user id', async () => {
    routeGets({ [`/api/activity/people/${ALICE}?window=24h`]: activity })
    await runUser(['user', 'activity', ALICE, '--window', '24h'])
    expect(output).toHaveBeenCalledWith(activity)
    // Never the user directory.
    expect(apiGetMock.mock.calls.some(([path]) => String(path).startsWith('/api/users'))).toBe(false)
  })

  it('finds a name among the people active in readable squads', async () => {
    routeGets({
      '/api/activity/people?window=7d': {
        window: '7d',
        people: [
          { userId: ALICE, name: 'Alice Moss', lastActiveAt: '2026-12-09T14:02:00.000Z', squadIds: [SQUAD_B] },
          { userId: BOB, name: 'Bob Reed', lastActiveAt: '2026-12-09T13:00:00.000Z', squadIds: [SQUAD_A] },
        ],
      },
      [`/api/activity/people/${ALICE}?window=7d`]: activity,
    })
    await runUser(['user', 'activity', 'alice'])
    expect(output).toHaveBeenCalledWith(activity)
  })

  it('reports an ambiguous name instead of guessing', async () => {
    routeGets({
      '/api/activity/people?window=7d': {
        window: '7d',
        people: [
          { userId: ALICE, name: 'Alice Moss', lastActiveAt: '2026-12-09T14:02:00.000Z', squadIds: [] },
          { userId: ALINA, name: 'Alina Moss', lastActiveAt: '2026-12-09T13:00:00.000Z', squadIds: [] },
        ],
      },
    })
    await runUser(['user', 'activity', 'moss'])
    expect(outputError).toHaveBeenCalledTimes(1)
    expect(String((outputError as ReturnType<typeof mock>).mock.calls[0][0].message)).toContain('matches 2 people')
    expect(apiGetMock).toHaveBeenCalledTimes(1)
  })

  it('prints each squad with its summary first', async () => {
    ;(isJsonMode as ReturnType<typeof mock>).mockReturnValue(false)
    routeGets({ [`/api/activity/people/${ALICE}?window=7d`]: activity })
    const text = await captureLog(() => runUser(['user', 'activity', ALICE]))
    expect(text).toStartWith(`Alice Moss (${ALICE}), last 7 days, 2 squads`)
    expect(text).toContain(`Squad Chlea (${SQUAD_B})\n  Summary: Alice Moss is shaping the People tab.`)
    expect(text).toContain(`Squad Ficus (${SQUAD_A})\n  Summary: (no summary yet)`)
  })
})
