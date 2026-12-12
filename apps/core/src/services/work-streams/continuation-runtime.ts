import { CONTINUATION_SWEEP_MS } from './continuation-policy'
import { createPeriodicRunner, type PeriodicRunner } from '../../lib/infra/PeriodicRunner'

let targetRunner: PeriodicRunner | undefined

/** Startup migrations import the legacy ledger before the worker starts this sweep. */
export async function startWorkStreamContinuationRuntime() {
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
  await targetRunner?.stop()
  targetRunner = undefined
}
