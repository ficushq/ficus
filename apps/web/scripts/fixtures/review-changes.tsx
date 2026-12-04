// Isolated synthetic state only. Unexpected network requests fail in the browser runner.
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createBlankWorkflow,
  createWorkflowRun,
  type ReviewChanges,
  type WorkStream,
  type WorkStreamWait,
} from '@ficus/shared'
import type { WorkflowRunDetail } from '@ficus/client-core'
import { ReviewChangesView } from '../../src/components/ReviewChanges'
import { DeliveryReviewModal } from '../../src/components/DeliveryReviewModal'
import { queryKeys } from '../../src/queryKeys'
import '../../src/index.css'
import { applyResolvedTheme } from '../../src/theme/apply'
import { FICUS_THEME } from '../../src/theme/registry'

/**
 * The Changes tab states, one per `?mode=`: `ready` (a normal diff with a long line, a binary file and
 * a large one), `empty`, `truncated` (stored limit reached and files not listed), `unavailable`, and
 * `merge`, the merge review screen; `merge` with `&updated` shows the head having moved while open.
 */
const params = new URLSearchParams(location.search)
const mode = params.get('mode') ?? 'ready'
applyResolvedTheme(document.documentElement, FICUS_THEME, params.has('dark') ? 'dark' : 'light')

const base = '1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b'
const head = '9f8e7d6c5b4a39281706f5e4d3c2b1a098765432'
const newer = '5555555555555555555555555555555555555555'
const longLine = `const message = '${'a very long generated string that must scroll inside its file '.repeat(6)}'`
const patch = (path: string, removed: string, added: string) =>
  [
    `diff --git a/${path} b/${path}`,
    '--- a/' + path,
    '+++ b/' + path,
    '@@ -1,4 +1,4 @@',
    ' import { handler } from "./handler"',
    `-${removed}`,
    `+${added}`,
    ' export default handler',
    ' // end',
    '',
  ].join('\n')

function changes(extra: Partial<ReviewChanges> = {}): ReviewChanges {
  return {
    waitId: 'merge-wait',
    workStreamId: 'fixture-stream',
    status: 'ready',
    base: { commit: base, branch: 'main', source: 'setup' },
    head: { commit: head, branch: 'work/local-review' },
    revision: 0,
    open: true,
    totals: { files: 5, additions: 4213, deletions: 2 },
    filesOmitted: 0,
    truncated: false,
    headContainedInBase: false,
    files: [
      { path: 'src/server/routes.ts', status: 'modified', additions: 1, deletions: 1, patch: 'included' },
      { path: 'src/strings.ts', status: 'modified', additions: 1, deletions: 1, patch: 'included' },
      { path: 'assets/logo.png', status: 'added', additions: null, deletions: null, patch: 'binary' },
      { path: 'data/fixtures.json', status: 'added', additions: 4210, deletions: 0, patch: 'too-large' },
      {
        path: 'docs/new-name.md',
        previousPath: 'docs/old-name.md',
        status: 'renamed',
        additions: 0,
        deletions: 0,
        patch: 'no-content-change',
      },
    ],
    patches: {
      0: patch('src/server/routes.ts', 'router.get("/old", handler)', 'router.get("/new", handler)'),
      1: patch('src/strings.ts', "const message = 'short'", longLine),
    },
    ...extra,
  }
}

const SNAPSHOTS: Record<string, ReviewChanges> = {
  ready: changes(),
  empty: changes({ files: [], patches: {}, totals: { files: 0, additions: 0, deletions: 0 } }),
  truncated: changes({
    truncated: true,
    filesOmitted: 37,
    totals: { files: 40, additions: 12000, deletions: 800 },
    files: [
      { path: 'src/server/routes.ts', status: 'modified', additions: 1, deletions: 1, patch: 'included' },
      { path: 'src/generated/a.ts', status: 'modified', additions: 400, deletions: 0, patch: 'over-limit' },
      { path: 'src/generated/b.ts', status: 'modified', additions: 380, deletions: 2, patch: 'over-limit' },
    ],
    patches: { 0: patch('src/server/routes.ts', 'router.get("/old", handler)', 'router.get("/new", handler)') },
  }),
  unavailable: {
    waitId: 'merge-wait',
    workStreamId: 'fixture-stream',
    status: 'unavailable',
    reason: 'runtime-unavailable',
    message: "The squad's runtime could not be reached, so the changes could not be computed. Try again.",
    head: { commit: head, branch: 'work/local-review' },
    revision: 0,
    open: true,
  },
}

const stream = {
  id: 'fixture-stream',
  number: 912,
  title: 'Local review fixture',
  squadId: 'fixture-squad',
  status: 'active',
  agentIds: [],
  assignedReviewerIds: [],
  assetAttachments: [],
  metadata: {},
} as unknown as WorkStream

function run(): WorkflowRunDetail {
  const definition = createBlankWorkflow()
  definition.completion = { mode: 'reviewed-merge' }
  const state = createWorkflowRun(definition)
  Object.assign(state.attempts[0]!, {
    status: 'completed',
    outcome: 'completed',
    evidence: 'Moved the route and updated the strings. Tests pass.',
  })
  state.status = 'completion-ready'
  state.activeAttemptId = null
  return {
    workStreamId: stream.id,
    source: {},
    state,
    version: 3,
    attemptAgents: { '1': 'fixture-agent' },
    openWaits: [
      {
        id: 'merge-wait',
        type: 'manual',
        resolutionHandler: 'workflow',
        openedAt: '2026-12-03T20:00:00.000Z',
      } as WorkStreamWait,
    ],
    mergeReview: { required: true, waitId: 'merge-wait' },
  }
}

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
queryClient.setQueryData(queryKeys.workflows.reviewChanges(stream.id, 'merge-wait'), changes())
queryClient.setQueryData(queryKeys.workflows.run(stream.id), run())
queryClient.setQueryData(queryKeys.auth.permissions(stream.squadId), {
  permissions: ['workstreams:review'],
  identity: { type: 'user', userId: 'fixture-reviewer' },
})
if (mode === 'merge' && params.has('updated'))
  setTimeout(
    () =>
      queryClient.setQueryData(
        queryKeys.workflows.reviewChanges(stream.id, 'merge-wait'),
        changes({ head: { commit: newer, branch: 'work/local-review' }, previousHeadCommit: head, revision: 1 })
      ),
    300
  )

function Fixture() {
  if (mode === 'merge')
    return <DeliveryReviewModal stream={stream} run={run()} waitId="merge-wait" isOpen onClose={() => {}} />
  return (
    <main className="min-h-screen bg-surface p-4 text-primary">
      <section aria-label={`Changes ${mode}`} className="mx-auto max-w-4xl">
        <ReviewChangesView changes={SNAPSHOTS[mode]!} onRetry={() => {}} />
      </section>
    </main>
  )
}

createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={queryClient}>
    <MemoryRouter>
      <Fixture />
    </MemoryRouter>
  </QueryClientProvider>
)
