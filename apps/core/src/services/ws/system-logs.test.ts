import { describe, expect, test } from 'bun:test'
import { Readable } from 'node:stream'
import { createSystemLogsWebSocketHandlers, getSystemLogsParams } from './system-logs'
import { SystemLogProviderError, type SystemLogProvider } from '../system-logs/types'

function ctx(url: string) {
  return { req: { url } } as any
}

describe('getSystemLogsParams', () => {
  test('defaults to all components with follow=true', () => {
    expect(getSystemLogsParams(ctx('http://x/ws/system/logs'))).toEqual({
      components: ['api', 'worker'],
      tailLines: 500,
      follow: true,
    })
  })

  test('accepts allowlisted components', () => {
    expect(getSystemLogsParams(ctx('http://x/ws/system/logs?component=api'))!.components).toEqual(['api'])
    expect(getSystemLogsParams(ctx('http://x/ws/system/logs?component=worker'))!.components).toEqual(['worker'])
    expect(getSystemLogsParams(ctx('http://x/ws/system/logs?component=all'))!.components).toEqual(['api', 'worker'])
  })

  test('rejects invalid components and path-like values', () => {
    expect(getSystemLogsParams(ctx('http://x/ws/system/logs?component=foo'))).toBeNull()
    expect(getSystemLogsParams(ctx('http://x/ws/system/logs?component=../../etc/passwd'))).toBeNull()
  })

  test('parses and clamps tailLines', () => {
    expect(getSystemLogsParams(ctx('http://x/ws/system/logs?tailLines=99999'))!.tailLines).toBe(5000)
    expect(getSystemLogsParams(ctx('http://x/ws/system/logs?tailLines=0'))!.tailLines).toBe(1)
    expect(getSystemLogsParams(ctx('http://x/ws/system/logs?tailLines=250'))!.tailLines).toBe(250)
  })

  test('defaults invalid tailLines to 500', () => {
    expect(getSystemLogsParams(ctx('http://x/ws/system/logs'))!.tailLines).toBe(500)
    expect(getSystemLogsParams(ctx('http://x/ws/system/logs?tailLines=abc'))!.tailLines).toBe(500)
  })

  test('parses follow query values', () => {
    expect(getSystemLogsParams(ctx('http://x/ws/system/logs'))!.follow).toBe(true)
    expect(getSystemLogsParams(ctx('http://x/ws/system/logs?follow=true'))!.follow).toBe(true)
    expect(getSystemLogsParams(ctx('http://x/ws/system/logs?follow=false'))!.follow).toBe(false)
    expect(getSystemLogsParams(ctx('http://x/ws/system/logs?follow=0'))!.follow).toBe(false)
  })
})

test('preserves a synchronous typed provider failure', async () => {
  const sent: string[] = []
  const closes: Array<[number, string]> = []
  const provider: SystemLogProvider = {
    name: 'file',
    stream() {
      throw new SystemLogProviderError('TARGET_NOT_FOUND', 'A configured system log file was not found.')
    },
  }
  const handlers = createSystemLogsWebSocketHandlers(
    { components: ['api'], tailLines: 10, follow: true },
    () => provider
  )
  const ws = {
    raw: {
      send(value: string) {
        sent.push(value)
      },
      close(code: number, reason: string) {
        closes.push([code, reason])
      },
    },
  }
  await handlers.onOpen?.({} as never, ws as never)
  const error = sent.map((value) => JSON.parse(value)).find((message) => message.type === 'error')
  expect(error).toEqual({
    type: 'error',
    code: 'TARGET_NOT_FOUND',
    message: 'A configured system log file was not found.',
  })
  expect(closes).toEqual([[4500, 'Failed to start log stream']])
})

describe('log search', () => {
  const lines = 'pool freeze one\nquiet\npool freeze two\npool freeze three\n'
  const fileProvider = (open: () => Promise<Readable>): SystemLogProvider => ({
    name: 'file',
    stream() {
      throw new Error('a search must not read the tail')
    },
    search: async () => [{ component: 'api', prefix: '', open }],
  })
  const provider = fileProvider(async () => Readable.from([Buffer.from(lines)]))

  function connect(query: string, from: SystemLogProvider, caller: string, messageTimeoutMs?: number) {
    const control: Array<Record<string, unknown>> = []
    const closes: number[] = []
    let output = ''
    const ws = {
      raw: {
        send(value: string | Buffer) {
          if (typeof value === 'string') control.push(JSON.parse(value))
          else output += value.toString()
        },
        close: (code: number) => closes.push(code),
      },
    }
    const params = getSystemLogsParams(ctx(`http://x/ws/system/logs?component=api&${query}`))!
    const handlers = createSystemLogsWebSocketHandlers(params, () => from, caller, messageTimeoutMs)
    const opened = Promise.resolve(handlers.onOpen?.({} as never, ws as never))
    return {
      control,
      closes,
      opened,
      output: () => output,
      send: async (data: unknown) => handlers.onMessage?.({ data } as never, ws as never),
      disconnect: () => handlers.onClose?.({} as never, ws as never),
    }
  }

  test('sends the newest matches, then says how many matched and that some were left out', async () => {
    const run = connect('follow=false&since=1h&grep=pool&tailLines=2', provider, 'user:a')
    await run.opened
    expect(run.output()).toBe('pool freeze two\npool freeze three\n')
    expect(run.closes).toEqual([1000])
    // The CLI relies on this field to tell a server that searches from one that ignores the options.
    expect(run.control[0]!.search).toMatchObject({ grep: true })
    expect(run.control[1]!.message).toContain('3 matching lines; OUTPUT CUT OFF: only the newest 2')
    expect(run.control[2]).toMatchObject({
      code: 'SEARCH_COMPLETE',
      truncated: true,
      timedOut: false,
      targets: [{ component: 'api', matched: 3, shown: 2, limitedBy: 'lines' }],
    })
  })

  test('allows one search at a time per caller and frees the slot when the caller leaves', async () => {
    const stuck = fileProvider(() => new Promise(() => {}))
    const first = connect('follow=false&since=1h', stuck, 'user:b')
    const second = connect('follow=false&since=1h', provider, 'user:b')
    const other = connect('follow=false&since=1h', provider, 'user:c')
    await Promise.all([second.opened, other.opened])
    expect(second.control.at(-1)).toMatchObject({ type: 'error', code: 'SEARCH_BUSY' })
    expect(second.closes).toEqual([4500])
    expect(other.closes).toEqual([1000])
    first.disconnect()
    await first.opened
    const again = connect('follow=false&since=1h', provider, 'user:b')
    await again.opened
    expect(again.closes).toEqual([1000])
  })

  test.each([
    ['follow=false&since=8d', '7 days'],
    ['follow=false&since=soon', 'Invalid since value'],
    ['follow=false&grep=(a)%5C1', 'Back-references'],
    ['follow=false&grep=pool(', 'not a valid extended regular expression'],
    ['since=1h', 'cannot follow'],
  ])('explains why %s is refused and keeps no slot', async (query, message) => {
    const run = connect(query, provider, 'user:d')
    await run.opened
    expect(run.control.at(-1)).toMatchObject({ type: 'error', code: 'SEARCH_INVALID' })
    expect(run.control.at(-1)!.message).toContain(message)
    expect(run.closes).toEqual([4500])
    const next = connect('follow=false&since=1h', provider, 'user:d')
    await next.opened
    expect(next.closes).toEqual([1000])
  })

  test('says so when the provider cannot search', async () => {
    const run = connect('follow=false&since=1h', { name: 'pm2', stream: () => ({ cancel() {} }) }, 'user:e')
    await run.opened
    expect(run.control.at(-1)).toMatchObject({ type: 'error', code: 'SEARCH_UNSUPPORTED' })
  })

  test('asks for a search that is announced in the URL and runs the one sent as a message', async () => {
    const run = connect('follow=false&search=message&tailLines=2', provider, 'user:f')
    await run.opened
    expect(run.control).toEqual([{ type: 'search-ready' }])
    await run.send(JSON.stringify({ type: 'search', since: '1h', grep: 'pool' }))
    expect(run.output()).toBe('pool freeze two\npool freeze three\n')
    expect(run.control[1]!.search).toMatchObject({ grep: true })
    expect(run.closes).toEqual([1000])
    await run.send(JSON.stringify({ type: 'search', since: '1h' }))
    expect(run.closes).toEqual([1000])
  })

  test.each([
    ['not json', 'not valid'],
    ['null', 'not valid'],
    ['{"grep":["pool"]}', 'not valid'],
    [JSON.stringify({ grep: 'x'.repeat(5000) }), 'not valid'],
    [Buffer.from('{}'), 'not valid'],
    ['{"since":"8d"}', '7 days'],
  ])('refuses the search message %p', async (data, message) => {
    const run = connect('follow=false&search=message', provider, 'user:g')
    await run.opened
    await run.send(data)
    expect(run.control.at(-1)).toMatchObject({ type: 'error', code: 'SEARCH_INVALID' })
    expect(run.control.at(-1)!.message).toContain(message)
    expect(run.closes).toEqual([4500])
  })

  test('closes when the announced search does not arrive, and ignores it afterwards', async () => {
    const run = connect('follow=false&search=message', provider, 'user:h', 1)
    while (run.closes.length === 0) await Bun.sleep(1)
    expect(run.control.at(-1)!.message).toContain('No log search was received')
    await run.send('{"since":"1h"}')
    expect(run.output()).toBe('')
    expect(run.closes).toEqual([4500])
  })
})
