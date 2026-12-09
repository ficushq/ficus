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

/*
 * Driven from parked streams, never from inbox: each crew agent of a parked, unpaused stream is one
 * lookup on idx_inbox_delivery_pending (recipient_type, recipient_id, read_at, delivered_at), so the
 * cost is the number of parked crew agents times their undelivered mail, not the size of inbox. The
 * migration transaction holds the locks its foreign keys take on inbox and integration_output_deliveries
 * while this runs; on an instance with tens of parked streams it is a few milliseconds.
 */
const INBOX_ARRIVALS = `
WITH parked AS (
  SELECT id, assignee_agent_id, agent_ids FROM work_streams WHERE status = 'queued' AND pause IS NULL
),
crew AS (
  -- An agent bound by a flow belongs to its stream; otherwise to a stream whose crew lists it.
  SELECT b.agent_id, p.id AS work_stream_id, true AS bound
  FROM parked p JOIN workflow_bindings b ON b.work_stream_id = p.id
  UNION
  SELECT member, p.id, false
  FROM parked p, unnest(array_append(coalesce(p.agent_ids, '{}'), p.assignee_agent_id)) AS member
  WHERE member IS NOT NULL AND NOT EXISTS (SELECT 1 FROM workflow_bindings b WHERE b.agent_id = member)
)
INSERT INTO work_stream_arrivals
  (work_stream_id, kind, origin, inbox_message_id, recipient_agent_id, attempt_id, question_id, wants_capacity, arrived_at)
SELECT DISTINCT ON (i.id)
  c.work_stream_id,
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
  c.agent_id,
  CASE WHEN jsonb_typeof(i.metadata->'attemptId') = 'number'
    AND (i.metadata->>'attemptId') ~ '^[1-9][0-9]{0,8}$' THEN (i.metadata->>'attemptId')::int END,
  CASE WHEN i.metadata->>'questionId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN (i.metadata->>'questionId')::uuid END,
  true,
  i.created_at AT TIME ZONE 'UTC'
FROM crew c
JOIN inbox i ON i.recipient_type = 'agent' AND i.recipient_id = c.agent_id::text
  AND i.read_at IS NULL AND i.delivered_at IS NULL
WHERE i.metadata->>'source' IS DISTINCT FROM 'integration-output'
  AND (c.bound OR i.metadata->>'workStreamId' = c.work_stream_id::text)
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
