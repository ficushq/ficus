import { ASSISTANT_DESTINATION_ROUTING_KEYS, relayRoutingSchema, type RelayRouting } from '@ficus/shared/push-relay'

/**
 * Which relay schema the receiving relay validates with. Relays use a strict schema and senders
 * have no capability negotiation, so an older relay rejects a whole send carrying a key it does
 * not know. `legacy-receiver` (the default) keeps the routing shape every deployed relay accepts;
 * `assistant-destination-v1` also forwards the typed Assistant destination and may be used only
 * once every receiving relay (self-hosted and managed) runs a schema that includes it.
 */
export type RelayReceiver = 'legacy-receiver' | 'assistant-destination-v1'

const LEGACY_ROUTING_KEYS = [
  'squadId',
  'agentId',
  'workStreamId',
  'waitId',
  'questionId',
  'messageId',
  'actionId',
  'eventType',
  'workStreamNumber',
  'preview',
  'collapseKey',
  'threadKey',
  'interruptionLevel',
] as const

/**
 * The routing fields the relay schema accepts, each validated on its own: a field the
 * schema rejects is dropped and the rest still travel, so one bad value never costs the
 * whole alert. Validating the object at once used to fail every question and wait alert
 * when the schema still wanted a UUID for the composite Action Center id.
 */
export function sanitizeRelayRouting(
  routing: Record<string, unknown>,
  receiver: RelayReceiver = 'legacy-receiver'
): RelayRouting {
  const keys =
    receiver === 'assistant-destination-v1'
      ? [...LEGACY_ROUTING_KEYS, ...ASSISTANT_DESTINATION_ROUTING_KEYS]
      : LEGACY_ROUTING_KEYS
  const allowed: RelayRouting = {}
  for (const key of keys) {
    if (routing[key] !== undefined) {
      const candidate = relayRoutingSchema.safeParse({ [key]: routing[key] })
      if (candidate.success) Object.assign(allowed, candidate.data)
    }
  }
  return allowed
}
