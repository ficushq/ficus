import { expect, test } from 'bun:test'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createBlankWorkflow,
  createWorkflowRun,
  type ReviewChanges as ReviewChangesData,
  type WorkStream,
  type WorkStreamWait,
} from '@ficus/shared'
import type { WorkflowRunDetail } from '@ficus/client-core'
import { acquireDomHarness } from '../test/domHarness'
import { workStreamReads } from '../test/workStreamApi'
import type { ApiRoutes } from '../test/apiMock'
import { queryKeys } from '../queryKeys'
import { ReviewChangesView, patchLines, summarizedReason } from './ReviewChanges'
import { DeliveryReviewModal } from './DeliveryReviewModal'

const base = 'a'.repeat(40)
const head = 'b'.repeat(40)
const newer = 'c'.repeat(40)
const patch = [
  'diff --git a/src/app.ts b/src/app.ts',
  'index 1111111..2222222 100644',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1,3 +1,3 @@',
  ' const one = 1',
  '-const two = 2',
  '+const two = 22',
  ' const three = 3',
  '',
].join('\n')

function readyChanges(extra: Partial<ReviewChangesData> = {}): ReviewChangesData {
  return {
    waitId: 'merge-wait',
    workStreamId: 'merge-stream',
    status: 'ready',
    base: { commit: base, branch: 'main', source: 'setup' },
    head: { commit: head, branch: 'work/feature' },
    revision: 0,
    open: true,
    totals: { files: 3, additions: 2, deletions: 1 },
    filesOmitted: 0,
    truncated: false,
    headContainedInBase: false,
    files: [
      { path: 'src/app.ts', status: 'modified', additions: 1, deletions: 1, patch: 'included' },
      { path: 'logo.png', status: 'added', additions: null, deletions: null, patch: 'binary' },
      { path: 'data/huge.json', status: 'added', additions: 4210, deletions: 0, patch: 'too-large' },
    ],
    patches: { 0: patch },
    ...extra,
  }
}

async function harness(api: ApiRoutes = {}) {
  const dom = await acquireDomHarness({ url: 'http://localhost/', api: { ...workStreamReads, ...api } })
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  const root = dom.createRoot()
  return {
    dom,
    queryClient,
    doc: dom.window.document,
    render: (node: ReactNode) =>
      dom.act(async () =>
        root.root.render(
          <MemoryRouter>
            <QueryClientProvider client={queryClient}>{node}</QueryClientProvider>
          </MemoryRouter>
        )
      ),
    click: (element: Element) =>
      dom.act(async () => {
        element.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      }),
    settle: () => dom.act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0))),
    cleanup: async () => {
      await dom.cleanup()
      queryClient.clear()
    },
  }
}

test('patch text becomes numbered added, removed and context lines', () => {
  const lines = patchLines(patch)
  expect(lines[0]).toMatchObject({ kind: 'hunk' })
  expect(lines.slice(1)).toEqual([
    { kind: 'context', text: 'const one = 1', oldLine: 1, newLine: 1 },
    { kind: 'removed', text: 'const two = 2', oldLine: 2 },
    { kind: 'added', text: 'const two = 22', newLine: 2 },
    { kind: 'context', text: 'const three = 3', oldLine: 3, newLine: 3 },
  ])
})

test('every summarized file says why its diff is not shown', () => {
  const file = { path: 'x', status: 'modified' as const, additions: 5000, deletions: 10 }
  expect(summarizedReason({ ...file, patch: 'binary' })).toBe('Binary file, not shown')
  expect(summarizedReason({ ...file, patch: 'too-large' })).toBe('Large diff, not shown (5,010 changed lines)')
  expect(summarizedReason({ ...file, patch: 'over-limit' })).toBe(
    'Not shown: this review reached its stored diff limit'
  )
  expect(summarizedReason({ ...file, status: 'renamed', patch: 'no-content-change' })).toBe('Renamed without changes')
  expect(summarizedReason({ ...file, patch: 'submodule' })).toBe('Submodule changed')
  expect(summarizedReason({ ...file, patch: 'included' })).toBeUndefined()
})

test('a ready snapshot shows both commits, totals, per-file diffs and summarized files', async () => {
  const f = await harness()
  try {
    await f.render(<ReviewChangesView changes={readyChanges()} />)
    const text = f.doc.body.textContent ?? ''
    expect(text).toContain('Comparing main at aaaaaaa with work/feature at bbbbbbb')
    expect(text).toContain('3 files changed, 2 additions, 1 deletion')
    expect(text).toContain('Binary file, not shown')
    expect(text).toContain('Large diff, not shown (4,210 changed lines)')
    const rows = [...f.doc.querySelectorAll('[data-review-patch] tr')].map((row) => row.textContent)
    expect(rows.some((row) => row?.includes('Removed: const two = 2'))).toBe(true)
    expect(rows.some((row) => row?.includes('Added: const two = 22'))).toBe(true)
    // Long lines scroll inside the file.
    expect(f.doc.querySelector('[data-review-patch]')!.className).toContain('overflow-x-auto')
    expect(f.doc.querySelector('[title="' + head + '"]')).not.toBeNull()
  } finally {
    await f.cleanup()
  }
})

test('an empty diff says so', async () => {
  const f = await harness()
  try {
    await f.render(
      <ReviewChangesView
        changes={readyChanges({ files: [], patches: {}, totals: { files: 0, additions: 0, deletions: 0 } })}
      />
    )
    expect(f.doc.body.textContent).toContain('No changes: the branch head is the same as its base.')
  } finally {
    await f.cleanup()
  }
})

test('a truncated snapshot names the limit, the files over it and the files not listed', async () => {
  const f = await harness()
  try {
    const changes = readyChanges({
      truncated: true,
      filesOmitted: 37,
      files: [
        { path: 'src/app.ts', status: 'modified', additions: 1, deletions: 1, patch: 'included' },
        { path: 'src/later.ts', status: 'modified', additions: 3, deletions: 0, patch: 'over-limit' },
      ],
    })
    await f.render(<ReviewChangesView changes={changes} />)
    const text = f.doc.body.textContent ?? ''
    expect(text).toContain('This review stores at most 1 MB of diff text.')
    expect(text).toContain('Not shown: this review reached its stored diff limit')
    expect(text).toContain('and 37 more files not listed.')
  } finally {
    await f.cleanup()
  }
})

test('pending, unavailable with Try again, updated, uncommitted and already-merged states each say so', async () => {
  const f = await harness()
  try {
    await f.render(<ReviewChangesView changes={{ ...readyChanges(), status: 'pending', files: undefined }} />)
    expect(f.doc.body.textContent).toContain('Computing the changes…')
    let retried = 0
    await f.render(
      <ReviewChangesView
        changes={{
          waitId: 'w',
          workStreamId: 's',
          status: 'unavailable',
          reason: 'runtime-unavailable',
          message: "The squad's runtime could not be reached, so the changes could not be computed. Try again.",
          revision: 0,
          open: true,
        }}
        onRetry={() => retried++}
      />
    )
    expect(f.doc.body.textContent).toContain("The squad's runtime could not be reached")
    const retry = [...f.doc.querySelectorAll('button')].find((button) => button.textContent === 'Try again')!
    await f.click(retry)
    expect(retried).toBe(1)
    await f.render(
      <ReviewChangesView
        changes={readyChanges({
          previousHeadCommit: base.replace(/a/g, 'd'),
          uncommittedPaths: 3,
          headContainedInBase: true,
          computedAt: '2026-12-03T21:00:00.000Z',
        })}
      />
    )
    const text = f.doc.body.textContent ?? ''
    expect(text).toContain('These changes were updated')
    expect(text).toContain('the branch moved from ddddddd to bbbbbbb')
    expect(text).toContain('The worktree has 3 uncommitted changes that are not part of this review.')
    expect(text).toContain("This branch's head is already contained in main.")
  } finally {
    await f.cleanup()
  }
})

const stream = {
  id: 'merge-stream',
  number: 77,
  title: 'Local feature',
  squadId: 'merge-squad',
  status: 'active',
  agentIds: [],
  assignedReviewerIds: [],
  assetAttachments: [],
  metadata: {},
} as unknown as WorkStream

function mergeRun(): WorkflowRunDetail {
  const definition = createBlankWorkflow()
  definition.completion = { mode: 'reviewed-merge' }
  const state = createWorkflowRun(definition)
  Object.assign(state.attempts[0]!, { status: 'completed', outcome: 'completed', evidence: 'Implemented the feature.' })
  state.status = 'completion-ready'
  state.activeAttemptId = null
  return {
    workStreamId: stream.id,
    source: {},
    state,
    version: 4,
    attemptAgents: { '1': 'worker-agent' },
    openWaits: [
      {
        id: 'merge-wait',
        type: 'manual',
        resolutionHandler: 'workflow',
        message: "This work is ready to merge into 'main' with a local merge.",
        openedAt: '2026-12-03T20:00:00.000Z',
      } as WorkStreamWait,
    ],
    mergeReview: { required: true, waitId: 'merge-wait' },
  }
}

async function mergeHarness(permissions: string[], api: ApiRoutes = {}) {
  const f = await harness(api)
  f.queryClient.setQueryData(queryKeys.workflows.run(stream.id), mergeRun())
  f.queryClient.setQueryData(queryKeys.workflows.reviewChanges(stream.id, 'merge-wait'), readyChanges())
  f.queryClient.setQueryData(queryKeys.auth.permissions(stream.squadId), {
    permissions,
    identity: { type: 'user', userId: 'reviewer' },
  })
  return f
}

test('the merge review approves exactly the head on screen, after the changes are opened in their own tab', async () => {
  const approvals: unknown[] = []
  const f = await mergeHarness(['workstreams:review'], {
    'POST /api/workflows/runs/:id/merge-review/approve': async ({ init }) => {
      approvals.push(JSON.parse(String(init?.body)))
      return { approved: true, headCommit: head, waitId: 'merge-wait' }
    },
  })
  try {
    await f.render(
      <DeliveryReviewModal stream={stream} run={mergeRun()} waitId="merge-wait" isOpen onClose={() => {}} />
    )
    const tabs = [...f.doc.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)
    expect(tabs).toEqual(['Handoff', 'Changes (3)'])
    expect(f.doc.body.textContent).toContain('Implemented the feature.')
    await f.click(f.doc.querySelectorAll('[role="tab"]')[1]!)
    expect(f.doc.body.textContent).toContain('Comparing main at aaaaaaa')
    expect(f.doc.body.textContent).toContain(
      'Approving lets the delivering agent merge commit bbbbbbb into main in the local repository. Nothing is pushed.'
    )
    const approve = [...f.doc.querySelectorAll('button')].find((b) => b.textContent === 'Approve merge of bbbbbbb')!
    await f.click(approve)
    await f.settle()
    expect(approvals).toEqual([{ version: 4, headCommit: head }])
  } finally {
    await f.cleanup()
  }
})

test('updated changes disable approval until the person says they reviewed them', async () => {
  const f = await mergeHarness(['workstreams:review'])
  try {
    await f.render(
      <DeliveryReviewModal stream={stream} run={mergeRun()} waitId="merge-wait" isOpen onClose={() => {}} />
    )
    await f.dom.act(async () => {
      f.queryClient.setQueryData(
        queryKeys.workflows.reviewChanges(stream.id, 'merge-wait'),
        readyChanges({ head: { commit: newer, branch: 'work/feature' }, previousHeadCommit: head, revision: 1 })
      )
    })
    await f.settle()
    expect(f.doc.body.textContent).toContain('The changes were updated since you opened this review.')
    const approve = () => [...f.doc.querySelectorAll('button')].find((b) => b.textContent?.startsWith('Approve merge'))!
    expect(approve().disabled).toBe(true)
    const ack = [...f.doc.querySelectorAll('button')].find(
      (b) => b.textContent === 'I have reviewed the updated changes'
    )!
    await f.click(ack)
    expect(approve().disabled).toBe(false)
    expect(approve().textContent).toBe('Approve merge of ccccccc')
  } finally {
    await f.cleanup()
  }
})

test('a person who may not decide sees the review read-only with the reason', async () => {
  const f = await mergeHarness([])
  try {
    await f.render(
      <DeliveryReviewModal stream={stream} run={mergeRun()} waitId="merge-wait" isOpen onClose={() => {}} />
    )
    expect(f.doc.body.textContent).toContain('Only a reviewer of this work stream can decide this merge')
    expect([...f.doc.querySelectorAll('button')].some((b) => b.textContent?.startsWith('Approve merge'))).toBe(false)
  } finally {
    await f.cleanup()
  }
})

test('a merge cannot be approved from an unavailable diff without saying so', async () => {
  const f = await mergeHarness(['workstreams:review'])
  try {
    f.queryClient.setQueryData(queryKeys.workflows.reviewChanges(stream.id, 'merge-wait'), {
      waitId: 'merge-wait',
      workStreamId: stream.id,
      status: 'unavailable',
      reason: 'timed-out',
      message: 'Computing the changes took too long and was stopped. Try again.',
      head: { commit: head, branch: 'work/feature' },
      revision: 0,
      open: true,
    })
    await f.render(
      <DeliveryReviewModal stream={stream} run={mergeRun()} waitId="merge-wait" isOpen onClose={() => {}} />
    )
    const approve = () =>
      [...f.doc.querySelectorAll('button')].find((b) => b.textContent === 'Approve merge of bbbbbbb')!
    expect(approve().disabled).toBe(true)
    const acknowledge = f.doc.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    expect(acknowledge.closest('label')!.textContent).toContain('without seeing its diff')
    await f.click(acknowledge)
    expect(approve().disabled).toBe(false)
  } finally {
    await f.cleanup()
  }
})

test('a refusal is read as updated changes by its REVIEW_CHANGES_UPDATED code, not by its message text', async () => {
  let reads = 0
  let refusal: { error: string; code?: string } = { error: 'The head moved on.', code: 'REVIEW_CHANGES_UPDATED' }
  const f = await mergeHarness(['workstreams:review'], {
    'POST /api/workflows/runs/:id/merge-review/approve': () => Response.json(refusal, { status: 409 }),
    '/api/workstreams/:id/reviews/:waitId/changes': () => {
      reads++
      return readyChanges()
    },
  })
  try {
    await f.render(
      <DeliveryReviewModal stream={stream} run={mergeRun()} waitId="merge-wait" isOpen onClose={() => {}} />
    )
    await f.settle()
    const approve = () =>
      [...f.doc.querySelectorAll('button')].find((b) => b.textContent === 'Approve merge of bbbbbbb')!
    // The code alone, with message text that never mentions the update, reloads the changes.
    await f.click(approve())
    await f.settle()
    expect(reads).toBe(1)
    // The old message text without the code is an ordinary refusal: nothing is reloaded.
    refusal = { error: 'The changes were updated since you opened this review' }
    await f.click(approve())
    await f.settle()
    expect(reads).toBe(1)
  } finally {
    await f.cleanup()
  }
})
