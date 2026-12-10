/**
 * Fixed cleanup job reasons that decide whether the owner hears about a hold. The store,
 * reconciler and delivery check write these, and classifyCleanupHold reads them, so a
 * rewording cannot silently move a reason between notice kinds. Pure: no imports.
 */
export const CLEANUP_REASON = {
  liveDependent: 'Another live work stream depends on this worktree; cleanup will retry',
  dependentFlows: 'Dependent flow attempts have not settled; cleanup will retry',
  associatedExecutions: 'Associated executions have not settled; cleanup will retry',
  removalClaimed: 'Removal claimed; this worktree cannot be reused until terminal proof',
  attachmentIdentities: 'Registered attachment identities are unresolved or changed; cleanup will retry',
  evidenceIdentity: 'Attached evidence identity is unresolved or changed; cleanup will retry',
  verificationUnavailable:
    'Delivery or runtime verification is unavailable. No removal was dispatched; cleanup will retry.',
  noTerminalReceipt:
    'Removal has no proven terminal receipt. The same worktree remains fenced; cleanup will retry non-destructive reconciliation only.',
} as const

// Preserve the legacy error + operation fence for older API/worker processes.
// This stable reason prefix is also the durable automatic-scheduling stop marker.
export const RECOVERY_STOPPED = 'Automatic reconciliation stopped: '

const DELIVERY_NOT_PROVEN = 'Delivery is not proven: '
/** The job reason for a delivery refusal (WorktreeDeliveryUnprovenError). */
export function deliveryNotProven(refusal: string): string {
  return `${DELIVERY_NOT_PROVEN}${refusal}. No removal was dispatched; cleanup will retry.`
}
export function isDeliveryNotProven(reason: string): boolean {
  return reason.startsWith(DELIVERY_NOT_PROVEN)
}

/** The one delivery refusal that clears by itself: the code host could not answer
 * (no usable credential, rate limit, network or 5xx). Every other refusal is a fact
 * about the delivery or the repository that a retry does not change. */
export function codeHostDidNotAnswer(what: string, code: string): string {
  return `${what} ${CODE_HOST_DID_NOT_ANSWER} (${code})`
}
export const CODE_HOST_DID_NOT_ANSWER = 'could not be read: the code host did not answer'
