import { expect, test } from 'bun:test'
import { legacyAssignmentReceiptKey, planLegacyWorkStreamAssignment } from './legacy-work-stream-assignment'

const at = '2026-12-01T00:00:00.000Z'
const later = '2026-12-01T00:00:01.000Z'
const stream = {
  id: crypto.randomUUID(),
  squadId: crypto.randomUUID(),
  status: 'active' as const,
  assigneeAgentId: crypto.randomUUID(),
  createdAt: at,
  updatedAt: at,
  lastAdmittedAt: later,
  completionMode: 'review-approval',
}
const actor = { id: stream.assigneeAgentId, squadId: stream.squadId, agentTypeId: 'engineer', available: true }
const receipt = {
  id: crypto.randomUUID(),
  recipientId: actor.id,
  recipientType: 'agent' as const,
  senderType: 'system' as const,
  subject: 'Work stream handed off to you: Verify the queue',
  createdAt: later,
  readAt: null,
  deliveredAt: null,
  metadata: { event: 'assigned', workStreamId: stream.id, squadId: stream.squadId, transitionAt: at },
  arrival: { workStreamId: stream.id, recipientAgentId: actor.id, kind: 'assignment', origin: 'system' },
}
const key = legacyAssignmentReceiptKey(receipt)
const basis = {
  stream,
  actor,
  existingFlow: 'absent' as const,
  cycle: { generation: 1, assigneeAgentId: actor.id, cycleStartedAt: at },
  receipts: [{ ...receipt, idempotencyKey: key }],
  acceptedReceiptIds: [],
  hasReviewWait: false,
}

test('retains a proven first-cohort pending receipt on the same borrowed agent without changing its identity', () => {
  expect(planLegacyWorkStreamAssignment(basis)).toMatchObject({
    disposition: 'borrow',
    assignment: { disposition: 'pending', inboxId: receipt.id },
    definition: {
      participants: { worker: { agentTypeId: actor.agentTypeId } },
      completion: { mode: 'review-approval' },
    },
  })
  const other = { ...stream, id: crypto.randomUUID(), status: 'queued' as const, updatedAt: at, lastAdmittedAt: null }
  expect(planLegacyWorkStreamAssignment({ ...basis, stream: other, cycle: null, receipts: [] })).toMatchObject({
    disposition: 'borrow',
    assignment: { disposition: 'admit' },
  })
})

test('keeps already accepted delivery as history, not a second assignment', () => {
  expect(
    planLegacyWorkStreamAssignment({
      ...basis,
      receipts: [{ ...basis.receipts[0]!, deliveredAt: later }],
      acceptedReceiptIds: [receipt.id],
    })
  ).toMatchObject({ disposition: 'borrow', assignment: { disposition: 'accepted', inboxId: receipt.id } })
  expect(
    planLegacyWorkStreamAssignment({ ...basis, receipts: [{ ...basis.receipts[0]!, deliveredAt: later }] })
  ).toMatchObject({
    disposition: 'borrow',
    assignment: { disposition: 'owner-hold' },
  })
})

test('fences reused, copied, competing and incomplete assignment receipts without guessing', () => {
  for (const input of [
    { ...basis, receipts: [{ ...basis.receipts[0]!, idempotencyKey: null }] },
    { ...basis, receipts: [{ ...basis.receipts[0]!, arrival: null }] },
    { ...basis, receipts: [{ ...basis.receipts[0]!, senderType: 'agent' }] },
    { ...basis, cycle: { ...basis.cycle, generation: 3 } },
    { ...basis, cycle: { ...basis.cycle, cycleStartedAt: '2026-12-01T00:00:02.000Z' } },
    { ...basis, receipts: [...basis.receipts, { ...basis.receipts[0]!, id: crypto.randomUUID() }] },
  ])
    expect(planLegacyWorkStreamAssignment(input)).toMatchObject({
      disposition: 'borrow',
      assignment: { disposition: 'owner-hold' },
    })
})

test('does not overwrite prepared workflows or fabricate a missing or unavailable worker or review decision', () => {
  expect(planLegacyWorkStreamAssignment({ ...basis, existingFlow: 'active' })).toEqual({ disposition: 'preserve' })
  expect(planLegacyWorkStreamAssignment({ ...basis, existingFlow: 'prepared' })).toMatchObject({
    disposition: 'owner-hold',
    reason: 'prepared-flow',
  })
  expect(planLegacyWorkStreamAssignment({ ...basis, actor: { ...actor, available: false } })).toMatchObject({
    disposition: 'owner-hold',
    reason: 'unavailable-worker',
  })
  expect(planLegacyWorkStreamAssignment({ ...basis, hasReviewWait: true })).toMatchObject({
    disposition: 'owner-hold',
    reason: 'legacy-review',
  })
})
