import { describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { upgradeWebSocket } from '@hono/bun'
import { coreWebSocketHandler } from './services/deploy/local-deployment-websocket'

// Use the real listener and Core's shared WebSocket dispatcher, including the
// server argument Hono needs even when the HTTP fetch wrapper does extra work.
function makeApp() {
  const app = new Hono()
  app.get(
    '/ws',
    upgradeWebSocket(() => ({
      onOpen: (_event, ws) => ws.send('open'),
      onMessage: (event, ws) => ws.send(`echo: ${event.data}`),
    }))
  )
  return app
}

/** Resolves 'open' only if the upgrade succeeded and the socket delivered a message. */
function tryUpgrade(port: number | undefined): Promise<'open' | 'failed'> {
  return new Promise((resolve) => {
    if (port === undefined) throw new Error('server did not report a port')
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`)
    let settled = false
    const settle = (outcome: 'open' | 'failed') => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        socket.close()
      } catch {
        // socket may already be closed; the outcome is what matters
      }
      resolve(outcome)
    }
    socket.addEventListener('message', (event) => {
      if (event.data === 'open') socket.send('fixture')
      else settle(event.data === 'echo: fixture' ? 'open' : 'failed')
    })
    socket.addEventListener('error', () => settle('failed'))
    socket.addEventListener('close', () => settle('failed'))
    const timer = setTimeout(() => settle('failed'), 2_000)
  })
}

describe('Bun.serve → Hono websocket upgrade', () => {
  test('forwarding the server as env upgrades the connection', async () => {
    const app = makeApp()
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (request, bunServer) => app.fetch(request, bunServer),
      websocket: coreWebSocketHandler,
    })
    try {
      expect(await tryUpgrade(server.port)).toBe('open')
    } finally {
      server.stop(true)
    }
  })

  test('forwarding only the request breaks the upgrade', async () => {
    const app = makeApp()
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (request) => app.fetch(request),
      websocket: coreWebSocketHandler,
    })
    try {
      expect(await tryUpgrade(server.port)).toBe('failed')
    } finally {
      server.stop(true)
    }
  })
})
