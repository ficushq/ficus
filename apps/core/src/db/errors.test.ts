import { expect, test } from 'bun:test'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import {
  describeDatabaseError,
  describeFailure,
  getPostgresError,
  hasErrorCode,
  isDeadlockError,
  publicErrorMessage,
} from './errors'

test('reads only bounded PostgreSQL codes and constraint names from driver causes', () => {
  const driver = Object.assign(new Error('private'), { code: '23505', constraint_name: 'machines_name_unique' })
  const wrapped = new DrizzleQueryError('private SQL', ['private'], driver)
  expect(getPostgresError(driver)).toEqual({ code: '23505', constraint: 'machines_name_unique' })
  expect(getPostgresError(new Error('outer', { cause: wrapped }))).toEqual(getPostgresError(driver))
  expect(getPostgresError({ code: 'ECONNRESET' })).toBeUndefined()
  expect(getPostgresError({ code: 23505 })).toBeUndefined()
  expect(getPostgresError({ code: '23505', constraint_name: {} })).toEqual({ code: '23505' })
})

test('cause inspection terminates on cycles, excessive depth, primitives and accessors', () => {
  const cyclic: { cause?: unknown } = {}
  cyclic.cause = cyclic
  expect(getPostgresError(cyclic)).toBeUndefined()
  let deep: unknown = { code: '23505' }
  for (let i = 0; i < 10; i++) deep = { cause: deep }
  expect(getPostgresError(deep)).toBeUndefined()
  expect(getPostgresError(null)).toBeUndefined()
  expect(getPostgresError('23505')).toBeUndefined()
  expect(
    getPostgresError({
      get cause() {
        throw new Error('must not execute')
      },
    })
  ).toBeUndefined()
  expect(
    getPostgresError({
      get code() {
        throw new Error('must not execute')
      },
    })
  ).toBeUndefined()
})

test('public query errors are fixed summaries, even behind another wrapper', () => {
  const query = new DrizzleQueryError('private SQL', ['private'], new Error('private driver'))
  expect(publicErrorMessage(query)).toBe('Database query failed')
  expect(publicErrorMessage(new Error('outer private', { cause: query }))).toBe('Database query failed')
  expect(publicErrorMessage(new Error('Controlled validation error'))).toBe('Controlled validation error')
})

test('transport-code inspection is allowlisted and handles wrapped and cyclic errors', () => {
  const codes = new Set(['ECONNRESET'])
  expect(hasErrorCode(new Error('outer', { cause: { code: 'ECONNRESET' } }), codes)).toBe(true)
  expect(hasErrorCode({ code: 'private-code' }, codes)).toBe(false)
  const cycle: { cause?: unknown } = {}
  cycle.cause = cycle
  expect(hasErrorCode(cycle, codes)).toBe(false)
})

test('copied query messages remain private even when their typed wrapper or cause was lost', () => {
  expect(publicErrorMessage(new Error('Failed query: SQL_CANARY\nparams: VALUE_CANARY'))).toBe('Database query failed')
})

test('non-Error query strings and copied error records are safe without changing controlled messages', () => {
  expect(publicErrorMessage('Failed query: SQL_CANARY\nparams: VALUE_CANARY')).toBe('Database query failed')
  expect(publicErrorMessage({ message: 'Failed query: SQL_CANARY\nparams: VALUE_CANARY' })).toBe(
    'Database query failed'
  )
  expect(publicErrorMessage('Controlled error')).toBe('Controlled error')
  expect(publicErrorMessage({ message: 'Controlled error' })).toBe('Controlled error')
  expect(publicErrorMessage(undefined, 'Unknown error')).toBe('Unknown error')
})

test('keeps an empty ordinary Error message unchanged', () => {
  expect(publicErrorMessage(new Error())).toBe('')
})

test('describes the driver cause behind a query wrapper without its SQL, parameters or server text', () => {
  const driver = Object.assign(new Error('deadlock detected PRIVATE_SERVER_TEXT'), {
    code: '40P01',
    detail: 'Process 1 waits for ShareLock PRIVATE_DETAIL',
  })
  const query = new DrizzleQueryError('update "agents" set PRIVATE_SQL', ['PRIVATE_PARAM'], driver)
  expect(describeDatabaseError(query)).toBe('SQLSTATE 40P01 deadlock_detected')
  const text = describeFailure(new Error('outer', { cause: query }))
  expect(text).toBe('Database query failed (SQLSTATE 40P01 deadlock_detected)')
  expect(text).not.toContain('PRIVATE')
  expect(isDeadlockError(query)).toBe(true)
  expect(isDeadlockError(new DrizzleQueryError('q', [], Object.assign(new Error('x'), { code: '23505' })))).toBe(false)
})

test('names constraints, unknown SQLSTATEs and transport codes, and nothing else', () => {
  const unique = Object.assign(new Error('private'), { code: '23505', constraint_name: 'agents_pkey' })
  expect(describeDatabaseError(new DrizzleQueryError('q', ['v'], unique))).toBe(
    'SQLSTATE 23505 unique_violation constraint agents_pkey'
  )
  expect(describeDatabaseError({ code: 'XX000' })).toBe('SQLSTATE XX000')
  const teardown = Object.assign(new Error('private'), { code: 'CONNECTION_DESTROYED' })
  expect(describeFailure(new DrizzleQueryError('q', ['v'], teardown))).toBe(
    'Database query failed (driver CONNECTION_DESTROYED)'
  )
  expect(describeDatabaseError(new Error('outer', { cause: { code: 'EPIPE' } }))).toBe('driver EPIPE')
  expect(describeDatabaseError({ code: 'private-code' })).toBeUndefined()
  expect(describeDatabaseError(new Error('plain'))).toBeUndefined()
  expect(describeFailure(new Error('Controlled error'))).toBe('Controlled error')
})
