import { expect, mock, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { runInNewContext } from 'node:vm'

// scripts/test-date-matching.ts makes toMatchObject compare dates; .github/bunfig.toml preloads it here.

const root = resolve(import.meta.dir, '..')
const preload = join(root, 'scripts/test-date-matching.ts')
const early = () => new Date('2026-01-01T00:00:00.000Z')
const late = () => new Date('2026-01-01T00:00:00.001Z')

function files(pattern: string): string[] {
  const listed = Bun.spawnSync(['git', 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', pattern], {
    cwd: root,
  })
  if (listed.exitCode !== 0) throw new Error(`git ls-files failed: ${listed.stderr.toString()}`)
  return listed.stdout
    .toString()
    .split('\0')
    .filter((file) => file && existsSync(join(root, file)))
}

const cases: Array<[name: string, value: (date: Date) => object]> = [
  ['the value itself', (date) => date],
  ['a field', (date) => ({ at: date })],
  ['a nested object', (date) => ({ row: { at: date } })],
  ['an object in an array', (date) => ({ rows: [{ at: date }] })],
  ['an array at the top', (date) => [{ at: date }]],
  ['an array of dates', (date) => ({ times: [date] })],
  ['an object without a prototype', (date) => ({ row: Object.assign(Object.create(null), { at: date }) })],
]
test.each(cases)('toMatchObject compares a date in %s', (_name, value) => {
  expect(value(early())).toMatchObject(value(early()))
  expect(value(early())).not.toMatchObject(value(late()))
  expect(() => expect(value(early())).toMatchObject(value(late()))).toThrow('expect(received)')
  expect(() => expect(value(early())).not.toMatchObject(value(early()))).toThrow()
})

test('toMatchObject compares dates of class instances, of another realm and in mock calls', () => {
  class Row {
    constructor(readonly at: Date) {}
  }
  expect(new Row(early())).toMatchObject(new Row(early()))
  expect(new Row(early())).not.toMatchObject(new Row(late()))

  const foreign = runInNewContext('new Date(time)', { time: early().getTime() }) as Date
  expect(foreign instanceof Date).toBe(false)
  expect({ at: early() }).toMatchObject({ at: foreign })
  expect({ at: late() }).not.toMatchObject({ at: foreign })

  const send = mock((_: object) => {})
  send({ at: early() })
  expect(send.mock.calls).toMatchObject([[{ at: early() }]])
  expect(send.mock.calls).not.toMatchObject([[{ at: late() }]])
})

test('toMatchObject compares dates of settled promises', async () => {
  await expect(Promise.resolve({ at: early() })).resolves.toMatchObject({ at: early() })
  await expect(Promise.resolve({ at: early() })).resolves.not.toMatchObject({ at: late() })
  const failure = () => Promise.reject(Object.assign(new Error('late'), { at: early() }))
  await expect(failure()).rejects.toMatchObject({ at: early() })
  await expect(failure()).rejects.not.toMatchObject({ at: late() })
})

test('only a date matches an expected date', () => {
  for (const at of [{}, null, undefined, early().getTime(), early().toISOString(), new Date(NaN)])
    expect({ at }).not.toMatchObject({ at: early() })
  expect({}).not.toMatchObject({ at: early() })
})

test('a matched object keeps its dates, and a failure shows both', () => {
  const received = { at: early(), rows: [{ at: early() }] }
  expect(received).toMatchObject({ at: early(), rows: [{ at: early() }] })
  expect(received).toStrictEqual({ at: early(), rows: [{ at: early() }] })
  expect(received.at.getTime()).toBe(early().getTime())
  expect(() => expect(received).toMatchObject({ at: late() })).toThrow(late().toISOString())
  expect(() => expect(received).toMatchObject({ at: late() })).toThrow(early().toISOString())
})

test('the rest of the assertion is as partial and as strict as before', () => {
  expect.assertions(8)
  const expected = { at: early(), row: { id: 1 }, name: expect.stringContaining('a') }
  const { at, row } = expected
  expect({ at: early(), row: { id: 1, extra: true }, name: 'abc', extra: true }).toMatchObject(expected)
  expect({ at: early(), row: { id: 2 }, name: 'abc' }).not.toMatchObject(expected)
  expect({ at: early(), row: { id: 1 }, name: 'xyz' }).not.toMatchObject(expected)
  expect([{ at: early() }, 2]).not.toMatchObject([{ at: early() }])
  expect({ at: early() }).not.toMatchObject({ at: early(), missing: undefined })
  // The caller's expected value is not changed.
  expect(expected.at).toBe(at)
  expect(expected.row).toBe(row)

  const cycle: { at: Date; self?: object } = { at: early() }
  cycle.self = cycle
  expect({ at: early(), self: cycle }).toMatchObject(cycle)
})

test('every Bun test configuration preloads the date comparison', () => {
  const configs = files('*bunfig*.toml')
  expect(configs.length).toBeGreaterThan(10)
  const missing = configs.filter((file) => {
    const { test: settings } = Bun.TOML.parse(readFileSync(join(root, file), 'utf8')) as {
      test?: { preload?: string[] }
    }
    return !settings?.preload?.some((entry) => resolve(root, dirname(file), entry) === preload)
  })
  expect(missing, 'Add scripts/test-date-matching.ts to [test].preload in these files').toEqual([])
})

test('every workspace with tests has its own Bun test configuration', () => {
  // Bun reads bunfig.toml from the working directory only, so a package without one gets no preload.
  const missing = files('*/package.json')
    .filter((file) => /^(?:apps|packages)\/[^/]+\/package\.json$/.test(file))
    .filter((file) => {
      const { scripts } = JSON.parse(readFileSync(join(root, file), 'utf8')) as { scripts?: Record<string, string> }
      return Object.keys(scripts ?? {}).some((name) => /^test(?::|$)/.test(name))
    })
    .map((file) => join(dirname(file), 'bunfig.toml'))
    .filter((file) => !existsSync(join(root, file)))
  expect(missing).toEqual([])
})
