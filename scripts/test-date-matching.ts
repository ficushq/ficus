/**
 * Test preload: make `toMatchObject` compare dates.
 *
 * Bun's `toMatchObject` walks the expected value's own properties. A `Date` has none, so any object
 * matched any expected `Date` and a time asserted that way was never checked (oven-sh/bun#44405, still
 * open in Bun 1.5.0). Every other matcher, including `toEqual`, `toHaveBeenCalledWith` and
 * `expect.objectContaining`, compares dates by value.
 *
 * Bun's own matcher still does all the work. It is given a copy of the expected value whose dates carry
 * their time as an own property, and every received `Date` answers that property through its prototype.
 * Replacing the dates with asymmetric matchers instead would not do: after a match, `toMatchObject`
 * writes those into the received object, and a test that reads the date next would get a matcher.
 *
 * Limits: a received `Date` from another realm (`node:vm`) never matches, and a `Date` inside an expected
 * `Map`, `Set` or `Error` is not reached, because `toMatchObject` does not compare those by value either.
 *
 * Every bunfig.toml preloads this file (.github/test-date-matching.test.ts checks that). Remove it once
 * the pinned Bun compares dates itself.
 */
import { expect } from 'bun:test'
import { types } from 'node:util'

const time = Symbol('time')
Object.defineProperty(Date.prototype, time, {
  configurable: true,
  get(this: Date) {
    return this.getTime()
  },
})

function dateWithTime(date: Date): Date {
  const value = date.getTime()
  return Object.defineProperty(new Date(value), time, { value, enumerable: true })
}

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

function withDateTimes(value: unknown, copies = new Map<object, object>()): unknown {
  if (types.isDate(value)) return dateWithTime(value)
  if (!isWalked(value)) return value
  const existing = copies.get(value)
  if (existing) return existing
  const copy: object = Array.isArray(value) ? new Array(value.length) : Object.create(Object.getPrototypeOf(value))
  copies.set(value, copy)
  for (const key of Reflect.ownKeys(value)) {
    if (Array.isArray(value) && key === 'length') continue
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!
    if ('value' in descriptor) descriptor.value = withDateTimes(descriptor.value, copies)
    Object.defineProperty(copy, key, descriptor)
  }
  return copy
}

type Matchers = { toMatchObject(expected: unknown): unknown }
const matchers = Object.getPrototypeOf(expect(undefined)) as Matchers
const bunToMatchObject = matchers.toMatchObject

matchers.toMatchObject = function toMatchObject(this: Matchers, expected: unknown) {
  return bunToMatchObject.call(this, containsDate(expected) ? withDateTimes(expected) : expected)
}
