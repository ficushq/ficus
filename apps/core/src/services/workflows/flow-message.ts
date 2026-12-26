import { z } from 'zod'

/**
 * Everything the delivery rules may read of a message (`isCurrentFlowMessage`, execution.ts). Delivery
 * passes the whole inbox row; the stall check passes exactly these fields (fleet-alerts/demand.ts). A rule
 * that needs another field does not compile until the field is listed here, and is then passed by both.
 */
export const FLOW_MESSAGE_FIELDS = ['id', 'recipientId', 'senderType', 'senderId', 'idempotencyKey'] as const

export const FLOW_MESSAGE_METADATA_FIELDS = [
  'assistantForPerson',
  'attemptId',
  'delivery',
  'deliveryVersion',
  'event',
  'flowVersion',
  'integrationDeliveryId',
  'pullRequests',
  'reason',
  'recoveryId',
  'source',
  'stepId',
  'waitId',
  'workStreamId',
  'workStreamReadmission',
] as const

/** Stored JSON, so any value is possible: a rule has to check the type of what it uses. */
export type FlowMessageMetadata = { readonly [Field in (typeof FLOW_MESSAGE_METADATA_FIELDS)[number]]?: unknown }

export type FlowMessage = { readonly [Field in (typeof FLOW_MESSAGE_FIELDS)[number]]?: string | null } & {
  readonly metadata?: FlowMessageMetadata | null
}

/**
 * The work stream a message names, or null when the value is no ID. Postgres raises an error when an ID
 * column is compared with such a value, and inside a transaction that ends every other check in it too.
 */
export function flowMessageStreamId(message: FlowMessage): string | null {
  return z.uuid().safeParse(message.metadata?.workStreamId).data ?? null
}
