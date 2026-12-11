import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type postgres from 'postgres'
import { assertWorkStreamSchemaContractFence, type WorkStreamSchemaContract } from './work-stream-contract-fence'
import {
  advanceWorkStreamContract,
  readWorkStreamContract,
  WORK_STREAM_SCHEMA_CONTRACT,
  type WorkStreamContractRecord,
} from './work-stream-contract-phase'

const FENCE_WAIT_TIMEOUT_MS = 4 * 60_000

export interface ContractSessionOptions {
  recordPath: string
  artifactRoot: string
  operationId: string
  expectedSha: string
  expectedDigest: string
  /** A tighter bound for disposable fixtures only. */
  timeoutMs?: number
}

async function waitForAcknowledgement(
  options: ContractSessionOptions,
  state: WorkStreamContractRecord,
  acknowledgedPhase: 'fenced' | 'reopened'
) {
  const deadline = Date.now() + (options.timeoutMs ?? FENCE_WAIT_TIMEOUT_MS)
  while (Date.now() < deadline) {
    const current = await readWorkStreamContract(options.recordPath)
    if (
      !current ||
      current.operationId !== state.operationId ||
      current.reservedBackend?.nonce !== state.reservedBackend?.nonce
    )
      throw new Error('The schema contract reservation changed while waiting for acknowledgement')
    if (current.phase === acknowledgedPhase) return current
    if (current.phase !== state.phase) throw new Error('The schema contract reservation moved unexpectedly')
    await Bun.sleep(100)
  }
  throw new Error(
    `The schema contract did not receive its ${acknowledgedPhase} acknowledgement; no implicit recovery was attempted`
  )
}

/** Retain the same reserved connection across the controller's admission and role changes. */
export async function runWorkStreamContractMigration(
  connection: postgres.ReservedSql,
  options: ContractSessionOptions,
  migrate: (fence: WorkStreamSchemaContract) => Promise<void>
): Promise<WorkStreamContractRecord> {
  const initial = await readWorkStreamContract(options.recordPath)
  const candidate = JSON.parse(await readFile(join(options.artifactRoot, 'artifact.json'), 'utf8')) as {
    commit?: unknown
    digest?: unknown
    schemaContract?: unknown
  }
  if (
    !initial ||
    initial.phase !== 'reserving' ||
    initial.operationId !== options.operationId ||
    initial.artifact.sha !== options.expectedSha ||
    initial.artifact.digest !== options.expectedDigest ||
    candidate.commit !== options.expectedSha ||
    candidate.digest !== options.expectedDigest ||
    candidate.schemaContract !== WORK_STREAM_SCHEMA_CONTRACT
  )
    throw new Error('The reserved schema contract does not match the pinned release and operation')
  const nonce = randomUUID()
  await connection`RESET ROLE`
  await connection`SELECT set_config('application_name', ${`ficus-schema-contract:${nonce}`}, false)`
  const [identity] = await connection<{ oid: number; name: string; pid: number; login: string; started_at: string }[]>`
    SELECT d.oid::int AS oid, d.datname AS name, pg_backend_pid() AS pid, session_user AS login,
      to_char(a.backend_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS started_at
    FROM pg_database d JOIN pg_stat_activity a ON a.pid = pg_backend_pid()
    WHERE d.datname = current_database()`
  if (!identity || identity.name !== initial.database.name || identity.oid !== initial.database.oid)
    throw new Error('The schema contract migrator reserved the wrong database')
  const reserved = await advanceWorkStreamContract(options.recordPath, initial, {
    phase: 'reserved',
    reservedBackend: { nonce, pid: identity.pid, login: identity.login, startedAt: identity.started_at },
  })
  const fenced = await waitForAcknowledgement(options, reserved, 'fenced')
  // An acknowledgement authorizes negotiation only, never the DDL itself.
  await assertWorkStreamSchemaContractFence(connection, fenced.fence)
  const committing = await advanceWorkStreamContract(options.recordPath, fenced, { phase: 'committing' })
  await connection.unsafe(`SET ROLE "${committing.fence.ownerRole.replaceAll('"', '""')}"`)
  try {
    await migrate(committing.fence)
  } finally {
    await connection`RESET ROLE`
  }
  const [shape] = await connection<{ streams_exist: boolean; legacy_columns: boolean }[]>`
    SELECT to_regclass('public.work_streams') IS NOT NULL AS streams_exist,
      EXISTS (SELECT 1 FROM pg_attribute WHERE NOT attisdropped AND attname = 'assignee_agent_id'
        AND attrelid IN (to_regclass('public.work_streams'), to_regclass('public.work_stream_continuations')))
      AS legacy_columns`
  if (!shape?.streams_exist || shape.legacy_columns)
    throw new Error('The expected work stream schema contraction was not applied')
  const committed = await advanceWorkStreamContract(options.recordPath, committing, { phase: 'committed' })
  // Keep the backend alive until Platform verifies its identity, disables the
  // ephemeral login and reopens admission. A cached provider backend is not a
  // replacement for the original live reservation.
  const reopened = await waitForAcknowledgement(options, committed, 'reopened')
  const [status] = await connection.unsafe<
    { open: boolean; pid: number; application_name: string; retired: boolean }[]
  >(
    `SELECT d.datallowconn AS open, pg_backend_pid() AS pid, current_setting('application_name') AS application_name,
      NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolcanlogin AND (rolname = session_user OR rolname = ANY($1::text[]))) AS retired
      FROM pg_database d WHERE d.datname = current_database() AND d.oid = $2`,
    [reopened.fence.retiredRoles, reopened.database.oid]
  )
  if (
    !status?.open ||
    !status.retired ||
    status.pid !== identity.pid ||
    status.application_name !== `ficus-schema-contract:${nonce}`
  )
    throw new Error('The schema contract reopen did not match the reserved backend and retired logins')
  return reopened
}
