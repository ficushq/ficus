/**
 * `ficus system logs`: streams Core's API and worker logs over the
 * /ws/system/logs WebSocket.
 *
 * Bun's WebSocket client reports a rejected handshake only as "Expected 101
 * status code", without the HTTP status. When the socket fails before it opens,
 * this module repeats the request as a plain GET with the same credentials and
 * turns that answer into a reason the caller can act on: unauthenticated (401),
 * missing system:logs (403), a server or proxy error (5xx), a proxy that does
 * not forward WebSocket upgrades (credentials accepted but no upgrade), or an
 * unreachable API. The plain GET never upgrades, so it cannot start a stream.
 */

import type { LogSearchInput } from '@ficus/shared'

export type SystemLogsComponent = 'api' | 'worker' | 'all'

export interface SystemLogsWsUrlOptions {
  apiUrl: string
  token: string
  component: SystemLogsComponent
  tail: number
  follow: boolean
  /** Search a time range instead of reading the newest lines. Needs `follow: false`. */
  search?: LogSearchInput
}

export interface SystemLogsWsRequest {
  url: string
  headers: Record<string, string>
}

export function buildSystemLogsWsUrl(opts: Omit<SystemLogsWsUrlOptions, 'token'>): string {
  const wsBase = opts.apiUrl
    .replace(/^https:/, 'wss:')
    .replace(/^http:/, 'ws:')
    .replace(/\/$/, '')
  const params = new URLSearchParams()
  params.set('component', opts.component)
  params.set('tailLines', String(Math.min(Math.max(opts.tail, 1), 5000)))
  if (!opts.follow) params.set('follow', 'false')
  // The search itself follows as a message, because proxies record URLs and the pattern can hold something private.
  if (opts.search) params.set('search', 'message')
  return `${wsBase}/ws/system/logs?${params}`
}

export function buildSystemLogsWsRequest(opts: SystemLogsWsUrlOptions): SystemLogsWsRequest {
  return { url: buildSystemLogsWsUrl(opts), headers: { Authorization: `Bearer ${opts.token}` } }
}

export const SYSTEM_LOGS_PROBE_TIMEOUT_MS = 10_000

export interface DiagnoseOptions {
  apiUrl: string
  /** The credential sent with the request; scrubbed from every message as a precaution. */
  token: string
  fetch?: typeof fetch
  timeoutMs?: number
}

const PREFIX = 'Cannot open the system log stream'

/** Remove the credential from text that is about to be printed. */
function redact(text: string, token: string): string {
  return token ? text.split(token).join('[redacted]') : text
}

function describeFetchFailure(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') return 'no answer'
    // Bun's fetch pairs a generic sentence with a precise code (ConnectionRefused, ENOTFOUND, ...).
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' && code ? code : error.message
  }
  return String(error)
}

async function readServerReason(response: Response): Promise<string | null> {
  try {
    const text = (await response.text()).trim()
    if (!text) return null
    try {
      const payload = JSON.parse(text) as { error?: unknown; message?: unknown }
      const reason = typeof payload.error === 'string' ? payload.error : payload.message
      return typeof reason === 'string' && reason ? reason.slice(0, 200) : null
    } catch {
      // HTML error pages from proxies are noise; short plain text is useful.
      return text.startsWith('<') ? null : text.slice(0, 200)
    }
  } catch {
    return null
  }
}

/**
 * Explain why the WebSocket handshake for `request` failed by sending the same
 * request as a plain GET (same URL and credentials, no upgrade).
 */
export async function diagnoseSystemLogsConnection(
  request: SystemLogsWsRequest,
  options: DiagnoseOptions
): Promise<string> {
  const fetchImpl = options.fetch ?? fetch
  const timeoutMs = options.timeoutMs ?? SYSTEM_LOGS_PROBE_TIMEOUT_MS
  const probeUrl = request.url.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:')
  const apiUrl = options.apiUrl.replace(/\/$/, '')

  let response: Response
  try {
    response = await fetchImpl(probeUrl, {
      method: 'GET',
      headers: request.headers,
      // Never forward the bearer to wherever a redirect points.
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    const reason = describeFetchFailure(error)
    const message =
      reason === 'no answer'
        ? `${PREFIX}: the Ficus API at ${apiUrl} did not answer within ${timeoutMs < 1000 ? `${timeoutMs} ms` : `${Math.round(timeoutMs / 1000)} seconds`}.`
        : `${PREFIX}: the Ficus API at ${apiUrl} is unreachable (${reason}). Check that the server is running and that FICUS_API_URL points at it.`
    return redact(message, options.token)
  }

  const status = `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`
  const serverReason = await readServerReason(response)
  // Core's bodies mostly repeat the status text ({"error":"Forbidden"}); only add a reason that says more.
  const said =
    serverReason && serverReason.toLowerCase() !== response.statusText.toLowerCase()
      ? ` The server said: ${serverReason}.`
      : ''
  let message: string
  if (response.status === 401) {
    message =
      `${PREFIX} (${status}): the server did not accept this CLI's credentials. ` +
      'Sign in again with "ficus auth login", or check FICUS_TOKEN in an agent shell. ' +
      'A background monitor cannot read system logs: its token is read-only and is refused here.'
  } else if (response.status === 403) {
    message =
      `${PREFIX} (${status}): this identity does not hold the system:logs permission.${said} ` +
      'An admin can grant it to an agent with "ficus agent scope grant <agent-id> system:logs", ' +
      'or give a person a role that includes system:logs.'
  } else if (response.status >= 500) {
    message =
      `${PREFIX} (${status}): the Ficus API at ${apiUrl}, or a proxy in front of it, failed to handle the request.${said} ` +
      'Try again, and check the server if it keeps failing.'
  } else if (response.status >= 300 && response.status < 400) {
    message =
      `${PREFIX} (${status}): the request to ${apiUrl} was redirected. ` +
      'Set FICUS_API_URL to the final API address; the CLI does not follow redirects with credentials.'
  } else {
    // 2xx/404/426 and friends: authentication and the system:logs check passed
    // (Core answers those before anything else), yet the handshake never got
    // its 101. Something between the CLI and Core is not passing the upgrade.
    message =
      `${PREFIX}: the server accepted the credentials (a plain request returned ${status}), ` +
      `but the WebSocket upgrade did not complete. A proxy between this CLI and ${apiUrl} may not forward ` +
      'WebSocket upgrades, or the server does not provide /ws/system/logs.'
  }
  return redact(message, options.token)
}

export interface StreamSystemLogsDeps {
  stdout?: (chunk: string | Uint8Array) => void
  stderr?: (text: string) => void
  /** Register a shutdown handler; returns its unregister function. */
  onSignal?: (handler: () => void) => () => void
}

function defaultOnSignal(handler: () => void): () => void {
  process.once('SIGINT', handler)
  process.once('SIGTERM', handler)
  return () => {
    process.off('SIGINT', handler)
    process.off('SIGTERM', handler)
  }
}

function describeClose(event: CloseEvent): string {
  const reason = event.reason ? `: ${event.reason}` : ''
  return `code ${event.code}${reason}`
}

/**
 * Stream logs to stdout until the server ends a one-shot tail, the user stops a
 * follow, or the connection fails. Rejects with an explanation on failure.
 */
export async function streamSystemLogs(opts: SystemLogsWsUrlOptions, deps: StreamSystemLogsDeps = {}): Promise<void> {
  const request = buildSystemLogsWsRequest(opts)
  const stdout = deps.stdout ?? ((chunk) => process.stdout.write(chunk))
  const stderr = deps.stderr ?? ((text) => process.stderr.write(text))
  const onSignal = deps.onSignal ?? defaultOnSignal

  await new Promise<void>((resolve, reject) => {
    // Bun's client accepts headers; the browser-style typing does not know that.
    const ws = new WebSocket(request.url, { headers: request.headers } as never)
    ws.binaryType = 'arraybuffer'
    let opened = false
    let settled = false
    let stoppedByUser = false
    let serverError: string | null = null
    let searchConfirmed = opts.search === undefined

    const unregister = onSignal(() => {
      stoppedByUser = true
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close(1000, 'client')
    })
    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      unregister()
      if (error) reject(error)
      else resolve()
    }
    const failBeforeOpen = () => {
      if (settled) return
      if (stoppedByUser) return finish()
      // Mark settled-in-progress so the paired error/close event does not probe twice.
      settled = true
      unregister()
      diagnoseSystemLogsConnection(request, {
        apiUrl: opts.apiUrl,
        token: opts.token,
      }).then(
        (message) => reject(new Error(message)),
        (error) => reject(new Error(redact(`${PREFIX}: ${describeFetchFailure(error)}`, opts.token)))
      )
    }

    ws.onopen = () => {
      opened = true
    }

    ws.onmessage = (event) => {
      if (settled) return
      const data: unknown = event.data
      if (data instanceof ArrayBuffer) {
        stdout(new Uint8Array(data))
        return
      }
      if (data instanceof Uint8Array) {
        stdout(data)
        return
      }
      if (typeof data === 'string') {
        try {
          const msg = JSON.parse(data) as { type?: string; message?: string; search?: unknown }
          if (msg.type === 'search-ready') {
            // Sent as typed: the server resolves durations against its own clock, which also stamps the logs.
            ws.send(JSON.stringify({ type: 'search', ...opts.search }))
            return
          }
          if (msg.type === 'info' && !searchConfirmed) {
            // A server that does not know search messages sends the newest lines, which would look like a result.
            if (!msg.search) {
              finish(
                new Error(
                  'This Ficus server does not support --since, --until and --grep for system logs. Update the server first.'
                )
              )
              ws.close(1000, 'client')
              return
            }
            searchConfirmed = true
          }
          if (msg.type === 'error') {
            serverError = msg.message ?? 'error'
            // A failed search has nothing else to show, so its reason is the error of the command.
            if (!opts.search) stderr(`\x1b[31m[${serverError}]\x1b[0m\n`)
          } else if (msg.type === 'info') stderr(`\x1b[33m[${msg.message ?? 'info'}]\x1b[0m\n`)
        } catch {
          stdout(data)
        }
      }
    }

    ws.onerror = () => {
      if (!opened) failBeforeOpen()
      // After open, the close event that follows carries the code and reason.
    }

    ws.onclose = (event) => {
      if (!opened) return failBeforeOpen()
      if (event.code === 1000 || stoppedByUser) return finish()
      if (opts.search && serverError) return finish(new Error(`The log search failed: ${serverError}`))
      const detail = serverError ? ` The server reported: ${serverError}.` : ''
      finish(new Error(`System log stream closed unexpectedly (${describeClose(event)}).${detail}`))
    }
  })
}
