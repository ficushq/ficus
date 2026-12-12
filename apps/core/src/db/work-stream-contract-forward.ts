import type postgres from 'postgres'
import type { MigrationMeta } from 'drizzle-orm/migrator'
import { dirname, join } from 'node:path'
import {
  adoptWorkStreamContractArtifact,
  advanceWorkStreamContract,
  initializeForwardWorkStreamContract,
  readWorkStreamContract,
  type WorkStreamContractRecord,
} from './work-stream-contract-phase'
import { assertContractedWorkStreamSchema, assertReopenedWorkStreamContract } from './work-stream-contract-session'
import { workStreamAssignmentContractMigrations } from './work-stream-contract-marker'
import { verifyContractedMigrationJournal, verifyContractedServingDatabase } from './work-stream-serving-schema'

export const forwardContractPath = (primary: string) => join(dirname(primary), 'core-schema-contract-forward.json')

export async function readForwardContract(primary: string) {
  const record = await readWorkStreamContract(forwardContractPath(primary))
  if (record && (!record.baseOperationId || !record.migratorRole))
    throw new Error('The forward schema record does not identify its active base and scoped migration login')
  return record
}

function sameRelease(left: WorkStreamContractRecord, right: WorkStreamContractRecord) {
  return (
    left.operationId === right.operationId &&
    left.artifact.sha === right.artifact.sha &&
    left.artifact.digest === right.artifact.digest &&
    left.database.name === right.database.name &&
    left.database.oid === right.database.oid
  )
}

/** The hold survives process death and database reopening. Only the adopted candidate may start. */
export async function assertForwardReleaseEligible(primary: string, active: WorkStreamContractRecord) {
  const pending = await readForwardContract(primary)
  if (pending && (pending.phase !== 'reopened' || !sameRelease(active, pending)))
    throw new Error('Core start is held by a forward schema migration')
}

type Candidate = Pick<WorkStreamContractRecord, 'operationId' | 'artifact'>

async function forwardBase(primary: string, candidate: Candidate) {
  const active = await readWorkStreamContract(primary)
  if (!active || active.phase !== 'active' || active.operationId === candidate.operationId)
    throw new Error('The compatible upgrade requires a different operation on an active schema floor')
  return active
}

/** An invalid candidate must not arm a hold or require the controller to retire anything. */
export async function checkForwardContract(
  connection: postgres.ReservedSql,
  primary: string,
  candidate: Candidate,
  migrations: MigrationMeta[]
) {
  const active = await forwardBase(primary, candidate)
  await assertForwardReleaseEligible(primary, active)
  await assertReopenedWorkStreamContract(connection, active)
  await verifyForwardMigrationBase(connection, migrations)
}

export async function prepareForwardContract(
  connection: postgres.ReservedSql,
  primary: string,
  candidate: Candidate,
  expectedRole: string,
  migrations: MigrationMeta[]
) {
  const active = await forwardBase(primary, candidate)
  const [scope] = await connection.unsafe<{ role: string; allowed: boolean }[]>(
    `SELECT session_user AS role,
       pg_get_userbyid(d.datdba) = $3 AND pg_has_role(r.oid, d.datdba, 'MEMBER') AND r.rolcanlogin
       AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
       AND r.rolconnlimit = 1 AS allowed
     FROM pg_database d JOIN pg_roles r ON r.rolname = session_user
     WHERE d.datname = current_database() AND d.datname = $1 AND d.oid = $2`,
    [active.database.name, active.database.oid, active.fence.ownerRole]
  )
  if (
    !scope?.allowed ||
    scope.role !== expectedRole ||
    scope.role === active.fence.runtimeRole ||
    active.fence.retiredRoles.includes(scope.role) ||
    active.fence.administrativeRoles?.includes(scope.role)
  )
    throw new Error('The compatible upgrade requires a distinct scoped migration login for the exact database')
  // Recheck on the migration connection before arming the hold. The exact
  // prefix is checked again under the closed reservation before any DDL.
  await connection.unsafe(`SET ROLE "${active.fence.ownerRole.replaceAll('"', '""')}"`)
  try {
    await verifyForwardMigrationBase(connection, migrations)
  } finally {
    await connection`RESET ROLE`
  }
  const record: WorkStreamContractRecord = {
    ...active,
    ...candidate,
    baseOperationId: active.operationId,
    migratorRole: scope.role,
    reservedBackend: undefined,
    phase: 'reserving',
  }
  await initializeForwardWorkStreamContract(forwardContractPath(primary), active, record)
  return record
}

/** A completed contraction must already be in the exact applied journal before any forward DDL. */
export async function verifyForwardMigrationBase(connection: postgres.ReservedSql, migrations: MigrationMeta[]) {
  const contracts = workStreamAssignmentContractMigrations(migrations, ({ sql }) => sql)
  const throughContract = migrations.findIndex((migration) => contracts.has(migration)) + 1
  if (throughContract === 0) throw new Error('The forward candidate does not carry the contracted migration floor')
  await assertContractedWorkStreamSchema(connection)
  await verifyContractedMigrationJournal(connection, migrations, throughContract)
}

/** The runtime proves durable retirement without assuming migration or owner privileges. */
export async function finalizeForwardContract(
  connection: postgres.ReservedSql,
  primary: string,
  candidate: Candidate & { nonce: string },
  migrations: MigrationMeta[]
) {
  const active = await readWorkStreamContract(primary)
  const pending = await readForwardContract(primary)
  if (
    !active ||
    !['active', 'reopened'].includes(active.phase) ||
    !pending ||
    !['committed', 'reopened'].includes(pending.phase) ||
    pending.operationId !== candidate.operationId ||
    pending.artifact.sha !== candidate.artifact.sha ||
    pending.artifact.digest !== candidate.artifact.digest ||
    pending.reservedBackend?.nonce !== candidate.nonce ||
    pending.database.name !== active.database.name ||
    pending.database.oid !== active.database.oid ||
    JSON.stringify(pending.fence) !== JSON.stringify(active.fence) ||
    (active.operationId !== pending.baseOperationId && !sameRelease(active, pending))
  )
    throw new Error('The forward migration completion does not match the requested operation and release')
  await assertReopenedWorkStreamContract(connection, active)
  const [role] = await connection<{ retired: boolean; connected: boolean }[]>`
    SELECT NOT r.rolcanlogin AS retired,
      EXISTS (SELECT FROM pg_stat_activity a WHERE a.usesysid = r.oid) AS connected
    FROM pg_roles r WHERE r.rolname = ${pending.migratorRole!}`
  if (!role?.retired || role.connected)
    throw new Error('The exact forward migrator must be retired and drained before activation')
  await verifyContractedServingDatabase(connection, migrations)
  if (pending.phase === 'committed')
    await advanceWorkStreamContract(forwardContractPath(primary), pending, { phase: 'reopened' })
  if (!sameRelease(active, pending))
    await adoptWorkStreamContractArtifact(primary, active, {
      operationId: pending.operationId,
      artifact: pending.artifact,
      reservedBackend: pending.reservedBackend,
    })
}
