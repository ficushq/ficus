import { expect, test } from 'bun:test'
import { initialRecoveryState } from '../services/recovery/policy'
import { planWorkStreamRecoveryImport } from './work-stream-recovery-migration'

const first = 'first'
const actor = 'worker'
const current = { workStreamId: first, attemptId: 7, stepId: 'execute' }
const state = {
  ...initialRecoveryState('resume the task'),
  failures: 2,
  cycleFailures: 2,
  managerCycles: 1,
  nextRetryAt: 123,
}
const episode = { workStreamId: first, agentId: actor, flowAttemptId: 7, state, version: 15, executionId: 'execution' }
const routing = {
  version: 4,
  waitIds: [],
  delivery: null,
  attempts: [
    { ...current, agentId: actor, actor: 'agent' as const, state: 'waiting' as const, waitIds: ['dependency'] },
  ],
}

test('keeps an exact in-flight record and does not treat a scoped wait as a new budget', () => {
  expect(planWorkStreamRecoveryImport(episode, routing, { agentId: actor, context: current })).toBeNull()
})

test.each([null, { ...current, workStreamId: 'other' }, { ...current, attemptId: 8 }, { ...current, stepId: 'other' }])(
  'quarantines an ambiguous execution origin without spending or rebinding recovery',
  (context) => {
    expect(planWorkStreamRecoveryImport(episode, routing, { agentId: actor, context })).toEqual({
      state: {
        ...state,
        state: 'waiting-owner',
        ownerEscalated: true,
        ownerFallback: true,
        nextRetryAt: null,
        legacyImportUnbound: true,
      },
      version: 16,
    })
  }
)

test('does not upgrade a stopped record into a new decision or replay a prior import', () => {
  expect(planWorkStreamRecoveryImport({ ...episode, state: { ...state, state: 'stopped' } }, routing, null)).toBeNull()
  expect(
    planWorkStreamRecoveryImport(
      { ...episode, state: { ...state, state: 'waiting-owner', legacyImportUnbound: true } },
      routing,
      null
    )
  ).toBeNull()
})
