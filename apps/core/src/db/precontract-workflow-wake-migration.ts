import type postgres from 'postgres'
import {
  holdAcceptedLegacyWake,
  preservePersonalBatchMail,
  resumableLegacyExecutionStatuses,
} from './legacy-automatic-execution-migration'
import { precontractDeliveryPass } from './precontract-delivery-pass'

async function adoptVersionlessDeliveryControl(
  connection: postgres.ReservedSql,
  turn: { id: string; streamIds: string[]; receiptIds: string[]; control: boolean }
) {
  if (!turn.control || turn.streamIds.length !== 1) return false
  const pass = await precontractDeliveryPass(connection, turn.streamIds[0]!)
  if (!pass) return false
  // The old producer did not stamp a version. The actual wait-resolution key
  // and a receipt created on this pass distinguish it from a prior delivery.
  const [adopted] = await connection`
    UPDATE executions e SET flow_context = ${JSON.stringify({ ...pass.scope, scopedControlWake: true })}::text::jsonb
    WHERE e.id = ${turn.id} AND e.flow_context IS NULL AND e.agent_id = ${pass.agentId}
      AND e.started_at >= ${pass.since}::timestamp AND NOT EXISTS (
        SELECT 1 FROM inbox i WHERE i.id = ANY(${turn.receiptIds}::uuid[]) AND NOT EXISTS (
          SELECT 1 FROM work_stream_waits w
          WHERE w.work_stream_id = ${pass.scope.workStreamId} AND w.closed_at >= ${pass.since}::timestamp
            AND w.closed_at <= i.created_at AND (w.flow_attempt_id IS NULL OR w.flow_attempt_id = ${pass.scope.attemptId})
            AND i.idempotency_key = concat('flow-wait:', w.id, ':', ${pass.scope.attemptId}::int)
            AND i.metadata->>'attemptId' = ${String(pass.scope.attemptId)} AND i.metadata->>'delivery' = 'true'
            AND i.metadata->>'deliveryVersion' IS NULL AND i.created_at <= e.started_at
        )
      ) RETURNING e.id`
  return !!adopted
}

/** Carry forward the opening receipt's purpose, never the recipient's latest binding. */
export async function backfillAcceptedWorkflowWakes(connection: postgres.ReservedSql) {
  const disputed = await connection<
    {
      id: string
      messageId: string
      messageIds: string[]
      streamIds: string[]
      receiptIds: string[]
      control: boolean
    }[]
  >`
    WITH accepted AS (
      SELECT e.id, opening.id AS "messageId", receipt.message_ids AS "messageIds", receipt.stream_ids AS "streamIds", receipt.recovery_ids, receipt.receipt_ids, receipt.control, receipt.exact
      FROM executions e
      JOIN LATERAL (
        SELECT m.id, m.content, m.metadata, m.from_person_chat FROM messages m
        WHERE m.agent_id = e.agent_id AND m.role = 'human' AND m.activity_execution_id = e.id::text
        ORDER BY m.created_at, m.enqueue_order, m.id LIMIT 1
      ) opening ON NOT opening.from_person_chat AND opening.metadata->>'source' = 'inbox'
        AND opening.metadata->>'legacyAutomaticWakeHeld' IS DISTINCT FROM 'true'
        AND (opening.content = e.message OR EXISTS (
          SELECT 1 FROM chat_send_receipts s WHERE s.agent_id = e.agent_id AND s.execution_id = e.id
            AND s.message_id = opening.id AND s.state = 'accepted' AND s.disposition = 'turn'
        ))
      JOIN LATERAL (
        SELECT bool_or(m.id = opening.id) AS scoped_opening, array_agg(DISTINCT m.id) AS message_ids,
          array_agg(DISTINCT i.id) AS receipt_ids,
          array_agg(DISTINCT i.id ORDER BY i.id)
          FILTER (WHERE i.metadata->>'recoveryId' IS NOT NULL) AS recovery_ids,
          bool_and(i.metadata->>'source' = 'workflow-wait-resolution' AND i.metadata->>'recoveryId' IS NULL) AS control,
          array_agg(DISTINCT (i.metadata->>'workStreamId')::uuid) AS stream_ids,
          bool_and(coalesce(i.metadata->>'workStreamId' = e.flow_context->>'workStreamId'
            AND i.metadata->>'attemptId' = e.flow_context->>'attemptId'
            AND (i.metadata->>'deliveryVersion' IS NOT DISTINCT FROM e.flow_context->>'deliveryVersion'
              OR (i.metadata->>'source' = 'workflow-wait-resolution' AND i.metadata->>'recoveryId' IS NULL
                AND i.metadata->>'delivery' = 'true' AND i.metadata->>'deliveryVersion' IS NULL
                AND e.flow_context->>'deliveryVersion' IS NOT NULL))
            AND (i.metadata->>'delivery' IS DISTINCT FROM 'true' OR e.flow_context->>'deliveryVersion' IS NOT NULL)
            AND (i.metadata->>'stepId' IS NULL OR i.metadata->>'stepId' = e.flow_context->>'stepId'), false)) AS exact
        FROM messages m CROSS JOIN LATERAL
          jsonb_array_elements_text(CASE WHEN jsonb_typeof(m.metadata->'inboxMessageIds') = 'array'
            THEN m.metadata->'inboxMessageIds' ELSE '[]'::jsonb END) origin(id)
        JOIN inbox i ON i.id = CASE WHEN origin.id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN origin.id::uuid END
        WHERE m.agent_id = e.agent_id AND m.role = 'human' AND m.activity_execution_id = e.id::text
          AND m.metadata->>'source' = 'inbox' AND m.metadata->>'legacyAutomaticWakeHeld' IS DISTINCT FROM 'true'
          AND (m.id = opening.id OR (m.pending AND m.injected_at IS NULL))
          AND i.recipient_type = 'agent' AND i.recipient_id = e.agent_id::text AND i.sender_type = 'system'
          AND i.metadata->>'workStreamId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          AND (i.metadata->>'source' IN ('workflow', 'workflow-wait-resolution', 'work-stream-continuation', 'work-stream-stack') OR (
            i.metadata->>'source' IN ('recovery-retry', 'recovery-decision')
            AND i.metadata->>'recoveryId' IS NOT NULL
          ))
      ) receipt ON receipt.scoped_opening
      WHERE e.status = ANY(${resumableLegacyExecutionStatuses}::execution_status[])
        AND e.flow_context->>'scopedAutomaticWake' IS DISTINCT FROM 'true'
        AND NOT e.started_by_person_chat
    ), marked AS (
      UPDATE executions e SET flow_context = (e.flow_context - 'scopedControlWake') || CASE WHEN accepted.control THEN '{"scopedControlWake":true}'::jsonb
        ELSE '{"scopedAutomaticWake":true}'::jsonb END ||
        CASE WHEN accepted.recovery_ids IS NULL THEN '{}'::jsonb
          ELSE jsonb_build_object('recoveryWakeInboxIds', accepted.recovery_ids) END
      FROM accepted WHERE accepted.exact AND e.id = accepted.id
    )
    SELECT id, "messageId", "messageIds", "streamIds", receipt_ids AS "receiptIds", control FROM accepted WHERE NOT exact`
  // An old mailbox could accept several assignments at once. Do not let
  // one matching receipt lend its authority to a different attempt's text.
  for (const turn of disputed) {
    if (await adoptVersionlessDeliveryControl(connection, turn)) continue
    for (const id of turn.messageIds) await preservePersonalBatchMail(connection, turn.id, id)
    await holdAcceptedLegacyWake(connection, turn.id, turn.messageIds)
    const note = `The accepted workflow inbox batch ${turn.messageId} for execution ${turn.id} has conflicting scope. Inspect the original receipts before deciding how to continue. Unblocking does not replay the held batch.`
    await connection`
      INSERT INTO work_stream_waits (work_stream_id, type, actor, reference_id, message)
      SELECT s.id, 'manual', 'owner', ${turn.messageId}, ${note} FROM work_streams s
      WHERE s.id = ANY(${turn.streamIds}::uuid[]) AND s.status IN ('active', 'queued')
        AND NOT EXISTS (SELECT 1 FROM work_stream_waits w WHERE w.work_stream_id = s.id AND w.reference_id = ${turn.messageId})`
  }
}
