import type { WorkStreamRouting } from '@ficus/shared'
import type postgres from 'postgres'
import type { WorkStreamExecutionContext } from './schema'
import {
  currentWorkStreamRouting,
  workStreamTargetForExecution,
  workflowContinuationKey,
  type RoutingRun,
} from '../services/workflows/current-routing'
import { recoverySummary, type RecoveryState } from '../services/recovery/policy'

import {
  holdAcceptedLegacyWake,
  preservePersonalBatchMail,
  resumableLegacyExecutionStatuses,
} from './legacy-automatic-execution-migration'

async function holdAcceptedRecoveryReceipts(connection: postgres.ReservedSql, record: RecoveryOrigin & { id: string }) {
  // The failed execution is not necessarily the accepted retry turn. Bind the
  // recorded system receipt to the human inbox batch and its exact execution.
  const accepted = await connection<{ id: string; messageIds: string[] }[]>`
    SELECT e.id, array_agg(DISTINCT m.id) AS "messageIds"
    FROM inbox i JOIN messages m ON m.metadata->'inboxMessageIds' @> jsonb_build_array(i.id)
    JOIN executions e ON e.id::text = m.activity_execution_id AND e.agent_id = m.agent_id
    WHERE i.sender_type = 'system' AND i.recipient_type = 'agent' AND i.recipient_id = ${record.agentId}
      AND i.metadata->>'recoveryId' = ${record.id} AND i.metadata->>'workStreamId' = ${record.workStreamId}
      AND ((i.metadata->>'source' IN ('recovery-retry', 'workflow-wait-resolution')
        AND i.metadata->>'retryVersion' ~ '^[0-9]+$'
        AND i.idempotency_key = 'recovery-startup:' || ${record.id} || ':' || (i.metadata->>'retryVersion'))
        OR (i.metadata->>'source' IN ('recovery-decision', 'workflow-wait-resolution')
          AND i.metadata->>'decisionVersion' ~ '^[0-9]+$'
          AND i.idempotency_key = 'recovery-continued:' || ${record.id} || ':' || (i.metadata->>'decisionVersion')))
      AND e.agent_id = ${record.agentId} AND m.role = 'human' AND m.metadata->>'source' = 'inbox'
      AND e.status = ANY(${resumableLegacyExecutionStatuses}::execution_status[])
    GROUP BY e.id`
  for (const turn of accepted) {
    for (const id of turn.messageIds) await preservePersonalBatchMail(connection, turn.id, id)
    await holdAcceptedLegacyWake(connection, turn.id, turn.messageIds, { preservePersonTurn: false })
  }
}

interface RecoveryOrigin {
  workStreamId: string
  agentId: string
  flowAttemptId: number | null
  executionId: string | null
  version: number
  state: RecoveryState
}

export function importedRecoveryTargetKey(
  episode: RecoveryOrigin & { operationKey: string },
  routing: WorkStreamRouting | null,
  execution: { agentId: string; context: WorkStreamExecutionContext | null } | null
): string | undefined {
  if (
    episode.operationKey !== `continuation:${episode.workStreamId}` ||
    episode.state.legacyImportUnbound ||
    !episode.executionId ||
    episode.flowAttemptId == null ||
    execution?.agentId !== episode.agentId ||
    execution.context?.attemptId !== episode.flowAttemptId
  )
    return undefined
  const target = workStreamTargetForExecution(routing, episode.workStreamId, episode.agentId, execution.context)
  return target ? workflowContinuationKey(target) : undefined
}

export function planWorkStreamRecoveryImport(
  episode: RecoveryOrigin,
  routing: WorkStreamRouting | null,
  execution: { agentId: string; context: WorkStreamExecutionContext | null } | null
) {
  if (['resolved', 'stopped'].includes(episode.state.state) || episode.state.legacyImportUnbound) return null
  if (
    episode.executionId &&
    episode.flowAttemptId != null &&
    execution?.agentId === episode.agentId &&
    episode.flowAttemptId === execution.context?.attemptId &&
    workStreamTargetForExecution(routing, episode.workStreamId, episode.agentId, execution.context)
  )
    return null
  return {
    state: {
      ...episode.state,
      state: 'waiting-owner' as const,
      ownerEscalated: true,
      ownerFallback: true,
      nextRetryAt: null,
      legacyImportUnbound: true,
    },
    version: episode.version + 1,
  }
}

/** Preserve IDs, attempt history and counters; invalidate only the unproven permission to retry. */
export async function backfillWorkStreamRecovery(connection: postgres.ReservedSql): Promise<void> {
  type Row = RecoveryOrigin & {
    id: string
    status: string
    pause: unknown
    waitId: string | null
    operationKey: string
    run: RoutingRun | null
    execution: { agentId: string; context: WorkStreamExecutionContext | null } | null
  }
  let after: string | null = null
  for (;;) {
    const records: Row[] = await connection<Row[]>`
      SELECT r.id, r.agent_id AS "agentId", r.work_stream_id AS "workStreamId", r.flow_attempt_id AS "flowAttemptId",
        r.execution_id AS "executionId", r.wait_id AS "waitId", r.operation_key AS "operationKey", r.version, r.state, s.status, s.pause,
        CASE WHEN f.activated THEN jsonb_build_object('activated', f.activated, 'state', f.state,
          'version', f.version, 'attemptAgents', f.attempt_agents) END AS run,
        CASE WHEN e.id IS NOT NULL THEN jsonb_build_object('agentId', e.agent_id, 'context', e.flow_context) END AS execution
      FROM recovery_episodes r JOIN work_streams s ON s.id = r.work_stream_id
      LEFT JOIN work_stream_flow_runs f ON f.work_stream_id = s.id LEFT JOIN executions e ON e.id = r.execution_id
      WHERE (${after}::uuid IS NULL OR r.id > ${after}::uuid) AND s.status IN ('active', 'queued')
        AND (r.state->>'state' NOT IN ('resolved', 'stopped') OR r.operation_key = 'continuation:' || r.work_stream_id::text)
      ORDER BY r.id LIMIT 128`
    if (!records.length) return
    for (const record of records) {
      const routing = currentWorkStreamRouting(
        { id: record.workStreamId, status: record.status, pause: record.pause },
        record.run ?? undefined,
        []
      )
      const update = planWorkStreamRecoveryImport(record, routing, record.execution)
      if (!update) {
        if (record.state.legacyImportUnbound) await holdAcceptedRecoveryReceipts(connection, record)
        const target = importedRecoveryTargetKey(record, routing, record.execution)
        if (target && target !== record.state.importedContinuationTargetKey) {
          const [cycle] = await connection`SELECT status FROM workflow_continuations
            WHERE work_stream_id = ${record.workStreamId} AND target_key = ${target}`
          if (cycle)
            await connection`UPDATE recovery_episodes SET state = state ||
            jsonb_build_object('importedContinuationTargetKey', ${target}::text) WHERE id = ${record.id}`
        }
        continue
      }
      await holdAcceptedRecoveryReceipts(connection, record)
      const state = JSON.stringify(update.state)
      const structured = JSON.stringify({
        request: { schemaVersion: 1, kind: 'continue', recoveryId: record.id, expectedRecoveryVersion: update.version },
        summary: recoverySummary(update.state),
        version: update.version,
      })
      const [kept] = record.waitId
        ? await connection<{ id: string }[]>`
        UPDATE work_stream_waits SET actor = 'owner', structured = ${structured}::text::jsonb
        WHERE id = ${record.waitId} AND work_stream_id = ${record.workStreamId} AND closed_at IS NULL
          AND structured->'request'->>'recoveryId' = ${record.id} RETURNING id`
        : []
      const [created] = kept
        ? []
        : await connection<{ id: string }[]>`
        INSERT INTO work_stream_waits (work_stream_id, type, actor, structured, created_by_agent_id)
        VALUES (${record.workStreamId}, 'manual', 'owner', ${structured}::text::jsonb, ${record.agentId}) RETURNING id`
      await connection`UPDATE recovery_episodes SET state = ${state}::text::jsonb, version = ${update.version},
        wait_id = ${kept?.id ?? created!.id}, updated_at = now() WHERE id = ${record.id}`
    }
    after = records.at(-1)!.id
  }
}
