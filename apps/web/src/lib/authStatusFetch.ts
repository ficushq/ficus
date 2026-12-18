import type { AuthStatus } from '../api/auth'

/**
 * Why GET /auth/status gave no usable answer. Until a valid status arrives the
 * sign-in mode is unknown, so the app must not guess one: a password form, the
 * first-admin funnel or a passkey prompt shown during an outage reads as "setup
 * or credentials changed" and hides the real problem.
 */
export type AuthStatusError =
  | { kind: 'offline' }
  | { kind: 'timeout' }
  /** The server answered with a non-2xx status; `reason` is a short server message when it sent JSON. */
  | { kind: 'http'; status: number; reason?: string }
  /** A 2xx answer that is not an auth status (an HTML page, a JSON error object, missing fields). */
  | { kind: 'invalid' }

export type AuthStatusResult = { ok: true; status: AuthStatus } | { ok: false; error: AuthStatusError }

/** Long enough for a slow cold start, short enough that a hung proxy does not leave a blank page. */
export const AUTH_STATUS_TIMEOUT_MS = 10_000

const MAX_REASON_LENGTH = 160

/** Whether a parsed body has the fields the app branches on. Anything else (e.g. `{ error }`) is not a status. */
export function isAuthStatus(value: unknown): value is AuthStatus {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  return (
    typeof v.authEnabled === 'boolean' &&
    (v.mode === 'password' || v.mode === 'passkey') &&
    typeof v.hasUsers === 'boolean'
  )
}

/** A short, plain-text reason from a JSON error body; HTML and other bodies give none. */
async function readErrorReason(res: Response): Promise<string | undefined> {
  if (!(res.headers.get('content-type') ?? '').includes('application/json')) return undefined
  try {
    const body = (await res.json()) as { error?: unknown; message?: unknown }
    const raw = typeof body.error === 'string' ? body.error : typeof body.message === 'string' ? body.message : ''
    // eslint-disable-next-line no-control-regex
    const reason = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
    if (!reason) return undefined
    return reason.length > MAX_REASON_LENGTH ? `${reason.slice(0, MAX_REASON_LENGTH - 1)}…` : reason
  } catch {
    return undefined
  }
}

function browserOnline(): boolean {
  return typeof navigator === 'undefined' || navigator.onLine !== false
}

/**
 * Reads GET /auth/status and only reports success for a 2xx response whose body
 * is a real auth status. Never throws.
 */
export async function fetchAuthStatus(
  url: string,
  {
    timeoutMs = AUTH_STATUS_TIMEOUT_MS,
    fetchImpl = fetch,
    isOnline = browserOnline,
  }: { timeoutMs?: number; fetchImpl?: typeof fetch; isOnline?: () => boolean } = {}
): Promise<AuthStatusResult> {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  try {
    const res = await fetchImpl(url, { credentials: 'include', signal: controller.signal })
    if (!res.ok) {
      // An installed PWA answers from its service worker while the device is offline
      // (a 503 "no cached data"); that is an offline device, not a server error.
      if (!isOnline()) return { ok: false, error: { kind: 'offline' } }
      return { ok: false, error: { kind: 'http', status: res.status, reason: await readErrorReason(res) } }
    }
    let body: unknown
    try {
      body = await res.json()
    } catch {
      if (timedOut) return { ok: false, error: { kind: 'timeout' } }
      return { ok: false, error: { kind: 'invalid' } }
    }
    return isAuthStatus(body) ? { ok: true, status: body } : { ok: false, error: { kind: 'invalid' } }
  } catch {
    return { ok: false, error: { kind: timedOut ? 'timeout' : 'offline' } }
  } finally {
    clearTimeout(timer)
  }
}

/** One-line description of the failure for the connection error screen. */
export function describeAuthStatusError(error: AuthStatusError): string {
  switch (error.kind) {
    case 'offline':
      return "Couldn't connect to the Ficus server. Check your connection, or whether the server is running."
    case 'timeout':
      return 'The Ficus server took too long to respond.'
    case 'http':
      return error.reason
        ? `The Ficus server returned an error (HTTP ${error.status}): ${error.reason}`
        : `The Ficus server returned an error (HTTP ${error.status}).`
    case 'invalid':
      return 'The Ficus server sent an unexpected response.'
  }
}
