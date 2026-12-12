import { join } from 'node:path'
import { MONOREPO_ROOT } from '../lib/paths'
import { loadRootEnvForStandaloneScript, resolveRootEnvDatabaseUrl } from './load-root-env'
import { runGuardedMigration } from './run-migrations-guard'

// These controls only read and transition the host record. They never import
// the migrator, load an automatic database URL or require a DDL override.
const directive = process.argv[2]
if (directive === '--schema-contract-build-info') {
  if (process.argv.length !== 3) throw new Error('Expected --schema-contract-build-info without arguments')
  const { inspectMigrationBuild } = await import('./migration-build-manifest')
  const { schemaContract } = inspectMigrationBuild(join(MONOREPO_ROOT, 'apps/core/drizzle'))
  console.log(JSON.stringify({ schemaContract }))
  process.exit(0)
}

const controls = ['--schema-contract-status', '--schema-contract-ack', '--schema-contract-confirm-active']
if (directive === '--schema-contract-desktop') {
  const [home, command, ...args] = process.argv.slice(3)
  if (
    !home ||
    !command ||
    (!controls.includes(command) &&
      (!['--schema-contract-migrate', '--schema-contract-verify-reopened'].includes(command) || args.length))
  )
    throw new Error('Expected --schema-contract-desktop CANONICAL_HOME followed by a schema contract command')
  const { authorizeDesktopWorkStreamContract } = await import('./work-stream-contract-desktop')
  const desktop = await authorizeDesktopWorkStreamContract(home)
  if (controls.includes(command)) {
    const { runWorkStreamContractControl } = await import('./work-stream-contract-control')
    await runWorkStreamContractControl([command, ...args], desktop)
  } else {
    // The controller supplies an explicit, scoped loopback URL. Do not load ambient settings.
    const { executeMigrations } = await import('./execute-migrations')
    await executeMigrations(command, desktop)
  }
  process.exit(0)
}

if (controls.includes(directive ?? '')) {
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
  async () => {
    const { executeMigrations } = await import('./execute-migrations')
    await executeMigrations(process.argv[2])
  }
)
