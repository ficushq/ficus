// The Feed's section headers with the real components and theme styles: Updates, Needs you, Active work and
// Recently completed, on synthetic data. `?caughtup` empties Needs you, so it shows its disabled header;
// `theme` and `appearance` pick the theme.
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { PendingAction, Squad, WorkStream } from '@ficus/shared'
import { FeedPage } from '../../src/components/FeedPage'
import { AccountFeedVisit } from '../../src/components/FeedVisitSummary'
import { WorkStreamList } from '../../src/components/WorkStreamList'
import { PermissionsProvider } from '../../src/hooks/usePermissions'
import { queries } from '../../src/queryOptions'
import { ReactQueryHooksProvider } from '../../src/reactQueryHooks'
import { applyResolvedTheme } from '../../src/theme/apply'
import { BUILT_IN_THEMES, FICUS_THEME } from '../../src/theme/registry'
import '../../src/index.css'

const params = new URLSearchParams(location.search)
const theme = BUILT_IN_THEMES.find((candidate) => candidate.id === params.get('theme')) ?? FICUS_THEME
applyResolvedTheme(
  document.documentElement,
  theme,
  theme.kind === 'unified' ? 'constant' : params.get('appearance') === 'dark' ? 'dark' : 'light'
)

const now = Date.now()
const squads = [{ id: 'product', name: 'Product Engineering', status: 'active' }] as unknown as Squad[]
const work = (number: number, title: string, extra: Partial<WorkStream> = {}) =>
  ({
    id: `ws-${number}`,
    number,
    title,
    squadId: 'product',
    status: 'active',
    priority: 'normal',
    assigneeAgentId: null,
    agentIds: [],
    createdAt: new Date(now - 86_400_000).toISOString(),
    updatedAt: new Date(now - 3_600_000).toISOString(),
    openWaits: [],
    metadata: {},
    ...extra,
  }) as unknown as WorkStream
const active = [work(1, 'Make the first five minutes effortless', { derivedState: 'in_progress' })]
const done = [
  work(2, 'Bring instant search to every workspace', {
    status: 'done',
    completedAt: new Date(now - 7_200_000).toISOString(),
  }),
]

const actions = params.has('caughtup')
  ? []
  : ([
      { id: 'pending-action', type: 'workstream-review', priority: 1, data: { squadId: 'product' } },
    ] as unknown as PendingAction[])
const usePendingActions = (() => ({
  data: actions,
  isLoading: false,
  isError: false,
  error: null,
  refetch: async () => {},
})) as never

// Updates: one completion since the last visit and a few settled counts.
const since = new Date(now - 26 * 3_600_000).toISOString()
// Stable results, as React Query returns them: a fresh object each render would re-render forever.
const completions = { isSuccess: true, isFetchedAfterMount: true, data: { pages: [{ items: done, totalCount: 1 }] } }
const visit = { isSuccess: true, data: { lastVisitedAt: since, observedAt: new Date(now).toISOString() } }
const settled = {
  isSuccess: true,
  data: { since, clamped: false, through: new Date(now).toISOString(), counts: { questions: 4, reviews: 2 } },
}
const visitHooks = {
  useInfiniteQuery: (() => ({ ...completions, hasNextPage: false })) as never,
  useQuery: ((query: { queryKey: unknown[] }) => (query.queryKey[1] === 'feed-visit' ? visit : settled)) as never,
}
const useActivity = (() => ({ ownerId: 'viewer', activity: { conversations: [] } })) as never

const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
client.setQueryData(queries.agentTypes.list().queryKey as never, [] as never)
const squadMap = new Map(squads.map((squad) => [squad.id, squad]))

const agentMap = new Map()
const noSquadFilters: string[] = []
const useSquadFilters = () => noSquadFilters

// Components at module scope, so a render never remounts them.
function VisitSummary(props: object) {
  return (
    <ReactQueryHooksProvider hooks={visitHooks}>
      <AccountFeedVisit
        userId="viewer"
        useActivity={useActivity}
        acknowledge={async () => ({ seen: true })}
        acknowledgeVisit={async (visitedAt) => ({ lastVisitedAt: visitedAt })}
        {...props}
      />
    </ReactQueryHooksProvider>
  )
}

function ActionCenter() {
  return <p className="px-3 text-sm">Review the retry change before it ships.</p>
}

/** The real list with the Feed's props (see WorkStreamListAll), on fixed data. */
function FeedWorkStreams({ filterContainer }: { filterContainer?: HTMLElement | null }) {
  return (
    <WorkStreamList
      filterContainer={filterContainer}
      workStreams={active}
      squadMap={squadMap}
      agentMap={agentMap}
      squads={squads}
      showSquadFilter
      feedLayout
      doneTitle="Recently completed"
      doneCountLabel="Latest 1"
      doneStreams={done}
      doneTotalCount={1}
      emptyMessage="No active work right now"
      summarySurface="feed"
    />
  )
}

createRoot(document.getElementById('root')!).render(
  <MemoryRouter>
    <QueryClientProvider client={client}>
      <PermissionsProvider
        usePermissions={() => ({
          permissions: ['*'],
          identity: { type: 'user', userId: 'viewer' },
          can: () => true,
          isLoading: false,
          isError: false,
        })}
      >
        <main className="min-h-screen w-full max-w-7xl mx-auto bg-page p-4 text-primary md:px-6 md:pt-6">
          <FeedPage
            dependencies={{
              FeedVisitSummary: VisitSummary,
              usePendingActions,
              useSquadFilters,
              ActionCenterContent: ActionCenter,
              WorkStreamListAll: FeedWorkStreams,
            }}
          />
        </main>
      </PermissionsProvider>
    </QueryClientProvider>
  </MemoryRouter>
)
