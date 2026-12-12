import { expect, test } from 'bun:test'
import type { WorkStreamRouting } from './types'
import { workStreamCurrentAgentIds } from './work-stream-routing'

const routing: WorkStreamRouting = {
  version: 2,
  waitIds: [],
  attempts: [
    { attemptId: 2, stepId: 'review', actor: 'agent', agentId: 'reviewer', state: 'waiting', waitIds: ['hold'] },
    { attemptId: 3, stepId: 'test', actor: 'agent', agentId: 'tester', state: 'actionable', waitIds: [] },
    { attemptId: 4, stepId: 'approve', actor: 'human', agentId: null, state: 'waiting', waitIds: ['approval'] },
  ],
  delivery: null,
}

test('shows workflow actors and prefers workflow facts even when a primary is present', () => {
  const stream = { routing, assigneeAgentId: 'historical' }
  expect(workStreamCurrentAgentIds(stream)).toEqual(['reviewer', 'tester'])
  expect(workStreamCurrentAgentIds(stream, { actionableOnly: true })).toEqual(['tester'])
  expect(workStreamCurrentAgentIds({ ...stream, routing: null })).toEqual([])
})

test('accepts old servers that omit routing without confusing external delivery with work to do', () => {
  expect(workStreamCurrentAgentIds({ assigneeAgentId: 'legacy' })).toEqual(['legacy'])
  expect(workStreamCurrentAgentIds({ assigneeAgentId: null })).toEqual([])
  const stream = {
    assigneeAgentId: 'historical',
    routing: {
      ...routing,
      attempts: [],
      delivery: {
        attemptId: 2,
        stepId: 'review',
        version: 2,
        agentId: 'reviewer',
        state: 'external' as const,
        waitIds: [],
      },
    },
  }
  expect(workStreamCurrentAgentIds(stream)).toEqual(['reviewer'])
  expect(workStreamCurrentAgentIds(stream, { actionableOnly: true })).toEqual([])
})
