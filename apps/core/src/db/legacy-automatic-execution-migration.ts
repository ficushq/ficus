import type postgres from 'postgres'

/** Includes restorable work that is neither active nor terminal. */
export const resumableLegacyExecutionStatuses = [
  'queued',
  'running',
  'stopping',
  'waiting-maintenance',
  'waiting-sandbox',
  'set-aside',
]

/** The contraction already locks execution, message and admission writes through commit. */
export async function holdAcceptedLegacyWake(
  connection: postgres.ReservedSql,
  executionId: string,
  wakeMessageIds: string[]
): Promise<void> {
  if (!wakeMessageIds.length) return
  // Compare messages belonging to this exact execution. A legacy producer
  // could join a preexisting conversation; retain its ordinary prompts and
  // suppress only the proved automatic origin in that case.
  const [stopped] = await connection`
    UPDATE executions e SET status = 'stopped', ended_at = clock_timestamp(), execution_version = execution_version + 1
    WHERE id = ${executionId} AND status = ANY(${resumableLegacyExecutionStatuses}::execution_status[])
      AND NOT started_by_person_chat AND NOT EXISTS (
        SELECT 1 FROM messages m WHERE m.agent_id = e.agent_id AND m.role = 'human'
          AND m.metadata->>'executionId' = e.id::text AND NOT (m.id = ANY(${wakeMessageIds}::uuid[]))
      ) RETURNING id`
  await connection`UPDATE messages SET pending = false WHERE pending AND id = ANY(${wakeMessageIds}::uuid[])`
  if (stopped) {
    await connection`UPDATE execution_admission_reservations SET state = 'released', updated_at = clock_timestamp()
      WHERE execution_id = ${executionId} AND state NOT IN ('released', 'revoked')`
  } else {
    // If this was the opening text of a mixed turn, pickup's no-pending-row
    // fallback could otherwise send it later. Keep its durable message row and
    // every unrelated prompt, but remove the duplicate automatic fallback.
    await connection`UPDATE executions e SET message = NULL WHERE e.id = ${executionId}
      AND e.status = ANY(${resumableLegacyExecutionStatuses}::execution_status[])
      AND EXISTS (SELECT 1 FROM messages m WHERE m.id = ANY(${wakeMessageIds}::uuid[]) AND m.content = e.message)`
  }
}
