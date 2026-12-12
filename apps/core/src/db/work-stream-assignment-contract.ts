import type postgres from 'postgres'
import { backfillLegacyWorkStreamAssignments } from './legacy-work-stream-assignment-migration'
import { backfillWorkStreamCompatibilityAttribution } from './work-stream-compatibility-attribution'
import { backfillWorkflowContinuationLedger } from './work-stream-continuation-migration'
import { backfillWorkStreamRecovery } from './work-stream-recovery-migration'
import { backfillLegacyWorkStreamSchedules } from './work-stream-schedule-migration'

/** All imports share the ordinary migration transaction with the DDL. Nothing here sends a wake. */
export async function backfillWorkStreamAssignmentContract(connection: postgres.ReservedSql): Promise<void> {
  await backfillWorkStreamCompatibilityAttribution(connection)
  await backfillLegacyWorkStreamAssignments(connection)
  await backfillWorkflowContinuationLedger(connection)
  await backfillWorkStreamRecovery(connection)
  await backfillLegacyWorkStreamSchedules(connection)
}
