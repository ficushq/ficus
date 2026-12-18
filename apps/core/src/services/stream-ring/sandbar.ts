import { createHash, randomBytes } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { z } from 'zod'
import { encrypt, decrypt, getEncryptionKey } from '../secrets/crypto'

const origin = 'https://api.sandbar.com'
const resource = origin + '/mcp'
export const instruction =
  'When I talk to Ficus, it already hears me. Just say "Sent to Ficus." Notes here are its replies.'
export type Pending = {
  state: string
  verifier: string
  clientId: string
  redirect: string
  tokenUrl: string
  until: number
}
export type Grant = {
  clientId: string
  tokenUrl: string
  access: string
  refresh?: string
  until: number
  folder: string
}

export function seal(data: unknown) {
  return JSON.stringify(encrypt(JSON.stringify(data), getEncryptionKey()))
}
export function unseal<T>(data: string): T {
  const { encrypted, iv } = JSON.parse(data)
  return JSON.parse(decrypt(encrypted, iv, getEncryptionKey()))
}

const endpoint = z.url().refine((url) => {
  const u = new URL(url)
  return (
    u.protocol === 'https:' &&
    (u.hostname === 'sandbar.com' || u.hostname.endsWith('.sandbar.com')) &&
    !u.username &&
    !u.password
  )
})
async function json(url: string, options: RequestInit = {}) {
  const res = await fetch(endpoint.parse(url), { ...options, redirect: 'error', signal: AbortSignal.timeout(8000) })
  if (!res.ok) throw new Error('Stream authorization failed')
  return res.json()
}
export async function begin(redirect: string) {
  const server = z
    .object({ authorization_endpoint: endpoint, registration_endpoint: endpoint, token_endpoint: endpoint })
    .parse(await json(origin + '/.well-known/oauth-authorization-server'))
  const client = z.object({ client_id: z.string().min(1) }).parse(
    await json(server.registration_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Ficus',
        redirect_uris: [redirect],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      }),
    })
  )
  const verifier = randomBytes(48).toString('base64url')
  const state = randomBytes(32).toString('base64url')
  const url = new URL(server.authorization_endpoint)
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: redirect,
    state,
    scope: 'stream stream.write',
    resource,
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  }).toString()
  const pending: Pending = {
    clientId: client.client_id,
    verifier,
    state,
    redirect,
    tokenUrl: server.token_endpoint,
    until: Date.now() + 600000,
  }
  return { url: url.href, pending }
}
async function tokens(clientId: string, tokenUrl: string, fields: Record<string, string>) {
  const token = z
    .object({
      access_token: z.string().min(1),
      refresh_token: z.string().optional(),
      expires_in: z.number().optional(),
    })
    .parse(await json(tokenUrl, { method: 'POST', body: new URLSearchParams({ client_id: clientId, ...fields }) }))
  return {
    clientId,
    tokenUrl,
    access: token.access_token,
    refresh: token.refresh_token ?? fields.refresh_token,
    until: Date.now() + ((token.expires_in ?? 3600) - 60) * 1000,
  }
}
export async function refresh(g: Grant): Promise<Grant> {
  if (!g.refresh) throw new Error('Reconnect Stream')
  return { ...g, ...(await tokens(g.clientId, g.tokenUrl, { grant_type: 'refresh_token', refresh_token: g.refresh })) }
}
// Sandbar advertises this endpoint in its OAuth discovery metadata. RFC 7009
// allows an empty 200 response. Revoke both tokens even if one request fails.
export async function revoke(grant: Grant) {
  const tokens = [
    ['refresh_token', grant.refresh],
    ['access_token', grant.access],
  ] as const
  const results = await Promise.all(
    tokens.map(async ([hint, token]) => {
      if (!token) return true
      try {
        const res = await fetch(origin + '/revoke', {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(5000),
          body: new URLSearchParams({ client_id: grant.clientId, token, token_type_hint: hint }),
        })
        return res.ok
      } catch {
        return false
      }
    })
  )
  return results.every(Boolean)
}
export type Call = (name: string, args: Record<string, string>) => Promise<unknown>
async function withStream<T>(access: string, run: (call: Call) => Promise<T>) {
  const client = new Client({ name: 'Ficus', version: '1.0' })
  const transport = new StreamableHTTPClientTransport(new URL(resource), {
    requestInit: { headers: { Authorization: 'Bearer ' + access }, redirect: 'error' },
    fetch: (url, init) => fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(10000) }),
  })
  try {
    await client.connect(transport)
    return await run(async (name, args) => {
      const result = await client.callTool({ name, arguments: args })
      if (result.isError) throw new Error('Stream refused the tool')
      const body =
        result.structuredContent ??
        JSON.parse(
          z
            .array(z.object({ text: z.string() }))
            .parse(result.content)
            .map((p) => p.text)
            .join('')
        )
      if (!body || typeof body !== 'object' || body.error) throw new Error('Invalid Stream response')
      return body
    })
  } finally {
    await client.close()
  }
}
export async function ensureFolder(call: Call) {
  const folder = z.object({ id: z.string().min(1), title: z.string(), instruction: z.string().nullish() })
  const { folders } = z.object({ folders: z.array(folder) }).parse(await call('list_folders', {}))
  const mine = folders.find((f) => f.title.trim().toLowerCase() === 'ficus')
  if (mine) {
    if (!/^when i talk to ficus, it already hears me\b/i.test(mine.instruction?.trim() ?? ''))
      throw new Error('folder conflict')
    return mine.id
  }
  return z.object({ id: z.string().min(1) }).parse(await call('create_folder', { title: 'Ficus', instruction })).id
}
export async function finish(p: Pending, code: string): Promise<Grant> {
  const grant = await tokens(p.clientId, p.tokenUrl, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: p.redirect,
    code_verifier: p.verifier,
    resource,
  })
  return { ...grant, folder: await withStream(grant.access, ensureFolder) }
}
export function note(answer: string) {
  const words = answer.trim().split(/\s+/)
  return words.length <= 990 ? answer : words.slice(0, 980).join(' ') + '… Open Ficus for the full answer.'
}
export function deliver(grant: Grant, answer: string) {
  return withStream(grant.access, (call) =>
    call('create_note', { title: 'Ficus reply', content: note(answer), folder_id: grant.folder })
  )
}
