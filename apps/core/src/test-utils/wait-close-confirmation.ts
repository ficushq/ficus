import type { WaitCloseConfirmation } from '../services/push/dismiss'

/**
 * A confirmation for `registerPushDismissTriggers` whose timing the test owns.
 *
 * Production gives the closing transaction a few seconds to commit before it checks. A short delay in
 * a test only guesses at that, and a slow runner loses the guess: the check reads an open wait and
 * nothing is dismissed. Here the check is held until `settled()`, so call that once the closing call
 * has returned or thrown. `lookup` then answers from the settled state.
 */
export function heldWaitCloseConfirmation(lookup: WaitCloseConfirmation['closedWaitIds']) {
  const lookups: Promise<string[]>[] = []
  let release!: () => void
  const released = new Promise<void>((resolve) => (release = resolve))
  let checkStarted!: () => void
  const checked = new Promise<void>((resolve) => (checkStarted = resolve))
  const confirmation: WaitCloseConfirmation = {
    delayMs: 0,
    closedWaitIds(waitIds) {
      const result = released.then(() => lookup(waitIds))
      lookups.push(result)
      checkStarted()
      return result
    },
  }
  return {
    confirmation,
    /**
     * Release the check and wait until the trigger has acted on it. Returns the closed wait ids each
     * check found. The trigger subscribes to a lookup before this does, so its dismissals are queued
     * by the time this resolves. If the trigger never checks, this never resolves and the test times
     * out, so a test that expects no dismissal cannot pass without a check.
     */
    async settled(): Promise<string[][]> {
      release()
      await checked
      return Promise.all(lookups)
    },
  }
}
