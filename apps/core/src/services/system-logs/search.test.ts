import { describe, expect, test } from 'bun:test'
import { Readable } from 'node:stream'
import type { LogSearch } from '@ficus/shared'
import {
  describeLogSearch,
  MAX_SEARCH_LINE_BYTES,
  NewestLines,
  openCommandLog,
  searchSystemLogs,
  type LogSearchLimits,
} from './search'
import type { LogSearchSource, SystemLogProvider } from './types'

const RANGE: LogSearch = { sinceMs: Date.parse('2026-12-25T00:00:00Z'), untilMs: Date.parse('2026-12-25T18:00:00Z') }
const never = new AbortController().signal

function source(open: LogSearchSource['open'], prefix = '', component: 'api' | 'worker' = 'api'): LogSearchSource {
  return { component, prefix, open }
}
const text = (value: string) => source(async () => Readable.from([Buffer.from(value)]))

function search(
  sources: LogSearchSource[],
  options: { grep?: string; tail?: number; signal?: AbortSignal; limits?: LogSearchLimits } = {}
) {
  const provider: SystemLogProvider = {
    name: 'fake',
    stream: () => ({ cancel() {} }),
    search: async () => sources,
  }
  const range = options.grep === undefined ? RANGE : { ...RANGE, grep: options.grep }
  return searchSystemLogs(provider, ['api'], range, options.tail ?? 500, options.signal ?? never, options.limits)
}
const shown = (result: Awaited<ReturnType<typeof search>>, index = 0) =>
  Buffer.concat(result.targets[index]!.lines).toString()

/** Endless log lines, to show that a limit ends the search. */
function endless(line: string) {
  let destroyed = false
  const open = async () =>
    new Readable({
      read() {
        setImmediate(() => this.push(Buffer.from(line)))
      },
      destroy(error, callback) {
        destroyed = true
        callback(error)
      },
    })
  return { open, isDestroyed: () => destroyed }
}

describe('searchSystemLogs', () => {
  test('filters before the line limit and counts every match', async () => {
    const lines = Array.from({ length: 20_000 }, (_, i) => `line ${i} ${i % 100 === 0 ? 'pool freeze' : 'ok'}\n`)
    const result = await search([text(lines.join(''))], { grep: 'pool (freeze|stall)', tail: 3 })
    expect(shown(result)).toBe('line 19700 pool freeze\nline 19800 pool freeze\nline 19900 pool freeze\n')
    expect(result.targets[0]).toMatchObject({ total: 200, limitedBy: 'lines' })
    expect(result.timedOut).toBe(false)
  })

  test('joins lines split across chunks, multi-byte characters included', async () => {
    const bytes = Buffer.from('pool café one\nother\npool café two')
    const chunks = Array.from(bytes, (_, i) => bytes.subarray(i, i + 1))
    const opened = source(async () => Readable.from(chunks), '[api] ')
    expect(shown(await search([opened], { grep: 'café' }))).toBe('[api] pool café one\n[api] pool café two\n')
  })

  test('passes the pattern as data, never as options or shell text', async () => {
    const log = text('a $(touch /tmp/x); `id` b\n--help me\nplain\n')
    expect(shown(await search([log], { grep: '\\$\\(touch .*`id`' }))).toBe('a $(touch /tmp/x); `id` b\n')
    expect(shown(await search([text('--help me\nplain\n')], { grep: '--help' }))).toBe('--help me\n')
  })

  test('reports a pattern grep refuses, even with plenty left to read', async () => {
    const log = endless('some log line that is long enough to fill the pipe\n'.repeat(500))
    const failure = await search([source(log.open)], { grep: 'pool(' }).catch((error) => error)
    expect(failure.code).toBe('SEARCH_INVALID')
    expect(failure.message).toContain('not a valid extended regular expression')
    expect(log.isDestroyed()).toBe(true)
  })

  test('finds nothing without failing', async () => {
    const result = await search([text('one\ntwo\n')], { grep: 'three' })
    expect(result.targets[0]).toMatchObject({ total: 0, limitedBy: null, empty: false })
  })

  test('keeps the output within the size limit, shared between targets', async () => {
    const log = `${'x'.repeat(99)}\n`.repeat(100)
    const result = await search([text(log), text(log)], { limits: { maxOutputBytes: 2000 } })
    for (const target of result.targets) {
      expect(target.lines).toHaveLength(10)
      expect(target).toMatchObject({ total: 100, limitedBy: 'size' })
    }
  })

  test.each([undefined, 'line'])('stops at the time limit and keeps what it found (grep %p)', async (grep) => {
    const log = endless('2026-12-25T01:00:00.000Z line\n')
    const result = await search([source(log.open)], { grep, limits: { maxDurationMs: 150 } })
    expect(result.timedOut).toBe(true)
    expect(result.targets[0]!.total).toBeGreaterThan(0)
    expect(result.targets[0]!.last).toBe('2026-12-25T01:00:00.000Z')
    expect(log.isDestroyed()).toBe(true)
  })

  test('the time limit also covers a target that never opens', async () => {
    const result = await search([source(() => new Promise(() => {}))], { limits: { maxDurationMs: 50 } })
    expect(result.timedOut).toBe(true)
  })

  test('a disconnected caller ends the search', async () => {
    const caller = new AbortController()
    const log = endless('line\n')
    const running = search([source(log.open)], { grep: 'line', signal: caller.signal })
    caller.abort()
    expect((await running).timedOut).toBe(false)
    expect(log.isDestroyed()).toBe(true)
  })

  test('one failed target fails the search and stops the other', async () => {
    const log = endless('line\n')
    const broken = source(async () => {
      throw new Error('gone')
    })
    await expect(search([source(log.open), broken])).rejects.toThrow('gone')
    while (!log.isDestroyed()) await Bun.sleep(1)
  })

  test('says so when the provider cannot search', async () => {
    const provider: SystemLogProvider = { name: 'pm2', stream: () => ({ cancel() {} }) }
    const failure = await searchSystemLogs(provider, ['api'], RANGE, 10, never).catch((error) => error)
    expect(failure.code).toBe('SEARCH_UNSUPPORTED')
    expect(failure.message).toContain('pm2 log provider cannot search')
  })
})

describe('NewestLines', () => {
  test('cuts an overlong line and keeps the next one whole', () => {
    const lines = new NewestLines(10, 1024 * 1024)
    lines.push(Buffer.from('y'.repeat(MAX_SEARCH_LINE_BYTES)))
    lines.push(Buffer.from('more\nnext\n'))
    const [long, next] = lines.finish().map(String)
    expect(long).toBe(`${'y'.repeat(MAX_SEARCH_LINE_BYTES)} [line cut]\n`)
    expect(next).toBe('next\n')
  })
})

describe('openCommandLog', () => {
  const read = async (stream: Readable) => Buffer.concat(await stream.toArray()).toString()

  test('returns everything a command wrote, also when it is read slowly', async () => {
    const stream = openCommandLog(['seq', '1', '100000'], { failureMessage: 'failed' })
    let last = ''
    let bytes = 0
    for await (const chunk of stream) {
      bytes += chunk.length
      last = chunk.toString()
      if (bytes < 200_000) await Bun.sleep(1)
    }
    expect(bytes).toBe(588_895)
    expect(last.endsWith('\n100000\n')).toBe(true)
  })

  test('reads both outputs of a container without mixing inside a line', async () => {
    const script = 'printf "out-"; printf "err\\n" >&2; printf "line\\n"'
    const both = await read(openCommandLog(['sh', '-c', script], { stderrIsLog: true, failureMessage: 'failed' }))
    expect(both.split('\n').sort()).toEqual(['', 'err', 'out-line'])
    expect(await read(openCommandLog(['sh', '-c', script], { failureMessage: 'failed' }))).toBe('out-line\n')
  })

  test('fails with the public message and keeps the cause for the server log', async () => {
    const causes: unknown[] = []
    const options = {
      failureMessage: 'Unable to read.',
      reportDiagnostic: (_: string, cause: unknown) => causes.push(cause),
    }
    await expect(read(openCommandLog(['sh', '-c', 'echo secret >&2; exit 3'], options))).rejects.toThrow(
      'Unable to read.'
    )
    expect(causes).toEqual(['secret\n'])
    await expect(read(openCommandLog(['/nonexistent/journalctl'], options))).rejects.toThrow('Unable to read.')
  })

  test('destroying the stream ends the command', async () => {
    const stream = openCommandLog(['sh', '-c', 'echo $$; exec sleep 600'], { failureMessage: 'failed' })
    const pid = Number(String(await new Promise((resolve) => stream.once('data', resolve))))
    stream.destroy()
    const alive = () => {
      try {
        return process.kill(pid, 0)
      } catch {
        return false
      }
    }
    while (alive()) await Bun.sleep(5)
  })
})

describe('describeLogSearch', () => {
  const target = {
    component: 'api' as const,
    prefix: '',
    lines: [Buffer.from('a\n')],
    total: 1,
    limitedBy: null,
    empty: false,
    first: '2026-12-25T00:00:01.000Z',
    last: '2026-12-25T17:59:59.000Z',
  }

  test('states the count and the time span that was read', () => {
    const result = { targets: [target], timedOut: false, durationMs: 10 }
    expect(describeLogSearch(result, { ...RANGE, grep: 'a' }, 500)).toEqual([
      '[api] 1 matching line. The log lines read run from 2026-12-25T00:00:01.000Z to 2026-12-25T17:59:59.000Z.',
    ])
  })

  test('says when lines were left out and when the range was not finished', () => {
    const cut = { ...target, total: 900, limitedBy: 'lines' as const }
    const messages = describeLogSearch({ targets: [cut], timedOut: true, durationMs: 45_000 }, RANGE, 1)
    expect(messages[0]).toContain('900 lines; OUTPUT CUT OFF: only the newest 1')
    expect(messages[1]).toContain('SEARCH INCOMPLETE')
    expect(messages[1]).toContain('45 seconds')
  })

  test('tells an empty log apart from no match', () => {
    const none = { ...target, lines: [], total: 0, first: null, last: null }
    const messages = (empty: boolean) =>
      describeLogSearch({ targets: [{ ...none, empty }], timedOut: false, durationMs: 1 }, RANGE, 1)[0]
    expect(messages(true)).toContain('no lines at all in this range')
    expect(messages(false)).toBe('[api] 0 lines.')
  })
})
