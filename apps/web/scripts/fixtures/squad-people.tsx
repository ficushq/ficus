// Synthetic data only: the People query is seeded, so this fixture never contacts a backend.
// Add &dark for the dark appearance.
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { SquadPeopleResponse, SquadPerson } from '@ficus/shared'
import { SquadPeopleTab } from '../../src/components/squads/SquadPeopleTab'
import { queryKeys } from '../../src/queryKeys'
import '../../src/index.css'
import { applyResolvedTheme } from '../../src/theme/apply'
import { FICUS_THEME } from '../../src/theme/registry'

const params = new URLSearchParams(location.search)
applyResolvedTheme(document.documentElement, FICUS_THEME, params.has('dark') ? 'dark' : 'light')
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
const squadId = '00000000-0000-4000-8000-000000000001'

const person = (index: number, name: string, extra: Partial<SquadPerson> = {}): SquadPerson => ({
  userId: `00000000-0000-4000-8000-0000000000a${index}`,
  name,
  look: null,
  lastActiveAt: minutesAgo(5 + index),
  counts: { chats: 12, answers: 1, reviews: 1, started: 1 },
  summary: {
    text: 'They are shaping a bulletin board for each farm yard and debugging squad_person_summaries_window_check_constraint_validation on narrow screens.',
    generatedAt: minutesAgo(3),
  },
  timeline: [
    {
      id: `chat:${index}`,
      kind: 'chat',
      at: minutesAgo(5 + index),
      count: 12,
      workStream: null,
      agent: {
        id: '00000000-0000-4000-8000-0000000000c1',
        agentTypeId: 'consultant',
        name: 'Fern',
        purpose: 'Bulletin board ideas for every yard beside the gate sign, with person cards',
      },
      detail: null,
    },
    {
      id: `started:${index}`,
      kind: 'work_started',
      at: minutesAgo(30),
      count: 1,
      workStream: {
        id: '00000000-0000-4000-8000-0000000000d1',
        number: 1888,
        title: 'Per-person squad activity: Core summaries and web People tab with an unusually long title',
      },
      agent: null,
      detail: null,
    },
  ],
  ...extra,
})

const response: SquadPeopleResponse = {
  squadId,
  window: '7d',
  summariesEnabled: true,
  people: [
    person(1, 'Alexandria Montgomery-Wellington the Third of Ficus'),
    person(2, 'Bob Reed', { summary: null, counts: { chats: 1, answers: 0, reviews: 0, started: 0 } }),
    person(3, 'Carol Moss'),
  ],
}

const cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
cache.setQueryData(queryKeys.squads.people(squadId, '7d'), response)

createRoot(document.getElementById('root')!).render(
  <MemoryRouter>
    <QueryClientProvider client={cache}>
      <div className="flex h-screen flex-col">
        <SquadPeopleTab squadId={squadId} squadSlug="ficus" />
      </div>
    </QueryClientProvider>
  </MemoryRouter>
)
