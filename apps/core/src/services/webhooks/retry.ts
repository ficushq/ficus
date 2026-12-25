/**
 * Retries of stored deliveries whose processing failed, or stopped with the process.
 *
 * A retried delivery is stored with its first attempt already leased, so nothing has to be written
 * when that attempt fails: if the database is gone or the process stops, the lease runs out and the
 * delivery is claimed again. Handlers are safe to repeat (output events, their deliveries and triggers
 * are keyed); the ones that are not call `beforeUnrepeatableWork` first, which ends the retries.
 */

import { and, asc, eq, gt, isNotNull, sql } from 'drizzle-orm'
import { db } from '../../db'
import { webhookEvents } from '../../db/schema'
import { publicErrorMessage } from '../../db/errors'
import { createLogger } from '../../lib/infra/logger'
import { dispatchVerifiedWebhookContext } from './dispatch'
import type { WebhookContext } from './types'

const log = createLogger('webhook-retry')

const SECOND = 1_000
const MINUTE = 60 * SECOND
/** Wait after each failed attempt. When they run out (about four hours) the delivery is given up. */
export const WEBHOOK_RETRY_DELAYS_MS = [
  30 * SECOND,
  MINUTE,
  2 * MINUTE,
  5 * MINUTE,
  15 * MINUTE,
  30 * MINUTE,
  60 * MINUTE,
  120 * MINUTE,
]
export const WEBHOOK_MAX_ATTEMPTS = WEBHOOK_RETRY_DELAYS_MS.length + 1
/** An attempt that has not settled after this long is taken to have stopped with its process. */
export const WEBHOOK_ATTEMPT_LEASE_MS = 5 * MINUTE
const MAX_PER_PASS = 20
/** How long a delivery that was given up stays in the health summary. */
const FAILED_VISIBLE_MS = 72 * 60 * MINUTE

const fromNow = (ms: number) => sql`clock_timestamp() + (${ms} * interval '1 millisecond')`
/** Only the latest attempt settles a delivery; a slower earlier one no longer owns it. */
const owned = (eventId: string, attempt: number) =>
  and(eq(webhookEvents.id, eventId), eq(webhookEvents.attempts, attempt))

/** Process one leased attempt and settle it. Never throws: an attempt that cannot settle keeps its lease. */
export async function runWebhookAttempt(eventId: string, attempt: number, ctx: WebhookContext): Promise<void> {
  const label = `${ctx.provider}:${ctx.eventType}`
  try {
    try {
      await dispatchVerifiedWebhookContext({
        ...ctx,
        beforeUnrepeatableWork: () => endWebhookRetries(eventId, attempt),
      })
    } catch (error) {
      log.error(`Handler error for ${label}:`, error)
      await failWebhookAttempt(eventId, attempt, publicErrorMessage(error), label)
      return
    }
    await db
      .update(webhookEvents)
      .set({ processedAt: new Date(), error: null, nextAttemptAt: null })
      .where(owned(eventId, attempt))
  } catch (error) {
    log.error(`Could not settle ${label} delivery ${eventId}; it is retried when its lease ends:`, error)
  }
}

/** Commit that this delivery is not processed again, whatever happens next. Throws when that is not certain. */
async function endWebhookRetries(eventId: string, attempt: number): Promise<void> {
  const [row] = await db
    .update(webhookEvents)
    .set({ nextAttemptAt: null, error: 'Commands started and have not reported a result' })
    .where(and(owned(eventId, attempt), isNotNull(webhookEvents.nextAttemptAt)))
    .returning({ id: webhookEvents.id })
  if (!row) throw new Error('Webhook delivery is no longer owned by this attempt')
}

async function failWebhookAttempt(eventId: string, attempt: number, error: string, label: string): Promise<void> {
  const delay = WEBHOOK_RETRY_DELAYS_MS[attempt - 1]
  if (delay !== undefined) {
    const [scheduled] = await db
      .update(webhookEvents)
      .set({ error, nextAttemptAt: fromNow(delay) })
      // Null when the retries were ended before unrepeatable work: that failure is final.
      .where(and(owned(eventId, attempt), isNotNull(webhookEvents.nextAttemptAt)))
      .returning({ id: webhookEvents.id })
    if (scheduled) return
  }
  const [final] = await db
    .update(webhookEvents)
    .set({ error, processedAt: new Date(), nextAttemptAt: null })
    .where(owned(eventId, attempt))
    .returning({ id: webhookEvents.id })
  if (final) log.error(`Gave up on ${label} delivery ${eventId} after ${attempt} attempt(s): ${error}`)
}

/** Lease the oldest due delivery, so the events of one resource are retried in the order they arrived. */
async function claimDueDelivery() {
  const [row] = await db
    .update(webhookEvents)
    .set({ attempts: sql`${webhookEvents.attempts} + 1`, nextAttemptAt: fromNow(WEBHOOK_ATTEMPT_LEASE_MS) })
    .where(
      eq(
        webhookEvents.id,
        sql`(SELECT id FROM webhook_events WHERE next_attempt_at <= clock_timestamp()
          ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED)`
      )
    )
    .returning()
  return row
}

/** A later push to the same branch was received, so running this one's commands would go back in time. */
async function hasNewerPush(row: typeof webhookEvents.$inferSelect): Promise<boolean> {
  const { ref, repository } = row.payload as { ref?: unknown; repository?: { full_name?: unknown } }
  if (row.eventType !== 'push' || typeof ref !== 'string' || typeof repository?.full_name !== 'string') return false
  const [newer] = await db
    .select({ id: webhookEvents.id })
    .from(webhookEvents)
    .where(
      and(
        eq(webhookEvents.provider, row.provider),
        eq(webhookEvents.verified, true),
        eq(webhookEvents.eventType, 'push'),
        sql`(${webhookEvents.payload}->'repository'->>'full_name') IS NOT NULL`,
        sql`lower(${webhookEvents.payload}->'repository'->>'full_name') = ${repository.full_name.toLowerCase()}`,
        sql`${webhookEvents.payload}->>'ref' = ${ref}`,
        // Compared in the database: a JavaScript date drops the microseconds, and the row would follow itself.
        sql`${webhookEvents.createdAt} > (SELECT created_at FROM webhook_events WHERE id = ${row.id})`
      )
    )
    .orderBy(asc(webhookEvents.createdAt))
    .limit(1)
  return !!newer
}

/** One bounded pass over the deliveries that are due. */
export async function retryDueWebhooks(): Promise<number> {
  let handled = 0
  for (; handled < MAX_PER_PASS; handled++) {
    const row = await claimDueDelivery()
    if (!row) break
    const label = `${row.provider}:${row.eventType}`
    if (row.attempts > WEBHOOK_MAX_ATTEMPTS) {
      // Its last attempt never settled: the process stopped during it, possibly because of it.
      await failWebhookAttempt(row.id, row.attempts, row.error ?? 'Processing stopped before it finished', label)
      continue
    }
    if (await hasNewerPush(row)) {
      await db
        .update(webhookEvents)
        .set({ processedAt: new Date(), error: null, nextAttemptAt: null })
        .where(owned(row.id, row.attempts))
      log.info(`Skipped a late ${label} delivery ${row.id}: a newer push to the branch was received`)
      continue
    }
    const payload = row.payload as Record<string, unknown>
    await runWebhookAttempt(row.id, row.attempts, {
      provider: row.provider,
      eventType: row.eventType,
      payload,
      headers: row.headers as Record<string, string>,
      rawBody: JSON.stringify(payload),
      late: true,
    })
  }
  return handled
}

export interface WebhookDeliveryHealth {
  /** Failed at least once and waiting for the next attempt. */
  retrying: number
  /** Given up in the last three days. */
  failed: number
}

export async function webhookDeliveryHealth(provider: string): Promise<WebhookDeliveryHealth> {
  const [retrying] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(webhookEvents)
    .where(
      and(eq(webhookEvents.provider, provider), isNotNull(webhookEvents.nextAttemptAt), isNotNull(webhookEvents.error))
    )
  const [failed] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(webhookEvents)
    .where(
      and(
        eq(webhookEvents.provider, provider),
        eq(webhookEvents.verified, true),
        gt(webhookEvents.createdAt, new Date(Date.now() - FAILED_VISIBLE_MS)),
        gt(webhookEvents.attempts, 0),
        isNotNull(webhookEvents.processedAt),
        isNotNull(webhookEvents.error)
      )
    )
  return { retrying: retrying!.count, failed: failed!.count }
}

/** What the integration card says while deliveries stay unprocessed. */
export function webhookDeliveryIssues(health: WebhookDeliveryHealth): string[] {
  if (!health.failed) return []
  const deliveries = health.failed === 1 ? 'webhook delivery' : 'webhook deliveries'
  return [`${health.failed} ${deliveries} could not be processed in the last 3 days. The Core log names each one.`]
}
