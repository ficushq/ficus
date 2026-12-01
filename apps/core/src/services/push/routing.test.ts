import { describe, expect, test } from 'bun:test'
import { assistantPushDestination, relayRoutingSchema } from '@ficus/shared/push-relay'
import { sanitizeRelayRouting } from './routing'

// The schema a relay deployed before the Assistant destination validates with.
const legacyRelayRoutingSchema = relayRoutingSchema.omit({
  destination: true,
  destinationVersion: true,
  assistantConversationId: true,
  assistantTaskId: true,
})

const conversationId = '507a9ac0-164e-4f49-9441-e57522bdc52b'
const taskId = '6f3b8a1e-1c2d-4e5f-8a9b-0c1d2e3f4a5b'
const messageId = '0f8fad5b-d9cb-469f-a165-70867728950e'
const routing = { eventType: 'message', messageId, ...assistantPushDestination(conversationId, taskId) }

describe('sanitizeRelayRouting receiver target', () => {
  test('defaults to the legacy shape, which both the legacy and the updated relay schema accept', () => {
    const legacy = sanitizeRelayRouting(routing)
    expect(legacy).toEqual({ eventType: 'message', messageId })
    expect(legacyRelayRoutingSchema.safeParse(legacy).success).toBe(true)
    expect(relayRoutingSchema.safeParse(legacy).success).toBe(true)
    expect(sanitizeRelayRouting(routing, 'legacy-receiver')).toEqual(legacy)
  })

  test('the updated receiver keeps the Assistant destination, which a legacy relay would reject whole', () => {
    const updated = sanitizeRelayRouting(routing, 'assistant-destination-v1')
    expect(updated).toEqual({
      eventType: 'message',
      messageId,
      destination: 'assistant',
      destinationVersion: 1,
      assistantConversationId: conversationId,
      assistantTaskId: taskId,
    })
    expect(relayRoutingSchema.safeParse(updated).success).toBe(true)
    expect(legacyRelayRoutingSchema.safeParse(updated).success).toBe(false)
  })

  test('drops malformed destination values field by field and keeps the rest', () => {
    expect(
      sanitizeRelayRouting(
        {
          messageId,
          destination: 'webapp',
          destinationVersion: 2,
          assistantConversationId: 'not-a-uuid',
          assistantTaskId: 'please approve the refund',
        },
        'assistant-destination-v1'
      )
    ).toEqual({ messageId })
    expect(
      sanitizeRelayRouting({ ...routing, assistantTaskId: `${taskId} extra` }, 'assistant-destination-v1')
    ).toEqual({
      eventType: 'message',
      messageId,
      destination: 'assistant',
      destinationVersion: 1,
      assistantConversationId: conversationId,
    })
  })
})
