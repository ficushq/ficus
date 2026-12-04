import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent } from '@testing-library/dom'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router'
import type { Squad, WorkStream } from '@ficus/shared'
import { acquireDomHarness } from '../test/domHarness'
import { githubFeedbackQueryKeys, queryKeys } from '../queryKeys'
import {
  SQUAD,
  fakeModerationApi,
  item,
  moderationFetch,
  type FakeModerationApi,
} from '../test/fixtures/githubFeedbackServer'
import { SquadDetailPage } from './SquadDetailPage'
import { WS_DONE_STATUSES, workStreamStatusesKey } from '../api/squads'

const now = new Date('2026-01-01T00:00:00Z')
const squad: Squad = {
  id: SQUAD,
  name: 'Moderated Squad',
  purpose: 'Review GitHub events',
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
const workStream: WorkStream = {
  id: 'ws-1',
  squadId: SQUAD,
  title: 'Active work',
  description: '',
  status: 'active',
  derivedState: 'in_progress',
  assigneeAgentId: null,
  ownerAgentId: null,
  agentIds: [],
  dependsOn: [],
  handoffMessage: null,
  files: [],
  response: null,
  metadata: {},
  completionMode: 'reviewed-merge',
  createdAt: now,
  updatedAt: now,
}

const dependencies = {
  useWebSocket: () => ({ subscribe: mock(() => mock(() => undefined)) }),
  SandboxStatusIndicator: () => null,
  SquadAgentThreads: () => <div>Agent threads fixture</div>,
  homeTabDependencies: {
    WorkStreamList: () => <div>Home work fixture</div>,
    SquadAgentThreads: () => <div>Agent threads fixture</div>,
  },
}

let dom: Awaited<ReturnType<typeof acquireDomHarness>>
let client: QueryClient
let api: FakeModerationApi
let oldFetch: typeof fetch

beforeEach(async () => {
  dom = await acquireDomHarness({
    url: 'http://localhost/',
    windowOptions: { innerWidth: 1280, innerHeight: 900 },
    configureWindow(window) {
      window.matchMedia = (() => ({
        matches: true,
        media: '',
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      })) as unknown as typeof window.matchMedia
      window.requestAnimationFrame = (callback: FrameRequestCallback) => window.setTimeout(callback, 0)
      window.cancelAnimationFrame = (id: number) => window.clearTimeout(id)
      window.ResizeObserver = class {
        observe() {}
        disconnect() {}
        unobserve() {}
      } as unknown as typeof window.ResizeObserver
    },
  })
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, refetchInterval: false } },
  })
  client.setQueryData(queryKeys.squads.list(), [squad])
  client.setQueryData(queryKeys.squads.detail(SQUAD), squad)
  client.setQueryData(queryKeys.squads.basic(SQUAD), squad)
  client.setQueryData(queryKeys.squads.agentsWithRecent(SQUAD), { agents: [], recentlyTerminated: [] })
  client.setQueryData(queryKeys.squads.agents(SQUAD), [])
  client.setQueryData(queryKeys.squads.workStreams(SQUAD), [])
  client.setQueryData(queryKeys.squads.activeWorkStreams(SQUAD), [workStream])
  client.setQueryData(queryKeys.squads.doneWorkStreamsInfinite(SQUAD, workStreamStatusesKey(WS_DONE_STATUSES)), {
    pages: [{ items: [], totalCount: 0, hasMore: false, nextCursor: null }],
    pageParams: [undefined],
  })
  client.setQueryData(queryKeys.auth.permissions(SQUAD), {
    permissions: ['squads:read', 'squads:update'],
    identity: { type: 'user', userId: 'user-1' },
  })
  api = fakeModerationApi({ pending: [item(1), item(2)] })
  // Everything else on the page resolves to an empty payload; moderation is the system under test.
  api.other = (_method, path) => (path.startsWith('/api/') ? Response.json([]) : undefined)
  oldFetch = globalThis.fetch
  globalThis.fetch = moderationFetch(api)
})
afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 20))
  await client.cancelQueries()
  globalThis.fetch = oldFetch
  await dom.cleanup()
  client.clear()
})

function Navigator() {
  const navigate = useNavigate()
  return (
    <button
      hidden
      data-testid="go-settings"
      onClick={() => navigate(`/squads/${SQUAD}/settings?section=integrations`)}
    />
  )
}

/**
 * Runs `action` in an act scope, then keeps flushing in act scopes until every fetch and mutation it
 * started (and any follow-up fetch a commit's effects start) has finished and React has committed
 * the results. No response lands between scopes, so callers assert synchronously instead of polling
 * with `waitFor`, whose outcome depended on real timers racing unwrapped query updates.
 */
async function settle(action: () => unknown = () => undefined) {
  await dom.act(async () => {
    await action()
  })
  let idlePasses = 0
  for (let pass = 0; idlePasses < 2; pass++) {
    if (pass === 50)
      throw new Error(`queries never settled: ${client.isFetching()} fetching, ${client.isMutating()} mutating`)
    // react-query batches observer notifications onto a zero-delay timer; drain them in this scope.
    await dom.act(() => new Promise<void>((resolve) => notifyManager.schedule(resolve)))
    idlePasses = client.isFetching() === 0 && client.isMutating() === 0 ? idlePasses + 1 : 0
  }
}

async function renderPage(path = `/squads/${SQUAD}`) {
  const { root } = dom.createRoot()
  await settle(() =>
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <QueryClientProvider client={client}>
          <Navigator />
          <Routes>
            <Route path="/squads/:squadId/:tab?" element={<SquadDetailPage dependencies={dependencies} />} />
          </Routes>
        </QueryClientProvider>
      </MemoryRouter>
    )
  )
}

const region = () => document.querySelector('section[aria-label="Pending GitHub events"]')
const dialogs = () => document.querySelectorAll('[role="dialog"][aria-label="Review GitHub events"]')
const buttonNamed = (text: string, scope: ParentNode = document) => {
  const found = [...scope.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === text || b.getAttribute('aria-label') === text
  )
  if (!found) throw new Error(`no "${text}" button in: ${document.body.textContent?.slice(0, 400)}`)
  return found as HTMLButtonElement
}
const click = (element: HTMLElement) => settle(() => fireEvent.click(element))
const tab = (label: string) =>
  [...document.querySelectorAll('[role="tab"]')].find((b) => b.textContent === label) as HTMLElement

function touchEvent(window: Awaited<ReturnType<typeof acquireDomHarness>>['window'], type: string, clientY: number) {
  const event = new window.Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : [{ clientY }] })
  Object.defineProperty(event, 'changedTouches', { value: [{ clientY }] })
  return event
}

/** Simulates the native pull-down-to-refresh gesture that drives `onRefresh` on mobile. */
const pullToRefresh = (testid: string) => {
  const target = document.querySelector(`[data-testid="${testid}"]`) as HTMLElement
  return settle(() => {
    target.dispatchEvent(touchEvent(dom.window, 'touchstart', 10))
    target.dispatchEvent(touchEvent(dom.window, 'touchmove', 95))
    target.dispatchEvent(touchEvent(dom.window, 'touchend', 95))
  })
}
const invalidateModeration = () =>
  settle(() => client.invalidateQueries({ queryKey: githubFeedbackQueryKeys.squad(SQUAD) }))

test('Home and Work both surface pending events and open ONE shared modal that keeps selections', async () => {
  await renderPage()
  expect(region()?.textContent).toContain('2')
  await click(buttonNamed('Review', region()!))
  expect(dialogs()[0]?.textContent).toContain('@outsider1')
  expect(dialogs()).toHaveLength(1)
  const checkbox = () => dialogs()[0]!.querySelector('input[type="checkbox"][data-revision-id]') as HTMLInputElement
  await click(checkbox())
  expect(dialogs()[0]!.textContent).toContain('1 selected')
  await click(buttonNamed('Close', dialogs()[0]!))

  await click(tab('Work'))
  expect(region()?.textContent).toContain('2')
  await click(buttonNamed('Review', region()!))
  expect(dialogs()[0]?.textContent).toContain('1 selected')
  expect(dialogs()).toHaveLength(1)

  // Decide; the content-free refresh then confirms zero and BOTH surfaces hide the section.
  await click(buttonNamed('Deny', dialogs()[0]!))
  expect(api.requests.some((r) => r.path === '/decisions')).toBe(true)
  api.pending = []
  await invalidateModeration()
  await click(buttonNamed('Close', dialogs()[0]!))
  expect(region()).toBeNull()
  await click(tab('Home'))
  expect(document.body.textContent).toContain('Start with a conversation')
  expect(region()).toBeNull()
})

test('an incoming event makes the hidden section appear without reloading the page', async () => {
  api.pending = []
  await renderPage(`/squads/${SQUAD}/work`)
  expect(api.requests.some((r) => r.path === '/summary')).toBe(true)
  expect(region()).toBeNull()
  api.pending = [item(7)]
  await invalidateModeration()
  expect(region()?.textContent).toContain('1')
})

test('squad settings open the same modal instance through the page provider', async () => {
  await renderPage()
  expect(region()).not.toBeNull()
  await click(document.querySelector('[data-testid="go-settings"]') as HTMLElement)
  expect(document.body.textContent).toContain('GitHub feedback review')
  await click(buttonNamed('Review events'))
  expect(dialogs()[0]?.textContent).toContain('@outsider1')
  expect(dialogs()).toHaveLength(1)
})

test('pulling to refresh on Home catches up the pending GitHub count', async () => {
  // Pull-to-refresh on Home also re-fetches squad detail and agents (unrelated to this fix); give
  // those calls real shapes so the page doesn't choke on the fixture's blanket `[]`.
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input))
    if (url.pathname === `/api/squads/${SQUAD}`) return Response.json(squad)
    if (url.pathname === `/api/squads/${SQUAD}/agents`)
      return Response.json({ agents: [], recentlyTerminated: [], recentlyTerminatedHasMore: false })
    return originalFetch(input, init)
  }) as typeof fetch
  try {
    await renderPage()
    expect(region()?.textContent).toContain('2')
    // A third event lands server-side without the websocket topic firing (e.g. missed/offline).
    api.pending = [item(1), item(2), item(3)]
    await pullToRefresh('squad-home-pull-to-refresh')
    expect(region()?.textContent).toContain('3')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('pulling to refresh on Work catches up the pending GitHub count', async () => {
  // Pull-to-refresh on Work also re-fetches the work-stream lists (unrelated to this fix); give
  // those two calls real shapes so WorkStreamList doesn't choke on the fixture's blanket `[]`.
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input))
    if (url.pathname === '/api/workstreams')
      return url.searchParams.has('limit')
        ? Response.json({ items: [], totalCount: 0, hasMore: false, nextCursor: null })
        : Response.json([])
    return originalFetch(input, init)
  }) as typeof fetch
  try {
    await renderPage(`/squads/${SQUAD}/work`)
    expect(region()?.textContent).toContain('2')
    api.pending = [item(1), item(2), item(3)]
    await pullToRefresh('squad-work-pull-to-refresh')
    expect(region()?.textContent).toContain('3')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('users the server refuses see no moderation surface and no counts', async () => {
  api.other = (_method, path) =>
    path === '/summary'
      ? Response.json({ code: 'squad_read_required' }, { status: 403 })
      : path.startsWith('/api/')
        ? Response.json([])
        : undefined
  await renderPage()
  expect(api.requests.some((r) => r.path === '/summary')).toBe(true)
  expect(region()).toBeNull()
  expect(dialogs()).toHaveLength(0)
})
