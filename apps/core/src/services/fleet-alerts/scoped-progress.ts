import { sql } from 'drizzle-orm'
import { slotWaitOfAttemptSql } from '../work-streams/slot-waits'
import { currentWorkflowActorIdsSql } from '../workflows/membership-sql'
import { SnapshotTimeLimit } from './snapshot-time-limit'

export interface StreamDemandRoute {
  key: string
  streamId: string
  agentId?: string
  attemptId?: number
  stepId?: string
  deliveryVersion?: number
  responseRequestId?: string
  readyAt: Date
}

interface ClockRow extends Record<string, unknown> {
  key: string
  unservedSince: Date | string
  progressAt: Date | string | null
  /** The execution the clock was read from. */
  executionId: string | null
  running: boolean
  slotWaiting: boolean
}

/**
 * Compute one clock per runnable route, not a squad-wide activity maximum.
 * The latest attributed execution's start, assistant steps and successful end
 * survive turn boundaries. Dispatch and closed admission waits start a fresh
 * eligibility window without pretending that an execution already ran.
 */
export async function getStreamDemandClocks(routes: StreamDemandRoute[], now: Date, limit = new SnapshotTimeLimit()) {
  if (routes.length === 0) return new Map<string, ClockRow>()
  const rows = await limit.read<ClockRow>(streamDemandClocksQuery(routes, now))
  return new Map(rows.map((row) => [row.key, row]))
}

/** Like the snapshot's base read, this runs every minute: it looks up each route's own rows only. */
export function streamDemandClocksQuery(routes: StreamDemandRoute[], now: Date) {
  return sql`
    WITH routes(key, stream_id, agent_id, attempt_id, step_id, delivery_version, request_id, ready_at) AS (VALUES ${sql.join(
      routes.map(
        (route) => sql`(${route.key}::text, ${route.streamId}::uuid, ${route.agentId ?? null}::uuid,
        ${route.attemptId ?? null}::integer, ${route.stepId ?? null}::text, ${route.deliveryVersion ?? null}::int, ${route.responseRequestId ?? null}::uuid, ${route.readyAt.toISOString()}::timestamptz)`
      ),
      sql`, `
    )}), pools AS MATERIALIZED (
      -- Every squad has pools, and Postgres scans so small a table for each lookup. Read it once instead.
      SELECT id, squad_id, disabled_at, unregistered_at FROM slot_pools
    ), open_stream_members AS MATERIALIZED (
      SELECT stream.id AS stream_id, member.agent_id
      FROM work_streams AS stream
      LEFT JOIN LATERAL (
        SELECT run.state, run.attempt_agents FROM work_stream_flow_runs AS run
        WHERE run.work_stream_id = stream.id AND run.activated OFFSET 0
      ) AS flow ON true
      CROSS JOIN LATERAL (
        SELECT unnest(stream.agent_ids)::text
        UNION
        SELECT actor.agent_id FROM (${currentWorkflowActorIdsSql(sql`flow`)}) AS actor(agent_id)
      ) AS member(agent_id)
      WHERE stream.status IN ('active', 'queued')
    ), shared_routes AS MATERIALIZED (
      -- Routes without an attempt whose agent also belongs to another open stream.
      SELECT DISTINCT route.key
      FROM routes AS route
      JOIN open_stream_members AS member
        ON member.agent_id = route.agent_id::text AND member.stream_id <> route.stream_id
      WHERE route.attempt_id IS NULL
    )
    SELECT route.key,
      GREATEST(route.ready_at, dispatch.created_at, receipt.created_at, closed_wait.closed_at,
        admission.ready_at, progress.at) AS "unservedSince",
      progress.at AS "progressAt", execution.id AS "executionId", COALESCE(execution.status IN ('running', 'stopping'), false) AS running,
      EXISTS (
        -- The same rule as the status of the stream (slotWaitOfAttemptSql).
        -- A queued attempt waits for capacity, which is not a stall at any age:
        -- an abnormally long capacity wait is the separate slot_capacity_wait
        -- incident (slot-capacity.ts), which names the pool and its queue.
        SELECT 1 FROM slot_waiters AS waiter
        CROSS JOIN LATERAL (SELECT * FROM pools WHERE id = waiter.pool_id OFFSET 0) AS pool
        JOIN agents AS owner ON owner.id = waiter.owner_agent_id AND owner.squad_id = pool.squad_id
        JOIN work_stream_flow_runs AS flow ON flow.work_stream_id = route.stream_id
          AND flow.activated AND flow.state->>'status' = 'running'
          AND flow.attempt_agents->>route.attempt_id::text = route.agent_id::text
        WHERE route.delivery_version IS NULL AND waiter.owner_agent_id = route.agent_id AND waiter.status = 'queued'
          AND waiter.ended_at IS NULL AND waiter.resulting_claim_id IS NULL
          AND pool.disabled_at IS NULL AND pool.unregistered_at IS NULL
          AND owner.status NOT IN ('dormant', 'terminated')
          AND waiter.queued_at <= ${now.toISOString()}::timestamptz
          AND ${slotWaitOfAttemptSql({
            waiter: sql`waiter`,
            streamId: sql`route.stream_id`,
            attemptId: sql`route.attempt_id`,
            stepId: sql`route.step_id`,
            agentId: sql`route.agent_id`,
          })}
      ) AS "slotWaiting"
    FROM routes AS route
    LEFT JOIN LATERAL (
      SELECT created_at FROM inbox
      WHERE idempotency_key = 'flow:' || route.stream_id::text || ':' || route.attempt_id::text
        AND recipient_type = 'agent' AND sender_type = 'system'
        AND (route.agent_id IS NULL OR recipient_id = route.agent_id::text)
        AND created_at <= ${now.toISOString()}::timestamptz
      LIMIT 1
    ) AS dispatch ON true
    LEFT JOIN work_stream_flow_transitions AS receipt
      ON receipt.work_stream_id = route.stream_id AND receipt.request_id = route.request_id
        AND receipt.created_at <= ${now.toISOString()}::timestamptz
    LEFT JOIN LATERAL (
      SELECT MAX(closed_at) AS closed_at FROM work_stream_waits
      WHERE work_stream_id = route.stream_id
        AND (flow_attempt_id IS NULL OR flow_attempt_id = route.attempt_id)
        AND closed_at <= ${now.toISOString()}::timestamptz
    ) AS closed_wait ON true
    LEFT JOIN LATERAL (
      SELECT MAX(waiter.ended_at) AS ready_at FROM slot_waiters AS waiter
      CROSS JOIN LATERAL (SELECT squad_id FROM pools WHERE id = waiter.pool_id OFFSET 0) AS pool
      JOIN agents AS owner ON owner.id = route.agent_id AND owner.squad_id = pool.squad_id
      WHERE waiter.owner_agent_id = route.agent_id AND waiter.status IN ('granted', 'canceled')
        AND waiter.ended_at <= ${now.toISOString()}::timestamptz
    ) AS admission ON true
    LEFT JOIN LATERAL (
      SELECT * FROM (
        (SELECT execution.id, execution.agent_id, execution.status, execution.started_at, execution.run_started_at, execution.ended_at
          FROM executions AS execution
          WHERE execution.agent_id = route.agent_id
            AND execution.run_started_at IS NOT NULL AND execution.run_started_at <= ${now.toISOString()}::timestamptz
            AND execution.flow_context IS NOT NULL AND execution.flow_context->>'workStreamId' = route.stream_id::text
            AND (route.attempt_id IS NULL OR (
              execution.flow_context->>'attemptId' = route.attempt_id::text
              AND execution.flow_context->>'stepId' = route.step_id
              AND (execution.flow_context->>'deliveryVersion') IS NOT DISTINCT FROM route.delivery_version::text
            ))
          ORDER BY execution.run_started_at DESC, execution.started_at DESC, execution.id DESC
          LIMIT 1)
        UNION ALL
        -- Legacy executions lack pinned provenance. Only an unambiguous
        -- owner/stream association may use their progress as a fallback.
        (SELECT execution.id, execution.agent_id, execution.status, execution.started_at, execution.run_started_at, execution.ended_at
          FROM executions AS execution
          WHERE route.attempt_id IS NULL AND route.key NOT IN (SELECT key FROM shared_routes)
            AND execution.agent_id = route.agent_id AND execution.flow_context IS NULL
            AND execution.run_started_at IS NOT NULL AND execution.run_started_at <= ${now.toISOString()}::timestamptz
          ORDER BY execution.run_started_at DESC, execution.started_at DESC, execution.id DESC
          LIMIT 1)
      ) AS candidate
      ORDER BY run_started_at DESC, started_at DESC, id DESC
      LIMIT 1
    ) AS execution ON true
    LEFT JOIN LATERAL (
      SELECT GREATEST(execution.run_started_at,
        CASE WHEN execution.status = 'completed' AND execution.ended_at <= ${now.toISOString()}::timestamptz
          THEN execution.ended_at END,
        (SELECT message.created_at FROM messages AS message
          WHERE message.agent_id = execution.agent_id AND message.role = 'assistant'
            AND message.metadata->>'executionId' = execution.id::text
            AND message.created_at >= execution.run_started_at AND message.created_at <= ${now.toISOString()}::timestamptz
          ORDER BY message.created_at DESC LIMIT 1)) AS at
    ) AS progress ON true
  `
}
