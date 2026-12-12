import { and, desc, eq, sql } from 'drizzle-orm'
import type postgres from 'postgres'
import type { DbTx } from './index'
import { workStreamCompatibilityAttributions, workStreamFlowRuns, workStreams } from './schema'

/** Read the current terminal pass only. A stored null must not resurrect an older actor. */
export const terminalCompatibilityAttributionSql = sql<{ agentId: string | null } | null>`(
  SELECT jsonb_build_object('agentId', attribution.agent_id)
  FROM ${workStreamCompatibilityAttributions} attribution
  LEFT JOIN ${workStreamFlowRuns} flow ON flow.work_stream_id = attribution.work_stream_id
  WHERE attribution.work_stream_id = ${workStreams.id}
    AND ${workStreams.status} IN ('done', 'canceled') AND attribution.phase = ${workStreams.status}::text
    AND (NOT flow.activated OR flow.state->>'reopenedAt' IS NULL
      OR attribution.recorded_at >= (flow.state->>'reopenedAt')::timestamptz)
  ORDER BY attribution.recorded_at DESC, attribution.pass_key DESC LIMIT 1
)`

export async function recordCompletionReadyCompatibilityActor(
  tx: DbTx,
  workStreamId: string,
  version: number,
  agentId: string | null
) {
  await tx
    .insert(workStreamCompatibilityAttributions)
    .values({ workStreamId, phase: 'completion-ready', passKey: String(version), agentId })
    .onConflictDoNothing()
}

export async function recordTerminalCompatibilityActor(tx: DbTx, stream: typeof workStreams.$inferSelect) {
  if (stream.status !== 'done' && stream.status !== 'canceled') return
  const completion = (stream.metadata as { completion?: { completedAt?: unknown } } | null)?.completion
  const passKey = typeof completion?.completedAt === 'string' ? completion.completedAt : stream.updatedAt.toISOString()
  let agentId: string | null = null
  if (stream.status === 'done') {
    const readyVersion = sql`CASE WHEN ${workStreamCompatibilityAttributions.phase} = 'completion-ready'
      THEN ${workStreamCompatibilityAttributions.passKey}::int END`
    const [ready] = await tx
      .select({ agentId: workStreamCompatibilityAttributions.agentId })
      .from(workStreamCompatibilityAttributions)
      .innerJoin(
        workStreamFlowRuns,
        eq(workStreamCompatibilityAttributions.workStreamId, workStreamFlowRuns.workStreamId)
      )
      .where(
        and(
          eq(workStreamCompatibilityAttributions.workStreamId, stream.id),
          eq(workStreamCompatibilityAttributions.phase, 'completion-ready'),
          eq(workStreamFlowRuns.activated, true),
          sql`${readyVersion} <= ${workStreamFlowRuns.version}`,
          sql`(${workStreamFlowRuns.state}->>'reopenedAt' IS NULL OR
            ${workStreamCompatibilityAttributions.recordedAt} >= (${workStreamFlowRuns.state}->>'reopenedAt')::timestamptz)`
        )
      )
      .orderBy(desc(readyVersion))
      .limit(1)
    if (ready) agentId = ready.agentId
  }
  await tx
    .insert(workStreamCompatibilityAttributions)
    .values({ workStreamId: stream.id, phase: stream.status, passKey, agentId })
    .onConflictDoNothing()
}

/** Capture old wire facts in the contraction transaction, without inventing a delivery or a historical attempt. */
export async function backfillWorkStreamCompatibilityAttribution(connection: postgres.ReservedSql) {
  await connection`
    INSERT INTO work_stream_compatibility_attributions (work_stream_id, phase, pass_key, agent_id)
    SELECT s.id, s.status::text,
      coalesce(s.metadata->'completion'->>'completedAt', to_char(s.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
      s.assignee_agent_id
    FROM work_streams s WHERE s.status IN ('done', 'canceled') ON CONFLICT DO NOTHING`
  await connection`
    INSERT INTO work_stream_compatibility_attributions (work_stream_id, phase, pass_key, agent_id)
    SELECT s.id, 'completion-ready', r.version::text, s.assignee_agent_id
    FROM work_streams s JOIN work_stream_flow_runs r ON r.work_stream_id = s.id
    WHERE s.status NOT IN ('done', 'canceled') AND r.activated AND r.state->>'status' = 'completion-ready'
    ON CONFLICT DO NOTHING`
}
