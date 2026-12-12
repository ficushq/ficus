import { readMigrationFiles } from 'drizzle-orm/migrator'
import { builtMigrationSqlHashes } from './built-migration-journal' with { type: 'macro' }
import { assertMigrationsMatchBuild, MIGRATION_BUILD_MISMATCH } from './migration-build-manifest'
import { WORK_STREAM_SCHEMA_CONTRACT, workStreamAssignmentContractMigrations } from './work-stream-contract-marker'

const BUILT_SQL_HASHES = builtMigrationSqlHashes()

/** Inspect the build-matched, journaled SQL without loading database settings. */
export function readWorkStreamContractBuildFloor(migrationsFolder: string): typeof WORK_STREAM_SCHEMA_CONTRACT | null {
  assertMigrationsMatchBuild(migrationsFolder)
  const migrations = readMigrationFiles({ migrationsFolder })
  const contracts = workStreamAssignmentContractMigrations(migrations, ({ sql }) => sql)
  // Journal tags and timestamps alone cannot detect SQL swapped under the same
  // journal entry. Bind the inspection (not normal migration) to the SQL hashes.
  if (
    migrations.length !== BUILT_SQL_HASHES.length ||
    migrations.some((migration, index) => migration.hash !== BUILT_SQL_HASHES[index])
  )
    throw new Error(
      `[${MIGRATION_BUILD_MISMATCH}] Refusing schema contract inspection: journaled SQL in ${migrationsFolder} ` +
        `differs from this Core build. Install matching dist and drizzle folders, or rebuild Core.`
    )
  return contracts.size ? WORK_STREAM_SCHEMA_CONTRACT : null
}
