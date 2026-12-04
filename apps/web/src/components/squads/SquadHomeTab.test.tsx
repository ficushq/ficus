import { acquireDomHarness } from '../../test/domHarness'
import { afterEach, describe, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import type { Agent, GitHubFeedbackSummary, Squad, WorkStream } from '@ficus/shared'
import type { ComponentProps } from 'react'

let domHarness: Awaited<ReturnType<typeof acquireDomHarness>> | undefined

import { SquadHomeTab } from './SquadHomeTab'
import { GitHubFeedbackReviewProvider } from '../integrations/GitHubFeedbackReviewProvider'
import { githubFeedbackQueries } from '../../queryOptions'
import { WorkStreamList } from './WorkStreamList'

const dependencies = {
  SquadAgentThreads: () => (
    <div className="flex flex-col md:flex-row gap-3 md:gap-4 h-full w-full min-w-0" data-agent-type-section="manager">
      Manager fixture threads
    </div>
  ),
}

const now = new Date('2026-01-01T00:00:00Z')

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

const managerAgent = {
  id: 'manager-1',
  agentTypeId: 'manager',
  status: 'idle',
  metadata: { name: 'Manager Alpha' },
  createdAt: now,
} as Agent

function workStream(overrides: Partial<WorkStream> = {}): WorkStream {
  return {
    id: 'ws-1',
    squadId: squad.id,
    title: 'Clean active work streams card',
    description: 'Remove the nested active heading.',
    status: 'active',
    derivedState: 'in_progress',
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

function renderSquadHome(workStreams: WorkStream[], manager?: Agent, agents: Agent[] = [], agentsLoading = false) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  })

  return renderToStaticMarkup(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <SquadHomeTab
          squad={squad}
          workStreams={workStreams}
          managerAgent={manager}
          agents={agents}
          agentsLoading={agentsLoading}
          dependencies={dependencies}
        />
      </QueryClientProvider>
    </MemoryRouter>
  )
}

describe('SquadHomeTab', () => {
  test('wires the Home active explorer behavior', () => {
    let captured: ComponentProps<typeof WorkStreamList> | undefined
    const CaptureWorkStreams = (props: ComponentProps<typeof WorkStreamList>) => {
      captured = props
      return null
    }

    renderSquadHome([workStream()], undefined, [])
    renderToStaticMarkup(
      <MemoryRouter>
        <QueryClientProvider client={new QueryClient()}>
          <SquadHomeTab
            squad={squad}
            workStreams={[workStream()]}
            dependencies={{ ...dependencies, WorkStreamList: CaptureWorkStreams }}
          />
        </QueryClientProvider>
      </MemoryRouter>
    )

    expect(captured).toMatchObject({
      activeOnly: true,
      compact: true,
      expandable: true,
      activeCollapsible: true,
    })
  })

  test('renders one reusable active work streams section without a nested custom header', () => {
    const html = renderSquadHome([workStream()])

    expect(html).toContain('>Active</span>')
    expect(html).toContain('Clean active work streams card')
    expect(html.match(/>Active<\/span>/g)).toHaveLength(1)
    expect(html).not.toContain('Active Work Streams (1)')
  })

  test('offers new consultant chats and a dedicated manager destination before active work', () => {
    const html = renderSquadHome([workStream()], managerAgent, [managerAgent])
    expect(html).toContain('href="/squads/squad-1/agents?newConsultant=1"')
    expect(html).toContain('href="/squads/squad-1/agents?agent=manager-1"')
    // The Home coordinator row is labeled just "Manager"; the agent name is not repeated here.
    expect(html).toContain('>Manager</span>')
    expect(html).not.toContain('Manager (Manager Alpha)')
    // Order: New chat header, then the coordinator, then active work, then recent chats.
    expect(html.indexOf('Start with a conversation')).toBeLessThan(html.indexOf('Squad coordinator'))
    expect(html.indexOf('Squad coordinator')).toBeLessThan(html.indexOf('squad-home-work-streams'))
    expect(html.indexOf('Squad coordinator')).toBeLessThan(html.indexOf('Clean active work streams card'))
    expect(html.indexOf('Clean active work streams card')).toBeLessThan(html.indexOf('Recent chats'))
    expect(html).not.toContain('data-agent-type-section="manager"')
  })

  test('keeps pending GitHub events in the header, above the coordinator divider', () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData(githubFeedbackQueries.summary(squad.id).queryKey, {
      pending: 2,
      failing: 0,
    } as GitHubFeedbackSummary)
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <GitHubFeedbackReviewProvider squadId={squad.id}>
            <SquadHomeTab squad={squad} workStreams={[workStream()]} dependencies={dependencies} />
          </GitHubFeedbackReviewProvider>
        </QueryClientProvider>
      </MemoryRouter>
    )
    const header = html.slice(0, html.indexOf('</section>', html.indexOf('aria-label="Pending GitHub events"')))
    expect(html).toContain('waiting for review')
    expect(html.indexOf('Start with a conversation')).toBeLessThan(html.indexOf('aria-label="Pending GitHub events"'))
    // The notice is nested inside the header section, before the first border-t divider.
    expect(header).not.toContain('border-t')
    expect(html.indexOf('waiting for review')).toBeLessThan(html.indexOf('Squad coordinator'))
  })

  test('keeps the manager entry available before its record loads', () => {
    const html = renderSquadHome([])
    expect(html).toContain('href="/squads/squad-1/manager"')
    // The row reads "Manager" whether or not the manager record has loaded.
    expect(html).toContain('>Manager</span>')
    expect(html).not.toContain('Manager chat')
  })

  test('shows five recent consultants by human activity and excludes archived chats and workers', () => {
    const agents = [
      ...[1, 2, 3, 4, 5, 6].map(
        (n) =>
          ({
            ...managerAgent,
            id: `chat-${n}`,
            agentTypeId: 'consultant',
            metadata: { purpose: `Conversation ${n}` },
            lastHumanMessageAt: new Date(`2026-01-0${n}T00:00:00Z`),
          }) as Agent
      ),
      {
        ...managerAgent,
        id: 'archived',
        agentTypeId: 'consultant',
        status: 'dormant',
        metadata: { purpose: 'Archived conversation' },
      } as Agent,
      { ...managerAgent, agentTypeId: 'engineer', metadata: { purpose: 'Worker task' } } as Agent,
    ]
    const html = renderSquadHome([], managerAgent, agents)
    expect([...html.matchAll(/agents\?agent=chat-(\d)/g)].map((match) => match[1])).toEqual(['6', '5', '4', '3', '2'])
    expect(html).toContain('Conversation 6')
    expect(html.match(/aria-label="Agent activity: Idle"/g)).toHaveLength(6)
    expect(html).toContain('Conversation 2')
    expect(html).not.toContain('Conversation 1')
    expect(html).not.toContain('Archived conversation')
    expect(html).not.toContain('Worker task')
    expect(html.indexOf('Conversation 6')).toBeLessThan(html.indexOf('Conversation 5'))
    expect(html).toContain('href="/squads/squad-1/agents?agent=chat-6"')
    expect(html).toContain('href="/squads/squad-1/agents"')
    expect(html).toContain('Browse chats')
    // The coordinator sits above active work and recent chats, so it stays visible above a long chat list.
    expect(html.indexOf('Squad coordinator')).toBeLessThan(html.indexOf('Recent chats'))
    const recentSection = html.slice(html.indexOf('Recent chats'))
    expect(recentSection).not.toContain('<button')
    expect(recentSection).not.toContain('aria-expanded')
  })

  test.each([0, 2, 5])('shows all %i chats when the list fits, retaining Browse chats', (count) => {
    const agents = Array.from({ length: count }, (_, index) => ({
      ...managerAgent,
      id: `chat-${index}`,
      agentTypeId: 'consultant',
      metadata: { purpose: `Conversation ${index}` },
    }))
    const html = renderSquadHome([], managerAgent, agents)
    expect(html.match(/agents\?agent=chat-/g) ?? []).toHaveLength(count)
    expect(html.includes('Your conversations will appear here.')).toBe(count === 0)
    expect(html).toContain('Browse chats')
  })

  test('loads five recent-chat placeholders without a false empty state, retaining cached rows on refresh', () => {
    const loading = renderSquadHome([], managerAgent, [], true)
    expect(loading).toContain('aria-label="Loading recent chats"')
    expect(loading.match(/class="flex items-center gap-2 px-3 py-3 text-sm"/g)).toHaveLength(5)
    expect(loading).not.toContain('Your conversations will appear here.')
    expect(loading).toContain('Browse chats')
    const refreshing = renderSquadHome(
      [],
      managerAgent,
      [
        {
          ...managerAgent,
          id: 'cached-chat',
          agentTypeId: 'consultant',
          metadata: { purpose: 'Cached conversation' },
        },
      ],
      true
    )
    expect(refreshing).toContain('Cached conversation')
    expect(refreshing).not.toContain('aria-label="Loading recent chats"')
  })

  test('lets the summary scroll without capping work to a small nested viewport', () => {
    const html = renderSquadHome([workStream()])
    expect(html).toContain('squad-home-layout flex h-full min-h-0 w-full flex-col gap-5 overflow-y-auto')
    expect(html).not.toContain('max-h-[200px]')
  })
})

afterEach(async () => {
  await domHarness?.cleanup()
  domHarness = undefined
})
