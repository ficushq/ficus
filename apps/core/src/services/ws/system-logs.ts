/**
 * System Logs WebSocket Handler
 *
 * Read-only streaming of Ficus's own system logs (API and worker) at
 * /ws/system/logs. Binary frames carry log chunks; JSON frames carry control
 * messages ({ type: 'info' | 'error', message }).
 *
 * With `since`, `until` or `grep`, a one-shot request searches a time range
 * instead: it reads the whole range, then sends the newest matching lines and
 * a summary that says how many matched and whether anything was cut off.
 *
 * Proxies record request URLs, and a pattern can hold something private. With
 * `search=message` the server therefore asks for the search ({ type:
 * 'search-ready' }) and the caller sends it as a message. Older CLIs put it in
 * the URL, which still works.
 *
 * Security: Only allowlisted logical components (api, worker, all) are accepted.
 * All concrete log target resolution is server-side via SystemLogProvider.
 */

import type { ServerWebSocket } from 'bun'
import type { Context } from 'hono'
import type { WSEvents } from 'hono/ws'
import { createLogger } from '../../lib/infra/logger'
import { resolveLogSearch, type LogSearch, type LogSearchInput } from '@ficus/shared'
import { getSystemLogProvider } from '../system-logs/factory'
import { describeLogSearch, searchSystemLogs } from '../system-logs/search'
import { DEFAULT_TAIL_LINES, MAX_TAIL_LINES, SystemLogProviderError } from '../system-logs/types'
import type { SystemLogComponent, SystemLogProvider } from '../system-logs/types'

const log = createLogger('system-logs-ws')

export interface SystemLogsParams {
  components: SystemLogComponent[]
  tailLines: number
  follow: boolean
  /** Present when the request asks for a search; checked when the socket opens, so the caller is told what is wrong. */
  search?: LogSearchInput | 'message'
}

/** Callers with a running search in this API process. */
const activeSearches = new Set<string>()
const SEND_BYTES = 64 * 1024
/** How long a caller that announced a search may take to send it. */
const SEARCH_MESSAGE_TIMEOUT_MS = 10_000
const MAX_SEARCH_MESSAGE_LENGTH = 4096

const ALLOWED_COMPONENTS = new Set(['api', 'worker', 'all'])

export function getSystemLogsParams(c: Context): SystemLogsParams | null {
  const url = new URL(c.req.url)
  const componentRaw = url.searchParams.get('component') ?? 'all'
  if (!ALLOWED_COMPONENTS.has(componentRaw)) return null

  const components: SystemLogComponent[] =
    componentRaw === 'all' ? ['api', 'worker'] : [componentRaw as SystemLogComponent]
  const tailRaw = Number.parseInt(url.searchParams.get('tailLines') ?? '', 10)
  const tailLines = Number.isFinite(tailRaw) ? Math.min(Math.max(tailRaw, 1), MAX_TAIL_LINES) : DEFAULT_TAIL_LINES
  const followRaw = url.searchParams.get('follow')
  const follow = followRaw === null ? true : followRaw !== 'false' && followRaw !== '0'

  const params = { components, tailLines, follow }
  if (url.searchParams.get('search') === 'message') return { ...params, search: 'message' }

  const search: LogSearchInput = {}
  for (const name of ['since', 'until', 'grep'] as const) {
    const value = url.searchParams.get(name)
    if (value !== null) search[name] = value
  }

  return { ...params, ...(Object.keys(search).length > 0 ? { search } : {}) }
}

function sendControl(
  ws: { raw?: ServerWebSocket },
  type: 'info' | 'error',
  message: string,
  details: Record<string, unknown> = {}
): void {
  ws.raw?.send(JSON.stringify({ type, message, ...details }))
}

/** The search in a caller's message: a JSON object with `since`, `until` and `grep`, each an optional string. */
function parseSearchMessage(data: unknown): LogSearchInput {
  const invalid = new SystemLogProviderError('SEARCH_INVALID', 'The log search message is not valid.')
  if (typeof data !== 'string' || data.length > MAX_SEARCH_MESSAGE_LENGTH) throw invalid
  let message: unknown
  try {
    message = JSON.parse(data)
  } catch {
    throw invalid
  }
  if (typeof message !== 'object' || message === null) throw invalid
  const search: LogSearchInput = {}
  for (const name of ['since', 'until', 'grep'] as const) {
    const value = (message as Record<string, unknown>)[name]
    if (value === undefined) continue
    if (typeof value !== 'string') throw invalid
    search[name] = value
  }
  return search
}

function resolveSearch(follow: boolean, input: LogSearchInput): LogSearch {
  if (follow) {
    throw new SystemLogProviderError('SEARCH_INVALID', 'A log search is a one-shot read and cannot follow live logs.')
  }
  try {
    return resolveLogSearch(input, Date.now())
  } catch (error) {
    throw new SystemLogProviderError('SEARCH_INVALID', (error as Error).message)
  }
}

/** Handlers for a request with a search. `caller` is who may run one search at a time. */
function createSearchHandlers(
  params: SystemLogsParams,
  providerFactory: () => SystemLogProvider,
  caller: string,
  messageTimeoutMs: number
): WSEvents<ServerWebSocket> {
  const disconnected = new AbortController()
  let messageTimer: ReturnType<typeof setTimeout> | undefined
  let awaitingMessage = false

  const run = async (ws: { raw?: ServerWebSocket }, readInput: () => LogSearchInput) => {
    const socket = ws.raw
    if (!socket) return
    let started = false
    try {
      const search = resolveSearch(params.follow, readInput())
      if (activeSearches.has(caller)) {
        throw new SystemLogProviderError(
          'SEARCH_BUSY',
          'You already have a log search running. Wait for it to finish, then try again.'
        )
      }
      activeSearches.add(caller)
      started = true
      const provider = providerFactory()
      const range = { since: new Date(search.sinceMs).toISOString(), until: new Date(search.untilMs).toISOString() }
      // The pattern stays out of the log: it may be sensitive, and a later search would find this line.
      log.info(`Searching ${params.components.join(',')} via ${provider.name} from ${range.since} to ${range.until}`)
      sendControl(ws, 'info', `Searching system logs via ${provider.name} from ${range.since} to ${range.until}`, {
        provider: provider.describe?.(params.components).provider ?? provider.name,
        search: { ...range, grep: search.grep !== undefined },
        tailLines: params.tailLines,
      })

      const result = await searchSystemLogs(provider, params.components, search, params.tailLines, disconnected.signal)
      if (disconnected.signal.aborted) return
      for (const { lines } of result.targets) {
        let batch: Buffer[] = []
        let bytes = 0
        for (const line of lines) {
          batch.push(line)
          bytes += line.length
          if (bytes < SEND_BYTES) continue
          socket.send(Buffer.concat(batch))
          batch = []
          bytes = 0
        }
        if (batch.length) socket.send(Buffer.concat(batch))
      }
      for (const message of describeLogSearch(result, search, params.tailLines)) sendControl(ws, 'info', message)
      sendControl(ws, 'info', 'Search complete', {
        code: 'SEARCH_COMPLETE',
        timedOut: result.timedOut,
        truncated: result.timedOut || result.targets.some((target) => target.limitedBy !== null),
        targets: result.targets.map(({ component, total, lines, limitedBy, first, last }) => ({
          component,
          matched: total,
          shown: lines.length,
          limitedBy,
          first,
          last,
        })),
      })
      socket.close(1000, 'Search complete')
    } catch (err) {
      if (disconnected.signal.aborted) return
      const known = err instanceof SystemLogProviderError
      if (!known) log.error('System log search failed:', err)
      sendControl(ws, 'error', known ? err.message : 'The log search failed', {
        code: known ? err.code : 'STREAM_FAILED',
      })
      socket.close(4500, 'Log search failed')
    } finally {
      if (started) activeSearches.delete(caller)
    }
  }
  const disconnect = () => {
    clearTimeout(messageTimer)
    disconnected.abort()
  }

  return {
    onOpen(_event, ws) {
      const { search = {} } = params
      if (search !== 'message') return run(ws, () => search)
      awaitingMessage = true
      messageTimer = setTimeout(() => {
        awaitingMessage = false
        sendControl(ws, 'error', 'No log search was received in time', { code: 'SEARCH_INVALID' })
        ws.raw?.close(4500, 'Log search failed')
      }, messageTimeoutMs)
      // The caller waits for this: messages that arrive while the connection is still being admitted are dropped.
      ws.raw?.send(JSON.stringify({ type: 'search-ready' }))
    },
    onMessage(event, ws) {
      if (!awaitingMessage) return
      awaitingMessage = false
      clearTimeout(messageTimer)
      return run(ws, () => parseSearchMessage(event.data))
    },
    onClose: disconnect,
    onError: disconnect,
  }
}

export function createSystemLogsWebSocketHandlers(
  params: SystemLogsParams,
  providerFactory: () => SystemLogProvider = getSystemLogProvider,
  caller = 'unknown',
  messageTimeoutMs = SEARCH_MESSAGE_TIMEOUT_MS
): WSEvents<ServerWebSocket> {
  if (params.search) return createSearchHandlers(params, providerFactory, caller, messageTimeoutMs)
  let stream: { cancel: () => void } | null = null
  let finished = false
  const cancel = () => stream?.cancel()

  return {
    async onOpen(_event, ws) {
      if (!ws.raw) return
      try {
        const provider = providerFactory()
        log.info(
          `Streaming ${params.components.join(',')} via ${provider.name} (tail=${params.tailLines}, follow=${params.follow})`
        )

        const descriptor = provider.describe?.(params.components)
        sendControl(ws, 'info', `Streaming system logs via ${provider.name}`, {
          provider: descriptor?.provider ?? provider.name,
          targets: descriptor?.targets ?? [],
          tailLines: params.tailLines,
          follow: params.follow,
        })

        const started = provider.stream(
          params.components,
          { tailLines: params.tailLines, follow: params.follow },
          (chunk) => ws.raw?.send(chunk),
          (err) => {
            if (finished) return
            finished = true
            sendControl(ws, 'error', err.message, { code: 'code' in err ? err.code : 'STREAM_FAILED' })
            cancel()
            ws.raw?.close(4500, 'Log stream failed')
          },
          () => {
            if (!params.follow && !finished) {
              finished = true
              sendControl(ws, 'info', 'Tail complete')
              ws.raw?.close(1000, 'Tail complete')
            }
          }
        )
        stream = started
        if (finished) started.cancel()
      } catch (err) {
        finished = true
        cancel()
        log.error('Failed to start system log stream:', err)
        if (err instanceof SystemLogProviderError) {
          sendControl(ws, 'error', err.message, { code: err.code })
        } else {
          sendControl(ws, 'error', 'Failed to start log stream', { code: 'STREAM_FAILED' })
        }
        ws.raw.close(4500, 'Failed to start log stream')
      }
    },
    onMessage() {},
    onClose() {
      stream?.cancel()
      stream = null
    },
    onError() {
      stream?.cancel()
      stream = null
    },
  }
}
