import { describe, expect, jest, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import type { EventMap } from '@ficus/shared'
import { PUSH_DISMISS_MAX_KEYS, actionPushKey, inboxPushKey, questionPushKey } from '@ficus/shared/push-dismiss'
import {
  PushDismissals,
  PushDismissQueue,
  PushKeyRecord,
  dismissOrigin,
  pushKeyFor,
  pushRef,
  pushRefsFor,
  registerPushDismissTriggers,
  type DismissDevice,
  type DismissTransport,
} from './dismiss'
import { heldWaitCloseConfirmation } from '../../test-utils/wait-close-confirmation'

const uuid = () => randomUUID()

type Sent = { path: 'relay' | 'managed' | 'direct'; token: string; keys: string[]; platform?: string; origin?: string }

function harness(
  options: {
    devices?: Record<string, DismissDevice[]>
    relay?: boolean
    managed?: boolean
    appleEnabled?: boolean
    fail?: boolean
    origin?: string
  } = {}
) {
  const sent: Sent[] = []
  const iphone = (token: string): DismissDevice => ({
    apnsToken: token,
    platform: 'ios',
    environment: 'production',
    relayBindingToken: `binding-${token}`,
  })
  const transport: DismissTransport = {
    getDevices: async (userId) => options.devices?.[userId] ?? [iphone(`${userId}-phone`)],
    relayConfigured: () => options.relay === true,
    managed: () => options.managed === true,
    appleEnabled: () => options.appleEnabled !== false,
    origin: () => options.origin,
    sendRelay: async (token, keys) => {
      sent.push({ path: 'relay', token, keys })
      return options.fail ? { accepted: false, reason: 'unsupported' } : { accepted: true }
    },
    sendManaged: async (input) => {
      sent.push({
        path: 'managed',
        token: input.deviceToken,
        keys: input.keys,
        platform: input.platform,
        ...(input.origin ? { origin: input.origin } : {}),
      })
      return { ok: !options.fail }
    },
    sendDirect: async (token, keys, _environment, origin) => {
      sent.push({ path: 'direct', token, keys, ...(origin ? { origin } : {}) })
      return options.fail ? { ok: false, status: 410, reason: 'Unregistered' } : { ok: true, status: 200 }
    },
  }
  const record = new PushKeyRecord()
  const queue = new PushDismissQueue(record, transport, 60_000)
  return { sent, record, queue, dismissals: new PushDismissals(record, queue), iphone }
}

/** A minimal emitter with the `on` shape the triggers use. */
function fakeEmitter() {
  const handlers = new Map<string, Array<(data: unknown) => void>>()
  return {
    on<K extends keyof EventMap>(event: K, handler: (data: EventMap[K]) => void) {
      const list = handlers.get(event) ?? []
      list.push(handler as (data: unknown) => void)
      handlers.set(event, list)
      return () =>
        handlers.set(
          event,
          (handlers.get(event) ?? []).filter((h) => h !== handler)
        )
    },
    emit<K extends keyof EventMap>(event: K, data: EventMap[K]) {
      for (const handler of handlers.get(event) ?? []) handler(data)
    },
  }
}

describe('per-item push keys', () => {
  test('keep existing keys and otherwise name the inbox message, question or action', () => {
    const [messageId, questionId, ws, wait] = [uuid(), uuid(), uuid(), uuid()]
    expect(pushKeyFor({ collapseKey: `ws:${ws}`, messageId })).toBe(`ws:${ws}`)
    expect(pushKeyFor({ collapseKey: 'fleet:incident-1', messageId })).toBe('fleet:incident-1')
    expect(pushKeyFor({ messageId, questionId })).toBe(inboxPushKey(messageId))
    expect(pushKeyFor({ questionId, actionId: `agent-question:${questionId}` })).toBe(questionPushKey(questionId))
    expect(pushKeyFor({ actionId: `workstream-review:${ws}:${wait}` })).toBe(`action:${wait}`)
    expect(pushKeyFor({})).toBeUndefined()
  })

  test('different items get different keys, so they never replace each other', () => {
    expect(pushKeyFor({ messageId: uuid() })).not.toBe(pushKeyFor({ messageId: uuid() }))
    expect(pushKeyFor({ questionId: uuid() })).not.toBe(pushKeyFor({ questionId: uuid() }))
  })

  test('refs name every subject of the push and its mailbox', () => {
    const [messageId, questionId, waitId, userId] = [uuid(), uuid(), uuid(), uuid()]
    expect(
      pushRefsFor({ messageId, questionId, actionId: 'a:b', waitId }, { recipientType: 'user', recipientId: userId })
    ).toEqual([
      pushRef.message(messageId),
      pushRef.question(questionId),
      pushRef.action('a:b'),
      pushRef.wait(waitId),
      pushRef.mailbox('user', userId),
    ])
  })
})

describe('trigger recipients', () => {
  test('inbox message read dismisses only for the reader, and only that message', async () => {
    const h = harness()
    const emitter = fakeEmitter()
    registerPushDismissTriggers(emitter, () => h.dismissals)
    const [alice, bob, read, unread] = [uuid(), uuid(), uuid(), uuid()]
    h.dismissals.recordPush(
      [alice],
      inboxPushKey(read),
      pushRefsFor({ messageId: read }, { recipientType: 'user', recipientId: alice })
    )
    h.dismissals.recordPush(
      [alice],
      inboxPushKey(unread),
      pushRefsFor({ messageId: unread }, { recipientType: 'user', recipientId: alice })
    )
    h.dismissals.recordPush([bob], inboxPushKey(uuid()), [pushRef.mailbox('user', bob)])

    emitter.emit('inbox.messageRead', { messageId: read, recipientType: 'user', recipientId: alice })
    await h.queue.flushAll()
    expect(h.sent).toEqual([{ path: 'direct', token: `${alice}-phone`, keys: [inboxPushKey(read)] }])
    expect(h.record.has(alice, inboxPushKey(unread))).toBe(true)
  })

  test('read-all dismisses every pushed message in that mailbox for its owner in one push', async () => {
    const h = harness()
    const emitter = fakeEmitter()
    registerPushDismissTriggers(emitter, () => h.dismissals)
    const [alice, bob] = [uuid(), uuid()]
    const ids = Array.from({ length: 5 }, () => uuid())
    for (const id of ids)
      h.dismissals.recordPush(
        [alice],
        inboxPushKey(id),
        pushRefsFor({ messageId: id }, { recipientType: 'user', recipientId: alice })
      )
    h.dismissals.recordPush([bob], inboxPushKey(uuid()), [pushRef.mailbox('user', bob)])

    emitter.emit('inbox.allRead', { recipientType: 'user', recipientId: alice })
    await h.queue.flushAll()
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0]!.token).toBe(`${alice}-phone`)
    expect(h.sent[0]!.keys.sort()).toEqual(ids.map(inboxPushKey).sort())
  })

  test('agent and shared system mailbox events do not dismiss without a reader', async () => {
    const h = harness()
    const emitter = fakeEmitter()
    registerPushDismissTriggers(emitter, () => h.dismissals)
    const [alice, bob, messageId] = [uuid(), uuid(), uuid()]
    const refs = pushRefsFor({ messageId }, { recipientType: 'system', recipientId: 'system' })
    h.dismissals.recordPush([alice, bob], inboxPushKey(messageId), refs)

    emitter.emit('inbox.messageRead', { messageId, recipientType: 'system', recipientId: 'system' })
    emitter.emit('inbox.allRead', { recipientType: 'system', recipientId: 'system' })
    await h.queue.flushAll()
    expect(h.sent).toEqual([])

    // The route names the reader: only their phones drop the shared alert.
    h.dismissals.dismissByRef(pushRef.message(messageId), [alice])
    await h.queue.flushAll()
    expect(h.sent.map((s) => s.token)).toEqual([`${alice}-phone`])
    expect(h.record.has(bob, inboxPushKey(messageId))).toBe(true)
  })

  test('an answered or dismissed question is dismissed for every user it was pushed to', async () => {
    const h = harness()
    const emitter = fakeEmitter()
    registerPushDismissTriggers(emitter, () => h.dismissals)
    const [alice, bob, carol, answered, dismissed] = [uuid(), uuid(), uuid(), uuid(), uuid()]
    h.dismissals.recordPush([alice, bob], questionPushKey(answered), pushRefsFor({ questionId: answered }))
    h.dismissals.recordPush([carol], questionPushKey(dismissed), pushRefsFor({ questionId: dismissed }))

    emitter.emit('agent-question.answered', { questionId: answered, agentId: uuid(), squadId: null })
    emitter.emit('agent-question.dismissed', { questionId: dismissed, agentId: uuid(), squadId: null })
    await h.queue.flushAll()
    expect(h.sent.map((s) => `${s.token}=${s.keys.join(',')}`).sort()).toEqual(
      [
        `${alice}-phone=${questionPushKey(answered)}`,
        `${bob}-phone=${questionPushKey(answered)}`,
        `${carol}-phone=${questionPushKey(dismissed)}`,
      ].sort()
    )
  })

  test('a closed review or blocked wait dismisses its pushes, including a work stream notice, for everyone', async () => {
    const h = harness()
    const emitter = fakeEmitter()
    const checked: string[][] = []
    const { confirmation, settled } = heldWaitCloseConfirmation(async (ids) => {
      checked.push(ids)
      return ids
    })
    registerPushDismissTriggers(emitter, () => h.dismissals, confirmation)
    const [alice, bob, ws, wait, unpushed] = [uuid(), uuid(), uuid(), uuid(), uuid()]
    const actionId = `workstream-review:${ws}:${wait}`
    // The watcher notice keeps its ws: key and carries the wait it is about.
    h.dismissals.recordPush([alice], `ws:${ws}`, pushRefsFor({ messageId: uuid(), actionId, waitId: wait }))
    h.dismissals.recordPush([bob], actionPushKey(actionId), pushRefsFor({ actionId, waitId: wait }))

    emitter.emit('workStream.waitsClosed', { waitIds: [wait, unpushed] })
    await settled()
    // Only waits that were pushed cost a confirmation query.
    expect(checked).toEqual([[wait]])
    await h.queue.flushAll()
    expect(h.sent.map((s) => `${s.token}=${s.keys.join(',')}`).sort()).toEqual(
      [`${alice}-phone=ws:${ws}`, `${bob}-phone=${actionPushKey(actionId)}`].sort()
    )
  })

  test('a wait close that did not commit dismisses nothing', async () => {
    const h = harness()
    const emitter = fakeEmitter()
    const { confirmation, settled } = heldWaitCloseConfirmation(async () => [])
    registerPushDismissTriggers(emitter, () => h.dismissals, confirmation)
    const [alice, wait] = [uuid(), uuid()]
    h.dismissals.recordPush([alice], `action:${wait}`, [pushRef.wait(wait)])
    emitter.emit('workStream.waitsClosed', { waitIds: [wait] })
    expect(await settled()).toEqual([[]])
    await h.queue.flushAll()
    expect(h.sent).toEqual([])
    expect(h.record.has(alice, `action:${wait}`)).toBe(true)
  })

  test('the confirmation waits for the closing transaction before checking', () => {
    jest.useFakeTimers()
    const h = harness()
    const emitter = fakeEmitter()
    const checked: string[][] = []
    const off = registerPushDismissTriggers(emitter, () => h.dismissals, {
      delayMs: 40,
      closedWaitIds: async (ids) => {
        checked.push(ids)
        return ids
      },
    })
    try {
      const wait = uuid()
      h.dismissals.recordPush([uuid()], `action:${wait}`, [pushRef.wait(wait)])
      emitter.emit('workStream.waitsClosed', { waitIds: [wait] })
      jest.advanceTimersByTime(39)
      expect(checked).toEqual([])
      jest.advanceTimersByTime(1)
      expect(checked).toEqual([[wait]])
    } finally {
      off()
      jest.useRealTimers()
    }
  })

  test('feed-seen dismisses ws:<id> for that user only', async () => {
    const h = harness()
    const [alice, bob, ws] = [uuid(), uuid(), uuid()]
    h.dismissals.recordPush([alice, bob], `ws:${ws}`, [])
    h.dismissals.dismissKey(alice, `ws:${ws}`)
    await h.queue.flushAll()
    expect(h.sent).toEqual([{ path: 'direct', token: `${alice}-phone`, keys: [`ws:${ws}`] }])
    expect(h.record.has(bob, `ws:${ws}`)).toBe(true)
  })

  test('unregistering the triggers stops dismissals', async () => {
    const h = harness()
    const emitter = fakeEmitter()
    const off = registerPushDismissTriggers(emitter, () => h.dismissals)
    const [alice, questionId] = [uuid(), uuid()]
    h.dismissals.recordPush([alice], questionPushKey(questionId), pushRefsFor({ questionId }))
    off()
    emitter.emit('agent-question.answered', { questionId, agentId: uuid(), squadId: null })
    await h.queue.flushAll()
    expect(h.sent).toEqual([])
  })
})

describe('budget discipline', () => {
  test('items never pushed to the user send nothing', async () => {
    const h = harness()
    const [alice, bob, messageId, ws] = [uuid(), uuid(), uuid(), uuid()]
    h.dismissals.dismissByRef(pushRef.message(messageId))
    h.dismissals.dismissByRef(pushRef.mailbox('user', alice))
    h.dismissals.dismissKey(alice, `ws:${ws}`)
    // Pushed to bob only: alice reading it does nothing.
    h.dismissals.recordPush([bob], inboxPushKey(messageId), [pushRef.message(messageId)])
    h.dismissals.dismissByRef(pushRef.message(messageId), [alice])
    await h.queue.flushAll()
    expect(h.sent).toEqual([])
    expect(h.queue.pendingUsers()).toEqual([])
  })

  test('a burst within the window sends one push per device, split only past the per-push key limit', async () => {
    const alice = uuid()
    const h = harness({
      devices: {
        [alice]: [
          { apnsToken: 'iphone', platform: 'ios', environment: 'production', relayBindingToken: null },
          { apnsToken: 'ipad', platform: 'ios', environment: 'sandbox', relayBindingToken: null },
        ],
      },
    })
    const questions = Array.from({ length: PUSH_DISMISS_MAX_KEYS + 3 }, () => uuid())
    for (const id of questions) h.dismissals.recordPush([alice], questionPushKey(id), pushRefsFor({ questionId: id }))
    for (const id of questions.slice(0, 4)) h.dismissals.dismissByRef(pushRef.question(id))
    expect(h.queue.pendingUsers()).toEqual([alice])
    await h.queue.flushAll()
    expect(h.sent.map((s) => [s.token, s.keys.length])).toEqual([
      ['iphone', 4],
      ['ipad', 4],
    ])

    h.sent.length = 0
    for (const id of questions.slice(4)) h.dismissals.dismissByRef(pushRef.question(id))
    await h.queue.flushAll()
    expect(h.sent.map((s) => [s.token, s.keys.length]).sort()).toEqual(
      [
        ['iphone', PUSH_DISMISS_MAX_KEYS - 1],
        ['ipad', PUSH_DISMISS_MAX_KEYS - 1],
      ].sort()
    )
  })

  test('the batch window delays the send and merges later dismissals', async () => {
    const alice = uuid()
    const sent: string[][] = []
    const record = new PushKeyRecord()
    const queue = new PushDismissQueue(
      record,
      {
        getDevices: async () => [
          { apnsToken: 't', platform: 'ios', environment: 'production', relayBindingToken: null },
        ],
        relayConfigured: () => false,
        managed: () => false,
        appleEnabled: () => true,
        origin: () => undefined,
        sendRelay: async () => ({ accepted: true }),
        sendManaged: async () => ({ ok: true }),
        sendDirect: async (_token, keys) => {
          sent.push(keys)
          return { ok: true, status: 200 }
        },
      },
      30
    )
    queue.enqueue(alice, ['inbox:a'])
    queue.enqueue(alice, ['inbox:b'])
    expect(sent).toEqual([])
    await Bun.sleep(80)
    expect(sent).toEqual([['inbox:a', 'inbox:b']])
  })

  test('a key pushed again while its dismiss waits is kept', async () => {
    const h = harness()
    const [alice, ws] = [uuid(), uuid()]
    h.dismissals.recordPush([alice], `ws:${ws}`, [])
    h.dismissals.dismissKey(alice, `ws:${ws}`)
    // "Completed" replaces "Ready for review" before the window closes.
    h.dismissals.recordPush([alice], `ws:${ws}`, [])
    await h.queue.flushAll()
    expect(h.sent).toEqual([])
  })

  test('the record stays bounded per user and across users, and forgets expired pushes', () => {
    let now = 0
    const record = new PushKeyRecord({ keysPerUser: 3, users: 2, ttlMs: 1000 }, () => now)
    for (const key of ['inbox:1', 'inbox:2', 'inbox:3', 'inbox:4']) record.record('alice', key, [`message:${key}`])
    expect(record.has('alice', 'inbox:1')).toBe(false)
    expect(record.takeByRef('message:inbox:1').size).toBe(0)
    expect(record.has('alice', 'inbox:4')).toBe(true)
    record.record('bob', 'inbox:9', [])
    record.record('carol', 'inbox:9', [])
    expect(record.size()).toEqual({ users: 2, keys: 2 })
    expect(record.has('alice', 'inbox:4')).toBe(false)
    now = 5000
    expect(record.has('carol', 'inbox:9')).toBe(false)
    expect(record.takeKey('carol', 'inbox:9')).toBe(false)
  })

  test('a newer push with the same key takes over its refs', () => {
    const record = new PushKeyRecord()
    record.record('alice', 'ws:1', ['message:review'])
    record.record('alice', 'ws:1', ['message:done'])
    // Reading the older review notice must not remove the newer "Completed" notification.
    expect(record.takeByRef('message:review').size).toBe(0)
    expect(record.takeByRef('message:done')).toEqual(new Map([['alice', ['ws:1']]]))
  })
})

describe('delivery paths', () => {
  const alice = 'alice'
  const devices = {
    [alice]: [
      { apnsToken: 'ios-token', platform: 'ios', environment: 'production', relayBindingToken: 'bind-ios' },
      { apnsToken: 'fcm-token', platform: 'android', environment: 'production', relayBindingToken: 'bind-android' },
      { apnsToken: 'unbound', platform: 'ios', environment: 'production', relayBindingToken: null },
    ],
  }
  async function deliver(options: Parameters<typeof harness>[0]) {
    const h = harness({ devices, ...options })
    h.dismissals.recordPush([alice], 'inbox:x', [])
    h.dismissals.dismissKey(alice, 'inbox:x')
    await h.queue.flushAll()
    return h.sent.map((s) => `${s.path}:${s.token}${s.platform ? `:${s.platform}` : ''}`)
  }

  test('self-hosted relay sends the dismiss kind for every bound device, iOS and Android', async () => {
    expect(await deliver({ relay: true })).toEqual(['relay:bind-ios', 'relay:bind-android'])
  })

  test('managed Cloud sends bound devices through Cloud and unbound iOS devices directly', async () => {
    expect(await deliver({ managed: true })).toEqual([
      'managed:ios-token:ios',
      'managed:fcm-token:android',
      'direct:unbound',
    ])
  })

  test('direct APNs never sends to an Android token, and respects the Apple push switch', async () => {
    expect(await deliver({})).toEqual(['direct:ios-token', 'direct:unbound'])
    expect(await deliver({ appleEnabled: false })).toEqual([])
  })

  test('pushes this server sends to APNs carry its origin; relay requests never do', async () => {
    const origin = 'https://ficus.example.com'
    const sentWith = async (options: Parameters<typeof harness>[0]) => {
      const h = harness({ devices, origin, ...options })
      h.dismissals.recordPush([alice], 'inbox:x', [])
      h.dismissals.dismissKey(alice, 'inbox:x')
      await h.queue.flushAll()
      return h.sent.map((s) => `${s.path}:${s.token}:${s.origin ?? 'none'}`)
    }
    // Direct APNs: the origin goes in the payload.
    expect(await sentWith({})).toEqual([`direct:ios-token:${origin}`, `direct:unbound:${origin}`])
    // Managed Cloud: passed along for the iOS push this server sends after admission.
    expect(await sentWith({ managed: true })).toEqual([
      `managed:ios-token:${origin}`,
      `managed:fcm-token:${origin}`,
      `direct:unbound:${origin}`,
    ])
    // Self-hosted relay: the relay adds the origin it stored for this instance.
    expect(await sentWith({ relay: true })).toEqual(['relay:bind-ios:none', 'relay:bind-android:none'])
    // No configured origin: nothing to add.
    const h = harness({ devices })
    h.dismissals.recordPush([alice], 'inbox:x', [])
    h.dismissals.dismissKey(alice, 'inbox:x')
    await h.queue.flushAll()
    expect(h.sent.every((s) => s.origin === undefined)).toBe(true)
  })

  test('only an origin the dismiss contract accepts is sent', () => {
    expect(dismissOrigin('https://ficus.example.com')).toBe('https://ficus.example.com')
    expect(dismissOrigin('https://example.com/ficus')).toBe('https://example.com/ficus')
    expect(dismissOrigin('http://localhost:3000')).toBe('http://localhost:3000')
    expect(dismissOrigin(undefined)).toBeUndefined()
    expect(dismissOrigin('')).toBeUndefined()
    expect(dismissOrigin('ftp://example.com')).toBeUndefined()
    expect(dismissOrigin(`https://example.com/${'a'.repeat(600)}`)).toBeUndefined()
  })

  test('a rejection (an older relay) is quiet: no throw and no retry', async () => {
    const h = harness({ devices, relay: true, fail: true })
    h.dismissals.recordPush([alice], 'inbox:x', [])
    h.dismissals.dismissKey(alice, 'inbox:x')
    await h.queue.flushAll()
    expect(h.sent).toHaveLength(2)
    await h.queue.flushAll()
    expect(h.sent).toHaveLength(2)
    expect(h.queue.pendingUsers()).toEqual([])
  })

  test('a device lookup failure is swallowed', async () => {
    const record = new PushKeyRecord()
    const queue = new PushDismissQueue(record, {
      getDevices: async () => {
        throw new Error('db down')
      },
      relayConfigured: () => false,
      managed: () => false,
      appleEnabled: () => true,
      origin: () => undefined,
      sendRelay: async () => ({ accepted: true }),
      sendManaged: async () => ({ ok: true }),
      sendDirect: async () => ({ ok: true, status: 200 }),
    })
    queue.enqueue(alice, ['inbox:x'])
    await expect(queue.flushAll()).resolves.toBeUndefined()
  })
})
