import {
  actionPushKey,
  chunkPushDismissKeys,
  inboxPushKey,
  pushDismissOriginSchema,
  pushKeySchema,
  questionPushKey,
} from '@ficus/shared/push-dismiss'
import type { NotificationEvent } from '../../channels/provider'
import { createLogger } from '../../lib/infra/logger'
import { and, inArray, isNotNull } from 'drizzle-orm'
import { db } from '../../db'
import { workStreamWaits } from '../../db/schema'
import { getSettingsStore } from '../settings'
import { getAppOrigin } from '../notifications/event-builders'
import { isPlatformManaged } from '../secrets/managed'
import { getApnsDevicesByUser } from './apns-devices'
import { sendApnsDismiss } from './apns'
import { sendManagedCloudDismiss } from './cloud-pro'
import { pushRelayConfig, sendRelayDismiss } from './relay'

const log = createLogger('push-dismiss')

/**
 * Silent dismiss pushes: when something a user was pushed about is handled elsewhere, ask that
 * user's phones to remove the notification (contract in @ficus/shared/push-dismiss).
 *
 * Two pieces live here:
 *
 * - PushKeyRecord remembers, per user, which push keys recently went to their phones and what each
 *   push was about (its message, question, action, wait and mailbox). A dismiss is only ever sent
 *   for a key in this record, so reading a message that was never pushed costs nothing.
 * - PushDismissQueue batches each user's dismissals over a short window, so "read all" or a burst
 *   of answers sends one push per device rather than one per item.
 *
 * Storage choice: the record is in memory in the API process. Every push leaves from there (the
 *   notification service is registered only in the API process and hears the worker's events over
 *   the distributed emitter), so one process sees every push and every trigger. It is bounded
 *   (RECORD_MAX_KEYS_PER_USER, RECORD_MAX_USERS, RECORD_TTL_MS) and needs no schema, writes or
 *   cleanup job. A restart forgets it, which only means notifications pushed before the restart
 *   are not dismissed remotely; the app's own cleanup on launch covers them. Dismissal is best
 *   effort anyway (iOS throttles background pushes), so durability would buy little.
 */

/** What a recorded push was about. Triggers match on these, never on push text. */
export const pushRef = {
  message: (messageId: string) => `message:${messageId}`,
  mailbox: (recipientType: string, recipientId: string) => `mailbox:${recipientType}:${recipientId}`,
  question: (questionId: string) => `question:${questionId}`,
  action: (actionId: string) => `action:${actionId}`,
  wait: (waitId: string) => `wait:${waitId}`,
}

/**
 * The push key for a notification event. Existing keys (`ws:<id>`, `fleet:<incidentId>`) stay; a
 * push with none is named by its subject: the inbox message it announces, else the question, else
 * the Action Center item. Each item gets its own key, so pushes for different items never replace
 * one another (as before, when they had no key), and a repeat push for the same item replaces the
 * earlier one instead of stacking.
 */
export function pushKeyFor(event: Pick<NotificationEvent, 'collapseKey' | 'messageId' | 'questionId' | 'actionId'>) {
  if (event.collapseKey) return event.collapseKey
  if (event.messageId) return inboxPushKey(event.messageId)
  if (event.questionId) return questionPushKey(event.questionId)
  if (event.actionId) return actionPushKey(event.actionId)
  return undefined
}

/** Refs a pushed event can later be dismissed by. */
export function pushRefsFor(
  event: Pick<NotificationEvent, 'messageId' | 'questionId' | 'actionId' | 'waitId'>,
  mailbox?: { recipientType?: unknown; recipientId?: unknown }
): string[] {
  const refs: string[] = []
  if (event.messageId) refs.push(pushRef.message(event.messageId))
  if (event.questionId) refs.push(pushRef.question(event.questionId))
  if (event.actionId) refs.push(pushRef.action(event.actionId))
  if (event.waitId) refs.push(pushRef.wait(event.waitId))
  if (event.messageId && typeof mailbox?.recipientType === 'string' && typeof mailbox.recipientId === 'string')
    refs.push(pushRef.mailbox(mailbox.recipientType, mailbox.recipientId))
  return refs
}

export const RECORD_MAX_KEYS_PER_USER = 100
export const RECORD_MAX_USERS = 2000
export const RECORD_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const DISMISS_BATCH_WINDOW_MS = 3000

interface RecordEntry {
  refs: string[]
  pushedAt: number
}

export class PushKeyRecord {
  /** userId → key → entry; both maps iterate oldest first, which is what eviction relies on. */
  private users = new Map<string, Map<string, RecordEntry>>()
  /** ref → users with at least one entry carrying it. */
  private byRef = new Map<string, Set<string>>()

  constructor(
    private limits = { keysPerUser: RECORD_MAX_KEYS_PER_USER, users: RECORD_MAX_USERS, ttlMs: RECORD_TTL_MS },
    private now: () => number = Date.now
  ) {}

  /**
   * Remember that `key` was just pushed to `userId`. A later push with the same key replaces the
   * notification on the phone, so it replaces the entry (and its refs) here too.
   */
  record(userId: string, key: string, refs: string[]): void {
    if (!pushKeySchema.safeParse(key).success) return
    let keys = this.users.get(userId)
    if (keys) {
      this.users.delete(userId)
    } else {
      keys = new Map()
      while (this.users.size >= this.limits.users) {
        const oldest = this.users.keys().next().value as string
        this.dropUser(oldest)
      }
    }
    this.users.set(userId, keys)
    this.removeEntry(userId, keys, key)
    keys.set(key, { refs: [...new Set(refs)], pushedAt: this.now() })
    for (const ref of refs) {
      let set = this.byRef.get(ref)
      if (!set) this.byRef.set(ref, (set = new Set()))
      set.add(userId)
    }
    while (keys.size > this.limits.keysPerUser) this.removeEntry(userId, keys, keys.keys().next().value as string)
  }

  /** True when some user's recorded push still carries `ref`. */
  hasRef(ref: string): boolean {
    return (this.byRef.get(ref)?.size ?? 0) > 0
  }

  has(userId: string, key: string): boolean {
    const entry = this.users.get(userId)?.get(key)
    return entry !== undefined && !this.expired(entry)
  }

  /**
   * Remove and return the keys whose latest push carried `ref`, per user. `userIds` restricts the
   * match to those users (read state is per user); without it every user it was pushed to matches.
   */
  takeByRef(ref: string, userIds?: string[]): Map<string, string[]> {
    const result = new Map<string, string[]>()
    const candidates = userIds ?? [...(this.byRef.get(ref) ?? [])]
    for (const userId of candidates) {
      const keys = this.users.get(userId)
      if (!keys) continue
      const taken: string[] = []
      for (const [key, entry] of [...keys]) {
        if (!entry.refs.includes(ref)) continue
        this.removeEntry(userId, keys, key)
        if (!this.expired(entry)) taken.push(key)
      }
      if (taken.length > 0) result.set(userId, taken)
      if (keys.size === 0) this.users.delete(userId)
    }
    return result
  }

  /** Remove `key` for one user; true when it was recorded (and not expired). */
  takeKey(userId: string, key: string): boolean {
    const keys = this.users.get(userId)
    const entry = keys?.get(key)
    if (!keys || !entry) return false
    this.removeEntry(userId, keys, key)
    if (keys.size === 0) this.users.delete(userId)
    return !this.expired(entry)
  }

  size(): { users: number; keys: number } {
    let keys = 0
    for (const map of this.users.values()) keys += map.size
    return { users: this.users.size, keys }
  }

  private expired(entry: RecordEntry): boolean {
    return this.now() - entry.pushedAt > this.limits.ttlMs
  }

  private removeEntry(userId: string, keys: Map<string, RecordEntry>, key: string): void {
    const entry = keys.get(key)
    if (!entry) return
    keys.delete(key)
    for (const ref of entry.refs) {
      // The user may still hold the ref on another key.
      if ([...keys.values()].some((other) => other.refs.includes(ref))) continue
      const set = this.byRef.get(ref)
      set?.delete(userId)
      if (set?.size === 0) this.byRef.delete(ref)
    }
  }

  private dropUser(userId: string): void {
    const keys = this.users.get(userId)
    if (!keys) return
    for (const key of [...keys.keys()]) this.removeEntry(userId, keys, key)
    this.users.delete(userId)
  }
}

/** One of a user's push destinations, as stored in apns_devices. */
export interface DismissDevice {
  apnsToken: string
  platform: string
  environment: string
  relayBindingToken: string | null
}

export interface DismissTransport {
  getDevices(userId: string): Promise<DismissDevice[]>
  /** The self-hosted Cloud relay is configured (it then carries every device, as alerts do). */
  relayConfigured(): boolean
  /** This server is managed Cloud (policy-bound devices go through Cloud admission). */
  managed(): boolean
  /** Direct APNs is allowed (the Apple push integration is not switched off). */
  appleEnabled(): boolean
  /**
   * This server's web origin (APP_URL, as alert pushes carry it), put in every dismiss push this
   * server sends to APNs itself. Undefined when not configured; the push then names no server.
   */
  origin(): string | undefined
  /** The relay adds the origin it stored for this instance; a relay request never carries one. */
  sendRelay(bindingToken: string, keys: string[]): Promise<{ accepted: boolean; reason?: string }>
  sendManaged(input: {
    bindingToken: string
    deviceToken: string
    environment: 'production' | 'sandbox'
    platform: 'ios' | 'android'
    keys: string[]
    origin?: string
  }): Promise<{ ok: boolean; reason?: string }>
  sendDirect(
    deviceToken: string,
    keys: string[],
    environment: 'production' | 'sandbox',
    origin?: string
  ): Promise<{ ok: boolean; status: number; reason?: string }>
}

/**
 * Batches dismissals per user over DISMISS_BATCH_WINDOW_MS and sends each user's keys to each of
 * their devices, on the same path an alert to that device takes. Failures are logged at debug and
 * dropped: no retries, no device pruning (a relay that predates the dismiss kind rejects every
 * request, and that must stay silent).
 */
export class PushDismissQueue {
  private pending = new Map<string, { keys: Set<string>; timer: ReturnType<typeof setTimeout> }>()

  constructor(
    private record: PushKeyRecord,
    private transport: DismissTransport,
    private windowMs = DISMISS_BATCH_WINDOW_MS
  ) {}

  enqueue(userId: string, keys: string[]): void {
    if (keys.length === 0) return
    const existing = this.pending.get(userId)
    if (existing) {
      for (const key of keys) existing.keys.add(key)
      return
    }
    const timer = setTimeout(() => {
      void this.flush(userId)
    }, this.windowMs)
    ;(timer as { unref?: () => void }).unref?.()
    this.pending.set(userId, { keys: new Set(keys), timer })
  }

  /** Send everything queued now (tests and shutdown). */
  async flushAll(): Promise<void> {
    await Promise.all([...this.pending.keys()].map((userId) => this.flush(userId)))
  }

  pendingUsers(): string[] {
    return [...this.pending.keys()]
  }

  async flush(userId: string): Promise<void> {
    const batch = this.pending.get(userId)
    if (!batch) return
    clearTimeout(batch.timer)
    this.pending.delete(userId)
    // A key pushed again while its dismiss waited names a new notification: keep that one.
    const keys = [...batch.keys].filter((key) => !this.record.has(userId, key))
    const chunks = chunkPushDismissKeys(keys)
    if (chunks.length === 0) return
    try {
      const devices = await this.transport.getDevices(userId)
      await Promise.all(devices.flatMap((device) => chunks.map((chunk) => this.sendToDevice(device, chunk))))
    } catch (error) {
      log.debug(`Dismiss push for ${userId} skipped: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private async sendToDevice(device: DismissDevice, keys: string[]): Promise<void> {
    const environment = device.environment === 'sandbox' ? 'sandbox' : 'production'
    const platform = device.platform === 'android' ? 'android' : 'ios'
    let outcome: { ok: boolean; reason?: string }
    if (this.transport.relayConfigured()) {
      if (!device.relayBindingToken) return
      const result = await this.transport.sendRelay(device.relayBindingToken, keys)
      outcome = { ok: result.accepted, reason: result.reason }
    } else if (this.transport.managed() && device.relayBindingToken) {
      const origin = this.transport.origin()
      outcome = await this.transport.sendManaged({
        bindingToken: device.relayBindingToken,
        deviceToken: device.apnsToken,
        environment,
        platform,
        keys,
        ...(origin ? { origin } : {}),
      })
    } else {
      // Android always uses the relay; never send an FCM token to APNs.
      if (platform === 'android' || !this.transport.appleEnabled()) return
      const result = await this.transport.sendDirect(device.apnsToken, keys, environment, this.transport.origin())
      outcome = { ok: result.ok, reason: result.reason }
    }
    if (!outcome.ok) log.debug(`Dismiss push not delivered (${outcome.reason ?? 'unknown'}); dropping it`)
  }
}

export class PushDismissals {
  constructor(
    readonly record: PushKeyRecord,
    readonly queue: PushDismissQueue
  ) {}

  /** Note a push that just went to these users' phones. */
  recordPush(userIds: string[], key: string | undefined, refs: string[]): void {
    if (!key) return
    for (const userId of userIds) this.record.record(userId, key, refs)
  }

  /** Dismiss every recorded push carrying `ref`, for `userIds` only when given. */
  dismissByRef(ref: string, userIds?: string[]): void {
    for (const [userId, keys] of this.record.takeByRef(ref, userIds)) this.queue.enqueue(userId, keys)
  }

  /** Dismiss one key for one user, if it was pushed to them. */
  dismissKey(userId: string, key: string): void {
    if (this.record.takeKey(userId, key)) this.queue.enqueue(userId, [key])
  }
}

/**
 * The app origin when the dismiss contract accepts it (an http(s) URL within its length bound),
 * else undefined. An origin the payload would refuse is left out rather than losing the dismiss;
 * the push is then unscoped, as before origins were added.
 */
export function dismissOrigin(origin: string | undefined): string | undefined {
  return origin && pushDismissOriginSchema.safeParse(origin).success ? origin : undefined
}

let defaultDismissals: PushDismissals | null = null

/** The process-wide instance, wired to the real device table and transports on first use. */
export function pushDismissals(): PushDismissals {
  if (defaultDismissals) return defaultDismissals
  const record = new PushKeyRecord()
  const transport: DismissTransport = {
    // Late-bound so the live module exports are used (and can be observed in tests).
    getDevices: (userId) => getApnsDevicesByUser(userId),
    relayConfigured: () => {
      try {
        return Boolean(pushRelayConfig())
      } catch {
        return false
      }
    },
    managed: () => isPlatformManaged(),
    appleEnabled: () => getSettingsStore().getStoredValue('__integration-enabled:apple-push') !== 'false',
    origin: () => dismissOrigin(getAppOrigin()),
    sendRelay: (bindingToken, keys) => sendRelayDismiss(bindingToken, keys),
    sendManaged: (input) => sendManagedCloudDismiss(input),
    sendDirect: (token, keys, environment, origin) => sendApnsDismiss(token, keys, environment, origin),
  }
  defaultDismissals = new PushDismissals(record, new PushDismissQueue(record, transport))
  return defaultDismissals
}

type TriggerEmitter = Pick<typeof import('../../lib/infra/event-emitter').eventEmitter, 'on'>

/** Of these wait ids, the ones whose close is committed. */
export async function committedClosedWaitIds(waitIds: string[]): Promise<string[]> {
  const rows = await db
    .select({ id: workStreamWaits.id })
    .from(workStreamWaits)
    .where(and(inArray(workStreamWaits.id, waitIds), isNotNull(workStreamWaits.closedAt)))
  return rows.map((row) => row.id)
}

export interface WaitCloseConfirmation {
  /** Returns the ids among `waitIds` whose close is committed. */
  closedWaitIds(waitIds: string[]): Promise<string[]>
  /** How long to let the closing transaction commit before checking. */
  delayMs: number
}

/**
 * Event-driven triggers. Registered in the API process beside the notification service, which
 * also hears events emitted by the worker. Two triggers need the acting user and are called from
 * their routes instead: a shared system inbox read (read state is per reader, and the event does
 * not name the reader) and a Feed completion cleared (POST /work-streams/:id/feed-seen).
 */
export function registerPushDismissTriggers(
  emitter: TriggerEmitter,
  dismissals: () => PushDismissals = pushDismissals,
  waitConfirmation: WaitCloseConfirmation = { closedWaitIds: committedClosedWaitIds, delayMs: DISMISS_BATCH_WINDOW_MS }
): () => void {
  // Only per-user mailboxes: a user's own inbox or their Assistant mailbox, pushed to its owner.
  const perUserMailbox = (type: string) => type === 'user' || type === 'voice_assistant'
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const offs = [
    emitter.on('inbox.messageRead', (data) => {
      if (perUserMailbox(data.recipientType)) dismissals().dismissByRef(pushRef.message(data.messageId))
    }),
    emitter.on('inbox.allRead', (data) => {
      if (perUserMailbox(data.recipientType))
        dismissals().dismissByRef(pushRef.mailbox(data.recipientType, data.recipientId))
    }),
    // Answered or dismissed: every user it was pushed to.
    emitter.on('agent-question.answered', (data) => dismissals().dismissByRef(pushRef.question(data.questionId))),
    emitter.on('agent-question.dismissed', (data) => dismissals().dismissByRef(pushRef.question(data.questionId))),
    // A closed review or blocked wait (a verdict, an unblock, a flow gate decision) resolves its
    // Action Center item for everyone. closeOpenWaits emits inside its transaction, so the close
    // is confirmed against the database before anything is dismissed; a rollback dismisses nothing.
    emitter.on('workStream.waitsClosed', (data) => {
      const pushed = data.waitIds.filter((waitId) => dismissals().record.hasRef(pushRef.wait(waitId)))
      if (pushed.length === 0) return
      const timer = setTimeout(() => {
        timers.delete(timer)
        waitConfirmation
          .closedWaitIds(pushed)
          .then((closed) => {
            for (const waitId of closed) dismissals().dismissByRef(pushRef.wait(waitId))
          })
          .catch((error) =>
            log.debug(`Wait dismissal skipped: ${error instanceof Error ? error.message : String(error)}`)
          )
      }, waitConfirmation.delayMs)
      ;(timer as { unref?: () => void }).unref?.()
      timers.add(timer)
    }),
  ]
  return () => {
    for (const off of offs) off()
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
  }
}
