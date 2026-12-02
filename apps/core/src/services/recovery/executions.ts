import type { ExecutionFailure } from '../execution/failure-classification'
import { routeFailure } from '../execution/failure-routing'

export const EXECUTION_RECOVERY_OPERATION = 'execution:run'

/** Preserve provider, admission, provisioning-follower and deliberate stop policies.
 * Known request validation is an explained immediate hold handled separately by
 * Execution.fail, not an unexplained provider outage or a retryable failure. */
export function isUnexplainedExecutionFailure(error: string, failure?: ExecutionFailure, cause?: unknown): boolean {
  if (routeFailure(error, undefined, cause).disposition.status === 'waiting-input') return false
  if (!failure) return true
  if (failure.failureClass === 'provider_model' || failure.failureClass === 'provider_transport') return false
  if (failure.failureClass === 'platform_pre_tool_refusal')
    return platformRefusalIsRecoveryCounted(failure.failureReason)
  return ['internal', 'setup_unclassified', 'settlement'].includes(failure.failureReason)
}

/**
 * A pre-tool platform refusal inside a setup effect phase (`phase_<phase>`,
 * for example sandbox-ensure) is counted by execution recovery: it wakes one
 * bounded retry of the retained startup request while the recovery budget
 * allows, and opens a visible recovery hold once the budget is spent. Other
 * refusals (admission fence, capacity reservation) are not counted here.
 */
export function platformRefusalIsRecoveryCounted(failureReason: string | null | undefined): boolean {
  return !!failureReason?.startsWith('phase_')
}
