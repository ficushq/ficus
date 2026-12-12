import { join } from 'node:path'
import { MONOREPO_ROOT } from '../lib/paths'
import { loadRootEnvForStandaloneScript, resolveRootEnvDatabaseUrl } from './load-root-env'
import { runGuardedMigration } from './run-migrations-guard'

if (process.argv.slice(2).includes('--schema-contract-build-info')) {
  if (process.argv.length !== 3) throw new Error('Expected --schema-contract-build-info without arguments')
  const { readWorkStreamContractBuildFloor } = await import('./schema-contract-build-info')
  const schemaContract = readWorkStreamContractBuildFloor(join(MONOREPO_ROOT, 'apps/core/drizzle'))
  console.log(JSON.stringify({ schemaContract }))
} else {
  // Capture invocation intent before the root environment can supply defaults.
  const explicitDatabaseUrl = process.env.DATABASE_URL
  const rootDatabaseUrl = resolveRootEnvDatabaseUrl(MONOREPO_ROOT)
  loadRootEnvForStandaloneScript(MONOREPO_ROOT)

  await runGuardedMigration(
    {
      explicitDatabaseUrl,
      resolvedDatabaseUrl: process.env.DATABASE_URL,
      rootDatabaseUrl,
      liveEnvValue: process.env.FICUS_MIGRATE_LIVE,
      argv: process.argv,
    },
    // Keep connection and migrator modules behind the safety check so refusal
    // cannot import or execute database side effects. Top-level import rejection
    // propagates the canonical runner's exit status unchanged.
    () => import('./execute-migrations')
  )
}
