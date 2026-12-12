import type postgres from 'postgres'
import { backfillLegacyWorkStreamAssignments } from './legacy-work-stream-assignment-migration'
import { backfillWorkStreamCompatibilityAttribution } from './work-stream-compatibility-attribution'
import { backfillWorkflowContinuationLedger } from './work-stream-continuation-migration'
import { backfillWorkStreamRecovery } from './work-stream-recovery-migration'
import { backfillLegacyWorkStreamSchedules } from './work-stream-schedule-migration'
import { backfillAcceptedWorkflowWakes } from './precontract-workflow-wake-migration'

/** All imports share the ordinary migration transaction with the DDL. Nothing here sends a wake. */
export async function backfillWorkStreamAssignmentContract(connection: postgres.ReservedSql): Promise<void> {
  // Own the same locks the two drops will need before taking any snapshot of
  // legacy work. Give short old transactions time to finish (and let PostgreSQL
  // interrupt ordinary autovacuum). An unresolved lock conflict rolls back
  // the entire ordinary migration without recording the contraction.
  const [setting] = await connection`SELECT current_setting('lock_timeout') AS timeout`
  await connection`SET LOCAL lock_timeout = '3s'`
  await connection`LOCK TABLE work_streams, work_stream_continuations IN ACCESS EXCLUSIVE MODE`
  // EXCLUSIVE conflicts with both writes and SELECT FOR UPDATE. That includes
  // schedule claims, inbox/acceptance receipts, and recovery decisions. Any
  // committed transaction before this cutoff is visible to the import; another
  // transaction cannot write an old lease between copy and DROP. These locks
  // end at commit and are not a startup fence or a change to runtime roles.
  await connection`LOCK TABLE agents, agent_types, work_stream_flow_runs, work_stream_flow_transitions, work_stream_waits,
    work_stream_arrivals, executions, inbox, inbox_attachments, messages, chat_send_receipts,
    execution_admission_reservations, recovery_episodes, recovery_attempts, recovery_decisions,
    schedules, schedule_health_events, workflow_continuations, workflow_continuation_import_holds,
    work_stream_compatibility_attributions IN EXCLUSIVE MODE`
  await connection`SELECT set_config('lock_timeout', ${setting!.timeout}, true)`
  await backfillWorkStreamCompatibilityAttribution(connection)
  await backfillLegacyWorkStreamAssignments(connection)
  await backfillWorkflowContinuationLedger(connection)
  await backfillWorkStreamRecovery(connection)
  await backfillAcceptedWorkflowWakes(connection)
  await backfillLegacyWorkStreamSchedules(connection)
}
