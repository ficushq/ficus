import type { MigrationMeta } from 'drizzle-orm/migrator'
import type postgres from 'postgres'
import { assertContractedWorkStreamSchema } from './work-stream-contract-session'

/** Serving credentials only read. The controller and its separate migrator own all DDL. */
export async function verifyContractedServingDatabase(
  connection: postgres.ReservedSql,
  migrations: readonly MigrationMeta[]
): Promise<void> {
  await assertContractedWorkStreamSchema(connection)
  const applied = await connection<{ createdAt: string; hash: string }[]>`
    SELECT created_at::text AS "createdAt", hash FROM drizzle.__drizzle_migrations ORDER BY created_at`
  if (
    !migrations.length ||
    applied.length !== migrations.length ||
    migrations.some(
      (migration, index) =>
        applied[index]?.createdAt !== String(migration.folderMillis) || applied[index]?.hash !== migration.hash
    )
  )
    throw new Error('The contracted database does not have the exact packaged migration journal')
}
