import { CONTINUATION_SWEEP_MS } from './continuation-policy'
import { sql } from 'drizzle-orm'
import { db } from '../../db'
import {
  WORK_STREAM_WATCHDOG_SHAPE_SQL,
  workStreamWatchdogMode,
  type WorkStreamWatchdogSchema,
} from '../../db/work-stream-watchdog-schema'
import { createPeriodicRunner, type PeriodicRunner } from '../../lib/infra/PeriodicRunner'

let mode: Promise<ReturnType<typeof workStreamWatchdogMode>> | undefined
let targetRunner: PeriodicRunner | undefined

function loadMode() {
  return (mode ??= db
    .execute<WorkStreamWatchdogSchema>(sql.raw(WORK_STREAM_WATCHDOG_SHAPE_SQL))
    .then(([shape]) => workStreamWatchdogMode(shape)))
}

/** Register only the selected schema's handlers, before startup queue pickup. */
export async function initializeWorkStreamContinuationRuntime() {
  if ((await loadMode()) === 'legacy') {
    const { registerWorkStreamContinuationEventHandlers } = await import('./continuation')
    registerWorkStreamContinuationEventHandlers()
  }
  // Target-ledger recovery has a typed owner/manager decision. Merely starting
  // another execution cannot clear that hold or create a fresh retry budget.
}

export async function startWorkStreamContinuationRuntime() {
  if ((await loadMode()) === 'legacy') return (await import('./continuation')).startWorkStreamContinuationSweep()
  if (targetRunner) return
  const { reconcileWorkflowTargetContinuationsOnce } = await import('./target-continuation')
  if (targetRunner) return
  targetRunner = createPeriodicRunner({
    name: 'work-stream-continuation',
    intervalMs: CONTINUATION_SWEEP_MS,
    runImmediately: true,
    task: () => reconcileWorkflowTargetContinuationsOnce(),
  })
  targetRunner.start()
}

export async function stopWorkStreamContinuationRuntime() {
  if (!mode) return
  if ((await mode) === 'legacy') return (await import('./continuation')).stopWorkStreamContinuationSweep()
  await targetRunner?.stop()
  targetRunner = undefined
}
