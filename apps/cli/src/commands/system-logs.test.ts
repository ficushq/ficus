import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import type { Server, TCPSocketListener } from 'bun'
import { diagnoseSystemLogsConnection, streamSystemLogs, type StreamSystemLogsDeps } from './system-logs'

/**
 * A stand-in for Core's /ws/system/logs route: authentication and the
 * system:logs check answer first (401/403 JSON, like Core), then the upgrade;
 * a request that is authorized but not upgraded falls through to 404, which is
 * what Core's route does for a plain GET.
 */
const GOOD = 'agent-token-with-system-logs'
const NO_PERMISSION = 'agent-token-without-system-logs'

type Mode = 'tail' | 'search' | 'search-refused' | 'follow' | 'stream-fails' | 'server-error'
let mode: Mode = 'tail'
let lastRequest: URL | null = null
let lastMessage: unknown = null
let core: Server<URL>
let tunnel: TCPSocketListener<TunnelState>
let upgradeDroppingProxy: Server<undefined>
let silent: TCPSocketListener<undefined>

interface TunnelState {
  upstream: Promise<import('bun').Socket<undefined>>
}

beforeAll(async () => {
  core = Bun.serve<URL>({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req, server) {
      const url = new URL(req.url)
      lastRequest = url
      if (url.pathname !== '/ws/system/logs') return new Response('Not Found', { status: 404 })
      const auth = req.headers.get('authorization')
      if (auth === `Bearer ${NO_PERMISSION}`) return Response.json({ error: 'Forbidden' }, { status: 403 })
      if (auth !== `Bearer ${GOOD}`) return Response.json({ error: 'Unauthorized' }, { status: 401 })
      if (mode === 'server-error') return Response.json({ error: 'Internal Server Error' }, { status: 500 })
      if (server.upgrade(req, { data: url })) return undefined
      return new Response('404 Not Found', { status: 404 })
    },
    websocket: {
      open(ws) {
        if (mode === 'search-refused') {
          ws.send(JSON.stringify({ type: 'error', message: 'You already have a log search running.' }))
          ws.close(4500, 'Log search failed')
          return
        }
        if (mode === 'search') {
          ws.send(JSON.stringify({ type: 'search-ready' }))
          return
        }
        ws.send(JSON.stringify({ type: 'info', message: 'Streaming system logs via file' }))
        ws.send(new TextEncoder().encode('[worker] first line\n[worker] second line\n'))
        if (mode === 'stream-fails') {
          ws.send(JSON.stringify({ type: 'error', message: 'Worker log file is missing', code: 'TARGET_MISSING' }))
          ws.close(4500, 'Log stream failed')
        } else if (mode === 'tail') {
          ws.send(JSON.stringify({ type: 'info', message: 'Tail complete' }))
          ws.close(1000, 'Tail complete')
        }
      },
      message(ws, data) {
        lastMessage = JSON.parse(String(data))
        const search = { since: '2026-12-25T00:00:00.000Z' }
        ws.send(JSON.stringify({ type: 'info', message: 'Searching system logs via file', search }))
        ws.send(new TextEncoder().encode('[worker] first line\n[worker] second line\n'))
        ws.close(1000, 'Search complete')
      },
    },
  })

  // The sandbox reaches Core through an SSH reverse tunnel on 127.0.0.1:50080:
  // a byte-for-byte TCP forward. This listener does the same.
  tunnel = Bun.listen<TunnelState>({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(client) {
        client.data = {
          upstream: Bun.connect({
            hostname: '127.0.0.1',
            port: core.port!,
            socket: {
              data(_upstream, chunk) {
                client.write(chunk)
              },
              close() {
                client.end()
              },
            },
          }),
        }
      },
      async data(client, chunk) {
        ;(await client.data.upstream).write(chunk)
      },
      async close(client) {
        ;(await client.data.upstream).end()
      },
    },
  })

  // An HTTP proxy that forwards ordinary requests but strips the upgrade, like
  // a proxy without WebSocket support.
  upgradeDroppingProxy = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      const headers = new Headers(req.headers)
      for (const name of ['connection', 'upgrade', 'sec-websocket-key', 'sec-websocket-version']) headers.delete(name)
      const upstream = await fetch(`http://127.0.0.1:${core.port}${url.pathname}${url.search}`, { headers })
      return new Response(await upstream.arrayBuffer(), { status: upstream.status, headers: upstream.headers })
    },
  })

  // Accepts TCP connections and never answers.
  silent = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
})

afterAll(() => {
  core.stop(true)
  tunnel.stop(true)
  upgradeDroppingProxy.stop(true)
  silent.stop(true)
})

afterEach(() => {
  mode = 'tail'
  lastRequest = null
  lastMessage = null
})

function capture() {
  const out: string[] = []
  const err: string[] = []
  let signalHandler: (() => void) | null = null
  const deps: StreamSystemLogsDeps = {
    stdout: (chunk) => out.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk)),
    stderr: (text) => err.push(text),
    onSignal: (handler) => {
      signalHandler = handler
      return () => {
        signalHandler = null
      }
    },
  }
  return { out, err, deps, stop: () => signalHandler?.() }
}

async function failureOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    return (error as Error).message
  }
  throw new Error('expected the stream to fail')
}

const tunnelUrl = () => `http://127.0.0.1:${tunnel.port}`
const opts = (apiUrl: string, token: string) =>
  ({ apiUrl, token, component: 'worker', tail: 5000, follow: false }) as const

describe('streamSystemLogs through the sandbox tunnel', () => {
  it('prints a one-shot worker tail and exits cleanly', async () => {
    const { out, err, deps } = capture()
    await streamSystemLogs(opts(tunnelUrl(), GOOD), deps)
    expect(out.join('')).toBe('[worker] first line\n[worker] second line\n')
    expect(err.join('')).toContain('Tail complete')
    expect(lastRequest?.searchParams.get('component')).toBe('worker')
    expect(lastRequest?.searchParams.get('tailLines')).toBe('5000')
    expect(lastRequest?.searchParams.get('follow')).toBe('false')
    expect(lastRequest?.searchParams.has('token')).toBe(false)
  })

  it('follows until the user stops it', async () => {
    mode = 'follow'
    const { out, deps, stop } = capture()
    const streaming = streamSystemLogs({ ...opts(tunnelUrl(), GOOD), follow: true }, deps)
    while (out.length === 0) await Bun.sleep(5)
    stop()
    await streaming
    expect(out.join('')).toContain('[worker] first line')
    expect(lastRequest?.searchParams.has('follow')).toBe(false)
  })

  it('reports a missing system:logs permission as HTTP 403 instead of a bare connection error', async () => {
    const message = await failureOf(streamSystemLogs(opts(tunnelUrl(), NO_PERMISSION), capture().deps))
    expect(message).toContain('HTTP 403')
    expect(message).toContain('system:logs')
    expect(message).toContain('ficus agent scope grant <agent-id> system:logs')
    expect(message).not.toContain(NO_PERMISSION)
  })

  it('reports rejected credentials as HTTP 401', async () => {
    const message = await failureOf(streamSystemLogs(opts(tunnelUrl(), 'expired-token'), capture().deps))
    expect(message).toContain('HTTP 401')
    expect(message).toContain('credentials')
    expect(message).toContain('background monitor')
    expect(message).not.toContain('expired-token')
  })

  it('reports a server error with its status and reason', async () => {
    mode = 'server-error'
    const message = await failureOf(streamSystemLogs(opts(tunnelUrl(), GOOD), capture().deps))
    expect(message).toContain('HTTP 500 Internal Server Error')
    expect(message).not.toContain(GOOD)
  })

  it('reports a stream that fails after opening with its close code and the server reason', async () => {
    mode = 'stream-fails'
    const { out, deps } = capture()
    const message = await failureOf(streamSystemLogs(opts(tunnelUrl(), GOOD), deps))
    expect(out.join('')).toContain('[worker] first line')
    expect(message).toContain('code 4500: Log stream failed')
    expect(message).toContain('Worker log file is missing')
  })
})

describe('streamSystemLogs search', () => {
  const searching = () => ({ ...opts(tunnelUrl(), GOOD), search: { since: '24h', grep: 'line' } })

  it('sends the search as a message, not in the URL, and prints the matches', async () => {
    mode = 'search'
    const { out, err, deps } = capture()
    await streamSystemLogs(searching(), deps)
    expect(out.join('')).toBe('[worker] first line\n[worker] second line\n')
    expect(lastMessage).toEqual({ type: 'search', since: '24h', grep: 'line' })
    expect(lastRequest?.search).toBe('?component=worker&tailLines=5000&follow=false&search=message')
    expect(err.join('')).toBe('\x1b[33m[Searching system logs via file]\x1b[0m\n')
  })

  it('gives the reason a search was refused, once', async () => {
    mode = 'search-refused'
    const { err, deps } = capture()
    expect(await failureOf(streamSystemLogs(searching(), deps))).toBe(
      'The log search failed: You already have a log search running.'
    )
    expect(err.join('')).not.toContain('already')
  })

  it('fails instead of printing the plain tail of an older server that does not ask for the search', async () => {
    const { out, deps } = capture()
    expect(await failureOf(streamSystemLogs(searching(), deps))).toContain('does not support --since')
    expect(out).toEqual([])
  })
})

describe('streamSystemLogs connection failures', () => {
  it('names a proxy that does not forward WebSocket upgrades', async () => {
    const message = await failureOf(
      streamSystemLogs(opts(`http://127.0.0.1:${upgradeDroppingProxy.port}`, GOOD), capture().deps)
    )
    expect(message).toContain('accepted the credentials')
    expect(message).toContain('HTTP 404')
    expect(message).toContain('may not forward WebSocket upgrades')
    expect(message).not.toContain(GOOD)
  })

  it('still reports a permission problem behind such a proxy', async () => {
    const message = await failureOf(
      streamSystemLogs(opts(`http://127.0.0.1:${upgradeDroppingProxy.port}`, NO_PERMISSION), capture().deps)
    )
    expect(message).toContain('HTTP 403')
  })

  it('names an unreachable API and its address', async () => {
    const closed = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
    const port = closed.port
    closed.stop(true)
    const message = await failureOf(streamSystemLogs(opts(`http://127.0.0.1:${port}/`, GOOD), capture().deps))
    expect(message).toContain(`the Ficus API at http://127.0.0.1:${port} is unreachable`)
    expect(message).toContain('(ConnectionRefused)')
    expect(message).toContain('FICUS_API_URL')
    expect(message).not.toContain(GOOD)
  })
})

describe('diagnoseSystemLogsConnection', () => {
  const request = (token: string, port: number) => ({
    url: `ws://127.0.0.1:${port}/ws/system/logs?component=all&tailLines=10`,
    headers: { Authorization: `Bearer ${token}` },
  })

  it('reports an API that never answers', async () => {
    const message = await diagnoseSystemLogsConnection(request(GOOD, silent.port), {
      apiUrl: `http://127.0.0.1:${silent.port}`,
      token: GOOD,
      timeoutMs: 200,
    })
    expect(message).toContain('did not answer within 200 ms')
  })

  it('does not follow redirects with the credential', async () => {
    let calls = 0
    const fakeFetch = (async (_url: string, init?: RequestInit) => {
      calls += 1
      expect(init?.redirect).toBe('manual')
      return new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } })
    }) as unknown as typeof fetch
    const message = await diagnoseSystemLogsConnection(request(GOOD, 1), {
      apiUrl: 'http://127.0.0.1:1',
      token: GOOD,
      fetch: fakeFetch,
    })
    expect(calls).toBe(1)
    expect(message).toContain('HTTP 302')
    expect(message).toContain('redirected')
  })

  it('leaves proxy HTML out and scrubs the credential from any echoed reason', async () => {
    const html = (async () =>
      new Response('<html><body>Bad Gateway</body></html>', {
        status: 502,
        statusText: 'Bad Gateway',
      })) as unknown as typeof fetch
    const gateway = await diagnoseSystemLogsConnection(request(GOOD, 1), {
      apiUrl: 'http://127.0.0.1:1',
      token: GOOD,
      fetch: html,
    })
    expect(gateway).toContain('HTTP 502 Bad Gateway')
    expect(gateway).not.toContain('<html>')

    const echo = (async () =>
      Response.json({ error: `token ${GOOD} lacks system:logs` }, { status: 403 })) as unknown as typeof fetch
    const forbidden = await diagnoseSystemLogsConnection(request(GOOD, 1), {
      apiUrl: 'http://127.0.0.1:1',
      token: GOOD,
      fetch: echo,
    })
    expect(forbidden).toContain('HTTP 403')
    expect(forbidden).toContain('[redacted]')
    expect(forbidden).not.toContain(GOOD)
  })
})
