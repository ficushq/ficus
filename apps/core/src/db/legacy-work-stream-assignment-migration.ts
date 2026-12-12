import { createHash, randomUUID } from 'node:crypto'
import { createWorkflowRun, resolveWorkflow } from '@ficus/shared'
import type postgres from 'postgres'
import { getTableColumns } from 'drizzle-orm'
import { agentTypes } from './schema'
import {
  LEGACY_ASSIGNMENT_IMPORT_ACTOR,
  legacyAssignmentOwnerWaitRef,
  planLegacyWorkStreamAssignment,
  type LegacyAssignmentFacts,
} from './legacy-work-stream-assignment'

interface Source extends Pick<LegacyAssignmentFacts, 'stream' | 'actor' | 'existingFlow' | 'cycle' | 'hasReviewWait'> {
  agentSnapshot: Record<string, unknown> | null
}

interface AcceptedExecution {
  id: string
  status: string
  exclusive: boolean
}

async function assignmentReceipts(connection: postgres.ReservedSql, workStreamId: string) {
  // Read two rather than the historical mailbox. Competing assignments cannot
  // be adopted, but their accepted turns must not come back as standalone work.
  return connection<(LegacyAssignmentFacts['receipts'][number] & { executions: AcceptedExecution[] })[]>`
    SELECT i.id, i.recipient_id AS "recipientId", i.recipient_type AS "recipientType", i.sender_type AS "senderType",
      i.subject, to_char(i.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt",
      i.read_at::text AS "readAt", i.delivered_at::text AS "deliveredAt", i.metadata, i.idempotency_key AS "idempotencyKey",
      CASE WHEN a.id IS NOT NULL THEN jsonb_build_object('workStreamId', a.work_stream_id,
        'recipientAgentId', a.recipient_agent_id, 'kind', a.kind, 'origin', a.origin) END AS arrival,
      coalesce(receipt.executions, '[]'::jsonb) AS executions
    FROM inbox i LEFT JOIN work_stream_arrivals a ON a.inbox_message_id = i.id
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('id', accepted.id, 'status', accepted.status, 'exclusive', accepted.exclusive)) AS executions
      FROM (
        SELECT DISTINCT e.id, e.status,
          e.flow_context IS NULL AND NOT EXISTS (
            SELECT 1 FROM messages other WHERE other.role = 'human' AND other.agent_id = e.agent_id
              AND other.metadata->>'executionId' = e.id::text
              AND (other.metadata->>'source' IS DISTINCT FROM 'inbox'
                OR other.metadata->'inboxMessageIds' IS DISTINCT FROM jsonb_build_array(i.id))
          ) AS exclusive
        FROM messages m JOIN executions e ON e.id::text = m.metadata->>'executionId' AND e.agent_id = m.agent_id
        WHERE m.agent_id::text = i.recipient_id AND m.role = 'human' AND m.metadata->>'source' = 'inbox'
          AND m.metadata->'inboxMessageIds' @> jsonb_build_array(i.id)
          AND (e.flow_context IS NULL OR e.flow_context->>'workStreamId' = ${workStreamId})
      ) accepted
    ) receipt ON true
    WHERE i.metadata->>'workStreamId' = ${workStreamId} AND i.metadata->>'event' = 'assigned' AND i.sender_type = 'system'
    ORDER BY i.id LIMIT 2`
}

const liveExecution = (execution: AcceptedExecution) =>
  ['queued', 'running', 'stopping', 'waiting-maintenance', 'waiting-sandbox'].includes(execution.status)

async function holdDisputedExecutions(connection: postgres.ReservedSql, streamId: string) {
  // Use the recorded receipt/message join, not the former assignee's entire
  // queue. Keep the rows and their messages as evidence, but do not let the
  // replacement worker replay them as a new conversation or auto-recovery.
  // The cutoff locks both execution and acceptance stores through commit.
  const stopped = await connection<{ id: string }[]>`
    UPDATE executions e SET status = 'stopped', ended_at = clock_timestamp(), execution_version = execution_version + 1
    WHERE e.status IN ('queued', 'running', 'stopping', 'waiting-maintenance', 'waiting-sandbox')
      AND (e.flow_context IS NULL OR e.flow_context->>'workStreamId' = ${streamId})
      AND EXISTS (
        SELECT 1 FROM messages m JOIN inbox i ON m.metadata->'inboxMessageIds' @> jsonb_build_array(i.id)
        WHERE m.agent_id = e.agent_id AND m.role = 'human' AND m.metadata->>'source' = 'inbox'
          AND m.metadata->>'executionId' = e.id::text AND i.recipient_id = e.agent_id::text
          AND i.recipient_type = 'agent' AND i.sender_type = 'system' AND i.metadata->>'event' = 'assigned'
          AND i.metadata->>'workStreamId' = ${streamId}
      ) RETURNING e.id`
  const ids = stopped.map(({ id }) => id)
  if (!ids.length) return ids
  await connection`UPDATE messages SET pending = false WHERE pending AND role = 'human'
    AND metadata->>'executionId' = ANY(${ids}::text[])`
  await connection`UPDATE execution_admission_reservations SET state = 'released', updated_at = clock_timestamp()
    WHERE execution_id = ANY(${ids}::uuid[]) AND state IN ('queued', 'waiting-maintenance')`
  return ids
}

async function openOwnerDiagnostic(
  connection: postgres.ReservedSql,
  id: string,
  reason: string,
  attempt: number | null,
  formerAssignee: string | null = null,
  heldExecutionIds: readonly string[] = []
) {
  const reference = legacyAssignmentOwnerWaitRef(id)
  const former = formerAssignee ? ` The former assignee was ${formerAssignee}.` : ''
  const held = heldExecutionIds.length
    ? ` Accepted executions retained without replay: ${heldExecutionIds.join(', ')}.`
    : ''
  const message = `The legacy assignment could not be safely routed (${reason}).${former}${held} Inspect any pending execution before revising the workflow or canceling the stream. Clearing this wait cannot replay a disputed receipt.`
  await connection`
    INSERT INTO work_stream_waits (work_stream_id, type, flow_attempt_id, reference_id, resolution_handler, actor, message)
    SELECT ${id}::uuid, 'manual', ${attempt}::int, ${reference}::uuid, 'workflow', 'owner', ${message}::text
    WHERE NOT EXISTS (SELECT 1 FROM work_stream_waits WHERE work_stream_id = ${id} AND reference_id = ${reference})`
}

/** Convert only on the reserved cutoff transaction. No assignment mail or execution starts here. */
export async function backfillLegacyWorkStreamAssignments(connection: postgres.ReservedSql): Promise<void> {
  let after: string | null = null
  for (;;) {
    const rows: Source[] = await connection<Source[]>`
      SELECT jsonb_build_object('id', s.id, 'squadId', s.squad_id, 'status', s.status,
        'assigneeAgentId', s.assignee_agent_id,
        'createdAt', to_char(s.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'updatedAt', to_char(s.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'lastAdmittedAt', s.last_admitted_at,
        'completionMode', coalesce(s.metadata->'completion'->>'mode', 'reviewed-merge')) AS stream,
      CASE WHEN a.id IS NOT NULL THEN jsonb_build_object('id', a.id, 'squadId', a.squad_id,
        'agentTypeId', a.agent_type_id, 'available', a.status <> 'terminated' AND a.terminated_at IS NULL
          AND a.pending_dormancy_at IS NULL AND t.disabled IS FALSE) END AS actor,
      CASE WHEN r.activated THEN 'active' WHEN r.work_stream_id IS NOT NULL THEN 'prepared' ELSE 'absent' END AS "existingFlow",
      CASE WHEN c.work_stream_id IS NOT NULL THEN jsonb_build_object('generation', c.generation,
        'assigneeAgentId', c.assignee_agent_id, 'cycleStartedAt', to_char(c.cycle_started_at, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) END AS cycle,
      EXISTS (SELECT 1 FROM work_stream_waits w WHERE w.work_stream_id = s.id AND w.type = 'review' AND w.closed_at IS NULL) AS "hasReviewWait",
      to_jsonb(t) AS "agentSnapshot"
      FROM work_streams s LEFT JOIN work_stream_flow_runs r ON r.work_stream_id = s.id
      LEFT JOIN agents a ON a.id = s.assignee_agent_id LEFT JOIN agent_types t ON t.id = a.agent_type_id
      LEFT JOIN work_stream_continuations c ON c.work_stream_id = s.id
      WHERE (${after}::uuid IS NULL OR s.id > ${after}::uuid) AND s.status IN ('active', 'queued')
        AND r.activated IS DISTINCT FROM true ORDER BY s.id LIMIT 128`
    if (!rows.length) return
    for (const row of rows) {
      const id = row.stream.id
      const receipts = await assignmentReceipts(connection, id)
      const plan = planLegacyWorkStreamAssignment({
        ...row,
        receipts,
        acceptedReceiptIds: receipts.filter((item) => item.executions.length > 0).map((item) => item.id),
      })
      if (plan.disposition === 'preserve') continue
      if (plan.disposition === 'owner-hold') {
        await openOwnerDiagnostic(
          connection,
          id,
          plan.reason,
          null,
          row.stream.assigneeAgentId,
          await holdDisputedExecutions(connection, id)
        )
        continue
      }
      const state = createWorkflowRun(plan.definition)
      const entry = state.attempts[0]!
      const acceptedId = plan.assignment.disposition === 'accepted' ? plan.assignment.inboxId : undefined
      const accepted = acceptedId ? (receipts.find((receipt) => receipt.id === acceptedId)?.executions ?? []) : []
      const exact = accepted.length === 1 && accepted[0]?.exclusive ? accepted[0] : undefined
      const assignment =
        plan.assignment.disposition === 'accepted' && !exact ? { disposition: 'owner-hold' as const } : plan.assignment
      entry.legacyAssignment = assignment
      const source = resolveWorkflow({ kind: 'inline', definition: plan.definition })
      const worker = Object.fromEntries(
        Object.entries(getTableColumns(agentTypes)).map(([property, column]) => [
          property,
          row.agentSnapshot?.[column.name],
        ])
      )

      const request = randomUUID()
      const hash = createHash('sha256').update(`${LEGACY_ASSIGNMENT_IMPORT_ACTOR}:${id}`).digest('hex')
      await connection`
        INSERT INTO work_stream_flow_runs (work_stream_id, activated, attempt_agents, participant_snapshots, create_request_id,
          create_request_hash, source, state, version, created_by)
        VALUES (${id}, true, ${JSON.stringify({ [entry.id]: row.actor!.id })}::text::jsonb, ${JSON.stringify({ worker })}::text::jsonb, ${request},
          ${hash}, ${JSON.stringify(source)}::text::jsonb, ${JSON.stringify(state)}::text::jsonb, ${state.version}, ${LEGACY_ASSIGNMENT_IMPORT_ACTOR})`
      if (assignment.disposition === 'owner-hold') {
        await openOwnerDiagnostic(
          connection,
          id,
          'ambiguous receipt',
          entry.id,
          null,
          await holdDisputedExecutions(connection, id)
        )
      } else if (exact && liveExecution(exact)) {
        const context = { workStreamId: id, attemptId: entry.id, stepId: entry.stepId, borrowedLegacyAssignment: true }
        await connection`UPDATE executions SET flow_context = ${JSON.stringify(context)}::text::jsonb
          WHERE id = ${exact.id} AND agent_id = ${row.actor!.id} AND flow_context IS NULL`
      }
    }
    after = rows.at(-1)!.stream.id
  }
}
