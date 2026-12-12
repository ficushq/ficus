import { instanceNames } from './instance'
import { DB_NAME_RE, isManagedShapedUrl, parseDatabaseUrl, POSTGRES_IMAGE, postgresDataMount } from './postgres'
import type { ContainerMount } from './postgres'
import type { Runner } from './runner'

interface SourceTargetInput {
  label: string
  root: string
  databaseUrl: string
}

interface Container {
  Id?: string
  Name?: string
  Image?: string
  Config?: { Image?: string; Labels?: Record<string, string> }
  State?: { Running?: boolean }
  Mounts?: ContainerMount[]
  NetworkSettings?: { Ports?: Record<string, Array<{ HostPort?: string }> | null> }
}

interface DatabaseIdentity {
  database?: string
  connectedDatabase?: string
  oid?: string
  systemIdentifier?: string
  role?: string
  owner?: string
  dedicated?: boolean
  superuser?: boolean
}

export interface ManagedSourceDatabase {
  containerId: string
  imageId: string
  volume: string
  database: string
  oid: number
  systemIdentifier: string
}

type ProbeTcp = (url: string, query: string) => Promise<unknown>

async function queryLegacyTcp(url: string, query: string) {
  const sql = new Bun.SQL(url, { max: 1, connectionTimeout: 4 })
  try {
    const [row] = await sql.unsafe(query)
    return JSON.parse(row.proof)
  } finally {
    await sql.close({ timeout: 0 })
  }
}

function decode<T>(result: { code: number; stdout: string }): T | null {
  if (result.code !== 0) return null
  try {
    return JSON.parse(result.stdout) as T
  } catch {
    return null
  }
}

function sourceIdentityQuery(database: string) {
  // The stock image creates a paradedb companion from template1, even when
  // POSTGRES_DB is ficus. Neither it nor the postgres maintenance database
  // is part of the application ownership transfer.
  return `SELECT json_build_object('database', datname, 'oid', oid::text,
    'connectedDatabase', current_database(), 'systemIdentifier', (pg_control_system()).system_identifier::text,
    'role', session_user, 'owner', pg_get_userbyid(datdba),
    'superuser', (SELECT rolsuper FROM pg_roles WHERE rolname = session_user),
    'dedicated', NOT EXISTS (SELECT 1 FROM pg_database other
      WHERE NOT other.datistemplate AND other.datname NOT IN ('postgres', 'paradedb', '${database}'))
    AND NOT EXISTS (SELECT 1 FROM pg_stat_activity activity
      WHERE activity.pid <> pg_backend_pid() AND activity.backend_type IN ('client backend', 'walsender')
        AND activity.datname IS DISTINCT FROM '${database}'))::text AS proof
  FROM pg_database WHERE datname = '${database}'`
}

/**
 * The first, read-only step of managed-source activation. A loopback URL alone
 * is not installer ownership. Confirm the mounted container and prove its
 * local maintenance socket and the old runtime TCP route see the same cluster
 * and target. This does not change credentials or close database admission.
 */
export async function verifyLegacySourceDatabase(
  input: SourceTargetInput,
  runner: Runner,
  probeTcp: ProbeTcp = queryLegacyTcp
): Promise<ManagedSourceDatabase> {
  if (!isManagedShapedUrl(input.databaseUrl)) throw new Error('Expected the setup-managed legacy PostgreSQL connection')
  const url = new URL(input.databaseUrl)
  const { port, database } = parseDatabaseUrl(input.databaseUrl)
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    url.search ||
    url.hash ||
    !DB_NAME_RE.test(database) ||
    database.length > 63 ||
    database === 'postgres'
  )
    throw new Error('Expected the setup-managed legacy PostgreSQL connection')

  const names = instanceNames(input.label)
  const container = decode<Container>(
    await runner(['docker', 'inspect', '--type', 'container', '--format', '{{json .}}', names.container], {
      timeoutMs: 5000,
    })
  )
  const mount = postgresDataMount(container?.Mounts)
  const compose = container?.Config?.Labels
  const recordedVolume =
    mount?.Name === names.volume ||
    (compose?.['com.docker.compose.service'] === 'postgres' &&
      compose['com.docker.compose.project.working_dir'] === input.root)
  const bindings = container?.NetworkSettings?.Ports?.['5432/tcp']
  if (
    !container?.Id ||
    !/^[a-f0-9]{64}$/.test(container.Id) ||
    container.Name !== `/${names.container}` ||
    !container.Image ||
    !/^sha256:[a-f0-9]{64}$/.test(container.Image) ||
    container.Config?.Image !== POSTGRES_IMAGE ||
    container.State?.Running !== true ||
    !mount?.Name ||
    !recordedVolume ||
    !bindings?.length ||
    bindings.some((binding) => binding.HostPort !== String(port))
  )
    throw new Error('The installed PostgreSQL container does not match the source registration and database URL')

  const query = sourceIdentityQuery(database)
  const local = decode<DatabaseIdentity>(
    await runner(
      [
        'docker',
        'exec',
        '--user',
        'postgres',
        container.Id,
        'psql',
        '-X',
        '-w',
        '-A',
        '-t',
        '-v',
        'ON_ERROR_STOP=1',
        '-h',
        '/var/run/postgresql',
        '-U',
        'postgres',
        '-d',
        'postgres',
        '-c',
        query,
      ],
      { timeoutMs: 5000 }
    )
  )
  const oid = Number(local?.oid)
  if (
    local?.database !== database ||
    local.connectedDatabase !== 'postgres' ||
    local.role !== 'postgres' ||
    local.owner !== 'postgres' ||
    local.superuser !== true ||
    local.dedicated !== true ||
    !local.systemIdentifier ||
    !/^[0-9]{1,20}$/.test(local.systemIdentifier) ||
    !Number.isInteger(oid) ||
    oid <= 0 ||
    oid > 0xffffffff
  )
    throw new Error('The verified local socket does not control a dedicated legacy Core database')

  const remote = (await probeTcp(input.databaseUrl, query).catch(() => null)) as DatabaseIdentity | null
  if (
    remote?.database !== database ||
    remote.connectedDatabase !== database ||
    remote.oid !== local.oid ||
    remote.systemIdentifier !== local.systemIdentifier ||
    remote.role !== local.role ||
    remote.owner !== local.owner ||
    remote.dedicated !== true ||
    remote.superuser !== true
  )
    throw new Error('The source TCP database does not match the installer-owned local socket target')

  return {
    containerId: container.Id,
    imageId: container.Image,
    volume: mount.Name,
    database,
    oid,
    systemIdentifier: local.systemIdentifier,
  }
}
