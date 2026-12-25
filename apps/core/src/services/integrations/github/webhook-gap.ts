import { and, desc, eq } from 'drizzle-orm'
import { db } from '../../../db'
import { integrationEventPollingCursors, webhookEvents } from '../../../db/schema'
import { createLogger } from '../../../lib/infra/logger'
import { createPeriodicRunner, type PeriodicRunner } from '../../../lib/infra/PeriodicRunner'
import { retryDueWebhooks } from '../../webhooks/retry'

const log = createLogger('github-webhook-gap')

const MINUTE = 60_000
/** Longer than this without a saved mark means deliveries could not be stored (or the process was suspended). */
const MAX_SILENCE_MS = 5 * MINUTE
/** Events happen before their delivery arrives, and a delivery can wait a while before it fails. */
const MARGIN_MS = 5 * MINUTE
/** Same horizon as webhook evidence in the watch policy. */
const MAX_LOOKBACK_MS = 7 * 24 * 60 * MINUTE
/** A resource that cannot be read must not keep the gap open for ever. */
const MAX_CATCH_UP_MS = 3 * 60 * MINUTE

const startOf = (mark: Date) => mark.getTime() - MARGIN_MS

export interface GitHubWebhookGapStore {
  /** Deliveries were received and stored up to here, as far as is known. */
  load(): Promise<Date | null>
  save(healthyThrough: Date): Promise<void>
}

export interface OpenWebhookGap {
  /** Activity after this may have been missed. Stable while the gap is open. */
  since: string
  /** Changes when another delivery is lost, which makes earlier reads insufficient. */
  round: number
}

/**
 * Knows since when webhook deliveries may have been lost, so polling can read that period back.
 *
 * One durable mark says "deliveries were stored up to here". It only moves while everything works, so
 * an outage, a restart, an upgrade and a crash in the middle of catching up all look the same: the
 * mark is behind, and the period after it is read again. Reading twice is harmless.
 */
export class GitHubWebhookGap {
  #healthyThrough: Date | null = null
  #loading: Promise<void> | null = null
  #open: { since: Date; round: number; startedAt: number; done: Set<string> } | null = null
  #round = 0
  #tickedAt: number | null = null

  constructor(
    private readonly store: GitHubWebhookGapStore,
    private readonly now: () => Date = () => new Date()
  ) {}

  /** A verified delivery could not be stored. Synchronous: the database is probably unavailable. */
  reportLostDelivery(): void {
    const now = this.now()
    if (!this.#open) this.#start(this.#healthyThrough ?? now)
    else {
      this.#open.round = ++this.#round
      this.#open.startedAt = now.getTime()
      this.#open.done.clear()
    }
  }

  /** Heartbeat: moves the mark forward while healthy, and notices when it could not be moved. */
  async tick(): Promise<void> {
    await this.#load()
    const now = this.now()
    const silent = this.#tickedAt !== null && now.getTime() - this.#tickedAt > MAX_SILENCE_MS
    this.#tickedAt = now.getTime()
    if (this.#open) {
      // Suspended while reading back: what was read before that does not cover it.
      if (silent) return this.reportLostDelivery()
      if (now.getTime() - this.#open.startedAt < MAX_CATCH_UP_MS) return
      log.warn(`Stopped reading back GitHub activity since ${this.#open.since.toISOString()}: some of it is unreadable`)
      this.#close()
    } else if (this.#healthyThrough && now.getTime() - this.#healthyThrough.getTime() > MAX_SILENCE_MS) {
      this.#start(this.#healthyThrough)
      return
    }
    await this.store.save(now)
    if (!this.#open) this.#healthyThrough = now
  }

  async current(): Promise<OpenWebhookGap | null> {
    await this.#load()
    return this.#open && { since: this.#open.since.toISOString(), round: this.#open.round }
  }

  isDone(resourceKey: string): boolean {
    return this.#open?.done.has(resourceKey) ?? true
  }

  /** `round` is the one the resource was listed in: a delivery lost since then may not have been seen. */
  markDone(resourceKey: string, round: number): void {
    if (this.#open?.round === round) this.#open.done.add(resourceKey)
  }

  /** Called with every resource still to read for `round`; an empty list ends the gap. */
  settle(round: number, remaining: number): void {
    if (this.#open?.round === round && remaining === 0) this.#close()
  }

  /** The first use in a process: whatever was sent while it was not running is a gap. */
  #load(): Promise<void> {
    this.#loading ??= this.store
      .load()
      .then((mark) => {
        if (mark && (!this.#open || startOf(mark) < this.#open.since.getTime())) this.#start(mark)
        this.#healthyThrough = mark ?? this.now()
      })
      .catch((error) => {
        this.#loading = null
        throw error
      })
    return this.#loading
  }

  #start(mark: Date): void {
    const now = this.now().getTime()
    const since = new Date(Math.max(startOf(mark), now - MAX_LOOKBACK_MS))
    this.#open = { since, round: ++this.#round, startedAt: now, done: new Set() }
    log.info(`Reading back GitHub activity since ${since.toISOString()}: webhook deliveries may have been missed`)
  }

  #close(): void {
    this.#open = null
    this.#healthyThrough = this.now()
    log.info('GitHub activity is read back')
  }
}

const MARK = { providerKey: 'github', resourceKey: 'webhooks:healthy-through' }

/** The mark lives with the polling cursors; it is never claimed or polled. */
export const githubWebhookGapStore: GitHubWebhookGapStore = {
  async load() {
    const [row] = await db
      .select({ cursor: integrationEventPollingCursors.cursor })
      .from(integrationEventPollingCursors)
      .where(
        and(
          eq(integrationEventPollingCursors.providerKey, MARK.providerKey),
          eq(integrationEventPollingCursors.resourceKey, MARK.resourceKey)
        )
      )
    const saved = new Date(String(row?.cursor?.healthyThrough))
    if (Number.isFinite(saved.getTime())) return saved
    // First start of a version that keeps the mark: the last stored delivery is the best evidence.
    const [last] = await db
      .select({ createdAt: webhookEvents.createdAt })
      .from(webhookEvents)
      .where(and(eq(webhookEvents.provider, 'github'), eq(webhookEvents.verified, true)))
      .orderBy(desc(webhookEvents.createdAt))
      .limit(1)
    return last?.createdAt ?? null
  },
  async save(healthyThrough) {
    const cursor = { healthyThrough: healthyThrough.toISOString() }
    await db
      .insert(integrationEventPollingCursors)
      .values({ ...MARK, cursor })
      .onConflictDoUpdate({
        target: [integrationEventPollingCursors.providerKey, integrationEventPollingCursors.resourceKey],
        set: { cursor, updatedAt: healthyThrough },
      })
  },
}

export const githubWebhookGap = new GitHubWebhookGap(githubWebhookGapStore)

let runners: PeriodicRunner[] = []

/** Runs in the process that receives webhooks. */
export function startWebhookRecovery(): void {
  if (runners.length) return
  runners = [
    createPeriodicRunner({ name: 'github-webhook-gap', intervalMs: 30_000, task: () => githubWebhookGap.tick() }),
    createPeriodicRunner({
      name: 'webhook-delivery-retry',
      intervalMs: 30_000,
      task: async () => void (await retryDueWebhooks()),
    }),
  ]
  for (const runner of runners) runner.start()
}

export async function stopWebhookRecovery(): Promise<void> {
  const stopping = runners
  runners = []
  await Promise.all(stopping.map((runner) => runner.stop()))
}
