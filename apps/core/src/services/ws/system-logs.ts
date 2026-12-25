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
  search?: LogSearchInput
}

/** Callers with a running search in this API process. */
const activeSearches = new Set<string>()
const SEND_BYTES = 64 * 1024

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

  const search: LogSearchInput = {}
  for (const name of ['since', 'until', 'grep'] as const) {
    const value = url.searchParams.get(name)
    if (value !== null) search[name] = value
  }

  return { components, tailLines, follow, ...(Object.keys(search).length > 0 ? { search } : {}) }
}

function sendControl(
  ws: { raw?: ServerWebSocket },
  type: 'info' | 'error',
  message: string,
  details: Record<string, unknown> = {}
): void {
  ws.raw?.send(JSON.stringify({ type, message, ...details }))
}

function resolveSearch(params: SystemLogsParams): LogSearch {
  if (params.follow) {
    throw new SystemLogProviderError('SEARCH_INVALID', 'A log search is a one-shot read and cannot follow live logs.')
  }
  try {
    return resolveLogSearch(params.search ?? {}, Date.now())
  } catch (error) {
    throw new SystemLogProviderError('SEARCH_INVALID', (error as Error).message)
  }
}

/** Handlers for a request with `since`, `until` or `grep`. `caller` is who may run one search at a time. */
function createSearchHandlers(
  params: SystemLogsParams,
  providerFactory: () => SystemLogProvider,
  caller: string
): WSEvents<ServerWebSocket> {
  const disconnected = new AbortController()
  return {
    async onOpen(_event, ws) {
      const socket = ws.raw
      if (!socket) return
      let started = false
      try {
        const search = resolveSearch(params)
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

        const result = await searchSystemLogs(
          provider,
          params.components,
          search,
          params.tailLines,
          disconnected.signal
        )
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
    },
    onMessage() {},
    onClose() {
      disconnected.abort()
    },
    onError() {
      disconnected.abort()
    },
  }
}

export function createSystemLogsWebSocketHandlers(
  params: SystemLogsParams,
  providerFactory: () => SystemLogProvider = getSystemLogProvider,
  caller = 'unknown'
): WSEvents<ServerWebSocket> {
  if (params.search) return createSearchHandlers(params, providerFactory, caller)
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
