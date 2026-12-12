export type WorkStreamWatchdogSchema = {
  streams: boolean
  legacyLedger: boolean
  streamAssignee: boolean
  continuationAssignee: boolean
  targetLedger: boolean
  importHolds: boolean
}

export const WORK_STREAM_WATCHDOG_SHAPE_SQL = `SELECT
  to_regclass('public.work_streams') IS NOT NULL AS streams,
  to_regclass('public.work_stream_continuations') IS NOT NULL AS "legacyLedger",
  to_regclass('public.workflow_continuations') IS NOT NULL AS "targetLedger",
  to_regclass('public.workflow_continuation_import_holds') IS NOT NULL AS "importHolds",
  EXISTS (SELECT 1 FROM pg_attribute WHERE NOT attisdropped AND attname = 'assignee_agent_id'
    AND attrelid = to_regclass('public.work_streams')) AS "streamAssignee",
  EXISTS (SELECT 1 FROM pg_attribute WHERE NOT attisdropped AND attname = 'assignee_agent_id'
    AND attrelid = to_regclass('public.work_stream_continuations')) AS "continuationAssignee"`

export function isContractedWorkStreamSchema(shape: WorkStreamWatchdogSchema | undefined): boolean {
  return (
    !!shape &&
    shape.streams &&
    !shape.streamAssignee &&
    !shape.legacyLedger &&
    !shape.continuationAssignee &&
    shape.targetLedger &&
    shape.importHolds
  )
}

/** The one supported boundary is atomic. Do not guess if only one store was contracted. */
export function workStreamWatchdogMode(shape: WorkStreamWatchdogSchema | undefined): 'legacy' | 'workflow-targets' {
  if (isContractedWorkStreamSchema(shape)) return 'workflow-targets'
  if (shape?.streams && shape.streamAssignee && shape.legacyLedger && shape.continuationAssignee) return 'legacy'
  throw new Error('Cannot start the watchdog on an incomplete work stream assignment schema')
}
