import { eq, inArray, sql } from 'drizzle-orm'
import { db, workStreamCompatibilityAttributions, workStreamFlowRuns, workStreams } from '../../db'
import type { DbHandle } from '../work-streams/waits'
import { restsOnPullRequest } from '../work-streams/pull-request-rest'
import { currentWorkStreamRouting, type RoutingRun } from './current-routing'
import type { WorkStreamRouting } from '@ficus/shared'
import { terminalCompatibilityAttributionSql } from '../../db/work-stream-compatibility-attribution'

/** Legacy wire selection only. Wake code consumes the routing targets instead. */
export function compatibilityPrimaryForRouting(routing: WorkStreamRouting | null, runPaused: boolean): string | null {
  return runPaused
    ? null
    : (routing?.attempts.find((attempt) => attempt.agentId && !attempt.waitIds.length)?.agentId ?? null)
}

export interface WorkStreamWireActors {
  routing: WorkStreamRouting | null
  /** Present when the compatibility primary follows live workflow facts. Never use for routing. */
  assigneeAgentId?: string | null
}

/**
 * A single snapshot for the full batch. Never return attempt evidence, briefs,
 * or closed waits to the reader. Call under the stream lock for dispatch,
 * where this snapshot is a fence rather than an annotation.
 */
export async function loadWorkStreamWireActors(
  store: DbHandle,
  ids: string[]
): Promise<Map<string, WorkStreamWireActors>> {
  const result = new Map<string, WorkStreamWireActors>()
  if (!ids.length) return result
  const flowState = workStreamFlowRuns.state
  const rows = await store
    .select({
      id: workStreams.id,
      status: workStreams.status,
      pause: workStreams.pause,
      metadata: workStreams.metadata,
      activated: workStreamFlowRuns.activated,
      version: workStreamFlowRuns.version,
      reopenedAt: sql<string | null>`${flowState}->>'reopenedAt'`,
      attemptAgents: workStreamFlowRuns.attemptAgents,
      state: sql<RoutingRun['state']>`jsonb_build_object(
        'status', ${flowState}->'status',
        'definition', ${flowState}->'definition',
        'settledDeliveries', coalesce(${flowState}->'settledDeliveries', '[]'::jsonb),
        'attempts', coalesce((
          select jsonb_agg(jsonb_build_object(
            'id', entry->'id',
            'stepId', entry->'stepId',
            'status', entry->'status',
            'step', case when entry ? 'step' then jsonb_build_object(
              'kind', entry->'step'->'kind', 'participant', entry->'step'->'participant'
            ) end,
            'decision', jsonb_build_object('awaitingPerson', entry->'decision'->'awaitingPerson')
          ) order by ordinal)
          from jsonb_array_elements(${flowState}->'attempts') with ordinality as a(entry, ordinal)
          where entry->>'status' = 'running' or
                (${flowState}->>'status' = 'completion-ready' and entry->>'status' = 'completed')
        ), '[]'::jsonb)
      )`,
      attribution: sql<{ agentId: string | null } | null>`CASE
        WHEN ${workStreams.status} IN ('done', 'canceled') THEN ${terminalCompatibilityAttributionSql}
        WHEN ${workStreamFlowRuns.activated} AND ${flowState}->>'status' = 'completion-ready' THEN (
          SELECT jsonb_build_object('agentId', a.agent_id) FROM ${workStreamCompatibilityAttributions} a
          WHERE a.work_stream_id = ${workStreams.id} AND a.phase = 'completion-ready'
            AND (${flowState}->>'reopenedAt' IS NULL OR a.recorded_at >= (${flowState}->>'reopenedAt')::timestamptz)
            AND (CASE WHEN a.phase = 'completion-ready' THEN a.pass_key::int END) <= ${workStreamFlowRuns.version}
          ORDER BY (CASE WHEN a.phase = 'completion-ready' THEN a.pass_key::int END) DESC, a.recorded_at DESC LIMIT 1
        ) END`,
      waits: sql<Array<{ id: string; flowAttemptId: number | null }>>`coalesce((
        select jsonb_agg(jsonb_build_object('id', w.id, 'flowAttemptId', w.flow_attempt_id) order by w.opened_at, w.id)
        from work_stream_waits w where w.work_stream_id = ${workStreams.id} and w.closed_at is null
      ), '[]'::jsonb)`,
    })
    .from(workStreams)
    .leftJoin(workStreamFlowRuns, eq(workStreamFlowRuns.workStreamId, workStreams.id))
    .where(inArray(workStreams.id, ids))
  for (const row of rows) {
    const run =
      row.activated && row.version !== null && row.attemptAgents !== null
        ? { activated: true, version: row.version, state: row.state, attemptAgents: row.attemptAgents }
        : undefined
    const routing = currentWorkStreamRouting(row, run, row.waits, {
      awaitsExternalDelivery: restsOnPullRequest(run, row.metadata),
    })
    // Preserve attempt order and both global and attempt-local holds, just as
    // the former primary selection did on dispatch. Settled phases use only
    // the historical attribution retained for that pass.
    const currentFlow =
      row.status !== 'done' &&
      row.status !== 'canceled' &&
      (run?.state.status === 'running' || run?.state.status === 'paused')
    const primary = compatibilityPrimaryForRouting(routing, run?.state.status === 'paused')
    result.set(row.id, {
      routing,
      ...(currentFlow
        ? { assigneeAgentId: primary }
        : row.attribution
          ? { assigneeAgentId: row.attribution.agentId }
          : run && row.reopenedAt
            ? { assigneeAgentId: null }
            : {}),
    })
  }
  return result
}

export async function loadCurrentWorkStreamRouting(store: DbHandle, ids: string[]) {
  return new Map([...(await loadWorkStreamWireActors(store, ids))].map(([id, { routing }]) => [id, routing]))
}

export async function currentRoutingFor(workStreamId: string, store: DbHandle = db) {
  return (await loadCurrentWorkStreamRouting(store, [workStreamId])).get(workStreamId) ?? null
}
