import { afterEach, describe, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import type { SquadPeopleResponse, SquadPersonTimelineItem } from '@ficus/shared'
import { queryKeys } from '../../queryKeys'
import { acquireDomHarness } from '../../test/domHarness'
import type { ApiRequest } from '../../test/apiMock'
import { SQUAD_TABS } from '../../lib/squadNavigation'
import { SquadPeopleTab } from './SquadPeopleTab'
import { countChipLabel, timelineRowText } from './squadPeopleView'

const squadId = '00000000-0000-4000-8000-000000000001'
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()

const response = (window: SquadPeopleResponse['window'], name: string): SquadPeopleResponse => ({
  squadId,
  window,
  summariesEnabled: true,
  people: [
    {
      userId: '00000000-0000-4000-8000-0000000000a1',
      name,
      look: null,
      lastActiveAt: minutesAgo(5),
      counts: { chats: 12, answers: 1, reviews: 0, started: 1 },
      summary: { text: 'They are shaping a bulletin board for each farm yard.', generatedAt: minutesAgo(3) },
      timeline: [
        {
          id: 'chat:1',
          kind: 'chat',
          at: minutesAgo(5),
          count: 12,
          workStream: null,
          agent: {
            id: '00000000-0000-4000-8000-0000000000c1',
            agentTypeId: 'consultant',
            name: 'Fern',
            purpose: 'Board ideas',
          },
          detail: null,
        },
        {
          id: 'started:1',
          kind: 'work_started',
          at: minutesAgo(30),
          count: 1,
          workStream: { id: '00000000-0000-4000-8000-0000000000d1', number: 42, title: 'People tab' },
          agent: null,
          detail: null,
        },
      ],
    },
  ],
})

let dom: Awaited<ReturnType<typeof acquireDomHarness>> | undefined
afterEach(async () => {
  await dom?.cleanup()
  dom = undefined
})

async function render(options: { summariesEnabled?: boolean; failRefetch?: boolean } = {}) {
  const requested: string[] = []
  dom = await acquireDomHarness({
    url: 'http://localhost/',
    api: {
      [`/api/squads/${squadId}/people`]: (request: ApiRequest) => {
        const window = request.url.searchParams.get('window') as SquadPeopleResponse['window']
        requested.push(window)
        if (options.failRefetch) return new Response('{}', { status: 500 })
        return response(window, `Fetched ${window}`)
      },
    },
  })
  const { root, container } = dom.createRoot()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  const seeded = response('7d', 'Alice Moss')
  if (options.summariesEnabled === false)
    Object.assign(seeded, {
      summariesEnabled: false,
      people: seeded.people.map((person) => ({ ...person, summary: null })),
    })
  client.setQueryData(queryKeys.squads.people(squadId, '7d'), seeded)
  await dom.act(async () =>
    root.render(
      <MemoryRouter>
        <QueryClientProvider client={client}>
          <SquadPeopleTab squadId={squadId} squadSlug="ficus" />
        </QueryClientProvider>
      </MemoryRouter>
    )
  )
  return { container, client, requested, seeded }
}

describe('SquadPeopleTab', () => {
  test('is a squad tab at /squads/<slug>/people', () => {
    expect(SQUAD_TABS.map((tab) => tab.path)).toContain('people')
  })

  test('shows each card with its summary and chips, defaulting to 7 days, timeline on demand', async () => {
    const { container, seeded } = await render()
    const checked = container.querySelector('[role="radio"][aria-checked="true"]')
    expect(checked?.textContent).toBe('7 days')
    expect(container.textContent).toContain('Alice Moss')
    expect(container.textContent).toContain('AM')
    expect(container.querySelector('[data-testid="squad-person-summary"]')?.textContent).toBe(
      'They are shaping a bulletin board for each farm yard.'
    )
    // The age comes from when the summary was written (3 minutes ago), not the person's last action (5).
    const updated = container.querySelector('[data-testid="squad-person-summary-updated"]')
    expect(updated?.textContent).toBe('Generated summary · updated 3 min ago')
    expect(updated?.querySelector('time')?.getAttribute('dateTime')).toBe(seeded.people[0].summary!.generatedAt)
    expect(container.textContent).toContain('Active 5m ago')
    expect(container.textContent).toContain('12 chats')
    expect(container.textContent).toContain('1 started')
    expect(container.textContent).toContain('1 answer')
    expect(container.textContent).not.toContain('1 answers')
    expect(container.textContent).not.toContain('0 reviews')
    expect(container.querySelectorAll('[data-testid="squad-person-timeline-row"]')).toHaveLength(0)
    const toggle = [...container.querySelectorAll('button')].find((button) =>
      button.textContent?.startsWith('Show timeline')
    )!
    await dom!.act(async () => toggle.click())
    const rows = container.querySelectorAll('[data-testid="squad-person-timeline-row"]')
    expect(rows).toHaveLength(2)
    expect(rows[0].textContent).toContain('12 messages with a consultant')
    expect(rows[0].querySelector('a')?.getAttribute('href')).toBe(
      '/squads/ficus/agents?agent=00000000-0000-4000-8000-0000000000c1'
    )
    expect(rows[1].querySelector('a')?.getAttribute('href')).toBe('/squads/ficus/work?ws=42')
  })

  test('switches windows', async () => {
    const { container, requested } = await render()
    const thirty = [...container.querySelectorAll('[role="radio"]')].find((button) => button.textContent === '30 days')!
    await dom!.act(async () => {
      ;(thirty as HTMLButtonElement).click()
      await Bun.sleep(20)
    })
    expect(requested).toEqual(['30d'])
    expect(container.textContent).toContain('Fetched 30d')
  })

  test('says why a card has no summary', async () => {
    const { container } = await render({ summariesEnabled: false })
    expect(container.querySelector('[data-testid="squad-person-summary-missing"]')?.textContent).toBe(
      'Summaries are turned off for this instance.'
    )
  })

  test('keeps the cards when a background refetch fails', async () => {
    const { container, client } = await render({ failRefetch: true })
    await dom!.act(async () => {
      await client.refetchQueries({ queryKey: queryKeys.squads.people(squadId, '7d') }).catch(() => undefined)
      await Bun.sleep(20)
    })
    expect(client.getQueryState(queryKeys.squads.people(squadId, '7d'))?.status).toBe('error')
    expect(container.textContent).toContain('Alice Moss')
    expect(container.textContent).not.toContain('Unable to load people.')
  })
})

describe('timelineRowText', () => {
  const item = (overrides: Partial<SquadPersonTimelineItem>): SquadPersonTimelineItem => ({
    id: 'x',
    kind: 'chat',
    at: minutesAgo(1),
    count: 1,
    workStream: null,
    agent: null,
    detail: null,
    ...overrides,
  })
  test('reads each action plainly', () => {
    expect(
      timelineRowText(item({ count: 1, agent: { id: 'a', agentTypeId: 'manager', name: null, purpose: null } }))
    ).toBe('1 message with a manager')
    expect(timelineRowText(item({ kind: 'review_approved' }))).toBe('Approved a review')
    expect(countChipLabel('chats', 1)).toBe('1 chat')
    expect(countChipLabel('answers', 1)).toBe('1 answer')
    expect(countChipLabel('reviews', 1)).toBe('1 review')
    expect(countChipLabel('chats', 12)).toBe('12 chats')
    expect(countChipLabel('started', 1)).toBe('1 started')
    expect(timelineRowText(item({ kind: 'github_feedback_decision', detail: 'allow_trust' }))).toBe(
      'Decided on GitHub feedback (allow trust)'
    )
  })
})
