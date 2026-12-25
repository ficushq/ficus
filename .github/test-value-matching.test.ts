import { expect, mock, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { runInNewContext } from 'node:vm'

// scripts/test-value-matching.ts makes toMatchObject compare dates, maps, errors and the like; .github/bunfig.toml preloads it here.

const root = resolve(import.meta.dir, '..')
const preload = join(root, 'scripts/test-value-matching.ts')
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

class CodeError extends Error {
  constructor(
    message: string,
    readonly code: string
  ) {
    super(message)
  }
}
const bytes = (...values: number[]) => new Uint8Array(values).buffer
const contents: Array<[name: string, value: () => object, different: () => object]> = [
  ['a map', () => new Map([['at', early()]]), () => new Map([['at', late()]])],
  ['a map with more entries', () => new Map([[1, 1]]), () => new Map()],
  ['a set', () => new Set([1, 2]), () => new Set([1, 3])],
  ['a regular expression', () => /a/, () => /b/],
  ['the flags of a regular expression', () => /a/, () => /a/i],
  ['an array buffer', () => bytes(1, 2), () => bytes(1, 3)],
  ['a boxed number', () => new Number(1), () => new Number(2)],
  ['a boxed string', () => new String('ab'), () => new String('ac')],
  ['a boxed boolean', () => new Boolean(true), () => new Boolean(false)],
  ['a boxed bigint', () => Object(1n), () => Object(2n)],
  ['the message of an error', () => new Error('a'), () => new Error('b')],
  ['the name of an error', () => new TypeError('a'), () => new RangeError('a')],
  ['the property of an error', () => new CodeError('a', 'x'), () => new CodeError('a', 'y')],
  ['the cause of an error', () => new Error('a', { cause: early() }), () => new Error('a', { cause: late() })],
  ['a value of another type', () => new Map(), () => new Set()],
]
test.each(contents)('toMatchObject compares %s', (_name, value, different) => {
  for (const wrap of [(entry: object) => entry, (entry: object) => ({ rows: [{ entry }] })]) {
    const received = wrap(value())
    expect(received).toMatchObject(wrap(value()))
    expect(received).not.toMatchObject(wrap(different()))
    expect(() => expect(received).toMatchObject(wrap(different()))).toThrow('expect(received)')
    // Matching changes neither side.
    expect(received).toEqual(wrap(value()))
  }
  expect({ entry: {} }).not.toMatchObject({ entry: value() })
  expect({ entry: null }).not.toMatchObject({ entry: value() })
})

test('an expected error stays partial, and matchers inside a map still work', () => {
  const received = { error: new CodeError('a', 'x') }
  expect(received).toMatchObject({ error: new Error('a') })
  expect({ error: new Error('a', { cause: 1 }) }).toMatchObject({ error: new Error('a') })
  expect({ error: { name: 'Error', message: 'a' } }).not.toMatchObject({ error: new Error('a') })
  expect({ error: new Error('a') }).toMatchObject({ error: { message: 'a' } })

  const map = new Map([['id', 'abc']])
  expect({ map }).toMatchObject({ map: new Map([['id', expect.any(String)]]) })
  expect({ map }).not.toMatchObject({ map: new Map([['id', expect.any(Number)]]) })
  expect(map.get('id')).toBe('abc')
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

test('every Bun test configuration preloads the value comparison', () => {
  const configs = files('*bunfig*.toml')
  expect(configs.length).toBeGreaterThan(10)
  const missing = configs.filter((file) => {
    const { test: settings } = Bun.TOML.parse(readFileSync(join(root, file), 'utf8')) as {
      test?: { preload?: string[] }
    }
    return !settings?.preload?.some((entry) => resolve(root, dirname(file), entry) === preload)
  })
  expect(missing, 'Add scripts/test-value-matching.ts to [test].preload in these files').toEqual([])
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
