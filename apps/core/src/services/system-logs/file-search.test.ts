import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openFileRange } from './file-search'

let dir: string
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ficus-log-search-'))
})
afterAll(() => rm(dir, { recursive: true, force: true }))

async function range(content: string, since: string, until: string): Promise<string> {
  const path = join(dir, `${crypto.randomUUID()}.log`)
  await writeFile(path, content)
  const stream = await openFileRange(path, { sinceMs: Date.parse(since), untilMs: Date.parse(until) })
  return Buffer.concat(await stream.toArray()).toString()
}

describe('openFileRange', () => {
  test('selects by the line timestamp and keeps a stack trace with its line', async () => {
    const log = [
      '2026-12-25T10:00:00.000Z [a] before',
      '    at before (x.ts:1)',
      '2026-12-25T11:00:00.000Z [a] first',
      '    at first (x.ts:1)',
      '\x1b[90m2026-12-25T11:30:00.000Z\x1b[0m [a] coloured',
      '2026-12-25T12:00:00.001Z [a] after',
      '    at after (x.ts:1)',
    ].join('\n')
    expect(await range(log, '2026-12-25T11:00:00Z', '2026-12-25T12:00:00Z')).toBe(
      '2026-12-25T11:00:00.000Z [a] first\n    at first (x.ts:1)\n' +
        '\x1b[90m2026-12-25T11:30:00.000Z\x1b[0m [a] coloured\n'
    )
  })

  test('finds an exact range in the middle of a large file', async () => {
    const start = Date.parse('2026-12-24T00:00:00Z')
    const filler = 'x'.repeat(150)
    const line = (second: number) => `${new Date(start + second * 1000).toISOString()} [a] ${second} ${filler}\n`
    let log = ''
    for (let second = 0; second < 80_000; second++) log += line(second)
    const found = await range(log, '2026-12-24T15:00:00Z', '2026-12-24T15:00:02Z')
    expect(found).toBe(line(54_000) + line(54_001) + line(54_002))
    expect(await range(log, '2026-12-24T00:00:00Z', '2026-12-24T00:00:00Z')).toBe(line(0))
    expect(await range(log, '2026-12-26T00:00:00Z', '2026-12-27T00:00:00Z')).toBe('')
  })

  test('returns nothing for an empty file', async () => {
    expect(await range('', '2026-12-24T00:00:00Z', '2026-12-25T00:00:00Z')).toBe('')
  })

  test('refuses a log without timestamps instead of finding nothing', async () => {
    await expect(range('[a] one\n[a] two\n', '2026-12-24T00:00:00Z', '2026-12-25T00:00:00Z')).rejects.toThrow(
      'no timestamps'
    )
  })
})
