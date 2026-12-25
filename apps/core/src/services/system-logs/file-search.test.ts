import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findPart, openFileRange } from './file-search'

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

  test('reads only a small part of a large file', async () => {
    const start = Date.parse('2026-12-24T00:00:00Z')
    const path = join(dir, 'large.log')
    const line = (second: number) => `${new Date(start + second * 1000).toISOString()} ${'x'.repeat(975)}\n`
    await writeFile(path, Array.from({ length: 30_000 }, (_, second) => line(second)).join(''))
    const file = await open(path)
    try {
      const { size } = await file.stat()
      const part = await findPart(file, size, '2026-12-24T04:00:00.000Z', '2026-12-24T04:00:10.000Z')
      expect(part.start).toBeLessThan(size * 0.48)
      expect(part.end).toBeGreaterThan(size * 0.48)
      expect(part.end - part.start).toBeLessThan(size / 10)
    } finally {
      await file.close()
    }
  })

  // Each case lists stretches of log as [first second, last second]; a stretch starting lower is a clock set back.
  test.each([
    [
      'a long way',
      [
        [0, 30_000],
        [10_000, 40_000],
      ],
    ],
    [
      'a little',
      [
        [0, 25_100],
        [24_900, 40_000],
      ],
    ],
    [
      'just after the range began',
      [
        [0, 25_020],
        [5_000, 40_000],
      ],
    ],
    [
      'while the log was past the range',
      [
        [0, 40_000],
        [24_000, 25_030],
      ],
    ],
    [
      'after running ahead for a while',
      [
        [0, 10_000],
        [30_000, 38_000],
        [10_000, 40_000],
      ],
    ],
  ] as Array<[string, Array<[number, number]>]>)(
    'misses nothing when the clock was set back %s',
    async (_, stretches) => {
      const start = Date.parse('2026-12-24T00:00:00Z')
      const filler = 'x'.repeat(450)
      const [since, until] = [25_000, 25_050]
      const all: string[] = []
      const expected: string[] = []
      for (const [first, last] of stretches) {
        for (let second = first; second <= last; second++) {
          const line = `${new Date(start + second * 1000).toISOString()} [a] ${all.length} ${filler}\n`
          all.push(line)
          if (second >= since && second <= until) expected.push(line)
        }
      }
      const iso = (second: number) => new Date(start + second * 1000).toISOString()
      expect(await range(all.join(''), iso(since), iso(until))).toBe(expected.join(''))
    }
  )

  test('returns nothing for an empty file', async () => {
    expect(await range('', '2026-12-24T00:00:00Z', '2026-12-25T00:00:00Z')).toBe('')
  })

  test('refuses a log without timestamps instead of finding nothing', async () => {
    await expect(range('[a] one\n[a] two\n', '2026-12-24T00:00:00Z', '2026-12-25T00:00:00Z')).rejects.toThrow(
      'no timestamps'
    )
  })
})
