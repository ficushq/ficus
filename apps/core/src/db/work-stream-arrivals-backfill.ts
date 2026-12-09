import type postgres from 'postgres'

/*
 * Migration 0282 creates the arrivals ledger. Streams parked when it deploys already hold mail and
 * code-host events that were accepted before the ledger existed, so this one-time pass records them,
 * as the runtime would have: undelivered, unread agent inbox rows for a crew agent of a parked
 * (queued, unpaused) stream, and its integration deliveries that are still pending. It runs in the
 * migration's transaction right after the table exists, and every insert is ON CONFLICT DO NOTHING
 * on the ledger's unique references, so running it again records nothing twice.
 *
 * The classification is a frozen copy of services/work-streams/arrivals.ts as it shipped; it must not
 * import runtime code, so later edits there cannot change what this migration did.
 */

const INBOX_ARRIVALS = `
INSERT INTO work_stream_arrivals
  (work_stream_id, kind, origin, inbox_message_id, recipient_agent_id, attempt_id, question_id, wants_capacity, arrived_at)
SELECT DISTINCT ON (i.id)
  ws.id,
  CASE
    WHEN i.metadata->>'source' = 'agent-question-answer' AND i.sender_type <> 'agent' THEN 'answer'
    WHEN i.metadata->>'source' = 'workflow-wait-resolution' THEN 'wait-resolved'
    WHEN i.metadata->>'source' = 'workflow' THEN 'assignment'
    WHEN i.metadata->>'source' = 'merge-review-approval' THEN 'merge-approval'
    WHEN i.metadata->>'source' = 'delivery-readiness' THEN 'delivery-readiness'
    WHEN i.metadata->>'source' = 'integration-notification' THEN 'code-host-event'
    ELSE 'message'
  END,
  CASE
    WHEN i.metadata->>'source' = 'integration-notification' OR i.sender_type = 'remote' THEN 'external'
    WHEN i.sender_type IN ('user', 'voice_assistant') THEN 'person'
    WHEN i.sender_type = 'agent' THEN 'agent'
    ELSE 'system'
  END,
  i.id,
  i.recipient_id::uuid,
  CASE WHEN jsonb_typeof(i.metadata->'attemptId') = 'number' THEN (i.metadata->>'attemptId')::int END,
  CASE WHEN i.metadata->>'questionId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN (i.metadata->>'questionId')::uuid END,
  true,
  i.created_at AT TIME ZONE 'UTC'
FROM inbox i
JOIN work_streams ws ON ws.status = 'queued' AND ws.pause IS NULL
LEFT JOIN workflow_bindings b ON b.agent_id::text = i.recipient_id
WHERE i.recipient_type = 'agent'
  AND i.delivered_at IS NULL
  AND i.read_at IS NULL
  AND i.metadata->>'source' IS DISTINCT FROM 'integration-output'
  AND i.recipient_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  AND (
    b.work_stream_id = ws.id
    OR (b.agent_id IS NULL
      AND i.metadata->>'workStreamId' = ws.id::text
      AND (ws.assignee_agent_id::text = i.recipient_id OR i.recipient_id::uuid = ANY(coalesce(ws.agent_ids, '{}'))))
  )
ORDER BY i.id
ON CONFLICT DO NOTHING`

const DELIVERY_ARRIVALS = `
INSERT INTO work_stream_arrivals
  (work_stream_id, kind, origin, integration_delivery_id, wants_capacity, arrived_at)
SELECT
  d.work_stream_id,
  'code-host-event',
  'external',
  d.id,
  NOT (e.fact->>'output' = 'pull_request.ci_completed' AND coalesce(e.fact->'data'->>'state', '') = 'success'),
  d.created_at
FROM integration_output_deliveries d
JOIN integration_output_events e ON e.id = d.event_id
JOIN work_streams ws ON ws.id = d.work_stream_id AND ws.status = 'queued' AND ws.pause IS NULL
WHERE d.status IN ('pending', 'queued')
ON CONFLICT DO NOTHING`

export async function backfillParkedStreamArrivals(connection: postgres.ReservedSql): Promise<void> {
  await connection.unsafe(INBOX_ARRIVALS)
  await connection.unsafe(DELIVERY_ARRIVALS)
}
