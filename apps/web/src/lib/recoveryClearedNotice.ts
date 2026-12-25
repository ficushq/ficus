import { isHttpResponseError } from '@ficus/client-core'

/**
 * Someone pressed Continue or Stop just as the step ended. Ficus has already cleared the hold, so its
 * card goes away; this one message, shown outside the card, says why.
 */
export const RECOVERY_CLEARED_TEXT =
  'This step has already ended, so Ficus cleared the hold. There is nothing left to decide.'
let message: string | null = null
const listeners = new Set<() => void>()

function set(next: string | null) {
  message = next
  for (const listener of listeners) listener()
}

/** Shows the explanation when the decision met a hold that Ficus had already cleared. */
export function noticeClearedRecovery(error: unknown): void {
  if (isHttpResponseError(error, 409) && error.code === 'recovery_cleared') set(RECOVERY_CLEARED_TEXT)
}

export const recoveryClearedNotice = {
  subscribe(listener: () => void) {
    listeners.add(listener)
    return () => void listeners.delete(listener)
  },
  current: () => message,
  dismiss: () => set(null),
}
