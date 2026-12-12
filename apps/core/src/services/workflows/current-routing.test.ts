import { describe, expect, test } from 'bun:test'
import { createBlankWorkflow, createWorkflowRun, workflowStepSchema } from '@ficus/shared'
import { currentWorkStreamRouting, runnableWorkStreamTargets, workStreamTargetForExecution } from './current-routing'

const stream = { id: 'stream', status: 'active', pause: null, metadata: {} }
const makeRun = () => {
  const state = createWorkflowRun(createBlankWorkflow())
  const agentStep = state.definition.steps[0]!
  state.attempts = [
    { id: 18, stepId: agentStep.id, step: agentStep, status: 'running' },
    { id: 19, stepId: agentStep.id, step: agentStep, status: 'running' },
    {
      id: 20,
      stepId: 'approve',
      step: workflowStepSchema.parse({
        kind: 'human-approval',
        id: 'approve',
        instructions: 'Approve',
        output: 'Approval',
        outcomes: { approved: { next: 'finish' }, 'changes-requested': { next: agentStep.id } },
      }),
      status: 'running',
    },
  ]
  return { activated: true, version: state.version, state, attemptAgents: { '18': 'agent-one', '19': 'agent-two' } }
}

describe('current workflow routing', () => {
  test('returns independent parallel targets in attempt order; scoped waits do not hold siblings', () => {
    const run = makeRun()
    const initial = currentWorkStreamRouting(stream, run, [])
    expect(runnableWorkStreamTargets(initial)).toEqual([
      { kind: 'attempt', attemptId: 18, stepId: run.state.attempts[0]!.stepId, agentId: 'agent-one' },
      { kind: 'attempt', attemptId: 19, stepId: run.state.attempts[1]!.stepId, agentId: 'agent-two' },
    ])
    const scoped = currentWorkStreamRouting(stream, run, [
      { id: 'first-wait', flowAttemptId: 18 },
      { id: 'human-wait', flowAttemptId: 20 },
      { id: 'old-wait', flowAttemptId: 3 },
    ])
    expect(scoped?.attempts.map(({ actor, state, waitIds }) => ({ actor, state, waitIds }))).toEqual([
      { actor: 'agent', state: 'waiting', waitIds: ['first-wait'] },
      { actor: 'agent', state: 'actionable', waitIds: [] },
      { actor: 'human', state: 'waiting', waitIds: ['human-wait'] },
    ])
    expect(runnableWorkStreamTargets(scoped).map((target) => target.attemptId)).toEqual([19])
  })

  test('blocks all targets for whole-stream waits, pauses, parking and terminal states', () => {
    const run = makeRun()
    expect(
      runnableWorkStreamTargets(currentWorkStreamRouting(stream, run, [{ id: 'hold', flowAttemptId: null }]))
    ).toEqual([])
    for (const blocked of [
      { ...stream, status: 'queued' },
      { ...stream, status: 'done' },
      { ...stream, pause: {} },
    ]) {
      expect(runnableWorkStreamTargets(currentWorkStreamRouting(blocked, run, []))).toEqual([])
    }
  })

  test('uses only the current attempt after a reused session hands off', () => {
    const run = makeRun()
    run.state.attempts[0]!.status = 'completed'
    run.attemptAgents['19'] = 'agent-one'
    expect(
      runnableWorkStreamTargets(currentWorkStreamRouting(stream, run, [])).map((target) => [
        target.attemptId,
        target.agentId,
      ])
    ).toEqual([[19, 'agent-one']])
  })

  test('binds completion delivery to the workflow participant, never to a historical agent selected by crew order', () => {
    const run = makeRun()
    for (const attempt of run.state.attempts) attempt.status = 'completed'
    run.state.status = 'completion-ready'
    run.state.definition.completion.mode = 'pr-review'
    const ready = currentWorkStreamRouting(stream, run, [])
    expect(ready?.attempts).toEqual([])
    expect(runnableWorkStreamTargets(ready)).toEqual([
      {
        kind: 'delivery',
        attemptId: 19,
        stepId: run.state.attempts[1]!.stepId,
        agentId: 'agent-two',
        version: run.version,
      },
    ])
    const held = currentWorkStreamRouting(stream, run, [{ id: 'approval', flowAttemptId: null }])
    expect(held?.delivery).toMatchObject({ agentId: 'agent-two', state: 'waiting', waitIds: ['approval'] })
    expect(runnableWorkStreamTargets(held)).toEqual([])
    const external = currentWorkStreamRouting(stream, run, [], { awaitsExternalDelivery: true })
    expect(external?.delivery).toMatchObject({ agentId: 'agent-two', state: 'external' })
    expect(runnableWorkStreamTargets(external)).toEqual([])
  })
})

test('a delivery execution needs the exact version and honors the bound participant’s wait', () => {
  const run = makeRun()
  for (const attempt of run.state.attempts) attempt.status = 'completed'
  run.state.status = 'completion-ready'
  run.state.definition.completion.mode = 'pr-review'
  const stepId = run.state.attempts[1]!.stepId
  const attemptContext = { workStreamId: stream.id, attemptId: 19, stepId }
  const deliveryContext = { ...attemptContext, deliveryVersion: run.version }
  const ready = currentWorkStreamRouting(stream, run, [])
  expect(workStreamTargetForExecution(ready, stream.id, 'agent-two', attemptContext)).toBeUndefined()
  expect(workStreamTargetForExecution(ready, stream.id, 'agent-one', deliveryContext)).toBeUndefined()
  expect(workStreamTargetForExecution(ready, stream.id, 'agent-two', deliveryContext)).toMatchObject({
    state: 'actionable',
  })
  const revised = currentWorkStreamRouting(stream, { ...run, version: run.version + 1 }, [])
  expect(workStreamTargetForExecution(revised, stream.id, 'agent-two', deliveryContext)).toBeUndefined()
  const held = currentWorkStreamRouting(stream, run, [{ id: 'delivery-hold', flowAttemptId: 19 }])
  expect(workStreamTargetForExecution(held, stream.id, 'agent-two', deliveryContext)).toMatchObject({
    state: 'waiting',
    waitIds: ['delivery-hold'],
  })
  const external = currentWorkStreamRouting(stream, run, [], { awaitsExternalDelivery: true })
  expect(workStreamTargetForExecution(external, stream.id, 'agent-two', deliveryContext)).toMatchObject({
    state: 'external',
  })
})
