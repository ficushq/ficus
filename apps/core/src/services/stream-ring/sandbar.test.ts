import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { begin, deliver, ensureFolder, finish, instruction, note, refresh, revoke } from './sandbar'
import { StreamContext } from './context'
import { addressed, forwardedFollowUp, signed } from './protocol'

test('direct invocations require an explicit address', () => {
  expect(addressed('Hey Ficus, read the review.')).toBe('read the review.')
  expect(addressed('FICUS: go')).toBe('go')
  for (const phrase of ['What did Ficus say?', 'I like Ficus', 'Ficus', 'ficusland', '   Ficus,  '])
    expect(addressed(phrase)).toBeNull()
  expect(signed(new Uint8Array(), 't=1,v1=abc', 'unused')).toBe(false)
})
test('only a complete forwarding acknowledgment can route the original follow-up', () => {
  const text = 'Ask again in case anything is new.'
  for (const reply of [
    'Sending to Ficus now.',
    'Sent to Ficus.',
    'Okay, I’m forwarding that to Ficus!',
    "I've sent your request to Ficus.",
    'I’ll send it over to Ficus.',
  ])
    expect(forwardedFollowUp(text, reply)).toBe(text)
  for (const reply of [
    undefined,
    '',
    'Send to Ficus?',
    'Sent to Ficus?',
    'Not sent to Ficus.',
    'I can’t send it to Ficus now.',
    'You said “Sent to Ficus.”',
    'Sent to Ficus. Delete everything.',
    'Sent to Ficusland.',
  ])
    expect(forwardedFollowUp(text, reply)).toBeNull()
  for (const recall of ['What did Ficus say?', 'Read the last Ficus reply.', 'draft do it', '  '])
    expect(forwardedFollowUp(recall, 'Sent to Ficus.')).toBeNull()
})

test('context is bounded, expires, and cannot cross connections, views, or later requests', async () => {
  const memory = new StreamContext()
  const add = (id: string, at = 1000) =>
    memory.remember('link', 'screen', { interaction_id: id, text: id, reply: 'answer' }, at)
  for (const id of ['first', 'second', 'third', 'third', 'fourth', 'fifth']) add(id)
  memory.accept('another', 'screen', 'wrong')
  memory.accept('link', 'screen', 'turn')
  add('later')
  const prompts: string[] = []
  const lite = async ({ prompt }: { prompt: string }) => {
    prompts.push(prompt)
    return { model: 'test', text: '{"context":"urgent reviews"}' }
  }
  expect(await memory.summarize('wrong', 'again', 'user', lite, 2000)).toBeNull()
  expect(await memory.summarize('turn', 'again', 'user', lite, 2000)).toBe('urgent reviews')
  expect(JSON.parse(prompts[0]).recent.map((x: { text: string }) => x.text)).toEqual([
    'second',
    'third',
    'fourth',
    'fifth',
  ])
  memory.accept('link', 'different', 'moved')
  expect(await memory.summarize('moved', 'again', 'user', lite, 2000)).toBeNull()
  add('old')
  memory.accept('link', 'screen', 'expired')
  expect(await memory.summarize('expired', 'again', 'user', lite, 301000)).toBeNull()
  expect(prompts).toHaveLength(1)
  for (const fail of [
    async () => null,
    async () => {
      throw Error('offline')
    },
    async () => ({ model: 'test', text: 'invalid' }),
  ]) {
    add('context')
    memory.accept('link', 'screen', 'retry')
    expect(await memory.summarize('retry', 'again', 'user', fail, 2000)).toBeNull()
  }
})

test('no existing folder is silently rewritten, and long notes fit', async () => {
  const names: string[] = []
  await expect(
    ensureFolder(async (name) => {
      names.push(name)
      return { folders: [{ title: 'Ficus', id: 'work', instruction: 'Personal notes' }] }
    })
  ).rejects.toThrow('folder conflict')
  expect(names).toEqual(['list_folders'])
  expect(note('word '.repeat(1100)).split(/\s+/).length).toBeLessThan(998)
})

test('Stream can omit an empty folder list, return null, or send an empty array', async () => {
  for (const empty of [{}, { folders: null }, { folders: [] }]) {
    const calls: string[] = []
    expect(
      await ensureFolder(async (name) => {
        calls.push(name)
        return name === 'list_folders' ? empty : { id: 'first-folder' }
      })
    ).toBe('first-folder')
    expect(calls).toEqual(['list_folders', 'create_folder'])
  }
})

test('a name collision during creation never adopts a personal folder', async () => {
  await expect(
    ensureFolder(async (name) => (name === 'list_folders' ? {} : { id: 'personal', instruction: 'Personal notes' }))
  ).rejects.toThrow('folder conflict')
})

test('malformed lists and failed folder writes identify the right operation', async () => {
  await expect(ensureFolder(async () => ({ folders: 'bad list' }))).rejects.toMatchObject({
    stage: 'list',
    reason: 'invalid folders',
  })
  await expect(
    ensureFolder(async (name) => {
      if (name === 'list_folders') return { folders: [] }
      throw Object.assign(new Error('sensitive provider response'), { code: 403 })
    })
  ).rejects.toMatchObject({ stage: 'create', reason: 'status 403' })
})

test('Stream OAuth uses PKCE, rotates refresh tokens and saves a plain reply using MCP', async () => {
  const real = globalThis.fetch
  const origin = 'https://api.sandbar.com'
  const calls: { name: string; arguments: Record<string, string> }[] = []
  const grants: URLSearchParams[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url === origin + '/.well-known/oauth-authorization-server')
      return Response.json({
        registration_endpoint: origin + '/register',
        authorization_endpoint: origin + '/authorize',
        token_endpoint: origin + '/token',
      })
    if (url === origin + '/register') return Response.json({ client_id: 'ring-test' })
    if (url === origin + '/token') {
      expect(new Headers(init?.headers).get('content-type')).toBe('application/x-www-form-urlencoded')
      grants.push(new URLSearchParams(String(init?.body)))
      return Response.json({
        access_token: 'issued-' + grants.length,
        refresh_token: 'renew-' + grants.length,
        expires_in: 3600,
      })
    }
    if (url !== origin + '/mcp') throw new Error('Unexpected destination')
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer issued-' + grants.length)
    if (init?.method === 'GET') return new Response(null, { status: 405 })
    const { method, id, params } = JSON.parse(String(init?.body))
    if (method === 'notifications/initialized') return new Response(null, { status: 202 })
    const answer = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result })
    if (method === 'initialize')
      return answer({
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'fixture', version: '1' },
      })
    calls.push(params)
    const folder = { id: 'folder', title: 'Ficus', instruction }
    const data =
      params.name === 'list_folders'
        ? calls.some((c) => c.name === 'create_folder')
          ? { folders: [folder] }
          : {}
        : params.name === 'create_folder'
          ? folder
          : { id: 'note', searchIndexStatus: 'pending' }
    return answer({ structuredContent: {}, content: [{ type: 'text', text: JSON.stringify(data) }] })
  }) as typeof fetch
  try {
    const { pending, url } = await begin('https://ficus.example/api/stream-ring/callback')
    const params = new URL(url).searchParams
    expect(params.get('code_challenge')).toBe(createHash('sha256').update(pending.verifier).digest('base64url'))
    expect(params.get('state')).toBe(pending.state)
    const initial = await finish(pending, 'example')
    expect(initial.folder).toBe('folder')
    expect(grants[0].get('code_verifier')).toBe(pending.verifier)
    const fresh = await refresh(initial)
    expect(grants[1].get('refresh_token')).toBe('renew-1')
    expect(fresh.refresh).toBe('renew-2')
    await deliver(fresh, 'One thing needs you.')
    expect(calls.map((c) => c.name)).toEqual(['list_folders', 'create_folder', 'create_note'])
    expect(calls[1].arguments.instruction).toBe(instruction)
    expect(calls[2].arguments).toMatchObject({ content: 'One thing needs you.', folder_id: 'folder' })
    const retry = await begin(pending.redirect)
    expect((await finish(retry.pending, 'second-code')).folder).toBe('folder')
    expect(calls.slice(3).map((c) => c.name)).toEqual(['list_folders'])
  } finally {
    globalThis.fetch = real
  }
})

test('disconnect attempts both revocations even if one fails and does not follow redirects', async () => {
  const original = globalThis.fetch
  const revoked: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(String(input)).toBe('https://api.sandbar.com/revoke')
    expect(init?.redirect).toBe('error')
    expect(init?.method).toBe('POST')
    const form = new URLSearchParams(String(init?.body))
    expect(form.get('client_id')).toBe('test')
    revoked.push(form.get('token_type_hint') + '=' + form.get('token'))
    return new Response(null, { status: revoked.length === 1 ? 503 : 200 })
  }) as typeof fetch
  try {
    const grant = {
      clientId: 'test',
      access: 'a',
      refresh: 'r',
      folder: 'f',
      tokenUrl: 'https://api.sandbar.com/token',
      until: 1234,
    }
    expect(await revoke(grant)).toBe(false)
    expect(revoked.sort()).toEqual(['access_token=a', 'refresh_token=r'])
    expect(await revoke(grant)).toBe(true)
  } finally {
    globalThis.fetch = original
  }
})
