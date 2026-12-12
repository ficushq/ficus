import type postgres from 'postgres'

export const WORK_STREAM_SCHEMA_CONTRACT = 'work-stream-assignees-v1'
export const WORK_STREAM_ASSIGNMENT_CONTRACT_MARKER = 'ficus_work_stream_assignment_contract_v1'

/** The updater reads these identities from the old and new release bindings, never from a confirmation flag. */
export interface WorkStreamSchemaFence {
  runtimeRole: string
  /** Retired NOLOGIN role that still owns the target and its existing schema. */
  ownerRole: string
  retiredRoles: string[]
  /** Cluster administrators or authentication lookups kept outside the Core runtime. */
  administrativeRoles?: string[]
}

export interface WorkStreamSchemaContract extends WorkStreamSchemaFence {
  database: { name: string; oid: number }
  backend: { pid: number; login: string; nonce: string; startedAt: string }
}

function droppedWorkStreamAssignmentStores(statement: string): Array<'work_streams' | 'work_stream_continuations'> {
  const stores = new Set<'work_streams' | 'work_stream_continuations'>()
  const alters =
    /\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:"?public"?\s*\.\s*)?"?(work_streams|work_stream_continuations)"?\s+DROP\s+COLUMN\s+(?:IF\s+EXISTS\s+)?"?assignee_agent_id"?(?![a-z_0-9])/gi
  for (const match of statement.matchAll(alters))
    stores.add(match[1]!.toLowerCase() === 'work_streams' ? 'work_streams' : 'work_stream_continuations')
  if (
    /\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:"?public"?\s*\.\s*)?"?work_stream_continuations"?(?![a-z_0-9])/i.test(
      statement
    )
  )
    stores.add('work_stream_continuations')
  return [...stores]
}

/** Validate the whole guarded import at both artifact build and migration time. */
export function workStreamAssignmentContractMigrations<T>(
  migrations: readonly T[],
  statementsOf: (migration: T) => readonly string[]
): Set<T> {
  const contracts = new Set<T>()
  for (const migration of migrations) {
    const statements = statementsOf(migration)
    const marked = statements.some((statement) => statement.includes(`AS "${WORK_STREAM_ASSIGNMENT_CONTRACT_MARKER}"`))
    const drops = new Set(statements.flatMap(droppedWorkStreamAssignmentStores))
    if (drops.size && !marked)
      throw new Error('Retiring a work stream assignment store requires the guarded assignment import')
    if (!marked) continue
    if (!drops.has('work_streams') || !drops.has('work_stream_continuations'))
      throw new Error('The assignment import must share the same migration with both legacy schema removals')
    contracts.add(migration)
  }
  if (contracts.size > 1) throw new Error('The work stream assignment import must run in exactly one migration')
  return contracts
}

/**
 * Fail closed at the DDL boundary, while the migrator still owns its reserved
 * connection. The updater must keep the old login identities retired and
 * must never expose the replacement login to an incompatible release. No
 * change of admission, passwords or grants is performed by the migrator.
 */
export async function assertWorkStreamSchemaContractFence(
  connection: postgres.ReservedSql,
  contract?: WorkStreamSchemaContract
): Promise<void> {
  if (
    !contract ||
    !contract.runtimeRole ||
    !contract.retiredRoles.includes(contract.ownerRole) ||
    !contract.retiredRoles.length ||
    contract.retiredRoles.includes(contract.runtimeRole)
  )
    throw new Error('Work stream schema contraction requires a verified updater fence')
  const administrators = contract.administrativeRoles ?? []
  if (
    administrators.includes(contract.runtimeRole) ||
    contract.retiredRoles.some((role) => administrators.includes(role))
  )
    throw new Error('Administrative access cannot include an old or new runtime login')

  // PostgreSQL hides backend details from the effective owner role while it
  // is different from the session login. Inspect as the reserving login and
  // restore the original DDL role on the same connection/transaction.
  const [role] = await connection<{ effective: string; login: string }[]>`
    SELECT current_user AS effective, session_user AS login`
  const restoreRole = role && role.effective !== role.login ? role.effective : undefined
  if (restoreRole) await connection`RESET ROLE`
  const [target] = await (async () => {
    try {
      return await connection<
        {
          open: boolean
          database_oid: string
          database_name: string
          backend_pid: number
          backend_started_at: string
          application_name: string
          session_role: string
          database_owner: string
          other_connections: boolean
          prepared_transactions: boolean
        }[]
      >`SELECT d.datallowconn AS open, d.oid::text AS database_oid, d.datname AS database_name,
    pg_backend_pid() AS backend_pid, current_setting('application_name') AS application_name,
    to_char(a.backend_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS backend_started_at,
    session_user AS session_role, pg_get_userbyid(d.datdba) AS database_owner,
    EXISTS (SELECT 1 FROM pg_stat_activity WHERE datid = d.oid AND pid <> pg_backend_pid()
      AND (backend_type IS NULL OR backend_type IN ('client backend', 'walsender'))) AS other_connections,
    EXISTS (SELECT 1 FROM pg_prepared_xacts WHERE database = d.datname) AS prepared_transactions
    FROM pg_database d JOIN pg_stat_activity a ON a.pid = pg_backend_pid()
    WHERE d.datname = current_database()`
    } finally {
      if (restoreRole) await connection.unsafe(`SET ROLE "${restoreRole.replaceAll('"', '""')}"`)
    }
  })()
  if (!target) throw new Error('The schema migrator cannot verify the database admission fence')
  if (
    !contract.backend ||
    !contract.database ||
    target.database_name !== contract.database.name ||
    target.database_oid !== String(contract.database.oid) ||
    target.backend_pid !== contract.backend.pid ||
    target.session_role !== contract.backend.login ||
    target.backend_started_at !== contract.backend.startedAt ||
    target.application_name !== `ficus-schema-contract:${contract.backend.nonce}`
  )
    throw new Error('The schema contract DDL connection does not match the reserved backend')
  if (target.open) throw new Error('The schema contract database admission is still open')
  if (target.other_connections) throw new Error('The schema contract database still has another connection')
  if (target.prepared_transactions) throw new Error('The schema contract database still has a prepared transaction')
  if (contract.retiredRoles.includes(target.session_role) || contract.runtimeRole === target.session_role)
    throw new Error('The schema migrator must use an identity separate from the old and new runtime logins')
  if (contract.ownerRole !== target.database_owner)
    throw new Error('The schema contract does not identify the retired database owner')

  const identities = [...new Set([contract.runtimeRole, ...contract.retiredRoles])]
  const roles = await connection.unsafe<{ role: string; login: boolean; connect: boolean }[]>(
    `SELECT rolname AS role, rolcanlogin AS login, has_database_privilege(oid, current_database(), 'CONNECT') AS connect
     FROM pg_roles WHERE rolname = ANY($1::text[])`,
    [identities]
  )
  if (roles.length !== identities.length || roles.some((role) => role.role !== contract.runtimeRole && role.login))
    throw new Error('The schema contract could not verify that every legacy runtime login was retired')
  const replacement = roles.find((role) => role.role === contract.runtimeRole)
  if (!replacement?.login || !replacement.connect)
    throw new Error('The schema contract replacement runtime login does not have database access')

  // Even a fully drained database is unsafe if an unknown API/worker login can
  // reconnect when admissions reopen. Explicit administrative and proxy-lookup
  // identities stay outside the serving release. pg_stat_activity exposes the
  // database and backend identity fields used here to a non-superuser.
  const unexpected = await connection.unsafe<{ present: boolean }[]>(
    `SELECT EXISTS (SELECT 1 FROM pg_roles
       WHERE rolcanlogin AND rolname <> session_user AND NOT (rolname = ANY($1::text[]))
       AND has_database_privilege(oid, current_database(), 'CONNECT')) AS present`,
    [[contract.runtimeRole, ...administrators]]
  )
  if (unexpected[0]?.present !== false)
    throw new Error('The schema contract database admits a runtime login the updater did not fence')
}
