import { readFile } from 'node:fs/promises'
import {
  acknowledgeContractFence,
  advanceWorkStreamContract,
  adoptWorkStreamContractArtifact,
  initializeWorkStreamContract,
  readWorkStreamContract,
  WORK_STREAM_SCHEMA_CONTRACT,
} from './work-stream-contract-phase'
import {
  assertArtifactSupportsWorkStreamContract,
  assertReopenedWorkStreamContract,
  runWorkStreamContractMigration,
} from './work-stream-contract-session'
import { join } from 'path'
import { createPostgresConnection, getDirectConnectionString, withDedicatedConnectionSlot } from './connection'
import { migrateDatabase } from './migrator'
import { assertMigrationsMatchBuild } from './migration-build-manifest'
import { validateDatabaseConnection } from './validate-connection'
import { MONOREPO_ROOT } from '../lib/paths'

const contractRecordPath = '/etc/ficus/core-schema-contract.json'
const [directive, operation, nonce, stage] = process.argv.slice(2)
if (directive === '--schema-contract-status') {
  console.log(JSON.stringify(await readWorkStreamContract(contractRecordPath)))
  process.exit(0)
}
if (directive === '--schema-contract-ack') {
  if (!operation || !nonce || (stage !== 'fenced' && stage !== 'reopened') || process.argv.length !== 6)
    throw new Error('Expected --schema-contract-ack OPERATION_ID NONCE fenced|reopened')
  await acknowledgeContractFence(contractRecordPath, { operationId: operation, nonce, phase: stage })
  process.exit(0)
}

if (directive === '--schema-contract-confirm-active') {
  const current = await readWorkStreamContract(contractRecordPath)
  if (
    !current ||
    current.operationId !== operation ||
    current.artifact.sha !== process.env.FICUS_EXPECTED_ARTIFACT_SHA ||
    current.artifact.digest !== process.env.FICUS_EXPECTED_ARTIFACT_DIGEST ||
    !['reopened', 'active'].includes(current.phase)
  )
    throw new Error('The serving release does not match the reopened schema contract')
  if (current.phase === 'reopened') await advanceWorkStreamContract(contractRecordPath, current, { phase: 'active' })
  process.exit(0)
}

async function initializeContract(operationId: string, sha: string, digest: string) {
  if (await readWorkStreamContract(contractRecordPath)) return
  const runtimeFile = process.env.FICUS_SCHEMA_CONTRACT_RUNTIME_DSN_FILE
  const name = process.env.FICUS_SCHEMA_CONTRACT_DATABASE_NAME
  const oid = Number(process.env.FICUS_SCHEMA_CONTRACT_DATABASE_OID)
  const ownerRole = process.env.FICUS_SCHEMA_CONTRACT_OWNER_ROLE
  if (
    !runtimeFile ||
    !name ||
    !Number.isSafeInteger(oid) ||
    oid <= 0 ||
    !ownerRole ||
    process.env.FICUS_EXPECTED_ARTIFACT_CONTRACT !== WORK_STREAM_SCHEMA_CONTRACT
  )
    throw new Error('Schema contraction requires a controller-prepared database identity and runtime credential')
  let runtimeRole: string
  let retiredRoles: string[]
  let administrativeRoles: string[]
  try {
    runtimeRole = decodeURIComponent(new URL((await readFile(runtimeFile, 'utf8')).trim()).username)
    retiredRoles = JSON.parse(process.env.FICUS_SCHEMA_CONTRACT_RETIRED_ROLES_JSON ?? '[]')
    administrativeRoles = JSON.parse(process.env.FICUS_SCHEMA_CONTRACT_ADMINISTRATIVE_ROLES_JSON ?? '[]')
  } catch {
    throw new Error('The schema contract runtime identity or role roster is invalid')
  }
  await initializeWorkStreamContract(contractRecordPath, {
    schemaVersion: 1,
    contract: WORK_STREAM_SCHEMA_CONTRACT,
    phase: 'reserving',
    operationId,
    artifact: { sha, digest },
    database: { name, oid },
    fence: { runtimeRole, ownerRole, retiredRoles, administrativeRoles },
  })
}

const migrationsFolder = join(MONOREPO_ROOT, 'apps/core/drizzle')
// A bundle older or newer than the migrations folder refuses before connecting,
// taking the advisory lock, or opening any transaction or DDL.
assertMigrationsMatchBuild(migrationsFolder)
// The migration lock (42) is a SESSION lock and the DDL must run on the same
// backend, so this goes over the direct DSN — never a transaction pooler —
// and takes a dedicated-connection slot while it runs.
const connectionString = getDirectConnectionString()
validateDatabaseConnection(connectionString, 'db/run-migrations')
await withDedicatedConnectionSlot(async () => {
  const client = createPostgresConnection(connectionString, { max: 1, onnotice: () => {} })
  try {
    const connection = await client.reserve()
    try {
      await connection`SELECT pg_advisory_lock(42)`
      let migrationError: unknown
      let unlockError: unknown
      try {
        const operationId = process.env.FICUS_SCHEMA_CONTRACT_OPERATION_ID
        if (directive === '--schema-contract-verify-reopened') {
          const current = await readWorkStreamContract(contractRecordPath)
          const sha = process.env.FICUS_EXPECTED_ARTIFACT_SHA
          const digest = process.env.FICUS_EXPECTED_ARTIFACT_DIGEST
          if (
            !current ||
            !['reopened', 'active'].includes(current.phase) ||
            current.operationId !== operationId ||
            !sha ||
            !digest ||
            current.artifact.sha !== sha ||
            current.artifact.digest !== digest
          )
            throw new Error('The protected runtime credential does not have a matching reopened contract')
          await assertArtifactSupportsWorkStreamContract(MONOREPO_ROOT, sha, digest)
          await assertReopenedWorkStreamContract(connection, current)
        } else if (directive === '--schema-contract-adopt-artifact') {
          const current = await readWorkStreamContract(contractRecordPath)
          const sha = process.env.FICUS_EXPECTED_ARTIFACT_SHA
          const digest = process.env.FICUS_EXPECTED_ARTIFACT_DIGEST
          if (!current || current.phase !== 'active' || !sha || !digest || !operationId)
            throw new Error('The compatible upgrade requires an active schema floor and a pinned operation')
          await assertArtifactSupportsWorkStreamContract(MONOREPO_ROOT, sha, digest)
          await assertReopenedWorkStreamContract(connection, current)
          await connection.unsafe(`SET ROLE "${current.fence.ownerRole.replaceAll('"', '""')}"`)
          try {
            // No contract claim: a second destructive boundary must not run here.
            await migrateDatabase(connection, { migrationsFolder })
          } finally {
            await connection`RESET ROLE`
          }
          await adoptWorkStreamContractArtifact(contractRecordPath, current, { operationId, artifact: { sha, digest } })
        } else if (operationId) {
          const expectedSha = process.env.FICUS_EXPECTED_ARTIFACT_SHA
          const expectedDigest = process.env.FICUS_EXPECTED_ARTIFACT_DIGEST
          if (!expectedSha || !expectedDigest) throw new Error('Schema contraction requires a pinned artifact identity')
          await initializeContract(operationId, expectedSha, expectedDigest)
          await runWorkStreamContractMigration(
            connection,
            {
              recordPath: contractRecordPath,
              artifactRoot: MONOREPO_ROOT,
              operationId,
              expectedSha,
              expectedDigest,
            },
            (schemaContract) => migrateDatabase(connection, { migrationsFolder, schemaContract })
          )
        } else {
          await migrateDatabase(connection, { migrationsFolder })
        }
      } catch (error) {
        migrationError = error
        throw error
      } finally {
        try {
          await connection`SELECT pg_advisory_unlock(42)`
        } catch (error) {
          if (!migrationError) unlockError = error
        }
      }
      if (unlockError) throw unlockError
    } finally {
      connection.release()
    }
  } finally {
    await client.end()
  }
})
