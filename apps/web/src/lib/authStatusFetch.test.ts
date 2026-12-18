import { describe, expect, test } from 'bun:test'
import { describeAuthStatusError, fetchAuthStatus, isAuthStatus } from './authStatusFetch'

const validStatus = {
  authEnabled: true,
  mode: 'passkey',
  hasUsers: true,
  hasAdminUser: true,
  emailConfigured: false,
  canSelfRegister: true,
}

const answer = (res: Response | (() => Promise<Response>)) =>
  (async () => (typeof res === 'function' ? res() : res)) as unknown as typeof fetch

describe('fetchAuthStatus', () => {
  test('a valid status is returned as-is', async () => {
    const result = await fetchAuthStatus('/api/auth/status', { fetchImpl: answer(Response.json(validStatus)) })
    expect(result).toEqual({ ok: true, status: validStatus as never })
  })

  test('a network failure is offline', async () => {
    const fetchImpl = (async () => {
      throw new TypeError('Failed to fetch')
    }) as unknown as typeof fetch
    expect(await fetchAuthStatus('/x', { fetchImpl })).toEqual({ ok: false, error: { kind: 'offline' } })
  })

  test('a request that never answers times out', async () => {
    const fetchImpl = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      })) as unknown as typeof fetch
    expect(await fetchAuthStatus('/x', { fetchImpl, timeoutMs: 5 })).toEqual({ ok: false, error: { kind: 'timeout' } })
  })

  test('an HTML 502 from a proxy reports the status without the page body', async () => {
    const html = new Response('<html><body>502 Bad Gateway</body></html>', {
      status: 502,
      headers: { 'Content-Type': 'text/html' },
    })
    expect(await fetchAuthStatus('/x', { fetchImpl: answer(html) })).toEqual({
      ok: false,
      error: { kind: 'http', status: 502, reason: undefined },
    })
  })

  test('a JSON 503 reports the status and the server reason', async () => {
    const res = Response.json({ error: 'Database unavailable' }, { status: 503 })
    expect(await fetchAuthStatus('/x', { fetchImpl: answer(res) })).toEqual({
      ok: false,
      error: { kind: 'http', status: 503, reason: 'Database unavailable' },
    })
  })

  test('a long or multi-line server reason is flattened and shortened', async () => {
    const res = Response.json({ error: `line one\nline two ${'x'.repeat(400)}` }, { status: 500 })
    const result = await fetchAuthStatus('/x', { fetchImpl: answer(res) })
    if (result.ok || result.error.kind !== 'http') throw new Error('expected an http error')
    expect(result.error.reason).not.toContain('\n')
    expect(result.error.reason!.length).toBeLessThanOrEqual(160)
  })

  test("the service worker's 503 while the device is offline reads as offline", async () => {
    const res = Response.json({ error: 'Offline and no cached data available' }, { status: 503 })
    expect(await fetchAuthStatus('/x', { fetchImpl: answer(res), isOnline: () => false })).toEqual({
      ok: false,
      error: { kind: 'offline' },
    })
  })

  test('a 200 JSON error object is not a status (and never means auth disabled)', async () => {
    const res = Response.json({ error: 'Internal error' })
    expect(await fetchAuthStatus('/x', { fetchImpl: answer(res) })).toEqual({ ok: false, error: { kind: 'invalid' } })
  })

  test('a 200 HTML page (an SPA fallback) is not a status', async () => {
    const res = new Response('<!doctype html><html></html>', { headers: { 'Content-Type': 'text/html' } })
    expect(await fetchAuthStatus('/x', { fetchImpl: answer(res) })).toEqual({ ok: false, error: { kind: 'invalid' } })
  })

  test('a status missing its mode is not a status', async () => {
    const res = Response.json({ ...validStatus, mode: undefined })
    expect(await fetchAuthStatus('/x', { fetchImpl: answer(res) })).toEqual({ ok: false, error: { kind: 'invalid' } })
  })
})

describe('isAuthStatus', () => {
  test('requires authEnabled, a known mode and hasUsers', () => {
    expect(isAuthStatus(validStatus)).toBe(true)
    expect(isAuthStatus({ ...validStatus, authEnabled: 'false' })).toBe(false)
    expect(isAuthStatus({ ...validStatus, mode: 'magic' })).toBe(false)
    expect(isAuthStatus({ ...validStatus, hasUsers: undefined })).toBe(false)
    expect(isAuthStatus(null)).toBe(false)
    expect(isAuthStatus([])).toBe(false)
  })
})

describe('describeAuthStatusError', () => {
  test('names the HTTP status and any reason', () => {
    expect(describeAuthStatusError({ kind: 'http', status: 502 })).toContain('HTTP 502')
    expect(describeAuthStatusError({ kind: 'http', status: 503, reason: 'Database unavailable' })).toContain(
      'Database unavailable'
    )
    expect(describeAuthStatusError({ kind: 'timeout' })).toContain('too long')
    expect(describeAuthStatusError({ kind: 'offline' })).toContain("Couldn't connect")
  })
})
