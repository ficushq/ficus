/** A command timed out waiting for the box's lock, before it changed anything. */
export const BOX_LOCK_TIMEOUT_EXIT_CODE = 73

/** Transient contention, not a failed operation. Keep the holder diagnostic. */
export class BoxLockTimeoutError extends Error {
  constructor(
    readonly sandboxId: string,
    readonly machineName: string,
    readonly diagnostics: string,
    /** What waited for the lock. */
    operation = 'box provisioning'
  ) {
    super(
      `${operation} for ${sandboxId} on machine ${machineName} timed out waiting for its lock: ${diagnostics.trim()}`
    )
    this.name = 'BoxLockTimeoutError'
  }
}
