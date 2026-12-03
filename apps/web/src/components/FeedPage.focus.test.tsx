import { expect, mock, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import type { PendingAction } from '@ficus/shared'
import { acquireDomHarness } from '../test/domHarness'
import { ActionsRedirect } from './ActionsRedirect'
import { FeedPage } from './FeedPage'

/**
 * The Feed's Needs you with the real cards and pending-actions query, under the app's routes: the
 * focus links (`/?action=<id>`) and the retired `/actions` page that now redirects to them.
 */

const ownedQuestion: PendingAction = {
  id: 'agent-question:question-1',
  type: 'agent-question',
  priority: 1,
  createdAt: '2026-08-28T00:00:00.000Z',
  canRespond: true,
  data: {
    questionId: 'question-1',
    agentId: 'agent-1',
    agentName: 'Owned agent',
    agentTypeId: 'engineer',
    squadId: null,
    squadName: null,
    ownerUserId: 'user-1',
    questionData: { questions: [{ id: 'q', type: 'text', question: 'Owned question?' }] },
  },
}

function manualWaitAction(waitId: string, message: string, squadId = 'squad-1'): PendingAction {
  return {
    id: `workstream-blocked:ws-1:${waitId}`,
    type: 'workstream-blocked',
    priority: 3,
    createdAt: '2026-08-28T00:00:00.000Z',
    canRespond: true,
    squadId,
    squadName: 'Ficus',
    data: {
      workStreamId: 'ws-1',
      workStreamTitle: 'Concurrent input',
      squadId,
      squadName: 'Ficus',
      waitId: `legacy-${waitId}`,
      wait: {
        id: waitId,
        workStreamId: 'ws-1',
        type: 'manual',
        referenceId: null,
        message,
        createdBy: 'agent',
        createdByAgentId: null,
        createdByUserId: null,
        completesOnApproval: false,
        openedAt: '2026-08-28T00:00:00.000Z',
        closedAt: null,
        resolution: null,
        resolutionNote: null,
      },
      focus: { kind: 'workstream-wait', workStreamId: 'ws-1', waitId },
      assigneeAgentId: null,
      assigneeName: null,
      completionMode: 'review-approval',
      prompt: { type: 'text', message },
    },
  }
}

async function waitFor(check: () => boolean, act: (callback: () => Promise<void>) => Promise<void>) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (check()) return
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 10)))
  }
  throw new Error('Timed out waiting for the Feed')
}

function LocationProbe() {
  const location = useLocation()
  return <output data-testid="location" hidden>{`${location.pathname}${location.search}`}</output>
}

const feedDependencies = {
  FeedVisitSummary: () => null,
  WorkStreamListAll: () => null,
}

/** Renders the app's Feed and `/actions` routes at `path`, with the pending actions `respond` answers. */
async function renderFeedAt(path: string, respond: (dom: Awaited<ReturnType<typeof acquireDomHarness>>) => unknown) {
  const dom = await acquireDomHarness({ url: `http://localhost${path}` })
  const rendered = dom.createRoot()
  const originalFetch = globalThis.fetch
  const urls: string[] = []
  globalThis.fetch = mock(async (input: RequestInfo | URL) => {
    const url = String(input)
    urls.push(url)
    if (!url.includes('/api/actions/pending')) throw new Error(`Unexpected request: ${url}`)
    return respond(dom)
  }) as unknown as typeof fetch
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await dom.act(async () =>
    rendered.root.render(
      <MemoryRouter initialEntries={[path]}>
        <QueryClientProvider client={queryClient}>
          <LocationProbe />
          <Routes>
            <Route path="/" element={<FeedPage dependencies={feedDependencies} />} />
            <Route path="/actions" element={<ActionsRedirect />} />
            <Route path="/actions/:actionId" element={<ActionsRedirect />} />
          </Routes>
        </QueryClientProvider>
      </MemoryRouter>
    )
  )
  return {
    dom,
    urls,
    location: () => dom.window.document.querySelector('[data-testid="location"]')?.textContent,
    text: () => dom.window.document.body.textContent ?? '',
    async cleanup() {
      globalThis.fetch = originalFetch
      await dom.cleanup()
    },
  }
}

function json(dom: Awaited<ReturnType<typeof acquireDomHarness>>, body: unknown, status = 200) {
  return new dom.window.Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  }) as unknown as Response
}

const twoWaits = [manualWaitAction('manual-full-1', 'Use option A'), manualWaitAction('manual-full-2', 'Use option B')]

test('Needs you shows a 403 retry and then renders an owned action without a permission preflight', async () => {
  let actionRequests = 0
  let resolveFirst: ((response: Response) => void) | undefined
  const view = await renderFeedAt('/', (dom) => {
    actionRequests += 1
    if (actionRequests === 1) return new Promise<Response>((resolve) => (resolveFirst = resolve))
    return json(dom, [ownedQuestion])
  })
  try {
    expect(view.text()).toContain('Loading pending actions')
    await view.dom.act(async () => {
      resolveFirst?.(json(view.dom, { error: 'Forbidden' }, 403))
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    await waitFor(() => view.text().includes('You do not have permission to view these actions.'), view.dom.act)
    expect(view.text()).not.toContain('caught up')

    const retry = [...view.dom.window.document.querySelectorAll('button')].find(
      (button) => button.textContent === 'Retry'
    )
    await view.dom.act(async () => retry?.click())
    // The question card names its agent by type, never by name alone.
    await waitFor(() => view.text().includes('Engineer'), view.dom.act)
    expect(view.text()).toContain('Needs your answer')
    expect(view.text()).not.toContain('Owned agent')

    expect(actionRequests).toBe(2)
    expect(view.urls.some((url) => url.includes('/permissions'))).toBe(false)
  } finally {
    await view.cleanup()
  }
})

test('the retired /actions/<id> page redirects to the Feed and focuses only that exact card', async () => {
  const view = await renderFeedAt('/actions/workstream-blocked%3Aws-1%3Amanual-full-2', (dom) => json(dom, twoWaits))
  try {
    expect(view.location()).toBe('/?action=workstream-blocked%3Aws-1%3Amanual-full-2')
    await waitFor(() => view.dom.window.document.querySelector('[aria-current="true"]') !== null, view.dom.act)
    const focused = view.dom.window.document.querySelector('[aria-current="true"]')
    expect(focused?.textContent).toContain('Use option B')
    expect(focused?.textContent).not.toContain('Use option A')
    expect(focused?.className).toContain('ring-accent')
    expect(view.dom.window.document.querySelectorAll('[aria-current="true"]')).toHaveLength(1)
  } finally {
    await view.cleanup()
  }
})

test('the retired /actions page redirects to the Feed with nothing focused', async () => {
  const view = await renderFeedAt('/actions?chat=open', (dom) => json(dom, twoWaits))
  try {
    expect(view.location()).toBe('/?chat=open')
    await waitFor(() => view.text().includes('Concurrent input'), view.dom.act)
    expect(view.dom.window.document.querySelector('[aria-current="true"]')).toBeNull()
  } finally {
    await view.cleanup()
  }
})

test('a stale focused action ID never falls back to a sibling wait', async () => {
  const view = await renderFeedAt('/?action=workstream-blocked%3Aws-1%3Amissing', (dom) => json(dom, twoWaits))
  try {
    await waitFor(() => view.text().includes('Concurrent input'), view.dom.act)
    expect(view.dom.window.document.querySelector('[aria-current="true"]')).toBeNull()
    expect(view.text()).not.toContain('Use option A')
    expect(view.text()).not.toContain('Use option B')
    expect(view.dom.window.document.querySelectorAll('button[aria-label="Expand"]')).toHaveLength(2)
  } finally {
    await view.cleanup()
  }
})

test('a focused card shows past the squad filter, which still hides the others', async () => {
  const actions = [
    manualWaitAction('in-filter', 'Use option A', 'squad-1'),
    manualWaitAction('focused', 'Use option B', 'squad-2'),
    manualWaitAction('hidden', 'Use option C', 'squad-2'),
  ]
  const view = await renderFeedAt('/?squad=squad-1&action=workstream-blocked%3Aws-1%3Afocused', (dom) =>
    json(dom, actions)
  )
  try {
    await waitFor(() => view.dom.window.document.querySelector('[aria-current="true"]') !== null, view.dom.act)
    const focused = view.dom.window.document.querySelector('[aria-current="true"]')
    expect(focused?.textContent).toContain('Use option B')
    expect(view.text()).toContain('2 pending')
    expect(view.dom.window.document.querySelectorAll('[aria-current]')).toHaveLength(1)
    expect(view.dom.window.document.querySelectorAll('button[aria-label="Expand"]')).toHaveLength(1)
    expect(view.text()).not.toContain('Use option C')
    expect(view.location()).toBe('/?squad=squad-1&action=workstream-blocked%3Aws-1%3Afocused')
  } finally {
    await view.cleanup()
  }
})
