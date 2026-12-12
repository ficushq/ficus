import type postgres from 'postgres'
import type { WorkflowRun } from '@ficus/shared'
import type { WorkStreamExecutionContext } from './schema'
import { completionDeliveryOwner } from '../services/workflows/delivery-owner'

/** A legacy receipt without a version needs a dated, persisted current-pass boundary. */
export async function precontractDeliveryPass(connection: postgres.ReservedSql, workStreamId: string) {
  const [run] = await connection<
    { version: number; state: WorkflowRun; attemptAgents: Record<string, string>; since: string }[]
  >`
    SELECT r.version, r.state, r.attempt_agents AS "attemptAgents",
      greatest(t.created_at, (r.state->>'reopenedAt')::timestamptz AT TIME ZONE 'UTC')::text AS since
    FROM work_stream_flow_runs r JOIN work_streams s ON s.id = r.work_stream_id
    JOIN work_stream_flow_transitions t ON t.work_stream_id = r.work_stream_id AND t.version = r.version
      AND t.state_status = 'completion-ready'
    WHERE r.work_stream_id = ${workStreamId} AND r.activated AND r.state->>'status' = 'completion-ready'
      AND s.status IN ('active', 'queued')`
  const owner = run && completionDeliveryOwner(run)
  if (!owner) return null
  return {
    agentId: owner.agentId,
    since: run.since,
    scope: {
      workStreamId,
      attemptId: owner.attemptId,
      stepId: owner.stepId,
      deliveryVersion: run.version,
    } satisfies WorkStreamExecutionContext,
  }
}
