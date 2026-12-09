import { afterEach, describe, expect, it, mock } from 'bun:test'
import { act } from 'react'
import type { PresencePerson, SquadPeopleResponse, SquadPeopleWindow, SquadPerson } from '@ficus/shared'
import { click } from '../../chat/testing'
import { fakeMultiplayer, renderWith } from '../../multiplayer/testing'
import { layoutFarm, type FarmInput } from '../layout'
import { SceneWorld } from '../Scene'
import { at, makeAgent, makeSquad, makeStream } from '../testFixtures'
import { BulletinCard } from './BulletinCard'
import { FarmCardContext, type FarmCardEnv } from './context'
import { PersonCard } from './PersonCard'

const originalFetch = globalThis.fetch
const mounted: Array<() => void> = []
afterEach(() => {
  for (const unmount of mounted.splice(0)) unmount()
  globalThis.fetch = originalFetch
})

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()

const rosa: SquadPerson = {
  userId: 'u-rosa',
  name: 'Rosa Díaz',
  look: null,
  lastActiveAt: minutesAgo(5),
  counts: { chats: 4, answers: 0, reviews: 1, started: 0 },
  summary: {
    text: 'Rosa is renaming the product and wondering how the new name reads in the docs.',
    generatedAt: minutesAgo(30),
  },
  timeline: [
    {
      id: 't1',
      kind: 'review_approved',
      at: minutesAgo(5),
      count: 1,
      workStream: { id: 'ws-1', number: 1, title: 'Rename the product' },
      agent: null,
      detail: null,
    },
    {
      id: 't2',
      kind: 'chat',
      at: minutesAgo(60),
      count: 4,
      workStream: null,
      agent: { id: 'boss', agentTypeId: 'manager', name: null, purpose: 'Naming ideas' },
      detail: null,
    },
  ],
}

const sam: SquadPerson = {
  ...rosa,
  userId: 'u-sam',
  name: 'Sam Lee',
  summary: null,
  timeline: [],
}

const bulletins: Record<SquadPeopleWindow, SquadPerson[]> = { '24h': [sam], '7d': [rosa, sam], '30d': [rosa, sam] }

/** A farm with one squad (Garden) whose board you may read, and Core answering with `status`. */
async function open(ui: (env: FarmCardEnv) => React.ReactNode, { status = 200, people = [] as PresencePerson[] } = {}) {
  const requests: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    requests.push(url.pathname + url.search)
    const window = (url.searchParams.get('window') ?? '7d') as SquadPeopleWindow
    const body: SquadPeopleResponse = { squadId: 'sq', window, summariesEnabled: true, people: bulletins[window] }
    return new Response(JSON.stringify(status === 200 ? body : { error: 'Forbidden' }), {
      status,
      headers: { 'Content-Type': 'application/json' },
    })
  }) as unknown as typeof fetch

  const squad = makeSquad({ id: 'sq', name: 'Garden', managerAgentId: 'boss' })
  const agents = [makeAgent({ id: 'boss', squadId: 'sq', agentTypeId: 'manager', status: 'active' })]
  const input: FarmInput = {
    squads: [squad],
    streams: [makeStream({ id: 'ws-1', squadId: 'sq', title: 'Rename the product' })],
    doneCount: 0,
    canceledCount: 0,
    agents,
    assistants: [],
    pendingActions: [],
    now: at(60).getTime(),
    boards: new Set(['sq']),
  }
  const env = {
    layout: layoutFarm(input),
    input,
    agentsById: new Map(agents.map((a) => [a.id, a])),
    squadsById: new Map([[squad.id, squad]]),
    halted: new Set<string>(),
    select: mock(() => {}),
    openChat: mock(() => {}),
    flyTo: mock(() => {}),
    markBoardSeen: mock(() => {}),
  } as unknown as FarmCardEnv
  const view = await renderWith(
    <FarmCardContext.Provider value={env}>{ui(env)}</FarmCardContext.Provider>,
    await fakeMultiplayer({ people })
  )
  mounted.push(view.unmount)
  const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))))
  await settle()
  return { container: view.container, env, requests, settle }
}

const notes = (root: ParentNode) => [...root.querySelectorAll('.g-bulletin-note')]
const button = (root: ParentNode, label: string) =>
  [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === label)

describe('BulletinCard', () => {
  it("pins a note for each person active in the last 7 days: who, when, and what they're working on", async () => {
    const { container, requests } = await open(() => <BulletinCard squadId="sq" />)
    expect(requests).toContain('/api/squads/sq/people?window=7d')
    expect(container.querySelector('.g-eyebrow')?.textContent).toBe('Garden · bulletin board')
    expect(container.querySelector('.g-card-title')?.textContent).toBe('2 people at work')
    const [first, second] = notes(container)
    expect(first!.querySelector('.g-person-initials')?.textContent).toBe('RD')
    expect(first!.querySelector('.g-bulletin-name')?.textContent).toBe('Rosa Díaz')
    expect(first!.textContent).toContain('Active 5m ago')
    expect(first!.querySelector('.g-bulletin-summary')?.textContent).toBe(rosa.summary!.text)
    expect(first!.textContent).toContain('Generated summary · updated 30m ago')
    expect(second!.textContent).toContain('No summary yet')
    // No timeline, no toggle.
    expect(second!.querySelector('.g-bulletin-toggle')).toBeNull()
    const pressed = [...container.querySelectorAll('.g-log-filter[aria-pressed="true"]')].map((b) => b.textContent)
    expect(pressed).toEqual(['7 days'])
  })

  it('follows the window toggle', async () => {
    const { container, requests, settle } = await open(() => <BulletinCard squadId="sq" />)
    await click(button(container, '24h'))
    await settle()
    expect(requests).toContain('/api/squads/sq/people?window=24h')
    expect(notes(container).map((n) => n.querySelector('.g-bulletin-name')?.textContent)).toEqual(['Sam Lee'])
    expect(container.querySelector('.g-card-title')?.textContent).toBe('1 person at work')
    await click(button(container, '30 days'))
    await settle()
    expect(requests).toContain('/api/squads/sq/people?window=30d')
    expect(notes(container)).toHaveLength(2)
  })

  it('shows the timeline on expand, linking a plant on the farm and the chat it was in', async () => {
    const { container, env } = await open(() => <BulletinCard squadId="sq" />)
    const note = notes(container)[0]!
    await click(button(note, 'Show timeline (2)'))
    const rows = [...note.querySelectorAll('.g-bulletin-row')]
    expect(rows.map((row) => row.querySelector('.g-bulletin-row-what')?.textContent)).toEqual([
      'Approved a review on Rename the product',
      '4 messages with a manager · Naming ideas',
    ])
    await click(button(rows[0]!, 'Rename the product'))
    expect(env.flyTo).toHaveBeenCalledWith({ kind: 'plot', streamId: 'ws-1' })
    await click(button(rows[1]!, 'Naming ideas'))
    expect(env.openChat).toHaveBeenCalledWith('boss')
    await click(button(note, 'Hide timeline'))
    expect(note.querySelector('.g-bulletin-row')).toBeNull()
  })

  it('clears the board marker when opened, up to the newest summary it shows', async () => {
    const before = Date.now()
    const { env } = await open(() => <BulletinCard squadId="sq" />)
    const calls = (env.markBoardSeen as ReturnType<typeof mock>).mock.calls as Array<[string, number]>
    expect(calls.length).toBeGreaterThan(0)
    const [squadId, seenAt] = calls.at(-1)!
    expect(squadId).toBe('sq')
    expect(seenAt).toBeGreaterThanOrEqual(before)
    expect(seenAt).toBeGreaterThanOrEqual(Date.parse(rosa.summary!.generatedAt))
  })

  it("says so when you can't read the squad's board", async () => {
    const { container } = await open(() => <BulletinCard squadId="sq" />, { status: 403 })
    expect(container.textContent).toContain('You can’t read this squad’s board.')
    expect(notes(container)).toHaveLength(0)
  })
})

describe('the board on the farm', () => {
  const board = (root: ParentNode) =>
    [...root.querySelectorAll('[role="button"]')].find((el) =>
      el.getAttribute('aria-label')?.startsWith('Garden bulletin')
    )

  it('stands in a yard you may read, opens its card, and wears a marker while something is new', async () => {
    const onSelect = mock(() => {})
    const scene = (env: FarmCardEnv, fresh: ReadonlySet<string>) => (
      <svg>
        <SceneWorld
          layout={env.layout}
          selection={null}
          mailboxCount={0}
          onSelect={onSelect}
          onReveal={() => {}}
          freshBoards={fresh}
        />
      </svg>
    )
    const fresh = await open((env) => scene(env, new Set(['sq'])))
    expect(board(fresh.container)?.getAttribute('aria-label')).toBe(
      'Garden bulletin board, something new since you last looked'
    )
    // An SVG sprite has no click(): send the event it would.
    await act(
      async () =>
        void board(fresh.container)!.dispatchEvent(
          new window.MouseEvent('click', { bubbles: true }) as unknown as Event
        )
    )
    expect(onSelect).toHaveBeenCalledWith({ kind: 'board', squadId: 'sq' })
    const seen = await open((env) => scene(env, new Set()))
    expect(board(seen.container)?.getAttribute('aria-label')).toBe('Garden bulletin board')
    // No board in a yard whose bulletin you may not read.
    const closed = await open((env) =>
      scene({ ...env, layout: layoutFarm({ ...env.input, boards: new Set() }) }, new Set(['sq']))
    )
    expect(board(closed.container)).toBeUndefined()
  })
})

describe("someone's person card", () => {
  const person = (focus: PresencePerson['focus']): PresencePerson => ({
    userId: 'u-rosa',
    name: 'Rosa Díaz',
    focus,
    since: minutesAgo(1),
    look: null,
  })

  it('adds their summary from the board of the yard they are in', async () => {
    const { container, env, requests } = await open(() => <PersonCard userId="u-rosa" />, {
      people: [person({ kind: 'workstream', workstreamId: 'ws-1' })],
    })
    expect(requests).toContain('/api/squads/sq/people?window=7d')
    expect(container.querySelector('.g-person-summary')?.textContent).toContain('On the Garden bulletin board')
    expect(container.querySelector('.g-person-summary .g-bulletin-summary')?.textContent).toBe(rosa.summary!.text)
    await click(button(container, 'Open the board'))
    expect(env.flyTo).toHaveBeenCalledWith({ kind: 'board', squadId: 'sq' })
  })

  it('adds nothing when they are around the farm, or have no summary in that yard', async () => {
    const around = await open(() => <PersonCard userId="u-rosa" />, { people: [person(null)] })
    expect(around.container.querySelector('.g-person-summary')).toBeNull()
    expect(around.requests).toHaveLength(0)
    const samCard = await open(() => <PersonCard userId="u-sam" />, {
      people: [{ ...person({ kind: 'squad', squadId: 'sq' }), userId: 'u-sam', name: 'Sam Lee' }],
    })
    expect(samCard.requests).toContain('/api/squads/sq/people?window=7d')
    expect(samCard.container.querySelector('.g-person-summary')).toBeNull()
  })
})
