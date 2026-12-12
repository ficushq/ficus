import { join } from 'node:path'
import { MONOREPO_ROOT } from '../lib/paths'
import { loadRootEnvForStandaloneScript, resolveRootEnvDatabaseUrl } from './load-root-env'
import { runGuardedMigration } from './run-migrations-guard'

// These controls only read and transition the host record. They never import
// the migrator, load an automatic database URL or require a DDL override.
const directive = process.argv[2]
if (directive === '--schema-contract-build-info') {
  if (process.argv.length !== 3) throw new Error('Expected --schema-contract-build-info without arguments')
  const { readWorkStreamContractBuildFloor } = await import('./migration-build-manifest')
  const schemaContract = readWorkStreamContractBuildFloor(join(MONOREPO_ROOT, 'apps/core/drizzle'))
  console.log(JSON.stringify({ schemaContract }))
  process.exit(0)
}

if (
  directive === '--schema-contract-status' ||
  directive === '--schema-contract-ack' ||
  directive === '--schema-contract-confirm-active'
) {
  const { runWorkStreamContractControl } = await import('./work-stream-contract-control')
  await runWorkStreamContractControl(process.argv.slice(2))
  process.exit(0)
}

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
