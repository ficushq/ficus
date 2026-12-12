import type { MigrationMeta } from 'drizzle-orm/migrator'
import type postgres from 'postgres'
import { assertContractedWorkStreamSchema } from './work-stream-contract-session'

/** Serving credentials only read. The controller and its separate migrator own all DDL. */
export async function verifyContractedServingDatabase(
  connection: postgres.ReservedSql,
  migrations: readonly MigrationMeta[]
): Promise<void> {
  await assertContractedWorkStreamSchema(connection)
  await verifyContractedMigrationJournal(connection, migrations)
}

/** Restoration may apply a forward suffix, but only after proving the recorded prefix through contraction. */
export async function verifyContractedMigrationJournal(
  connection: postgres.ReservedSql,
  migrations: readonly MigrationMeta[],
  minimumApplied = migrations.length
): Promise<number> {
  const applied = await connection<{ createdAt: string; hash: string }[]>`
    SELECT created_at::text AS "createdAt", hash FROM drizzle.__drizzle_migrations ORDER BY created_at`
  if (
    !migrations.length ||
    applied.length < minimumApplied ||
    applied.length > migrations.length ||
    applied.some(
      ({ createdAt, hash }, index) =>
        createdAt !== String(migrations[index]?.folderMillis) || hash !== migrations[index]?.hash
    )
  )
    throw new Error('The contracted database does not have the exact packaged migration journal')
  return applied.length
}
