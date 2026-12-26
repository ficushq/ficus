/**
 * Test preload: make `toMatchObject` compare dates, maps, sets, regular expressions, errors, array
 * buffers and boxed primitives.
 *
 * Bun's `toMatchObject` walks the expected value's own enumerable properties. These types keep their
 * content elsewhere, so any object matched an expected `Date` and a time asserted that way was never
 * checked (oven-sh/bun#44405, still open in Bun 1.5.0). Other matchers, including `toEqual`,
 * `toHaveBeenCalledWith` and `expect.objectContaining`, compare them by value.
 *
 * Bun's own matcher still does all the work. It is given a copy of the expected value in which each of
 * these values carries its content as an own property, and a received value answers that property through
 * its prototype. The content is compared as `toEqual` does; an error by name, message and, when one is
 * expected, cause, so extra properties of a received error are still allowed.
 *
 * Bun writes asymmetric matchers into the object it matched, so one is only ever used inside the wrapper
 * that the prototype property creates for each read, never in the received value itself.
 *
 * A received value from another realm (`node:vm`) never matches one of these, because its prototype does
 * not have the property.
 *
 * Every bunfig.toml preloads this file (.github/test-value-matching.test.ts checks that). Remove it once
 * the pinned Bun compares these values itself.
 */
import { expect } from 'bun:test'
import { types } from 'node:util'

const content = Symbol('content')

function answerContent(prototype: object, read: (value: unknown) => object) {
  Object.defineProperty(prototype, content, {
    configurable: true,
    get(this: unknown) {
      return read(this)
    },
  })
}
for (const { prototype } of [
  Date,
  Map,
  Set,
  RegExp,
  ArrayBuffer,
  SharedArrayBuffer,
  Number,
  String,
  Boolean,
  BigInt,
  Symbol,
])
  answerContent(prototype, (value) => ({ wrapper: { value } }))
answerContent(Error.prototype, (error) => {
  const { name, message, cause } = error as Error
  return { name, message, cause }
})

/** A value whose content Bun does not see: a new one of the same type and content. Otherwise undefined. */
function copyByContent(value: unknown): object | undefined {
  if (types.isDate(value)) return new Date(value.getTime())
  if (types.isMap(value)) return new Map(value)
  if (types.isSet(value)) return new Set(value)
  if (types.isRegExp(value)) return new RegExp(value)
  if (types.isAnyArrayBuffer(value)) return value.slice(0)
  if (types.isBoxedPrimitive(value)) return Object((value as object).valueOf())
  if (types.isNativeError(value)) return Object.setPrototypeOf(new Error(), Object.getPrototypeOf(value))
  return undefined
}

function expectedContent(value: object, copies: Map<object, object>): object {
  if (!types.isNativeError(value)) return { wrapper: expect.objectContaining({ value }) }
  const { name, message } = value
  return Object.hasOwn(value, 'cause') ? { name, message, cause: withContent(value.cause, copies) } : { name, message }
}

/** Arrays and objects whose own properties Bun compares; not Bun's matchers, promises, ... */
function isWalked(value: unknown): value is object {
  return Array.isArray(value) || Object.prototype.toString.call(value) === '[object Object]'
}

/** Own data property values. Getters are left to Bun, so an assertion never runs one an extra time. */
function ownValues(value: object): unknown[] {
  return Reflect.ownKeys(value).map((key) => Object.getOwnPropertyDescriptor(value, key)?.value as unknown)
}

function needsContent(value: unknown, seen = new Set<object>()): boolean {
  if (copyByContent(value)) return true
  if (!isWalked(value) || seen.has(value)) return false
  seen.add(value)
  return ownValues(value).some((entry) => needsContent(entry, seen))
}

function withContent(value: unknown, copies = new Map<object, object>()): unknown {
  if (typeof value !== 'object' || value === null) return value
  const existing = copies.get(value)
  if (existing) return existing
  const contentCopy = copyByContent(value)
  if (!contentCopy && !isWalked(value)) return value
  const copy: object =
    contentCopy ?? (Array.isArray(value) ? new Array(value.length) : Object.create(Object.getPrototypeOf(value)))
  copies.set(value, copy)
  for (const key of Reflect.ownKeys(value)) {
    // Set by the copy already and not redefinable: an array's length, a boxed string's characters.
    if (Object.getOwnPropertyDescriptor(copy, key)?.configurable === false) continue
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!
    if ('value' in descriptor) descriptor.value = withContent(descriptor.value, copies)
    Object.defineProperty(copy, key, descriptor)
  }
  if (contentCopy) Object.defineProperty(copy, content, { value: expectedContent(value, copies), enumerable: true })
  return copy
}

type Matchers = { toMatchObject(expected: unknown): unknown }
const matchers = Object.getPrototypeOf(expect(undefined)) as Matchers
const bunToMatchObject = matchers.toMatchObject

matchers.toMatchObject = function toMatchObject(this: Matchers, expected: unknown) {
  return bunToMatchObject.call(this, needsContent(expected) ? withContent(expected) : expected)
}
