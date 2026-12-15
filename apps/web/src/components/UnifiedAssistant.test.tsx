import { useContext, useLayoutEffect } from 'react'
import { ChatFullscreenContext } from './ChatFullscreenContext'
import { useAssistantPageNavigation } from '../hooks/useAssistantPageNavigation'
import { expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Link, MemoryRouter, Route, Routes, useLocation, useNavigate, type NavigateFunction } from 'react-router'
import { ASSISTANT_AGENT_ROUTE } from '@ficus/shared'
import { PermissionsProvider } from '../hooks/usePermissions'
import { ThemeProvider } from '../providers/ThemeProvider'
import { acquireDomHarness } from '../test/domHarness'
import { apiUnavailable } from '../test/apiMock'
import { integrationQueries, queries } from '../queryOptions'
import { UnifiedAssistant } from './UnifiedAssistant'
import { AppHeader } from './AppNav'
import { InboxPopupProvider } from './InboxPopupProvider'
import { assistantQueries } from '../queryOptions'
import { assistantQueryKeys } from '../queryKeys'
import { agentChatPath } from '../lib/entityReference'
import { assistantAgentDestination } from '../lib/assistantAgentDestination'
import { AssistantAgentRedirect } from './AssistantAgentRedirect'

test('the assistant nav button toggles the panel like its keyboard shortcut while explicit open stays idempotent', async () => {
  const dom = await acquireDomHarness({ url: 'http://localhost/' })
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  for (const [key, value] of [
    [queries.voice.status().queryKey, { enabled: false }],
    [queries.inbox.mineCount().queryKey, { count: 0 }],
    [queries.squads.list().queryKey, []],
    [queries.squads.activeWorkStreams().queryKey, []],
    [queries.squads.recentDoneWorkStreams().queryKey, { items: [], hasMore: false, nextCursor: null, totalCount: 0 }],
    [queries.agents.list({ agentTypeId: 'consultant' }).queryKey, []],
    [queries.actions.pending().queryKey, []],
    [integrationQueries.catalog().queryKey, { integrations: [] }],
  ] as const)
    cache.setQueryData(key, value)
  let search = ''
  function Probe() {
    search = useLocation().search
    return null
  }
  const { root } = dom.createRoot()
  try {
    await dom.act(async () =>
      root.render(
        <QueryClientProvider client={cache}>
          <ThemeProvider>
            <MemoryRouter initialEntries={['/settings?section=providers']}>
              <PermissionsProvider
                usePermissions={() => ({ can: () => false, permissions: [], isLoading: false, isError: false })}
              >
                <InboxPopupProvider>
                  <AppHeader usePendingActions={() => ({ data: [] })} />
                </InboxPopupProvider>
                <UnifiedAssistant dependencies={{ ConversationComponent: () => <div data-conversation /> }} />
                <Probe />
              </PermissionsProvider>
            </MemoryRouter>
          </ThemeProvider>
        </QueryClientProvider>
      )
    )
    const button = document.querySelector('button[aria-label="Assistant"]') as HTMLButtonElement
    const panel = document.querySelector('[role="dialog"][aria-label="Assistant"]') as HTMLDivElement
    expect(panel.hidden).toBe(true)
    await dom.act(async () => button.click())
    expect(panel.hidden).toBe(false)
    expect(button.getAttribute('aria-expanded')).toBe('true')
    // Like a farm chat window: a corner resize handle and a layout menu in the header.
    expect(panel.querySelector('button[aria-label="Resize assistant"]')).not.toBeNull()
    expect(panel.querySelector('button[aria-label="Arrange assistant"]')?.getAttribute('aria-haspopup')).toBe('menu')
    await dom.act(async () => window.dispatchEvent(new Event('open-ficus-assistant')))
    expect(panel.hidden).toBe(false)
    await dom.act(async () => button.click())
    expect(panel.hidden).toBe(true)
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(search).toBe('?section=providers')
    await dom.act(async () =>
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }))
    )
    expect(panel.hidden).toBe(false)
    await dom.act(async () => button.click())
    expect(panel.hidden).toBe(true)
  } finally {
    await dom.cleanup()
    cache.clear()
  }
})

test('assistant-driven navigation keeps the text conversation visible on the destination page', async () => {
  const dom = await acquireDomHarness({ url: 'http://localhost/' })
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  cache.setQueryData(queries.voice.status().queryKey, { enabled: false })
  cache.setQueryData(queries.squads.list().queryKey, [])
  let location = ''
  function Conversation() {
    const navigate = useAssistantPageNavigation()
    const current = useLocation()
    location = current.pathname + current.search
    return <button onClick={() => navigate('/settings?section=workflows')}>Open workflows</button>
  }
  const { root } = dom.createRoot()
  try {
    await dom.act(async () =>
      root.render(
        <QueryClientProvider client={cache}>
          <MemoryRouter initialEntries={['/settings?section=providers&chat=open&assistantConversation=existing']}>
            <PermissionsProvider
              usePermissions={() => ({ can: () => false, permissions: [], isLoading: false, isError: false })}
            >
              <UnifiedAssistant dependencies={{ ConversationComponent: Conversation }} />
            </PermissionsProvider>
          </MemoryRouter>
        </QueryClientProvider>
      )
    )
    const panel = document.querySelector('[role="dialog"][aria-label="Assistant"]') as HTMLElement
    expect(panel.hidden).toBe(false)
    const button = [...panel.querySelectorAll('button')].find((button) => button.textContent === 'Open workflows')!
    await dom.act(async () => button.click())
    const params = new URL(location, 'http://localhost').searchParams
    expect(params.get('section')).toBe('workflows')
    expect(params.get('assistantConversation')).toBe('existing')
    expect(params.get('chat')).toBe('open')
    expect(panel.hidden).toBe(false)
    expect(panel.textContent).toContain('Open workflows')
  } finally {
    await dom.cleanup()
    cache.clear()
  }
})

test('ordinary page links never commit a closed assistant or hide its conversation while repairing the URL', async () => {
  const dom = await acquireDomHarness({ url: 'http://localhost/' })
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  cache.setQueryData(queries.voice.status().queryKey, { enabled: false })
  cache.setQueryData(queries.squads.list().queryKey, [])
  const commits: { hidden: boolean; visible: boolean; id: string }[] = []
  let current = ''
  function Conversation(props: Parameters<typeof import('./AssistantConversationView').AssistantConversationView>[0]) {
    const location = useLocation()
    current = location.pathname + location.search
    useLayoutEffect(() => {
      const panel = document.querySelector('[role="dialog"][aria-label="Assistant"]') as HTMLElement
      commits.push({ hidden: panel.hidden, visible: props.visible, id: props.id })
    })
    return <input aria-label="Retained draft" defaultValue="Keep this draft" />
  }
  const { root } = dom.createRoot()
  try {
    await dom.act(async () =>
      root.render(
        <QueryClientProvider client={cache}>
          <MemoryRouter initialEntries={['/feed?chat=open&assistantConversation=existing&commandQuery=hello']}>
            <PermissionsProvider
              usePermissions={() => ({ can: () => false, permissions: [], isLoading: false, isError: false })}
            >
              <Link to="/settings?section=providers#accounts" data-page-link>
                Settings
              </Link>
              <UnifiedAssistant dependencies={{ ConversationComponent: Conversation }} />
            </PermissionsProvider>
          </MemoryRouter>
        </QueryClientProvider>
      )
    )
    const input = document.querySelector<HTMLInputElement>('[aria-label="Retained draft"]')!
    input.focus()
    input.setSelectionRange(2, 5)
    commits.length = 0
    await dom.act(async () => document.querySelector<HTMLAnchorElement>('[data-page-link]')!.click())
    expect(current.startsWith('/settings?')).toBe(true)
    expect(new URLSearchParams(current.split('?')[1]).get('section')).toBe('providers')
    expect(new URLSearchParams(current.split('?')[1]).get('commandQuery')).toBe('hello')
    expect(commits.length).toBeGreaterThan(0)
    expect(commits.every((commit) => !commit.hidden && commit.visible && commit.id === 'existing')).toBe(true)
    expect(document.querySelector('[aria-label="Retained draft"]')).toBe(input)
    expect(input.value).toBe('Keep this draft')
    expect(document.activeElement).toBe(input)
    expect(input.selectionStart).toBe(2)
    expect(input.selectionEnd).toBe(5)
  } finally {
    await dom.cleanup()
    cache.clear()
  }
})

test('assistant links keep parent and recipient drafts through Back, Escape, refresh, and live voice', async () => {
  const dom = await acquireDomHarness({ url: 'http://localhost/' })
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  const agent = {
    id: 'manager',
    squadId: 'ficus',
    agentTypeId: 'manager',
    status: 'idle',
    metadata: { name: 'Morgan' },
  }
  for (const [key, value] of [
    [queries.voice.status().queryKey, { enabled: true }],
    [queries.squads.list().queryKey, []],
    [assistantQueries.list('', 0).queryKey, { conversations: [], hasMore: false }],
    [queries.squads.activeWorkStreams().queryKey, []],
    [queries.squads.recentDoneWorkStreams().queryKey, { items: [], hasMore: false, nextCursor: null, totalCount: 0 }],
    [queries.agents.list({ agentTypeId: 'consultant' }).queryKey, []],
    [queries.agents.detail('manager').queryKey, agent],
    [queries.actions.pending().queryKey, []],
    [integrationQueries.catalog().queryKey, { integrations: [] }],
  ] as const)
    cache.setQueryData(key, value)
  let search = ''
  let parentProps!: Parameters<typeof import('./AssistantConversationView').AssistantConversationView>[0]
  let chatProps: any
  function Conversation(props: typeof parentProps) {
    parentProps = props
    return (
      <div>
        <input
          aria-label="Assistant draft"
          data-auto-expand={String(useContext(ChatFullscreenContext))}
          defaultValue="Unsent assistant question"
        />
        <button onClick={() => props.onOpenConversation?.({ agentId: 'manager', squadId: 'ficus', label: 'Morgan' })}>
          Open manager
        </button>
      </div>
    )
  }
  function Chat(props: any) {
    chatProps = props
    return (
      <input
        aria-label="Manager draft"
        data-auto-expand={String(useContext(ChatFullscreenContext))}
        defaultValue="Unsent manager question"
      />
    )
  }
  function Probe() {
    search = useLocation().search
    return null
  }
  const { root } = dom.createRoot()
  const render = (url: string, key: string) =>
    root.render(
      <QueryClientProvider client={cache}>
        <MemoryRouter key={key} initialEntries={[url]}>
          <PermissionsProvider
            usePermissions={() => ({
              can: (p) => p === 'chat:send',
              permissions: ['chat:send'],
              isLoading: false,
              isError: false,
            })}
          >
            <UnifiedAssistant dependencies={{ ConversationComponent: Conversation, ChatComponent: Chat }} />
            <Probe />
          </PermissionsProvider>
        </MemoryRouter>
      </QueryClientProvider>
    )
  try {
    await dom.act(async () => render('/settings?section=workflows&chat=open&assistantConversation=parent', 'initial'))
    const parentInput = document.querySelector<HTMLInputElement>('[aria-label="Assistant draft"]')!
    const open = () => [...document.querySelectorAll('button')].find((b) => b.textContent === 'Open manager')!.click()
    await dom.act(async () => open())
    expect(parentProps.id).toBe('parent')
    expect(parentProps.visible).toBe(false)
    expect(chatProps.agentId).toBe('manager')
    expect(chatProps.inputDisabled).toBe(false)
    const managerInput = document.querySelector<HTMLInputElement>('[aria-label="Manager draft"]')!
    expect(parentInput.dataset.autoExpand).toBe('false')
    expect(managerInput.dataset.autoExpand).toBe('false')
    expect(new URLSearchParams(search).get('section')).toBe('workflows')
    expect(new URLSearchParams(search).get('commandStack')).toContain('parent')
    await dom.act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Back to Assistant"]')!.click())
    expect(parentProps.visible).toBe(true)
    expect(document.querySelector('[aria-label="Assistant draft"]')).toBe(parentInput)
    expect(parentInput.value).toBe('Unsent assistant question')
    await dom.act(async () => open())
    expect(document.querySelector('[aria-label="Manager draft"]')).toBe(managerInput)
    expect(managerInput.value).toBe('Unsent manager question')
    const deepLink = '/settings' + search
    await dom.act(async () => render(deepLink, 'refresh'))
    expect(parentProps.id).toBe('parent')
    expect(parentProps.existing).toBe(true)
    expect(chatProps.agentId).toBe('manager')
    await dom.act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(parentProps.visible).toBe(true)
    await dom.act(async () => parentProps.onControls({ live: true, connecting: false, startVoice: async () => {} }))
    await dom.act(async () => parentProps.onExpand())
    await dom.act(async () => open())
    expect(parentProps.id).toBe('parent')
    expect(parentProps.visible).toBe(false)
    expect(parentProps.compact).toBe(false)
    expect(chatProps.inputDisabled).toBe(false)
    expect(document.body.textContent).toContain('Talking to Assistant')
    await dom.act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Back to Assistant"]')!.click())
    expect(parentProps.visible).toBe(true)
  } finally {
    await dom.cleanup()
    cache.clear()
  }
})

test('the command panel opens, searches, and resumes saved Assistant conversations in the shared list', async () => {
  const dom = await acquireDomHarness({
    url: 'http://localhost/',
    api: {
      '/api/assistant/:id/activity': apiUnavailable,
      '/api/search': () => ({ results: [] }),
      '/api/workstreams': apiUnavailable,
      '/api/agents': apiUnavailable,
      '/api/agent-types': () => [],
    },
  })
  Object.defineProperty(dom.window, 'isSecureContext', { configurable: true, value: true })
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  const ownerUserId = '507a9ac0-164e-4f49-9441-e57522bdc52b'
  const active = '6a1c0b4e-8c2d-4f3e-9a7b-1c2d3e4f5a6b'
  const quiet = '7b2d1c5f-9d3e-4a4f-8b8c-2d3e4f5a6b7c'
  for (const [key, value] of [
    [queries.voice.status().queryKey, { enabled: true }],
    [queries.inbox.mineCount().queryKey, { count: 0 }],
    [queries.squads.list().queryKey, []],
    [queries.squads.activeWorkStreams().queryKey, []],
    [queries.squads.recentDoneWorkStreams().queryKey, { items: [], hasMore: false, nextCursor: null, totalCount: 0 }],
    [queries.agents.list({ agentTypeId: 'consultant' }).queryKey, []],
    [queries.actions.pending().queryKey, []],
    [integrationQueries.catalog().queryKey, { integrations: [] }],
    [
      assistantQueries.list('', 0).queryKey,
      {
        conversations: [
          {
            id: active,
            title: 'Hosting comparison',
            createdAt: '2026-09-15T09:00:00.000Z',
            updatedAt: '2026-09-15T10:00:00.000Z',
          },
          {
            id: quiet,
            title: 'Quiet chat',
            createdAt: '2026-09-14T09:00:00.000Z',
            updatedAt: '2026-09-14T10:00:00.000Z',
          },
        ],
        hasMore: false,
      },
    ],
    [
      assistantQueryKeys.activity(ownerUserId, 0),
      {
        totals: {
          unreadConversations: 1,
          unreadUpdates: 2,
          workingTasks: 1,
          waitingTasks: 0,
          needsInputTasks: 0,
          unavailableTasks: 0,
        },
        conversations: [
          {
            id: active,
            title: 'Hosting comparison',
            updatedAt: '2026-09-15T10:00:00.000Z',
            latestUpdateSequence: 2,
            unreadUpdates: 2,
            workingTasks: 1,
            waitingTasks: 0,
            needsInputTasks: 0,
            unavailableTasks: 0,
            latestUpdate: {
              messageId: 'm2',
              preview: 'Comparison table attached.',
              createdAt: '2026-09-15T10:00:00.000Z',
            },
          },
        ],
        hasMore: false,
      },
    ],
  ] as const)
    cache.setQueryData(key as readonly unknown[], value)
  const voiceStarts: string[] = []
  function Conversation({
    id,
    existing,
    visible,
    realtime,
    onControls,
  }: Parameters<typeof import('./AssistantConversationView').AssistantConversationView>[0]) {
    useLayoutEffect(() => {
      onControls({
        live: false,
        connecting: false,
        startVoice: async () => {
          if (realtime) voiceStarts.push(id)
        },
      })
    }, [id, onControls, realtime, visible])
    return visible ? <div data-open-conversation={existing ? id : 'draft'} /> : null
  }
  const { root } = dom.createRoot()
  try {
    await dom.act(async () =>
      root.render(
        <QueryClientProvider client={cache}>
          <MemoryRouter initialEntries={['/']}>
            <PermissionsProvider
              usePermissions={() => ({
                can: (p) => p === 'chat:send' || p === 'ai:voice',
                permissions: ['chat:send', 'ai:voice'],
                identity: { type: 'user', userId: ownerUserId },
                isLoading: false,
                isError: false,
              })}
            >
              <UnifiedAssistant dependencies={{ ConversationComponent: Conversation }} />
            </PermissionsProvider>
          </MemoryRouter>
        </QueryClientProvider>
      )
    )
    const input = () => document.querySelector<HTMLInputElement>('[role="combobox"]')!
    const rows = () => [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')]
    const selected = () => rows().find((row) => row.getAttribute('aria-selected') === 'true')
    const key = (key: string, target: EventTarget = input(), ctrlKey = false) =>
      dom.act(async () =>
        target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ctrlKey }))
      )
    const enter = () =>
      dom.act(async () => input().form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    const type = (text: string) =>
      dom.act(async () => {
        Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(input(), text)
        input().dispatchEvent(new Event('input', { bubbles: true }))
      })
    const microphone = () => document.querySelector<HTMLButtonElement>('button[aria-label="Start voice chat"]')!
    await key('k', document, true)
    expect(microphone().disabled).toBe(false)
    const field = input()
    expect(document.activeElement === field).toBe(true)
    expect(selected()).toBe(rows()[0]!)
    expect(rows()[0]!.textContent).toContain('Assistant conversations')
    expect(rows()[0]!.textContent).toContain('Hosting comparison')
    await enter()
    expect(input() === field).toBe(true)
    expect(document.activeElement === field).toBe(true)
    expect(selected()?.textContent).toContain('Hosting comparison')
    expect(rows()).toHaveLength(2)
    const [activeRow, quietRow] = rows()
    expect(activeRow!.querySelector('[aria-label="2 unread updates"]')).not.toBeNull()
    expect(activeRow!.textContent).toContain('Comparison table attached.')
    expect(activeRow!.textContent).toContain('1 working')
    expect(quietRow!.textContent).not.toContain('working')
    await enter()
    expect(document.querySelector('[data-open-conversation]')?.getAttribute('data-open-conversation')).toBe(active)
    expect(microphone().disabled).toBe(false)
    await dom.act(async () => microphone().click())
    expect(voiceStarts).toEqual([active])
    await dom.act(async () => {
      cache.setQueryData(assistantQueries.conversationActivity(ownerUserId, active).queryKey, {
        conversation: { id: active, title: 'Hosting comparison' },
        tasks: [],
        updates: [],
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(document.querySelector('[role="dialog"] header [title="Hosting comparison"]')?.textContent).toBe(
      'Hosting comparison'
    )
    await key('Escape', document)
    expect(document.activeElement === field).toBe(true)
    expect(rows()[0]!.getAttribute('aria-current')).toBe('true')
    expect(rows()[0]!.textContent).toContain('Current chat')
    await key('ArrowDown')
    expect(selected()).toBe(rows()[1]!)
    await dom.act(async () => rows()[1]!.click())
    expect(document.querySelector('[data-open-conversation]')?.getAttribute('data-open-conversation')).toBe(quiet)
    await key('Escape', document)
    expect(selected()).toBe(rows()[1]!)
    await key('Escape')
    expect(selected()?.textContent).toContain('Assistant conversations')
    expect(field.value).toBe('')
    await dom.act(async () => rows()[0]!.click())
    await dom.act(async () =>
      cache.setQueryData(assistantQueries.list('No such chat', 0).queryKey, { conversations: [], hasMore: false })
    )
    await type('No such chat')
    await dom.act(async () => {
      await Bun.sleep(275)
    })
    expect(rows()).toHaveLength(0)
    expect(document.body.textContent).toContain('No matching Assistant conversations')
    await enter()
    expect(document.querySelector('[data-open-conversation]')).toBeNull()
    await key('Escape')
    expect(field.value).toBe('')
    // Root search includes saved Assistant chats with a different label from the squad consultant.
    await dom.act(async () => {
      cache.setQueryData(assistantQueries.list('Quiet', 0).queryKey, {
        conversations: [{ id: quiet, title: 'Quiet chat', updatedAt: '2026-09-14' }],
        hasMore: false,
      })
      cache.setQueryData(queries.squads.list().queryKey, [{ id: 's1', name: 'Ficus' }])
      cache.setQueryData(queries.agents.list({ agentTypeId: 'consultant' }).queryKey, [
        {
          id: 'c1',
          agentTypeId: 'consultant',
          squadId: 's1',
          status: 'idle',
          metadata: { purpose: 'Quiet rollout' },
          createdAt: '2026-09-14',
        },
      ])
    })
    await type('Quiet')
    await dom.act(async () => {
      await Bun.sleep(275)
    })
    expect(rows().map((row) => row.textContent)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Quiet chatAssistant chat'),
        expect.stringContaining('Quiet rolloutConsultant · Ficus'),
      ])
    )
    await dom.act(async () =>
      rows()
        .find((row) => row.textContent?.includes('Quiet chat'))!
        .click()
    )
    expect(document.querySelector('[data-open-conversation]')?.getAttribute('data-open-conversation')).toBe(quiet)
    await key('Escape', document)
    expect(field.value).toBe('Quiet')
    expect(selected()?.textContent).toContain('Quiet chat')
    await type('')
    await dom.act(async () => {
      cache.setQueryData(assistantQueries.list('', 0).queryKey, { conversations: [], hasMore: false })
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(rows()[0]?.textContent).toContain('Assistant conversations')
    expect(rows()[0]?.textContent).not.toContain('Hosting comparison')
    await enter()
    expect(rows()).toHaveLength(0)
    expect(document.body.textContent).toContain('No saved Assistant conversations yet')
    await key('Escape')
    await dom.act(async () =>
      rows()
        .find((row) => row.querySelector('span.text-sm')?.textContent === 'Ficus')!
        .click()
    )
    expect(input().getAttribute('aria-label')).toContain('Search Ficus or start a conversation')
    expect(microphone().disabled).toBe(true)
  } finally {
    await dom.cleanup()
    cache.clear()
  }
})

async function renderAssistantChat(url: string) {
  const dom = await acquireDomHarness({ url: 'http://localhost/' })
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  const system = {
    id: 'system-agent',
    squadId: null,
    agentTypeId: 'manager',
    status: 'idle',
    metadata: { name: 'Root' },
  }
  for (const [key, value] of [
    [queries.voice.status().queryKey, { enabled: false }],
    [queries.squads.list().queryKey, []],
    [assistantQueries.list('', 0).queryKey, { conversations: [], hasMore: false }],
    [queries.squads.activeWorkStreams().queryKey, []],
    [queries.squads.recentDoneWorkStreams().queryKey, { items: [], hasMore: false, nextCursor: null, totalCount: 0 }],
    [queries.agents.list({ agentTypeId: 'consultant' }).queryKey, []],
    [queries.agents.detail('system-agent').queryKey, system],
    [queries.agents.detail('worker').queryKey, { ...system, id: 'worker', squadId: 's1' }],
    [queries.actions.pending().queryKey, []],
    [integrationQueries.catalog().queryKey, { integrations: [] }],
  ] as const)
    cache.setQueryData(key, value)
  const seen = { location: '', chatAgentId: undefined as string | undefined }
  let navigate: NavigateFunction | undefined
  function Probe() {
    const current = useLocation()
    seen.location = current.pathname + current.search
    navigate = useNavigate()
    return null
  }
  function Chat(props: { agentId?: string }) {
    seen.chatAgentId = props.agentId
    return <div data-agent-chat={props.agentId} />
  }
  const { root } = dom.createRoot()
  await dom.act(async () =>
    root.render(
      <QueryClientProvider client={cache}>
        <MemoryRouter initialEntries={[url]}>
          <PermissionsProvider
            usePermissions={() => ({
              can: (p) => p === 'chat:send',
              permissions: ['chat:send'],
              isLoading: false,
              isError: false,
            })}
          >
            {/* The app's route for an agent's conversation in the Assistant (see App.tsx). */}
            <Routes>
              <Route path={ASSISTANT_AGENT_ROUTE} element={<AssistantAgentRedirect />} />
              <Route path="*" element={null} />
            </Routes>
            <UnifiedAssistant
              dependencies={{ ConversationComponent: () => <div data-conversation />, ChatComponent: Chat as never }}
            />
            <Probe />
          </PermissionsProvider>
        </MemoryRouter>
      </QueryClientProvider>
    )
  )
  return {
    seen,
    navigate: (to: string) => dom.act(async () => void navigate!(to)),
    cleanup: async () => {
      await dom.cleanup()
      cache.clear()
    },
  }
}

test("a squadless agent's chat link opens that agent's conversation in the Assistant over the Feed", async () => {
  const link = agentChatPath({ id: 'system-agent', squadId: null })
  expect(link).toBe('/assistant/agents/system-agent')
  const t = await renderAssistantChat(link)
  try {
    const panel = document.querySelector('[role="dialog"][aria-label="Assistant"]') as HTMLElement
    expect(panel.hidden).toBe(false)
    expect(t.seen.chatAgentId).toBe('system-agent')
    expect(t.seen.location).toBe(assistantAgentDestination('system-agent'))
    const url = new URL(t.seen.location, 'http://localhost')
    expect(url.pathname).toBe('/')
    expect(url.searchParams.get('chat')).toBe('open')
  } finally {
    await t.cleanup()
  }
})

test('squadless links written before the Assistant route still open the agent', async () => {
  // The exact query those links carried; already-sent notifications keep it.
  const old = `/?chat=open&commandStack=${encodeURIComponent(JSON.stringify([['chat', 'system-agent', '', 'system-agent', '']]))}`
  const t = await renderAssistantChat(old)
  try {
    expect(t.seen.chatAgentId).toBe('system-agent')
    expect(t.seen.location).toBe(old)
    // The route lands on the same URL the old links used.
    expect(assistantAgentDestination('system-agent')).toBe(old)
  } finally {
    await t.cleanup()
  }
})

test('the Assistant route opens the agent even while the Assistant shows another conversation', async () => {
  const stack = encodeURIComponent(JSON.stringify([['assistant', 'conversation-1', '']]))
  const t = await renderAssistantChat(`/settings?chat=open&commandStack=${stack}`)
  try {
    expect(t.seen.chatAgentId).toBeUndefined()
    await t.navigate(agentChatPath({ id: 'system-agent', squadId: null }))
    expect(t.seen.location).toBe(assistantAgentDestination('system-agent'))
    expect(t.seen.chatAgentId).toBe('system-agent')
  } finally {
    await t.cleanup()
  }
})

test('the old drawer link opens a squadless agent in the Assistant over the Feed', async () => {
  const t = await renderAssistantChat('/settings?section=workflows&assistantChat=system-agent')
  try {
    const url = new URL(t.seen.location, 'http://localhost')
    expect(url.pathname).toBe('/')
    expect(url.searchParams.has('assistantChat')).toBe(false)
    expect(url.searchParams.get('chat')).toBe('open')
    expect(JSON.parse(url.searchParams.get('commandStack')!)).toEqual([
      ['chat', 'system-agent', '', 'system-agent', ''],
    ])
    expect(t.seen.chatAgentId).toBe('system-agent')
  } finally {
    await t.cleanup()
  }
})

test('the old drawer link to a squad agent opens the squad Chats tab', async () => {
  const t = await renderAssistantChat('/settings?chat=open&assistantChat=worker')
  try {
    expect(t.seen.location).toBe('/squads/s1/agents?agent=worker')
  } finally {
    await t.cleanup()
  }
})
