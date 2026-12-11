import { acknowledgeContractFence, readWorkStreamContract } from './work-stream-contract-phase'
import { runWorkStreamContractMigration } from './work-stream-contract-session'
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
        if (operationId) {
          const expectedSha = process.env.FICUS_EXPECTED_ARTIFACT_SHA
          const expectedDigest = process.env.FICUS_EXPECTED_ARTIFACT_DIGEST
          if (!expectedSha || !expectedDigest) throw new Error('Schema contraction requires a pinned artifact identity')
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
