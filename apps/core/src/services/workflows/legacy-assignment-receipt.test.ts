import { expect, it } from 'bun:test'
import { legacyAssignmentInboxStreamId } from './legacy-assignment-receipt'

const workStreamId = crypto.randomUUID()
const row = (metadata: Record<string, unknown>) => ({
  id: crypto.randomUUID(),
  recipientId: crypto.randomUUID(),
  recipientType: 'agent',
  senderType: 'system',
  metadata,
})

it('reads continuation mail as scoped to its stream', () => {
  expect(legacyAssignmentInboxStreamId(row({ source: 'work-stream-continuation', workStreamId }))).toBe(workStreamId)
})

it.each([
  ['stored before the fix', { source: 'work-stream-continuation', event: 'idle', workStreamId }],
  ['current', { source: 'work-stream-idle', event: 'idle', workStreamId }],
])('an idle notice (%s) is not continuation mail', (_shape, metadata) => {
  expect(legacyAssignmentInboxStreamId(row(metadata))).toBeNull()
})
