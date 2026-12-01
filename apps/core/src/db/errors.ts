import { DrizzleQueryError } from 'drizzle-orm/errors'

export const DATABASE_QUERY_FAILED = 'Database query failed'

/** Inspect data properties only: arbitrary caught values may contain unsafe getters. */
function ownData(value: object, key: string): unknown {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    return descriptor && 'value' in descriptor ? descriptor.value : undefined
  } catch {
    return undefined
  }
}

function errorChain(error: unknown): object[] {
  const nodes: object[] = []
  const seen = new Set<object>()
  let current = error
  while (current !== null && typeof current === 'object' && nodes.length < 8 && !seen.has(current)) {
    seen.add(current)
    nodes.push(current)
    current = ownData(current, 'cause')
  }
  return nodes
}

/** Preserve SQLSTATE handling through Drizzle wrappers without returning SQL, values or driver details. */
export function getPostgresError(error: unknown): { code: string; constraint?: string } | undefined {
  for (const node of errorChain(error)) {
    const code = ownData(node, 'code')
    if (typeof code !== 'string' || !/^[0-9A-Z]{5}$/.test(code)) continue
    const constraint = ownData(node, 'constraint_name')
    return { code, ...(typeof constraint === 'string' ? { constraint } : {}) }
  }
  return undefined
}

/** Match driver/transport codes through the same bounded chain; no error payload escapes. */
export function hasErrorCode(error: unknown, codes: ReadonlySet<string>): boolean {
  return errorChain(error).some((node) => {
    const code = ownData(node, 'code')
    return typeof code === 'string' && codes.has(code)
  })
}

export function isDatabaseQueryError(error: unknown): boolean {
  return errorChain(error).some((node) => node instanceof DrizzleQueryError)
}

/** Keep existing domain messages; query errors contain SQL and parameters and must never be returned verbatim. */
export function publicErrorMessage(error: unknown, fallback?: string): string {
  if (isDatabaseQueryError(error)) return DATABASE_QUERY_FAILED
  const ownMessage = error !== null && typeof error === 'object' ? ownData(error, 'message') : undefined
  const message =
    error instanceof Error ? error.message : typeof ownMessage === 'string' ? ownMessage : (fallback ?? String(error))
  // Some adapters copy/stringify the message and lose the typed wrapper/cause.
  return message.includes('Failed query: ') ? DATABASE_QUERY_FAILED : message
}

/** Condition names for the SQLSTATEs an execution's database writes are expected to meet. */
const SQLSTATE_NAMES: Record<string, string> = {
  '40001': 'serialization_failure',
  '40P01': 'deadlock_detected',
  '55P03': 'lock_not_available',
  '57014': 'query_canceled',
  '57P01': 'admin_shutdown',
  '25P02': 'in_failed_sql_transaction',
  '23505': 'unique_violation',
  '23503': 'foreign_key_violation',
  '23502': 'not_null_violation',
  '23514': 'check_violation',
  '08006': 'connection_failure',
  '53300': 'too_many_connections',
}

/** A SQLSTATE: five upper-case letters or digits, at least one of them a digit. */
const SQLSTATE = /^(?=.*[0-9])[0-9A-Z]{5}$/

/** Transport-level codes postgres.js and the socket layer put on a driver error. */
const DRIVER_CODE = /^(?:CONNECTION_[A-Z_]+|E[A-Z]{3,15})$/

/**
 * A safe, one-line description of the database error behind `error`, for logs and
 * failure text: the SQLSTATE and its condition name, the constraint name, or the
 * driver's transport code (CONNECTION_DESTROYED, ECONNRESET). Never the SQL, the
 * parameters, the server message or its detail, which can all carry row values.
 * Undefined when the cause chain holds no such code.
 */
export function describeDatabaseError(error: unknown): string | undefined {
  for (const node of errorChain(error)) {
    const code = ownData(node, 'code')
    if (typeof code !== 'string') continue
    // Every SQLSTATE has a digit; a five-letter errno such as EPIPE does not.
    if (SQLSTATE.test(code)) {
      const constraint = ownData(node, 'constraint_name')
      return [`SQLSTATE ${code}`, SQLSTATE_NAMES[code], typeof constraint === 'string' && `constraint ${constraint}`]
        .filter(Boolean)
        .join(' ')
    }
    if (DRIVER_CODE.test(code)) return `driver ${code}`
  }
  return undefined
}

/**
 * The failure text to log or show for an error that may wrap a database query:
 * {@link publicErrorMessage} plus {@link describeDatabaseError}'s safe cause, so
 * "Database query failed" still says why it failed.
 */
export function describeFailure(error: unknown): string {
  const message = publicErrorMessage(error)
  const cause = describeDatabaseError(error)
  return cause && !message.includes(cause) ? `${message} (${cause})` : message
}

/** Whether Postgres chose this transaction as a deadlock victim (it was rolled back in full). */
export function isDeadlockError(error: unknown): boolean {
  return getPostgresError(error)?.code === '40P01'
}
