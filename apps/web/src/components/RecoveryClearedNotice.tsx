import { useEffect, useSyncExternalStore } from 'react'
import { recoveryClearedNotice } from '../lib/recoveryClearedNotice'
import { CloseIcon } from './icons'

const TIMEOUT_MS = 8000

/** Outlives the card it is about, which disappears as soon as the hold is cleared. */
export function RecoveryClearedNotice() {
  const message = useSyncExternalStore(recoveryClearedNotice.subscribe, recoveryClearedNotice.current)
  useEffect(() => {
    if (!message) return
    const timer = setTimeout(recoveryClearedNotice.dismiss, TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [message])
  return (
    <div role="status" className="pointer-events-none absolute inset-x-3 bottom-3 z-70 flex justify-center">
      {message && (
        <div className="ficus-overlay pointer-events-auto flex max-w-md items-start gap-3 p-3">
          <p className="min-w-0 flex-1 text-sm text-primary">{message}</p>
          <button
            type="button"
            onClick={recoveryClearedNotice.dismiss}
            aria-label="Dismiss"
            className="ficus-button ficus-button-ghost -my-1 -mr-1 shrink-0 p-1.5"
          >
            <CloseIcon className="h-4 w-4" />
          </button>
        </div>
      )}
    </div>
  )
}
