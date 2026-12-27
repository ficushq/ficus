import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router'
import type { AuthStatus, AuthValidation } from '../api/auth'
import { apiUrl, authFetch, clearStoredToken, getApiHost } from '../api/client'
import { CSRF_HEADER } from '@ficus/shared/http-headers'
import { takeFirstAdminDestination } from '../lib/firstAdminContinuation'
import { fetchAuthStatus, type AuthStatusError } from '../lib/authStatusFetch'

interface AuthContextValue {
  /** Changes at every explicit session boundary, even when already signed in. */
  sessionVersion: number
  /** null = still loading, true = auth required, false = auth disabled */
  authRequired: boolean | null
  isAuthenticated: boolean
  /**
   * True while the instance has no users at all — i.e. no admin exists and the app
   * shell is unusable. This wins over `isAuthenticated`: the bootstrap instance
   * password is a valid identity, so without this flag a page refresh during
   * first-run setup lands the visitor in an adminless shell instead of the funnel.
   */
  needsFirstAdminSetup: boolean
  authStatus: AuthStatus | null
  /**
   * Why the last GET /auth/status gave no usable answer, while the sign-in mode is
   * still unknown (`authStatus` is null). The app shows a connection error with a
   * Retry action instead of guessing a sign-in method. Null once a status is known.
   */
  authStatusError: AuthStatusError | null
  /** True while the initial status check (or a Retry of it) is in flight. */
  authStatusLoading: boolean
  /**
   * Re-run the initial status and session check after `authStatusError`. Keeps the
   * current address, so a pending invite, setup link or sign-in resumes once the
   * server answers.
   */
  retryAuthStatus: () => Promise<void>
  /** What GET /auth/validate said about the current credential; null until known. */
  session: AuthValidation | null
  /**
   * Signed in with the bootstrap instance password while an account is waiting to
   * become the first admin with a passkey — a first-admin registration whose
   * passkey step never finished, or an admin whose passkeys were lost. That
   * session belongs to nobody, so the app shows the finish-setup screen instead
   * of the shell until a passkey turns it into a real account session.
   */
  needsAdminCompletion: boolean
  /**
   * Re-read the auth status and the current session cookie, adopting the cookie
   * when it is valid (e.g. after the server reports unfinished admin setup).
   */
  refreshSession: () => Promise<void>
  login: (password: string) => Promise<void>
  /**
   * For passkey flow — marks user as authenticated after the passkey component
   * stores the token. `isFirstRegistration` navigates to `/onboarding` once —
   * set ONLY by the bootstrap PasskeyRegister success path (LoginPage.tsx's
   * first-admin funnel). Ordinary logins and the invite/self-register flow
   * omit it, so they never redirect (design §3's "subsequent logins/refreshes
   * do NOT force-redirect").
   */
  loginWithToken: (isFirstRegistration?: boolean) => Promise<void>
  logout: () => Promise<void>
  /** Why the page was signed out without being asked to, for the sign-in screen; null otherwise. */
  signedOutReason: string | null
  /** The server said the session ended: confirm it, and sign out with that reason if it did. */
  checkSession: (reason: string) => Promise<void>
}

const AuthContext = createContext<AuthContextValue | null>(null)

// eslint-disable-next-line react-refresh/only-export-components
export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within AuthProvider')
  return ctx
}

/** The auth context when rendered inside AuthProvider, otherwise null (for components also used standalone). */
// eslint-disable-next-line react-refresh/only-export-components
export function useOptionalAuth(): AuthContextValue | null {
  return useContext(AuthContext)
}

/** Whether a self-service, owner-scoped query (gated on auth availability,
 * not RBAC — e.g. /api/theme-presets, /api/user-preferences) should run: a
 * genuinely authenticated user, OR an auth-disabled instance, where there is
 * no login wall to wait behind at all and every request resolves to the same
 * implicit owner. `authRequired === null` (still bootstrapping) is treated
 * as not-yet-enabled, same as "not authenticated" — never optimistically
 * fetch before auth state is actually known. Every caller of such a query
 * MUST use this (not its own inline boolean expression) so they can never
 * drift out of sync with each other. */
// eslint-disable-next-line react-refresh/only-export-components
export function selfServiceQueryEnabled(auth: AuthContextValue | null): boolean {
  if (auth?.authRequired === false) return true
  // Bootstrap credentials authenticate the instance operator, not a person.
  // Person-scoped requests return 401 and would wrongly trigger global logout
  // while the operator is completing first-admin setup.
  return (
    auth?.authRequired === true &&
    auth.isAuthenticated &&
    auth.session?.identityType !== 'legacy' &&
    !auth.needsFirstAdminSetup &&
    !auth.needsAdminCompletion
  )
}

/**
 * How long the 401 interceptor waits for GET /auth/validate. Every request that got
 * a 401 is held until the check answers, so a hung check must not hang them all; a
 * timeout is treated like a network error and keeps the session.
 */
export const SESSION_CHECK_TIMEOUT_MS = 5_000

const SESSION_ENDED_MESSAGE = 'Your session ended. Sign in again.'

export function AuthProvider({
  children,
  sessionCheckTimeoutMs = SESSION_CHECK_TIMEOUT_MS,
}: {
  children: ReactNode
  /** Overrides {@link SESSION_CHECK_TIMEOUT_MS}; tests use a short one. */
  sessionCheckTimeoutMs?: number
}) {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const [sessionVersion, setSessionVersion] = useState(0)
  const [authRequired, setAuthRequired] = useState<boolean | null>(null)
  const [isAuthenticated, setIsAuthenticated] = useState(false)
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null)
  const [session, setSession] = useState<AuthValidation | null>(null)
  const [authStatusError, setAuthStatusError] = useState<AuthStatusError | null>(null)
  const [authStatusLoading, setAuthStatusLoading] = useState(true)
  // Only the latest status check may apply its result (a Retry can overlap a slow first attempt).
  const loadSeqRef = useRef(0)

  const [signedOutReason, setSignedOutReason] = useState<string | null>(null)

  const forceLogout = useCallback(
    (reason: string = SESSION_ENDED_MESSAGE) => {
      setSignedOutReason(reason)
      setSessionVersion((v) => v + 1)
      clearStoredToken()
      // Drop all cached query data so the next user can't read the prior user's
      // cached permissions / users / roles on a shared device.
      queryClient.clear()
      setSession(null)
      setIsAuthenticated(false)
      setAuthRequired(true)
    },
    [queryClient]
  )

  /** Re-reads /auth/status. Returns false when the refresh failed (prior status kept). */
  const refreshAuthStatus = useCallback(async () => {
    const result = await fetchAuthStatus(apiUrl('/auth/status'))
    if (!result.ok) return false
    setAuthStatus(result.status)
    return true
  }, [])

  /** Validates the current cookie. Returns the session, or null when it is not valid. */
  const readSession = useCallback(async (): Promise<AuthValidation | null> => {
    const res = await authFetch('/auth/validate')
    if (!res.ok) return null
    try {
      return (await res.json()) as AuthValidation
    } catch {
      // A server that answers without a body still validated the credential.
      return { valid: true }
    }
  }, [])

  const checkSession = useCallback(
    async (reason: string) => {
      try {
        const res = await authFetch('/auth/validate')
        // The interceptor below has signed out already; this gives the server's own reason.
        if (res.status === 401 || res.status === 403) forceLogout(reason || undefined)
      } catch {
        // Unknown (offline): keep the session; the next request asks again.
      }
    },
    [forceLogout]
  )

  const refreshSession = useCallback(async () => {
    await refreshAuthStatus()
    try {
      const next = await readSession()
      if (!next) return
      setSession(next)
      // The first-admin funnel signs in with the instance password without flipping
      // global auth (LoginPage.tsx); once asked, adopt the cookie it set.
      setIsAuthenticated(true)
    } catch {
      // Keep the prior session: a failed refresh must not sign anyone out.
    }
  }, [readSession, refreshAuthStatus])

  /**
   * The initial status + session check, also run by Retry. Until /auth/status gives a
   * valid answer the mode is unknown: stay signed out with `authStatus` null and record
   * why, so the app shows a connection error rather than a guessed sign-in method.
   */
  const loadAuth = useCallback(async () => {
    const seq = ++loadSeqRef.current
    const current = () => seq === loadSeqRef.current
    try {
      const result = await fetchAuthStatus(apiUrl('/auth/status'))
      if (!current()) return
      if (!result.ok) {
        // Fail closed: no authenticated shell or cached data while the mode is unknown.
        setAuthStatus(null)
        setAuthStatusError(result.error)
        setSession(null)
        setIsAuthenticated(false)
        setAuthRequired(true)
        return
      }
      const status = result.status
      setAuthStatusError(null)
      setAuthStatus(status)

      if (!status.authEnabled) {
        setAuthRequired(false)
        setIsAuthenticated(true)
        return
      }

      setAuthRequired(true)

      // Purge any pre-cookie token left in localStorage (auth is now an HttpOnly
      // cookie sent automatically with credentials), then validate via the cookie.
      clearStoredToken()
      let validated: AuthValidation | null = null
      try {
        validated = await readSession()
      } catch {
        // The mode is known; an unreachable /auth/validate just means signed out.
      }
      if (!current()) return
      setSession(validated)
      setIsAuthenticated(!!validated)
    } finally {
      if (current()) setAuthStatusLoading(false)
    }
  }, [readSession])

  useEffect(() => {
    void loadAuth()
  }, [loadAuth])

  // The first check starts with authStatusLoading already true; a Retry sets it again.
  const retryAuthStatus = useCallback(async () => {
    setAuthStatusLoading(true)
    await loadAuth()
  }, [loadAuth])

  // Global 401 interceptor — when a same-host API call returns 401, confirm with
  // GET /auth/validate and sign out only if the session itself is gone. Some
  // endpoints answer 401 for a bad request credential rather than a bad session
  // (POST /auth/device/inspect for an already-approved pairing code), and those
  // used to drop a signed-in user on the sign-in screen.
  useEffect(() => {
    if (!isAuthenticated) return

    const originalFetch = window.fetch
    let pendingCheck: Promise<void> | null = null
    const confirmSessionOrLogout = () => {
      pendingCheck ??= (async () => {
        try {
          const res = await originalFetch.call(window, apiUrl('/auth/validate'), {
            credentials: 'include',
            signal: AbortSignal.timeout(sessionCheckTimeoutMs),
          })
          // Only a definite rejection proves the session is gone; a network error, a
          // timeout or a 5xx keeps the user signed in.
          if (res.status === 401 || res.status === 403) forceLogout()
        } catch {
          // Unknown (offline, or the check timed out): keep the session.
        } finally {
          pendingCheck = null
        }
      })()
      return pendingCheck
    }
    const interceptedFetch = (async (...args: Parameters<typeof fetch>) => {
      const res = await originalFetch.apply(window, args)
      if (res.status === 401) {
        const url = typeof args[0] === 'string' ? args[0] : args[0] instanceof Request ? args[0].url : ''
        const host = getApiHost()
        // A 401 from a passkey-registration ceremony (a failed WebAuthn verify, a
        // dead link) says nothing about THIS session — and signing out there would
        // strand someone finishing admin setup with the instance password.
        const registrationCeremony = url.includes('/api/auth/register/')
        if (url.includes('/api/') && !registrationCeremony && (!host || url.includes(host))) {
          if (url.includes('/api/auth/validate')) forceLogout()
          else await confirmSessionOrLogout()
        }
      }
      return res
    }) as typeof fetch
    window.fetch = interceptedFetch
    return () => {
      window.fetch = originalFetch
    }
  }, [forceLogout, isAuthenticated, sessionCheckTimeoutMs])

  const login = useCallback(
    async (password: string) => {
      // CSRF_HEADER: the CSRF middleware rejects any cookie-bearing mutation
      // without it. Browser cookies ignore ports, so a stale ficus_session from
      // another Ficus instance on the same host (localhost:3000 next to
      // localhost:3200) rides along with this request and, without the header,
      // turned every password login into a 403 the page reported as
      // "Invalid password".
      const res = await fetch(apiUrl('/auth/login'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [CSRF_HEADER]: '1' },
        credentials: 'include',
        body: JSON.stringify({ password }),
      })
      if (!res.ok) {
        // Surface the server's reason (e.g. "Password auth disabled. Use
        // passkey login.") instead of flattening every failure to one string.
        let message = 'Invalid password'
        try {
          const body = (await res.json()) as { error?: unknown }
          if (typeof body.error === 'string' && body.error.trim()) message = body.error
        } catch {
          /* non-JSON body: keep the default */
        }
        throw new Error(message)
      }
      queryClient.clear()
      // Learn whose session this is before the app renders: the bootstrap password
      // may need to finish admin setup rather than open the shell.
      setSession(await readSession().catch(() => null))
      setSessionVersion((v) => v + 1)
      setSignedOutReason(null)
      setIsAuthenticated(true)
    },
    [queryClient, readSession]
  )

  const loginWithToken = useCallback(
    async (isFirstRegistration = false) => {
      setSignedOutReason(null)
      setSessionVersion((v) => v + 1)
      setIsAuthenticated(false)
      queryClient.clear()
      // Re-read the status: registering the first admin flips hasUsers, and the
      // first-admin funnel below keys off it — a stale `hasUsers: false` would loop
      // the freshly created admin back into setup. If the refresh itself fails, fall
      // back to the fact this call already proves: a user now exists.
      const refreshed = await refreshAuthStatus()
      if (!refreshed) {
        setAuthStatus((prev) => (prev ? { ...prev, hasUsers: true } : prev))
      }
      // A passkey registration replaces the bootstrap session with a person's.
      setSession(await readSession().catch(() => null))
      setIsAuthenticated(true)
      if (isFirstRegistration) {
        // Onboarding, unless the setup link carried a device to approve first (see firstAdminContinuation).
        navigate(takeFirstAdminDestination(), { replace: true })
      }
    },
    [queryClient, refreshAuthStatus, readSession, navigate]
  )

  const logout = useCallback(async () => {
    setSessionVersion((v) => v + 1)
    setIsAuthenticated(false)
    try {
      await authFetch('/auth/logout', { method: 'POST' })
    } catch {
      // Best effort: local logout must still succeed if the request fails.
    }
    clearStoredToken()
    queryClient.clear()
    setSession(null)
    setIsAuthenticated(false)
  }, [queryClient])

  // No users means no admin (the first user is auto-promoted), so the instance is
  // unusable until one is created. Auth-disabled instances never funnel.
  const needsFirstAdminSetup = authRequired === true && authStatus !== null && !authStatus.hasUsers
  const needsAdminCompletion =
    authRequired === true &&
    isAuthenticated &&
    !needsFirstAdminSetup &&
    session?.identityType === 'legacy' &&
    (session.firstAdmin?.accounts.length ?? 0) > 0

  return (
    <AuthContext.Provider
      value={{
        sessionVersion,
        authRequired,
        isAuthenticated,
        needsFirstAdminSetup,
        authStatus,
        authStatusError,
        authStatusLoading,
        retryAuthStatus,
        session,
        needsAdminCompletion,
        refreshSession,
        login,
        loginWithToken,
        logout,
        signedOutReason,
        checkSession,
      }}
    >
      {children}
    </AuthContext.Provider>
  )
}
