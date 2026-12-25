import { describe, expect, mock, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter, useLocation } from 'react-router'
import { queryKeys } from '../queryKeys'
import type { Agent, Squad, WorkStream, WorkStreamMetrics, WorkStreamWait } from '@ficus/shared'
import { apiUnavailable } from '../test/apiMock'
import { acquireDomHarness, withDomOwnership } from '../test/domHarness'
import { untilSettled } from '../test/untilRendered'
import { afterAnimationFrames } from '../test/animationFrames'
import { workStreamReads } from '../test/workStreamApi'
import { PermissionsProvider } from '../hooks/usePermissions'

const { WorkStreamList } = await import('./WorkStreamList')
const { WorkStreamDetailModal } = await import('./WorkStreamDetailModal')
const { WorkStreamList: SquadWorkStreamList } = await import('./squads/WorkStreamList')

const now = new Date('2026-01-01T00:00:00Z')

// Reads the list and detail surfaces make for themselves (permissions, agent types, squad agents and
// agent details, and each stream's own detail reads) stay unavailable unless a test serves them.
const api = {
  ...workStreamReads,
  '/api/auth/permissions': apiUnavailable,
  '/api/agent-types': apiUnavailable,
  '/api/squads/:id/agents': apiUnavailable,
  '/api/agents/:id': apiUnavailable,
}

const squad: Squad = {
  id: 'squad-1',
  name: 'Ficus',
  purpose: 'Build Ficus',
  status: 'active',
  squadPresetId: null,
  defaultAgents: [],
  managerAgentId: null,
  context: null,
  isAnonymous: false,
  globalCollaborationEnabled: false,
  order: 0,
  metadata: {},
  sandboxStatus: 'none',
  createdAt: now,
  updatedAt: now,
}

function workStream(overrides: Partial<WorkStream> = {}): WorkStream {
  // Default the derived state from the (possibly overridden) status when the caller doesn't supply
  // one explicitly: 'active' -> 'in_progress' (the common case), otherwise mirror the stored status
  // (queued/done/canceled all read the same as their derived state).
  const status = overrides.status ?? 'active'
  return {
    id: 'ws-1',
    squadId: squad.id,
    title: 'Ship active section reuse',
    description: 'Reuse WorkStreamList sections.',
    status,
    derivedState: status === 'active' ? 'in_progress' : status,
    assigneeAgentId: null,
    agentIds: [],
    dependsOn: [],
    handoffMessage: null,
    files: [],
    response: null,
    metadata: {},
    completionMode: 'reviewed-merge',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function workStreamWait(overrides: Partial<WorkStreamWait> = {}): WorkStreamWait {
  return {
    id: 'wait-1',
    workStreamId: 'ws-1',
    type: 'review',
    referenceId: null,
    message: null,
    createdBy: 'agent',
    createdByAgentId: null,
    openedAt: now.toISOString(),
    closedAt: null,
    resolution: null,
    resolutionNote: null,
    ...overrides,
  }
}

const engineer: Agent = {
  id: 'agent-1',
  squadId: squad.id,
  agentTypeId: 'engineer',
  status: 'idle',
  persist: false,
  metadata: { name: 'Pearl' },
  context: null,
  questionData: null,
  sessionUsage: null,
  createdAt: now,
  updatedAt: now,
  lastMessageAt: null,
  terminatedAt: null,
}

function createTestQueryClient(agents: Agent[] = [], metrics?: WorkStreamMetrics, cachedAgents: Agent[] = []) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  })
  queryClient.setQueryData(
    queryKeys.agentTypes.list(),
    agents.map((agent) => ({
      id: agent.agentTypeId,
      name: agent.agentTypeId.charAt(0).toUpperCase() + agent.agentTypeId.slice(1),
    }))
  )
  for (const agent of cachedAgents) {
    queryClient.setQueryData(queryKeys.agents.detail(agent.id), agent)
  }
  if (metrics) queryClient.setQueryData(queryKeys.squads.workStreamMetrics('ws-1'), metrics)
  return queryClient
}

async function renderClient(element: React.ReactNode) {
  const dom = await acquireDomHarness({ url: 'http://localhost/work-streams', api })
  const rendered = dom.createRoot()
  try {
    await dom.act(async () => rendered.root.render(element))
    await dom.act(async () => Bun.sleep(10))
    return dom.window.document.body.innerHTML
  } finally {
    await dom.cleanup()
  }
}

/** A viewer holding exactly these permissions in every squad, for "Waiting on you" checks. */
function viewerWith(permissions: string[], userId = 'user-1') {
  return () => ({
    permissions,
    identity: { type: 'user' as const, userId },
    can: (requested: string) => permissions.includes(requested),
    isLoading: false,
    isError: false,
  })
}

function renderWorkStreamList(
  workStreams: WorkStream[],
  props: Partial<Parameters<typeof WorkStreamList>[0]> = {},
  initialEntry = '/',
  agents: Agent[] = []
) {
  return renderToStaticMarkup(renderListElement(workStreams, props, initialEntry, agents))
}

function renderListElement(
  workStreams: WorkStream[],
  props: Partial<Parameters<typeof WorkStreamList>[0]> = {},
  initialEntry = '/',
  agents: Agent[] = []
) {
  return (
    <MemoryRouter initialEntries={[initialEntry]}>
      <QueryClientProvider client={createTestQueryClient(agents)}>
        <WorkStreamList
          workStreams={workStreams}
          squadMap={new Map([[squad.id, squad]])}
          agentMap={new Map(agents.map((agent) => [agent.id, agent]))}
          showSquadFilter={false}
          hideFilters
          {...props}
        />
      </QueryClientProvider>
    </MemoryRouter>
  )
}

describe('WorkStreamList', () => {
  test.each([
    ['Ficus', '/squads/squad-1'],
    ['Engineer', '/squads/squad-1/agents?agent=agent-1'],
  ])('feed metadata links open %s without opening the work stream', async (label, destination) => {
    const dom = await acquireDomHarness({ url: 'http://localhost/feed', api })
    const rendered = dom.createRoot()
    const client = createTestQueryClient([engineer])
    function CurrentRoute() {
      const location = useLocation()
      return (
        <output data-testid="current-route">
          {location.pathname}
          {location.search}
        </output>
      )
    }
    try {
      await dom.act(async () =>
        rendered.root.render(
          <MemoryRouter initialEntries={['/feed']}>
            <QueryClientProvider client={client}>
              <WorkStreamList
                workStreams={[workStream({ assigneeAgentId: engineer.id })]}
                squadMap={new Map([[squad.id, squad]])}
                agentMap={new Map([[engineer.id, engineer]])}
                feedLayout
                hideFilters
              />
              <CurrentRoute />
            </QueryClientProvider>
          </MemoryRouter>
        )
      )
      const row = rendered.container.querySelector('[data-testid="work-stream-row"]')!
      const link = [...row.querySelectorAll('a')].find((element) => element.textContent === label)!
      expect(link).toBeTruthy()
      expect(link.getAttribute('href')).toBe(destination)
      expect(link.closest('button')).toBeNull()
      // The row's pseudo-element covers its surface; links must sit above it.
      expect(link.className).toContain('relative z-10')
      // The text must stay centered in the link box so it lines up with the separators and
      // elapsed time beside it.
      expect(link.className).toContain('inline-flex items-center')
      expect(link.className).toContain('hover:underline')
      expect(link.className).toContain('focus-visible:ring-2')
      link.focus()
      expect(dom.window.document.activeElement).toBe(link)
      await dom.act(async () => link.click())
      expect(rendered.container.querySelector('[data-testid="current-route"]')!.textContent).toBe(destination)
      expect(rendered.container.querySelector('[role="dialog"]')).toBeNull()
    } finally {
      await dom.cleanup()
      client.clear()
    }
  })

  test('row tooltips sit above the stretched button and a click on them still opens the stream', async () => {
    const dom = await acquireDomHarness({ url: 'http://localhost/feed', api })
    const rendered = dom.createRoot()
    const client = createTestQueryClient()
    function CurrentRoute() {
      return <output data-testid="current-route">{useLocation().search}</output>
    }
    const queued = workStream({
      status: 'queued',
      queuePosition: 2,
      runtime: { totalMs: 12_000, activeCount: 0, workingCount: 0, computedAt: now.toISOString() },
    })
    // A fresh router each time (the key), so every click starts from a closed stream.
    const render = (feedLayout: boolean, key: string) =>
      dom.act(async () =>
        rendered.root.render(
          <MemoryRouter key={key} initialEntries={['/feed']}>
            <QueryClientProvider client={client}>
              <WorkStreamList
                workStreams={[queued]}
                squadMap={new Map([[squad.id, squad]])}
                agentMap={new Map()}
                feedLayout={feedLayout}
                hideFilters
              />
              <CurrentRoute />
            </QueryClientProvider>
          </MemoryRouter>
        )
      )
    const row = () => rendered.container.querySelector('[data-testid="work-stream-row"]')!
    const targets = {
      queue: () => [...row().querySelectorAll('span')].find((element) => element.textContent === '#2 in queue')!,
      time: () => row().querySelector<HTMLElement>('[data-testid="work-stream-time"]')!,
    }
    try {
      for (const feedLayout of [false, true]) {
        await render(feedLayout, `${feedLayout}`)
        expect(targets.queue().getAttribute('title')).toBe("Position in the squad's admission queue")
        expect(targets.time().getAttribute('title')).toContain('Time worked')
        // The button's pseudo-element covers the row; anything with a tooltip must sit above it.
        for (const target of Object.values(targets)) {
          expect(target().closest('button')).toBeNull()
          expect(target().className).toContain('relative z-10')
        }
        expect(row().querySelector('button [title="Queued (2)"]')!.parentElement!.className).toContain('relative z-10')
        for (const [name, target] of Object.entries(targets)) {
          await render(feedLayout, `${feedLayout}-${name}`)
          expect(rendered.container.querySelector('[data-testid="current-route"]')!.textContent).toBe('')
          await dom.act(async () => target().click())
          expect(rendered.container.querySelector('[data-testid="current-route"]')!.textContent).toContain('ws=ws-1')
        }
      }
    } finally {
      await dom.cleanup()
      client.clear()
    }
  })

  test('a row names its assignee by the configured type name, never the raw type id', () => {
    const custom = { ...engineer, id: 'agent-qa', agentTypeId: 'qa-bot' }
    const general = { ...engineer, id: 'agent-general', agentTypeId: 'general' }
    const rows = [
      workStream({ id: 'ws-qa', title: 'QA pass', assigneeAgentId: custom.id }),
      workStream({ id: 'ws-general', title: 'Docs pass', assigneeAgentId: general.id }),
    ]
    const render = (names: Record<string, string>) => {
      const client = createTestQueryClient()
      client.setQueryData(
        queryKeys.agentTypes.list(),
        Object.entries(names).map(([id, name]) => ({ id, name }))
      )
      return renderToStaticMarkup(
        <MemoryRouter>
          <QueryClientProvider client={client}>
            <WorkStreamList
              workStreams={rows}
              squadMap={new Map([[squad.id, squad]])}
              agentMap={new Map([custom, general].map((agent) => [agent.id, agent]))}
              showSquadFilter={false}
              hideFilters
            />
          </QueryClientProvider>
        </MemoryRouter>
      )
    }
    const named = render({ 'qa-bot': 'Release QA', general: 'Helper' })
    expect(named).toContain('title="Open Release QA agent thread"')
    expect(named).toContain('title="Open Helper agent thread"')
    expect(named).not.toContain('>qa-bot<')
    // Without the names, the id is title-cased, and the general type is never a bare "General".
    const fallback = render({})
    expect(fallback).toContain('title="Open Qa Bot agent thread"')
    expect(fallback).toContain('title="Open General Purpose agent thread"')
  })

  test('renders agent runtime instead of wall-clock since createdAt', () => {
    const oldCreated = new Date(now.getTime() - 60 * 60 * 1000)
    const ws = workStream({
      id: 'rt-1',
      status: 'active',
      derivedState: 'in_progress',
      createdAt: oldCreated,
      updatedAt: oldCreated,
      runtime: { totalMs: 12_000, activeCount: 0, computedAt: oldCreated.toISOString() },
    })
    const html = renderWorkStreamList([ws])
    expect(html).toContain('>12s</span>')
    expect(html).not.toContain('1h')
  })

  test('a stream waiting on a person shows how long it has waited instead of time worked', () => {
    const opened = new Date(Date.now() - (7 * 24 + 2) * 60 * 60 * 1000)
    const ws = workStream({
      id: 'rt-waiting',
      status: 'active',
      derivedState: 'in_review',
      openWaits: [workStreamWait({ workStreamId: 'rt-waiting', openedAt: opened.toISOString() })],
      runtime: { totalMs: 12_000, activeCount: 0, workingCount: 0, computedAt: now.toISOString() },
    })
    const render = (props: Partial<Parameters<typeof WorkStreamList>[0]>, permissions: string[]) =>
      renderToStaticMarkup(
        <PermissionsProvider usePermissions={viewerWith(permissions)}>
          {renderListElement([ws], props)}
        </PermissionsProvider>
      )
    for (const props of [{}, { feedLayout: true }]) {
      const html = render(props, ['workstreams:respond'])
      const times = html.match(/data-testid="work-stream-time">[^<]*</g) ?? []
      expect(times.length).toBeGreaterThan(0)
      for (const time of times) expect(time).toBe('data-testid="work-stream-time">Waiting on you 7d<')
      // Time worked moves to the tooltip rather than disappearing.
      expect(html).toContain('Time worked: 12s')
      expect(html).not.toContain('Time worked </span>')

      // A read-only member is not the one being waited on: the row names the wait instead.
      const readOnly = render(props, ['workstreams:read'])
      const readOnlyTimes = readOnly.match(/data-testid="work-stream-time">[^<]*</g) ?? []
      expect(readOnlyTimes.length).toBeGreaterThan(0)
      for (const time of readOnlyTimes) expect(time).toBe('data-testid="work-stream-time">Waiting on review 7d<')
      expect(readOnly).not.toContain('Waiting on you 7d')
    }
  })

  test('a workflow gate limited to assigned reviewers says "you" only to them', () => {
    const opened = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)
    const ws = workStream({
      id: 'rt-gate',
      derivedState: 'in_review',
      assignedReviewerIds: ['reviewer-1'],
      openWaits: [
        workStreamWait({
          workStreamId: 'rt-gate',
          type: 'manual',
          workflowHumanGate: true,
          flowAttemptId: 2,
          resolutionHandler: 'workflow',
          openedAt: opened.toISOString(),
        }),
      ],
    })
    const time = (userId: string) =>
      renderToStaticMarkup(
        <PermissionsProvider usePermissions={viewerWith(['workstreams:review'], userId)}>
          {renderListElement([ws])}
        </PermissionsProvider>
      ).match(/data-testid="work-stream-time">([^<]*)</)?.[1]
    expect(time('reviewer-1')).toBe('Waiting on you 2d')
    expect(time('someone-else')).toBe('Waiting on review 2d')
  })

  test('a stream waiting only on an agent keeps showing time worked', () => {
    const ws = workStream({
      id: 'rt-dependency',
      status: 'active',
      derivedState: 'waiting_on_dependency',
      openWaits: [
        workStreamWait({
          workStreamId: 'rt-dependency',
          type: 'dependency',
          referenceId: 'other-stream',
          openedAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
        }),
      ],
      runtime: { totalMs: 12_000, activeCount: 0, workingCount: 0, computedAt: now.toISOString() },
    })
    const html = renderWorkStreamList([ws])
    expect(html).toContain('Time worked </span>12s</span>')
    expect(html).not.toContain('Waiting on you')
  })

  test('renders active work streams in the server canonical order without re-sorting', () => {
    // The fixture is pre-sorted to mirror the server contract (GET /workstreams);
    // the component must render that order as-is.
    const html = renderWorkStreamList([
      workStream({ id: 'review', title: 'Order Review', derivedState: 'in_review' }),
      workStream({ id: 'wait', title: 'Order Wait', derivedState: 'blocked' }),
      workStream({ id: 'progress', title: 'Order Progress', derivedState: 'in_progress' }),
      workStream({ id: 'idle', title: 'Order Idle', derivedState: 'idle', effectivePriority: 'low' }),
      workStream({ id: 'queue-1', title: 'Order Queue One', status: 'queued', queuePosition: 1 }),
      workStream({ id: 'queue-2', title: 'Order Queue Two', status: 'queued', queuePosition: 2 }),
    ])

    const indices = [
      'Order Review',
      'Order Wait',
      'Order Progress',
      'Order Idle',
      'Order Queue One',
      'Order Queue Two',
    ].map((title) => html.indexOf(title))
    expect(indices.every((index) => index >= 0)).toBe(true)
    expect(indices).toEqual([...indices].sort((a, b) => a - b))
  })

  test('renders active and done sections by default with done collapsed', () => {
    const html = renderWorkStreamList([
      workStream({ id: 'active-ws', title: 'Active work', status: 'active', derivedState: 'in_progress' }),
      workStream({ id: 'done-ws', title: 'Done work', status: 'done' }),
    ])

    expect(html).toContain('>Active</span>')
    expect(html).toContain('>Done</span>')
    expect(html).toContain('Active work')
    expect(html).not.toContain('Done work')
    expect(html).toContain('<button')
  })

  test('renders persistent squad Home quick links below Done when enabled', () => {
    const html = renderWorkStreamList(
      [
        workStream({ id: 'active-ws', title: 'Active work', status: 'active', derivedState: 'in_progress' }),
        workStream({ id: 'done-ws', title: 'Done work', status: 'done' }),
      ],
      {
        showManagerChatMenu: true,
        showSquadFilter: true,
        squads: [squad],
      }
    )

    expect(html).toContain('aria-label="Squad quick links"')
    expect(html).not.toContain('<details')
    expect(html).toContain('Squads')
    expect(html).toContain('href="/squads/squad-1"')
    expect(html).not.toContain('Manager chat')
    expect(html.indexOf('>Done</span>')).toBeLessThan(html.indexOf('aria-label="Squad quick links"'))
  })

  test('preloads squad filters and quick links with their real structure', () => {
    const html = renderWorkStreamList([], {
      isLoading: true,
      showManagerChatMenu: true,
      showSquadFilter: true,
      hideFilters: false,
      squadsLoading: true,
      squads: [],
    })

    // The filters sit in the Filters dropdown, present (closed) while squads load.
    expect(html).toContain('data-testid="work-stream-filters"')
    expect(html).toContain('aria-label="Loading squad quick links"')
    expect(html).not.toContain('Open squad home')
    expect(html.indexOf('>Done</span>')).toBeLessThan(html.indexOf('aria-label="Loading squad quick links"'))
  })

  test('shows real quick links as soon as squads resolve while work streams are still loading', () => {
    const html = renderWorkStreamList([], {
      isLoading: true,
      showManagerChatMenu: true,
      showSquadFilter: true,
      squadsLoading: false,
      squads: [squad],
    })

    expect(html).not.toContain('aria-label="Loading squad quick links"')
    expect(html).toContain('href="/squads/squad-1"')
    expect(html).toContain('>Ficus</span>')
  })

  test('orders squad quick links by squad custom order', () => {
    const alphaSquad: Squad = { ...squad, id: 'alpha-squad', name: 'Alpha', order: 2 }
    const betaSquad: Squad = { ...squad, id: 'beta-squad', name: 'Beta', order: 1 }

    const html = renderWorkStreamList(
      [workStream({ id: 'active-ws', title: 'Active work', status: 'active', derivedState: 'in_progress' })],
      {
        showManagerChatMenu: true,
        showSquadFilter: true,
        squads: [alphaSquad, betaSquad],
      }
    )

    expect(html.indexOf('href="/squads/beta-squad"')).toBeLessThan(html.indexOf('href="/squads/alpha-squad"'))
  })

  test('hides squads from quick links when hidden in quick-link settings', async () => {
    const withLocalStorageFixture = async (body: () => void | Promise<void>) =>
      withDomOwnership(async () => {
        const previousDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
        const localStorageFixture = {
          getItem: () => JSON.stringify(['hidden-squad']),
          setItem: mock(() => undefined),
        }
        const installedDescriptor: PropertyDescriptor = {
          configurable: true,
          enumerable: previousDescriptor?.enumerable ?? false,
          writable: true,
          value: localStorageFixture,
        }
        Object.defineProperty(globalThis, 'localStorage', installedDescriptor)
        expect(Object.getOwnPropertyDescriptor(globalThis, 'localStorage')).toEqual(installedDescriptor)

        try {
          await body()
        } finally {
          if (previousDescriptor) Object.defineProperty(globalThis, 'localStorage', previousDescriptor)
          else Reflect.deleteProperty(globalThis, 'localStorage')
          expect(Object.getOwnPropertyDescriptor(globalThis, 'localStorage')).toEqual(previousDescriptor)
        }
      })

    const hiddenSquad: Squad = { ...squad, id: 'hidden-squad', name: 'Hidden Squad', order: 1 }
    const visibleSquad: Squad = { ...squad, id: 'visible-squad', name: 'Visible Squad', order: 2 }

    await withLocalStorageFixture(() => {
      const html = renderWorkStreamList(
        [workStream({ id: 'active-ws', title: 'Active work', status: 'active', derivedState: 'in_progress' })],
        {
          showManagerChatMenu: true,
          showSquadFilter: true,
          squads: [visibleSquad, hiddenSquad],
        }
      )

      expect(html).toContain('Visible Squad')
      expect(html).not.toContain('href="/squads/hidden-squad"')
      expect(html).not.toContain('Show Hidden Squad')
      expect(html).not.toContain('Hidden from quick links')
      expect(html).toContain('Customize squad quick links')
    })

    const sentinel = new Error('fixture assertion failed')
    await expect(
      withLocalStorageFixture(() => {
        throw sentinel
      })
    ).rejects.toBe(sentinel)
  })

  test('customizing shows every squad in place and persists hide/unhide choices', async () => {
    const storageKey = 'feed-manager-chat-hidden-squad-ids'
    const dom = await acquireDomHarness({ url: 'http://localhost/feed', api })
    const rendered = dom.createRoot()
    const client = createTestQueryClient()
    const beta = { ...squad, id: 'beta', name: 'Beta', order: 1 }
    const squads = [squad, beta]
    const render = (status: Agent['status'] = 'active') => (
      <MemoryRouter>
        <QueryClientProvider client={client}>
          <WorkStreamList
            workStreams={[]}
            squadMap={new Map(squads.map((item) => [item.id, item]))}
            agentMap={new Map([[engineer.id, { ...engineer, status }]])}
            squads={squads}
            showManagerChatMenu
            hideFilters
          />
        </QueryClientProvider>
      </MemoryRouter>
    )
    const section = () => rendered.container.querySelector('[aria-label="Squad quick links"]')!
    const links = () => [...section().querySelectorAll('a')].map((link) => link.getAttribute('href'))
    const click = async (label: string) => {
      const button = section().querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
      expect(button).not.toBeNull()
      await dom.act(async () => button!.click())
    }
    try {
      localStorage.setItem(storageKey, JSON.stringify([beta.id]))
      await dom.act(async () => rendered.root.render(render()))
      expect(links()).toEqual(['/squads/squad-1'])
      expect(section().querySelector('[aria-label="Ficus: Agents working"]')).not.toBeNull()
      expect(section().querySelector('.tabular-nums')).toBeNull()
      expect(section().querySelectorAll('button')).toHaveLength(1)
      expect(section().textContent).not.toContain('Hidden from quick links')

      await click('Customize squad quick links')
      expect(links()).toEqual(['/squads/squad-1', '/squads/beta'])
      expect(section().querySelector('[aria-label="Beta: No active agents"]')).not.toBeNull()
      await click('Hide Ficus from quick links')
      expect(links()).toEqual(['/squads/squad-1', '/squads/beta'])
      expect(JSON.parse(localStorage.getItem(storageKey)!)).toEqual(['beta', 'squad-1'])
      await click('Finish customizing squad quick links')
      expect(links()).toEqual([])
      expect(section().textContent).toContain('Choose Customize')

      await click('Customize squad quick links')
      await click('Unhide Beta in quick links')
      await click('Finish customizing squad quick links')
      expect(links()).toEqual(['/squads/beta'])
      expect(section().querySelectorAll('button')).toHaveLength(1)

      await dom.act(async () => rendered.root.render(null))
      await dom.act(async () => rendered.root.render(render()))
      expect(links()).toEqual(['/squads/beta'])
      await click('Customize squad quick links')
      await click('Unhide Ficus in quick links')
      expect(localStorage.getItem(storageKey)).toBeNull()
      await click('Finish customizing squad quick links')
      expect(links()).toEqual(['/squads/squad-1', '/squads/beta'])
      await dom.act(async () => rendered.root.render(render('idle')))
      expect(section().querySelector('[aria-label="Ficus: Agents working"]')).toBeNull()
      expect(section().querySelector('[aria-label="Ficus: No active agents"]')).not.toBeNull()
    } finally {
      await dom.cleanup()
      client.clear()
    }
  })

  test('can render only the active section as a collapsible section', () => {
    const html = renderWorkStreamList(
      [
        workStream({ id: 'active-ws', title: 'Active work', status: 'active', derivedState: 'in_progress' }),
        workStream({ id: 'done-ws', title: 'Done work', status: 'done' }),
      ],
      { activeOnly: true, activeCollapsible: true }
    )

    expect(html).toContain('>Active</span>')
    expect(html).toContain('<button')
    expect(html).toContain('Active work')
    expect(html).not.toContain('>Done</span>')
    expect(html).not.toContain('Done work')
  })

  test('renders externally paged done streams with total count and sentinel', () => {
    const html = renderWorkStreamList(
      [workStream({ id: 'active-ws', title: 'Active work', status: 'active', derivedState: 'in_progress' })],
      {
        doneStreams: [workStream({ id: 'done-ws', title: 'Paged done work', status: 'done' })],
        doneTotalCount: 42,
        hasMoreDone: true,
        onLoadMoreDone: () => undefined,
      },
      '/?collapsed=0'
    )

    expect(html).toContain('>Done</span>')
    expect(html).toContain('>42</span>')
    expect(html).toContain('Paged done work')
    expect(html).toContain('data-testid="done-load-more-sentinel"')
    expect(html).toContain('Scroll to load more')
  })

  test('active-only mode does not open hidden done work streams from the URL', () => {
    const html = renderWorkStreamList(
      [
        workStream({ id: 'active-ws', title: 'Active work', status: 'active', derivedState: 'in_progress' }),
        workStream({ id: 'done-ws', title: 'Done work', status: 'done' }),
      ],
      { activeOnly: true, activeCollapsible: true },
      '/?ws=done-ws'
    )

    expect(html).toContain('Active work')
    expect(html).not.toContain('Done work')
  })

  test('default mode can open a deep-linked work stream hidden by status filters', async () => {
    const streams = [
      workStream({ id: 'active-ws', title: 'Active work', status: 'active', derivedState: 'in_progress' }),
      workStream({ id: 'done-ws', title: 'Done work', status: 'done' }),
    ]
    const html = await renderClient(
      <MemoryRouter initialEntries={['/?status=done&ws=active-ws&collapsed=0']}>
        <QueryClientProvider client={createTestQueryClient()}>
          <WorkStreamList
            workStreams={streams}
            squadMap={new Map([[squad.id, squad]])}
            agentMap={new Map()}
            showSquadFilter={false}
            hideFilters
          />
        </QueryClientProvider>
      </MemoryRouter>
    )

    expect(html).toContain('Active work')
    expect(html).toContain('Done work')
  })

  test('active-only mode ignores URL status filters from other list views', () => {
    const html = renderWorkStreamList(
      [workStream({ id: 'active-ws', title: 'Active work', status: 'active', derivedState: 'in_progress' })],
      { activeOnly: true, activeCollapsible: true },
      '/?status=done'
    )

    expect(html).toContain('Active work')
    expect(html).toContain('>Active</span>')
    expect(html).not.toContain('No active work streams')
  })

  test('Waiting filter includes proven slot waits, not ordinary idle', () => {
    const html = renderWorkStreamList(
      [
        workStream({ id: 'slot', title: 'Proven resource wait', derivedState: 'idle', hasActiveSlotWait: true }),
        workStream({ id: 'idle', title: 'Ordinary idle', derivedState: 'idle' }),
      ],
      {},
      '/?status=waiting'
    )
    expect(html).toContain('Proven resource wait')
    expect(html).not.toContain('Ordinary idle')
  })

  test('Monitoring filter and row label show idle streams with a live monitor, not ordinary idle', () => {
    const streams = [
      workStream({ id: 'monitored', title: 'Watching a monitor', derivedState: 'idle', hasActiveMonitor: true }),
      workStream({ id: 'idle', title: 'Ordinary idle', derivedState: 'idle' }),
    ]
    const monitoring = renderWorkStreamList(streams, {}, '/?status=monitoring')
    expect(monitoring).toContain('Watching a monitor')
    expect(monitoring).not.toContain('Ordinary idle')
    const idle = renderWorkStreamList(streams, {}, '/?status=idle')
    expect(idle).toContain('Ordinary idle')
    expect(idle).not.toContain('Watching a monitor')
    // A live monitor is not a wait the user should chase.
    expect(renderWorkStreamList(streams, {}, '/?status=waiting')).not.toContain('Watching a monitor')
  })

  test('toggles multiple status and squad filters, with All clearing each group', async () => {
    const dom = await acquireDomHarness({ url: 'http://localhost/feed', api })
    const rendered = dom.createRoot()
    const secondSquad = { ...squad, id: 'squad-2', name: 'Beta' }
    const progress = workStream({ id: 'progress', title: 'Progress Alpha', squadId: squad.id })
    const waiting = workStream({
      id: 'waiting',
      title: 'Waiting Beta',
      squadId: secondSquad.id,
      derivedState: 'blocked',
    })

    try {
      await dom.act(async () => {
        rendered.root.render(
          <MemoryRouter>
            <QueryClientProvider client={createTestQueryClient()}>
              <WorkStreamList
                workStreams={[progress, waiting]}
                squadMap={
                  new Map([
                    [squad.id, squad],
                    [secondSquad.id, secondSquad],
                  ])
                }
                agentMap={new Map()}
                squads={[squad, secondSquad]}
              />
            </QueryClientProvider>
          </MemoryRouter>
        )
      })
      const button = (label: string) =>
        [...dom.window.document.querySelectorAll('button')].find((candidate) => candidate.textContent === label)!
      const pageText = () => dom.window.document.body.textContent ?? ''
      // Inline lists (the Work tab) show the same Filters dropdown as the Feed: open it first.
      const trigger = dom.window.document.querySelector<HTMLButtonElement>(
        '[data-testid="work-stream-filters"] button'
      )!
      expect(trigger.textContent).toBe('Filters')
      await dom.act(async () => trigger.click())

      expect(button('All').getAttribute('aria-pressed')).toBe('true')
      expect(button('All squads').getAttribute('aria-pressed')).toBe('true')

      await dom.act(async () => button('In Progress').click())
      expect(button('All').getAttribute('aria-pressed')).toBe('false')
      expect(pageText()).toContain('Progress Alpha')
      expect(pageText()).not.toContain('Waiting Beta')

      await dom.act(async () => button('Waiting').click())
      expect(button('In Progress').getAttribute('aria-pressed')).toBe('true')
      expect(button('Waiting').getAttribute('aria-pressed')).toBe('true')
      expect(pageText()).toContain('Progress Alpha')
      expect(pageText()).toContain('Waiting Beta')

      await dom.act(async () => button('All').click())
      expect(button('All').getAttribute('aria-pressed')).toBe('true')
      expect(button('In Progress').getAttribute('aria-pressed')).toBe('false')
      expect(button('Waiting').getAttribute('aria-pressed')).toBe('false')

      await dom.act(async () => button('Ficus').click())
      expect(button('All squads').getAttribute('aria-pressed')).toBe('false')
      expect(pageText()).toContain('Progress Alpha')
      expect(pageText()).not.toContain('Waiting Beta')

      await dom.act(async () => button('Beta').click())
      expect(button('Ficus').getAttribute('aria-pressed')).toBe('true')
      expect(button('Beta').getAttribute('aria-pressed')).toBe('true')
      expect(pageText()).toContain('Progress Alpha')
      expect(pageText()).toContain('Waiting Beta')

      await dom.act(async () => button('All squads').click())
      expect(button('All squads').getAttribute('aria-pressed')).toBe('true')
      expect(button('Ficus').getAttribute('aria-pressed')).toBe('false')
      expect(button('Beta').getAttribute('aria-pressed')).toBe('false')

      // The trigger names one active choice, counts several, and Clear resets every group.
      await dom.act(async () => button('In Review').click())
      expect(trigger.textContent).toBe('Filters·In Review')
      expect(trigger.getAttribute('aria-label')).toBe('Filters, In Review')
      await dom.act(async () => button('Beta').click())
      expect(trigger.textContent).toBe('Filters·2')
      const clear = dom.window.document.querySelector<HTMLButtonElement>('button[aria-label="Clear filters"]')!
      await dom.act(async () => clear.click())
      expect(trigger.textContent).toBe('Filters')
      expect(button('All').getAttribute('aria-pressed')).toBe('true')
      expect(button('All squads').getAttribute('aria-pressed')).toBe('true')
      expect(dom.window.document.querySelector('button[aria-label="Clear filters"]')).toBeNull()
    } finally {
      await dom.cleanup()
    }
  })

  test('header filter popup controls Active and Done without a separate filter row', async () => {
    const dom = await acquireDomHarness({ url: 'http://localhost/feed', api })
    const rendered = dom.createRoot()
    const header = dom.window.document.createElement('header')
    dom.window.document.body.append(header)
    const secondSquad = { ...squad, id: 'squad-2', name: 'Beta' }
    const queryClient = createTestQueryClient()
    const active = [
      workStream({ id: 'active-ficus', title: 'Active Ficus' }),
      workStream({ id: 'active-beta', title: 'Active Beta', squadId: secondSquad.id }),
    ]
    const done = [
      workStream({ id: 'done-ficus', title: 'Done Ficus', status: 'done' }),
      workStream({ id: 'done-beta', title: 'Done Beta', status: 'done', squadId: secondSquad.id }),
    ]

    try {
      await dom.act(async () => {
        rendered.root.render(
          <MemoryRouter initialEntries={['/feed?collapsed=0']}>
            <QueryClientProvider client={queryClient}>
              <WorkStreamList
                filterContainer={header as unknown as HTMLElement}
                workStreams={active}
                doneStreams={done}
                squadMap={new Map([squad, secondSquad].map((value) => [value.id, value]))}
                agentMap={new Map()}
                squads={[squad, secondSquad]}
              />
            </QueryClientProvider>
          </MemoryRouter>
        )
      })
      const trigger = header.querySelector('button')!
      // The panel is portaled out of the header; a closing panel (exit animation) no longer counts.
      const panel = () => dom.window.document.querySelector('[aria-label="Feed filters"]:not([data-state="closed"])')
      const button = (label: string) =>
        [...panel()!.querySelectorAll('button')].find((candidate) => candidate.textContent === label)!
      const pageText = () => dom.window.document.body.textContent ?? ''

      expect(trigger.textContent).toBe('Filters')
      expect(dom.window.document.querySelector('[aria-label="Work stream filters"]')).toBeNull()
      await dom.act(async () => trigger.click())
      expect(trigger.getAttribute('aria-expanded')).toBe('true')
      expect(dom.window.document.activeElement).toBe(button('All'))
      expect(panel()!.contains(dom.window.document.querySelector('[aria-label="Work stream filters"]'))).toBe(true)

      await dom.act(async () => button('Ficus').click())
      expect(pageText()).toContain('Active Ficus')
      expect(pageText()).toContain('Done Ficus')
      expect(pageText()).not.toContain('Active Beta')
      expect(pageText()).not.toContain('Done Beta')
      expect(trigger.textContent).toBe('Filters·Ficus')

      await dom.act(async () => button('Done').click())
      expect(pageText()).not.toContain('Active Ficus')
      expect(pageText()).toContain('Done Ficus')
      expect(trigger.textContent).toBe('Filters·2')
      await dom.act(async () =>
        dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      )
      expect(panel()).toBeNull()
      expect(dom.window.document.activeElement).toBe(trigger)
      expect(pageText()).toContain('Done Ficus')

      await dom.act(async () => trigger.click())
      expect(button('Done').getAttribute('aria-pressed')).toBe('true')
      await dom.act(async () => button('All').click())
      await dom.act(async () => button('All squads').click())
      expect(trigger.textContent).toBe('Filters')
      for (const item of [...active, ...done]) expect(pageText()).toContain(item.title)
      await dom.act(async () =>
        dom.window.document.body.dispatchEvent(new dom.window.PointerEvent('pointerdown', { bubbles: true }))
      )
      expect(panel()).toBeNull()
      expect(trigger.getAttribute('aria-expanded')).toBe('false')
    } finally {
      await dom.cleanup()
      queryClient.clear()
    }
  })

  test('names the assigned agent by type in the row context line, linked to its thread, never by name', () => {
    const html = renderWorkStreamList([workStream({ assigneeAgentId: engineer.id })], {}, '/', [engineer])
    const contextStart = html.indexOf('data-testid="work-stream-row-context"')
    const titleLine = html.slice(html.indexOf('data-testid="work-stream-row"'), contextStart)
    const context = html.slice(contextStart, html.indexOf('</div>', contextStart))
    const link = context.slice(context.indexOf('<a '), context.indexOf('</a>'))
    expect(link).toContain('href="/squads/squad-1/agents?agent=agent-1"')
    expect(link).toContain('aria-label="Agent activity: Idle"')
    expect(link).toMatch(/<\/span>Engineer$/)
    // The status badge sits at the right of the title line, not in the context line.
    expect(titleLine).toContain('>In Progress</span>')
    expect(context).not.toContain('In Progress')
    expect(html).not.toContain('Pearl')
  })

  test('renders independent accessible activity dots for active and idle assignees', () => {
    const reviewer: Agent = {
      ...engineer,
      id: 'agent-2',
      agentTypeId: 'reviewer',
      status: 'active',
      metadata: { name: 'Gust' },
    }
    const html = renderWorkStreamList(
      [
        workStream({ id: 'idle-ws', assigneeAgentId: engineer.id }),
        workStream({ id: 'active-ws', assigneeAgentId: reviewer.id }),
      ],
      {},
      '/',
      [engineer, reviewer]
    )

    expect(html).toContain('agent=agent-1')
    expect(html).toContain('agent=agent-2')
    expect(html.match(/aria-label="Agent activity: Idle"/g)).toHaveLength(1)
    expect(html.match(/aria-label="Agent activity: Working"/g)).toHaveLength(1)
    expect(html).toContain('bg-status-neutral-solid')
    expect(html).toContain('bg-status-progress-solid')
  })

  test('renders squad badge as a link to the squad detail page', () => {
    const html = renderWorkStreamList([workStream({ id: 'squad-badge-ws', title: 'Squad badge work' })], {
      showSquadFilter: true,
      squads: [squad],
    })

    expect(html).toContain('href="/squads/squad-1"')
    expect(html).toContain('title="Open Ficus squad"')
    expect(html).toContain('>Ficus</a>')
  })

  test('does not render an assigned agent pill for unassigned work streams', () => {
    const html = renderWorkStreamList([workStream()], {}, '/', [engineer])

    expect(html).not.toContain('>Engineer</a>')
    expect(html).not.toContain('tab=agents')
  })

  test('renders the queued status badge and queue position for a queued stream', () => {
    const html = renderWorkStreamList([
      workStream({ id: 'queued-ws', title: 'Queued work', status: 'queued', queuePosition: 2 }),
    ])

    expect(html).toContain('Queued work')
    expect(html).toContain('>Queued</span>')
    expect(html).toContain('#2')
    expect(html).toContain('title="Queued (2)"')
  })

  test('does not render a priority tag in desktop or mobile rows while keeping the other row badges', () => {
    const html = renderWorkStreamList(
      [
        workStream({ id: 'high-ws', title: 'High work', priority: 'high', assigneeAgentId: engineer.id }),
        workStream({ id: 'normal-ws', title: 'Normal work', priority: 'normal' }),
        workStream({ id: 'low-ws', title: 'Low work', priority: 'low', status: 'queued', queuePosition: 2 }),
        workStream({
          id: 'boosted-ws',
          title: 'Boosted work',
          priority: 'low',
          effectivePriority: 'critical',
          effectivePriorityVia: 'Ship it',
        }),
      ],
      {},
      '/',
      [engineer]
    )

    for (const title of ['High work', 'Normal work', 'Low work', 'Boosted work']) expect(html).toContain(title)
    expect(html).toContain('>Engineer</a>')
    expect(html).toContain('#2 in queue')
    expect(html).toContain('>Queued</span>')
    for (const priority of ['low', 'normal', 'high', 'critical', '↑ critical']) {
      expect(html).not.toContain(`>${priority}</span>`)
    }
    expect(html).not.toContain(' priority"')
    expect(html).not.toContain('(effective ')
  })

  test('renders the status badge from derivedState, not stored status', () => {
    // Stored status is 'active' (admitted, holds a slot) but the derived display state is 'in_review'
    // — the badge must read the derived state. Deleting the `ws.derivedState ?? ws.status` fallback
    // and reading `ws.status` directly would render an "Active" (blue) badge instead.
    const html = renderWorkStreamList([
      workStream({ id: 'review-ws', title: 'Awaiting review', status: 'active', derivedState: 'in_review' }),
    ])

    const badge = html.match(/<span[^>]*title="In Review"[^>]*>In Review<\/span>/)?.[0]
    expect(badge).toBeDefined()
    expect(badge).toContain('bg-status-review-badge-surface')
    expect(badge).not.toContain('bg-status-progress-badge-surface')
    expect(html).not.toContain('title="Active"')
  })

  test('renders raw active fallback as explicit progress rather than placeholder styling', () => {
    const html = renderWorkStreamList([
      workStream({ id: 'raw-active', title: 'Raw active work', status: 'active', derivedState: undefined }),
    ])

    expect(html).toContain('title="Active"')
    expect(html).toContain('bg-status-progress-badge-surface')
    // The status marker is the progress dot. The badge beside it says the same words, so the dot is
    // hidden from assistive technology and only carries them as a hover title.
    expect(html).toMatch(
      /aria-hidden="true" title="Active" data-testid="work-stream-status-marker" class="[^"]*bg-status-progress-solid/
    )
    expect(html).not.toContain('bg-placeholder')
  })

  test('shows a plain queued badge with queue position when there are no open waits', () => {
    const html = renderWorkStreamList([
      workStream({ id: 'plain-queued-ws', title: 'Freshly queued', status: 'queued', queuePosition: 1 }),
    ])

    expect(html).toContain('Freshly queued')
    expect(html).toContain('#1 in queue')
    expect(html).toContain('>Queued</span>')
    expect(html).not.toContain('parked')
  })

  test('shows separate consistently capitalized status and Parked pills with a scheduling explanation', () => {
    const html = renderWorkStreamList([
      workStream({
        id: 'parked-ws',
        title: 'Parked while in review',
        status: 'queued',
        queuePosition: 4,
        openWaits: [workStreamWait({ id: 'wait-1', workStreamId: 'parked-ws', type: 'review' })],
      }),
    ])

    expect(html).toContain('Parked while in review')
    expect(html).toContain('#4 in queue')
    expect(html).toContain('>In Review</span>')
    expect(html).toContain('>Parked</span>')
    expect(html).not.toContain('in review — parked')
    expect(html).toContain('This work stream has released its squad concurrency slot.')
    expect(html).toContain('once its blockers or pause are cleared and capacity is available.')
  })

  test('parked rows use shared wait precedence rather than the order of open waits', () => {
    const html = renderWorkStreamList([
      workStream({
        status: 'queued',
        openWaits: [workStreamWait({ type: 'manual' }), workStreamWait({ id: 'review', type: 'review' })],
      }),
    ])
    expect(html).toContain('>In Review</span>')
    expect(html).toContain('>Parked</span>')
    expect(html).not.toContain('>Blocked</span>')
  })

  test('parked pause remains Paused instead of being replaced by a wait label', () => {
    const html = renderWorkStreamList([
      workStream({
        status: 'queued',
        pause: {
          id: 'pause',
          reason: 'Waiting for approval',
          pausedAt: now.toISOString(),
          parkAt: now.toISOString(),
          agentIds: [],
        },
        openWaits: [workStreamWait({ type: 'manual' })],
      }),
    ])
    expect(html).toContain('>Paused</span>')
    expect(html).toContain('>Parked</span>')
    expect(html).not.toContain('>Blocked</span>')
  })

  test.each([
    ['manual', 'Blocked'],
    ['question', 'Waiting on Answer'],
    ['dependency', 'Waiting on Dependency'],
  ] as const)('uses the same %s label before and after parking', (type, label) => {
    for (const status of ['active', 'queued'] as const) {
      const html = renderWorkStreamList([workStream({ status, openWaits: [workStreamWait({ type })] })])
      expect(html).toContain(`>${label}</span>`)
      expect(html.includes('>Parked</span>')).toBe(status === 'queued')
    }
  })
})

function renderWorkStreamDetailModal(
  workStreamValue: WorkStream,
  agents: Agent[] = [],
  metrics?: WorkStreamMetrics,
  cachedAgents: Agent[] = [],
  workStreams: WorkStream[] = []
) {
  return renderClient(
    <MemoryRouter>
      <QueryClientProvider client={createTestQueryClient(agents, metrics, cachedAgents)}>
        <WorkStreamDetailModal
          workStream={workStreamValue}
          squadMap={new Map([[squad.id, squad]])}
          agentMap={new Map(agents.map((agent) => [agent.id, agent]))}
          workStreamMap={new Map(workStreams.map((stream) => [stream.id, stream]))}
          onSelectWorkStream={() => undefined}
          onClose={() => undefined}
        />
      </QueryClientProvider>
    </MemoryRouter>
  )
}

// Canonical tracked-resource metadata shapes used by the inline PR link tests.
const trackedDeliveryPullRequest = (number: number, overrides: Record<string, unknown> = {}) => ({
  integration: 'github',
  repository: 'example/product',
  kind: 'pull_request',
  number,
  delivery: true,
  ...overrides,
})

describe('WorkStreamList feed section headers', () => {
  const tagBefore = (html: string, tag: string, text: string) => {
    const start = html.lastIndexOf(`<${tag}`, html.indexOf(text))
    return html.slice(start, html.indexOf('>', start) + 1)
  }
  /** The header row around a section's toggle: the element that paints its hover fill. */
  const headerRow = (html: string, text: string) => {
    const start = html.lastIndexOf('<div', html.lastIndexOf('<button', html.indexOf(text)))
    return html.slice(start, html.indexOf('>', start) + 1)
  }
  const feedProps = { feedLayout: true, hideFilters: true, doneTitle: 'Recently completed' }
  const streams = [workStream(), workStream({ id: 'ws-done', status: 'done' })]

  test('pad the highlight like every other caller of the header', () => {
    const feed = renderWorkStreamList(streams, feedProps, '/?collapsed=0')
    // The Feed toggle used to drop its inline padding, so the chevron sat on the highlight edge. From sm up it
    // keeps the 12px padding; below sm the header hangs its chevron into the page padding but keeps 4px of it.
    const recent = tagBefore(feed, 'button', 'Recently completed')
    expect(recent).toMatch(/class="[^"]*\bpl-1\b[^"]*\bpr-3\b[^"]*\bsm:pl-3\b/)
    // The row paints the hover fill, so it takes the pull that hangs the chevron left: pulling only the
    // toggle left the chevron outside the filled box. The toggle must not pull again inside it.
    const row = headerRow(feed, 'Recently completed')
    expect(row).toContain('has-[[data-section-toggle]:hover]:bg-surface-hover')
    expect(row).toMatch(/class="[^"]*(?<!:)-ml-3\b[^"]*\bsm:ml-0\b/)
    expect(recent).not.toContain('-ml-3')
    // The chevron pulls the title onto the same column as "Active work" below sm.
    expect(feed).toMatch(/<svg[^>]*class="[^"]*-mr-1 sm:mr-0[^"]*"[^>]*>.*?<\/svg><span[^>]*>Recently completed</)
    // "Active work" cannot collapse on the Feed: it keeps the padding and, from sm up only, reserves the
    // chevron's width. Phones drop the spacer so the header lines up with the tighter rows.
    expect(feed).toMatch(
      /<div class="[^"]*\bpx-3\b[^"]*"><div class="flex items-center gap-2"><span aria-hidden="true" class="hidden h-4 w-4 shrink-0 sm:block"><\/span><span[^>]*>Active work</
    )

    // Headers outside the Feed keep their plain padding and chevron.
    const standard = renderWorkStreamList(streams, { hideFilters: true }, '/?collapsed=0')
    expect(tagBefore(standard, 'button', 'Done')).toMatch(/class="[^"]*\bpx-3\b/)
    expect(tagBefore(standard, 'button', 'Done')).not.toContain('-ml-3')
    expect(headerRow(standard, 'Done')).toContain('has-[[data-section-toggle]:hover]:bg-surface-hover')
    expect(headerRow(standard, 'Done')).not.toContain('-ml-3')
    expect(standard).not.toContain('-mr-1')
  })

  test('indent feed rows so their status dot stays under the header title', () => {
    const feed = renderWorkStreamList(streams, feedProps, '/?collapsed=0')
    const rows = feed.match(/<li class="[^"]*" data-testid="work-stream-row"/g) ?? []
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      // From sm up: 12px header padding + 16px chevron + 8px gap.
      expect(row).toMatch(/\bsm:pl-9\b/)
      // Phones: only the 12px header padding, so titles keep the width.
      expect(row).toMatch(/\bpl-3\b/)
      expect(row).not.toMatch(/(?<!:)\bpl-9\b/)
    }
  })

  test('space every feed metadata separator the same way', () => {
    const active = workStream({ runtime: { totalMs: 12_000, activeCount: 0, computedAt: now.toISOString() } })
    const done = workStream({ id: 'ws-done', status: 'done', completedAt: now })
    const feed = renderWorkStreamList([active, done], { ...feedProps, showSquadFilter: true }, '/?collapsed=0')
    // Each dot is its own flex item so the row's gap spaces both sides evenly; no text embeds a dot.
    const separators = feed.match(/<span aria-hidden="true">·<\/span>/g) ?? []
    // One before the active row's runtime and one before the completed row's date.
    expect(separators).toHaveLength(2)
    expect(feed).toContain('<span class="sr-only">Time worked </span>12s</span>')
    expect(feed).not.toMatch(/>· /)
    // Each dot travels with the item before it, so a wrapped context line never starts with one.
    expect(feed).toMatch(
      /12s<\/span><span aria-hidden="true">·<\/span><\/span>|Ficus<\/a><span aria-hidden="true">·<\/span><\/span>/
    )
    expect(feed).not.toMatch(/gap-x-2"><span aria-hidden="true">·/)
  })
})

describe('WorkStreamList inline pull request links', () => {
  test('feed rows link every tracked delivery pull request in order', () => {
    const html = renderWorkStreamList(
      [workStream({ metadata: { tracked: [trackedDeliveryPullRequest(31), trackedDeliveryPullRequest(32)] } })],
      { feedLayout: true, hideFilters: true }
    )
    expect(html.indexOf('href="https://github.com/example/product/pull/31"')).toBeGreaterThanOrEqual(0)
    expect(html.indexOf('href="https://github.com/example/product/pull/32"')).toBeGreaterThanOrEqual(0)
    // Primary-first order: the first delivery PR renders before the second.
    expect(html.indexOf('pull/31')).toBeLessThan(html.indexOf('pull/32'))
    expect(html).toContain('aria-label="Open PR #31"')
    expect(html).toContain('aria-label="Open PR #32"')
  })

  test('squad list rows link every delivery pull request, codeHost-bound first', () => {
    const html = renderWorkStreamList([
      workStream({
        metadata: {
          codeHost: { integration: 'github', repository: 'example/product', changeRequest: { number: 5 } },
          tracked: [trackedDeliveryPullRequest(6)],
        },
      }),
    ])
    expect(html.indexOf('href="https://github.com/example/product/pull/5"')).toBeGreaterThanOrEqual(0)
    expect(html.indexOf('href="https://github.com/example/product/pull/6"')).toBeGreaterThanOrEqual(0)
    expect(html.indexOf('pull/5"')).toBeLessThan(html.indexOf('pull/6"'))
    expect(html).toContain('aria-label="Open PR #5"')
    expect(html).toContain('aria-label="Open PR #6"')
  })

  test('standard rows link tracked delivery pull requests without a codeHost change request', () => {
    const html = renderWorkStreamList([
      workStream({
        metadata: {
          codeHost: { integration: 'github', repository: 'example/product' },
          tracked: [trackedDeliveryPullRequest(9)],
        },
      }),
    ])
    expect(html).toContain('href="https://github.com/example/product/pull/9"')
  })

  test('tracked issues and non-delivery pull requests render no PR link', () => {
    const html = renderWorkStreamList(
      [
        workStream({
          metadata: {
            tracked: [
              { integration: 'github', repository: 'example/product', kind: 'issue', number: 11 },
              { integration: 'github', repository: 'example/product', kind: 'pull_request', number: 12 },
            ],
          },
        }),
      ],
      { feedLayout: true, hideFilters: true }
    )
    expect(html).not.toContain('pull/11')
    expect(html).not.toContain('issues/11')
    expect(html).not.toContain('pull/12')
  })

  test('legacy metadata.github alone renders no PR link', () => {
    const standard = renderWorkStreamList([
      workStream({ metadata: { github: { repo: 'example/product', pr: { number: 123 } } } }),
    ])
    expect(standard).not.toContain('pull/123')
    const feed = renderWorkStreamList(
      [workStream({ metadata: { github: { repo: 'example/product', pr: { number: 123 } } } })],
      { feedLayout: true, hideFilters: true }
    )
    expect(feed).not.toContain('pull/123')
    expect(feed).not.toContain('aria-label="Open PR #123"')
  })
})

describe('WorkStreamList delivery label on the pull request', () => {
  const ciFailed = (pullRequests?: Array<{ number: number; state: 'open' }>) =>
    ({
      kind: 'failure',
      explanation: { codeHostReason: 'ci-failed', ...(pullRequests ? { pullRequests } : {}) },
    }) as const
  const tracked = (...numbers: number[]) => ({ tracked: numbers.map((number) => trackedDeliveryPullRequest(number)) })
  const prLink = (html: string, number: number) => {
    const start = html.indexOf(`href="https://github.com/example/product/pull/${number}"`)
    return html.slice(start, html.indexOf('</a>', start))
  }
  const feedProps = { feedLayout: true, hideFilters: true }
  // The row's title line: marker, title and status badge, before the context line.
  const feedStatus = (html: string) =>
    html.slice(html.indexOf('data-testid="work-stream-row"'), html.indexOf('data-testid="work-stream-row-context"'))
  const row = (html: string) => html.slice(html.indexOf('<li'), html.indexOf('</li>') + 5)

  test('the squad lists draw the same row as the Feed, only inset to their own header', () => {
    const streams = [
      workStream({
        assigneeAgentId: engineer.id,
        metadata: tracked(31, 32),
        delivery: ciFailed([
          { number: 32, state: 'open' },
          { number: 31, state: 'open' },
        ]),
        runtime: { totalMs: 12_000, activeCount: 0, computedAt: now.toISOString() },
      }),
      workStream({ id: 'queued', status: 'queued', queuePosition: 2, openWaits: [workStreamWait({ type: 'review' })] }),
    ]
    for (const stream of streams) {
      const feed = row(renderWorkStreamList([stream], { ...feedProps, showSquadFilter: true }, '/', [engineer]))
      const squadList = row(renderWorkStreamList([stream], { showSquadFilter: true }, '/', [engineer]))
      expect(squadList).toBe(feed.replace('pl-3 sm:pl-9', 'pl-3'))
    }
  })

  const ownPr = {
    codeHost: { integration: 'github', repository: 'example/product', changeRequest: { number: 31 } },
  }
  const pendingCi = {
    pullRequestKey: 'github:example/product:pull_request:31',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  }

  test.each([
    ['Idle', 'idle', []],
    ['In Progress', 'in_progress', []],
    ['Waiting on Owner', 'in_progress', [workStreamWait({ type: 'manual', actor: 'owner' })]],
  ] as const)('shows pending CI on its own PR without replacing %s', (label, derivedState, openWaits) => {
    const html = renderWorkStreamList(
      [workStream({ derivedState, openWaits: [...openWaits], metadata: { ...ownPr, ...tracked(32) }, pendingCi })],
      feedProps
    )
    expect(feedStatus(html)).toContain(label)
    expect(feedStatus(html)).not.toContain('Awaiting CI')
    expect(prLink(html, 31)).toContain('aria-label="Open PR #31, Awaiting CI"')
    expect(prLink(html, 31)).toContain('text-status-external-wait-fg')
    expect(prLink(html, 32)).not.toContain('Awaiting CI')
  })

  test('omits pending CI for older payloads, expired facts and an identically numbered PR in another repo', () => {
    for (const fact of [
      undefined,
      { ...pendingCi, expiresAt: new Date(Date.now() - 1_000).toISOString() },
      { ...pendingCi, pullRequestKey: 'github:another/product:pull_request:31' },
    ]) {
      const html = renderWorkStreamList(
        [workStream({ derivedState: 'idle', metadata: ownPr, pendingCi: fact })],
        feedProps
      )
      expect(feedStatus(html)).toContain('Idle')
      expect(prLink(html, 31)).not.toContain('Awaiting CI')
    }
  })

  test.each(['idle', 'in_progress'] as const)(
    'delivery keeps its existing single CI label while %s',
    (derivedState) => {
      const html = renderWorkStreamList(
        [
          workStream({
            derivedState,
            metadata: ownPr,
            pendingCi,
            delivery: { kind: 'external', explanation: { codeHostReason: 'ci-pending' } },
          }),
        ],
        feedProps
      )
      expect(feedStatus(html).includes('Awaiting CI')).toBe(derivedState === 'idle')
      expect(prLink(html, 31).includes('delivery: Awaiting CI')).toBe(derivedState === 'in_progress')
      expect(prLink(html, 31)).not.toContain('aria-label="Open PR #31, Awaiting CI"')
    }
  )

  test('without designated pull requests the first delivery pull request carries the label', () => {
    const html = renderWorkStreamList([
      workStream({
        metadata: tracked(31, 32),
        delivery: { kind: 'external', explanation: { codeHostReason: 'ci-pending' } },
      }),
    ])
    expect(prLink(html, 31)).toContain('Awaiting CI')
    expect(prLink(html, 32)).not.toContain('Awaiting CI')
  })

  test('without a pull request link the label is a colored pill beside the status', () => {
    const html = renderWorkStreamList([workStream({ delivery: { kind: 'approval' } })])
    const status = feedStatus(html)
    expect(status).toMatch(/text-status-review-badge-fg" title="Delivery: Approve Delivery">/)
    expect(status.indexOf('In Progress')).toBeLessThan(status.indexOf('Approve Delivery'))
  })

  test('a delivery state that owns the primary pill leaves the pull request link alone', () => {
    const html = renderWorkStreamList([
      workStream({ derivedState: 'idle', metadata: tracked(31), delivery: ciFailed([{ number: 31, state: 'open' }]) }),
    ])
    expect(feedStatus(html)).toContain('CI failed')
    expect(prLink(html, 31)).toContain('aria-label="Open PR #31"')
    expect(prLink(html, 31)).not.toContain('CI failed')
  })

  test('feed rows tint the label beside the primary pull request link', () => {
    const html = renderWorkStreamList(
      [
        workStream({
          metadata: tracked(31, 32),
          delivery: ciFailed([
            { number: 32, state: 'open' },
            { number: 31, state: 'open' },
          ]),
        }),
      ],
      feedProps
    )
    const primary = prLink(html, 32)
    expect(primary).toContain('aria-label="Open PR #32, delivery: CI failed"')
    expect(primary).toContain('<span class="text-status-danger-fg" data-testid="pull-request-delivery-label">CI failed')
    expect(prLink(html, 31)).toContain('aria-label="Open PR #31"')
    expect(prLink(html, 31)).not.toContain('CI failed')
    expect(feedStatus(html)).toContain('In Progress')
    expect(feedStatus(html)).not.toContain('CI failed')
  })

  test('feed rows without a pull request link show the label as a colored pill', () => {
    const html = renderWorkStreamList([workStream({ delivery: ciFailed() })], feedProps)
    expect(feedStatus(html)).toMatch(/text-status-danger-badge-fg" title="Delivery: CI failed">/)
    expect(html).not.toContain('text-xs text-secondary')
  })

  test('every list leaves "Review queued" to the peek card, except where the peek card cannot open', () => {
    const gate = workStreamWait({ id: 'gate', type: 'manual', flowAttemptId: 2, workflowHumanGate: true })
    const question = workStreamWait({ id: 'question', type: 'question', flowAttemptId: 2 })
    const stream = workStream({ derivedState: 'waiting_on_answer', openWaits: [question, gate] })
    for (const html of [renderWorkStreamList([stream]), renderWorkStreamList([stream], feedProps)]) {
      expect(html).toContain('Waiting on Answer')
      // Hidden unless the device cannot hover (touch), where a tap opens the stream instead of the peek card.
      expect(html).toMatch(
        /class="[^"]*hidden \[@media\(hover:none\)\]:inline[^"]*" data-testid="queued-review-label">Review queued</
      )
    }
  })
})

describe('squad WorkStreamList canonical ordering', () => {
  // Pre-sorted to mirror the server contract (GET /workstreams); the
  // component must render that order as-is.
  const ordered = [
    workStream({ id: 'review-home', title: 'Squad Review', derivedState: 'in_review' }),
    workStream({ id: 'wait-home', title: 'Squad Wait', derivedState: 'blocked' }),
    workStream({ id: 'progress-home', title: 'Squad Progress', derivedState: 'in_progress' }),
    workStream({ id: 'idle-home', title: 'Squad Idle', derivedState: 'idle' }),
    workStream({ id: 'queue-1-home', title: 'Squad Queue One', status: 'queued', queuePosition: 1 }),
    workStream({ id: 'queue-2-home', title: 'Squad Queue Two', status: 'queued', queuePosition: 2 }),
  ]

  test('renders the compact squad home list in the server canonical order', async () => {
    const queryClient = createTestQueryClient()
    queryClient.setQueryData(queryKeys.squads.agents(squad.id), [])
    const html = await renderClient(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <SquadWorkStreamList workStreams={ordered} squadId={squad.id} squad={squad} activeOnly compact />
        </MemoryRouter>
      </QueryClientProvider>
    )
    const indices = [
      'Squad Review',
      'Squad Wait',
      'Squad Progress',
      'Squad Idle',
      'Squad Queue One',
      'Squad Queue Two',
    ].map((title) => html.indexOf(title))
    expect(indices.every((index) => index >= 0)).toBe(true)
    expect(indices).toEqual([...indices].sort((a, b) => a - b))
  })

  test('keeps canonical queue order inside the squad Work kanban column', async () => {
    const dom = await acquireDomHarness({ url: `http://localhost/squads/${squad.id}/work`, api })
    dom.window.localStorage.setItem(`ficus.wsView.${squad.id}`, 'kanban')
    const rendered = dom.createRoot()
    const queryClient = createTestQueryClient()
    queryClient.setQueryData(queryKeys.squads.agents(squad.id), [])
    try {
      await dom.act(async () =>
        rendered.root.render(
          <QueryClientProvider client={queryClient}>
            <MemoryRouter>
              <SquadWorkStreamList
                workStreams={[
                  ...ordered,
                  workStream({
                    title: 'Slot waiting stream',
                    derivedState: 'idle',
                    hasActiveSlotWait: true,
                    openWaits: [],
                  }),
                  workStream({
                    title: 'Monitoring stream',
                    derivedState: 'idle',
                    hasActiveMonitor: true,
                    openWaits: [],
                  }),
                ]}
                squadId={squad.id}
                squad={squad}
              />
            </MemoryRouter>
          </QueryClientProvider>
        )
      )
      const html = dom.window.document.body.innerHTML
      expect(html.indexOf('Squad Queue One')).toBeLessThan(html.indexOf('Squad Queue Two'))
      expect(html).toContain('Slot waiting stream')
      expect(html).toContain('Waiting for slot')
      expect(html).toContain('Monitoring stream')
      expect(html).toContain('Monitoring')
    } finally {
      await dom.cleanup()
    }
  })
})

describe('squad WorkStreamList dependency navigation', () => {
  for (const { status, title } of [
    { status: 'done', title: 'Completed dependency' },
    { status: 'canceled', title: 'Canceled dependency' },
  ] as const) {
    test(`hydrates and opens a ${status} dependency absent from the active list`, async () => {
      const parent = workStream({
        id: `active-parent-${status}`,
        title: 'Active parent',
        dependsOn: [`${status}-dependency`],
      })
      const terminalDependency = workStream({ id: `${status}-dependency`, title, status })
      const queryClient = createTestQueryClient()
      queryClient.setDefaultOptions({ queries: { retry: false, staleTime: Infinity } })
      queryClient.setQueryData(queryKeys.squads.agents(squad.id), [])
      queryClient.setQueryData(queryKeys.squads.list(), [squad])
      queryClient.setQueryDefaults(queryKeys.workflows.all, { queryFn: async () => null, staleTime: Infinity })
      queryClient.setQueryData(queryKeys.workflows.run(parent.id), null)
      queryClient.setQueryData(queryKeys.workflows.run(terminalDependency.id), null)
      queryClient.setQueryData(queryKeys.squads.workStreamMetrics(parent.id), null)
      queryClient.setQueryData(queryKeys.squads.workStreamMetrics(terminalDependency.id), null)
      queryClient.setQueryData(queryKeys.auth.permissions(squad.id), { permissions: [] })
      queryClient.setQueryData(queryKeys.workStreamSubscription.detail(parent.id), { subscribed: false, count: 0 })
      const dom = await acquireDomHarness({ url: `http://localhost/squads/${squad.id}?ws=${parent.id}`, api })
      const rendered = dom.createRoot()
      const originalFetch = globalThis.fetch
      const fetchCalls: string[] = []
      globalThis.fetch = mock(async (input: RequestInfo | URL) => {
        const url = String(input)
        fetchCalls.push(url)
        if (url.endsWith(`/api/workstreams/${parent.id}`)) {
          return new dom.window.Response(JSON.stringify(parent), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }) as unknown as Response
        }
        if (url.endsWith(`/api/workstreams/${terminalDependency.id}`)) {
          return new dom.window.Response(JSON.stringify(terminalDependency), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }) as unknown as Response
        }
        return new dom.window.Response(JSON.stringify({}), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }) as unknown as Response
      }) as unknown as typeof fetch
      try {
        await dom.act(async () =>
          rendered.root.render(
            <QueryClientProvider client={queryClient}>
              <MemoryRouter initialEntries={[`/squads/${squad.id}?ws=${parent.id}`]}>
                <SquadWorkStreamList workStreams={[parent]} squadId={squad.id} squad={squad} activeOnly compact />
              </MemoryRouter>
            </QueryClientProvider>
          )
        )
        const dependencyButton = () =>
          dom.window.document.querySelector<HTMLButtonElement>(`[aria-label="Open dependency ${title}"]`)
        await untilSettled(dom, () => expect(dependencyButton() === null).toBe(false))
        expect(fetchCalls.filter((url) => url.endsWith(`/api/workstreams/${terminalDependency.id}`))).toHaveLength(1)
        await dom.act(async () => dependencyButton()!.click())
        await untilSettled(dom, () => {
          const modalTitles = [...dom.window.document.querySelectorAll('h3')].map((heading) => heading.textContent)
          expect(modalTitles).toContain(title)
          expect(modalTitles).not.toContain('Active parent')
        })
      } finally {
        globalThis.fetch = originalFetch
        await dom.cleanup()
      }
    }, 10_000)
  }
})

describe('WorkStreamDetailModal', async () => {
  test('detail status agrees with the list for a parked blocked stream', async () => {
    const html = await renderWorkStreamDetailModal(
      workStream({
        status: 'queued',
        openWaits: [workStreamWait({ type: 'manual' })],
      })
    )
    expect(html).toContain('>Blocked</span>')
    expect(html).toContain('>Parked</span>')
    expect(html).toContain('once its blockers or pause are cleared and capacity is available.')
  })

  test('shows an exact queue position in queued status and omits it otherwise', async () => {
    const queuedHtml = await renderWorkStreamDetailModal(workStream({ status: 'queued', queuePosition: 3 }))
    const pendingHtml = await renderWorkStreamDetailModal(
      workStream({ status: 'active', derivedState: 'in_progress', queuePosition: 3 })
    )

    expect(queuedHtml).toContain('Queued — position 3')
    expect(pendingHtml).not.toContain('position 3')
  })

  test('shows the stored and boosted effective priority', async () => {
    const html = await renderWorkStreamDetailModal(
      workStream({
        priority: 'low',
        effectivePriority: 'critical',
        effectivePriorityVia: 'Urgent dependent',
      })
    )

    // Priority sits in the key facts line under the title, not in a labelled grid.
    expect(html).not.toContain('>Priority</label>')
    expect(html).toContain('low priority, effective critical via Urgent dependent')
  })

  test('keeps the ID prefix and unknown status when a dependency cannot be resolved', async () => {
    const html = await renderWorkStreamDetailModal(workStream({ dependsOn: ['missing-dependency-record'] }))

    expect(html).toContain('aria-label="Open dependency missing-"')
    expect(html).toContain('aria-label="Unknown status"')
    expect(html).toContain('A dependency<span class="ml-1 font-mono text-xs">missing-</span>')
  })

  const blocker = workStream({
    id: 'blocker-id',
    number: 489,
    title: 'Make decision notes optional',
    status: 'active',
    derivedState: 'in_progress',
  })
  const dependencyWait = workStreamWait({ id: 'dep-wait', type: 'dependency', referenceId: blocker.id })
  /** Render the detail modal and inspect its live DOM before the harness is released. */
  async function inspectDetail(stream: WorkStream, workStreams: WorkStream[], inspect: (document: Document) => void) {
    const dom = await acquireDomHarness({ url: 'http://localhost/work-streams', api })
    const rendered = dom.createRoot()
    try {
      await dom.act(async () =>
        rendered.root.render(
          <MemoryRouter>
            <QueryClientProvider client={createTestQueryClient()}>
              <WorkStreamDetailModal
                workStream={stream}
                squadMap={new Map([[squad.id, squad]])}
                agentMap={new Map()}
                workStreamMap={new Map(workStreams.map((entry) => [entry.id, entry]))}
                onSelectWorkStream={() => undefined}
                onClose={() => undefined}
              />
            </QueryClientProvider>
          </MemoryRouter>
        )
      )
      await dom.act(async () => Bun.sleep(10))
      inspect(dom.window.document as unknown as Document)
    } finally {
      await dom.cleanup()
    }
  }

  test('a dependency wait shows the blocker once, with progress above the description, and no Open Waits row', async () => {
    await inspectDetail(workStream({ dependsOn: [blocker.id], openWaits: [dependencyWait] }), [blocker], (document) => {
      const html = document.body.innerHTML
      const dependencies = document.querySelector('section[aria-label="Dependencies"]')!
      const row = dependencies.querySelector('li[data-blocking]')!
      expect(row.querySelector('button[aria-label="Open dependency Make decision notes optional"]')!.textContent).toBe(
        '#489 · Make decision notes optional'
      )
      expect(row.querySelector('[aria-label="In Progress status"]')).not.toBeNull()
      expect(row.textContent).toContain('In Progress')
      expect(row.textContent).toMatch(/Blocking · waiting \d+[smhd]/)
      expect(row.querySelector('time')!.getAttribute('title')).toBe(now.toLocaleString())
      expect(html.split('#489 · Make decision notes optional')).toHaveLength(2)
      expect(html).not.toContain('Open Waits')
      // What the stream waits on sits with where it is up to, before what it is.
      expect(html.indexOf('aria-label="Dependencies"')).toBeGreaterThan(-1)
      expect(html.indexOf('>Description</label>')).toBeGreaterThan(html.indexOf('aria-label="Dependencies"'))
    })
  })

  test('a dependency wait beside a review wait lists the blocker once and the review apart from it', async () => {
    const stream = workStream({
      dependsOn: [blocker.id],
      openWaits: [
        workStreamWait({ id: 'review-wait', type: 'review', message: 'Check the release notes' }),
        dependencyWait,
        workStreamWait({ id: 'manual-wait', type: 'manual', message: 'Need the staging key' }),
      ],
    })
    await inspectDetail(stream, [blocker], (document) => {
      const html = document.body.innerHTML
      const dependencies = document.querySelector('section[aria-label="Dependencies"]')!
      expect(dependencies.querySelectorAll('li')).toHaveLength(1)
      expect(dependencies.textContent).not.toContain('Check the release notes')
      expect(html.split('#489 · Make decision notes optional')).toHaveLength(2)
      expect(html).toContain('Check the release notes')
      const openWaits = [...document.querySelectorAll('label')].find((label) => label.textContent === 'Open Waits')!
      expect(openWaits.parentElement!.textContent).toContain('Need the staging key')
      expect(openWaits.parentElement!.textContent).not.toContain('Make decision notes optional')
    })
  })

  test('a finished dependency reads as satisfied', async () => {
    const finished = workStream({ id: 'finished-id', number: 401, title: 'Ship the API', status: 'done' })
    await inspectDetail(workStream({ dependsOn: [finished.id] }), [finished], (document) => {
      const row = document.querySelector('section[aria-label="Dependencies"] li')!
      expect(row.hasAttribute('data-blocking')).toBe(false)
      expect(row.querySelector('[aria-label="Done status"] svg')).not.toBeNull()
      expect(row.querySelector('button')!.className).toContain('opacity-70')
      expect(row.textContent).toContain('#401 · Ship the APIDone')
    })
  })

  test('a dependency wait without a resolvable stream says a dependency and its id', async () => {
    const stream = workStream({
      openWaits: [
        workStreamWait({ id: 'ghost', type: 'dependency', referenceId: 'ghost-stream-id', message: 'Upstream' }),
      ],
    })
    await inspectDetail(stream, [], (document) => {
      const row = document.querySelector('section[aria-label="Dependencies"] li[data-blocking]')!
      expect(row.textContent).toContain('A dependencyghost-st')
      expect(row.textContent).toContain('Upstream')
      expect(row.querySelector('[aria-label="Unknown status"]')).not.toBeNull()
    })
  })

  test('renders dependencies from their selected display state', async () => {
    const blocker = workStream({
      id: 'blocker-id',
      title: 'Blocking stream',
      status: 'active',
      derivedState: 'blocked',
    })
    const html = await renderWorkStreamDetailModal(
      workStream({ dependsOn: [blocker.id] }),
      [],
      undefined,
      [],
      [blocker]
    )

    expect(html).toContain('aria-label="Open dependency Blocking stream"')
    expect(html).toContain('aria-label="Blocked status"')
    expect(html).toContain('bg-status-attention-solid')
    expect(html).not.toContain('aria-label="Active status"')
    expect(html).toContain('>Blocking stream</span>')
    expect(html).toContain('>Blocked</span>')
  })

  /** The key facts line's time worked, carrying the shared definition as its tooltip. */
  const TIME_WORKED_45S = /title="Time worked: [^"]*">.*?45s(<!-- -->)? worked</

  test('headline elapsed shows agent runtime, not wall-clock', async () => {
    const oldCreated = new Date(now.getTime() - 60 * 60 * 1000)
    const ws = workStream({
      status: 'active',
      derivedState: 'in_progress',
      createdAt: oldCreated,
      updatedAt: oldCreated,
      runtime: { totalMs: 45_000, activeCount: 0, computedAt: oldCreated.toISOString() },
    })
    const html = await renderWorkStreamDetailModal(ws)
    expect(html).toMatch(TIME_WORKED_45S)
    expect(html).not.toContain('>1h<')
    expect(html).not.toContain('Waiting on you')
  })

  test('shows time worked and how long a person has been waited on', async () => {
    const opened = new Date(Date.now() - (7 * 24 + 2) * 60 * 60 * 1000)
    const ws = workStream({
      status: 'active',
      derivedState: 'in_review',
      openWaits: [workStreamWait({ openedAt: opened.toISOString() })],
      runtime: { totalMs: 45_000, activeCount: 0, workingCount: 0, computedAt: now.toISOString() },
    })
    const html = await renderClient(
      <PermissionsProvider usePermissions={viewerWith(['workstreams:respond'])}>
        <MemoryRouter>
          <QueryClientProvider client={createTestQueryClient()}>
            <WorkStreamDetailModal
              workStream={ws}
              squadMap={new Map([[squad.id, squad]])}
              agentMap={new Map()}
              onClose={() => undefined}
            />
          </QueryClientProvider>
        </MemoryRouter>
      </PermissionsProvider>
    )
    expect(html).toMatch(TIME_WORKED_45S)
    expect(html).toMatch(/Waiting on you(<!-- -->)? <time/)
    expect(html).toContain(`datetime="${opened.toISOString()}"`)
    expect(html).toMatch(/>7d<\/time>/)

    // Without permission to respond (this harness answers the permissions read as unavailable),
    // the field names the wait instead of claiming the viewer.
    const readOnly = await renderWorkStreamDetailModal(ws)
    expect(readOnly).toMatch(/Waiting on review(<!-- -->)? <time/)
    expect(readOnly).not.toContain('Waiting on you')
  })

  test('headline elapsed reads "Time worked" even for done work streams', async () => {
    const ws = workStream({
      status: 'done',
      runtime: { totalMs: 3_000, activeCount: 0, computedAt: now.toISOString() },
    })
    const html = await renderWorkStreamDetailModal(ws)
    expect(html).toMatch(/title="Time worked: [^"]*">.*?3s(<!-- -->)? worked</)
  })

  test('links assigned terminated agents resolved from agent detail cache', async () => {
    const terminatedEngineer: Agent = {
      ...engineer,
      id: 'terminated-agent-1',
      status: 'terminated',
      terminatedAt: now,
      metadata: { name: 'Cypress' },
    }

    const html = await renderWorkStreamDetailModal(
      workStream({ status: 'done', agentIds: [terminatedEngineer.id], assigneeAgentId: terminatedEngineer.id }),
      [],
      undefined,
      [terminatedEngineer]
    )

    expect(html).toContain('Cypress')
    expect(html).toContain('href="/squads/squad-1?agent=terminated-agent-1"')
    expect(html).not.toContain('>terminat</span>')
  })

  test('renders next steps from metadata in the detail modal', async () => {
    const html = await renderWorkStreamDetailModal(
      workStream({ metadata: { nextSteps: 'Open a follow-up work stream for rollout docs.' } })
    )

    expect(html).toContain('Next Steps')
    expect(html).toContain('Open a follow-up work stream for rollout docs.')
    expect(html).not.toContain('nextSteps')
  })

  test('renders completion mode, branch, and base branch in the detail metadata section', async () => {
    const html = await renderWorkStreamDetailModal(
      workStream({ completionMode: 'review-approval', branch: 'feat/x', baseBranch: 'feature/base' })
    )

    expect(html).toContain('Completion')
    expect(html).toContain('review-approval')
    expect(html).toContain('Branch')
    expect(html).toContain('feat/x')
    expect(html).toContain('Base Branch')
    expect(html).toContain('feature/base')
  })

  test('renders auto-merge completion mode with a readable label', async () => {
    const html = await renderWorkStreamDetailModal(workStream({ completionMode: 'auto-merge' }))

    expect(html).toContain('Completion')
    expect(html).toContain('Auto-merge')
  })

  test('a former mode name from an older server shows its current label', async () => {
    const html = await renderWorkStreamDetailModal(workStream({ completionMode: 'pr-auto-merge' as never }))
    expect(html).toContain('Auto-merge')
  })

  test('shows how a merge-mode stream merges beside its mode', async () => {
    const pr = await renderWorkStreamDetailModal(
      workStream({ completionMode: 'reviewed-merge', mergeMethod: 'pull-request' })
    )
    expect(pr).toContain('Reviewed merge')
    expect(pr).toContain('Pull request')
    expect(pr).not.toContain('Local merge')
    const local = await renderWorkStreamDetailModal(
      workStream({ completionMode: 'reviewed-merge', mergeMethod: 'local' })
    )
    expect(local).toContain('Reviewed merge')
    expect(local).toContain('Local merge')
    const other = await renderWorkStreamDetailModal(workStream({ completionMode: 'deliverable' }))
    expect(other).not.toContain('Pull request')
  })

  test('renders completion mode badge even when branch and base branch are unset', async () => {
    const html = await renderWorkStreamDetailModal(workStream())

    expect(html).toContain('Completion')
    expect(html).toContain('Reviewed merge')
    expect(html).not.toContain('Base Branch')
  })

  test('shows cache token categories when they contribute to the token total', async () => {
    const html = await renderWorkStreamDetailModal(workStream(), [], {
      tokens: { input: 18, output: 5700, cacheRead: 364082, cacheWrite: 0, total: 369800 },
      cost: 1.23,
      executions: { total: 2, completed: 2, failed: 0 },
      duration: { totalMs: 0, firstStartedAt: null, lastEndedAt: null },
      byAgent: {},
    })

    expect(html).toContain('Tokens:')
    expect(html).toContain('369.8K')
    expect(html).toContain('in: 18')
    expect(html).toContain('out: 5.7K')
    expect(html).toContain('cache read: 364.1K')
  })

  test('renders open waits with opened timestamps and a review round, plus closed review history', async () => {
    const openedAt = new Date('2026-01-05T09:30:00Z')
    const closedAt = new Date('2026-01-03T09:30:00Z')
    const html = await renderWorkStreamDetailModal(
      workStream({
        status: 'active',
        derivedState: 'in_review',
        reviewRounds: 1,
        openWaits: [
          workStreamWait({
            id: 'wait-open',
            type: 'review',
            message: 'Please check the diff',
            openedAt: openedAt.toISOString(),
          }),
        ],
        waitHistory: [
          workStreamWait({
            id: 'wait-closed',
            type: 'review',
            message: 'First pass',
            openedAt: closedAt.toISOString(),
            closedAt: closedAt.toISOString(),
            resolution: 'sent_back',
            resolutionNote: 'Needs more tests',
          }),
        ],
      })
    )

    // The respond panel is the single home for the review wait: message once,
    // round + timestamp carried by the panel header, and no redundant Open
    // Waits section when the panel consumed the only wait.
    expect(html.split('Please check the diff').length - 1).toBe(1)
    expect(html).not.toContain('Open Waits')
    expect(html).toContain(openedAt.toLocaleString())
    expect(html).toContain('Round 2')
    expect(html).toContain('Wait history')
    expect(html).toContain('Sent back')
    expect(html).toContain('Needs more tests')
    expect(html).toContain(closedAt.toLocaleString())
  })

  test('shows review and question waits once in their dedicated sections', async () => {
    const html = await renderWorkStreamDetailModal(
      workStream({
        status: 'active',
        derivedState: 'in_review',
        openWaits: [
          workStreamWait({
            id: 'wait-review',
            type: 'review',
            message: 'Panel-owned review message',
            openedAt: new Date('2026-01-05T09:30:00Z').toISOString(),
          }),
          workStreamWait({
            id: 'wait-question',
            type: 'question',
            message: 'Which region should we deploy to?',
            openedAt: new Date('2026-01-05T10:30:00Z').toISOString(),
          }),
        ],
      })
    )

    expect(html.split('Panel-owned review message').length - 1).toBe(1)
    expect(html).not.toContain('Open Waits')
    expect(html).toContain('Pending Questions')
    expect(html.split('Which region should we deploy to?').length - 1).toBe(1)
  })

  test('omits the review history section when no review round has closed yet', async () => {
    const html = await renderWorkStreamDetailModal(
      workStream({
        status: 'active',
        derivedState: 'in_review',
        reviewRounds: 0,
        openWaits: [workStreamWait({ id: 'wait-open', type: 'review', message: 'First look' })],
      })
    )

    // Panel consumed the only wait: message once, no redundant list.
    expect(html.split('First look').length - 1).toBe(1)
    expect(html).not.toContain('Open Waits')
    expect(html).not.toContain('Wait history')
  })

  test('surfaces a closed MANUAL wait in the audit history with its resolution note', async () => {
    // The gap this feature closes: a resolved manual wait used to be invisible
    // in the UI. It must now appear in the wait-history audit trail.
    const closedAt = new Date('2026-02-01T12:00:00Z')
    const html = await renderWorkStreamDetailModal(
      workStream({
        status: 'active',
        openWaits: [],
        waitHistory: [
          workStreamWait({
            id: 'wait-manual-closed',
            type: 'manual',
            message: 'need a decision',
            openedAt: closedAt.toISOString(),
            closedAt: closedAt.toISOString(),
            resolution: 'cleared',
            resolutionNote: 'use the compliant alternative',
          }),
        ],
      })
    )

    expect(html).toContain('Wait history')
    expect(html).toContain('Manual')
    expect(html).toContain('Cleared')
    expect(html).toContain('use the compliant alternative')
  })
})

describe('WorkStreamDetailModal respond flows', () => {
  function renderRespondModal(workStreamValue: WorkStream) {
    // staleTime: Infinity so the seeded caches below aren't immediately refetched on mount — a
    // refetch would hit the blanket fetch mock installed for the respond-mutation assertion and
    // clobber e.g. the squads list with its generic `{}` response.
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, refetchInterval: false } },
    })
    queryClient.setQueryData(queryKeys.workflows.run(workStreamValue.id), null)
    queryClient.setQueryData(queryKeys.auth.permissions(squad.id), { permissions: ['workstreams:update'] })
    queryClient.setQueryData(queryKeys.squads.list(), [squad])
    queryClient.setQueryData(queryKeys.squads.workStreamMetrics(workStreamValue.id), null)
    queryClient.setQueryData(queryKeys.workStreamSubscription.detail(workStreamValue.id), {
      subscribed: false,
      count: 0,
    })
    return { queryClient }
  }

  async function withMockedFetch<T>(
    dom: Awaited<ReturnType<typeof acquireDomHarness>>,
    stream: WorkStream,
    run: (fetchCalls: Array<{ url: string; method?: string; body?: string }>) => Promise<T>
  ): Promise<T> {
    const fetchCalls: Array<{ url: string; method?: string; body?: string }> = []
    const originalFetch = globalThis.fetch
    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls.push({ url: String(input), method: init?.method, body: init?.body as string | undefined })
      return new dom.window.Response(
        JSON.stringify(String(input).endsWith(`/api/workstreams/${stream.id}`) ? stream : {}),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }
      ) as unknown as Response
    }) as unknown as typeof fetch
    try {
      return await run(fetchCalls)
    } finally {
      globalThis.fetch = originalFetch
    }
  }

  test('a completing review wait requires explicit approval confirmation before responding', async () => {
    const ws = workStream({
      status: 'active',
      derivedState: 'in_review',
      openWaits: [
        workStreamWait({
          id: 'wait-review',
          type: 'review',
          message: 'Please review',
          completesOnApproval: true,
        }),
      ],
    })
    const { queryClient } = renderRespondModal(ws)
    const dom = await acquireDomHarness({ url: 'http://localhost/work-streams/ws-1', api })
    const rendered = dom.createRoot()
    try {
      await withMockedFetch(dom, ws, async (fetchCalls) => {
        await dom.act(async () =>
          rendered.root.render(
            <MemoryRouter>
              <QueryClientProvider client={queryClient}>
                <WorkStreamDetailModal
                  workStream={ws}
                  squadMap={new Map([[squad.id, squad]])}
                  agentMap={new Map()}
                  onClose={() => undefined}
                />
              </QueryClientProvider>
            </MemoryRouter>
          )
        )
        await dom.act(async () => Bun.sleep(10))

        expect(dom.window.document.body.textContent).toContain('Please review')
        const buttons = [...dom.window.document.querySelectorAll('button')]
        const approveButton = buttons.find((button) => button.textContent === 'Approve and complete')
        expect(approveButton).toBeDefined()

        await dom.act(async () => approveButton!.click())
        expect(
          fetchCalls.filter((call) => call.url.includes('/workstreams/ws-1/waits/wait-review/resolve'))
        ).toHaveLength(0)

        const firstDialog = dom.window.document.querySelector(
          '[role="dialog"][aria-label="Approve and complete work stream?"]'
        )
        expect(firstDialog?.textContent).toContain(
          'Approving completes this work stream even if its pull request has not merged'
        )
        const cancelButton = [...(firstDialog?.querySelectorAll('button') ?? [])].find(
          (button) => button.textContent === 'Cancel'
        )
        await dom.act(async () => cancelButton?.click())
        expect(
          fetchCalls.filter((call) => call.url.includes('/workstreams/ws-1/waits/wait-review/resolve'))
        ).toHaveLength(0)

        await dom.act(async () => approveButton!.click())
        const secondDialog = dom.window.document.querySelector(
          '[role="dialog"][aria-label="Approve and complete work stream?"]'
        )
        const confirmButton = [...(secondDialog?.querySelectorAll('button') ?? [])].find(
          (button) => button.textContent === 'Approve and complete'
        )
        await dom.act(async () => {
          confirmButton?.click()
          confirmButton?.click()
        })
        await dom.act(async () => Bun.sleep(10))

        const resolveCalls = fetchCalls.filter((call) =>
          call.url.includes('/workstreams/ws-1/waits/wait-review/resolve')
        )
        expect(resolveCalls).toHaveLength(1)
        expect(resolveCalls[0]!.method).toBe('POST')
        expect(JSON.parse(resolveCalls[0]!.body!)).toEqual({ resolution: 'approved' })
      })
    } finally {
      await dom.cleanup()
    }
  })

  test('a manual wait shows a free-text respond box wired to the typed wait resolve endpoint', async () => {
    const ws = workStream({
      status: 'active',
      derivedState: 'blocked',
      openWaits: [workStreamWait({ id: 'wait-manual', type: 'manual', message: 'Need SSH access to prod' })],
    })
    const { queryClient } = renderRespondModal(ws)
    const fetchCalls: Array<{ url: string; body?: string }> = []
    const dom = await acquireDomHarness({
      url: 'http://localhost/work-streams/ws-1',
      configureWindow(window) {
        Object.assign(window, {
          SyntaxError,
          fetch: mock(async (input: RequestInfo | URL, init?: RequestInit) => {
            fetchCalls.push({ url: String(input), body: init?.body as string | undefined })
            return new window.Response(JSON.stringify(String(input).endsWith(`/api/workstreams/${ws.id}`) ? ws : {}), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })
          }),
        })
      },
    })
    const { window } = dom
    const { root } = dom.createRoot()
    try {
      await dom.act(async () =>
        root.render(
          <MemoryRouter>
            <QueryClientProvider client={queryClient}>
              <WorkStreamDetailModal
                workStream={ws}
                squadMap={new Map([[squad.id, squad]])}
                agentMap={new Map()}
                onClose={() => undefined}
              />
            </QueryClientProvider>
          </MemoryRouter>
        )
      )
      expect(document.body.textContent).toContain('Need SSH access to prod')
      const respondButton = [...document.body.querySelectorAll('button')].find(
        (button) => button.textContent === 'Respond'
      )
      expect(respondButton).toBeDefined()
      await dom.act(async () => respondButton!.dispatchEvent(new window.MouseEvent('click', { bubbles: true })))
      const input = document.body.querySelector<HTMLTextAreaElement>('textarea[placeholder="Your response..."]')
      expect(input).not.toBeNull()
      expect(document.activeElement).toBe(input)
      const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set
      expect(nativeSetter).toBeDefined()
      await dom.act(async () => {
        nativeSetter!.call(input, 'Ship it')
        input!.dispatchEvent(
          new window.InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'Ship it' })
        )
      })
      const submitButton = [...document.body.querySelectorAll('button')].find(
        (button) => button.textContent === 'Submit'
      )
      expect(submitButton).toBeDefined()
      await dom.act(async () => submitButton!.dispatchEvent(new window.MouseEvent('click', { bubbles: true })))
      const resolveCall = fetchCalls.find((call) => call.url.includes('/workstreams/ws-1/waits/wait-manual/resolve'))
      expect(resolveCall).toBeDefined()
      expect(JSON.parse(resolveCall!.body!)).toEqual({ resolution: 'cleared', note: 'Ship it' })
    } finally {
      await queryClient.cancelQueries()
      await dom.act(async () => root.unmount())
      await dom.cleanup()
      queryClient.clear()
    }
  })
})

test.each([false, true])('list rows share primary and secondary delivery labels (feed=%s)', async (feedLayout) => {
  const { CODE_HOST_DELIVERY_PRESENTATION_CASES } = await import('@ficus/shared/test-fixtures/work-stream-presentation')
  const queryClient = createTestQueryClient()
  try {
    for (const row of CODE_HOST_DELIVERY_PRESENTATION_CASES) {
      const html = renderToStaticMarkup(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <WorkStreamList
              feedLayout={feedLayout}
              workStreams={[workStream(row.facts)]}
              squadMap={new Map([[squad.id, squad]])}
              agentMap={new Map()}
            />
          </MemoryRouter>
        </QueryClientProvider>
      )
      expect(html).toContain(row.label)
      if (row.secondaryLabel) {
        expect(html).toContain(`Delivery: ${row.secondaryLabel}`)
        if (feedLayout) expect(html).toContain('max-w-[50%] sm:max-w-none')
      }
    }
  } finally {
    queryClient.clear()
  }
})

describe('WorkStreamList live motion', () => {
  test('first load is still; a stream that arrives is highlighted and a changed status is emphasized', async () => {
    const dom = await acquireDomHarness({ url: 'http://localhost/feed', api })
    const rendered = dom.createRoot()
    const client = createTestQueryClient()
    const render = async (workStreams: WorkStream[], isLoading = false) => {
      await dom.act(async () =>
        rendered.root.render(
          <MemoryRouter initialEntries={['/feed']}>
            <QueryClientProvider client={client}>
              <WorkStreamList
                workStreams={workStreams}
                squadMap={new Map([[squad.id, squad]])}
                agentMap={new Map()}
                feedLayout
                hideFilters
                activeOnly
                isLoading={isLoading}
              />
            </QueryClientProvider>
          </MemoryRouter>
        )
      )
      await dom.act(() => afterAnimationFrames(dom.window))
    }
    const row = (id: string) => rendered.container.querySelector<HTMLElement>(`[data-live-row="${id}"]`)!
    const badge = (id: string) => row(id).querySelector<HTMLElement>('[data-live-emphasis]')!
    try {
      await render([], true)
      // The data arriving after the skeleton is the first load, not a live change.
      await render([workStream()])
      expect(row('ws-1').classList.contains('ficus-live-arrived')).toBe(false)
      expect(row('ws-1').getAttribute('data-live-status')).toBe('in_progress|')

      await render([workStream({ id: 'ws-2', number: 2, title: 'New stream' }), workStream()])
      expect(row('ws-2').classList.contains('ficus-live-arrived')).toBe(true)
      expect(row('ws-1').classList.contains('ficus-live-arrived')).toBe(false)
      expect(badge('ws-1').classList.contains('ficus-live-emphasis')).toBe(false)

      await render([
        workStream({ id: 'ws-2', number: 2, title: 'New stream' }),
        workStream({ derivedState: 'in_review' }),
      ])
      expect(badge('ws-1').classList.contains('ficus-live-emphasis')).toBe(true)
      expect(badge('ws-2').classList.contains('ficus-live-emphasis')).toBe(false)
    } finally {
      await dom.cleanup()
      client.clear()
    }
  })
})
