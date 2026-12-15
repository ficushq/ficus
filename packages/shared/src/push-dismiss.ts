import { z } from 'zod'
import { PUSH_RELAY_PROTOCOL, relayBindingTokenSchema, relaySendSchema } from './push-relay'

/**
 * Silent "dismiss" pushes: when something a user was pushed about is handled elsewhere (an inbox
 * message read on the web, a question answered, a review decided, a completion cleared from the
 * Feed), Core asks the user's phones to remove that notification.
 *
 * APNs has no API to delete a delivered notification. The only remote option is a background push
 * (`content-available: 1`, `apns-push-type: background`, `apns-priority: 5`) that wakes the app so
 * it can remove notifications locally. iOS throttles these and never delivers them to a force-quit
 * app, so dismissal is best effort; the app's own cleanup on launch is the reliable fallback.
 *
 * A notification is named by its push key: the APNs collapse id (on iOS it becomes the
 * notification request identifier), the web push tag, and the relay `collapseKey`. Every push that
 * may later be dismissed carries one of the keys built below.
 */

/** APNs rejects an `apns-collapse-id` longer than 64 bytes; the relay schema uses the same bound. */
export const PUSH_KEY_MAX_LENGTH = 64

/**
 * Keys per dismiss push. 32 keys of at most 64 characters plus JSON quoting is about 2.2 KB, which
 * keeps a dismiss payload well under the 4 KB limit APNs and FCM place on a background/data push,
 * with room for the envelope. Senders split longer lists into several pushes.
 */
export const PUSH_DISMISS_MAX_KEYS = 32

/** Identifier characters only, so a key can never carry content into a payload. */
export const pushKeySchema = z
  .string()
  .min(1)
  .max(PUSH_KEY_MAX_LENGTH)
  .regex(/^[A-Za-z0-9_-]+(?::[A-Za-z0-9_.-]+)*$/)

/** An inbox message push that names no other subject. */
export const inboxPushKey = (messageId: string) => `inbox:${messageId}`
/** An async agent question push. */
export const questionPushKey = (questionId: string) => `question:${questionId}`
/** A work stream lifecycle push (ready for review, blocked, completed); a newer one replaces an older one. */
export const workStreamPushKey = (workStreamId: string) => `ws:${workStreamId}`

/**
 * An Action Center item push. Action ids are composite (`workstream-review:<workStreamId>:<waitId>`)
 * and `action:<actionId>` can exceed the 64-byte APNs limit, so a long id keeps its last segment
 * (the wait id, unique on its own) and anything still too long is reduced to a stable digest.
 * Deterministic, so Core can rebuild the key when the action resolves.
 */
export function actionPushKey(actionId: string): string {
  const full = `action:${actionId}`
  if (full.length <= PUSH_KEY_MAX_LENGTH && pushKeySchema.safeParse(full).success) return full
  const last = `action:${actionId.split(':').pop() ?? ''}`
  if (last.length <= PUSH_KEY_MAX_LENGTH && pushKeySchema.safeParse(last).success) return last
  return `action:h${stableDigest(actionId)}`
}

/**
 * Two 32-bit FNV-1a passes as 16 hex characters. Not a security boundary, only a stable short name;
 * kept free of node:crypto because the mobile app imports this module.
 */
function stableDigest(value: string): string {
  let a = 0x811c9dc5
  let b = 0x01000193 ^ value.length
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    a = Math.imul(a ^ code, 0x01000193) >>> 0
    b = Math.imul(b ^ code, 0x01000193 ^ 0x5bd1e995) >>> 0
  }
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0')
}

/** The typed dismiss message every transport carries: the keys of notifications to remove. */
export const PUSH_DISMISS_TYPE = 'dismiss' as const
export const pushDismissMessageSchema = z.strictObject({
  type: z.literal(PUSH_DISMISS_TYPE),
  keys: z.array(pushKeySchema).min(1).max(PUSH_DISMISS_MAX_KEYS),
})
export type PushDismissMessage = z.infer<typeof pushDismissMessageSchema>

/** Unique keys, in order, split into lists a single dismiss push can carry. */
export function chunkPushDismissKeys(keys: Iterable<string>, size = PUSH_DISMISS_MAX_KEYS): string[][] {
  const unique = [...new Set(keys)].filter((key) => pushKeySchema.safeParse(key).success)
  const chunks: string[][] = []
  for (let i = 0; i < unique.length; i += size) chunks.push(unique.slice(i, i + size))
  return chunks
}

/**
 * The APNs body for a dismiss push. Deliberately no `alert`, `sound` or `badge`: any of them would
 * make iOS show something, and a background push must carry `content-available: 1` only. Send it
 * with `apns-push-type: background` and `apns-priority: 5` (see buildApnsHeaders).
 */
export function buildApnsDismissPayload(keys: string[]): Record<string, unknown> {
  const message = pushDismissMessageSchema.parse({ type: PUSH_DISMISS_TYPE, keys })
  return { aps: { 'content-available': 1 }, ...message }
}

/**
 * Relay request for the dismiss kind, posted to the same send endpoint as an alert. An alert
 * request has no `kind` (see relaySendSchema), so existing alert senders and relays are unchanged;
 * a relay that predates this schema rejects the request, which senders treat as a quiet no-op.
 * Dismissal carries no content and ignores the device's notification policy: removing a
 * notification the device already shows is never a disclosure.
 */
export const relayDismissSendSchema = z.strictObject({
  version: z.literal(PUSH_RELAY_PROTOCOL),
  kind: z.literal(PUSH_DISMISS_TYPE),
  bindingToken: relayBindingTokenSchema,
  eventId: z.uuid(),
  keys: z.array(pushKeySchema).min(1).max(PUSH_DISMISS_MAX_KEYS),
})
export type RelayDismissSend = z.infer<typeof relayDismissSendSchema>

/** What an updated relay accepts on its send endpoint: an alert (no `kind`) or a dismiss. */
export const relaySendRequestSchema = z.union([relaySendSchema, relayDismissSendSchema])
export type RelaySendRequest = z.infer<typeof relaySendRequestSchema>

/**
 * FCM data messages carry string values only, so on Android the dismiss message travels as
 * `{ type: 'dismiss', keys: '<JSON array>' }`. On iOS the keys stay a JSON array beside `aps`.
 */
export function pushDismissData(keys: string[]): { type: typeof PUSH_DISMISS_TYPE; keys: string } {
  const message = pushDismissMessageSchema.parse({ type: PUSH_DISMISS_TYPE, keys })
  return { type: message.type, keys: JSON.stringify(message.keys) }
}

/**
 * Read a dismiss message from a received push (APNs userInfo or FCM data). Returns null for any
 * other push or a malformed one, so a client can call it on every background delivery.
 */
export function parsePushDismissMessage(data: unknown): PushDismissMessage | null {
  if (!data || typeof data !== 'object') return null
  const record = data as { type?: unknown; keys?: unknown }
  if (record.type !== PUSH_DISMISS_TYPE) return null
  let keys = record.keys
  if (typeof keys === 'string') {
    try {
      keys = JSON.parse(keys)
    } catch {
      return null
    }
  }
  const parsed = pushDismissMessageSchema.safeParse({ type: PUSH_DISMISS_TYPE, keys })
  return parsed.success ? parsed.data : null
}
