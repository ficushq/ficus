/**
 * AgentChat integration tests (happy-dom + bun:test).
 *
 * React 19 does not fire synthetic onChange/onKeyDown for programmatically
 * dispatched DOM events (isTrusted=false) in happy-dom. To test the send and
 * create-flow behaviours without going through the full ChatView form submission,
 * we capture ChatView's onSend prop via a mock and call it directly.
 *
 * This correctly verifies that AgentChat wires conv.sendAccepted → ChatView.onSend and
 * that the onAgentCreated useEffect fires when conv.agentId resolves — the two
 * responsibilities that are unique to AgentChat vs. the underlying hook or ChatView.
 */
import { useEffect } from 'react'
import { PermissionsProvider } from '../hooks/usePermissions'
import { afterEach, describe, expect, mock, test } from 'bun:test'
import { QueryClient, QueryClientProvider, keepPreviousData } from '@tanstack/react-query'
import { ChatApiProvider } from '../api/ChatApiProvider'
import { queryKeys } from '../queryKeys'
import type { FicusClient } from '@ficus/client-core'
import { ConversationClientProvider } from '@ficus/client-react'
import type { RenderItem } from '@ficus/client-react'
import { acquireDomHarness } from '../test/domHarness'
import { apiUnavailable } from '../test/apiMock'

// ---------------------------------------------------------------------------
// Capture hook: intercepts ChatView props so the test can inspect and call them.
// ---------------------------------------------------------------------------

let _capturedOnSend: ((message: string, imageIds?: string[]) => void | Promise<void>) | null = null
let _capturedItems: RenderItem[] = []
let _capturedAfterMessages: React.ReactNode = null
let _capturedHideComposer: boolean = false
let _capturedDeliveryMode: string | null = null
let _capturedOnDeliveryModeChange: ((m: string) => void) | null = null
let _capturedSendLabel: string | undefined = undefined
let _capturedOnStop: (() => void) | undefined
let _capturedOnCancelQueue: (() => void) | undefined
let _capturedOnDraftChange: ((draft: string) => void) | undefined
let _capturedSuggestedDelivery: unknown
let _capturedComposerDraft: { id: number; text: string } | undefined
let _capturedEditableMessageIdFor: ((userId: string | null | undefined) => string | null) | undefined

// ---------------------------------------------------------------------------
// Module mocks — must be declared before any lazy imports
// ---------------------------------------------------------------------------

// Mock ChatView: renders its items as testable markup AND captures the onSend callback.
const TestChatView = ({
  items,
  onSend,
  hideComposer,
  afterMessages,
  stickyAfterMessages,
  headerStatus,
  deliveryMode,
  onDeliveryModeChange,
  sendLabel,
  onStop,
  onCancelQueue,
  onDraftChange,
  suggestedDelivery,
  composerDraft,
  editableMessageIdFor,
}: {
  items: RenderItem[]
  onSend: (message: string, imageIds?: string[]) => void | Promise<void>
  hideComposer?: boolean
  headerStatus?: React.ReactNode
  afterMessages?: React.ReactNode
  stickyAfterMessages?: React.ReactNode
  deliveryMode?: string
  onDeliveryModeChange?: (m: string) => void
  sendLabel?: string
  onStop?: () => void
  onCancelQueue?: () => void
  onDraftChange?: (draft: string) => void
  suggestedDelivery?: unknown
  composerDraft?: { id: number; text: string }
  editableMessageIdFor?: (userId: string | null | undefined) => string | null
  [key: string]: unknown
}) => {
  // Record the latest committed props in an effect: render must stay pure.
  useEffect(() => {
    _capturedComposerDraft = composerDraft
    _capturedEditableMessageIdFor = editableMessageIdFor
    _capturedOnDraftChange = onDraftChange
    _capturedSuggestedDelivery = suggestedDelivery
    _capturedOnSend = onSend
    _capturedItems = items
    _capturedAfterMessages = afterMessages ?? null
    _capturedHideComposer = hideComposer ?? false
    _capturedDeliveryMode = deliveryMode ?? null
    _capturedOnDeliveryModeChange = onDeliveryModeChange ?? null
    _capturedSendLabel = sendLabel
    _capturedOnStop = onStop
    _capturedOnCancelQueue = onCancelQueue
  })
  return (
    <div
      data-testid="chat-view"
      data-hide-composer={String(hideComposer ?? false)}
      data-delivery-mode={deliveryMode ?? ''}
      data-send-label={sendLabel ?? ''}
    >
      <div data-testid="header-status">{headerStatus}</div>
      {items.map((item) => (
        <div key={item.id} data-kind={item.kind} data-item-id={item.id}>
          {item.kind === 'streaming'
            ? item.blocks.map((b) => ('content' in b ? b.content : '')).join('')
            : item.kind === 'pending'
              ? item.content
              : 'kind' in item && item.kind === 'persisted'
                ? item.message.content
                : ''}
        </div>
      ))}
      <div data-testid="after-messages">{afterMessages}</div>
      <div data-testid="sticky-after-messages">{stickyAfterMessages}</div>
    </div>
  )
}

// Per-render API fixtures
const _agentStore: Record<
  string,
  { id: string; terminatedAt: Date | null; status: string; squadId?: string | null; questionData?: unknown }
> = {}
let _openQuestions: unknown[] = []
let _agentQuestionFetchCount = 0

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type StreamCb = Parameters<FicusClient['agents']['subscribeToAgentStream']>[1]
type ChatCb = Parameters<FicusClient['chat']['sendChatMessage']>[1]

// ---------------------------------------------------------------------------
// Mock client
// ---------------------------------------------------------------------------

function makeMockClient() {
  let streamCb: StreamCb | null = null
  let chatCb: ChatCb | null = null
  const sent: Array<{ content: string; clientId?: string; imageIds?: string[]; deliveryMode?: string }> = []
  const chatSent: Array<{ message: string; scope?: unknown; clientId?: string }> = []

  const client = {
    agents: {
      getMessages: async (_id: string) => ({ messages: [], pagination: { hasMore: false, totalCount: 0 } }),
      subscribeToAgentStream: (_id: string, cb: StreamCb) => {
        streamCb = cb
        return () => {}
      },
      sendMessage: async (
        _id: string,
        content: string,
        opts?: { clientId?: string; imageIds?: string[]; deliveryMode?: string }
      ) => {
        sent.push({
          content,
          clientId: opts?.clientId,
          imageIds: opts?.imageIds,
          ...(opts?.deliveryMode ? { deliveryMode: opts.deliveryMode } : {}),
        })
        return { success: true, status: 'queued' }
      },
      clearQueue: async () => ({ success: true }),
      stopAgent: async () => ({ success: true }),
      getActiveExecution: async () => ({ active: false }),
      abortTool: async () => ({ success: true }),
    },
    chat: {
      sendChatMessage: async (params: { message: string; scope?: unknown; clientId?: string }, cb: ChatCb) => {
        chatSent.push({ message: params.message, scope: params.scope, clientId: params.clientId })
        chatCb = cb
      },
    },
  } as unknown as FicusClient

  return {
    client,
    sent,
    chatSent,
    emit: (...args: Parameters<NonNullable<StreamCb>['onEvent']>) => streamCb?.onEvent(...args),
    catchup: (events: import('@ficus/shared').StreamEvent[]) => streamCb?.onCatchup?.(events),
    emitChat: (event: import('@ficus/shared').StreamEvent) => chatCb?.onEvent(event),
  }
}

// ---------------------------------------------------------------------------
// DOM setup
// ---------------------------------------------------------------------------

let activeDom: Awaited<ReturnType<typeof acquireDomHarness>> | undefined

async function installDom() {
  return (activeDom = await acquireDomHarness({
    url: 'http://localhost/',
    // A question card offers voice input, and a squad agent's card reads the caller's permissions;
    // both stay unavailable.
    api: { '/api/voice/status': apiUnavailable, '/api/auth/permissions': apiUnavailable },
    configureWindow(window) {
      window.requestAnimationFrame = (callback: FrameRequestCallback) => window.setTimeout(callback, 0)
      window.cancelAnimationFrame = (id: number) => window.clearTimeout(id)
      window.ResizeObserver = class ResizeObserver {
        observe() {}
        disconnect() {}
      }
    },
  }))
}

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

const queryClients = new Set<QueryClient>()

function makeProviders(
  client: FicusClient,
  getQuestions = async (_id: string) => _openQuestions,
  apiOverrides: Partial<import('../api/ChatApiProvider').ChatApi> = {}
) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  queryClients.add(qc)
  function Providers({ children }: { children: React.ReactNode }) {
    return (
      <QueryClientProvider client={qc}>
        <ChatApiProvider
          overrides={{
            getAgent: async (id) =>
              ({ ...(_agentStore[id] ?? { id, terminatedAt: null, status: 'running', questionData: null }) }) as never,
            getAgentQuestions: async (id) => {
              _agentQuestionFetchCount += 1
              return (await getQuestions(id)) as never
            },
            // Squad agents read their held-messages line; nothing is held unless a test says so.
            getAgentAwaitingCapacity: async () => null,
            ...apiOverrides,
          }}
        >
          <ConversationClientProvider client={client}>{children}</ConversationClientProvider>
        </ChatApiProvider>
      </QueryClientProvider>
    )
  }
  return { Providers, qc }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function flush(ms = 30) {
  await activeDom!.act(async () => {
    await new Promise((r) => setTimeout(r, ms))
  })
}

async function waitFor(
  check: () => void,
  { timeout = 2000, interval = 20 }: { timeout?: number; interval?: number } = {}
): Promise<void> {
  const start = Date.now()
  let lastErr: unknown
  while (Date.now() - start <= timeout) {
    try {
      check()
      return
    } catch (err) {
      lastErr = err
      await activeDom!.act(async () => {
        await new Promise((r) => setTimeout(r, interval))
      })
    }
  }
  throw lastErr
}

// ---------------------------------------------------------------------------
// Lazy import (after all mocks are established)
// ---------------------------------------------------------------------------

const { AgentChat } = await import('./AgentChat')

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

afterEach(async () => {
  await activeDom?.act(async () => {
    for (const queryClient of queryClients) {
      await queryClient.cancelQueries()
      queryClient.clear()
    }
  })
  queryClients.clear()
  await activeDom?.cleanup()
  activeDom = undefined
})

describe('AgentChat', () => {
  async function renderMonitoredAgent(execution: { active: boolean; status?: string }) {
    const dom = await installDom()
    const mc = makeMockClient()
    mc.client.agents.getActiveExecution = async () => execution as never
    const { Providers } = makeProviders(mc.client)
    _agentStore['slot-agent'] = { id: 'slot-agent', status: 'idle', squadId: 'sq', terminatedAt: null }
    globalThis.fetch = (async (input: RequestInfo | URL) =>
      new Response(
        JSON.stringify(
          new URL(String(input)).pathname === '/api/monitors'
            ? [{ id: 'm1', label: 'deploy logs', status: 'running' }]
            : [{ waiterId: 'w', poolKey: 'shared-box-intensive', queuedAt: '2026-10-01T00:00:00Z' }]
        ),
        { headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch
    const { root } = dom.createRoot()
    await dom.act(async () => {
      root.render(
        <Providers>
          <PermissionsProvider
            usePermissions={() => ({ can: () => true, permissions: ['slots:use'], isLoading: false, isError: false })}
          >
            <AgentChat agentId="slot-agent" dependencies={{ ChatViewComponent: TestChatView }} />
          </PermissionsProvider>
        </Providers>
      )
    })
    await waitFor(() => expect(headerStatus(dom)).toContain('Monitoring: deploy logs'))
    return dom
  }
  const headerStatus = (dom: Awaited<ReturnType<typeof installDom>>) =>
    dom.window.document.querySelector('[data-testid="header-status"]')?.textContent
  const hangingPlant = (dom: Awaited<ReturnType<typeof installDom>>) =>
    dom.window.document.querySelector('[data-testid="header-status"] [data-testid="monitor-hanging-plant"]')

  test('owns the slot and monitor status beneath the header for all agent chat wrappers', async () => {
    const dom = await renderMonitoredAgent({ active: false })
    await waitFor(() => expect(headerStatus(dom)).toContain('Waiting for slot'))
    // Idle on a monitor: the plant hangs from the Monitoring row.
    await waitFor(() => expect(hangingPlant(dom)).not.toBeNull())
  })

  test('keeps the monitor plant down while the working plant shows', async () => {
    const dom = await renderMonitoredAgent({ active: true, status: 'running' })
    await waitFor(() => expect(_capturedItems.some((item) => item.kind === 'working')).toBe(true))
    expect(hangingPlant(dom)).toBeNull()
  })

  test('existing-agent: renders history items and streams', async () => {
    _capturedOnSend = null
    _capturedItems = []
    const dom = await installDom()
    const { window } = dom
    const mc = makeMockClient()
    const { Providers } = makeProviders(mc.client)

    const { root } = dom.createRoot()

    await dom.act(async () => {
      root.render(
        <Providers>
          <AgentChat dependencies={{ ChatViewComponent: TestChatView }} agentId="a1" />
        </Providers>
      )
    })
    await flush()

    // Emit a streaming event
    await dom.act(async () => {
      mc.emit({ type: 'agent', agentId: 'a1' })
      mc.emit({ type: 'text', text: 'Hello from agent', streamGroupId: 'S' })
    })
    await flush()

    // The streaming item should be in ChatView's items prop
    await waitFor(() => {
      expect(_capturedItems.some((i) => i.kind === 'streaming')).toBe(true)
    })

    // The mocked ChatView renders the block content
    expect(window.document.body.innerHTML).toContain('Hello from agent')
  })

  test('send shows optimistic pending item', async () => {
    _capturedOnSend = null
    _capturedItems = []
    const dom = await installDom()
    const { window } = dom
    const mc = makeMockClient()
    const { Providers } = makeProviders(mc.client)

    const { root } = dom.createRoot()

    await dom.act(async () => {
      root.render(
        <Providers>
          <AgentChat dependencies={{ ChatViewComponent: TestChatView }} agentId="a1" />
        </Providers>
      )
    })
    await flush()

    // Verify onSend was captured and call it directly (simulates what ChatView does when the user submits)
    expect(_capturedOnSend).not.toBeNull()

    await dom.act(async () => {
      _capturedOnSend!('test message')
    })
    await flush()

    // conv.sendAccepted was called → pending item added → appears in items
    await waitFor(() => {
      expect(_capturedItems.some((i) => i.kind === 'pending')).toBe(true)
    })
    // And the api was called
    await waitFor(() => {
      expect(mc.sent.length).toBeGreaterThan(0)
    })
    expect(mc.sent[0].content).toBe('test message')
  })

  test('awaits successful transport acceptance with image IDs', async () => {
    _capturedOnSend = null
    const dom = await installDom()
    const mc = makeMockClient()
    const { Providers } = makeProviders(mc.client)
    const { root } = dom.createRoot()

    await dom.act(async () => {
      root.render(
        <Providers>
          <AgentChat dependencies={{ ChatViewComponent: TestChatView }} agentId="a1" />
        </Providers>
      )
    })
    await flush()

    await dom.act(async () => {
      await expect(_capturedOnSend!('with image', ['image-1'])).resolves.toBeUndefined()
    })
    expect(mc.sent).toContainEqual(expect.objectContaining({ content: 'with image', imageIds: ['image-1'] }))
  })

  test('rejects the composer callback when the transport rejects an attachment', async () => {
    _capturedOnSend = null
    const dom = await installDom()
    const mc = makeMockClient()
    mc.client.agents.sendMessage = async () => {
      throw new Error('Invalid attachment')
    }
    const { Providers } = makeProviders(mc.client)
    const { root } = dom.createRoot()

    await dom.act(async () => {
      root.render(
        <Providers>
          <AgentChat dependencies={{ ChatViewComponent: TestChatView }} agentId="a1" />
        </Providers>
      )
    })
    await flush()

    await dom.act(async () => {
      await expect(_capturedOnSend!('with image', ['image-1'])).rejects.toThrow('Invalid attachment')
    })
  })

  test('create flow fires onAgentCreated when the agent resolves', async () => {
    _capturedOnSend = null
    _capturedItems = []
    const dom = await installDom()
    const { window } = dom
    const mc = makeMockClient()
    const { Providers } = makeProviders(mc.client)
    const onCreated = mock(() => {})

    const { root } = dom.createRoot()

    await dom.act(async () => {
      root.render(
        <Providers>
          <AgentChat
            dependencies={{ ChatViewComponent: TestChatView }}
            scope={{ type: 'system-manager' }}
            onAgentCreated={onCreated}
          />
        </Providers>
      )
    })
    await flush()

    // Call onSend directly (create-flow path: no agentId → chat.sendChatMessage)
    expect(_capturedOnSend).not.toBeNull()
    await dom.act(async () => {
      _capturedOnSend!('hello')
    })
    await flush()

    // chat.sendChatMessage was called; chatCb is now stored in mc
    expect(mc.chatSent.length).toBeGreaterThan(0)
    expect(mc.chatSent[0].message).toBe('hello')

    // Emit the agent event via chat stream
    await dom.act(async () => {
      mc.emitChat({ type: 'agent', agentId: 'created-1' })
    })
    await flush()

    // The useEffect in AgentChat fires: conv.agentId ('created-1') !== agentId (undefined) → onAgentCreated
    await waitFor(() => {
      expect(onCreated).toHaveBeenCalledWith('created-1')
    })
  })

  // Regression: the consultant composer keeps agentId undefined and passes an inline onAgentCreated,
  // so its identity changes every render. AgentChat must notify ONCE per created agent — re-firing on
  // callback-identity churn re-ran setSearchParams in a loop ("Too many calls to Location or History APIs").
  test('create flow notifies once per agent despite onAgentCreated identity churn', async () => {
    _capturedOnSend = null
    _capturedItems = []
    const dom = await installDom()
    const { window } = dom
    const mc = makeMockClient()
    const { Providers } = makeProviders(mc.client)

    let calls = 0
    // Fresh callback identity on every render, exactly like an inline arrow prop.
    const makeApp = () => (
      <Providers>
        <AgentChat
          dependencies={{ ChatViewComponent: TestChatView }}
          scope={{ type: 'system-manager' }}
          onAgentCreated={() => {
            calls += 1
          }}
        />
      </Providers>
    )

    const { root } = dom.createRoot()

    await dom.act(async () => {
      root.render(makeApp())
    })
    await flush()

    await dom.act(async () => {
      _capturedOnSend!('hello')
    })
    await flush()

    await dom.act(async () => {
      mc.emitChat({ type: 'agent', agentId: 'created-1' })
    })
    await flush()

    // Force several re-renders with a brand-new onAgentCreated identity each time.
    for (let i = 0; i < 3; i++) {
      await dom.act(async () => {
        root.render(makeApp())
      })
      await flush()
    }

    expect(calls).toBe(1)
  })

  test('terminated agent hides composer', async () => {
    _capturedOnSend = null
    _capturedItems = []
    _agentStore['term-1'] = { id: 'term-1', terminatedAt: null, status: 'terminated' }
    try {
      const dom = await installDom()
      const { window } = dom
      const mc = makeMockClient()
      const { Providers } = makeProviders(mc.client)
      const { root } = dom.createRoot()

      await dom.act(async () => {
        root.render(
          <Providers>
            <AgentChat dependencies={{ ChatViewComponent: TestChatView }} agentId="term-1" />
          </Providers>
        )
      })

      // Wait for the agent detail query to resolve and set isTerminated=true
      // The mocked ChatView reflects hideComposer via data-hide-composer attribute
      await waitFor(
        () => {
          const chatView = window.document.querySelector('[data-testid="chat-view"]')
          expect(chatView?.getAttribute('data-hide-composer')).toBe('true')
        },
        { timeout: 3000 }
      )
    } finally {
      delete _agentStore['term-1']
    }
  })

  test('dormant agent keeps the composer and explains that sending wakes it', async () => {
    _capturedOnSend = null
    _capturedItems = []
    _agentStore['dormant-1'] = {
      id: 'dormant-1',
      terminatedAt: new Date('2025-01-01'),
      status: 'dormant',
    }
    try {
      const dom = await installDom()
      const { window } = dom
      const mc = makeMockClient()
      const { Providers } = makeProviders(mc.client)
      const { root } = dom.createRoot()

      await dom.act(async () => {
        root.render(
          <Providers>
            <AgentChat dependencies={{ ChatViewComponent: TestChatView }} agentId="dormant-1" />
          </Providers>
        )
      })

      await waitFor(() => {
        expect(window.document.querySelector('[data-testid="chat-view"]')?.getAttribute('data-hide-composer')).toBe(
          'false'
        )
        expect(window.document.querySelector('[data-testid="after-messages"]')?.textContent).toContain(
          'Sending a message will wake it'
        )
      })
    } finally {
      delete _agentStore['dormant-1']
    }
  })

  test('offers the latest message for editing only while the agent is live', async () => {
    const sent: import('@ficus/shared').Message = {
      id: 'm-mine',
      agentId: 'edit-1',
      role: 'human',
      content: 'my question',
      pending: false,
      createdAt: new Date('2026-12-01T12:00:00Z'),
      metadata: {
        source: 'user_chat',
        sender: { userId: 'user-me', name: 'Me' },
        executionId: 'e1',
        sessionEntryId: 'entry-1',
        consumedAt: '2026-12-01T12:00:00.000Z',
        streamGroupId: 'e1:session:entry-1:0',
      },
    }
    const pencilFor = async (status: string) => {
      _capturedEditableMessageIdFor = undefined
      _agentStore['edit-1'] = { id: 'edit-1', terminatedAt: null, status }
      const dom = await installDom()
      const mc = makeMockClient()
      mc.client.agents.getMessages = async () =>
        ({ messages: [sent], pagination: { hasMore: false, totalCount: 1 } }) as never
      const { Providers, qc } = makeProviders(mc.client)
      const { root } = dom.createRoot()
      await dom.act(async () => {
        root.render(
          <Providers>
            <AgentChat dependencies={{ ChatViewComponent: TestChatView }} agentId="edit-1" />
          </Providers>
        )
      })
      await waitFor(() => {
        expect(_capturedItems.some((item) => item.kind === 'persisted')).toBe(true)
        expect(qc.getQueryData(queryKeys.agents.detail('edit-1'))).toBeDefined()
      })
      await flush()
      const editable = _capturedEditableMessageIdFor?.('user-me')
      await activeDom!.act(async () => root.unmount())
      await activeDom!.cleanup()
      activeDom = undefined
      return editable
    }
    try {
      expect(await pencilFor('idle')).toBe('m-mine')
      // A new message wakes a dormant agent; an edit does not, so the pencil is not offered.
      expect(await pencilFor('dormant')).toBeNull()
      expect(await pencilFor('terminated')).toBeNull()
    } finally {
      delete _agentStore['edit-1']
    }
  })

  test('waiting-input agent: hides composer and renders question form in afterMessages', async () => {
    _capturedOnSend = null
    _capturedItems = []
    _agentStore['wi-1'] = {
      id: 'wi-1',
      terminatedAt: null,
      status: 'waiting-input',
      questionData: {
        questions: [{ id: 'q1', question: 'What is your name?', type: 'text' }],
      },
    }
    try {
      const dom = await installDom()
      const { window } = dom
      const mc = makeMockClient()
      const { Providers } = makeProviders(mc.client)
      const { root } = dom.createRoot()

      await dom.act(async () => {
        root.render(
          <Providers>
            <AgentChat dependencies={{ ChatViewComponent: TestChatView }} agentId="wi-1" />
          </Providers>
        )
      })

      // Wait for agent data to load; composer should be hidden
      await waitFor(
        () => {
          const chatView = window.document.querySelector('[data-testid="chat-view"]')
          expect(chatView?.getAttribute('data-hide-composer')).toBe('true')
        },
        { timeout: 3000 }
      )

      // afterMessages should contain the question form text (question label is rendered)
      await waitFor(
        () => {
          const after = window.document.querySelector('[data-testid="after-messages"]')
          expect(after?.textContent).toContain('What is your name?')
        },
        { timeout: 3000 }
      )
    } finally {
      delete _agentStore['wi-1']
    }
  })

  test('waiting-input: submitting question calls conv.send', async () => {
    _capturedOnSend = null
    _capturedItems = []
    _agentStore['wi-2'] = {
      id: 'wi-2',
      terminatedAt: null,
      status: 'waiting-input',
      questionData: {
        questions: [{ id: 'q1', question: 'Confirm?', type: 'text' }],
      },
    }
    try {
      const dom = await installDom()
      const { window } = dom
      const mc = makeMockClient()
      const { Providers } = makeProviders(mc.client)
      const { root } = dom.createRoot()

      await dom.act(async () => {
        root.render(
          <Providers>
            <AgentChat dependencies={{ ChatViewComponent: TestChatView }} agentId="wi-2" />
          </Providers>
        )
      })

      // Wait for the question form to appear
      await waitFor(
        () => {
          const after = window.document.querySelector('[data-testid="after-messages"]')
          expect(after?.textContent).toContain('Confirm?')
        },
        { timeout: 3000 }
      )

      // The QuestionInput's onSubmit is wired to conv.send.
      // We verify this by calling _capturedOnSend with a message — the question form
      // calls onSubmit which internally calls conv.send, but since happy-dom won't fire form events,
      // we test the wiring by ensuring AgentChat provides a functional onSend that goes through conv.send
      // when isReview is false.
      expect(_capturedOnSend).not.toBeNull()
      await dom.act(async () => {
        _capturedOnSend!('my answer')
      })
      await flush()

      // conv.send sends → mc.sent has the message
      await waitFor(() => {
        expect(mc.sent.length).toBeGreaterThan(0)
      })
      expect(mc.sent[0].content).toBe('my answer')
    } finally {
      delete _agentStore['wi-2']
    }
  })

  test('isReview: composer send routes to onReviewFeedback, not conv.send', async () => {
    _capturedOnSend = null
    _capturedItems = []
    const dom = await installDom()
    const { window } = dom
    const mc = makeMockClient()
    const { Providers } = makeProviders(mc.client)
    const onReviewFeedback = mock(async (_msg: string) => {})

    const { root } = dom.createRoot()

    await dom.act(async () => {
      root.render(
        <Providers>
          <AgentChat
            dependencies={{ ChatViewComponent: TestChatView }}
            agentId="a1"
            isReview
            onReviewFeedback={onReviewFeedback}
          />
        </Providers>
      )
    })
    await flush()

    expect(_capturedOnSend).not.toBeNull()
    await dom.act(async () => {
      _capturedOnSend!('please revise')
    })
    await flush()

    // onReviewFeedback was called, NOT conv.send
    await waitFor(() => {
      expect(onReviewFeedback).toHaveBeenCalledWith('please revise')
    })
    // conv.send was NOT called
    expect(mc.sent.length).toBe(0)
  })

  test('open async question renders a composer banner without an inline chat card', async () => {
    _capturedOnSend = null
    _capturedItems = []
    // Populate the open questions mock
    ;(_openQuestions as unknown[]).length = 0
    ;(_openQuestions as unknown[]).push({
      id: 'q-async-1',
      agentId: 'a1',
      status: 'open',
      answer: null,
      createdAt: new Date(),
      questionData: {
        questions: [{ id: 'qa1', question: 'Pick a color?', type: 'text' }],
      },
    })
    try {
      const dom = await installDom()
      const { window } = dom
      const mc = makeMockClient()
      const { Providers, qc } = makeProviders(mc.client)
      const { root } = dom.createRoot()

      await dom.act(async () => {
        root.render(
          <Providers>
            <AgentChat dependencies={{ ChatViewComponent: TestChatView }} agentId="a1" />
          </Providers>
        )
      })

      await waitFor(
        () => {
          const banner = window.document.querySelector('[data-testid="sticky-after-messages"]')
          expect(banner?.textContent).toContain('1 pending question')
        },
        { timeout: 3000 }
      )

      // Only a one-line preview floats in the pending-questions row; the question form stays out of the transcript.
      const after = window.document.querySelector('[data-testid="after-messages"]')
      expect(after?.textContent).not.toContain('Pick a color?')
      expect(window.document.querySelector('[aria-label="Suggested replies"]')).toBeNull()
      expect(window.document.querySelector('textarea')).toBeNull()

      const bannerButton = window.document.querySelector('[data-testid="sticky-after-messages"] button')
      // ChatView's floating slot passes clicks through to the messages; the banner takes them back.
      expect(bannerButton?.classList.contains('pointer-events-auto')).toBe(true)
      await dom.act(async () => {
        bannerButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
      })
      expect(window.document.querySelector('[role="dialog"]')?.textContent).toContain('Pick a color?')

      // An answered event from another user invalidates this query; the refetch removes the banner and modal live.
      _openQuestions = []
      await dom.act(async () => {
        await qc.invalidateQueries({ queryKey: queryKeys.agentQuestions.all })
      })
      await waitFor(() => {
        expect(window.document.querySelector('[data-testid="sticky-after-messages"]')?.textContent).toBe('')
        expect(window.document.querySelector('[role="dialog"]')).toBeNull()
      })
    } finally {
      ;(_openQuestions as unknown[]).length = 0
    }
  })

  for (const initiallyFails of [false, true]) {
    test(`question hydration waits for data after initial ${initiallyFails ? 'error' : 'loading'}`, async () => {
      const dom = await installDom()
      const mc = makeMockClient()
      let resolve!: (questions: unknown[]) => void
      let reject!: (error: Error) => void
      const initial = new Promise<unknown[]>((res, rej) => {
        resolve = res
        reject = rej
      })
      const { Providers, qc } = makeProviders(mc.client, () => initial)
      const key = queryKeys.agentQuestions.byAgent('a1', 'open')
      const question = {
        id: 'hydrated',
        agentId: 'a1',
        status: 'open',
        questionData: { questions: [{ id: 'item', question: 'Historical question?', type: 'text' }] },
      }
      const { root } = dom.createRoot()
      await dom.act(async () =>
        root.render(
          <Providers>
            <AgentChat agentId="a1" dependencies={{ ChatViewComponent: TestChatView }} />
          </Providers>
        )
      )
      await flush()
      expect(dom.window.document.querySelector('[role="dialog"]')).toBeNull()
      if (initiallyFails) {
        await dom.act(async () => reject(new Error('Offline')))
        await waitFor(() => expect(qc.getQueryState(key)?.status).toBe('error'))
        await dom.act(async () => qc.setQueryData(key, [question]))
      } else {
        await dom.act(async () => resolve([question]))
      }
      await waitFor(() => expect(dom.window.document.body.textContent).toContain('1 pending question'))
      expect(dom.window.document.querySelector('[role="dialog"]')).toBeNull()
      await dom.act(async () => qc.setQueryData(key, [{ ...question, id: 'live' }]))
      await waitFor(() =>
        expect(dom.window.document.querySelector('[role="dialog"][data-state="open"]')).not.toBeNull()
      )
    })
  }

  test('navigation resets question state and ignores previous-agent placeholder data', async () => {
    const dom = await installDom()
    const mc = makeMockClient()
    let resolve!: (questions: unknown[]) => void
    const loading = new Promise<unknown[]>((res) => {
      resolve = res
    })
    const { Providers, qc } = makeProviders(mc.client, () => loading)
    qc.setQueryDefaults(queryKeys.agentQuestions.all, { placeholderData: keepPreviousData, staleTime: Infinity })
    const question = (id: string, agentId: string) => ({
      id,
      agentId,
      status: 'open',
      questionData: { questions: [{ id: 'item', question: `${id}?`, type: 'text' }] },
    })
    const aKey = queryKeys.agentQuestions.byAgent('a1', 'open')
    const bKey = queryKeys.agentQuestions.byAgent('a2', 'open')
    qc.setQueryData(aKey, [question('a-history', 'a1')])
    const { root } = dom.createRoot()
    const render = async (agentId: string) => {
      await dom.act(async () =>
        root.render(
          <Providers>
            <AgentChat agentId={agentId} dependencies={{ ChatViewComponent: TestChatView }} />
          </Providers>
        )
      )
      await flush()
    }
    const dialog = () => dom.window.document.querySelector('[role="dialog"][data-state="open"]')
    await render('a1')
    expect(dialog()).toBeNull()
    await dom.act(async () => qc.setQueryData(aKey, [question('a-live', 'a1')]))
    await waitFor(() => expect(dialog()?.textContent).toContain('a-live?'))
    await render('a2')
    expect(dialog()).toBeNull()
    expect(dom.window.document.querySelector('[data-testid="sticky-after-messages"]')?.textContent).toBe('')
    // Even a transient mis-scoped response must not establish this chat's baseline.
    await dom.act(async () => qc.setQueryData(bKey, [question('a-history', 'a1')]))
    await flush()
    expect(dom.window.document.querySelector('[data-testid="sticky-after-messages"]')?.textContent).toBe('')
    await dom.act(async () => resolve([question('b-history', 'a2')]))
    await waitFor(() => expect(dom.window.document.body.textContent).toContain('1 pending question'))
    expect(dialog()).toBeNull()
    await dom.act(async () => qc.setQueryData(bKey, [question('b-live', 'a2')]))
    await waitFor(() => expect(dialog()?.textContent).toContain('b-live?'))
    // Returning to a cached chat is history, not another live arrival.
    await render('a1')
    expect(dialog()).toBeNull()
    await dom.act(async () => qc.setQueryData(aKey, [question('a-live', 'a1')]))
    await flush()
    expect(dialog()).toBeNull()
    await dom.act(async () => qc.setQueryData(aKey, [question('a-later', 'a1')]))
    await waitFor(() => expect(dialog()?.textContent).toContain('a-later?'))
  })

  test('squad-less agent questions use the scoped fallback to become live without an event', async () => {
    _agentStore['personal-agent'] = {
      id: 'personal-agent',
      terminatedAt: null,
      status: 'running',
      squadId: null,
    }
    _openQuestions = []
    _agentQuestionFetchCount = 0
    try {
      const dom = await installDom()
      const { window } = dom
      const mc = makeMockClient()
      const { Providers, qc } = makeProviders(mc.client)
      const { root } = dom.createRoot()

      await dom.act(async () => {
        root.render(
          <Providers>
            <AgentChat
              dependencies={{ ChatViewComponent: TestChatView, pendingQuestionsFallbackIntervalMs: 20 }}
              agentId="personal-agent"
            />
          </Providers>
        )
      })
      await waitFor(() =>
        expect(qc.getQueryState(queryKeys.agentQuestions.byAgent('personal-agent', 'open'))?.status).toBe('success')
      )
      await flush()
      const initialFetchCount = _agentQuestionFetchCount
      await dom.act(async () => {
        _openQuestions = [
          {
            id: 'personal-question',
            agentId: 'personal-agent',
            status: 'open',
            questionData: { questions: [{ id: 'item-1', question: 'Personal question?', type: 'text' }] },
          },
        ]
        await waitFor(() => expect(_agentQuestionFetchCount).toBeGreaterThan(initialFetchCount), { timeout: 1000 })
      })
      // The fallback poll has started its refetch; React Query delivers the answer on a later notify
      // tick, so wait for the render rather than assuming it landed with the request.
      await waitFor(
        () =>
          expect(window.document.querySelector('[data-testid="sticky-after-messages"]')?.textContent).toContain(
            '1 pending question'
          ),
        { timeout: 1000 }
      )
      expect(window.document.querySelector('[role="dialog"]')?.textContent).toContain('Personal question?')
      expect(_agentQuestionFetchCount).toBeGreaterThan(1)
      await dom.act(async () => root.unmount())
    } finally {
      delete _agentStore['personal-agent']
      _openQuestions = []
    }
  })

  test('squad agents do not use the squad-less fallback poll', async () => {
    _agentStore['squad-agent'] = {
      id: 'squad-agent',
      terminatedAt: null,
      status: 'running',
      squadId: 'squad-1',
    }
    _openQuestions = []
    _agentQuestionFetchCount = 0
    try {
      const dom = await installDom()
      const { window } = dom
      const mc = makeMockClient()
      const { Providers } = makeProviders(mc.client)
      const { root } = dom.createRoot()

      await dom.act(async () => {
        root.render(
          <Providers>
            <AgentChat
              dependencies={{ ChatViewComponent: TestChatView, pendingQuestionsFallbackIntervalMs: 20 }}
              agentId="squad-agent"
            />
          </Providers>
        )
      })
      await waitFor(() => expect(_agentQuestionFetchCount).toBe(1))
      await flush(80)
      expect(_agentQuestionFetchCount).toBe(1)
    } finally {
      delete _agentStore['squad-agent']
      _openQuestions = []
    }
  })

  test('deliveryMode defaults to steer and is forwarded to ChatView', async () => {
    _capturedDeliveryMode = null
    _capturedOnDeliveryModeChange = null
    const dom = await installDom()
    const { window } = dom
    const mc = makeMockClient()
    const { Providers } = makeProviders(mc.client)

    const { root } = dom.createRoot()

    await dom.act(async () => {
      root.render(
        <Providers>
          <AgentChat dependencies={{ ChatViewComponent: TestChatView }} agentId="a1" />
        </Providers>
      )
    })
    await flush()

    // deliveryMode 'steer' is forwarded to ChatView
    expect(_capturedDeliveryMode).toBe('steer')
    // onDeliveryModeChange is also provided
    expect(_capturedOnDeliveryModeChange).not.toBeNull()

    // Toggling deliveryMode updates the captured value on next render
    await dom.act(async () => {
      _capturedOnDeliveryModeChange!('follow-up')
    })
    await flush()
    expect(_capturedDeliveryMode).toBe('follow-up')
  })

  test('a paused draft to a working agent pre-selects the suggested mode; sending resets it', async () => {
    const dom = await installDom()
    const mc = makeMockClient()
    const asked: string[] = []
    const { Providers } = makeProviders(mc.client, undefined, {
      getDeliverySuggestion: async (_id, draft) => {
        asked.push(draft)
        return { suggestion: 'follow-up', related: 0.1, now: 0.2 }
      },
    })
    const { root } = dom.createRoot()
    await dom.act(async () => {
      root.render(
        <Providers>
          <AgentChat dependencies={{ ChatViewComponent: TestChatView }} agentId="a1" />
        </Providers>
      )
    })
    await flush()
    // Idle: typing asks nothing.
    await dom.act(async () => _capturedOnDraftChange!('book the offsite in lisbon'))
    await dom.act(async () => _capturedOnDraftChange!(''))
    expect(asked).toEqual([])

    await dom.act(async () => {
      mc.emit({ type: 'agent', agentId: 'a1' })
      mc.emit({ type: 'text', text: 'Working on the login form', streamGroupId: 'S' })
    })
    await waitFor(() => expect(_capturedItems.some((item) => item.kind === 'streaming')).toBe(true))

    await dom.act(async () => _capturedOnDraftChange!('book the offsite in lisbon'))
    // Waits for the 400ms typing pause, then applies the confident answer.
    await waitFor(() => expect(_capturedDeliveryMode).toBe('follow-up'))
    expect(_capturedSuggestedDelivery).toEqual({ mode: 'follow-up', now: false })
    expect(asked).toEqual(['book the offsite in lisbon'])

    await dom.act(async () => {
      await _capturedOnSend!('book the offsite in lisbon')
      _capturedOnDraftChange!('')
    })
    // Sent with the mode shown.
    expect(mc.sent.at(-1)).toMatchObject({ content: 'book the offsite in lisbon', deliveryMode: 'follow-up' })
    expect(_capturedDeliveryMode).toBe('steer')
    expect(_capturedSuggestedDelivery).toBeNull()
  })

  test('waiting-input with inputDisabled: question form submit button is disabled', async () => {
    _capturedOnSend = null
    _capturedAfterMessages = null
    _agentStore['wi-rbac'] = {
      id: 'wi-rbac',
      terminatedAt: null,
      status: 'waiting-input',
      questionData: {
        questions: [{ id: 'q1', question: 'Confirm action?', type: 'text' }],
      },
    }
    try {
      const dom = await installDom()
      const { window } = dom
      const mc = makeMockClient()
      const { Providers } = makeProviders(mc.client)
      const { root } = dom.createRoot()

      await dom.act(async () => {
        root.render(
          <Providers>
            <AgentChat dependencies={{ ChatViewComponent: TestChatView }} agentId="wi-rbac" inputDisabled={true} />
          </Providers>
        )
      })

      // Wait for the question form to appear
      await waitFor(
        () => {
          const after = window.document.querySelector('[data-testid="after-messages"]')
          expect(after?.textContent).toContain('Confirm action?')
        },
        { timeout: 3000 }
      )

      // The Submit Answer button should be disabled when inputDisabled=true
      await waitFor(
        () => {
          const after = window.document.querySelector('[data-testid="after-messages"]')
          const buttons = after?.querySelectorAll('button')
          const submitBtn = Array.from(buttons ?? []).find((b) => b.textContent?.includes('Submit Answer'))
          expect(submitBtn).not.toBeUndefined()
          expect(submitBtn?.disabled).toBe(true)
        },
        { timeout: 3000 }
      )
    } finally {
      delete _agentStore['wi-rbac']
    }
  })

  test('inputDisabled=true: onStop and onCancelQueue passed to ChatView are undefined', async () => {
    const dom = await installDom()
    const { window } = dom
    const mc = makeMockClient()
    const { Providers } = makeProviders(mc.client)

    const { root } = dom.createRoot()

    // inputDisabled=true → onStop and onCancelQueue must be undefined
    await dom.act(async () => {
      root.render(
        <Providers>
          <AgentChat dependencies={{ ChatViewComponent: TestChatView }} agentId="a1" inputDisabled={true} />
        </Providers>
      )
    })
    await flush()

    expect(_capturedOnStop).toBeUndefined()
    expect(_capturedOnCancelQueue).toBeUndefined()

    // Now test inputDisabled=false → onStop and onCancelQueue must be functions
    const { root: root2 } = dom.createRoot()

    await dom.act(async () => {
      root2.render(
        <Providers>
          <AgentChat dependencies={{ ChatViewComponent: TestChatView }} agentId="a1" inputDisabled={false} />
        </Providers>
      )
    })
    await flush()

    expect(typeof _capturedOnStop).toBe('function')
    expect(typeof _capturedOnCancelQueue).toBe('function')
  })

  test('compactionState: renders compaction banner in afterMessages', async () => {
    _capturedAfterMessages = null
    const dom = await installDom()
    const { window } = dom
    const mc = makeMockClient()
    const { Providers } = makeProviders(mc.client)

    const { root } = dom.createRoot()

    await dom.act(async () => {
      root.render(
        <Providers>
          <AgentChat dependencies={{ ChatViewComponent: TestChatView }} agentId="a1" />
        </Providers>
      )
    })
    await flush()

    // Emit compaction_start so the hook sets compactionState
    await dom.act(async () => {
      mc.emit({ type: 'compaction_start', reason: 'auto' })
    })
    await flush()

    // afterMessages should contain the compaction banner text
    await waitFor(
      () => {
        const after = window.document.querySelector('[data-testid="after-messages"]')
        expect(after?.textContent).toContain('Compacting context')
        const banner = after?.querySelector('.border-status-attention-border')
        expect(banner?.className).toContain('bg-status-attention-surface')
        expect(banner?.className).toContain('text-status-attention-fg')
        expect(banner?.className).not.toContain('blue')
      },
      { timeout: 3000 }
    )
  })

  test('isReview: ChatView receives sendLabel="Send Feedback"', async () => {
    _capturedSendLabel = undefined
    const dom = await installDom()
    const { window } = dom
    const mc = makeMockClient()
    const { Providers } = makeProviders(mc.client)
    const onReviewFeedback = mock(async (_msg: string) => {})

    const { root } = dom.createRoot()

    await dom.act(async () => {
      root.render(
        <Providers>
          <AgentChat
            dependencies={{ ChatViewComponent: TestChatView }}
            agentId="a1"
            isReview
            onReviewFeedback={onReviewFeedback}
          />
        </Providers>
      )
    })
    await flush()

    expect(_capturedSendLabel).toBe('Send Feedback')
  })

  // Subagents are a separate tab owned by the page wrappers (SquadAgentThreads, …).
  // AgentChat must NOT render its own SubagentsInlinePanel: doing so put the subagent menu below
  // the composer, broke the chat's full height, and — because the panel renders AgentChat again —
  // recursed, with each nested instance fighting over the ?subagent URL param (History API loop).
  test('does not render an inline subagents panel', async () => {
    const dom = await installDom()
    const { window } = dom
    const mc = makeMockClient()
    const { Providers } = makeProviders(mc.client)

    const { root, container } = dom.createRoot()

    await dom.act(async () => {
      root.render(
        <Providers>
          <AgentChat dependencies={{ ChatViewComponent: TestChatView }} agentId="a1" />
        </Providers>
      )
    })
    await flush()

    expect(container.querySelector('[data-testid="subagents-panel"]')).toBeNull()
  })
})

describe('Assistant launcher sends', () => {
  test('starts a new conversation with its message exactly once across rerenders', async () => {
    const dom = await installDom()
    const mc = makeMockClient()
    const { Providers, qc } = makeProviders(mc.client)
    qc.setQueryData(queryKeys.system.pause(), { effective: false })
    const { root } = dom.createRoot()
    const render = (disabled = false) => (
      <Providers>
        <AgentChat
          dependencies={{ ChatViewComponent: TestChatView }}
          scope={{ type: 'system-manager' }}
          initialMessage={{ content: 'Summarize progress across my squads' }}
          inputDisabled={disabled}
        />
      </Providers>
    )
    await dom.act(async () => root.render(render(true)))
    expect(mc.chatSent).toHaveLength(0)
    await dom.act(async () => root.render(render()))
    await waitFor(() => expect(mc.chatSent).toHaveLength(1))
    expect(mc.chatSent[0]).toMatchObject({
      message: 'Summarize progress across my squads',
      scope: { type: 'system-manager' },
    })
    await dom.act(async () => root.render(render()))
    expect(mc.chatSent).toHaveLength(1)
    expect(
      _capturedItems.some((item) => item.kind === 'pending' && item.content === 'Summarize progress across my squads')
    ).toBe(true)
  })

  test('keeps a failed initial send visible for retry without silently resending it', async () => {
    const dom = await installDom()
    const mc = makeMockClient()
    const rejected = mock(async () => {
      throw new Error('Unavailable')
    })
    mc.client.chat.sendChatMessage = rejected
    const { Providers, qc } = makeProviders(mc.client)
    qc.setQueryData(queryKeys.system.pause(), { effective: false })
    const { root } = dom.createRoot()
    await dom.act(async () =>
      root.render(
        <Providers>
          <AgentChat
            dependencies={{ ChatViewComponent: TestChatView }}
            scope={{ type: 'system-manager' }}
            initialMessage={{ content: 'Keep this request' }}
          />
        </Providers>
      )
    )
    await waitFor(() =>
      expect(
        _capturedItems.some(
          (item) => item.kind === 'pending' && item.content === 'Keep this request' && item.status === 'failed'
        )
      ).toBe(true)
    )
    expect(rejected).toHaveBeenCalledTimes(1)
  })
})

test('an editor preparation failure keeps the initial prompt retryable without dispatching it', async () => {
  const dom = await installDom()
  const mc = makeMockClient()
  const { Providers, qc } = makeProviders(mc.client)
  qc.setQueryData(queryKeys.system.pause(), { effective: false })
  const { root, container } = dom.createRoot()
  const beforeSend = mock(async () => {})
  beforeSend.mockImplementationOnce(async () => {
    throw new Error('Draft changed; retry')
  })
  await dom.act(async () =>
    root.render(
      <Providers>
        <AgentChat
          dependencies={{ ChatViewComponent: TestChatView }}
          scope={{ type: 'system-manager' }}
          initialMessage={{ content: 'Edit this draft' }}
          beforeSend={beforeSend}
        />
      </Providers>
    )
  )
  expect(mc.chatSent).toHaveLength(0)
  expect(container.textContent).toContain('Draft changed; retry')
  const retry = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Retry sending')!
  await dom.act(async () => retry.click())
  await waitFor(() => expect(mc.chatSent).toHaveLength(1))
  expect(mc.chatSent[0]!.message).toBe('Edit this draft')
  expect(container.textContent).not.toContain('Draft changed; retry')
})

test('mounted web conversation preserves live response through repeated leading-flush catchup', async () => {
  const dom = await installDom()
  const mc = makeMockClient()
  mc.client.agents.getMessages = async () => ({
    messages: [
      {
        id: 'm',
        agentId: 'a1',
        role: 'assistant',
        content: 'Plan',
        pending: false,
        createdAt: new Date(),
        metadata: { streamGroupId: 'S', content: [{ type: 'thinking', id: 'p', content: 'Plan' }] },
      },
    ],
    pagination: { hasMore: false, totalCount: 1 },
  })
  mc.client.agents.getActiveExecution = async () => ({ active: true, status: 'running' })
  const { Providers } = makeProviders(mc.client)
  const snapshots: RenderItem[][] = []
  const CaptureView = (props: Parameters<typeof TestChatView>[0]) => {
    snapshots.push(props.items)
    return <TestChatView {...props} />
  }
  const { root } = dom.createRoot()
  await dom.act(async () =>
    root.render(
      <Providers>
        <AgentChat dependencies={{ ChatViewComponent: CaptureView }} agentId="a1" />
      </Providers>
    )
  )
  await flush()
  const events: import('@ficus/shared').StreamEvent[] = [
    { type: 'agent', agentId: 'a1', executionId: 'e' },
    { type: 'flush_agent' },
    { type: 'thinking', text: 'Plan', streamGroupId: 'S' },
    { type: 'thinking_end', durationMs: 1, streamGroupId: 'S' },
    { type: 'text', text: 'Visible response', streamGroupId: 'S' },
  ]
  await dom.act(async () => events.forEach(mc.emit))
  const start = snapshots.length - 1
  for (let i = 0; i < 2; i++) await dom.act(async () => mc.catchup(events))
  await dom.act(async () => mc.emit({ type: 'text', text: ' tail', streamGroupId: 'S' }))
  for (const items of snapshots.slice(start)) {
    expect(items.filter((item) => item.kind === 'working')).toHaveLength(1)
    const response = items.find((item) => item.kind === 'streaming')
    expect(
      response?.kind === 'streaming' &&
        response.blocks.some((block) => block.type === 'text' && block.content.startsWith('Visible response'))
    ).toBe(true)
  }
  expect(dom.window.document.body.textContent).toContain('Visible response tail')
})

describe('reply suggestions', () => {
  const chatHistory = (metadata: Record<string, unknown> = { replySuggestions: ['Yes, start it', 'Not now'] }) => ({
    messages: [
      {
        id: 'h1',
        agentId: 'rs-1',
        role: 'human',
        content: 'The export crashes.',
        pending: false,
        createdAt: new Date('2026-10-14T12:00:00Z'),
        metadata: { source: 'user_chat', sender: { userId: 'u', name: 'Pat' } },
      },
      {
        id: 'a1',
        agentId: 'rs-1',
        role: 'assistant',
        content: 'Found it. Want me to open a work stream?',
        pending: false,
        createdAt: new Date('2026-10-14T12:00:05Z'),
        metadata,
      },
    ],
    pagination: { hasMore: false, totalCount: 2 },
  })

  async function renderSuggestionChat({
    status = 'idle',
    questionData = null,
    metadata,
  }: { status?: string; questionData?: unknown; metadata?: Record<string, unknown> } = {}) {
    _agentStore['rs-1'] = { id: 'rs-1', terminatedAt: null, status, questionData }
    const dom = await installDom()
    const mc = makeMockClient()
    mc.client.agents.getMessages = async () => chatHistory(metadata) as never
    const { Providers } = makeProviders(mc.client)
    const { root } = dom.createRoot()
    await dom.act(async () =>
      root.render(
        <Providers>
          <AgentChat dependencies={{ ChatViewComponent: TestChatView }} agentId="rs-1" />
        </Providers>
      )
    )
    // The transcript, the agent and its open questions have all loaded.
    const settled = async () => {
      await waitFor(() => expect(_capturedItems.some((item) => item.id === 'a1')).toBe(true))
      await waitFor(() => expect(_agentQuestionFetchCount).toBeGreaterThan(0))
      await flush(60)
    }
    // The replies float with the question banner at the end of the transcript.
    const floating = () => dom.window.document.querySelector('[data-testid="sticky-after-messages"]')!
    const chip = (label: string) =>
      [...floating().querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === label)
    return { dom, mc, chip, floating, settled }
  }

  afterEach(() => {
    _openQuestions = []
    _agentQuestionFetchCount = 0
    delete _agentStore['rs-1']
  })

  test('the latest agent message’s replies float at the end of the transcript; a tap sends one and they go', async () => {
    const { dom, mc, chip } = await renderSuggestionChat()
    await waitFor(() => expect(chip('Yes, start it')).toBeDefined())
    expect(chip('Not now')).toBeDefined()
    await dom.act(async () => chip('Yes, start it')!.click())
    await waitFor(() => expect(mc.sent.map((sent) => sent.content)).toEqual(['Yes, start it']))
    await waitFor(() => expect(chip('Not now')).toBeUndefined())
  })

  test('Shift+click fills the composer instead of sending', async () => {
    const { dom, mc, chip } = await renderSuggestionChat()
    await waitFor(() => expect(chip('Not now')).toBeDefined())
    await dom.act(async () => {
      chip('Not now')!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, shiftKey: true }) as never)
    })
    expect(_capturedComposerDraft?.text).toBe('Not now')
    expect(mc.sent).toHaveLength(0)
  })

  test('hidden once the user starts typing, and back when the draft is cleared', async () => {
    const { dom, chip } = await renderSuggestionChat()
    await waitFor(() => expect(chip('Not now')).toBeDefined())
    await dom.act(async () => _capturedOnDraftChange?.('Yes, but'))
    expect(chip('Not now')).toBeUndefined()
    await dom.act(async () => _capturedOnDraftChange?.(''))
    expect(chip('Not now')).toBeDefined()
  })

  test('hidden while the agent has open questions', async () => {
    _openQuestions = [{ id: 'q', agentId: 'rs-1', status: 'open', questionData: { questions: [] } }]
    const { floating, settled } = await renderSuggestionChat()
    await settled()
    expect(floating().querySelector('[aria-label="Suggested replies"]')).toBeNull()
  })

  test('hidden beside a question card', async () => {
    const { floating, settled } = await renderSuggestionChat({
      status: 'waiting-input',
      questionData: { questions: [{ id: 'q1', question: 'Which region?', type: 'text' }] },
    })
    await settled()
    expect(floating().querySelector('[aria-label="Suggested replies"]')).toBeNull()
  })

  test('nothing for a message without suggestions', async () => {
    const { floating, settled } = await renderSuggestionChat({ metadata: {} })
    await settled()
    expect(floating().querySelector('[aria-label="Suggested replies"]')).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// Held messages: what is recorded for a parked agent appears live, over the realtime channel.
// ---------------------------------------------------------------------------

describe('held messages on a parked stream', () => {
  type Held = import('@ficus/shared').AgentAwaitingCapacity
  const capacity = {
    state: 'waiting_for_capacity' as const,
    since: null,
    position: 2,
    queueLength: 3,
    pendingCount: 1,
    started: true,
  }
  const answerItem = {
    id: 'arrival-answer',
    kind: 'answer' as const,
    origin: 'person' as const,
    arrivedAt: '2026-12-09T06:00:00.000Z',
    senderDisplay: 'Noah',
    subject: 'Answer: Pick a color?',
    preview: 'Blue',
  }
  const eventItem = {
    id: 'arrival-ci',
    kind: 'code-host-event' as const,
    origin: 'external' as const,
    arrivedAt: '2026-12-09T06:01:00.000Z',
    senderDisplay: 'GitHub',
    subject: 'CI failed on PR 12',
    preview: 'typecheck failed',
  }

  test('an answer and a GitHub event appear the moment they are recorded, and clear on admission, without a reload', async () => {
    type Callback = (entry: { event: string; data: unknown }) => void
    const topics = new Map<string, Callback>()
    const subscribe = (topic: string, callback: Callback) => {
      topics.set(topic, callback)
      return () => topics.delete(topic)
    }
    let held: Held | null = null
    let heldFetches = 0
    _agentStore['parked-1'] = { id: 'parked-1', terminatedAt: null, status: 'idle', squadId: 's1', questionData: null }
    _openQuestions = [
      {
        id: 'q-parked',
        agentId: 'parked-1',
        status: 'open',
        createdAt: new Date(),
        questionData: { questions: [{ id: 'color', question: 'Pick a color?', type: 'text' }] },
      },
    ]
    const dom = await installDom()
    const { window } = dom
    const { QueryInvalidator } = await import('./QueryInvalidator')
    const mc = makeMockClient()
    const { Providers, qc } = makeProviders(mc.client, undefined, {
      getAgentAwaitingCapacity: async () => {
        heldFetches += 1
        return held
      },
    })
    const { root } = dom.createRoot()
    const kinds = () =>
      [...window.document.querySelectorAll('[data-kind]')].map((node) => node.getAttribute('data-kind'))
    const frame = async (topic: string, event: string, data: unknown) => {
      await dom.act(async () => topics.get(topic)!({ event, data }))
    }

    await dom.act(async () => {
      root.render(
        <Providers>
          <QueryInvalidator dependencies={{ queryClient: qc, subscribe }} />
          <AgentChat dependencies={{ ChatViewComponent: TestChatView }} agentId="parked-1" />
        </Providers>
      )
    })
    await waitFor(() => expect(heldFetches).toBe(1))
    expect(kinds()).not.toContain('held')

    // The person answers while the squad is full: the server records the answer for the agent and
    // closes the question. Both arrive as realtime frames; nothing reloads the chat.
    held = { workStreamId: 'ws-parked', capacity, items: [answerItem] }
    _openQuestions = []
    await frame('workStreamArrivals', 'workStreamArrivals.changed', {
      workStreamId: 'ws-parked',
      squadId: 's1',
      agentIds: ['parked-1'],
      parked: true,
    })
    await frame('agents', 'agent-question.answered', { agentId: 'parked-1' })
    await waitFor(() => expect(kinds()).toEqual(['held', 'held-item']))
    const header = _capturedItems.find((item) => item.kind === 'held')
    expect(header).toMatchObject({ label: '1 message held until this work stream has capacity (2 of 3)' })
    expect(_capturedItems.find((item) => item.kind === 'held-item')).toMatchObject({ item: { kind: 'answer' } })
    // The question card is gone because the answer was received, not lost: the held entry stands in.
    await waitFor(() =>
      expect(window.document.querySelector('[data-testid="sticky-after-messages"]')?.textContent).toBe('')
    )

    // A failed CI run on the parked stream joins it as its own entry, live.
    held = { workStreamId: 'ws-parked', capacity: { ...capacity, pendingCount: 2 }, items: [answerItem, eventItem] }
    await frame('workStreamArrivals', 'workStreamArrivals.changed', {
      workStreamId: 'ws-parked',
      squadId: 's1',
      agentIds: ['parked-1'],
      parked: true,
    })
    await waitFor(() => expect(kinds()).toEqual(['held', 'held-item', 'held-item']))
    expect(_capturedItems.map((item) => item.id)).toEqual([
      '__held_capacity__',
      'held:arrival-answer',
      'held:arrival-ci',
    ])

    // Admission: the stream update clears the line live; the batch arrives as ordinary messages.
    held = null
    await frame('workstreams', 'workStream.updated', { workStreamId: 'ws-parked', squadId: 's1' })
    await waitFor(() => expect(kinds()).not.toContain('held'))
    delete _agentStore['parked-1']
  })

  test('an agent outside any squad is never asked for held messages', async () => {
    let heldFetches = 0
    _agentStore['personal-1'] = {
      id: 'personal-1',
      terminatedAt: null,
      status: 'idle',
      squadId: null,
      questionData: null,
    }
    const dom = await installDom()
    const mc = makeMockClient()
    const { Providers } = makeProviders(mc.client, undefined, {
      getAgentAwaitingCapacity: async () => {
        heldFetches += 1
        return null
      },
    })
    const { root } = dom.createRoot()
    await dom.act(async () => {
      root.render(
        <Providers>
          <AgentChat dependencies={{ ChatViewComponent: TestChatView }} agentId="personal-1" />
        </Providers>
      )
    })
    await flush(60)
    expect(heldFetches).toBe(0)
    delete _agentStore['personal-1']
  })
})
