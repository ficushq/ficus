import { brief as workflowReviewBriefFixture } from '@ficus/shared/test-fixtures/workflow-review'
import { afterEach, describe, expect, it } from 'bun:test'
import { queryKeys, type ResolveWorkStreamWaitResult } from '@ficus/client-core'
import {
  createBlankWorkflow,
  createWorkflowRun,
  advanceWorkflowRun,
  workflowStepSchema,
  routeWorkflowDecision,
  type PendingAction,
  type WorkStream,
} from '@ficus/shared'
import type { WorkflowRunDetail } from '@ficus/client-core'
import { stream, wait, workflowRun } from './fixtures'
import { ReviewForm } from './ReviewForm'
import { UnblockForm } from './UnblockForm'
import { WorkflowDecision } from './WorkflowDecision'
import {
  button,
  byLabel,
  cleanup,
  click,
  fakeApi,
  hasButton,
  hasKey,
  render,
  settle,
  testQueryClient,
  typeInto,
} from './testing'
import { act } from 'react'

afterEach(cleanup)

const resolved = () => Promise.resolve({} as ResolveWorkStreamWaitResult)

const streamKeys = [
  queryKeys.actions.pending(),
  queryKeys.squads.workStreamDetail('ws-1'),
  queryKeys.squads.workStreams('squad-1'),
  queryKeys.squads.allWorkStreams(),
  queryKeys.squads.activeWorkStreamsPrefix(),
  [...queryKeys.squads.all, 'doneWorkStreams'],
]

describe('ReviewForm', () => {
  it('harvests (approves) after confirming what approval does', async () => {
    const api = fakeApi({ resolveWorkStreamWait: resolved })
    const queryClient = testQueryClient()
    queryClient.setQueryData<PendingAction[]>(queryKeys.actions.pending(), [
      { id: 'workstream-review:ws-1:wait-1' } as PendingAction,
    ])
    const { container, invalidated } = await render(
      <ReviewForm workStreamId="ws-1" squadId="squad-1" wait={wait()} completionMode="reviewed-merge" canRespond />,
      api,
      queryClient
    )
    expect(button(container, 'Harvest').textContent).toContain('Approve and deliver')
    await click(button(container, 'Harvest'))
    expect(api.resolveWorkStreamWait).not.toHaveBeenCalled()
    expect(container.textContent).toContain('It does not merge the pull request')
    await click(button(container, 'Yes, harvest'))

    expect(api.resolveWorkStreamWait).toHaveBeenCalledWith('ws-1', 'wait-1', { resolution: 'approved' })
    expect(queryClient.getQueryData<PendingAction[]>(queryKeys.actions.pending())).toEqual([])
    for (const key of streamKeys) expect(hasKey(invalidated(), key)).toBe(true)
  })

  it('labels a checkpoint review as a checkpoint', async () => {
    const api = fakeApi()
    const { container } = await render(
      <ReviewForm
        workStreamId="ws-1"
        squadId="squad-1"
        wait={wait({ completesOnApproval: false })}
        completionMode="reviewed-merge"
        canRespond
      />,
      api
    )
    expect(button(container, 'Harvest').textContent).toContain('Approve this checkpoint')
    expect(button(container, 'Prune').textContent).toContain('Send this checkpoint back with a note')
    await click(button(container, 'Harvest'))
    expect(container.textContent).toContain('It does not complete the work stream.')
  })

  it('prunes (sends back) only once a note is written', async () => {
    const api = fakeApi({ resolveWorkStreamWait: resolved })
    const { container, invalidated } = await render(
      <ReviewForm workStreamId="ws-1" squadId="squad-1" wait={wait()} completionMode="reviewed-merge" canRespond />,
      api
    )
    await click(button(container, 'Prune'))
    const submit = button(container, 'Prune')
    expect(submit.disabled).toBe(true)
    await typeInto(byLabel(container, 'What needs to change'), '   ')
    expect(button(container, 'Prune').disabled).toBe(true)
    await typeInto(byLabel(container, 'What needs to change'), 'More sun, please')
    expect(button(container, 'Prune').disabled).toBe(false)
    await click(button(container, 'Prune'))
    expect(api.resolveWorkStreamWait).toHaveBeenCalledWith('ws-1', 'wait-1', {
      resolution: 'sent_back',
      note: 'More sun, please',
    })
    expect(hasKey(invalidated(), queryKeys.squads.workStreamDetail('ws-1'))).toBe(true)
  })

  it('announces a failed decision', async () => {
    const api = fakeApi({ resolveWorkStreamWait: () => Promise.reject(new Error('Wait already closed')) })
    const { container } = await render(
      <ReviewForm workStreamId="ws-1" squadId="squad-1" wait={wait()} completionMode="deliverable" canRespond />,
      api
    )
    await click(button(container, 'Harvest'))
    await click(button(container, 'Yes, harvest'))
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Wait already closed')
  })

  it('checks squad permissions when no action capability is given', async () => {
    const api = fakeApi({
      getMyPermissions: () =>
        Promise.resolve({ permissions: ['squads:read'], identity: { type: 'user', userId: 'u' } }),
    })
    const { container } = await render(
      <ReviewForm workStreamId="ws-1" squadId="squad-1" wait={wait()} completionMode="reviewed-merge" />,
      api
    )
    expect(api.getMyPermissions).toHaveBeenCalledWith('squad-1')
    expect(hasButton(container, 'Harvest')).toBe(false)
    expect(container.textContent).toContain("don't have permission")
  })

  for (const permission of ['workstreams:respond', 'workstreams:update']) {
    it(`lets ${permission} harvest when no action capability is given`, async () => {
      const api = fakeApi({
        getMyPermissions: () => Promise.resolve({ permissions: [permission], identity: { type: 'user', userId: 'u' } }),
      })
      const { container } = await render(
        <ReviewForm workStreamId="ws-1" squadId="squad-1" wait={wait()} completionMode="reviewed-merge" />,
        api
      )
      expect(hasButton(container, 'Harvest')).toBe(true)
      expect(container.textContent).not.toContain("don't have permission")
    })
  }

  it('hands a workflow-owned wait to the workflow instead of resolving it', async () => {
    const api = fakeApi({
      workflowRun: () => Promise.resolve(workflowRun('delivery')),
      getWorkStream: () => Promise.resolve(stream()),
      finishWorkflow: () => Promise.resolve(stream()),
    })
    const { container } = await render(
      <ReviewForm
        workStreamId="ws-1"
        squadId="squad-1"
        wait={wait({ resolutionHandler: 'workflow' })}
        completionMode="review-approval"
        canRespond
      />,
      api
    )
    await click(button(container, 'Harvest'))
    expect(api.finishWorkflow).toHaveBeenCalledWith('ws-1', 7)
    expect(api.resolveWorkStreamWait).not.toHaveBeenCalled()
  })
})

describe('WorkflowDecision · merge review before a local merge', () => {
  it('is read-only here and links to the web review, since the farm cannot show the changes', async () => {
    const run = workflowRun('delivery', { version: 12 })
    ;(run.state.definition.completion as { mode: string }).mode = 'reviewed-merge'
    run.mergeReview = { required: true, waitId: 'merge-wait' }
    const api = fakeApi({
      workflowRun: () => Promise.resolve(run),
      getWorkStream: () => Promise.resolve(stream()),
    })
    const { container } = await render(<WorkflowDecision workStreamId="ws-1" explainWhenIdle />, api)
    expect(container.textContent).toContain('Review the changes in the Ficus web app before this merge')
    expect(container.textContent).toContain('Review the changes and decide')
    expect(container.querySelector('a[href*="ws=ws-1"]')).not.toBeNull()
    expect(api.finishWorkflow).not.toHaveBeenCalled()
  })
})

describe('WorkflowDecision · delivery approval', () => {
  const setup = (extra: Parameters<typeof fakeApi>[0] = {}) =>
    fakeApi({
      workflowRun: () => Promise.resolve(workflowRun('delivery', { version: 12 })),
      getWorkStream: () => Promise.resolve(stream()),
      ...extra,
    })

  it('finishes delivery with the run version', async () => {
    const api = setup({ finishWorkflow: () => Promise.resolve(stream()) })
    const { container, invalidated } = await render(<WorkflowDecision workStreamId="ws-1" />, api)
    expect(button(container, 'Harvest').textContent).toContain('Approve and deliver')
    await click(button(container, 'Harvest'))
    expect(api.finishWorkflow).toHaveBeenCalledWith('ws-1', 12)
    for (const key of [
      queryKeys.workflows.all,
      queryKeys.squads.all,
      queryKeys.squads.workStreamDetail('ws-1'),
      queryKeys.actions.pending(),
    ]) {
      expect(hasKey(invalidated(), key)).toBe(true)
    }
  })

  it('sends the work back for rework with feedback (required)', async () => {
    const api = setup({
      advanceWorkflow: () => Promise.resolve({ version: 13, stateStatus: 'running' as const, activeAttemptId: 3 }),
    })
    const { container } = await render(<WorkflowDecision workStreamId="ws-1" />, api)
    await click(button(container, 'Prune'))
    expect(button(container, 'Prune').disabled).toBe(true)
    await typeInto(byLabel(container, 'What needs to change'), 'Needs more basil')
    await click(button(container, 'Prune'))
    expect(api.advanceWorkflow).toHaveBeenCalledWith(
      'ws-1',
      { action: 'rework', expectedVersion: 12, attemptId: 1, feedback: 'Needs more basil' },
      'request-1'
    )
    expect(api.finishWorkflow).not.toHaveBeenCalled()
  })

  it('requires respond/update permission and a user identity', async () => {
    const api = setup({
      getMyPermissions: () =>
        Promise.resolve({ permissions: ['workstreams:review'], identity: { type: 'user', userId: 'u' } }),
    })
    const { container } = await render(<WorkflowDecision workStreamId="ws-1" />, api)
    expect(hasButton(container, 'Harvest')).toBe(false)
    expect(container.textContent).toContain('You need permission to respond')
  })
})

describe('WorkflowDecision · human-approval gate', () => {
  const gateWait = wait({ id: 'gate-wait', type: 'manual', resolutionHandler: 'workflow', flowAttemptId: 2 })

  it('completes the gate with the chosen outcome, needing notes only to send it back', async () => {
    const api = fakeApi({
      workflowRun: () => Promise.resolve(workflowRun('gate', { openWaits: [gateWait] })),
      getWorkStream: () => Promise.resolve(stream({ openWaits: [gateWait] })),
      advanceWorkflow: () => Promise.resolve({ version: 8, stateStatus: 'running' as const, activeAttemptId: null }),
    })
    const { container } = await render(<WorkflowDecision workStreamId="ws-1" focusWaitId="gate-wait" />, api)
    expect(container.textContent).toContain('Taste the tomatoes')
    expect(container.textContent).toContain('Planted and watered')
    expect(button(container, 'Approve').textContent).toContain('Completes the work stream')
    expect(button(container, 'Needs salt').textContent).toContain('Returns to the Engineer with your notes')
    // As in Core and on web: moving work forward needs no notes; a send-back's notes are its rework feedback.
    expect(container.textContent).toContain(
      'Optional for Approve; required for Needs salt. Your notes are recorded with the decision and passed to the next step.'
    )
    expect(button(container, 'Approve').disabled).toBe(false)
    expect(button(container, 'Needs salt').disabled).toBe(true)
    await typeInto(byLabel(container, 'Decision notes'), 'Tasted: perfect')
    expect(button(container, 'Needs salt').disabled).toBe(false)
    await click(button(container, 'Approve'))
    expect(api.advanceWorkflow).toHaveBeenCalledWith(
      'ws-1',
      {
        action: 'complete',
        expectedVersion: 7,
        attemptId: 2,
        outcome: 'approved',
        evidence: 'Tasted: perfect',
        resume: false,
        reviewedRevisions: [{ attemptId: 1, revision: 1 }],
      },
      'request-1'
    )
  })

  it('approves without notes', async () => {
    const api = fakeApi({
      workflowRun: () => Promise.resolve(workflowRun('gate', { openWaits: [gateWait] })),
      getWorkStream: () => Promise.resolve(stream({ openWaits: [gateWait] })),
      advanceWorkflow: () => Promise.resolve({ version: 8, stateStatus: 'running' as const, activeAttemptId: null }),
    })
    const { container } = await render(<WorkflowDecision workStreamId="ws-1" focusWaitId="gate-wait" />, api)
    await click(button(container, 'Approve'))
    expect(api.advanceWorkflow).toHaveBeenCalledWith(
      'ws-1',
      expect.objectContaining({ outcome: 'approved', evidence: '' }),
      'request-1'
    )
  })

  it('names decision buttons as present-tense actions while past decisions keep the past tense', async () => {
    const run = workflowRun('gate', { openWaits: [gateWait] })
    run.state.attempts[0]!.outcome = 'changes-requested'
    const steps = run.state.definition.steps as Array<{ outcomes: Record<string, unknown> }>
    steps[1]!.outcomes = { approved: { next: 'finish' }, changes_requested: { returnTo: 'build' } }
    let settleAdvance: () => void = () => {}
    const api = fakeApi({
      workflowRun: () => Promise.resolve(run),
      getWorkStream: () => Promise.resolve(stream({ openWaits: [gateWait] })),
      advanceWorkflow: () =>
        new Promise((resolve) => {
          settleAdvance = () => resolve({ version: 8, stateStatus: 'running' as const, activeAttemptId: null })
        }),
    })
    const { container } = await render(<WorkflowDecision workStreamId="ws-1" focusWaitId="gate-wait" />, api)
    expect(hasButton(container, 'Approve')).toBe(true)
    expect(hasButton(container, 'Request changes')).toBe(true)
    expect(hasButton(container, 'Approved')).toBe(false)
    // The button's accessible name is its present-tense label and what it does.
    expect(button(container, 'Request changes').textContent).toBe(
      'Request changesReturns to the Engineer with your notes'
    )
    expect(container.textContent).toContain('Optional for Approve; required for Request changes.')
    // What already happened keeps the past tense.
    expect(container.textContent).toContain('Engineer · Build · Attempt 1 · Changes requested')
    await click(button(container, 'Approve'))
    expect(container.querySelector('button[aria-busy="true"] .g-verb-label')?.textContent).toBe('Approve…')
    await act(async () => settleAdvance())
  })

  it('marks a revision that arrives while open and decides only after it is reviewed', async () => {
    const api = fakeApi({
      workflowRun: () => Promise.resolve(workflowRun('gate', { openWaits: [gateWait] })),
      getWorkStream: () => Promise.resolve(stream({ openWaits: [gateWait] })),
      advanceWorkflow: () => Promise.resolve({ version: 9, stateStatus: 'running' as const, activeAttemptId: null }),
    })
    const { container, queryClient } = await render(
      <WorkflowDecision workStreamId="ws-1" focusWaitId="gate-wait" />,
      api
    )
    const amended = workflowRun('gate', { version: 8, openWaits: [gateWait] })
    Object.assign(amended.state.attempts[0]!, {
      evidence: 'Planted, watered and staked',
      resultRevision: 2,
      resultRevisedVersion: 8,
      resultRevisedAt: new Date(Date.now() - 2 * 60_000).toISOString(),
      earlierResults: [{ revision: 1, evidence: 'Planted and watered', attachmentIds: [] }],
      attachmentIds: [],
    })
    await act(async () => queryClient.setQueryData(queryKeys.workflows.run('ws-1'), amended))
    await settle()
    expect(container.textContent).toContain('Engineer · Build · Attempt 1 · Done · Revision 2 · Revised 2 min ago')
    expect(container.textContent).toContain('This was revised since you opened it. Review the latest revision.')
    await typeInto(byLabel(container, 'Decision notes'), 'Tasted again')
    expect(button(container, 'Approve').disabled).toBe(true)
    await click(button(container, 'Mark as reviewed'))
    expect(button(container, 'Approve').disabled).toBe(false)
    await click(button(container, 'Approve'))
    expect(api.advanceWorkflow).toHaveBeenCalledWith(
      'ws-1',
      expect.objectContaining({ expectedVersion: 8, reviewedRevisions: [{ attemptId: 1, revision: 2 }] }),
      'request-1'
    )
  })

  /** The gate run with a second agent source, attempt 3 (a joined branch with a brief and a file). */
  const joined = (version = 7) => {
    const run = workflowRun('gate', { version, openWaits: [gateWait] })
    run.state.attempts.splice(1, 0, {
      id: 3,
      stepId: 'build',
      status: 'completed',
      outcome: 'done',
      evidence: 'Mulched the second bed',
      decisionBrief: { value: workflowReviewBriefFixture, submittedVersion: version, contexts: [] },
    })
    const gate = run.state.attempts.find((attempt) => attempt.id === 2)!
    gate.sourceAttemptIds = [1, 3]
    gate.reviewBrief = { kind: 'authored', sourceAttemptIds: [3] }
    run.attachments = {
      '3': [
        {
          id: 'f3',
          attemptId: 3,
          filename: 'beds.md',
          path: 'docs/beds.md',
          contentType: 'text/markdown',
          byteSize: 10,
          createdAt: '2026-10-08T09:00:00.000Z',
        },
      ],
    }
    return run
  }

  it('treats every source present at opening as seen and names each in the decision', async () => {
    const api = fakeApi({
      workflowRun: () => Promise.resolve(joined()),
      getWorkStream: () => Promise.resolve(stream({ openWaits: [gateWait] })),
      advanceWorkflow: () => Promise.resolve({ version: 8, stateStatus: 'running' as const, activeAttemptId: null }),
    })
    const { container } = await render(<WorkflowDecision workStreamId="ws-1" focusWaitId="gate-wait" />, api)
    expect(container.textContent).not.toContain('New since you opened')
    expect(container.textContent).not.toContain('What changed since you last looked')
    expect(hasButton(container, 'Mark as reviewed')).toBe(false)
    await typeInto(byLabel(container, 'Decision notes'), 'Tasted both beds')
    await click(button(container, 'Approve'))
    expect(api.advanceWorkflow).toHaveBeenCalledWith(
      'ws-1',
      expect.objectContaining({
        reviewedRevisions: [
          { attemptId: 1, revision: 1 },
          { attemptId: 3, revision: 1 },
        ],
      }),
      'request-1'
    )
  })

  it('marks a source that starts feeding the gate after opening as new and decides only after it is reviewed', async () => {
    const api = fakeApi({
      workflowRun: () => Promise.resolve(workflowRun('gate', { openWaits: [gateWait] })),
      getWorkStream: () => Promise.resolve(stream({ openWaits: [gateWait] })),
      advanceWorkflow: () => Promise.resolve({ version: 9, stateStatus: 'running' as const, activeAttemptId: null }),
    })
    const { container, queryClient } = await render(
      <WorkflowDecision workStreamId="ws-1" focusWaitId="gate-wait" />,
      api
    )
    await act(async () => queryClient.setQueryData(queryKeys.workflows.run('ws-1'), joined(8)))
    await settle()
    expect(container.textContent).toContain('Engineer · Build · Attempt 3 · Done · Revision 1 · New since you opened')
    expect(container.textContent).not.toContain('Attempt 1 · Done · Revision 1 · ')
    expect(container.textContent).toContain('New work was added since you opened it. Review it before deciding.')
    const changes = container.querySelector('[aria-label="What changed since you last looked"]')!
    expect(changes.textContent).toContain('New since you opened this review.')
    expect(changes.textContent).toContain('Added: beds.md')
    await typeInto(byLabel(container, 'Decision notes'), 'Tasted both beds')
    expect(button(container, 'Approve').disabled).toBe(true)
    await click(button(container, 'Mark as reviewed'))
    expect(container.textContent).not.toContain('New since you opened')
    expect(button(container, 'Approve').disabled).toBe(false)
    await click(button(container, 'Approve'))
    expect(api.advanceWorkflow).toHaveBeenCalledWith(
      'ws-1',
      expect.objectContaining({
        expectedVersion: 8,
        reviewedRevisions: [
          { attemptId: 1, revision: 1 },
          { attemptId: 3, revision: 1 },
        ],
      }),
      'request-1'
    )
  })

  /** The squad's agents and type names, as the review reads them. */
  const people = {
    listSquadAgents: () =>
      Promise.resolve([
        { id: 'agent-1', agentTypeId: 'engineer', metadata: { purpose: 'Tomato beds' } },
        { id: 'agent-3', agentTypeId: 'engineer', metadata: {} },
      ] as never),
    listAgentTypes: () => Promise.resolve([{ id: 'engineer', name: 'Gardener' }] as never),
  }

  it('names who prepared the work first, with the step and attempt after it', async () => {
    const run = joined()
    run.attemptAgents = { '1': 'agent-1', '3': 'agent-3' }
    const api = fakeApi({
      workflowRun: () => Promise.resolve(run),
      getWorkStream: () => Promise.resolve(stream({ openWaits: [gateWait] })),
      ...people,
    })
    const { container } = await render(<WorkflowDecision workStreamId="ws-1" focusWaitId="gate-wait" />, api)
    expect(api.listSquadAgents).toHaveBeenCalledWith('squad-1')
    // The brief is prepared by the agent that wrote it; the step and attempt are secondary.
    const brief = container.querySelector('[aria-label="Decision brief"]')!
    const preparedBy = [...brief.querySelectorAll('.g-material-head')].find((head) =>
      head.textContent?.startsWith('Prepared by')
    )!
    expect(preparedBy.textContent).toBe('Prepared by Gardener · Build · Attempt 3')
    expect(preparedBy.querySelector('.g-byline-author')?.textContent).toBe('Gardener')
    expect(container.textContent).not.toContain('Prepared by Build')
    // The internal handoff names each attempt the same way, purpose included.
    const heads = [...container.querySelectorAll('.g-material .g-material-head')].map((head) => head.textContent)
    expect(heads).toContain('Gardener (Tomato beds) · Build · Attempt 1 · Done')
    // Send-back captions use the squad's name for the type too.
    expect(button(container, 'Needs salt').textContent).toContain('Returns to the Gardener with your notes')
  })

  it('names the step when the agent list cannot be read, and the participant type when no agent is known', async () => {
    const api = fakeApi({
      workflowRun: () => Promise.resolve(joined()),
      getWorkStream: () => Promise.resolve(stream({ openWaits: [gateWait] })),
      listSquadAgents: () => Promise.reject(new Error('Forbidden')),
      listAgentTypes: () => Promise.reject(new Error('Forbidden')),
    })
    const { container } = await render(<WorkflowDecision workStreamId="ws-1" focusWaitId="gate-wait" />, api)
    expect(container.textContent).toContain('Prepared by Engineer · Build · Attempt 3')
    expect(button(container, 'Needs salt').textContent).toContain('Returns to the Engineer with your notes')
  })

  it('shows what approval allows whole, right by the outcomes', async () => {
    const statement = [
      'Approval merges the pull request. It also deploys the change to production immediately.',
      '',
      '1. Merge the change to main.',
      '2. Turn the flag on for 10% of traffic.',
      '3. Raise it to all traffic after a day without errors.',
    ].join('\n')
    const run = joined()
    run.state.attempts.find((attempt) => attempt.id === 3)!.decisionBrief!.value.limits = statement
    const api = fakeApi({
      workflowRun: () => Promise.resolve(run),
      getWorkStream: () => Promise.resolve(stream({ openWaits: [gateWait] })),
    })
    const { container } = await render(<WorkflowDecision workStreamId="ws-1" focusWaitId="gate-wait" />, api)
    const allows = container.querySelector('section[aria-label="Limits"]')!
    expect(allows.querySelector('.g-action-text')?.textContent).toBe(statement)
    // Shown once, with the decision: the brief leaves the limits out.
    expect(container.textContent!.split(statement).length - 1).toBe(1)
    const brief = container.querySelector('[aria-label="Decision brief"]')!
    expect(brief.textContent).not.toContain('Limits')
    expect(brief.textContent).toContain('What you’re approving')
    // It sits in the decision, before the notes and the outcomes, not only in the brief above.
    const notes = byLabel(container, 'Decision notes')
    const following = 4 // Node.DOCUMENT_POSITION_FOLLOWING
    expect(allows.compareDocumentPosition(notes) & following).toBeTruthy()
    expect(allows.compareDocumentPosition(button(container, 'Approve')) & following).toBeTruthy()
  })

  it('shows no approval statement for a gate with two forward outcomes or without a brief for it', async () => {
    const twoForward = joined()
    const steps = twoForward.state.definition.steps as Array<{ outcomes: Record<string, unknown> }>
    steps[1]!.outcomes = { ...steps[1]!.outcomes, 'pick-early': { next: 'finish' } }
    const plain = workflowRun('gate', { openWaits: [gateWait] })
    for (const run of [twoForward, plain]) {
      const api = fakeApi({
        workflowRun: () => Promise.resolve(run),
        getWorkStream: () => Promise.resolve(stream({ openWaits: [gateWait] })),
      })
      const { container } = await render(<WorkflowDecision workStreamId="ws-1" focusWaitId="gate-wait" />, api)
      expect(container.querySelector('section[aria-label="Limits"]')).toBeNull()
      cleanup()
    }
  })

  it('reads a brief recorded with the earlier field names under the current labels', async () => {
    const run = joined()
    const source = run.state.attempts.find((attempt) => attempt.id === 3)!
    const { what, why, risks, limits } = workflowReviewBriefFixture
    // Runs recorded before the rename keep these names; they are never rewritten.
    source.decisionBrief!.value = { decision: what, recommendation: why, approvalEffect: limits, risks } as never
    const api = fakeApi({
      workflowRun: () => Promise.resolve(run),
      getWorkStream: () => Promise.resolve(stream({ openWaits: [gateWait] })),
    })
    const { container } = await render(<WorkflowDecision workStreamId="ws-1" focusWaitId="gate-wait" />, api)
    const brief = container.querySelector('[aria-label="Decision brief"]')!
    expect([...brief.querySelectorAll('h5')].map((heading) => heading.textContent)).toEqual([
      'What you’re approving',
      'Why',
      'Risks and tradeoffs',
    ])
    expect(brief.textContent).toContain(why)
    expect(container.querySelector('section[aria-label="Limits"] .g-action-text')?.textContent).toBe(limits)
  })

  it('shows a viewer who cannot decide the limits and what each outcome does', async () => {
    const run = joined()
    const steps = run.state.definition.steps as Array<{ approver?: string }>
    steps[1]!.approver = 'assigned-reviewers'
    const api = fakeApi({
      workflowRun: () => Promise.resolve(run),
      getWorkStream: () =>
        Promise.resolve(
          stream({ openWaits: [gateWait], assignedReviewerIds: ['someone-else'] } as Partial<WorkStream>)
        ),
    })
    const { container } = await render(<WorkflowDecision workStreamId="ws-1" focusWaitId="gate-wait" />, api)
    expect(hasButton(container, 'Approve')).toBe(false)
    expect(container.querySelector('section[aria-label="Limits"]')?.textContent).toContain(
      workflowReviewBriefFixture.limits
    )
    const outcomes = [...container.querySelectorAll('ul[aria-label="Outcomes"] li')].map((item) => item.textContent)
    expect(outcomes).toEqual([
      'Approve · Completes the work stream',
      'Needs salt · Returns to the Engineer with your notes',
    ])
  })

  it('says how long the review has waited, with the exact time on hover', async () => {
    const openedAt = new Date(Date.now() - 3 * 24 * 60 * 60_000 - 5 * 60_000).toISOString()
    const waiting = { ...gateWait, openedAt }
    const api = fakeApi({
      workflowRun: () => Promise.resolve(workflowRun('gate', { openWaits: [waiting] })),
      getWorkStream: () => Promise.resolve(stream({ openWaits: [waiting] })),
    })
    const { container } = await render(<WorkflowDecision workStreamId="ws-1" focusWaitId="gate-wait" />, api)
    const time = container.querySelector('time')!
    expect(time.textContent).toBe('Waiting 3 days')
    expect(time.getAttribute('dateTime')).toBe(openedAt)
    expect(time.getAttribute('title')).toBe(`Waiting since ${new Date(openedAt).toLocaleString()}`)
  })

  it('waits for other open waits on the step first', async () => {
    const other = wait({ id: 'q', type: 'question', flowAttemptId: 2 })
    const api = fakeApi({
      workflowRun: () => Promise.resolve(workflowRun('gate', { openWaits: [gateWait, other] })),
      getWorkStream: () => Promise.resolve(stream()),
    })
    const { container } = await render(<WorkflowDecision workStreamId="ws-1" />, api)
    await typeInto(byLabel(container, 'Decision notes'), 'ok')
    expect(button(container, 'Approve').disabled).toBe(true)
    expect(container.textContent).toContain('Waiting for an answer:')
  })

  it('limits assigned-reviewer gates to the assigned reviewers', async () => {
    const run = workflowRun('gate')
    const steps = run.state.definition.steps as Array<{ approver?: string }>
    steps[1]!.approver = 'assigned-reviewers'
    const api = fakeApi({
      workflowRun: () => Promise.resolve(run),
      getWorkStream: () => Promise.resolve(stream({ assignedReviewerIds: ['someone-else'] } as Partial<WorkStream>)),
    })
    const { container } = await render(<WorkflowDecision workStreamId="ws-1" />, api)
    expect(hasButton(container, 'Approve')).toBe(false)
    expect(container.textContent).toContain('Only the reviewers assigned')
  })

  describe('with no active assigned reviewer', () => {
    const viewing = async (
      permissions: string[],
      userId: string,
      fields: Partial<WorkStream> = { inactiveAssignedReviewerIds: ['gone-1', 'gone-2'] }
    ) => {
      const run = workflowRun('gate')
      const steps = run.state.definition.steps as Array<{ approver?: string }>
      steps[1]!.approver = 'assigned-reviewers'
      const api = fakeApi({
        workflowRun: () => Promise.resolve(run),
        getWorkStream: () =>
          Promise.resolve(
            stream({
              assignedReviewerIds: ['gone-1', 'gone-2'],
              requestingUserId: 'owner',
              ...fields,
            } as Partial<WorkStream>)
          ),
        getMyPermissions: () => Promise.resolve({ permissions, identity: { type: 'user', userId } }),
      })
      return (await render(<WorkflowDecision workStreamId="ws-1" />, api)).container
    }

    it('lets the owner decide and says why', async () => {
      const container = await viewing(['workstreams:review'], 'owner')
      expect(hasButton(container, 'Approve')).toBe(true)
      expect(container.textContent).toContain('No active assigned reviewer; you can decide as the owner.')
      expect(container.textContent).toContain('Assign an active reviewer')
    })

    it('lets an admin decide and says why', async () => {
      const container = await viewing(['*'], 'admin')
      expect(hasButton(container, 'Approve')).toBe(true)
      expect(container.textContent).toContain('No active assigned reviewer; you can decide as an admin.')
    })

    it('tells another reviewer only the owner or an admin can decide', async () => {
      const container = await viewing(['workstreams:review'], 'other')
      expect(hasButton(container, 'Approve')).toBe(false)
      expect(container.textContent).toContain('Only an admin or the owner with squad review permission can decide.')
      expect(container.querySelector('ul[aria-label="Outcomes"]')?.textContent).toContain('Approve')
    })

    it('opens no fallback while one of several assigned reviewers is active', async () => {
      const container = await viewing(['*'], 'owner', { inactiveAssignedReviewerIds: ['gone-1'] })
      expect(hasButton(container, 'Approve')).toBe(false)
      expect(container.textContent).toContain('Only the reviewers assigned')
      expect(container.textContent).not.toContain('No active assigned reviewer')
    })
  })

  it('shows nothing for a paused stream, but explains when asked to', async () => {
    const api = fakeApi({
      workflowRun: () => Promise.resolve(workflowRun('gate')),
      getWorkStream: () =>
        Promise.resolve(stream({ pause: { id: 'p', pausedAt: '', reason: null, parkAt: null, agentIds: [] } })),
    })
    const quiet = await render(<WorkflowDecision workStreamId="ws-1" />, api)
    expect(quiet.container.textContent).toBe('')
    const explained = await render(<WorkflowDecision workStreamId="ws-1" explainWhenIdle />, api)
    expect(explained.container.textContent).toContain('This work is paused')
    expect(explained.container.querySelector('a')?.getAttribute('href')).toBe('/squads/squad-1/work?ws=ws-1')
  })
})

describe('UnblockForm', () => {
  const manual = wait({ type: 'manual', message: 'Which fertiliser?' })

  it('clears the weeds with a note (required)', async () => {
    const api = fakeApi({ resolveWorkStreamWait: resolved })
    const { container, invalidated } = await render(
      <UnblockForm workStreamId="ws-1" squadId="squad-1" wait={manual} canRespond />,
      api
    )
    expect(container.textContent).toContain('Which fertiliser?')
    expect(button(container, 'Clear the weeds').disabled).toBe(true)
    await typeInto(byLabel(container, 'Your note to the robot'), 'Use compost')
    await click(button(container, 'Clear the weeds'))
    expect(api.resolveWorkStreamWait).toHaveBeenCalledWith('ws-1', 'wait-1', {
      resolution: 'cleared',
      note: 'Use compost',
    })
    for (const key of streamKeys) expect(hasKey(invalidated(), key)).toBe(true)
  })

  it('checks squad permissions when no action capability is given', async () => {
    for (const [permissions, allowed] of [
      [['squads:read'], false],
      [['workstreams:respond'], true],
      [['workstreams:update'], true],
    ] as const) {
      const api = fakeApi({
        getMyPermissions: () =>
          Promise.resolve({ permissions: [...permissions], identity: { type: 'user', userId: 'u' } }),
      })
      const { container } = await render(<UnblockForm workStreamId="ws-1" squadId="squad-1" wait={manual} />, api)
      expect(hasButton(container, 'Clear the weeds')).toBe(allowed)
      cleanup()
    }
  })

  it('offers select prompt options as one-tap answers', async () => {
    const api = fakeApi({ resolveWorkStreamWait: resolved })
    const { container } = await render(
      <UnblockForm
        workStreamId="ws-1"
        squadId="squad-1"
        wait={manual}
        prompt={{ type: 'select', message: 'Pick', options: ['Compost', 'Manure'] }}
        canRespond
      />,
      api
    )
    await click(button(container, 'Manure'))
    expect(api.resolveWorkStreamWait).toHaveBeenCalledWith('ws-1', 'wait-1', { resolution: 'cleared', note: 'Manure' })
  })

  it('skips the generic unblock for workflow-owned waits', async () => {
    const api = fakeApi({
      workflowRun: () =>
        Promise.resolve({ ...workflowRun('gate'), state: { ...workflowRun('gate').state, status: 'paused' } }),
      getWorkStream: () => Promise.resolve(stream()),
    })
    const { container } = await render(
      <UnblockForm
        workStreamId="ws-1"
        squadId="squad-1"
        wait={wait({ type: 'manual', resolutionHandler: 'workflow', message: 'Flow paused: limit' })}
        canRespond
      />,
      api
    )
    expect(hasButton(container, 'Clear the weeds')).toBe(false)
    expect(container.textContent).toContain('needs a flow revision')
    expect(api.resolveWorkStreamWait).not.toHaveBeenCalled()
  })
})

it('kept gates offer live outcomes instead of the original verdicts', async () => {
  const value = workflowRun('gate')
  const attempt = value.state.attempts.find((a) => a.id === value.state.activeAttemptId)!
  attempt.effectiveOutcomes = { version: 8, outcomes: { accepted: { next: 'finish' } } }
  value.version = 8
  const api = fakeApi({ workflowRun: () => Promise.resolve(value), getWorkStream: () => Promise.resolve(stream()) })
  const { container } = await render(<WorkflowDecision workStreamId="ws-1" />, api)
  expect(hasButton(container, 'Accept')).toBe(true)
  expect(hasButton(container, 'Approve')).toBe(false)
  expect(container.textContent).toContain('Taste the tomatoes')
})

it('a second workflow-owned wait blocks the gate', async () => {
  const gate = wait({
    id: 'gate-wait',
    type: 'manual',
    resolutionHandler: 'workflow',
    flowAttemptId: 2,
    workflowHumanGate: true,
  })
  const other = wait({
    id: 'other',
    type: 'manual',
    resolutionHandler: 'workflow',
    flowAttemptId: 2,
    workflowHumanGate: false,
  })
  const api = fakeApi({
    workflowRun: () => Promise.resolve(workflowRun('gate', { openWaits: [gate, other] })),
    getWorkStream: () => Promise.resolve(stream()),
  })
  const { container } = await render(<WorkflowDecision workStreamId="ws-1" />, api)
  await typeInto(byLabel(container, 'Decision notes'), 'Ready for staging.')
  expect(button(container, 'Approve').disabled).toBe(true)
})

it('Farm leads with the authored brief, keeps attachment peer tabs and collapses only the handoff', async () => {
  const run = workflowRun('gate')
  run.state.attempts[0]!.decisionBrief = {
    value: {
      what: 'Approve the staging design.',
      why: 'Approve because fallback reads are tested.',
      limits: 'Approval permits staging work only, not production deployment.',
      risks: 'Maintenance work increases temporarily.',
      changes: 'The prior review requested a smaller scope. The rollout is now excluded.',
    },
    submittedVersion: 6,
    contexts: [],
  }
  run.state.attempts[1]!.reviewBrief = { kind: 'authored', sourceAttemptIds: [1] }
  run.attachments = {
    '1': [
      {
        id: 'design',
        attemptId: 1,
        filename: 'design.md',
        path: 'docs/design.md',
        contentType: 'text/markdown',
        byteSize: 20,
        createdAt: '',
      },
    ],
  }
  const api = fakeApi({
    workflowRun: () => Promise.resolve(run),
    getWorkStream: () => Promise.resolve(stream()),
    downloadWorkflowAttachment: () => Promise.resolve(new TextEncoder().encode('The synthetic staging design.')),
  })
  const { container } = await render(<WorkflowDecision workStreamId="ws-1" />, api)
  const tabs = [...container.querySelectorAll('[role="tab"]')]
  expect(tabs.map((tab) => tab.textContent)).toEqual(['Decision brief', 'design.md'])
  expect(tabs[0]!.getAttribute('aria-selected')).toBe('true')
  expect(container.querySelector('[aria-label="Decision brief"]')!.textContent).toContain(
    'What changed since your last review'
  )
  const disclosure = container.querySelector('details')!
  expect(disclosure.open).toBe(false)
  expect(disclosure.querySelector('summary')!.textContent).toBe('Internal handoff')
  expect(disclosure.textContent).toContain('Planted and watered')
  expect(api.downloadWorkflowAttachment).not.toHaveBeenCalled()
  await click(tabs[1] as HTMLButtonElement)
  expect(api.downloadWorkflowAttachment).toHaveBeenCalledTimes(1)
  expect(container.querySelector('[role="tabpanel"]')!.textContent).toContain('The synthetic staging design.')
  await click(tabs[0] as HTMLButtonElement)
  expect(container.querySelector('[aria-label="Decision brief"]')).not.toBeNull()
})

it('Farm opens stored references and stream inputs as review documents, fetched afresh each time', async () => {
  const run = workflowRun('gate')
  run.state.attempts[0]!.decisionBrief = {
    value: {
      what: 'Approve the staging design.',
      why: 'Approve because fallback reads are tested.',
      limits: 'Approval permits staging work only, not production deployment.',
      risks: 'Maintenance work increases temporarily.',
    },
    submittedVersion: 6,
    contexts: [],
  }
  run.state.attempts[1]!.reviewBrief = { kind: 'authored', sourceAttemptIds: [1] }
  const reference = (id: string, attemptId: number | null, filename: string) => ({
    id,
    workStreamId: 'ws-1',
    attemptId,
    source: { kind: 'agent-file' as const, attachmentId: '33333333-3333-4333-8333-333333333333' },
    filename,
    contentType: 'text/markdown',
    byteSize: 16,
    createdAt: '',
  })
  run.assetAttachments = { '1': [reference('share-result', 1, 'notes.md')] }
  const api = fakeApi({
    workflowRun: () => Promise.resolve(run),
    getWorkStream: () =>
      Promise.resolve({ ...stream(), assetAttachments: [reference('share-input', null, 'brief.md')] }),
    downloadWorkStreamAsset: () => Promise.resolve(new TextEncoder().encode('Synthetic stored notes.')),
  })
  const { container } = await render(<WorkflowDecision workStreamId="ws-1" />, api)
  const tabs = [...container.querySelectorAll('[role="tab"]')]
  expect(tabs.map((tab) => tab.textContent)).toEqual(['Decision brief', 'notes.md', 'brief.md'])
  await click(tabs[1] as HTMLButtonElement)
  const panel = container.querySelector('[role="tabpanel"]')!
  expect(panel.textContent).toContain('Synthetic stored notes.')
  // No fake path: it says where the reference came from.
  expect(panel.textContent).toContain('Attempt 1: stored chat file, shared by ID')
  expect(api.downloadWorkStreamAsset).toHaveBeenCalledWith('ws-1', 'share-result', expect.anything())
  await click(tabs[2] as HTMLButtonElement)
  expect(container.querySelector('[role="tabpanel"]')!.textContent).toContain('Work stream input')
  await click(tabs[1] as HTMLButtonElement)
  expect(api.downloadWorkStreamAsset).toHaveBeenCalledTimes(3)
})

it('Farm names a labelled stored input by its label, keeping the filename and inbox origin in view', async () => {
  const run = workflowRun('gate')
  run.state.attempts[0]!.decisionBrief = {
    value: {
      what: 'Approve the staging design.',
      why: 'Approve because fallback reads are tested.',
      limits: 'Approval permits staging work only, not production deployment.',
      risks: 'Maintenance work increases temporarily.',
    },
    submittedVersion: 6,
    contexts: [],
  }
  run.state.attempts[1]!.reviewBrief = { kind: 'authored', sourceAttemptIds: [1] }
  const input = (id: string, filename: string, label: string | null) => ({
    id,
    workStreamId: 'ws-1',
    attemptId: null,
    source: { kind: 'inbox-attachment' as const, attachmentId: '44444444-4444-4444-8444-444444444444' },
    filename,
    label,
    contentType: 'text/markdown',
    byteSize: 16,
    createdAt: '',
  })
  const api = fakeApi({
    workflowRun: () => Promise.resolve(run),
    getWorkStream: () =>
      Promise.resolve({
        ...stream(),
        assetAttachments: [
          input('share-labelled', 'notes-1.md', 'Owner notes'),
          input('share-plain', 'notes-2.md', null),
        ],
      }),
    downloadWorkStreamAsset: () => Promise.resolve(new TextEncoder().encode('Synthetic stored notes.')),
  })
  const { container } = await render(<WorkflowDecision workStreamId="ws-1" />, api)
  const tabs = [...container.querySelectorAll('[role="tab"]')]
  expect(tabs.map((tab) => tab.textContent)).toEqual(['Decision brief', 'Owner notes', 'notes-2.md'])
  await click(tabs[1] as HTMLButtonElement)
  const panel = container.querySelector('[role="tabpanel"]')!
  expect(panel.querySelector('h4')!.textContent).toBe('Owner notes')
  expect(panel.textContent).toContain('Work stream input · notes-1.md · From inbox')
  await click(tabs[2] as HTMLButtonElement)
  const plain = container.querySelector('[role="tabpanel"]')!
  expect(plain.querySelector('h4')!.textContent).toBe('notes-2.md')
  expect(plain.textContent).toContain('Work stream input · From inbox')
})

for (const kind of ['carried-forward', 'none'] as const) {
  it(`Farm labels ${kind} and retains the gate's own message`, async () => {
    const run = workflowRun('gate')
    run.state.attempts[0]!.decisionBrief = {
      value: {
        what: 'Approve the staging design.',
        why: 'Approve because fallback reads are tested.',
        limits: 'Approval permits staging only, not deployment.',
        risks: 'Maintenance work increases.',
      },
      submittedVersion: 1,
      contexts: [],
    }
    run.state.attempts[1]!.reviewBrief = kind === 'none' ? { kind } : { kind, sourceAttemptId: 1 }
    const api = fakeApi({ workflowRun: () => Promise.resolve(run), getWorkStream: () => Promise.resolve(stream()) })
    const { container } = await render(<WorkflowDecision workStreamId="ws-1" />, api)
    const panel = container.querySelector('[role="tabpanel"]')!
    expect(panel.textContent).toContain(
      kind === 'none' ? 'No decision brief for this gate' : 'Carried forward from an earlier step'
    )
    expect(panel.textContent).toContain('Taste the tomatoes')
  })
}

it('Farm queued reviews list every owner and manager blocker without advertising Your review', async () => {
  const gate = wait({ id: 'gate', type: 'manual', resolutionHandler: 'workflow', flowAttemptId: 2 })
  const waits = [
    gate,
    wait({ id: 'owner', type: 'manual', actor: 'owner', message: 'Wait for the approved sequencing window.' }),
    wait({ id: 'manager', type: 'manual', actor: 'manager', message: 'Confirm the staging dependency first.' }),
  ]
  const api = fakeApi({
    workflowRun: () => Promise.resolve(workflowRun('gate', { openWaits: waits })),
    getWorkStream: () => Promise.resolve(stream()),
  })
  const { container } = await render(<WorkflowDecision workStreamId="ws-1" />, api)
  expect(container.textContent).toContain('Review queued')
  expect(container.textContent).not.toContain('Your review')
  expect(container.querySelector('[aria-label="Review blockers"]')!.textContent).toContain('Waiting on owner:')
  expect(container.querySelector('[aria-label="Review blockers"]')!.textContent).toContain('Waiting on manager:')
  for (const wait of waits.slice(1)) expect(container.textContent).toContain(wait.message!)
  await typeInto(byLabel(container, 'Decision notes'), 'Checked the design.')
  expect(button(container, 'Approve').disabled).toBe(true)
})

function decisionPassThrough() {
  const definition = createBlankWorkflow()
  definition.steps[0]!.outcomes.completed = { next: 'choice' }
  definition.steps.push(
    workflowStepSchema.parse({
      id: 'choice',
      kind: 'decision',
      instructions: 'Choose staging.',
      questions: { ready: { type: 'yesno', instructions: 'Is staging ready?' } },
      outcomes: { yes: { next: 'gate' } },
    }),
    workflowStepSchema.parse({
      id: 'gate',
      kind: 'human-approval',
      instructions: 'Review staging.',
      output: 'Decision.',
      outcomes: { yes: { next: 'finish' } },
    })
  )
  return definition
}
for (const legacy of [false, true]) {
  it(`Farm preserves independent transitive files without a brief (${legacy ? 'legacy' : 'explicit notice'})`, async () => {
    const definition = decisionPassThrough()
    let state = advanceWorkflowRun(createWorkflowRun(definition), {
      action: 'complete',
      expectedVersion: 0,
      attemptId: 1,
      outcome: 'completed',
      evidence: 'Review the attached staging design.',
    })
    state = advanceWorkflowRun(state, {
      action: 'complete',
      expectedVersion: state.version,
      attemptId: 2,
      outcome: 'yes',
      evidence: 'Choose human review.',
    })
    const attempt = state.attempts.at(-1)!
    if (legacy) attempt.reviewBrief = { kind: 'legacy' }
    const run: WorkflowRunDetail = {
      ...workflowRun('gate'),
      state,
      version: state.version,
      openWaits: [],
      attachments: {
        '1': [
          {
            id: 'transitive-design',
            attemptId: 1,
            filename: 'staging-design.md',
            path: 'docs/staging-design.md',
            contentType: 'text/markdown',
            byteSize: 24,
            createdAt: '',
          },
        ],
      },
    }
    const api = fakeApi({
      workflowRun: () => Promise.resolve(run),
      getWorkStream: () => Promise.resolve(stream()),
      downloadWorkflowAttachment: () => Promise.resolve(new TextEncoder().encode('The upstream staging design.')),
    })
    const { container } = await render(<WorkflowDecision workStreamId="ws-1" />, api)
    const tabs = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    expect(tabs.map((tab) => tab.textContent)).toEqual([legacy ? 'Handoff' : 'Decision brief', 'staging-design.md'])
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true')
    expect(container.textContent).toContain('Review the attached staging design.')
    if (!legacy)
      expect(container.querySelector('[aria-label="Decision brief"]')!.textContent).toContain(
        'No decision brief for this gate'
      )
    expect(api.downloadWorkflowAttachment).not.toHaveBeenCalled()
    await click(tabs[1]!)
    expect(api.downloadWorkflowAttachment.mock.calls[0]!.slice(0, 2)).toEqual(['ws-1', 'transitive-design'])
    expect(container.querySelector('[role="tabpanel"]')!.textContent).toContain('The upstream staging design.')
    await click(tabs[0]!)
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true')
    expect(api.downloadWorkflowAttachment).toHaveBeenCalledTimes(1)
  })
}

it('Farm restarted decision fallback shows only the new gate message and explicit missing-brief notice', async () => {
  const definition = decisionPassThrough()
  let state = advanceWorkflowRun(createWorkflowRun(definition), {
    action: 'complete',
    expectedVersion: 0,
    attemptId: 1,
    outcome: 'completed',
    evidence: 'Original internal handoff.',
    decisionBrief: workflowReviewBriefFixture,
  })
  state = advanceWorkflowRun(state, {
    action: 'revise',
    expectedVersion: state.version,
    attemptId: 2,
    active: 'restart',
    reason: 'Replace the staging choice session.',
    operations: [
      {
        op: 'put-step',
        step: { ...state.attempts[1]!.step!, instructions: 'Choose only the replacement staging scope.' },
      },
    ],
  })
  const attempt = state.attempts.at(-1)!
  const decisionStep = attempt.step
  if (decisionStep?.kind !== 'decision') throw new Error('Expected a decision fixture')
  attempt.decision = routeWorkflowDecision(decisionStep, { ok: false, reason: 'unavailable', errors: [] })
  const run = { ...workflowRun('gate'), state, version: state.version, openWaits: [] }
  const api = fakeApi({ workflowRun: () => Promise.resolve(run), getWorkStream: () => Promise.resolve(stream()) })
  const { container } = await render(<WorkflowDecision workStreamId="ws-1" />, api)
  expect(container.querySelector('[aria-label="Decision brief"]')!.textContent).toContain(
    'No decision brief for this gate'
  )
  const panel = container.querySelector('[role="tabpanel"]')!
  expect(panel.textContent).toContain('Choose only the replacement staging scope.')
  expect(panel.textContent).not.toContain(workflowReviewBriefFixture.what)
  expect(panel.textContent).not.toContain('Carried forward from an earlier step')
})

for (const [name, instructions, summary] of [
  [
    'formatted instructions',
    '# Review **the architecture**. Keep authorization in the brief.',
    'Review the architecture.',
  ],
  ['a named fallback', '', 'Taste test'],
  [
    'long instructions',
    'Review ' + 'the staging scope '.repeat(20) + '.',
    'Review ' + 'the staging scope '.repeat(20) + '.',
  ],
] as const) {
  it(`Farm shows the web gate-summary subtitle for ${name}`, async () => {
    const run = workflowRun('gate')
    const gate = run.state.attempts[1]!
    gate.reviewBrief = { kind: 'none' }
    const step = run.state.definition.steps.find((s) => s.id === gate.stepId)!
    step.instructions = instructions
    const api = fakeApi({ workflowRun: () => Promise.resolve(run), getWorkStream: () => Promise.resolve(stream()) })
    const { container } = await render(<WorkflowDecision workStreamId="ws-1" />, api)
    const subtitle = container.querySelector('.g-decision-title + .g-action-note')!
    const sentence = summary.length <= 160 ? summary : summary.slice(0, 160).replace(/\s+\S*$/, '') + '…'
    expect(subtitle.textContent).toBe(`Human approval · ${sentence}`)
    expect(button(container, 'Needs salt').disabled).toBe(true)
    expect(api.advanceWorkflow).not.toHaveBeenCalled()
  })
}
