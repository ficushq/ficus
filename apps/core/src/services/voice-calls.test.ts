import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { CONNECTION_ENDS } from './auth/connection-checks'
import { ConnectionRegistry } from './auth/connection-registry'
import type { AuthContext } from './auth/resolve-token'
import * as openai from './integrations/openai-services/settings'
import { endCallWithAccess, realtimeCallId, refusedCallStatus } from './voice-calls'

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

function fixture() {
  const id = randomUUID()
  const auth: AuthContext = {
    identity: { type: 'user', userId: randomUUID() },
    deviceTokenId: null,
    credential: { kind: 'session', id, expiresAt: null },
  }
  const request = mock(async (..._args: unknown[]) => new Response(null, { status: 200 }))
  globalThis.fetch = request as never
  return { id, auth, request, registry: new ConnectionRegistry({ findEnded: async () => [null] }) }
}

describe('voice calls', () => {
  test('reads the call id from the Location header', () => {
    expect(realtimeCallId('/v1/realtime/calls/rtc_abc-123')).toBe('rtc_abc-123')
    expect(realtimeCallId('https://api.openai.com/v1/realtime/calls/rtc_abc')).toBe('rtc_abc')
    expect(realtimeCallId('/v1/other/rtc_abc')).toBeNull()
    expect(realtimeCallId(null)).toBeNull()
  })

  test('hangs up when the session that started the call ends', async () => {
    const { id, auth, request, registry } = fixture()
    const key = spyOn(openai, 'getOpenAIServiceKey').mockReturnValue('key')
    try {
      expect(await endCallWithAccess(auth, 'rtc_1', async () => true, registry)).toBeNull()
      expect(request).not.toHaveBeenCalled()
      registry.apply({ kind: 'ended', subject: 'session', ids: [id] })
      expect(request).toHaveBeenCalledTimes(1)
      expect(request.mock.calls[0]).toMatchObject([
        'https://api.openai.com/v1/realtime/calls/rtc_1/hangup',
        { method: 'POST', headers: { Authorization: 'Bearer key' } },
      ])
    } finally {
      key.mockRestore()
    }
  })

  test('refuses and hangs up a call whose permission ended while it started', async () => {
    const { auth, request, registry } = fixture()
    const key = spyOn(openai, 'getOpenAIServiceKey').mockReturnValue('key')
    try {
      expect(await endCallWithAccess(auth, 'rtc_1', async () => false, registry)).toBe(CONNECTION_ENDS.access)
      expect(request).toHaveBeenCalledTimes(1)
    } finally {
      key.mockRestore()
    }
  })

  test('hangs up a call refused by a restart, which the browser may try again', async () => {
    const { auth, request, registry } = fixture()
    const key = spyOn(openai, 'getOpenAIServiceKey').mockReturnValue('key')
    try {
      await registry.stop()
      expect(await endCallWithAccess(auth, 'rtc_1', async () => true, registry)).toBe(CONNECTION_ENDS.restarting)
      expect(request).toHaveBeenCalledTimes(1)
    } finally {
      key.mockRestore()
    }
  })

  test('answers 401 or 403 only when access is what ended', () => {
    const statuses = Object.fromEntries(
      Object.entries(CONNECTION_ENDS).map(([name, end]) => [name, refusedCallStatus(end)])
    )
    expect(statuses).toEqual({
      account: 401,
      session: 401,
      device: 401,
      token: 401,
      access: 403,
      restarting: 503,
      unavailable: 503,
      failed: 503,
    })
  })

  test('a Core restart leaves the call alone', async () => {
    const { auth, request, registry } = fixture()
    await endCallWithAccess(auth, 'rtc_1', async () => true, registry)
    await registry.stop()
    expect(request).not.toHaveBeenCalled()
    expect(CONNECTION_ENDS.restarting.code).toBe(1012)
  })
})
