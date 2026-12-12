import { readMigrationFiles } from 'drizzle-orm/migrator'
import { readFile } from 'node:fs/promises'
import { readDesktopContractRuntimeUrl, type DesktopWorkStreamContract } from './work-stream-contract-desktop'
import { scopedLoopbackContractDatabaseUrl } from './work-stream-contract-local'
import {
  readSourceContractRuntimeUrl,
  verifySourceContractRelease,
  type SourceWorkStreamContract,
} from './work-stream-contract-source'
import {
  initializeWorkStreamContract,
  readWorkStreamContract,
  WORK_STREAM_SCHEMA_CONTRACT,
  WORK_STREAM_CONTRACT_RECORD_PATH,
} from './work-stream-contract-phase'
import {
  assertArtifactSupportsWorkStreamContract,
  assertReopenedWorkStreamContract,
  runWorkStreamContractMigration,
} from './work-stream-contract-session'
import { join } from 'path'
import { createPostgresConnection, getDirectConnectionString, withDedicatedConnectionSlot } from './connection'
import { migrateDatabase } from './migrator'
import { verifyContractedServingDatabase } from './work-stream-serving-schema'
import { assertMigrationsMatchBuild, inspectMigrationBuild } from './migration-build-manifest'
import { readWorkStreamContractBuildFloor } from './schema-contract-build-info'
import {
  assertForwardReleaseEligible,
  checkForwardContract,
  finalizeForwardContract,
  forwardContractPath,
  prepareForwardContract,
  readForwardContract,
  verifyForwardMigrationBase,
} from './work-stream-contract-forward'
import { validateDatabaseConnection } from './validate-connection'
import { MONOREPO_ROOT } from '../lib/paths'

async function initializeContract(recordPath: string, operationId: string, sha: string, digest: string, runtime?: URL) {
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
    const runtimeUrl = runtime ?? new URL((await readFile(runtimeFile, 'utf8')).trim())
    runtimeRole = decodeURIComponent(runtimeUrl.username)
    retiredRoles = JSON.parse(process.env.FICUS_SCHEMA_CONTRACT_RETIRED_ROLES_JSON ?? '[]')
    administrativeRoles = JSON.parse(process.env.FICUS_SCHEMA_CONTRACT_ADMINISTRATIVE_ROLES_JSON ?? '[]')
  } catch {
    throw new Error('The schema contract runtime identity or role roster is invalid')
  }
  await initializeWorkStreamContract(recordPath, {
    schemaVersion: 1,
    contract: WORK_STREAM_SCHEMA_CONTRACT,
    phase: 'reserving',
    operationId,
    artifact: { sha, digest },
    database: { name, oid },
    fence: { runtimeRole, ownerRole, retiredRoles, administrativeRoles },
  })
}

export async function executeMigrations(
  directive: string | undefined,
  controller?: DesktopWorkStreamContract | SourceWorkStreamContract,
  args: string[] = []
) {
  const contractRecordPath = controller?.recordPath ?? WORK_STREAM_CONTRACT_RECORD_PATH
  const source = controller && 'stage' in controller ? controller : undefined
  const localDatabaseUrl = controller
    ? scopedLoopbackContractDatabaseUrl(process.env.DATABASE_URL, source ? 'Source' : 'Desktop')
    : undefined
  if (directive === '--schema-contract-migrate' && !process.env.FICUS_SCHEMA_CONTRACT_OPERATION_ID)
    throw new Error('Schema contraction requires a pinned operation ID')
  const migrationsFolder = join(MONOREPO_ROOT, 'apps/core/drizzle')
  // A bundle older or newer than the migrations folder refuses before connecting,
  // taking the advisory lock, or opening any transaction or DDL.
  assertMigrationsMatchBuild(migrationsFolder)
  const verifySourceRelease = source
    ? async () => {
        await verifySourceContractRelease(source)
        if (!inspectMigrationBuild(migrationsFolder).schemaContract)
          throw new Error('The staged source release does not contain the guarded schema migration')
      }
    : undefined
  let localRuntime: URL | undefined
  if (controller && localDatabaseUrl && directive === '--schema-contract-migrate') {
    const runtimeFile = process.env.FICUS_SCHEMA_CONTRACT_RUNTIME_DSN_FILE
    const sha = process.env.FICUS_EXPECTED_ARTIFACT_SHA
    const digest = process.env.FICUS_EXPECTED_ARTIFACT_DIGEST
    if (!runtimeFile || !sha || !digest)
      throw new Error('Local schema contract requires a scoped runtime credential and pinned release')
    if ('stage' in controller)
      localRuntime = await readSourceContractRuntimeUrl(controller, runtimeFile, localDatabaseUrl)
    else localRuntime = await readDesktopContractRuntimeUrl(controller, runtimeFile, localDatabaseUrl)
    if (verifySourceRelease) await verifySourceRelease()
    else await assertArtifactSupportsWorkStreamContract(MONOREPO_ROOT, sha, digest)
  }
  if (verifySourceRelease && directive === '--schema-contract-verify-reopened') await verifySourceRelease()
  const forwardCheck = directive === '--schema-contract-forward-check'
  const forward =
    forwardCheck ||
    directive === '--schema-contract-adopt-artifact' ||
    directive === '--schema-contract-forward-finalize'
  const pins = {
    operationId: process.env.FICUS_SCHEMA_CONTRACT_OPERATION_ID,
    sha: process.env.FICUS_EXPECTED_ARTIFACT_SHA,
    digest: process.env.FICUS_EXPECTED_ARTIFACT_DIGEST,
  }
  if (forward) {
    if (
      !pins.operationId ||
      !pins.sha ||
      !pins.digest ||
      process.env.FICUS_EXPECTED_ARTIFACT_CONTRACT !== WORK_STREAM_SCHEMA_CONTRACT
    )
      throw new Error('The forward upgrade requires a pinned operation, artifact and schema floor')
    if (forwardCheck && args.length !== 0) throw new Error('Expected --schema-contract-forward-check without arguments')
    if (
      directive === '--schema-contract-forward-finalize' &&
      (args.length !== 2 || args[0] !== pins.operationId || !args[1])
    )
      throw new Error('Expected --schema-contract-forward-finalize OPERATION_ID NONCE')
    if (directive === '--schema-contract-adopt-artifact' && !process.env.FICUS_SCHEMA_CONTRACT_FORWARD_MIGRATOR_ROLE)
      throw new Error('The forward upgrade requires the job-pinned scoped migration role')
    if (!readWorkStreamContractBuildFloor(migrationsFolder))
      throw new Error('The forward upgrade candidate does not carry the verified schema floor')
    if (verifySourceRelease) await verifySourceRelease()
    else await assertArtifactSupportsWorkStreamContract(MONOREPO_ROOT, pins.sha, pins.digest)
    if (directive === '--schema-contract-adopt-artifact') {
      const previous = await readForwardContract(contractRecordPath)
      if (previous?.operationId === pins.operationId) {
        if (previous.artifact.sha !== pins.sha || previous.artifact.digest !== pins.digest)
          throw new Error('The existing forward reservation belongs to a different candidate')
        if (previous.phase === 'committed' || previous.phase === 'reopened') return
        if (previous.phase !== 'reserving')
          throw new Error('The existing forward reservation requires checked recovery; no migration was replayed')
      }
    }
  }
  // The migration lock (42) is a SESSION lock and the DDL must run on the same
  // backend, so this goes over the direct DSN — never a transaction pooler —
  // and takes a dedicated-connection slot while it runs.
  const connectionString = localDatabaseUrl?.href ?? getDirectConnectionString()
  validateDatabaseConnection(connectionString, 'db/run-migrations')
  await withDedicatedConnectionSlot(async () => {
    const client = createPostgresConnection(connectionString, { max: 1, onnotice: () => {} })
    try {
      const connection = await client.reserve()
      try {
        if (source) {
          const [identity] = await connection<{ name: string; oid: string }[]>`
            SELECT datname AS name, oid::text AS oid FROM pg_database WHERE datname = current_database()`
          if (identity?.name !== source.database.name || identity.oid !== String(source.database.oid))
            throw new Error('The source schema contract connection reached a different database')
        }
        if (forwardCheck) {
          await checkForwardContract(
            connection,
            contractRecordPath,
            {
              operationId: pins.operationId!,
              artifact: { sha: pins.sha!, digest: pins.digest! },
            },
            readMigrationFiles({ migrationsFolder })
          )
          return
        }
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
            if (!source) await assertArtifactSupportsWorkStreamContract(MONOREPO_ROOT, sha, digest)
            await assertForwardReleaseEligible(contractRecordPath, current)
            await assertReopenedWorkStreamContract(connection, current)
            await verifyContractedServingDatabase(connection, readMigrationFiles({ migrationsFolder }))
          } else if (forward) {
            const candidate = { operationId: pins.operationId!, artifact: { sha: pins.sha!, digest: pins.digest! } }
            const migrations = readMigrationFiles({ migrationsFolder })
            if (directive === '--schema-contract-forward-finalize') {
              await finalizeForwardContract(
                connection,
                contractRecordPath,
                { ...candidate, nonce: args[1]! },
                migrations
              )
            } else {
              await prepareForwardContract(
                connection,
                contractRecordPath,
                candidate,
                process.env.FICUS_SCHEMA_CONTRACT_FORWARD_MIGRATOR_ROLE!,
                migrations
              )
              await runWorkStreamContractMigration(
                connection,
                {
                  recordPath: forwardContractPath(contractRecordPath),
                  artifactRoot: MONOREPO_ROOT,
                  operationId: candidate.operationId,
                  expectedSha: pins.sha!,
                  expectedDigest: pins.digest!,
                  verifyRelease: verifySourceRelease,
                  forward: true,
                },
                async () => {
                  await verifyForwardMigrationBase(connection, migrations)
                  // The earlier contraction is already in the exact prefix. No contract claim can replay it.
                  await migrateDatabase(connection, { migrationsFolder })
                  await verifyContractedServingDatabase(connection, migrations)
                }
              )
            }
          } else if (operationId) {
            const expectedSha = process.env.FICUS_EXPECTED_ARTIFACT_SHA
            const expectedDigest = process.env.FICUS_EXPECTED_ARTIFACT_DIGEST
            if (!expectedSha || !expectedDigest)
              throw new Error('Schema contraction requires a pinned artifact identity')
            await initializeContract(contractRecordPath, operationId, expectedSha, expectedDigest, localRuntime)
            await runWorkStreamContractMigration(
              connection,
              {
                recordPath: contractRecordPath,
                artifactRoot: MONOREPO_ROOT,
                operationId,
                expectedSha,
                expectedDigest,
                verifyRelease: verifySourceRelease,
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
}
