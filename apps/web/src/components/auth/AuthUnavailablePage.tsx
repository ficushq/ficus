import { FicusLogo } from '../FicusLogo'
import { desktopInstance } from '../../lib/desktop'
import { describeAuthStatusError, type AuthStatusError } from '../../lib/authStatusFetch'

/**
 * Shown while the server's sign-in mode is unknown because GET /auth/status failed.
 * Deliberately offers no sign-in method: guessing one (a password field on a passkey
 * instance) reads as "setup or credentials changed" and hides the outage.
 */
export function AuthUnavailablePage({
  error,
  retrying,
  onRetry,
}: {
  error: AuthStatusError
  retrying: boolean
  onRetry: () => void
}) {
  const instance = desktopInstance()
  return (
    <div className="h-full flex items-center justify-center bg-page px-4">
      <div className="ficus-section w-full max-w-sm p-6" data-testid="auth-unavailable">
        <div className="flex flex-col items-center gap-3 mb-4 text-center">
          <FicusLogo className="w-10 h-10" decorative />
          <h1 className="text-xl font-semibold text-primary">Can't reach Ficus</h1>
          {instance && (
            <p className="max-w-full truncate rounded-full border border-panel-border bg-surface-secondary px-3 py-1 text-sm text-secondary">
              {instance.name}
            </p>
          )}
        </div>
        <p role="alert" className="text-sm text-secondary text-center break-words">
          {describeAuthStatusError(error)}
        </p>
        <p className="text-sm text-secondary text-center mt-2">
          Sign-in will be available again once the server responds.
        </p>
        <button
          type="button"
          onClick={onRetry}
          disabled={retrying}
          className="ficus-button ficus-button-primary w-full mt-4 px-4 py-2 rounded-md font-medium text-sm disabled:opacity-50"
        >
          {retrying ? 'Retrying…' : 'Retry'}
        </button>
      </div>
    </div>
  )
}
