import { randomBytes } from 'node:crypto'
import type { recordManagedSourceActivation } from './source-activation-owner'
import type { SourceContractInput } from './source-contract-protocol'
import { managedAdmissionController, sourceScramVerifier } from './source-managed-admission'
import {
  identifyManagedSourceObjects,
  managedOwnershipTransfer,
  readManagedSourceCatalog,
} from './source-ownership-plan'

type PreparedSource = Awaited<ReturnType<typeof recordManagedSourceActivation>>

async function dockerCommand(args: string[], input?: string) {
  const proc = Bun.spawn(['docker', ...args], {
    stdin: input === undefined ? 'ignore' : Buffer.from(input),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const timer = setTimeout(() => proc.kill(), 30_000)
  try {
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    return { code, stdout: stdout.trim(), stderr }
  } finally {
    clearTimeout(timer)
  }
}

function forSocket(container: string, login: string) {
  return async (database: string, sql: string) => {
    const result = await dockerCommand(
      [
        'exec',
        '-i',
        '--user',
        'postgres',
        container,
        'psql',
        '-X',
        '-w',
        '-A',
        '-t',
        '-q',
        '-v',
        'ON_ERROR_STOP=1',
        '-h',
        '/var/run/postgresql',
        '-U',
        login,
        '-d',
        database,
        '-f',
        '-',
      ],
      sql + '\n'
    )
    if (result.code !== 0) throw new Error('The managed PostgreSQL socket command failed')
    return result.stdout
  }
}

type SocketQuery = ReturnType<typeof forSocket>

async function installRoleAdmission(
  container: string,
  bootstrap: SocketQuery,
  controllerRole: string,
  runtimeRole: string,
  migratorRole: string
) {
  const hba = await bootstrap('postgres', 'SHOW hba_file;')
  const data = await bootstrap('postgres', 'SHOW data_directory;')
  if (!data.startsWith('/') || hba !== `${data}/pg_hba.conf` || !data.startsWith('/var/lib/postgresql/'))
    throw new Error('Managed PostgreSQL does not use the expected volume-local authentication file')
  const installed = await dockerCommand([
    'exec',
    '--user',
    'postgres',
    container,
    'sh',
    '-ceu',
    `
      hba=$1; data=$2; controller=$3; serving=$4
      test -f "$hba" && test ! -L "$hba" && test "$(readlink -f "$hba")" = "$data/pg_hba.conf"
      umask 077
      temp=$(mktemp "$hba".ficus.XXXXXX)
      trap 'rm -f "$temp"' EXIT
      {
        printf 'host all %s all reject\\nhost replication %s all reject\\n' "$controller" "$controller"
        printf 'host all %s all scram-sha-256\\nhost replication %s all reject\\n' "$serving" "$serving"
        cat "$hba"
      } > "$temp"
      sync "$temp"
      mv "$temp" "$hba"
      sync -f "$data"
    `,
    'sh',
    hba,
    data,
    controllerRole,
    `${runtimeRole},${migratorRole}`,
  ])
  if (installed.code !== 0 || (await bootstrap('postgres', 'SELECT pg_reload_conf();')) !== 't')
    throw new Error('Could not install managed PostgreSQL role admission rules')
  const deadline = Date.now() + 3000
  while (Date.now() < deadline) {
    const result = await dockerCommand([
      'exec',
      '--user',
      'postgres',
      container,
      'psql',
      '-X',
      '-w',
      '-h',
      '127.0.0.1',
      '-U',
      controllerRole,
      '-d',
      'postgres',
      '-c',
      'SELECT 1',
    ])
    if (result.code !== 0 && result.stderr.includes('pg_hba.conf rejects connection')) return
    await Bun.sleep(50)
  }
  throw new Error('Managed PostgreSQL did not enforce the controller TCP denial')
}

async function assertSocketOnly(url: string) {
  const sql = new Bun.SQL(url, { max: 1, connectionTimeout: 4 })
  let denied = false
  try {
    await sql`SELECT 1`
  } catch (error) {
    denied = error instanceof Error && error.message.includes('pg_hba.conf rejects connection')
  } finally {
    await sql.close({ timeout: 0 })
  }
  if (!denied) throw new Error('The managed PostgreSQL controller is not proven socket-only')
}

function scopedUrl(legacyUrl: string, role: string, password: string, database: string) {
  const url = new URL(legacyUrl)
  // Source controller mode accepts explicit IP loopback, never ambient routing.
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1'
  if (!url.port) url.port = '5432'
  url.username = role
  url.password = password
  url.pathname = `/${database}`
  return url.href
}

function snapshotAtCommit(root: string, commit: string) {
  return async (path: string) => {
    const fetch = Bun.spawnSync(['git', '--no-optional-locks', 'show', `${commit}:${path}`], {
      cwd: root,
      env: { PATH: process.env.PATH, GIT_TERMINAL_PROMPT: '0' },
    })
    if (fetch.exitCode !== 0) throw new Error('The pinned source checkout is missing its applied migration snapshot')
    return JSON.parse(fetch.stdout.toString())
  }
}

/**
 * Prepare the established installer-owned target only. DDL in this step is
 * limited to admission roles and named Core ownership; contraction still has
 * to use the protected Core v1 protocol and its reserved connection.
 */
export async function prepareManagedSourceRoles(activation: PreparedSource) {
  const { owner, stage, databaseUrl } = activation
  const { root, commit, digest, label, operationId, target } = owner
  const { containerId, database, oid, systemIdentifier } = target
  const suffix = operationId.replaceAll('-', '').slice(0, 24)
  if (
    !/^[a-f0-9]{32}$/.test(operationId.replaceAll('-', '')) ||
    !/^[a-f0-9]{40}$/.test(commit) ||
    !/^[a-f0-9]{64}$/.test(containerId) ||
    !/^[0-9]{1,20}$/.test(systemIdentifier) ||
    !/^[a-z_][a-z0-9_]{0,62}$/.test(database) ||
    !Number.isInteger(oid) ||
    oid <= 0 ||
    oid > 0xffffffff
  )
    throw new Error('The source activation target is not valid')
  const controlRole = `ficus_control_${suffix}`
  const ownerRole = `ficus_owner_${suffix}`
  const runtimeRole = `ficus_runtime_${suffix}`
  const migratorRole = `ficus_migrator_${suffix}`
  const roles = { owner: ownerRole, runtime: runtimeRole, migrator: migratorRole }

  const bootstrap = forSocket(containerId, 'postgres')
  if (
    (await bootstrap(
      'postgres',
      `SELECT count(*) FROM pg_database
    WHERE datname = '${database}' AND oid = ${oid} AND pg_get_userbyid(datdba) = 'postgres'
      AND (pg_control_system()).system_identifier::text = '${systemIdentifier}';`
    )) !== '1'
  )
    throw new Error('The managed PostgreSQL target changed after source preparation')
  const catalog = await readManagedSourceCatalog((sql) => bootstrap(database, sql))
  const objects = await identifyManagedSourceObjects(
    stage,
    catalog.applied,
    catalog.objects,
    snapshotAtCommit(root, commit)
  )
  for (const companion of ['postgres', 'paradedb'].filter((candidate) => candidate !== database)) {
    const auxiliary = await readManagedSourceCatalog((sql) => bootstrap(companion, sql))
    if (auxiliary.applied.length || auxiliary.objects.some((object) => !object.extensionOwned))
      throw new Error('A PostgreSQL companion database is not dedicated to the managed source install')
  }

  await installRoleAdmission(containerId, bootstrap, controlRole, runtimeRole, migratorRole)
  await bootstrap('postgres', `CREATE ROLE "${controlRole}" LOGIN SUPERUSER PASSWORD NULL;`)
  const control = forSocket(containerId, controlRole)
  if (
    (await control(
      'postgres',
      `SELECT (rolsuper AND rolcanlogin AND rolpassword IS NULL)::text
    FROM pg_authid WHERE rolname = session_user AND rolname = '${controlRole}';`
    )) !== 'true'
  )
    throw new Error('Could not verify managed PostgreSQL controller socket authority')
  await assertSocketOnly(scopedUrl(databaseUrl, controlRole, randomBytes(32).toString('hex'), 'postgres'))

  const runtimePassword = randomBytes(32).toString('hex')
  const migratorPassword = randomBytes(32).toString('hex')
  await control(
    'postgres',
    `BEGIN;
    CREATE ROLE "${ownerRole}" NOLOGIN;
    CREATE ROLE "${runtimeRole}" LOGIN PASSWORD '${sourceScramVerifier(runtimePassword)}';
    CREATE ROLE "${migratorRole}" LOGIN NOINHERIT PASSWORD '${sourceScramVerifier(migratorPassword)}';
    GRANT "${ownerRole}" TO "${migratorRole}" WITH INHERIT FALSE, SET TRUE;
    COMMIT;`
  )
  await control(database, managedOwnershipTransfer({ name: database, oid, ...roles }, objects))

  const input: SourceContractInput = {
    stage,
    label,
    operationId,
    commit,
    digest,
    database: { name: database, oid },
    ownerRole,
    retiredRoles: [ownerRole, 'postgres'],
    administrativeRoles: [controlRole],
    runtimeUrl: scopedUrl(databaseUrl, runtimeRole, runtimePassword, database),
    migratorUrl: scopedUrl(databaseUrl, migratorRole, migratorPassword, database),
  }
  const admission = managedAdmissionController(target, roles, (sql) => control('postgres', sql))
  return { input, admission }
}
