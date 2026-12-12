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

type DeliveryPass = NonNullable<Awaited<ReturnType<typeof precontractDeliveryPass>>>

/** Validate every receipt in each accepted control row against that row's acceptance. */
export async function precontractDeliveryControlsMatch(
  connection: postgres.ReservedSql,
  pass: DeliveryPass,
  executionId: string,
  messageIds: string[],
  openingMessageId?: string
) {
  if (!messageIds.length) return true
  const [matched] = await connection`
    SELECT count(*) = ${messageIds.length}::int AS exact
    FROM messages m JOIN executions e ON e.id = ${executionId} AND e.agent_id = m.agent_id
      AND e.id::text = m.activity_execution_id
    WHERE m.id = ANY(${messageIds}::uuid[]) AND m.role = 'human' AND NOT m.from_person_chat
      AND m.metadata->>'source' = 'inbox' AND m.metadata->>'legacyAutomaticWakeHeld' IS DISTINCT FROM 'true'
      AND m.created_at >= e.started_at
      AND CASE WHEN jsonb_typeof(m.metadata->'inboxMessageIds') = 'array'
        THEN jsonb_array_length(m.metadata->'inboxMessageIds') > 0 ELSE false END
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(m.metadata->'inboxMessageIds') = 'array'
          THEN m.metadata->'inboxMessageIds' ELSE '[]'::jsonb END) AS origin(id)
        WHERE NOT EXISTS (
          SELECT 1 FROM inbox i JOIN work_stream_waits w ON w.work_stream_id = ${pass.scope.workStreamId}
            AND i.idempotency_key = concat('flow-wait:', w.id, ':', ${pass.scope.attemptId}::int)
          WHERE i.id = CASE WHEN origin.id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN origin.id::uuid END
            AND i.recipient_type = 'agent' AND i.recipient_id = e.agent_id::text AND i.sender_type = 'system'
            AND i.metadata->>'source' = 'workflow-wait-resolution' AND i.metadata->>'recoveryId' IS NULL
            AND i.metadata->>'workStreamId' = ${pass.scope.workStreamId} AND i.metadata->>'attemptId' = ${String(pass.scope.attemptId)}
            AND i.metadata->>'delivery' = 'true' AND i.metadata->>'deliveryVersion' IS NULL
            AND w.closed_at >= ${pass.since}::timestamp AND w.closed_at <= i.created_at
            AND (w.flow_attempt_id IS NULL OR w.flow_attempt_id = ${pass.scope.attemptId})
            AND i.created_at <= m.created_at
            AND (m.id IS DISTINCT FROM ${openingMessageId ?? null}::uuid OR i.created_at <= e.started_at)
        )
      )`
  return matched?.exact === true
}

/** Ordinary intervention evidence is independent of the workflow opening.
 * Direct routes stamp the authenticated person and exact execution even without a client key.
 * Only unkeyed direct chat can lack a receipt; provider and keyed sends still need their own.
 */
export async function precontractOrdinaryInterventions(
  connection: postgres.ReservedSql,
  executionId: string,
  openingMessageId: string
) {
  return connection<{ id: string }[]>`
    SELECT m.id FROM messages m JOIN executions e ON e.id = ${executionId} AND e.agent_id = m.agent_id
      AND e.id::text = m.activity_execution_id
    WHERE m.id <> ${openingMessageId} AND m.role = 'human' AND m.pending
      AND m.created_at >= e.started_at AND m.metadata->>'legacyAutomaticWakeHeld' IS DISTINCT FROM 'true'
      AND (
        (m.from_person_chat AND coalesce(m.metadata->>'source', 'user_chat') = 'user_chat'
          AND NOT (m.metadata ?| ARRAY['inboxMessageIds', 'clientId'])
          AND NOT EXISTS (SELECT 1 FROM chat_send_receipts r WHERE r.agent_id = m.agent_id AND r.message_id = m.id))
        OR EXISTS (
          SELECT 1 FROM chat_send_receipts r WHERE r.agent_id = m.agent_id AND r.execution_id = e.id
            AND r.message_id = m.id AND r.state = 'accepted' AND r.disposition = 'intervention'
            AND r.accepted_at >= m.created_at
            AND (
              (m.from_person_chat AND coalesce(m.metadata->>'source', 'user_chat') = 'user_chat'
                AND NOT (m.metadata ? 'inboxMessageIds') AND r.client_id = m.metadata->>'clientId')
              OR (m.metadata->>'source' = 'inbox' AND NOT m.from_person_chat AND EXISTS (
                SELECT 1 FROM inbox i WHERE m.metadata->'inboxMessageIds' = jsonb_build_array(i.id)
                  AND i.sender_type = 'system' AND i.recipient_type = 'agent' AND i.recipient_id = m.agent_id::text
                  AND i.created_at <= m.created_at AND (
                    (i.metadata->>'source' = 'integration-output' AND i.metadata->>'integrationDeliveryId' IS NOT NULL
                      AND r.client_id = concat('integration-output:', i.metadata->>'integrationDeliveryId', ':', i.id))
                    OR (i.metadata->>'source' = 'integration-notification' AND i.metadata->>'integrationEventId' IS NOT NULL
                      AND r.client_id = concat('github-feedback:', i.metadata->>'integrationEventId', ':', i.id))
                  )
              ))
            )
        )
      )`
}
