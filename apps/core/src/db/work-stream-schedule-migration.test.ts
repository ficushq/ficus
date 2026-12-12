import { expect, test } from 'bun:test'
import { planLegacyWorkStreamSchedule } from './work-stream-schedule-migration'

const authored = {
  type: 'create_work_stream',
  title: 'Check deliveries',
  description: 'Validate the weekly results.',
  handoffMessage: 'Start with the oldest receipt.',
  agentTypes: ['engineer'],
  assigneeAgentIndex: 0,
  completionMode: 'pr-merge',
}

test('converts a single explicitly assigned agent type without changing the scheduled brief or delivery policy', () => {
  const plan = planLegacyWorkStreamSchedule(authored)
  expect(plan).toMatchObject({
    disposition: 'convert',
    action: {
      type: 'create_work_stream',
      title: authored.title,
      description: authored.description,
      handoffMessage: authored.handoffMessage,
      workflow: {
        kind: 'inline',
        definition: {
          participants: { worker: { agentTypeId: 'engineer' } },
          completion: { mode: 'reviewed-merge' },
        },
      },
    },
  })
  if (plan.disposition !== 'convert') throw new Error('Expected an unambiguous conversion')
  expect(plan.action).not.toHaveProperty('assigneeAgentIndex')
  expect(plan.action).not.toHaveProperty('agentTypes')
  expect(plan.action).not.toHaveProperty('completionMode')
  expect(planLegacyWorkStreamSchedule({ ...plan.action })).toEqual({ disposition: 'unchanged' })
})

test.each([
  { ...authored, assigneeAgentIndex: undefined },
  { ...authored, assigneeAgentIndex: 1 },
  { ...authored, agentTypes: ['engineer', 'reviewer'] },
  { ...authored, agentIds: ['fixed-agent'] },
  { ...authored, assigneeAgentId: 'fixed-agent' },
  { ...authored, completionMode: 'unknown' },
  { ...authored, completionMode: undefined },
  { ...authored, workflow: { kind: 'default' } },
])('leaves a conflicting or under-specified legacy action for an explicit workflow choice', (action) => {
  expect(planLegacyWorkStreamSchedule(action)).toMatchObject({ disposition: 'owner-hold' })
})

test('preserves the standalone spawn path and never reroutes an in-flight legacy schedule', () => {
  expect(
    planLegacyWorkStreamSchedule({ type: 'spawn_agent', agentTypeId: 'engineer', prompt: 'Check receipts.' })
  ).toEqual({
    disposition: 'unchanged',
  })
  expect(planLegacyWorkStreamSchedule(authored, true)).toMatchObject({ disposition: 'owner-hold' })
  expect(
    planLegacyWorkStreamSchedule({
      type: 'spawn_agent',
      agentTypeId: 'engineer',
      prompt: 'Check receipts.',
      workStream: { title: 'Receipt check', description: 'After the export.', completionMode: 'review-approval' },
    })
  ).toMatchObject({
    disposition: 'convert',
    action: {
      type: 'create_work_stream',
      title: 'Receipt check',
      description: 'After the export.',
      handoffMessage: 'Check receipts.',
      workflow: { definition: { completion: { mode: 'review-approval' } } },
    },
  })
})
