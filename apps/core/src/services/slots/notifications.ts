import { and, eq, inArray, sql } from 'drizzle-orm'
import { agents, db, slotClaims, slotNotifications, slotPools } from '../../db'
import { AgentTerminatedError } from '../../entities/Agent'
import { InboxMessage } from '../../entities/InboxMessage'
import { createLogger } from '../../lib/infra/logger'
import { deliverInboxMessagesToAgent } from '../inbox/inboxDelivery'
import { endedSlotClaimCleanup } from './ended-claim-cleanup'

const log = createLogger('slot-notifier')
const MAX_NOTIFICATION_CLAIM_LIMIT = 100
const DELIVERY_LEASE_MS = 60_000
// Holders are warned this long before a claim expires, or a quarter of the
// pool's claim timeout when that is shorter, but never less than the minimum
// lead: the warning is queued by the 30 second slot reconciliation sweep, so a
// window shorter than the sweep interval could fall between two sweeps and be
// missed. A 1 hour pool warns at 10 minutes, a 4 minute pool at 1 minute, and
// a 1 minute pool at 45 seconds.
export const SLOT_EXPIRY_WARNING_MAX_LEAD_MS = 10 * 60_000
export const SLOT_EXPIRY_WARNING_MIN_LEAD_MS = 45_000
const SLOT_EXPIRY_WARNING_TIMEOUT_DIVISOR = 4

export interface SlotNotificationClaim {
  notificationId: string
  poolId: string
  poolKey: string
  squadId: string
  /** Set for granted/expired/expiring notices. */
  claimId: string | null
  /** Set for pool_disabled notices: the queued waiter the disable canceled. */
  waiterId: string | null
  recipientAgentId: string
  kind: 'granted' | 'expired' | 'pool_disabled' | 'expiring'
  idempotencyKey: string
  claimToken: string
  attempts: number
  /** The claim's expiry; for expiring notices, the expiry the warning concerns. */
  expiresAt: Date | null
}

/**
 * Queue one pre-expiry warning per claim expiry window, from the slot
 * reconciliation sweep. A claim is due once it is within the
 * warning lead time of expiring and has not expired yet. The idempotency
 * key names the claim and its exact expiry, so repeated sweeps and restarts
 * never queue a second warning for the same window, while a renewal (which
 * moves expires_at) opens a new window that is warned again. Released and
 * expired claims are not active, so they are never warned.
 *
 * next_attempt_at is the database clock truncated to the millisecond, like
 * every other slot notice and every `now` the drain is given. A raw
 * clock_timestamp() carries microseconds, so a drain whose `now` was read in
 * the same millisecond would see the warning as not yet due.
 */
export async function queueSlotExpiryWarnings(): Promise<number> {
  const rows = await db.execute<{ id: string }>(sql`
    INSERT INTO slot_notifications
      (pool_id, claim_id, recipient_agent_id, kind, idempotency_key, next_attempt_at, claim_expires_at)
    SELECT claim.pool_id, claim.id, claim.owner_agent_id, 'expiring',
      'slot-expiring:v1:' || claim.id || ':' || floor(extract(epoch FROM claim.expires_at) * 1000)::bigint,
      date_trunc('milliseconds', clock_timestamp()), claim.expires_at
    FROM slot_claims claim
    JOIN slot_pools pool ON pool.id = claim.pool_id AND pool.unregistered_at IS NULL
    JOIN squads squad ON squad.id = pool.squad_id AND squad.archived_at IS NULL
    WHERE claim.status = 'active'
      AND claim.expires_at > clock_timestamp()
      AND claim.expires_at <= clock_timestamp() + make_interval(
        secs => GREATEST(
          ${SLOT_EXPIRY_WARNING_MIN_LEAD_MS},
          LEAST(${SLOT_EXPIRY_WARNING_MAX_LEAD_MS}, pool.claim_timeout_ms / ${SLOT_EXPIRY_WARNING_TIMEOUT_DIVISOR})
        ) / 1000.0
      )
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING id
  `)
  return rows.length
}

export async function claimDueSlotNotifications(input: {
  now: Date
  limit?: number
  notificationId?: string
}): Promise<SlotNotificationClaim[]> {
  const limit = input.limit ?? 32
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_NOTIFICATION_CLAIM_LIMIT) {
    throw new Error(`limit must be an integer between 1 and ${MAX_NOTIFICATION_CLAIM_LIMIT}`)
  }
  const nowIso = input.now.toISOString()
  const staleIso = new Date(input.now.getTime() - DELIVERY_LEASE_MS).toISOString()
  return db.transaction(async (tx): Promise<SlotNotificationClaim[]> => {
    const candidates = await tx.execute<{ id: string }>(sql`
      SELECT id
      FROM slot_notifications
      WHERE next_attempt_at <= ${nowIso}::timestamptz
        ${input.notificationId ? sql`AND id = ${input.notificationId}` : sql``}
        AND (status = 'pending' OR (status = 'delivering' AND claimed_at <= ${staleIso}::timestamptz))
      ORDER BY created_at, id
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    `)
    if (candidates.length === 0) return []
    const claimed = await tx
      .update(slotNotifications)
      .set({
        status: 'delivering',
        claimToken: sql`gen_random_uuid()`,
        claimedAt: input.now,
        attempts: sql`${slotNotifications.attempts} + 1`,
        updatedAt: input.now,
      })
      .where(
        inArray(
          slotNotifications.id,
          candidates.map((candidate) => candidate.id)
        )
      )
      .returning({ id: slotNotifications.id })
    const rows = await tx
      .select({
        notificationId: slotNotifications.id,
        poolId: slotNotifications.poolId,
        poolKey: slotPools.key,
        squadId: slotPools.squadId,
        claimId: slotNotifications.claimId,
        waiterId: slotNotifications.waiterId,
        recipientAgentId: slotNotifications.recipientAgentId,
        kind: slotNotifications.kind,
        idempotencyKey: slotNotifications.idempotencyKey,
        claimToken: slotNotifications.claimToken,
        attempts: slotNotifications.attempts,
        claimExpiresAt: slotClaims.expiresAt,
        warnedExpiresAt: slotNotifications.claimExpiresAt,
      })
      .from(slotNotifications)
      .innerJoin(slotPools, eq(slotPools.id, slotNotifications.poolId))
      .leftJoin(slotClaims, eq(slotClaims.id, slotNotifications.claimId))
      .where(
        inArray(
          slotNotifications.id,
          claimed.map((row) => row.id)
        )
      )
    return rows.map(({ claimExpiresAt, warnedExpiresAt, ...row }) => {
      if (!row.claimToken) throw new Error(`Claimed slot notification ${row.notificationId} has no token`)
      return {
        ...row,
        claimToken: row.claimToken,
        expiresAt: row.kind === 'expiring' ? warnedExpiresAt : claimExpiresAt,
      }
    })
  })
}

export function renderSlotNotification(claim: SlotNotificationClaim): string {
  if (claim.kind === 'pool_disabled') {
    return [
      `Slot pool "${claim.poolKey}" was disabled, so your queued wait ${claim.waiterId} was canceled. You were not granted capacity and are no longer queued.`,
      'A disabled pool is not enforced right now: the work it protects is not slot-gated, so continue under the remaining squad rules without waiting for a grant.',
      `If the pool is re-enabled later, claim it again before protected work: ficus slot claim ${claim.poolKey} --squad ${claim.squadId}`,
    ].join('\n')
  }
  if (claim.kind === 'expiring') {
    return [
      `Your claim ${claim.claimId} on slot pool "${claim.poolKey}" expires at ${claim.expiresAt?.toISOString()}.`,
      `If you still need it, renew it now: ficus slot renew ${claim.claimId}`,
      `If the protected work is finished, release it now: ficus slot release ${claim.claimId}`,
      'If it expires, the capacity is freed and the background processes your commands started while holding it are stopped, unless you still hold another claim they were started under.',
    ].join('\n')
  }
  if (claim.kind === 'expired') {
    // Expiry stops the background processes the owner's commands started
    // under the claim (sandbox/leftover-processes.ts), but not containers run
    // by the Docker daemon, such as test databases: the owner cleans those up.
    return [
      `Your claim ${claim.claimId} on slot pool "${claim.poolKey}" expired at ${claim.expiresAt?.toISOString()} because it was not released or renewed. You no longer hold this capacity.`,
      'Ficus is stopping the background processes your commands started while you held this claim (unless they were started with FICUS_KEEP_RUNNING=1 or you still hold another claim they were started under); a separate message lists anything it stopped. Clean up the rest now:',
      "- Stop the containers and test databases you started under it, which Ficus does not stop: run the repository's project-scoped test:db:down (for example `bun run test:db:down`) and docker stop the containers you started.",
      `- Claim again before resuming heavy work: ficus slot claim ${claim.poolKey} --squad ${claim.squadId}`,
      '- Release claims as soon as the work is done: ficus slot release <claim-id>',
    ].join('\n')
  }
  return [
    `Your wait for slot pool "${claim.poolKey}" was granted.`,
    'YOU MUST RELEASE THIS CLAIM AS SOON AS YOU ARE DONE.',
    `Claim ID: ${claim.claimId}`,
    `Expires: ${claim.expiresAt?.toISOString()}`,
    'If there is any doubt, query authoritative state before relying on this grant.',
    `Release: ficus slot release ${claim.claimId}`,
    `Renew: ficus slot renew ${claim.claimId}`,
  ].join('\n')
}

async function markDelivered(claim: SlotNotificationClaim, inboxId: string, now: Date): Promise<void> {
  await db
    .update(slotNotifications)
    .set({
      status: 'delivered',
      inboxId,
      deliveredAt: now,
      claimToken: null,
      claimedAt: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(slotNotifications.id, claim.notificationId),
        eq(slotNotifications.status, 'delivering'),
        eq(slotNotifications.claimToken, claim.claimToken)
      )
    )
}

async function settleTerminal(claim: SlotNotificationClaim, now: Date, code: string): Promise<void> {
  await db
    .update(slotNotifications)
    .set({
      status: 'delivered',
      deliveredAt: now,
      claimToken: null,
      claimedAt: null,
      lastErrorCode: code,
      updatedAt: now,
    })
    .where(
      and(
        eq(slotNotifications.id, claim.notificationId),
        eq(slotNotifications.status, 'delivering'),
        eq(slotNotifications.claimToken, claim.claimToken)
      )
    )
}

async function retryLater(claim: SlotNotificationClaim, now: Date, error: unknown): Promise<void> {
  const delay = Math.min(60_000 * 2 ** Math.max(0, claim.attempts - 1), 60 * 60_000)
  const code = error instanceof Error ? error.name.slice(0, 64) : 'unknown_error'
  await db
    .update(slotNotifications)
    .set({
      status: 'pending',
      nextAttemptAt: new Date(now.getTime() + delay),
      claimToken: null,
      claimedAt: null,
      lastErrorCode: code,
      updatedAt: now,
    })
    .where(
      and(
        eq(slotNotifications.id, claim.notificationId),
        eq(slotNotifications.status, 'delivering'),
        eq(slotNotifications.claimToken, claim.claimToken)
      )
    )
}

export interface SlotNotificationNotifierAdapter {
  sendOnce?: typeof InboxMessage.sendOnce
  afterSendOnce?: (input: { claim: SlotNotificationClaim; inboxMessageId: string }) => Promise<void>
}

export interface SlotNotificationDrainSummary {
  claimed: number
  delivered: number
  deliveryRetries: number
}

export class SlotNotificationNotifier {
  constructor(private readonly adapter: SlotNotificationNotifierAdapter = {}) {}

  async drain(input: { now: Date; limit?: number; notificationId?: string }): Promise<SlotNotificationDrainSummary> {
    const claims = await claimDueSlotNotifications(input)
    const results = await Promise.all(claims.map((claim) => this.deliver(claim, input.now)))
    return {
      claimed: claims.length,
      delivered: results.filter(Boolean).length,
      deliveryRetries: claims.filter((claim) => claim.attempts > 1).length,
    }
  }

  private async deliver(claim: SlotNotificationClaim, now: Date): Promise<boolean> {
    const [state] = await db
      .select({
        notificationStatus: slotNotifications.status,
        notificationClaimToken: slotNotifications.claimToken,
        claimStatus: slotClaims.status,
        claimExpiresAt: slotClaims.expiresAt,
        recipientStatus: agents.status,
      })
      .from(slotNotifications)
      .leftJoin(slotClaims, eq(slotClaims.id, slotNotifications.claimId))
      .leftJoin(agents, eq(agents.id, slotNotifications.recipientAgentId))
      .where(eq(slotNotifications.id, claim.notificationId))
      .limit(1)
    if (!state || state.notificationStatus !== 'delivering' || state.notificationClaimToken !== claim.claimToken) {
      return false
    }
    // Expiry trigger: stop what the owner started while holding the claim, in
    // the background so a grace period never holds up the notice. Repeating
    // it on a delivery retry is harmless: nothing is left to stop.
    if (claim.kind === 'expired' && claim.claimId)
      endedSlotClaimCleanup({
        claimId: claim.claimId,
        agentId: claim.recipientAgentId,
        squadId: claim.squadId,
        poolKey: claim.poolKey,
        reason: 'claim-expired',
      })
    if ((claim.kind === 'granted' || claim.kind === 'expiring') && state.claimStatus !== 'active') {
      await settleTerminal(claim, now, 'claim_inactive')
      return false
    }
    if (claim.kind === 'expiring') {
      // A renewal moved the claim past the window this warning was for; the
      // renewed window is warned on its own when it comes due.
      if (state.claimExpiresAt?.getTime() !== claim.expiresAt?.getTime()) {
        await settleTerminal(claim, now, 'claim_renewed')
        return false
      }
      if (claim.expiresAt && claim.expiresAt.getTime() <= now.getTime()) {
        await settleTerminal(claim, now, 'claim_expired')
        return false
      }
    }
    if (!state.recipientStatus || state.recipientStatus === 'terminated') {
      await settleTerminal(claim, now, state.recipientStatus ? 'recipient_terminated' : 'recipient_missing')
      return false
    }

    let inboxMessageId: string
    try {
      const result = await (this.adapter.sendOnce ?? InboxMessage.sendOnce)(
        {
          recipientType: 'agent',
          recipientId: claim.recipientAgentId,
          senderType: 'system',
          deliveryMode: 'steer',
          // The warning must reach a holder that is idle or parked so it can
          // still renew or release before the claim lapses.
          wakeEligible: claim.kind === 'expiring',
          subject:
            claim.kind === 'granted'
              ? `Slot granted: ${claim.poolKey}`
              : claim.kind === 'pool_disabled'
                ? `Slot pool disabled: ${claim.poolKey} (no longer queued)`
                : claim.kind === 'expiring'
                  ? `Slot expiring soon: ${claim.poolKey} (renew or release)`
                  : `Slot expired: ${claim.poolKey} (clean up now)`,
          content: renderSlotNotification(claim),
          metadata: {
            source: 'slot',
            poolId: claim.poolId,
            ...(claim.claimId ? { claimId: claim.claimId } : {}),
            ...(claim.waiterId ? { waiterId: claim.waiterId } : {}),
          },
        },
        claim.idempotencyKey
      )
      inboxMessageId = result.message.id
      await deliverInboxMessagesToAgent(claim.recipientAgentId)
    } catch (error) {
      if (
        error instanceof AgentTerminatedError ||
        (error instanceof Error && /agent .*not found/i.test(error.message))
      ) {
        await settleTerminal(
          claim,
          now,
          error instanceof AgentTerminatedError ? 'recipient_terminated' : 'recipient_missing'
        )
        return false
      }
      log.warn(`Slot notification ${claim.notificationId} remains pending`, error)
      await retryLater(claim, now, error)
      return false
    }
    await this.adapter.afterSendOnce?.({ claim, inboxMessageId })
    await markDelivered(claim, inboxMessageId, now)
    return true
  }

  drainSoon(): void {
    queueMicrotask(() => {
      void this.drain({ now: new Date() }).catch((error) => log.error('Slot notification drain failed', error))
    })
  }
}

export const slotNotificationNotifier = new SlotNotificationNotifier()
