/**
 * Test preload: make `toMatchObject` compare dates.
 *
 * Bun's `toMatchObject` walks the expected value's own properties. A `Date` has none, so any object
 * matched any expected `Date` and a time asserted that way was never checked (oven-sh/bun#44405, still
 * open in Bun 1.5.0). Every other matcher, including `toEqual`, `toHaveBeenCalledWith` and
 * `expect.objectContaining`, compares dates by value.
 *
 * Each `Date` in the expected value is replaced with an asymmetric matcher for the same time before
 * Bun's own matcher runs, so partial matching, `.not`, `.resolves`, `.rejects`, `expect.assertions` and
 * failure locations stay Bun's. A `Date` inside an expected `Map`, `Set` or `Error` is not reached:
 * Bun does not compare those by value in `toMatchObject` either.
 *
 * Every bunfig.toml with a `[test]` section preloads this file (.github/test-date-matching.test.ts
 * checks that). Remove it once the pinned Bun compares dates itself.
 */
import { expect } from 'bun:test'
import { types } from 'node:util'

expect.extend({
  toEqualDate(received: unknown, expected: Date) {
    return {
      pass: types.isDate(received) && Object.is(received.getTime(), expected.getTime()),
      message: () => `Expected date: ${String(expected)}\nReceived: ${String(received)}`,
    }
  },
})
const dateMatcher = (date: Date) =>
  (expect as unknown as { toEqualDate(expected: Date): unknown }).toEqualDate(new Date(date.getTime()))

/** Arrays and objects whose own properties Bun compares; not Bun's matchers, maps, sets, errors, ... */
function isWalked(value: unknown): value is object {
  return Array.isArray(value) || Object.prototype.toString.call(value) === '[object Object]'
}

/** Own data property values. Getters are left to Bun, so an assertion never runs one an extra time. */
function ownValues(value: object): unknown[] {
  return Reflect.ownKeys(value).map((key) => Object.getOwnPropertyDescriptor(value, key)?.value as unknown)
}

function containsDate(value: unknown, seen = new Set<object>()): boolean {
  if (types.isDate(value)) return true
  if (!isWalked(value) || seen.has(value)) return false
  seen.add(value)
  return ownValues(value).some((entry) => containsDate(entry, seen))
}

function withDateMatchers(value: unknown, copies = new Map<object, object>()): unknown {
  if (types.isDate(value)) return dateMatcher(value)
  if (!isWalked(value)) return value
  const existing = copies.get(value)
  if (existing) return existing
  const copy: object = Array.isArray(value) ? new Array(value.length) : Object.create(Object.getPrototypeOf(value))
  copies.set(value, copy)
  for (const key of Reflect.ownKeys(value)) {
    if (Array.isArray(value) && key === 'length') continue
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!
    if ('value' in descriptor) descriptor.value = withDateMatchers(descriptor.value, copies)
    Object.defineProperty(copy, key, descriptor)
  }
  return copy
}

type Matchers = { toEqual(expected: unknown): unknown; toMatchObject(expected: unknown): unknown }
const matchers = Object.getPrototypeOf(expect(undefined)) as Matchers
const bunToMatchObject = matchers.toMatchObject

matchers.toMatchObject = function toMatchObject(this: Matchers, expected: unknown) {
  // Bun only accepts a plain expected value at the top level, not a matcher.
  if (types.isDate(expected)) return this.toEqual(expected)
  return bunToMatchObject.call(this, containsDate(expected) ? withDateMatchers(expected) : expected)
}
