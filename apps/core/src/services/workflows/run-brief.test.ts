import { describe, expect, test } from 'bun:test'
import {
  advanceWorkflowRun,
  createBlankWorkflow,
  createWorkflowRun,
  workflowDefinitionSchema,
  workflowReworkAttempt,
  type WorkflowBriefReview,
  type WorkflowDefinition,
  type WorkflowRun,
} from '@ficus/shared'
import type { WorkStreamWaitRow } from '../work-streams/waits'
import { buildWorkflowRunBrief, type WorkflowRunBriefInput } from './run-brief'
import { flowWaitReference } from './wait-policy'

const STREAM = '11111111-1111-4111-8111-111111111111'
const GATE_WAIT = '22222222-2222-4222-8222-222222222222'
const DELIVERY_WAIT = '33333333-3333-4333-8333-333333333333'
const HEAD = 'a'.repeat(40)
/** The release step's attempt: the last completed agent attempt of a completion-ready run. */
const REWORK = 3

const brief = {
  what: 'The design for the retry change.',
  why: 'Every retry test passes.',
  limits: 'Approval permits the release.',
  risks: 'Each retried request does one extra lookup.',
}

/** implement (an engineer) → Approve design (a person) → release (an engineer) → finish. */
function flow(mode: WorkflowDefinition['completion']['mode'] = 'review-approval', filler = 'Do it.') {
  const definition = createBlankWorkflow()
  definition.participants.builder = { agentTypeId: 'engineer', session: 'reuse-within-stream' }
  definition.steps = [
    {
      id: 'implement',
      kind: 'agent',
      participant: 'builder',
      instructions: filler,
      output: 'Evidence.',
      outcomes: { completed: { next: 'approve' } },
    },
    {
      id: 'approve',
      kind: 'human-approval',
      name: 'Approve design',
      approver: 'reviewers',
      instructions: filler,
      output: 'Decision.',
      outcomes: { approved: { next: 'release' }, 'changes-requested': { returnTo: 'implement' } },
    },
    {
      id: 'release',
      name: 'Release',
      kind: 'agent',
      participant: 'builder',
      instructions: filler,
      output: 'Evidence.',
      outcomes: { completed: { next: 'finish' } },
    },
  ]
  definition.entry = 'implement'
  definition.completion = { mode }
  return workflowDefinitionSchema.parse(definition)
}

/** The flow waiting at its approval. */
function atGate(definition = flow(), evidence = 'Built.'): WorkflowRun {
  return advanceWorkflowRun(createWorkflowRun(definition), {
    action: 'complete',
    expectedVersion: 0,
    attemptId: 1,
    outcome: 'completed',
    evidence,
    decisionBrief: brief,
  })
}

/** The flow with every step done, waiting for its final delivery. */
function completionReady(definition = flow()): WorkflowRun {
  const approved = advanceWorkflowRun(atGate(definition), {
    action: 'complete',
    expectedVersion: 1,
    attemptId: 2,
    outcome: 'approved',
    evidence: '',
  })
  return advanceWorkflowRun(approved, {
    action: 'complete',
    expectedVersion: approved.version,
    attemptId: 3,
    outcome: 'completed',
    evidence: 'Released.',
  })
}

function wait(fields: Partial<WorkStreamWaitRow>): WorkStreamWaitRow {
  return {
    workStreamId: STREAM,
    type: 'manual',
    flowAttemptId: null,
    resolutionHandler: null,
    referenceId: null,
    completesOnApproval: false,
    closedAt: null,
    ...fields,
  } as WorkStreamWaitRow
}
const gateWait = (attemptId = 2) =>
  wait({
    id: GATE_WAIT,
    flowAttemptId: attemptId,
    resolutionHandler: 'workflow',
    referenceId: flowWaitReference(STREAM, 'human', attemptId),
  })
const deliveryWait = () =>
  wait({ id: DELIVERY_WAIT, resolutionHandler: 'workflow', referenceId: flowWaitReference(STREAM, 'delivery', 0) })

function build(state: WorkflowRun, extra: Partial<WorkflowRunBriefInput> = {}) {
  return buildWorkflowRunBrief({
    stream: { id: STREAM, status: 'active', paused: false },
    run: { state, version: state.version },
    openWaits: [],
    ...extra,
  })
}

describe('steps', () => {
  test('a run mid-flow lists every step in flow order with the Progress list states and labels', () => {
    expect(build(atGate(), { openWaits: [gateWait()] })).toEqual({
      workStreamId: STREAM,
      version: 1,
      status: 'running',
      listed: true,
      steps: [
        { id: 'implement', name: 'Implement', state: 'done', label: null },
        { id: 'approve', name: 'Approve design', state: 'current', label: 'Waiting for review' },
        { id: 'release', name: 'Release', state: 'upcoming', label: null },
      ],
      review: null,
    })
  })

  test('a completion-ready run shows every step done', () => {
    const result = build(completionReady(), { openWaits: [deliveryWait()] })
    expect(result.status).toBe('completion-ready')
    expect(result.steps.map((step) => [step.id, step.state, step.label])).toEqual([
      ['implement', 'done', null],
      ['approve', 'done', null],
      ['release', 'done', null],
    ])
  })

  test('folds the other Progress states: working, sent back, held and ended', () => {
    const working = build(createWorkflowRun(flow()))
    expect(working.steps[0]).toMatchObject({ state: 'current', label: 'In progress' })
    const returned = advanceWorkflowRun(atGate(), {
      action: 'complete',
      expectedVersion: 1,
      attemptId: 2,
      outcome: 'changes-requested',
      evidence: 'Use the queue.',
    })
    expect(build(returned).steps.map((step) => [step.state, step.label])).toEqual([
      ['current', 'Returned for rework'],
      ['upcoming', 'Sent back; runs again'],
      ['upcoming', null],
    ])
    const paused = build(atGate(), { stream: { id: STREAM, status: 'active', paused: true } })
    expect(paused.steps[1]).toMatchObject({ state: 'current', label: 'Paused' })
    const canceled = build(atGate(), { stream: { id: STREAM, status: 'canceled', paused: false } })
    expect(canceled.steps.map((step) => [step.state, step.label])).toEqual([
      ['done', null],
      ['skipped', 'Stopped'],
      ['skipped', 'Not run'],
    ])
  })

  test('a flow with true alternatives gives every step in definition order and says it is not a list', () => {
    const definition = flow()
    definition.steps[1]!.outcomes = { approved: { next: 'release' }, rejected: { next: 'implement-again' } }
    definition.steps.push({ ...definition.steps[2]!, id: 'implement-again', name: undefined })
    const result = build(atGate(workflowDefinitionSchema.parse(definition)))
    expect(result.listed).toBe(false)
    expect(result.steps.map((step) => step.id)).toEqual(['implement', 'approve', 'release', 'implement-again'])
  })

  test('caps a long step name at 120 characters', () => {
    const definition = flow()
    definition.steps[2]!.name = 'Release '.repeat(24).trim()
    const name = build(atGate(definition)).steps[2]!.name
    expect(name).toHaveLength(120)
    expect(name.endsWith('…')).toBe(true)
  })
})

describe('gate review', () => {
  test('gives a forward and a return outcome in declared order with labels, effects and the reviewed revisions', () => {
    const result = build(atGate(), { openWaits: [gateWait()], waitId: GATE_WAIT })
    expect(result.review).toEqual({
      waitId: GATE_WAIT,
      kind: 'gate',
      ready: true,
      attemptId: 2,
      revised: false,
      outcomes: [
        { key: 'approved', label: 'Approve', effect: 'Next: Release (Engineer)', forward: true },
        {
          key: 'changes-requested',
          label: 'Request changes',
          effect: 'Returns to the Engineer with your notes',
          forward: false,
        },
      ],
      reviewedRevisions: [{ attemptId: 1, revision: 1 }],
      decisionBrief: brief,
    })
  })

  test('an amended decision brief replaces the first one', () => {
    const amended = advanceWorkflowRun(atGate(), {
      action: 'amend',
      expectedVersion: 1,
      attemptId: 1,
      evidence: 'Built again.',
      decisionBrief: { ...brief, risks: 'There is no extra lookup any more.' },
    })
    const result = build(amended, { openWaits: [gateWait()], waitId: GATE_WAIT })
    expect(result.review).toMatchObject({
      decisionBrief: { ...brief, risks: 'There is no extra lookup any more.' },
    })
  })

  // Runs recorded before the brief fields were renamed keep the earlier names; they are never rewritten.
  test('a brief recorded with the earlier field names is sent with the current names', () => {
    const state = atGate()
    const { what, why, risks, limits } = brief
    state.attempts[0]!.decisionBrief!.value = {
      decision: what,
      recommendation: why,
      approvalEffect: limits,
      risks,
    } as never
    const result = build(state, { openWaits: [gateWait()], waitId: GATE_WAIT })
    expect(result.review).toMatchObject({ decisionBrief: brief })
    expect((result.review as { decisionBrief: object }).decisionBrief).not.toHaveProperty('decision')
  })

  test('a gate that could not be resolved has no decision brief', () => {
    const result = build(atGate(), { openWaits: [gateWait(99)], waitId: GATE_WAIT })
    expect(result.review).toMatchObject({ kind: 'gate', ready: false })
    expect(result.review).not.toHaveProperty('decisionBrief')
  })

  test('names agent types by their configured names when they are known', () => {
    const result = build(atGate(), {
      openWaits: [gateWait()],
      waitId: GATE_WAIT,
      typeName: (id) => (id === 'engineer' ? 'Builder' : undefined),
    })
    expect(result.review).toMatchObject({ outcomes: [{ effect: 'Next: Release (Builder)' }, {}] })
  })

  test("the attempt's effective outcomes override the definition's", () => {
    const state = atGate()
    state.attempts[1]!.effectiveOutcomes = {
      version: 1,
      outcomes: { accepted: { next: 'finish' }, 'changes-requested': { returnTo: 'implement' } },
    }
    const result = build(state, { openWaits: [gateWait()], waitId: GATE_WAIT })
    expect(result.review).toMatchObject({
      ready: true,
      outcomes: [
        { key: 'accepted', label: 'Accept', effect: 'Completes the work stream', forward: true },
        { key: 'changes-requested', forward: false },
      ],
    })
  })

  test('a source amended while the gate is open reads as revised, with its current revision', () => {
    const amended = advanceWorkflowRun(atGate(), {
      action: 'amend',
      expectedVersion: 1,
      attemptId: 1,
      evidence: 'Built again.',
      decisionBrief: brief,
    })
    const result = build(amended, { openWaits: [gateWait()], waitId: GATE_WAIT })
    expect(result.review).toMatchObject({ revised: true, reviewedRevisions: [{ attemptId: 1, revision: 2 }] })
  })

  test('is not ready when the attempt is not a running gate a person decides, or the stream is paused', () => {
    const state = atGate()
    const unresolved = { ready: false, outcomes: [], reviewedRevisions: [] }
    // The wait names the agent attempt, which is neither running nor a person's to decide.
    expect(build(state, { openWaits: [gateWait(1)], waitId: GATE_WAIT }).review).toMatchObject(unresolved)
    expect(build(state, { openWaits: [gateWait(9)], waitId: GATE_WAIT }).review).toMatchObject(unresolved)
    const paused = build(state, {
      stream: { id: STREAM, status: 'active', paused: true },
      openWaits: [gateWait()],
      waitId: GATE_WAIT,
    })
    expect(paused.review).toMatchObject({ ready: false, outcomes: [{ key: 'approved' }, {}] })
  })

  test('a decision step waiting for a person is a gate', () => {
    const state = atGate()
    const gate = state.attempts[1]!
    gate.step = { ...gate.step!, kind: 'decision' } as typeof gate.step
    expect(build(state, { openWaits: [gateWait()], waitId: GATE_WAIT }).review).toMatchObject({ ready: false })
    gate.decision = { awaitingPerson: true } as typeof gate.decision
    expect(build(state, { openWaits: [gateWait()], waitId: GATE_WAIT }).review).toMatchObject({
      ready: true,
      outcomes: [{ key: 'approved' }, { key: 'changes-requested' }],
    })
  })
})

describe('delivery review', () => {
  test('is ready on a completion-ready review-approval flow', () => {
    const result = build(completionReady(), { openWaits: [deliveryWait()], waitId: DELIVERY_WAIT })
    expect(result).toEqual({
      workStreamId: STREAM,
      version: 3,
      status: 'completion-ready',
      listed: true,
      steps: [
        { id: 'implement', name: 'Implement', state: 'done', label: null },
        { id: 'approve', name: 'Approve design', state: 'done', label: null },
        { id: 'release', name: 'Release', state: 'done', label: null },
      ],
      review: { waitId: DELIVERY_WAIT, kind: 'delivery', ready: true, reworkAttemptId: REWORK },
    })
  })

  test('is not ready before the flow is completion-ready, or when the flow does not finish by approval', () => {
    const early = build(atGate(), { openWaits: [deliveryWait()], waitId: DELIVERY_WAIT })
    expect(early.review).toMatchObject({ waitId: DELIVERY_WAIT, kind: 'delivery', ready: false })
    const otherMode = build(completionReady(flow('reviewed-merge')), {
      openWaits: [deliveryWait()],
      waitId: DELIVERY_WAIT,
      mergeReview: { required: false },
    })
    expect(otherMode.review).toMatchObject({ waitId: DELIVERY_WAIT, kind: 'delivery', ready: false })
  })
})

describe('merge review', () => {
  const merge = (changes: WorkflowRunBriefInput['changes'], state = completionReady(flow('reviewed-merge'))) =>
    build(state, {
      openWaits: [deliveryWait()],
      waitId: DELIVERY_WAIT,
      mergeReview: { required: true, waitId: DELIVERY_WAIT },
      changes,
    })

  test('carries the head commit, base branch and totals, and is ready', () => {
    const result = merge({ headCommit: HEAD, baseBranch: 'main', totals: { files: 3, additions: 40, deletions: 2 } })
    expect(result.review).toEqual({
      waitId: DELIVERY_WAIT,
      kind: 'merge',
      ready: true,
      headCommit: HEAD,
      baseBranch: 'main',
      changes: { files: 3, additions: 40, deletions: 2 },
      reworkAttemptId: REWORK,
    })
  })

  test('names the attempt a request for changes reworks, or null when there is none', () => {
    const changes = { headCommit: HEAD, baseBranch: 'main', totals: null }
    const state = completionReady(flow('reviewed-merge'))
    const expected = workflowReworkAttempt(state)
    expect(expected).toBeDefined()
    expect(merge(changes, state).review).toMatchObject({ reworkAttemptId: expected!.id })
    expect(build(completionReady(), { openWaits: [deliveryWait()], waitId: DELIVERY_WAIT }).review).toMatchObject({
      kind: 'delivery',
      reworkAttemptId: workflowReworkAttempt(completionReady())!.id,
    })
    // No completed agent attempt to send back to: the client cannot ask for rework.
    const none = completionReady(flow('reviewed-merge'))
    none.attempts = none.attempts.filter((attempt) => attempt.stepId === 'approve')
    expect(workflowReworkAttempt(none)).toBeUndefined()
    expect(merge(changes, none).review).toMatchObject({ reworkAttemptId: null })
  })

  test('is not ready without a head commit', () => {
    const none: WorkflowBriefReview = {
      waitId: DELIVERY_WAIT,
      kind: 'merge',
      ready: false,
      headCommit: null,
      baseBranch: null,
      changes: null,
      reworkAttemptId: REWORK,
    }
    expect(merge(null).review).toEqual(none)
    expect(merge({ headCommit: null, baseBranch: 'main', totals: null }).review).toEqual({
      ...none,
      baseBranch: 'main',
    })
    expect(merge({ headCommit: 'not-a-commit', baseBranch: null, totals: null }).review).toEqual(none)
  })

  test('is not ready before completion or while paused, and is ready while parked', () => {
    const changes = { headCommit: HEAD, baseBranch: 'main', totals: null }
    expect(merge(changes, atGate(flow('reviewed-merge'))).review).toMatchObject({ kind: 'merge', ready: false })
    const on = (stream: { status: string; paused: boolean }) =>
      build(completionReady(flow('reviewed-merge')), {
        stream: { id: STREAM, ...stream },
        openWaits: [deliveryWait()],
        waitId: DELIVERY_WAIT,
        mergeReview: { required: true, waitId: DELIVERY_WAIT },
        changes,
      }).review
    // A parked stream (queued) is approved like an active one: the review is the wait that parked it.
    expect(on({ status: 'queued', paused: false })).toMatchObject({ kind: 'merge', ready: true, headCommit: HEAD })
    expect(on({ status: 'queued', paused: true })).toMatchObject({ kind: 'merge', ready: false })
    expect(on({ status: 'active', paused: true })).toMatchObject({ kind: 'merge', ready: false })
  })

  test('wins over delivery only for the wait the merge review names', () => {
    const result = build(completionReady(), {
      openWaits: [deliveryWait()],
      waitId: DELIVERY_WAIT,
      mergeReview: { required: true, waitId: GATE_WAIT },
    })
    expect(result.review).toMatchObject({ kind: 'delivery' })
  })
})

describe('a wait that is not an open flow-owned review of this stream', () => {
  test('gives no review', () => {
    const state = atGate()
    const question = wait({ id: GATE_WAIT, flowAttemptId: 2 })
    const limit = wait({
      id: GATE_WAIT,
      resolutionHandler: 'workflow',
      referenceId: flowWaitReference(STREAM, 'limit', 1),
    })
    const elsewhere = { ...gateWait(), workStreamId: '44444444-4444-4444-8444-444444444444' }
    for (const input of [
      { openWaits: [gateWait()] },
      { openWaits: [gateWait()], waitId: DELIVERY_WAIT },
      { openWaits: [], waitId: GATE_WAIT },
      { openWaits: [question], waitId: GATE_WAIT },
      { openWaits: [limit], waitId: GATE_WAIT },
      { openWaits: [elsewhere], waitId: GATE_WAIT },
      { openWaits: [gateWait()], waitId: 'not-a-wait' },
    ])
      expect(build(state, input).review).toBeNull()
  })
})

test('a large run still gives a brief under 16 KB', () => {
  const state = atGate(flow('review-approval', 'x'.repeat(60_000)), 'y'.repeat(60_000))
  expect(JSON.stringify(state).length).toBeGreaterThan(200_000)
  const result = build(state, { openWaits: [gateWait()], waitId: GATE_WAIT })
  const body = JSON.stringify(result)
  expect(body.length).toBeLessThan(16 * 1024)
  expect(body).not.toContain('xxxx')
  expect(body).not.toContain('yyyy')
  expect(result.review).toMatchObject({ kind: 'gate', ready: true })
})
