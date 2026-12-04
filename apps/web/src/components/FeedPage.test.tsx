import { acquireDomHarness } from '../test/domHarness'
import { afterEach, describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ReactNode } from 'react'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import type { PendingAction } from '@ficus/shared'
import { queryKeys } from '../queryKeys'
import { MemoryRouter } from 'react-router'

let domHarness: Awaited<ReturnType<typeof acquireDomHarness>> | undefined

let pendingActions: PendingAction[] = []
let actionsLoading = false
let actionsError = false
let actionsFetching = false
let squadFilters: string[] = []
let focusedActionId: string | undefined
let invalidatedQueries: unknown[] = []
let finishInvalidations: Array<() => void> = []
let currentQueryClient: ReturnType<typeof createTrackingQueryClient> | null = null

import { ReactQueryHooksProvider } from '../reactQueryHooks'

const reactQueryOverrides = {
  useQueryClient: () => currentQueryClient,
  useInfiniteQuery: () => ({ data: undefined, isLoading: false, isFetchingNextPage: false, hasNextPage: false }),
  useQuery: (options: { queryKey?: readonly unknown[] }) => {
    const key = options.queryKey ?? []
    const cachedData = currentQueryClient?.getQueryData(key)
    if (cachedData !== undefined) return { data: cachedData, isLoading: false, isError: false }
    if (key[0] === 'auth' && key[1] === 'permissions') return { data: undefined, isLoading: true, isError: false }
    return { data: undefined, isLoading: false, isError: false }
  },
}

import { FeedPage } from './FeedPage'
import { pendingActionsPresentation } from '../hooks/usePendingActions'

const dependencies = {
  FeedVisitSummary: () => null,
  usePendingActions: () => ({
    data: pendingActions,
    isLoading: actionsLoading,
    isError: actionsError,
    isFetching: actionsFetching,
    error: actionsError ? new Error('Needs attention unavailable') : null,
    refetch: () => Promise.resolve(),
  }),
  useSquadFilters: () => squadFilters,
  useFocusedActionId: () => focusedActionId,
  WorkStreamListAll: () => <div data-test-slot="feed">Work stream fixture</div>,
  ActionCenterContent: ({
    actions,
    isLoading,
    showSectionCounts,
    liveMotionArrived,
    focusActionId,
  }: {
    actions: PendingAction[]
    isLoading: boolean
    showSectionCounts?: boolean
    liveMotionArrived?: boolean
    focusActionId?: string
  }) => (
    <div
      data-test-slot="actions"
      data-show-section-counts={String(showSectionCounts)}
      data-live-arrived={String(liveMotionArrived)}
      data-focus={focusActionId ?? ''}
    >
      {isLoading ? 'Loading actions' : null}
      {actions.map((action) => (
        <div key={action.id}>{action.id}</div>
      ))}
    </div>
  ),
}

function createTrackingQueryClient() {
  const data = new Map<string, unknown>()
  return {
    setQueryData(key: readonly unknown[], value: unknown) {
      data.set(JSON.stringify(key), value)
    },
    getQueryData(key: readonly unknown[]) {
      return data.get(JSON.stringify(key))
    },
    invalidateQueries(options: unknown) {
      invalidatedQueries.push(options)
      return new Promise<void>((resolve) => finishInvalidations.push(resolve))
    },
  }
}

function withQueryClient(children: ReactNode) {
  currentQueryClient = createTrackingQueryClient()
  return children
}

async function installDom() {
  return (domHarness = await acquireDomHarness({ url: 'http://localhost/feed' }))
}

function touchEvent(window: Awaited<ReturnType<typeof acquireDomHarness>>['window'], type: string, clientY: number) {
  const event = new window.Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'touches', {
    value: type === 'touchend' ? [] : [{ clientY }],
  })
  Object.defineProperty(event, 'changedTouches', {
    value: [{ clientY }],
  })
  return event
}

async function renderFeedPageWithEffects() {
  const dom = await installDom()
  const { window } = dom
  const { root } = domHarness!.createRoot()

  await domHarness!.act(async () => {
    root.render(
      <ReactQueryHooksProvider hooks={reactQueryOverrides}>
        {withQueryClient(<FeedPage dependencies={dependencies} />)}
      </ReactQueryHooksProvider>
    )
  })
  await domHarness!.act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

  return { window, root }
}

function renderFeedPage() {
  return renderToStaticMarkup(
    <ReactQueryHooksProvider hooks={reactQueryOverrides}>
      {withQueryClient(<FeedPage dependencies={dependencies} />)}
    </ReactQueryHooksProvider>
  )
}

function action(overrides: Partial<PendingAction> = {}): PendingAction {
  return {
    id: 'action-1',
    type: 'workstream-review',
    priority: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    canRespond: true,
    data: {
      workStreamId: 'ws-1',
      workStreamTitle: 'Review mobile behavior',
      squadId: 'squad-1',
      squadName: 'Ficus',
      assigneeAgentId: null,
      assigneeName: null,
      completionMode: 'reviewed-merge',
      prompt: 'Please review',
    },
    ...overrides,
  }
}

describe('pendingActionsPresentation', () => {
  test('uses loading only before a pending-actions result resolves', () => {
    expect(pendingActionsPresentation({ data: undefined, isLoading: true, isFetching: true, isError: false })).toEqual({
      actions: [],
      count: null,
      status: 'loading',
    })
  })

  test('keeps cached empty data ready during a background refetch', () => {
    expect(pendingActionsPresentation({ data: [], isLoading: false, isFetching: true, isError: false })).toEqual({
      actions: [],
      count: 0,
      status: 'ready',
    })
  })

  test('keeps errors unavailable rather than presenting cached data as ready', () => {
    expect(pendingActionsPresentation({ data: [], isError: true })).toEqual({
      actions: [],
      count: null,
      status: 'error',
    })
  })
})

describe('FeedPage', () => {
  afterEach(() => {
    pendingActions = []
    actionsLoading = false
    actionsError = false
    actionsFetching = false
    squadFilters = []
    focusedActionId = undefined
    invalidatedQueries = []
    finishInvalidations = []
  })

  test('keeps work stream actions in Needs you before the work stream feed', () => {
    pendingActions = [action({ id: 'review-action' })]

    const html = renderFeedPage()

    expect(html.indexOf('data-test-slot="actions"')).toBeLessThan(html.indexOf('data-test-slot="feed"'))
    expect(html.indexOf('review-action')).toBeLessThan(html.indexOf('Work stream fixture'))
  })

  test('renders needs you expanded by default with pending action count', () => {
    pendingActions = [action(), action({ id: 'action-2' })]
    actionsLoading = false

    const html = renderFeedPage()

    expect(html).toContain('<details')
    expect(html).toContain('<details open')
    expect(html).toContain('Needs you')
    expect(html).toContain('2 pending')
    expect(html).not.toContain('aria-label=')
  })

  test('pads the Needs you header inside its highlight in both states', () => {
    // The hover and focus highlight is the header box itself, so without inline padding the
    // chevron sits on its edge. The caught-up button shares the padding to keep the titles aligned.
    const headerTag = (html: string, tag: string) => {
      const start = html.lastIndexOf(`<${tag}`, html.indexOf('Needs you'))
      return html.slice(start, html.indexOf('>', start) + 1)
    }
    // From sm up the padding is 12px. Below sm the header hangs its chevron into the page padding, like the
    // other collapsible Feed sections, and keeps 4px of padding inside the highlight.
    const expectPadded = (tag: string) => {
      const classes = (/class="([^"]*)"/.exec(tag)?.[1] ?? '').split(/\s+/)
      for (const token of ['-ml-3', 'pl-1', 'pr-3', 'sm:ml-0', 'sm:pl-3']) expect(classes).toContain(token)
    }
    pendingActions = [action()]
    expectPadded(headerTag(renderFeedPage(), 'summary'))

    pendingActions = []
    const caughtUp = headerTag(renderFeedPage(), 'button')
    expect(caughtUp).toContain('disabled')
    expectPadded(caughtUp)
  })

  test('shows the Needs you loading state before the initial result resolves', () => {
    actionsLoading = true
    actionsFetching = true

    const html = renderFeedPage()

    expect(html).toContain('Needs you')
    expect(html).toContain('Loading')
  })

  test('keeps a cached empty layout stable while a real background query is in flight', async () => {
    const queryKey = ['test', 'pending-actions', 'background-refetch'] as const
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    queryClient.setQueryData(queryKey, [] as PendingAction[])
    let finishFetch!: (actions: PendingAction[]) => void
    const useRefreshingPendingActions = () =>
      useQuery({
        queryKey,
        queryFn: () => new Promise<PendingAction[]>((resolve) => (finishFetch = resolve)),
      })
    const dom = await installDom()
    const { root } = dom.createRoot()

    await dom.act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <FeedPage dependencies={{ ...dependencies, usePendingActions: useRefreshingPendingActions }} />
        </QueryClientProvider>
      )
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    const activeFetches = queryClient.isFetching({ queryKey })
    const bodyText = dom.window.document.body.textContent

    await dom.act(async () => {
      finishFetch([])
      await Promise.resolve()
      root.unmount()
    })

    expect(activeFetches).toBe(1)
    expect(bodyText).toContain('Needs you')
    expect(bodyText).toContain('You’re all caught up')
    expect(bodyText).toContain('Work stream fixture')
  })

  test('retains a nonempty count during a background refetch', () => {
    pendingActions = [action()]
    actionsFetching = true

    const html = renderFeedPage()

    expect(html).toContain('1 pending')
    expect(html).not.toContain('Loading')
  })

  test('keeps the Needs you disclosure visible when its query fails', () => {
    actionsError = true

    const html = renderFeedPage()

    expect(html).toContain('<details')
    expect(html).toContain('Unavailable')
    expect(html).not.toContain('0 pending')
  })

  test('keeps action center content free of a redundant divider', () => {
    pendingActions = [action()]
    actionsLoading = false

    const html = renderFeedPage()

    expect(html).not.toContain('border-t border-th-border')
    expect(html).not.toContain('border-t border-border')
  })

  test('uses the shared brand pull-to-refresh container', () => {
    const html = renderFeedPage()

    expect(html).toContain('data-testid="feed-pull-to-refresh"')
    expect(html).toContain('data-testid="pull-to-refresh-indicator"')
    expect(html).toContain('var(--brand-gradient-to)')
  })

  test('does not force the pull-to-refresh root to full height so app shell bottom padding remains visible', () => {
    const html = renderFeedPage()

    const feedContainer = html.match(/<div[^>]*data-testid="feed-pull-to-refresh"[^>]*>/)?.[0]
    expect(feedContainer).toBeDefined()
    expect(feedContainer).not.toContain('h-full')
  })

  test('renders action center content for pending actions', () => {
    pendingActions = [action()]
    actionsLoading = false

    const html = renderFeedPage()

    expect(html).toContain('<details')
    expect(html).toContain('action-1')
  })

  test('hides Needs you subheading counts while keeping the header pending count', () => {
    pendingActions = [action(), action({ id: 'action-2' })]
    actionsLoading = false

    const html = renderFeedPage()

    expect(html).toContain('2 pending')
    expect(html).toContain('data-show-section-counts="false"')
  })

  test('limits Needs you and its count to the selected squads', () => {
    pendingActions = [
      action({ id: 'ficus-review', squadId: 'squad-1', squadName: 'Ficus' }),
      action({
        id: 'source-review',
        squadId: 'squad-2',
        squadName: 'Source',
        data: { ...action().data, squadId: 'squad-2', squadName: 'Source' } as PendingAction['data'],
      }),
    ]

    squadFilters = ['squad-1']
    const filtered = renderFeedPage()
    expect(filtered).toContain('1 pending')
    expect(filtered).toContain('ficus-review')
    expect(filtered).not.toContain('source-review')

    squadFilters = ['squad-1', 'squad-2']
    expect(renderFeedPage()).toContain('2 pending')

    squadFilters = []
    const all = renderFeedPage()
    expect(all).toContain('2 pending')
    expect(all).toContain('source-review')
  })

  test('says nothing is pending in the selected squads rather than caught up when the filter hides every item', () => {
    pendingActions = [action({ id: 'source-review', squadId: 'squad-2' })]
    squadFilters = ['squad-1']

    const html = renderFeedPage()

    expect(html).toContain('Nothing pending in the selected squads')
    expect(html).not.toContain('You’re all caught up')
    expect(html).not.toContain('source-review')
  })

  test('reads the squad filter from the URL shared with the work stream Filters menu', () => {
    pendingActions = [
      action({ id: 'ficus-review', squadId: 'squad-1' }),
      action({ id: 'source-review', squadId: 'squad-2' }),
    ]
    const visitSquads: Array<readonly string[] | undefined> = []
    const { useSquadFilters: _stub, ...urlDependencies } = dependencies
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/feed?squad=squad-2']}>
        <ReactQueryHooksProvider hooks={reactQueryOverrides}>
          {withQueryClient(
            <FeedPage
              dependencies={{
                ...urlDependencies,
                FeedVisitSummary: (props) => {
                  visitSquads.push(props.squadIds)
                  expect(props).not.toHaveProperty('actions')
                  expect(props).not.toHaveProperty('ready')
                  return null
                },
              }}
            />
          )}
        </ReactQueryHooksProvider>
      </MemoryRouter>
    )

    expect(html).toContain('1 pending')
    expect(html).toContain('source-review')
    expect(html).not.toContain('ficus-review')
    // Updates share the squad filter, but never receive actions or depend on their loading state.
    expect(visitSquads).toEqual([['squad-2']])
  })

  test('focuses the Needs-you item a link opened', () => {
    pendingActions = [action({ id: 'action-1' }), action({ id: 'action-2' })]
    focusedActionId = 'action-2'

    const html = renderFeedPage()

    expect(html).toContain('data-focus="action-2"')
    expect(html).toContain('2 pending')
  })

  test('shows a focused item the squad filter would hide, and keeps the filter for the rest', () => {
    pendingActions = [
      action({ id: 'ficus-review', squadId: 'squad-1' }),
      action({ id: 'source-review', squadId: 'squad-2' }),
      action({ id: 'other-source-review', squadId: 'squad-2' }),
    ]
    squadFilters = ['squad-1']
    focusedActionId = 'source-review'

    const html = renderFeedPage()

    expect(html).toContain('data-focus="source-review"')
    expect(html).toContain('2 pending')
    // In its usual place, after the squad-1 item it was listed after.
    expect(html.indexOf('>ficus-review<')).toBeLessThan(html.indexOf('>source-review<'))
    expect(html).not.toContain('other-source-review')
  })

  test('a focused item that is no longer pending focuses nothing and the Feed shows normally', () => {
    pendingActions = [action({ id: 'ficus-review', squadId: 'squad-1' })]
    focusedActionId = 'answered-review'
    expect(renderFeedPage()).toContain('data-focus=""')
    expect(renderFeedPage()).toContain('1 pending')

    pendingActions = []
    const empty = renderFeedPage()
    expect(empty).toContain('You’re all caught up')
    expect(empty).not.toContain('data-test-slot="actions"')

    // Nor does a stale focus stop the squad filter from saying what it hides.
    pendingActions = [action({ id: 'source-review', squadId: 'squad-2' })]
    squadFilters = ['squad-1']
    expect(renderFeedPage()).toContain('Nothing pending in the selected squads')
  })

  test('reads the focused item from the URL beside the squad filter', () => {
    pendingActions = [
      action({ id: 'ficus-review', squadId: 'squad-1' }),
      action({ id: 'source-review', squadId: 'squad-2' }),
    ]
    const { useSquadFilters: _squads, useFocusedActionId: _focus, ...urlDependencies } = dependencies
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/?squad=squad-2&action=ficus-review']}>
        <ReactQueryHooksProvider hooks={reactQueryOverrides}>
          {withQueryClient(<FeedPage dependencies={urlDependencies} />)}
        </ReactQueryHooksProvider>
      </MemoryRouter>
    )

    expect(html).toContain('data-focus="ficus-review"')
    expect(html).toContain('source-review')
    expect(html).toContain('2 pending')
  })

  test('focusing an item reopens a collapsed Needs you', async () => {
    pendingActions = [action({ id: 'action-1' }), action({ id: 'action-2' })]
    const dom = await installDom()
    const { root, container } = dom.createRoot()
    const render = () =>
      dom.act(async () => {
        root.render(
          <ReactQueryHooksProvider hooks={reactQueryOverrides}>
            {withQueryClient(<FeedPage dependencies={dependencies} />)}
          </ReactQueryHooksProvider>
        )
      })
    await render()
    const details = container.querySelector('details')!
    details.open = false

    focusedActionId = 'action-2'
    await render()
    expect(details.open).toBe(true)
    expect(container.querySelector('[data-test-slot="actions"]')?.getAttribute('data-focus')).toBe('action-2')

    // A stale focus leaves a collapsed Needs you as it is.
    details.open = false
    focusedActionId = 'answered'
    await render()
    expect(details.open).toBe(false)
    await dom.act(async () => root.unmount())
  })

  test('pulling down at the top refreshes feed work stream and action queries', async () => {
    const { window, root } = await renderFeedPageWithEffects()
    const pullTarget = window.document.getElementById('feed-pull-to-refresh') as HTMLElement

    Object.defineProperty(window, 'scrollY', { value: 0, configurable: true })

    await domHarness!.act(async () => {
      pullTarget.dispatchEvent(touchEvent(window, 'touchstart', 10))
      pullTarget.dispatchEvent(touchEvent(window, 'touchmove', 95))
      pullTarget.dispatchEvent(touchEvent(window, 'touchend', 95))
      await Promise.resolve()
    })

    expect(window.document.body.textContent).toContain('Refreshing feed')
    expect(invalidatedQueries).toContainEqual({ queryKey: queryKeys.squads.all })
    expect(invalidatedQueries).toContainEqual({ queryKey: queryKeys.actions.pending() })

    await domHarness!.act(async () => {
      finishInvalidations.forEach((finish) => finish())
      await Promise.resolve()
    })
    expect(window.document.body.textContent).not.toContain('Refreshing feed')

    await domHarness!.act(async () => {
      root.unmount()
    })
  })
})

afterEach(async () => {
  await domHarness?.cleanup()
  domHarness = undefined
})

test('anchors the Feed heading before Needs you in loading, empty, and pending states', () => {
  for (const state of ['loading', 'empty', 'pending']) {
    actionsLoading = state === 'loading'
    pendingActions = state === 'pending' ? [action()] : []
    const html = renderFeedPage()
    expect(html.indexOf('>Feed</h2>')).toBeLessThan(html.indexOf('Needs you'))
    expect(html).toContain('Needs you')
    if (state === 'empty') expect(html).toContain('You’re all caught up')
    if (state === 'loading') expect(html).not.toContain('data-test-slot="actions"')
  }
  actionsLoading = false
  pendingActions = []
})

describe('FeedPage live arrival in Needs you', () => {
  afterEach(async () => {
    pendingActions = []
    actionsLoading = false
    squadFilters = []
    await domHarness?.cleanup()
    domHarness = undefined
  })

  /** Renders the Feed through a sequence of Needs you states; returns the list's live-arrival flag after the last. */
  async function arrivedAfter(states: Array<{ actions: PendingAction[]; loading?: boolean; squads?: string[] }>) {
    const dom = await installDom()
    const { root, container } = dom.createRoot()
    currentQueryClient = createTrackingQueryClient()
    for (const state of states) {
      pendingActions = state.actions
      actionsLoading = state.loading ?? false
      squadFilters = state.squads ?? []
      await dom.act(async () => {
        root.render(
          <ReactQueryHooksProvider hooks={reactQueryOverrides}>
            <FeedPage dependencies={dependencies} />
          </ReactQueryHooksProvider>
        )
      })
    }
    return container.querySelector('[data-test-slot="actions"]')?.getAttribute('data-live-arrived')
  }

  test('the first item arriving in an empty, loaded Needs you is a live arrival', async () => {
    expect(await arrivedAfter([{ actions: [] }, { actions: [action()] }])).toBe('true')
  })

  test('items present on first load, or after loading, are not', async () => {
    expect(await arrivedAfter([{ actions: [action()] }])).toBe('false')
    await domHarness?.cleanup()
    expect(await arrivedAfter([{ actions: [], loading: true }, { actions: [action()] }])).toBe('false')
  })

  test('items shown because the squad filter changed are not', async () => {
    // Squad-2 has nothing in Needs you; clearing the filter shows squad-1's item.
    expect(await arrivedAfter([{ actions: [action()], squads: ['squad-2'] }, { actions: [action()] }])).toBe('false')
  })
})
