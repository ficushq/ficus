import { sql, type SQL } from 'drizzle-orm'

/** A current obligation protects the actor from dormancy, even if it is held or the actor is borrowed. */
export function currentWorkflowActorSql(streamId: SQL, agentId: SQL): SQL {
  return sql`EXISTS (
    SELECT 1 FROM work_stream_flow_runs r WHERE r.work_stream_id = ${streamId} AND r.activated AND (
      (r.state->>'status' IN ('running', 'paused') AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(r.state->'attempts') AS a
        WHERE a->>'status' = 'running' AND r.attempt_agents->>(a->>'id') = (${agentId})::text
      )) OR (r.state->>'status' = 'completion-ready' AND (${agentId})::text = (
        SELECT r.attempt_agents->>(a.value->>'id')
        FROM jsonb_array_elements(r.state->'attempts') WITH ORDINALITY AS a(value, ordinal)
        CROSS JOIN LATERAL (
          SELECT COALESCE(a.value->'step', (
            SELECT step FROM jsonb_array_elements(r.state->'definition'->'steps') AS step
            WHERE step->>'id' = a.value->>'stepId' LIMIT 1
          )) AS step
        ) definition
        WHERE a.value->>'status' = 'completed' AND definition.step->>'kind' = 'agent'
          AND definition.step->>'participant' IS NOT NULL AND r.attempt_agents->>(a.value->>'id') IS NOT NULL
        ORDER BY a.ordinal DESC LIMIT 1
      ))
    )
  )`
}

/** Imported participants never give a stream ownership of the worker's entire session. */
export function borrowedWorkflowActorSql(streamId: SQL, agentId: SQL): SQL {
  return sql`EXISTS (
    SELECT 1 FROM work_stream_flow_runs r, jsonb_array_elements(r.state->'attempts') AS a
    WHERE r.work_stream_id = ${streamId} AND r.activated AND a ? 'legacyAssignment'
      AND r.attempt_agents->>(a->>'id') = (${agentId})::text
  )`
}

/**
 * The agents of {@link currentWorkflowActorSql} for one activated run, as text IDs. For reading the
 * members of a stream: asking the predicate for every agent of a squad costs agents times streams.
 * `run` names a row with the run's `state` and `attempt_agents`.
 */
export function currentWorkflowActorIdsSql(run: SQL): SQL {
  return sql`
    SELECT ${run}.attempt_agents->>(a->>'id') AS agent_id
    FROM jsonb_array_elements(${run}.state->'attempts') AS a
    WHERE ${run}.state->>'status' IN ('running', 'paused') AND a->>'status' = 'running'
    UNION ALL
    (SELECT ${run}.attempt_agents->>(a.value->>'id')
      FROM jsonb_array_elements(${run}.state->'attempts') WITH ORDINALITY AS a(value, ordinal)
      CROSS JOIN LATERAL (
        SELECT COALESCE(a.value->'step', (
          SELECT step FROM jsonb_array_elements(${run}.state->'definition'->'steps') AS step
          WHERE step->>'id' = a.value->>'stepId' LIMIT 1
        )) AS step
      ) definition
      WHERE ${run}.state->>'status' = 'completion-ready'
        AND a.value->>'status' = 'completed' AND definition.step->>'kind' = 'agent'
        AND definition.step->>'participant' IS NOT NULL AND ${run}.attempt_agents->>(a.value->>'id') IS NOT NULL
      ORDER BY a.ordinal DESC LIMIT 1)`
}

/** The agents of {@link borrowedWorkflowActorSql} for one activated run, as text IDs. */
export function borrowedWorkflowActorIdsSql(run: SQL): SQL {
  return sql`
    SELECT ${run}.attempt_agents->>(a->>'id') AS agent_id
    FROM jsonb_array_elements(${run}.state->'attempts') AS a
    WHERE a ? 'legacyAssignment' AND ${run}.attempt_agents->>(a->>'id') IS NOT NULL`
}
