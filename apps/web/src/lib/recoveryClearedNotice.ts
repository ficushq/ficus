import { isHttpResponseError } from '@ficus/client-core'

/**
 * Someone pressed Continue or Stop just as the step ended. Ficus has already cleared the hold, or the
 * next attempt takes it over, so its card goes away; this one message, shown outside the card, says why.
 */
export const RECOVERY_CLEARED_TEXT =
  'This step has already ended, so Ficus cleared the hold. There is nothing left to decide.'
export const RECOVERY_TAKEN_OVER_TEXT =
  'This step has already ended, and its next attempt takes the hold over. Nothing was decided. If a decision is still needed, Ficus asks again when that attempt runs.'
let message: string | null = null
const listeners = new Set<() => void>()

function set(next: string | null) {
  message = next
  for (const listener of listeners) listener()
}

/** Shows the explanation when the decision met a hold whose step had already ended. */
export function noticeClearedRecovery(error: unknown): void {
  if (!isHttpResponseError(error, 409)) return
  if (error.code === 'recovery_cleared') set(RECOVERY_CLEARED_TEXT)
  if (error.code === 'recovery_taken_over') set(RECOVERY_TAKEN_OVER_TEXT)
}

export const recoveryClearedNotice = {
  subscribe(listener: () => void) {
    listeners.add(listener)
    return () => void listeners.delete(listener)
  },
  current: () => message,
  dismiss: () => set(null),
}
