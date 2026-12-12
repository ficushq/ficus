import { join } from 'node:path'
import { MONOREPO_ROOT } from '../lib/paths'
import { loadRootEnvForStandaloneScript, resolveRootEnvDatabaseUrl } from './load-root-env'
import { runGuardedMigration } from './run-migrations-guard'

// These controls only read and transition the host record. They never import
// the migrator, load an automatic database URL or require a DDL override.
const directive = process.argv[2]
if (process.argv.slice(2).includes('--schema-contract-build-info')) {
  if (process.argv.length !== 3) throw new Error('Expected --schema-contract-build-info without arguments')
  const { readWorkStreamContractBuildFloor } = await import('./schema-contract-build-info')
  const schemaContract = readWorkStreamContractBuildFloor(join(MONOREPO_ROOT, 'apps/core/drizzle'))
  console.log(JSON.stringify({ schemaContract }))
  process.exit(0)
}

const forwardCommands = [
  '--schema-contract-forward-status',
  '--schema-contract-forward-ack',
  '--schema-contract-adopt-artifact',
  '--schema-contract-forward-check',
  '--schema-contract-forward-finalize',
]
const controls = [
  '--schema-contract-status',
  '--schema-contract-ack',
  '--schema-contract-confirm-active',
  ...forwardCommands.slice(0, 2),
]
if (directive === '--schema-contract-desktop' || directive === '--schema-contract-source') {
  const [target, command, ...args] = process.argv.slice(3)
  if (
    !target ||
    !command ||
    (!controls.includes(command) &&
      (command === '--schema-contract-forward-finalize'
        ? args.length !== 2
        : ![
            '--schema-contract-migrate',
            '--schema-contract-verify-reopened',
            '--schema-contract-adopt-artifact',
            '--schema-contract-forward-check',
          ].includes(command) || args.length !== 0))
  )
    throw new Error('Expected a schema contract controller identity followed by a supported command')
  const controller =
    directive === '--schema-contract-desktop'
      ? await (await import('./work-stream-contract-desktop')).authorizeDesktopWorkStreamContract(target)
      : await (
          await import('./work-stream-contract-source')
        ).authorizeSourceWorkStreamContract(target, MONOREPO_ROOT, undefined, forwardCommands.includes(command))
  if (controls.includes(command)) {
    const { runWorkStreamContractControl } = await import('./work-stream-contract-control')
    await runWorkStreamContractControl([command, ...args], controller)
  } else {
    // The controller supplies an explicit, scoped loopback URL. Do not load ambient settings.
    const { executeMigrations } = await import('./execute-migrations')
    await executeMigrations(command, controller, args)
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
    await executeMigrations(process.argv[2], undefined, process.argv.slice(3))
  }
)
