/**
 * Account names are labels that a person picks an account by, so they are unique per provider
 * (`uq_integration_connections_provider_display_name`). A name that the provider supplies gets a
 * number when it is taken; a name that a person typed is refused instead.
 */
import { getPostgresError } from '../../db/errors'

const MAX_NAME_LENGTH = 200
const NAME_INDEX = 'uq_integration_connections_provider_display_name'

export class IntegrationConnectionNameTakenError extends Error {
  readonly code = 'name_taken'

  constructor(
    readonly displayName: string,
    options?: { cause: unknown }
  ) {
    super(`An account named “${displayName}” already exists. Choose another name.`, options)
    this.name = 'IntegrationConnectionNameTakenError'
  }
}

export function isConnectionNameTaken(error: unknown): boolean {
  const failure = getPostgresError(error)
  return failure?.code === '23505' && failure.constraint === NAME_INDEX
}

export function normalizeConnectionName(name: string): string {
  return name.trim().slice(0, MAX_NAME_LENGTH)
}

function numberedName(name: string, number: number): string {
  const ending = ` (${number})`
  return `${name.slice(0, MAX_NAME_LENGTH - ending.length)}${ending}`
}

/** `name`, or the first of `name (2)`, `name (3)`, ... that is not in `taken`. */
export function firstFreeConnectionName(name: string, taken: Iterable<string>): string {
  const existing = new Set(taken)
  if (!existing.has(name)) return name
  for (let number = 2; number < 10_000; number += 1) {
    const value = numberedName(name, number)
    if (!existing.has(value)) return value
  }
  throw new Error('Connection display name unavailable')
}

/**
 * The name an account should have after a reconnect. `providerName` equal to the current name without
 * the ending Ficus added means that nobody renamed the account, so the current name stays. Ficus adds
 * a number (`firstFreeConnectionName`), and migration 0135 added `(<squad> <id prefix>)`.
 */
export function reconnectedConnectionName(current: { id: string; displayName: string }, providerName: string): string {
  const name = normalizeConnectionName(providerName)
  if (!name) return current.displayName
  const number = /\(([1-9]\d*)\)$/.exec(current.displayName)?.[1]
  if (number && Number(number) >= 2 && current.displayName === numberedName(name, Number(number)))
    return current.displayName
  if (
    current.displayName.startsWith(`${name.slice(0, 120)} (`) &&
    current.displayName.endsWith(` ${current.id.slice(0, 8)})`)
  )
    return current.displayName
  return name
}
