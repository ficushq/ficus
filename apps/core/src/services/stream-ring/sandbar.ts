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
  if (!res.ok) throw Object.assign(new Error('Stream authorization failed'), { code: res.status })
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
      refresh_token: z.string().nullish(),
      expires_in: z.number().optional(),
    })
    .parse(
      await json(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: clientId, ...fields }),
      })
    )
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
      // Stream's reference client reads the JSON text blocks. An empty
      // structuredContent envelope must not hide the actual result or an error.
      const text = z
        .array(z.object({ text: z.string().optional() }))
        .parse(result.content)
        .map((p) => p.text ?? '')
        .join('')
        .trim()
      const body = text.startsWith('{') || !result.structuredContent ? JSON.parse(text) : result.structuredContent
      if (!body || typeof body !== 'object' || Array.isArray(body) || body.error)
        throw new Error('Invalid Stream response')
      return body
    })
  } finally {
    await client.close()
  }
}
const setupProblems = {
  token: 'Sandbar could not exchange the sign-in code. Try connecting again.',
  mcp: 'Signed in, but Ficus could not open the Stream MCP connection. Try connecting again.',
  list: 'Signed in, but Ficus could not read your Stream folders. Try connecting again.',
  create: 'Signed in, but Ficus could not create the Ficus folder in Stream. Check folder permissions and reconnect.',
}

// Provider and SDK errors can contain credentials or private notes. Expose only
// a known operation, numeric protocol status, or an expected schema field.
export class StreamSetupError extends Error {
  constructor(
    readonly stage: keyof typeof setupProblems,
    readonly reason: string
  ) {
    super(setupProblems[stage])
  }
}
async function setupStep<T>(stage: keyof typeof setupProblems, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (err) {
    if (err instanceof StreamSetupError || (err instanceof Error && err.message === 'folder conflict')) throw err
    let reason = 'request failed'
    if (err instanceof z.ZodError) {
      const field = err.issues[0]?.path.at(-1)
      const safeFields = [
        'access_token',
        'refresh_token',
        'expires_in',
        'folders',
        'title',
        'instruction',
        'id',
        'text',
      ]
      reason = typeof field === 'string' && safeFields.includes(field) ? 'invalid ' + field : 'invalid response'
    } else if (err instanceof Error && 'code' in err && Number.isInteger(err.code)) reason = 'status ' + err.code
    else if (err instanceof SyntaxError) reason = 'invalid JSON'
    else if (err instanceof Error && ['Stream refused the tool', 'Invalid Stream response'].includes(err.message))
      reason = err.message
    throw new StreamSetupError(stage, reason)
  }
}
export async function ensureFolder(call: Call) {
  const folder = z.object({ id: z.string().min(1), title: z.string(), instruction: z.string().nullish() })
  // Stream can omit the repeated field when there are no folders. Keep
  // rejecting malformed lists so a bad response can't mask a conflict.
  const { folders } = await setupStep('list', async () =>
    z.object({ folders: z.array(folder).nullish() }).parse(await call('list_folders', {}))
  )
  const mine = folders?.find((f) => f.title.trim().toLowerCase() === 'ficus')
  // create_folder returns the existing folder when the name is already
  // taken. Check its instruction too, including races with list_folders.
  const target =
    mine ??
    (await setupStep('create', async () =>
      folder.pick({ id: true, instruction: true }).parse(await call('create_folder', { title: 'Ficus', instruction }))
    ))
  if (
    (mine || 'instruction' in target) &&
    !/^when i talk to ficus, it already hears me\b/i.test(target.instruction?.trim() ?? '')
  )
    throw new Error('folder conflict')
  return target.id
}
export async function finish(p: Pending, code: string): Promise<Grant> {
  const grant = await setupStep('token', () =>
    tokens(p.clientId, p.tokenUrl, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: p.redirect,
      code_verifier: p.verifier,
      resource,
    })
  )
  return { ...grant, folder: await setupStep('mcp', () => withStream(grant.access, ensureFolder)) }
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
