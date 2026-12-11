import { eq, inArray, sql } from 'drizzle-orm'
import { db, workStreamFlowRuns, workStreams } from '../../db'
import type { DbHandle } from '../work-streams/waits'
import { restsOnPullRequest } from '../work-streams/pull-request-rest'
import { currentWorkStreamRouting, type RoutingRun } from './current-routing'
import type { WorkStreamRouting } from '@ficus/shared'

/**
 * A single snapshot for the full batch. Never return attempt evidence, briefs,
 * or closed waits to the reader. Call under the stream lock for dispatch,
 * where this snapshot is a fence rather than an annotation.
 */
export async function loadCurrentWorkStreamRouting(
  store: DbHandle,
  ids: string[]
): Promise<Map<string, WorkStreamRouting | null>> {
  const result = new Map<string, WorkStreamRouting | null>()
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
    result.set(
      row.id,
      currentWorkStreamRouting(row, run, row.waits, { awaitsExternalDelivery: restsOnPullRequest(run, row.metadata) })
    )
  }
  return result
}

export async function currentRoutingFor(workStreamId: string, store: DbHandle = db) {
  return (await loadCurrentWorkStreamRouting(store, [workStreamId])).get(workStreamId) ?? null
}
