import { describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { buildApnsHeaders, buildApnsPayload } from './apns'
import {
  actionPushKey,
  buildApnsDismissPayload,
  chunkPushDismissKeys,
  inboxPushKey,
  parsePushDismissMessage,
  PUSH_DISMISS_MAX_KEYS,
  PUSH_DISMISS_ORIGIN_MAX_LENGTH,
  PUSH_KEY_MAX_LENGTH,
  pushDismissData,
  pushKeySchema,
  questionPushKey,
  relayDismissSendSchema,
  relaySendRequestSchema,
  workStreamPushKey,
} from './push-dismiss'
import { relaySendSchema } from './push-relay'
import { relayLiveActivitySendSchema } from './live-activity-relay'

const uuid = () => randomUUID()
const bindingToken = `ficus_prd_${'b'.repeat(43)}`

describe('push keys', () => {
  test('name their subject and fit the APNs collapse id limit', () => {
    const id = uuid()
    expect(inboxPushKey(id)).toBe(`inbox:${id}`)
    expect(questionPushKey(id)).toBe(`question:${id}`)
    expect(workStreamPushKey(id)).toBe(`ws:${id}`)
    for (const key of [inboxPushKey(id), questionPushKey(id), workStreamPushKey(id)])
      expect(pushKeySchema.safeParse(key).success).toBe(true)
  })

  test('action keys keep short ids whole and shorten composite wait ids to the wait', () => {
    const question = uuid()
    expect(actionPushKey(`agent-question:${question}`)).toBe(`action:agent-question:${question}`)
    const ws = uuid()
    const wait = uuid()
    const review = actionPushKey(`workstream-review:${ws}:${wait}`)
    expect(review).toBe(`action:${wait}`)
    expect(review.length).toBeLessThanOrEqual(PUSH_KEY_MAX_LENGTH)
    // Deterministic, so the key can be rebuilt when the action resolves.
    expect(actionPushKey(`workstream-review:${ws}:${wait}`)).toBe(review)
  })

  test('an action id with no usable short form becomes a stable digest within the limit', () => {
    const long = `x:${'y'.repeat(120)}`
    const key = actionPushKey(long)
    expect(key).toMatch(/^action:h[0-9a-f]{16}$/)
    expect(actionPushKey(long)).toBe(key)
    expect(actionPushKey(`${long}z`)).not.toBe(key)
  })

  test('reject content-like or oversized keys', () => {
    expect(pushKeySchema.safeParse('hello world').success).toBe(false)
    expect(pushKeySchema.safeParse(`ws:${'a'.repeat(64)}`).success).toBe(false)
  })
})

describe('APNs dismiss push', () => {
  test('payload is silent: content-available only, no alert, sound or badge', () => {
    const keys = [inboxPushKey(uuid()), workStreamPushKey(uuid())]
    const payload = buildApnsDismissPayload(keys)
    expect(payload).toEqual({ aps: { 'content-available': 1 }, type: 'dismiss', keys })
    const aps = payload.aps as Record<string, unknown>
    for (const key of ['alert', 'sound', 'badge', 'interruption-level']) expect(aps[key]).toBeUndefined()
  })

  test('payload carries the server origin at the root, beside type and keys, as alert pushes do', () => {
    const keys = [inboxPushKey(uuid())]
    const origin = 'https://ficus.example.com'
    expect(buildApnsDismissPayload(keys, origin)).toEqual({
      aps: { 'content-available': 1 },
      type: 'dismiss',
      keys,
      origin,
    })
    // The alert payload puts the same value in the same place.
    expect(buildApnsPayload({ title: 't', body: 'b', data: { origin } }).origin).toBe(origin)
    // A server with a base path keeps it, and no origin means no field (not an empty one).
    expect(buildApnsDismissPayload(keys, 'https://example.com/ficus').origin).toBe('https://example.com/ficus')
    expect('origin' in buildApnsDismissPayload(keys)).toBe(false)
    expect('origin' in buildApnsDismissPayload(keys, '')).toBe(false)
  })

  test('payload refuses an origin that is not an http(s) URL or is too long', () => {
    const keys = [inboxPushKey(uuid())]
    expect(() => buildApnsDismissPayload(keys, 'not a url')).toThrow()
    expect(() => buildApnsDismissPayload(keys, 'javascript:alert(1)')).toThrow()
    expect(() =>
      buildApnsDismissPayload(keys, `https://example.com/${'a'.repeat(PUSH_DISMISS_ORIGIN_MAX_LENGTH)}`)
    ).toThrow()
    expect(buildApnsDismissPayload(keys, 'http://localhost:3000').origin).toBe('http://localhost:3000')
  })

  test('payload refuses an empty, oversized or invalid key list', () => {
    expect(() => buildApnsDismissPayload([])).toThrow()
    expect(() =>
      buildApnsDismissPayload(Array.from({ length: PUSH_DISMISS_MAX_KEYS + 1 }, () => inboxPushKey(uuid())))
    ).toThrow()
    expect(() => buildApnsDismissPayload(['not a key'])).toThrow()
  })

  test('a full batch of maximum-length keys stays well under the 4 KB payload limit', () => {
    const keys = Array.from({ length: PUSH_DISMISS_MAX_KEYS }, (_, i) => `k:${String(i).padStart(62, '0')}`)
    expect(keys.every((key) => key.length === PUSH_KEY_MAX_LENGTH)).toBe(true)
    const bytes = new TextEncoder().encode(JSON.stringify(buildApnsDismissPayload(keys))).byteLength
    expect(bytes).toBeLessThan(3072)
    // With a typical origin it stays in the same range.
    const withOrigin = JSON.stringify(buildApnsDismissPayload(keys, 'https://ficus.example.com'))
    expect(new TextEncoder().encode(withOrigin).byteLength).toBeLessThan(3072)
    // Even the longest origin the schema allows keeps it under 4 KB.
    const longest = `https://example.com/${'a'.repeat(PUSH_DISMISS_ORIGIN_MAX_LENGTH - 20)}`
    expect(longest.length).toBe(PUSH_DISMISS_ORIGIN_MAX_LENGTH)
    const longestBytes = new TextEncoder().encode(JSON.stringify(buildApnsDismissPayload(keys, longest))).byteLength
    expect(longestBytes).toBeLessThan(4096)
  })

  test('background headers use the background push type at priority 5 and no collapse id', () => {
    const headers = buildApnsHeaders({ jwt: 'jwt', topic: 'sh.ficus.mobile', pushType: 'background' })
    expect(headers['apns-push-type']).toBe('background')
    expect(headers['apns-priority']).toBe('5')
    expect(headers['apns-collapse-id']).toBeUndefined()
    expect(headers['apns-topic']).toBe('sh.ficus.mobile')
  })

  test('alert and live activity headers are unchanged (no explicit priority)', () => {
    const alert = buildApnsHeaders({ jwt: 'jwt', topic: 't', pushType: 'alert', collapseId: 'ws:1' })
    expect(alert).toEqual({
      authorization: 'bearer jwt',
      'apns-topic': 't',
      'apns-push-type': 'alert',
      'apns-collapse-id': 'ws:1',
      'content-type': 'application/json',
    })
    expect(buildApnsHeaders({ jwt: 'jwt', topic: 't', pushType: 'liveactivity' })['apns-priority']).toBeUndefined()
    // Alert payloads still sound by default.
    expect((buildApnsPayload({ title: 't', body: 'b' }).aps as Record<string, unknown>).sound).toBe('default')
  })
})

describe('relay dismiss schema', () => {
  const dismiss = { version: 1, kind: 'dismiss', bindingToken, eventId: uuid(), keys: [inboxPushKey(uuid())] }
  const alert = { version: 1, bindingToken, eventId: uuid(), routing: { eventType: 'message', collapseKey: 'ws:abc' } }

  test('validates the dismiss kind and nothing extra', () => {
    expect(relayDismissSendSchema.parse(dismiss)).toEqual(dismiss as never)
    expect(relayDismissSendSchema.safeParse({ ...dismiss, keys: [] }).success).toBe(false)
    expect(relayDismissSendSchema.safeParse({ ...dismiss, routing: {} }).success).toBe(false)
    expect(relayDismissSendSchema.safeParse({ ...dismiss, preview: { title: 'x', body: 'y' } }).success).toBe(false)
  })

  test('requests carry no caller-chosen origin; the relay adds the one it stored for the instance', () => {
    expect(relayDismissSendSchema.safeParse({ ...dismiss, origin: 'https://other.example.com' }).success).toBe(false)
    expect(relaySendRequestSchema.safeParse({ ...dismiss, origin: 'https://other.example.com' }).success).toBe(false)
  })

  test('existing alert sends still validate, alone and through the combined schema', () => {
    expect(relaySendSchema.parse(alert)).toEqual(alert as never)
    expect(relaySendRequestSchema.parse(alert)).toEqual(alert as never)
    expect(relaySendRequestSchema.parse(dismiss)).toEqual(dismiss as never)
    // An older relay (alert schema only) rejects the dismiss kind, which senders treat as a quiet no-op.
    expect(relaySendSchema.safeParse(dismiss).success).toBe(false)
  })

  test('live activity sends are a separate contract and unaffected', () => {
    const end = {
      version: 1,
      bindingToken: `ficus_pla_${'c'.repeat(43)}`,
      activityKey: uuid(),
      eventId: uuid(),
      sequence: 1,
      event: 'end',
    }
    expect(relayLiveActivitySendSchema.safeParse(end).success).toBe(true)
  })
})

describe('dismiss message helpers', () => {
  test('chunking dedupes, drops invalid keys and splits at the per-push limit', () => {
    const keys = Array.from({ length: PUSH_DISMISS_MAX_KEYS + 5 }, () => inboxPushKey(uuid()))
    const chunks = chunkPushDismissKeys([...keys, keys[0]!, 'bad key'])
    expect(chunks.map((chunk) => chunk.length)).toEqual([PUSH_DISMISS_MAX_KEYS, 5])
    expect(chunks.flat()).toEqual(keys)
    expect(chunkPushDismissKeys([])).toEqual([])
  })

  test('FCM data carries keys as a JSON string and both shapes parse back', () => {
    const keys = [workStreamPushKey(uuid())]
    const data = pushDismissData(keys)
    expect(data).toEqual({ type: 'dismiss', keys: JSON.stringify(keys) })
    expect(parsePushDismissMessage(data)).toEqual({ type: 'dismiss', keys })
    expect(parsePushDismissMessage(buildApnsDismissPayload(keys))).toEqual({ type: 'dismiss', keys })
    expect(parsePushDismissMessage({ type: 'open', keys })).toBeNull()
    expect(parsePushDismissMessage({ type: 'dismiss', keys: '{' })).toBeNull()
    expect(parsePushDismissMessage(null)).toBeNull()
  })

  test('both shapes carry the origin when given and parse it back', () => {
    const keys = [inboxPushKey(uuid()), workStreamPushKey(uuid())]
    const origin = 'https://ficus.example.com'
    const data = pushDismissData(keys, origin)
    expect(data).toEqual({ type: 'dismiss', keys: JSON.stringify(keys), origin })
    expect(Object.values(data).every((value) => typeof value === 'string')).toBe(true)
    expect(parsePushDismissMessage(data)).toEqual({ type: 'dismiss', keys, origin })
    expect(parsePushDismissMessage(buildApnsDismissPayload(keys, origin))).toEqual({ type: 'dismiss', keys, origin })
    expect('origin' in pushDismissData(keys)).toBe(false)
  })

  test('an origin-less message from an older sender still parses; a malformed origin does not', () => {
    const keys = [inboxPushKey(uuid())]
    expect(parsePushDismissMessage({ aps: { 'content-available': 1 }, type: 'dismiss', keys })).toEqual({
      type: 'dismiss',
      keys,
    })
    // A malformed scope never widens to an unscoped dismiss.
    expect(parsePushDismissMessage({ type: 'dismiss', keys, origin: 'not a url' })).toBeNull()
    expect(parsePushDismissMessage({ type: 'dismiss', keys, origin: 'ftp://example.com' })).toBeNull()
    expect(parsePushDismissMessage({ type: 'dismiss', keys, origin: 42 })).toBeNull()
  })
})
