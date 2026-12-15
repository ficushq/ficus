import { timingSafeEqual } from 'node:crypto'
import { digest, exact, isDigest } from './bundle'
import { readJson, securityHeaders } from './http'
import type { Runner } from './runner'
import { loginPage, ui } from './ui'

function json(body: unknown, status = 200) {
  return Response.json(body, { status, headers: securityHeaders })
}
const empty = (status: number) => new Response(null, { status, headers: securityHeaders })
const text = (body: string, type: string) =>
  new Response(body, { headers: { ...securityHeaders, 'content-type': `${type}; charset=utf-8` } })

export function createApp({
  runner,
  origin,
  ownerDigest,
  operatorDigests,
}: {
  runner: Runner
  origin: string
  ownerDigest: string
  operatorDigests: string[]
}) {
  if (
    !isDigest(ownerDigest) ||
    operatorDigests.length === 0 ||
    operatorDigests.length > 16 ||
    !operatorDigests.every(isDigest) ||
    new Set([ownerDigest, ...operatorDigests]).size !== operatorDigests.length + 1
  ) {
    throw new Error('Invalid role configuration')
  }
  const host = new URL(origin).host
  const owners = [Buffer.from(ownerDigest, 'hex')]
  const operators = operatorDigests.map((hash) => Buffer.from(hash, 'hex'))
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    if ((request.headers.get('host') ?? url.host) !== host || url.search) return empty(404)
    const source = request.headers.get('origin')
    if ((source !== null && source !== origin) || request.headers.get('sec-fetch-site') === 'cross-site')
      return empty(403)
    const { pathname } = url
    if (request.method === 'GET') {
      if (pathname === '/')
        return text(
          '<!doctype html><html lang="en"><meta charset="UTF-8"><title>Workspace evals</title><h1>Workspace evals</h1><ul><li><a href="./owner/">Owner</a></li><li><a href="./operator/">Operator</a></li></ul></html>',
          'text/html'
        )
      if (pathname === '/owner/' || pathname === '/operator/')
        return text(loginPage(pathname === '/owner/', runner.verification), 'text/html')
      if (pathname === '/ui.js') return text(ui, 'text/javascript')
    }
    const grants = pathname.startsWith('/owner/') ? owners : pathname.startsWith('/operator/') ? operators : undefined
    if (!grants) return empty(404)
    const token = request.headers.get('x-app-auth') ?? ''
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return empty(403)
    const hash = Buffer.from(digest(token), 'hex')
    if (!grants.some((grant) => timingSafeEqual(grant, hash))) return empty(403)

    // The outer proxy supplies only app access. This role check is required before reading any secret body.
    if (request.method === 'GET' && pathname === '/owner/session') return json({ loaded: runner.hasKey() })
    if (request.method === 'GET' && pathname === '/operator/status') return json(runner.report())
    if (request.method === 'DELETE' && pathname === '/owner/key' && !request.body) {
      runner.clearKey()
      return empty(204)
    }
    if (request.method === 'POST' && pathname === '/operator/cancel' && !request.body) return empty(runner.cancel())
    if (request.method === 'POST' && ['/owner/key', '/operator/run'].includes(pathname)) {
      if (request.headers.get('content-type') !== 'application/json') return empty(415)
      let body: unknown
      try {
        body = await readJson(request, 512)
      } catch {
        return empty(400)
      }
      if (pathname === '/owner/key') return empty(exact(body, ['key']) ? runner.setKey(body.key) : 400)
      return empty(exact(body, ['job']) && typeof body.job === 'string' ? runner.admit(body.job) : 400)
    }
    return empty(404)
  }
}
