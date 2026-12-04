import { afterEach, describe, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, useLocation } from 'react-router'
import type { Squad, WorkStream } from '@ficus/shared'
import { apiUnavailable, type ApiRequest } from '../test/apiMock'
import { acquireDomHarness } from '../test/domHarness'
import { workStreamReads } from '../test/workStreamApi'
import { PermissionsProvider } from '../hooks/usePermissions'
import { WorkStreamListAll } from './WorkStreamListAll'

const now = new Date('2026-12-01T12:00:00Z')
const squad: Squad = {
  id: 'squad-1',
  name: 'Ficus',
  createdAt: now,
  updatedAt: now,
  lastMessageAt: null,
  terminatedAt: null,
} as Squad

// Thirty finished streams, newest first; the oldest finished a year ago, well past any time window.
const finished: WorkStream[] = Array.from({ length: 30 }, (_, index) => {
  const completedAt = new Date(now.getTime() - index * 12 * 86_400_000)
  return {
    id: `done-${index}`,
    squadId: squad.id,
    title: `Finished ${String(index).padStart(2, '0')}`,
    description: '',
    status: 'done',
    derivedState: 'done',
    assigneeAgentId: null,
    agentIds: [],
    dependsOn: [],
    handoffMessage: null,
    files: [],
    response: null,
    metadata: {},
    completionMode: 'reviewed-merge',
    createdAt: completedAt,
    updatedAt: completedAt,
    completedAt,
  } as unknown as WorkStream
})

// A read-only viewer, so rows render without waiting on a permissions read.
const readOnlyViewer = () => ({
  permissions: ['workstreams:read'],
  identity: { type: 'user' as const, userId: 'user-1' },
  can: (permission: string) => permission === 'workstreams:read',
  isLoading: false,
  isError: false,
})

type DoneRequest = { statuses: string; limit: number; cursor: string | null; params: URLSearchParams }

let dom: Awaited<ReturnType<typeof acquireDomHarness>> | undefined
let client: QueryClient | undefined
const previousObserver = Object.getOwnPropertyDescriptor(globalThis, 'IntersectionObserver')
let observerCallbacks: IntersectionObserverCallback[] = []

afterEach(async () => {
  await dom?.cleanup()
  dom = undefined
  client?.clear()
  client = undefined
  observerCallbacks = []
  if (previousObserver) Object.defineProperty(globalThis, 'IntersectionObserver', previousObserver)
  else Reflect.deleteProperty(globalThis, 'IntersectionObserver')
})

/** Answers the Feed's finished-work pages from `finished` by keyset cursor, recording each request. */
async function renderFeed(initialEntry: string, { holdFirstPage = false } = {}) {
  const requests: DoneRequest[] = []
  let releaseFirstPage: () => void = () => {}
  const firstPageHeld = new Promise<void>((resolve) => {
    releaseFirstPage = resolve
  })
  dom = await acquireDomHarness({
    url: `http://localhost${initialEntry}`,
    api: {
      ...workStreamReads,
      '/api/agents/:id': apiUnavailable,
      '/api/squads': [squad],
      '/api/agents': [],
      '/api/workstreams': async ({ url }: ApiRequest) => {
        const params = url.searchParams
        // The active list the Feed shows above is not paged.
        if (!params.has('limit')) return []
        const limit = Number(params.get('limit'))
        const cursor = params.get('cursor')
        requests.push({ statuses: params.get('statuses') ?? '', limit, cursor, params })
        if (holdFirstPage && !cursor) await firstPageHeld
        const start = cursor ? Number(cursor) : 0
        const items = finished.slice(start, start + limit)
        const hasMore = start + limit < finished.length
        return { items, hasMore, nextCursor: hasMore ? String(start + limit) : null, totalCount: finished.length }
      },
    },
  })
  Object.defineProperty(globalThis, 'IntersectionObserver', {
    configurable: true,
    value: class {
      constructor(callback: IntersectionObserverCallback) {
        observerCallbacks.push(callback)
      }
      observe() {}
      disconnect() {}
    },
  })
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const rendered = dom.createRoot()
  function CurrentRoute() {
    const location = useLocation()
    return <output data-testid="current-route">{location.search}</output>
  }
  await dom.act(async () =>
    rendered.root.render(
      <MemoryRouter initialEntries={[initialEntry]}>
        <QueryClientProvider client={client!}>
          <PermissionsProvider usePermissions={readOnlyViewer}>
            <WorkStreamListAll />
            <CurrentRoute />
          </PermissionsProvider>
        </QueryClientProvider>
      </MemoryRouter>
    )
  )
  const settle = () => dom!.act(async () => Bun.sleep(10))
  const container = rendered.container
  return {
    requests,
    container,
    settle,
    releaseFirstPage: async () => {
      releaseFirstPage()
      await settle()
    },
    rowTitles: () =>
      [...container.querySelectorAll('[data-testid="work-stream-row"]')].map(
        (row) => finished.find((ws) => row.textContent?.includes(ws.title))?.id ?? '?'
      ),
    seeAll: () => [...container.querySelectorAll('button')].find((button) => button.textContent === 'See all →'),
    route: () => container.querySelector('[data-testid="current-route"]')!.textContent,
  }
}

describe('WorkStreamListAll recently completed', () => {
  test('shows "Latest 10" before the rows load, then the 10 newest finished streams at any age', async () => {
    const feed = await renderFeed('/feed?collapsed=0', { holdFirstPage: true })
    // The label is known before the request answers, so it never pops in.
    expect(feed.container.textContent).toContain('Recently completed')
    expect(feed.container.textContent).toContain('Latest 10')
    expect(feed.container.textContent).not.toContain('Past 7 days')
    expect(feed.rowTitles()).toEqual([])

    await feed.releaseFirstPage()
    expect(feed.rowTitles()).toEqual(finished.slice(0, 10).map((ws) => ws.id))
    expect(feed.container.textContent).toContain('Latest 10')
    expect(feed.requests).toHaveLength(1)
    const [request] = feed.requests
    expect(request!.statuses).toBe('done')
    expect(request!.limit).toBe(10)
    expect(request!.params.has('completedAfter')).toBe(false)
    expect(request!.params.get('omitDescription')).toBe('true')
    // Collapsed never asks for more, even with the sentinel's observer firing.
    expect(feed.container.querySelector('[data-testid="done-load-more-sentinel"]')).toBeNull()
    expect(feed.seeAll()).toBeTruthy()
  })

  test('"See all" expands in place with infinite scroll and leaves the status filter alone', async () => {
    const feed = await renderFeed('/feed?collapsed=0&squad=squad-1')
    await feed.settle()
    const collapsedRows = feed.container.querySelectorAll('[data-testid="work-stream-row"]')
    expect(collapsedRows).toHaveLength(10)
    expect(feed.requests[0]!.params.get('squadId')).toBe('squad-1')

    await dom!.act(async () => feed.seeAll()!.click())
    await feed.settle()
    expect(feed.route()).toBe('?collapsed=0&squad=squad-1')
    expect(feed.seeAll()).toBeUndefined()
    // The same ten row elements stay where they were; nothing reloads before the next page.
    const expandedRows = feed.container.querySelectorAll('[data-testid="work-stream-row"]')
    expect([...expandedRows].slice(0, 10)).toEqual([...collapsedRows])
    expect(feed.requests).toHaveLength(1)
    // The expanded header counts everything, as Completed work does.
    expect(feed.container.textContent).not.toContain('Latest 10')
    expect(feed.container.textContent).toContain('Recently completed')
    expect(feed.container.textContent).toContain(String(finished.length))

    const sentinel = feed.container.querySelector('[data-testid="done-load-more-sentinel"]')
    expect(sentinel).toBeTruthy()
    await dom!.act(async () =>
      observerCallbacks.at(-1)!(
        [{ target: sentinel!, isIntersecting: true } as unknown as IntersectionObserverEntry],
        {} as IntersectionObserver
      )
    )
    await feed.settle()
    expect(feed.requests.map(({ limit, cursor }) => ({ limit, cursor }))).toEqual([
      { limit: 10, cursor: null },
      { limit: 50, cursor: '10' },
    ])
    expect(feed.rowTitles()).toEqual(finished.map((ws) => ws.id))
    expect(feed.container.querySelector('[data-testid="done-load-more-sentinel"]')).toBeNull()
  })

  test('a reload starts collapsed again', async () => {
    const first = await renderFeed('/feed?collapsed=0')
    await first.settle()
    await dom!.act(async () => first.seeAll()!.click())
    expect(first.seeAll()).toBeUndefined()
    await dom!.cleanup()
    dom = undefined

    const reloaded = await renderFeed('/feed?collapsed=0')
    await reloaded.settle()
    expect(reloaded.rowTitles()).toHaveLength(10)
    expect(reloaded.container.textContent).toContain('Latest 10')
    expect(reloaded.seeAll()).toBeTruthy()
  })

  test('corrects the label to the real count when fewer than 10 have finished', async () => {
    const all = finished.splice(3)
    try {
      const feed = await renderFeed('/feed?collapsed=0')
      expect(feed.container.textContent).toContain('Latest 10')
      await feed.settle()
      expect(feed.rowTitles()).toHaveLength(3)
      expect(feed.container.textContent).toContain('Latest 3')
      expect(feed.container.textContent).not.toContain('Latest 10')
      // Nothing more to show, so there is nothing to expand.
      expect(feed.seeAll()).toBeUndefined()
    } finally {
      finished.push(...all)
    }
  })

  test('the done and canceled filters keep the Completed work list', async () => {
    const feed = await renderFeed('/feed?collapsed=0&status=done,canceled')
    await feed.settle()
    expect(feed.container.textContent).toContain('Completed work')
    expect(feed.container.textContent).not.toContain('Latest')
    expect(feed.seeAll()).toBeUndefined()
    expect(feed.requests[0]).toMatchObject({ statuses: 'done,canceled', limit: 50, cursor: null })
    expect(feed.requests[0]!.params.has('omitDescription')).toBe(false)
    expect(feed.rowTitles()).toHaveLength(30)
  })
})
