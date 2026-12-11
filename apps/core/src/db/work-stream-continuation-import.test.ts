import { expect, test } from 'bun:test'
import type { WorkStreamRouting } from '@ficus/shared'
import { planContinuationImport } from './work-stream-continuation-import-plan'

const workStreamId = 'stream'
const route: WorkStreamRouting = {
  version: 7,
  waitIds: ['stream-hold'],
  attempts: [
    { attemptId: 1, stepId: 'work', actor: 'agent', agentId: 'worker', state: 'waiting', waitIds: ['stream-hold'] },
    { attemptId: 2, stepId: 'test', actor: 'agent', agentId: 'tester', state: 'waiting', waitIds: ['stream-hold'] },
  ],
  delivery: null,
}
const execution = {
  id: 'trigger',
  agentId: 'worker',
  status: 'completed' as const,
  flowContext: { workStreamId, attemptId: 1, stepId: 'work' },
}
const old = {
  workStreamId,
  assigneeAgentId: 'worker',
  generation: 4,
  cycleStartedAt: new Date('2026-12-11T00:00:00Z'),
  progressExecutionId: null,
  status: 'pending' as const,
  triggerExecutionId: 'trigger',
  deliveryExecutionId: null,
  deliveryMessageId: null,
  normalAttemptCount: 1,
  transportAttemptCount: 2,
  deliveryAttemptCount: 1,
  clientId: 'preserve-the-old-receipt',
  deliveryPrompt: 'Retained task',
  nextAttemptAt: new Date('2026-12-11T00:01:00Z'),
  claimToken: 'previous-claim',
  claimedAt: new Date('2026-12-11T00:00:59Z'),
  lastDeliveredAt: null,
  lastError: 'prior outcome unknown',
  createdAt: new Date('2026-12-11T00:00:00Z'),
  updatedAt: new Date('2026-12-11T00:00:59Z'),
}

test('preserves a due receipt, watermark and all budgets for an exact but held attempt', () => {
  const plan = planContinuationImport(old, route, [execution])
  expect(plan).toEqual({
    disposition: 'import',
    row: {
      ...Object.fromEntries(Object.entries(old).filter(([field]) => field !== 'assigneeAgentId')),
      targetKey: 'attempt:1',
    },
  })
})

test('never attributes mixed sibling, missing, or obsolete execution evidence to the current primary', () => {
  for (const hint of [
    null,
    { ...execution.flowContext, attemptId: 99 },
    { ...execution.flowContext, stepId: 'test', attemptId: 2 },
  ]) {
    expect(planContinuationImport(old, route, [{ ...execution, flowContext: hint }])).toEqual({
      disposition: 'owner-hold',
      reason: 'unbound-execution',
      old,
    })
  }
  expect(planContinuationImport(old, route, [])).toMatchObject({
    disposition: 'owner-hold',
    reason: 'missing-execution',
  })
  expect(
    planContinuationImport({ ...old, deliveryExecutionId: 'other' }, route, [
      execution,
      {
        id: 'other',
        agentId: 'tester',
        status: 'completed',
        flowContext: { workStreamId, attemptId: 2, stepId: 'test' },
      },
    ])
  ).toMatchObject({ disposition: 'owner-hold', reason: 'mixed-executions' })
})

test('imports only an exact delivery version even when the completed agent is still the same', () => {
  const ready: WorkStreamRouting = {
    ...route,
    attempts: [],
    delivery: { attemptId: 1, version: 7, stepId: 'work', agentId: 'worker', state: 'external', waitIds: [] },
  }
  expect(planContinuationImport(old, ready, [execution])).toMatchObject({ disposition: 'owner-hold' })
  expect(
    planContinuationImport(old, ready, [
      { ...execution, flowContext: { ...execution.flowContext, deliveryVersion: 7 } },
    ])
  ).toMatchObject({
    disposition: 'import',
    row: { targetKey: 'delivery:1:7', transportAttemptCount: 2 },
  })
})

test('an apparently empty cycle retains its replay cutoff; an unattributed budget stays held', () => {
  const idle = {
    ...old,
    status: 'idle' as const,
    clientId: null,
    triggerExecutionId: null,
    claimToken: null,
    claimedAt: null,
    deliveryPrompt: null,
    nextAttemptAt: null,
    lastError: null,
  }
  expect(planContinuationImport(idle, route, [])).toMatchObject({
    disposition: 'owner-hold',
    reason: 'missing-execution',
  })
  expect(
    planContinuationImport(
      { ...idle, generation: 1, normalAttemptCount: 0, transportAttemptCount: 0, deliveryAttemptCount: 0 },
      route,
      []
    )
  ).toMatchObject({
    disposition: 'import',
    row: { targetKey: 'attempt:1', cycleStartedAt: idle.cycleStartedAt, status: 'idle' },
  })
  expect(planContinuationImport(old, null, [execution])).toMatchObject({
    disposition: 'owner-hold',
    reason: 'unbound-execution',
  })
})

test('an exact delivered legacy normal receipt cannot open a second normal wake budget', () => {
  const spent = {
    ...old,
    status: 'delivered' as const,
    clientId: 'work-stream-continuation:stream:4:trigger',
    normalAttemptCount: 0,
  }
  expect(planContinuationImport(spent, route, [execution])).toMatchObject({
    disposition: 'import',
    row: {
      clientId: spent.clientId,
      normalAttemptCount: 1,
      transportAttemptCount: spent.transportAttemptCount,
    },
  })
})

test('missing trigger evidence does not hide a known conflicting execution later in the ledger', () => {
  const mixed = { ...old, deliveryExecutionId: 'sibling' }
  const sibling = {
    id: 'sibling',
    agentId: 'tester',
    status: 'completed' as const,
    flowContext: { ...execution.flowContext, attemptId: 2, stepId: 'test' },
  }
  expect(planContinuationImport(mixed, route, [sibling])).toMatchObject({
    disposition: 'owner-hold',
    reason: 'mixed-executions',
    old: mixed,
  })
})
