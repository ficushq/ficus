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
  wakeMessageIds: string[],
  { preservePersonTurn = true }: { preservePersonTurn?: boolean } = {}
): Promise<void> {
  if (!wakeMessageIds.length) return
  // Compare messages belonging to this exact execution. A legacy producer
  // could join a preexisting conversation; retain its ordinary prompts and
  // suppress only the proved automatic origin in that case.
  const [stopped] = await connection`
    UPDATE executions e SET status = 'stopped', ended_at = clock_timestamp(), execution_version = execution_version + 1
    WHERE id = ${executionId} AND status = ANY(${resumableLegacyExecutionStatuses}::execution_status[])
      AND (NOT started_by_person_chat OR NOT ${preservePersonTurn}::boolean) AND NOT EXISTS (
        SELECT 1 FROM messages m WHERE m.agent_id = e.agent_id AND m.role = 'human'
          AND m.activity_execution_id = e.id::text AND NOT (m.id = ANY(${wakeMessageIds}::uuid[]))
          AND m.metadata->>'legacyAutomaticWakeHeld' IS DISTINCT FROM 'true'
      ) RETURNING id`
  await connection`UPDATE messages SET pending = false,
    metadata = coalesce(metadata, '{}'::jsonb) || '{"legacyAutomaticWakeHeld":true}'::jsonb
    WHERE id = ANY(${wakeMessageIds}::uuid[])`
  // The original row holds the durable prompt and receipt references. Do not
  // leave a duplicate automatic prompt in the runner's fallback, even when a
  // separate personal message lets this execution remain resumable.
  await connection`UPDATE executions e SET message = NULL WHERE e.id = ${executionId}
    AND (EXISTS (SELECT 1 FROM messages m WHERE m.id = ANY(${wakeMessageIds}::uuid[]) AND m.content = e.message)
      OR EXISTS (SELECT 1 FROM chat_send_receipts r WHERE r.execution_id = e.id AND r.agent_id = e.agent_id
        AND r.message_id = ANY(${wakeMessageIds}::uuid[]) AND r.state = 'accepted' AND r.disposition = 'turn'))`
  if (stopped) {
    await connection`UPDATE execution_admission_reservations SET state = 'released', updated_at = clock_timestamp()
      WHERE execution_id = ${executionId} AND state NOT IN ('released', 'revoked')`
  }
}

/** Only independently stored, undelivered personal text can be separated from a disputed batch. */
export async function preservePersonalBatchMail(
  connection: postgres.ReservedSql,
  executionId: string,
  messageId: string
) {
  await connection`
    INSERT INTO messages (agent_id, role, content, metadata, pending, from_person_chat, created_at)
    SELECT m.agent_id, 'human', personal.prompt,
      jsonb_build_object('source', 'inbox', 'executionId', e.id, 'inboxMessageIds', personal.ids,
        'deliveryMode', m.metadata->>'deliveryMode', 'legacyRecoveredFromInboxBatch', m.id),
      true, m.from_person_chat, m.created_at
    FROM executions e JOIN messages m ON m.id = ${messageId} AND m.agent_id = e.agent_id
      AND m.activity_execution_id = e.id::text
    JOIN LATERAL (
      SELECT array_agg(i.id ORDER BY origin.position) AS ids,
        string_agg(concat('### Inbox message ', i.id, E'\n', 'From user ', i.sender_id, E'\n', i.subject, E'\n\n', i.content),
          E'\n\n---\n\n' ORDER BY origin.position) AS prompt
      FROM (SELECT id, min(position) AS position FROM jsonb_array_elements_text(m.metadata->'inboxMessageIds')
        WITH ORDINALITY AS item(id, position) GROUP BY id) origin
      JOIN inbox i ON i.id = CASE WHEN origin.id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN origin.id::uuid END
      WHERE i.recipient_type = 'agent' AND i.recipient_id = m.agent_id::text AND i.sender_type = 'user'
        AND i.sender_id IS NOT NULL AND NOT (i.metadata ?| ARRAY['imageIds', 'questionId', 'assistantTaskId'])
        AND NOT EXISTS (SELECT 1 FROM inbox_attachments a WHERE a.message_id = i.id)
    ) personal ON personal.ids IS NOT NULL
    WHERE e.id = ${executionId} AND e.run_started_at IS NULL AND m.pending AND m.injected_at IS NULL
      AND coalesce(cardinality(e.image_ids), 0) = 0 AND NOT (m.metadata ? 'imageIds')`
}
