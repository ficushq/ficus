import type postgres from 'postgres'
import type { WorkStreamExecutionContext } from './schema'
import {
  precontractDeliveryControlsMatch,
  precontractDeliveryPass,
  precontractOrdinaryInterventions,
} from './precontract-delivery-pass'
import { currentWorkStreamRouting, type RoutingRun } from '../services/workflows/current-routing'
import {
  continuationImportHeldTargets,
  legacyContinuationOwnerWaitRef,
  planContinuationImport,
  type ExecutionEvidence,
  type OldCycle,
} from './work-stream-continuation-import-plan'

import {
  holdAcceptedLegacyWake,
  preservePersonalBatchMail,
  resumableLegacyExecutionStatuses,
} from './legacy-automatic-execution-migration'

async function reconcileAcceptedDelivery(
  connection: postgres.ReservedSql,
  old: OldCycle,
  exact: boolean,
  adoptedScope?: WorkStreamExecutionContext
) {
  if (!old.deliveryExecutionId || !old.assigneeAgentId) return
  const [delivery] = await connection<{ id: string; messageIds: string[]; exclusive: boolean }[]>`
    SELECT e.id, receipt.ids AS "messageIds", NOT e.started_by_person_chat AND NOT EXISTS (
      SELECT 1 FROM messages other WHERE other.agent_id = e.agent_id AND other.role = 'human'
        AND other.metadata->>'executionId' = e.id::text AND NOT (other.id = ANY(receipt.ids))
    ) AS exclusive
    FROM executions e JOIN LATERAL (
      SELECT array_agg(m.id) AS ids FROM messages m
      LEFT JOIN inbox i ON m.metadata->'inboxMessageIds' = jsonb_build_array(i.id)
      WHERE m.agent_id = e.agent_id AND m.role = 'human' AND m.metadata->>'source' = 'inbox'
        AND m.metadata->>'executionId' = e.id::text
        AND (${old.deliveryMessageId}::uuid IS NULL OR m.id = ${old.deliveryMessageId})
        AND (
          (i.recipient_id = e.agent_id::text AND i.recipient_type = 'agent' AND i.sender_type = 'system'
            AND i.metadata->>'workStreamId' = ${old.workStreamId} AND i.metadata->>'source' = 'work-stream-continuation'
            AND (${old.clientId}::text IS NULL OR i.idempotency_key = ${old.clientId}))
          OR (i.id IS NULL AND m.id = ${old.deliveryMessageId} AND ${old.clientId}::text IS NOT NULL
            AND m.metadata->>'clientId' = ${old.clientId} || ':inbox')
        )
    ) receipt ON receipt.ids IS NOT NULL
    WHERE e.id = ${old.deliveryExecutionId} AND e.agent_id = ${old.assigneeAgentId}
      AND e.status = ANY(${resumableLegacyExecutionStatuses}::execution_status[])
      AND (e.flow_context IS NULL OR e.flow_context->>'workStreamId' = ${old.workStreamId})`
  if (!delivery) return
  if (!exact || (!adoptedScope && !delivery.exclusive)) {
    // The opening is disputed. Do not leave a pending scoped supplement
    // behind to enter a different execution after the opening is suppressed.
    const ordinary = await precontractOrdinaryInterventions(connection, delivery.id, delivery.messageIds[0]!)
    const supplemental = await connection<{ id: string }[]>`
      SELECT m.id FROM messages m WHERE m.agent_id = ${old.assigneeAgentId} AND m.activity_execution_id = ${delivery.id}
        AND m.role = 'human' AND m.pending AND m.metadata->>'source' = 'inbox'
        AND NOT (m.id = ANY(${ordinary.map(({ id }) => id)}::uuid[]))`
    const held = [...new Set([...delivery.messageIds, ...supplemental.map(({ id }) => id)])]
    for (const { id } of supplemental) {
      if (!delivery.messageIds.includes(id)) await preservePersonalBatchMail(connection, delivery.id, id)
    }
    await holdAcceptedLegacyWake(connection, delivery.id, held)
  } else {
    await connection`UPDATE executions SET flow_context = coalesce(flow_context, ${JSON.stringify(adoptedScope ?? null)}::text::jsonb)
        || '{"scopedAutomaticWake":true}'::jsonb
      WHERE id = ${delivery.id} AND (flow_context IS NOT NULL OR ${!!adoptedScope}::boolean)`
  }
}

/** Match the old delivered row, receipt, and opening before reconstructing null scope. */
async function adoptedContinuationScope(connection: postgres.ReservedSql, old: OldCycle) {
  if (
    old.status !== 'delivered' ||
    !old.assigneeAgentId ||
    !old.triggerExecutionId ||
    !old.deliveryExecutionId ||
    !old.deliveryMessageId ||
    !old.clientId
  )
    return null
  const pass = await precontractDeliveryPass(connection, old.workStreamId)
  if (!pass || pass.agentId !== old.assigneeAgentId) return null
  const [accepted] = await connection`
    SELECT e.id FROM executions e
    JOIN messages m ON m.id = ${old.deliveryMessageId} AND m.agent_id = e.agent_id AND m.role = 'human'
      AND m.activity_execution_id = e.id::text AND m.metadata->>'source' = 'inbox'
    JOIN inbox i ON m.metadata->'inboxMessageIds' = jsonb_build_array(i.id)
    JOIN executions trigger ON trigger.id = ${old.triggerExecutionId} AND trigger.agent_id = e.agent_id
    LEFT JOIN executions progress ON progress.id = ${old.progressExecutionId}
    WHERE e.id = ${old.deliveryExecutionId} AND e.agent_id = ${pass.agentId} AND NOT e.started_by_person_chat
      AND e.flow_context IS NULL AND e.status = ANY(${resumableLegacyExecutionStatuses}::execution_status[])
      AND e.started_at >= ${pass.since}::timestamp AND i.created_at >= ${pass.since}::timestamp AND i.created_at <= e.started_at
      AND i.sender_type = 'system' AND i.recipient_type = 'agent' AND i.recipient_id = e.agent_id::text
      AND i.metadata->>'source' = 'work-stream-continuation' AND i.metadata->>'workStreamId' = ${old.workStreamId}
      AND i.metadata->>'generation' = ${String(old.generation)} AND i.metadata->>'attemptId' IS NULL
      AND i.metadata->>'deliveryVersion' IS NULL
      AND i.idempotency_key = ${old.clientId} AND i.metadata->>'clientId' = i.idempotency_key
      AND i.idempotency_key = concat('work-stream-continuation:', ${old.workStreamId}::text, ':', ${old.generation}::int,
        ':', i.metadata->>'kind', ':', i.metadata->>'attempt', ':', trigger.id)
      AND i.metadata->>'kind' IN ('normal', 'transport') AND i.metadata->>'attempt' ~ '^[1-9][0-9]*$'
      AND i.delivered_at IS NOT NULL
      AND trigger.ended_at BETWEEN ${pass.since}::timestamp AND e.started_at
      AND NOT trigger.started_by_person_chat
      AND (${old.progressExecutionId}::uuid IS NULL OR (progress.agent_id = e.agent_id AND progress.ended_at <= e.started_at
        AND (progress.flow_context IS NOT NULL OR (NOT progress.started_by_person_chat AND progress.ended_at >= ${pass.since}::timestamp))))
      AND (m.content = e.message OR EXISTS (SELECT 1 FROM chat_send_receipts r
        WHERE r.agent_id = e.agent_id AND r.execution_id = e.id AND r.message_id = m.id
          AND r.state = 'accepted' AND r.disposition = 'turn'))
      AND m.id = (SELECT opening.id FROM messages opening WHERE opening.agent_id = e.agent_id
        AND opening.role = 'human' AND opening.activity_execution_id = e.id::text
        ORDER BY opening.created_at, opening.enqueue_order, opening.id LIMIT 1)`
  if (!accepted) return null
  const ordinary = await precontractOrdinaryInterventions(connection, old.deliveryExecutionId, old.deliveryMessageId)
  const ordinaryIds = ordinary.map(({ id }) => id)
  const supplements = await connection<{ id: string }[]>`
    SELECT id FROM messages WHERE agent_id = ${pass.agentId} AND activity_execution_id = ${old.deliveryExecutionId}
      AND role = 'human' AND id <> ${old.deliveryMessageId} AND pending AND NOT (id = ANY(${ordinaryIds}::uuid[]))`
  if (
    !(await precontractDeliveryControlsMatch(
      connection,
      pass,
      old.deliveryExecutionId,
      supplements.map(({ id }) => id)
    ))
  )
    return null
  return { ...pass.scope, ...(ordinaryIds.length ? { legacyIndependentInterventionIds: ordinaryIds } : {}) }
}

// Freeze the legacy shape: later runtime edits must not change the data
// transferred by a migration from the one-cycle-per-stream ledger.
const legacyColumns = {
  workStreamId: 'work_stream_id',
  assigneeAgentId: 'assignee_agent_id',
  generation: 'generation',
  cycleStartedAt: 'cycle_started_at',
  progressExecutionId: 'progress_execution_id',
  status: 'status',
  triggerExecutionId: 'trigger_execution_id',
  normalAttemptCount: 'normal_attempt_count',
  transportAttemptCount: 'attempt_count',
  deliveryAttemptCount: 'delivery_attempt_count',
  clientId: 'client_id',
  nextAttemptAt: 'next_attempt_at',
  claimedAt: 'claimed_at',
  claimToken: 'claim_token',
  deliveryPrompt: 'delivery_prompt',
  deliveryMessageId: 'delivery_message_id',
  deliveryExecutionId: 'delivery_execution_id',
  lastDeliveredAt: 'last_delivered_at',
  lastError: 'last_error',
  createdAt: 'created_at',
  updatedAt: 'updated_at',
} satisfies Record<keyof OldCycle, string>

interface LedgerSource {
  id: string
  status: string
  pause: unknown
  activated: boolean | null
  version: number | null
  state: RoutingRun['state'] | null
  attemptAgents: RoutingRun['attemptAgents'] | null
  evidence: ExecutionEvidence[]
  legacy: Record<(typeof legacyColumns)[keyof OldCycle], unknown>
}

/** Run on the reserved migration connection, inside the contract transaction. */
export async function backfillWorkflowContinuationLedger(connection: postgres.ReservedSql): Promise<void> {
  let after: string | null = null
  for (;;) {
    const sources: LedgerSource[] = await connection<LedgerSource[]>`
      SELECT s.id, s.status, s.pause, r.activated, r.version, r.state, r.attempt_agents AS "attemptAgents",
        to_jsonb(c) AS legacy,
        (SELECT coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'agentId', e.agent_id, 'status', e.status,
          'flowContext', e.flow_context)), '[]'::jsonb) FROM executions e
          WHERE e.id IN (c.trigger_execution_id, c.delivery_execution_id, c.progress_execution_id)) AS evidence
      FROM work_stream_continuations c JOIN work_streams s ON s.id = c.work_stream_id
      LEFT JOIN work_stream_flow_runs r ON r.work_stream_id = c.work_stream_id
      WHERE (${after}::uuid IS NULL OR c.work_stream_id > ${after}::uuid)
      ORDER BY c.work_stream_id LIMIT 128`
    if (!sources.length) return
    for (const source of sources) {
      const run =
        source.activated && source.version != null && source.state && source.attemptAgents
          ? { activated: true, version: source.version, state: source.state, attemptAgents: source.attemptAgents }
          : undefined
      // The import only matches identity; every live wake rechecks waits and
      // delivery eligibility independently on the target dispatcher.
      const routing = currentWorkStreamRouting(source, run, [])
      const snapshot = Object.fromEntries(
        Object.entries(legacyColumns).map(([key, name]) => [key, source.legacy[name]])
      )
      // Timestamps are deliberately transferred as raw PostgreSQL strings to
      // retain microseconds. The classifier only inspects receipt identity and
      // whether the timestamps are present, not their JavaScript representation.
      const old = snapshot as unknown as OldCycle
      const original = planContinuationImport(old, routing, source.evidence)
      const scope = original.disposition === 'owner-hold' ? await adoptedContinuationScope(connection, old) : null
      // Use the exact ledger witness only for import. Do not rewrite a past
      // trigger or cutoff execution's durable provenance to make it a wake.
      const matchCompletedPredecessor = (row: ExecutionEvidence) =>
        row.id === old.triggerExecutionId &&
        row.flowContext?.workStreamId === scope?.workStreamId &&
        row.flowContext?.attemptId === scope?.attemptId &&
        row.flowContext?.stepId === scope?.stepId &&
        row.flowContext?.deliveryVersion === undefined
      const plan = scope
        ? planContinuationImport(
            old,
            routing,
            source.evidence.map((row) =>
              !row.flowContext || matchCompletedPredecessor(row) ? { ...row, flowContext: scope } : row
            )
          )
        : original
      await reconcileAcceptedDelivery(connection, old, plan.disposition === 'import', scope ?? undefined)
      if (plan.disposition === 'import') {
        const { assignee_agent_id: _assignee, ...legacy } = source.legacy
        const payload = JSON.stringify({
          ...legacy,
          target_key: plan.row.targetKey,
          normal_attempt_count: plan.row.normalAttemptCount,
        })
        const inserted = await connection`
          INSERT INTO workflow_continuations SELECT (jsonb_populate_record(NULL::workflow_continuations, ${payload}::text::jsonb)).*
          ON CONFLICT DO NOTHING RETURNING work_stream_id`
        if (inserted.length) continue
        const [existing] = await connection<{ same: boolean }[]>`
          SELECT to_jsonb(c) = ${payload}::text::jsonb AS same FROM workflow_continuations c
          WHERE work_stream_id = ${source.id} AND target_key = ${plan.row.targetKey}`
        if (!existing?.same) throw new Error('Continuation migration conflicts with a different target ledger')
      } else {
        const keys = continuationImportHeldTargets(plan, routing)
        const payload = JSON.stringify(snapshot)
        const inserted = await connection`
          INSERT INTO workflow_continuation_import_holds (work_stream_id, reason, blocked_target_keys, snapshot)
          VALUES (${source.id}, ${plan.reason}, ${keys}::text[], ${payload}::text::jsonb)
          ON CONFLICT DO NOTHING RETURNING work_stream_id`
        if (inserted.length) {
          if (source.status !== 'done' && source.status !== 'canceled') {
            const attempts = keys ? [...new Set(keys.map((key) => Number(key.split(':')[1])))] : [null]
            for (const attempt of attempts) {
              const reference = legacyContinuationOwnerWaitRef(source.id, attempt)
              await connection`
                INSERT INTO work_stream_waits (work_stream_id, type, actor, flow_attempt_id, reference_id, resolution_handler, message)
                VALUES (${source.id}, 'manual', 'owner', ${attempt}::int, ${reference}, 'workflow',
                  'The previous continuation budget has no proven owning execution. Its counters and receipts are preserved; a generic unblock cannot replay it.')`
            }
          }
          continue
        }
        const [existing] = await connection<{ same: boolean }[]>`
          SELECT reason = ${plan.reason} AND blocked_target_keys IS NOT DISTINCT FROM ${keys}::text[]
            AND snapshot = ${payload}::text::jsonb AS same
          FROM workflow_continuation_import_holds WHERE work_stream_id = ${source.id}`
        if (!existing?.same) throw new Error('Continuation migration conflicts with a different quarantined ledger')
      }
    }
    after = sources.at(-1)!.id
  }
}
