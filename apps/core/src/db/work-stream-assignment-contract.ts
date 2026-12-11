import type postgres from 'postgres'
import { backfillLegacyWorkStreamAssignments } from './legacy-work-stream-assignment-migration'
import { backfillWorkStreamCompatibilityAttribution } from './work-stream-compatibility-attribution'
import { backfillWorkflowContinuationLedger } from './work-stream-continuation-migration'
import { backfillWorkStreamRecovery } from './work-stream-recovery-migration'
import { backfillLegacyWorkStreamSchedules } from './work-stream-schedule-migration'

export const WORK_STREAM_ASSIGNMENT_CONTRACT_MARKER = 'ficus_work_stream_assignment_contract_v1'

/** All imports share the fenced DDL transaction. Nothing here sends a wake. */
export async function backfillWorkStreamAssignmentContract(connection: postgres.ReservedSql): Promise<void> {
  await backfillWorkStreamCompatibilityAttribution(connection)
  await backfillLegacyWorkStreamAssignments(connection)
  // An unavailable worker, incompatible legacy review, or a conflicting
  // prepared flow must not be silently dropped. Unassigned work retains its
  // owner diagnostic and has no legacy agent binding to lose.
  const [unconverted] = await connection<{ count: number }[]>`
    SELECT count(*)::int AS count FROM work_streams s
    WHERE s.status IN ('active', 'queued') AND s.assignee_agent_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM work_stream_flow_runs r WHERE r.work_stream_id = s.id AND r.activated)`
  if (unconverted?.count !== 0)
    throw new Error(
      `Cannot contract work stream assignments: ${unconverted?.count ?? 'unknown'} assigned legacy streams require an explicit workflow decision`
    )
  await backfillWorkflowContinuationLedger(connection)
  await backfillWorkStreamRecovery(connection)
  await backfillLegacyWorkStreamSchedules(connection)
}
