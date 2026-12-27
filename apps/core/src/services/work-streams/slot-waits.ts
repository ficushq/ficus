import type { WorkStreamSlotWait } from '@ficus/shared'
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm'
import { db, workStreamFlowRuns } from '../../db'
import { listActiveSlotWaits } from '../slots/active-waits'
import { loadHostGroup, resolveHostBudget } from '../slots/host-budget'
import { rankedSlotWaiters } from '../slots/queue-order'

/**
 * Whether a running attempt, held by the agent it is pinned to, waits for that agent's queued subscription
 * `waiter`. Shared by the work-stream status and the stall check, so both call the same attempts waiting.
 * The caller checks that the subscription is live. It belongs to the attempt when one of these holds:
 *
 * - It was made during a turn of this attempt.
 * - The attempt's assignment is still undelivered. Acceptance refuses it until the agent is queued for
 *   nothing (`lockFlowInboxDelivery`), so the attempt cannot start before then, whatever turn or stream the
 *   subscription was made in.
 * - It was made after the assignment was sent, in a turn that names no attempt, or one of this stream that
 *   has ended: the agent found the assignment during that turn and marked it read, so none was started for it.
 *
 * Once the agent has the assignment, a subscription left over from an earlier attempt, or made in a turn of
 * another stream or of a parallel attempt, does not cover it.
 */
export function slotWaitOfAttemptSql(ref: Record<'waiter' | 'streamId' | 'attemptId' | 'stepId' | 'agentId', SQL>) {
  const { waiter, streamId, attemptId, stepId, agentId } = ref
  const madeDuring = sql`origin.agent_id = ${agentId} AND origin.started_at <= ${waiter}.queued_at
    AND (origin.ended_at IS NULL OR origin.ended_at >= ${waiter}.queued_at)`
  return sql`(EXISTS (
    SELECT 1 FROM executions AS origin
    WHERE ${madeDuring}
      AND origin.flow_context->>'workStreamId' = ${streamId}::text
      AND origin.flow_context->>'attemptId' = ${attemptId}::text
      AND origin.flow_context->>'stepId' = ${stepId}
      AND NOT (origin.flow_context ? 'deliveryVersion')
  ) OR EXISTS (
    SELECT 1 FROM inbox AS assignment
    WHERE assignment.idempotency_key = 'flow:' || ${streamId}::text || ':' || ${attemptId}::text
      AND assignment.recipient_type = 'agent' AND assignment.sender_type = 'system'
      AND assignment.recipient_id = ${agentId}::text
      AND ((assignment.delivered_at IS NULL AND assignment.read_at IS NULL)
        OR (assignment.created_at <= ${waiter}.queued_at AND EXISTS (
          SELECT 1 FROM executions AS origin
          WHERE ${madeDuring}
            AND (origin.flow_context->>'workStreamId' = ${streamId}::text
              OR (origin.flow_context IS NULL AND EXISTS (
                SELECT 1 FROM workflow_bindings AS binding
                WHERE binding.agent_id = ${agentId} AND binding.work_stream_id = ${streamId})))
            AND NOT EXISTS (
              SELECT 1 FROM work_stream_flow_runs AS run
              CROSS JOIN LATERAL jsonb_array_elements(run.state->'attempts') AS attempt
              WHERE run.work_stream_id = ${streamId} AND attempt->>'status' = 'running'
                AND attempt->>'id' = origin.flow_context->>'attemptId')
        )))
  ))`
}

/**
 * Read-only context, not a scheduler wait: which running attempts wait for a slot, by the rule of
 * {@link slotWaitOfAttemptSql}. Agent membership alone is insufficient: reused participants and
 * historical/parallel assignments must not borrow waits. Legacy/unattributable subscriptions remain
 * visible in agent chat, not on a stream.
 *
 * Each attributed wait carries the squad's own pool key, its place in the
 * pool's grant order, the queue length and whether the machine host's budget
 * is full. Agent identities and other squads' holders never leave this
 * projection; the host fact is a single boolean.
 */
export async function loadStreamSlotWaits(
  streamIds: string[],
  now: Date = new Date()
): Promise<Map<string, WorkStreamSlotWait>> {
  const result = new Map<string, WorkStreamSlotWait>()
  if (!streamIds.length) return result
  const runs = await db
    .select({
      id: workStreamFlowRuns.workStreamId,
      state: workStreamFlowRuns.state,
      attemptAgents: workStreamFlowRuns.attemptAgents,
    })
    .from(workStreamFlowRuns)
    .where(and(inArray(workStreamFlowRuns.workStreamId, streamIds), eq(workStreamFlowRuns.activated, true)))
  const running = runs.flatMap((run) =>
    run.state.status !== 'running'
      ? []
      : run.state.attempts.flatMap((attempt) => {
          const agentId = run.attemptAgents[String(attempt.id)]
          return attempt.status === 'running' && agentId
            ? [{ streamId: run.id, attemptId: attempt.id, stepId: attempt.stepId, agentId }]
            : []
        })
  )
  const waits = await listActiveSlotWaits(db, [...new Set(running.map((attempt) => attempt.agentId))])
  if (!waits.length) return result
  const candidates = waits.flatMap((wait) =>
    running.filter((attempt) => attempt.agentId === wait.agentId).map((attempt) => ({ ...attempt, wait }))
  )
  const rows = await db.execute<{ index: number }>(sql`
    SELECT candidate.index
    FROM (VALUES ${sql.join(
      candidates.map(
        (item, index) => sql`(${index}::integer, ${item.wait.waiterId}::uuid, ${item.streamId}::uuid,
          ${item.attemptId}::integer, ${item.stepId}::text, ${item.agentId}::uuid)`
      ),
      sql`, `
    )}) AS candidate(index, waiter_id, stream_id, attempt_id, step_id, agent_id)
    JOIN slot_waiters AS waiter ON waiter.id = candidate.waiter_id
    WHERE ${slotWaitOfAttemptSql({
      waiter: sql`waiter`,
      streamId: sql`candidate.stream_id`,
      attemptId: sql`candidate.attempt_id`,
      stepId: sql`candidate.step_id`,
      agentId: sql`candidate.agent_id`,
    })}`)
  const attributed = rows.map((row) => candidates[row.index]!)
  if (!attributed.length) return result

  // Grant order is computed the way promotion computes it (priority, aging, then first come).
  const poolIds = [...new Set(attributed.map(({ wait }) => wait.poolId))]
  const ranked = await rankedSlotWaiters(db, poolIds, now)
  const orderByPool = new Map<string, string[]>()
  for (const { waiter } of ranked)
    orderByPool.set(waiter.poolId, [...(orderByPool.get(waiter.poolId) ?? []), waiter.id])

  const hostBusyBySquad = new Map<string, boolean | undefined>()
  for (const squadId of new Set(attributed.filter(({ wait }) => wait.hostShared).map(({ wait }) => wait.squadId))) {
    const budget = await resolveHostBudget(db, squadId)
    hostBusyBySquad.set(
      squadId,
      budget ? (await loadHostGroup(db, budget, now)).activeCount >= budget.capacity : undefined
    )
  }

  for (const { streamId, attemptId, wait } of attributed.sort(
    (a, b) => a.wait.queuedAt.getTime() - b.wait.queuedAt.getTime()
  )) {
    // A stream shows its longest wait when several attempts are queued.
    if (result.has(streamId)) continue
    // A waiter granted between the two reads is still shown, last, until the next read.
    const order = orderByPool.get(wait.poolId) ?? []
    const index = order.indexOf(wait.waiterId)
    const hostBusy = wait.hostShared ? hostBusyBySquad.get(wait.squadId) : undefined
    result.set(streamId, {
      poolKey: wait.poolKey,
      attemptId,
      position: index >= 0 ? index + 1 : order.length + 1,
      queuedCount: index >= 0 ? order.length : order.length + 1,
      queuedAt: wait.queuedAt.toISOString(),
      ...(hostBusy !== undefined ? { hostBusy } : {}),
    })
  }
  return result
}
