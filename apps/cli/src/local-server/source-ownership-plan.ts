import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

export interface SourceCatalogObject {
  schema: string
  name: string
  kind: 'table' | 'sequence' | 'enum' | 'domain' | 'view' | 'materialized-view' | 'foreign-table'
  owner: string
  extensionOwned: boolean
  ownedBy?: { schema: string; name: string } | null
}

export interface SourceJournalRow {
  timestamp: string
  hash: string
}

type ObjectKind = SourceCatalogObject['kind']
interface JournalEntry {
  tag: string
  when: number
}

const migrationRoot = 'apps/core/drizzle'
const journalObjects = new Set([
  key('drizzle', 'table', '__drizzle_migrations'),
  key('drizzle', 'sequence', '__drizzle_migrations_id_seq'),
  key('drizzle', 'table', '__ficus_online_migration_intents'),
])

function key(schema: string, kind: ObjectKind, name: string) {
  return JSON.stringify([schema, kind, name])
}

function snapshotObjects(input: unknown) {
  if (!input || typeof input !== 'object' || !('tables' in input) || !('enums' in input) || !('sequences' in input)) {
    throw new Error('The applied Core snapshot is not supported')
  }
  const snapshot = input as Record<string, Record<string, { name?: string; schema?: string; materialized?: boolean }>>
  const objects = new Set<string>()
  for (const [collection, kind] of [
    ['tables', 'table'],
    ['enums', 'enum'],
    ['sequences', 'sequence'],
    ['views', 'view'],
  ] as const) {
    const entries = snapshot[collection] ?? {}
    if (!entries || typeof entries !== 'object' || Array.isArray(entries))
      throw new Error('The applied Core snapshot is not supported')
    for (const entry of Object.values(entries)) {
      if (!entry?.name || typeof entry.name !== 'string' || !['', 'public'].includes(entry.schema ?? ''))
        throw new Error('The applied Core snapshot includes an unexpected object identity')
      objects.add(key('public', kind === 'view' && entry.materialized ? 'materialized-view' : kind, entry.name))
    }
  }
  return objects
}

/**
 * Scope owner changes to actual application objects of a migration release
 * proven by the live applied ledger and the exact staged SQL. A snapshot is
 * fetched by the caller from the independently pinned Git commit, not from a
 * mutable file selected by the database.
 */
export async function identifyManagedSourceObjects(
  stage: string,
  applied: SourceJournalRow[],
  objects: SourceCatalogObject[],
  readSnapshot: (path: string) => Promise<unknown>
): Promise<SourceCatalogObject[]> {
  const { entries } = JSON.parse(await readFile(join(stage, migrationRoot, 'meta/_journal.json'), 'utf8')) as {
    entries: JournalEntry[]
  }
  if (!Array.isArray(entries) || applied.length > entries.length)
    throw new Error('The applied Core journal does not match the staged migrations')
  let snapshotNumber: string | undefined
  for (const [index, row] of applied.entries()) {
    const entry = entries[index]
    const match = /^(\d{4})_[a-z0-9_-]+$/.exec(entry?.tag ?? '')
    if (!entry || !match?.[1] || row.timestamp !== String(entry.when))
      throw new Error('The applied Core journal does not match the staged migrations')
    const sql = await readFile(join(stage, `${migrationRoot}/${entry.tag}.sql`), 'utf8')
    if (createHash('sha256').update(sql).digest('hex') !== row.hash)
      throw new Error('The applied Core journal does not match the staged migrations')
    snapshotNumber = match[1]
  }
  const expected = snapshotNumber
    ? snapshotObjects(await readSnapshot(`${migrationRoot}/meta/${snapshotNumber}_snapshot.json`))
    : new Set<string>()
  const observed = new Set<string>()
  const transfer: SourceCatalogObject[] = []
  for (const object of objects) {
    // Never take an extension's catalog objects or other namespaces.
    if (!['public', 'drizzle'].includes(object.schema) || object.extensionOwned) continue
    const identity = key(object.schema, object.kind, object.name)
    // Serial and identity sequences are not always declared in the generated
    // snapshot. Accept them only via the actual ownership link to a known table.
    const owningTable =
      object.kind === 'sequence' && object.ownedBy
        ? key(object.ownedBy.schema, 'table', object.ownedBy.name)
        : undefined
    if (
      !expected.has(identity) &&
      !journalObjects.has(identity) &&
      !(owningTable && (expected.has(owningTable) || journalObjects.has(owningTable)))
    )
      throw new Error(
        `The target has an object outside the applied Core snapshot: ${object.schema}.${object.name} (${object.kind})`
      )
    if (object.owner !== 'postgres') throw new Error('The target has unexpected Core object ownership')
    observed.add(identity)
    transfer.push(object)
  }
  if ([...expected].some((identity) => !observed.has(identity)))
    throw new Error('The target is missing an object from its applied Core snapshot')
  return transfer
}

export async function readManagedSourceCatalog(query: (sql: string) => Promise<string>) {
  const hasLedger = await query("SELECT (to_regclass('drizzle.__drizzle_migrations') IS NOT NULL)::text")
  if (hasLedger !== 'true' && hasLedger !== 'false') throw new Error('Could not verify the source migration ledger')
  const applied =
    hasLedger === 'true'
      ? (JSON.parse(
          await query(`SELECT coalesce(json_agg(json_build_object('timestamp', created_at::text, 'hash', hash)
      ORDER BY created_at, id), '[]') FROM drizzle.__drizzle_migrations`)
        ) as SourceJournalRow[])
      : []
  const objects = JSON.parse(
    await query(`SELECT coalesce(json_agg(object), '[]') FROM (
    SELECT ns.nspname AS schema, c.relname AS name,
      CASE c.relkind WHEN 'S' THEN 'sequence' WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized-view'
        WHEN 'f' THEN 'foreign-table' ELSE 'table' END AS kind, pg_get_userbyid(c.relowner) AS owner,
      EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
        AS "extensionOwned",
      CASE WHEN c.relkind = 'S' THEN (
        SELECT json_build_object('schema', owner_schema.nspname, 'name', owner_table.relname)
        FROM pg_depend d JOIN pg_class owner_table ON owner_table.oid = d.refobjid
        JOIN pg_namespace owner_schema ON owner_schema.oid = owner_table.relnamespace
        WHERE d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass AND d.objid = c.oid
          AND d.refobjsubid > 0 AND d.deptype IN ('a', 'i')
      ) END AS "ownedBy"
    FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace
    WHERE ns.nspname IN ('public', 'drizzle') AND c.relkind IN ('r', 'p', 'S', 'v', 'm', 'f')
    UNION ALL
    SELECT ns.nspname, t.typname, CASE t.typtype WHEN 'd' THEN 'domain' ELSE 'enum' END, pg_get_userbyid(t.typowner),
      EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e'),
      NULL::json
    FROM pg_type t JOIN pg_namespace ns ON ns.oid = t.typnamespace
    WHERE ns.nspname IN ('public', 'drizzle') AND t.typtype IN ('d', 'e')
  ) object`)
  ) as SourceCatalogObject[]
  if (!Array.isArray(applied) || !Array.isArray(objects))
    throw new Error('Could not verify the source PostgreSQL catalog')
  return { applied, objects }
}

interface TransferTarget {
  name: string
  oid: number
  owner: string
  runtime: string
  migrator: string
}
const sqlKinds: Record<ObjectKind, string> = {
  table: 'TABLE',
  sequence: 'SEQUENCE',
  enum: 'TYPE',
  domain: 'DOMAIN',
  view: 'VIEW',
  'materialized-view': 'MATERIALIZED VIEW',
  'foreign-table': 'FOREIGN TABLE',
}
const identifier = /^[a-z_][a-z0-9_]{0,62}$/

/** Transfer only the catalog rows previously matched to the exact database and Core snapshot. */
export function managedOwnershipTransfer(target: TransferTarget, objects: SourceCatalogObject[]) {
  const { name, oid, owner, runtime, migrator } = target
  if (
    !identifier.test(name) ||
    !Number.isInteger(oid) ||
    oid <= 0 ||
    oid > 0xffffffff ||
    !/^ficus_owner_[a-f0-9]{4,24}$/.test(owner) ||
    !/^ficus_runtime_[a-f0-9]{4,24}$/.test(runtime) ||
    !/^ficus_migrator_[a-f0-9]{4,24}$/.test(migrator)
  )
    throw new Error('Invalid managed source role scope')

  const transfers: string[] = []
  for (const object of [...objects].sort((a, b) => Number(a.kind === 'sequence') - Number(b.kind === 'sequence'))) {
    const { schema, kind, name: objectName } = object
    if (
      !['public', 'drizzle'].includes(schema) ||
      !identifier.test(objectName) ||
      object.owner !== 'postgres' ||
      object.extensionOwned ||
      !Object.hasOwn(sqlKinds, kind)
    )
      throw new Error('Invalid managed source object scope')
    const ddl = `ALTER ${sqlKinds[kind]} "${schema}"."${objectName}" OWNER TO "${owner}";`
    const isType = kind === 'domain' || kind === 'enum'
    const catalog = isType ? 'pg_type' : 'pg_class'
    const ownerField = isType ? 'typowner' : 'relowner'
    const nameField = isType ? 'typname' : 'relname'
    const namespaceField = isType ? 'typnamespace' : 'relnamespace'
    const match = `FROM ${catalog} item JOIN pg_namespace n ON n.oid = item.${namespaceField}
      WHERE n.nspname = '${schema}' AND item.${nameField} = '${objectName}'
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = '${catalog}'::regclass AND d.objid = item.oid AND d.deptype = 'e')`
    // Transferring a table auto-transfers any sequences owned by it. Leave an
    // already-transferred sequence alone, and refuse a raced ownership change.
    transfers.push(`IF EXISTS (SELECT 1 ${match} AND pg_get_userbyid(item.${ownerField}) = 'postgres') THEN
      ${ddl}
      ELSIF ${kind === 'sequence' ? 'true' : 'false'} AND EXISTS
        (SELECT 1 ${match} AND pg_get_userbyid(item.${ownerField}) = '${owner}') THEN NULL;
      ELSE RAISE EXCEPTION 'Core object changed before ownership transfer'; END IF;`)
  }
  return `BEGIN;
  DO $ficus_target$ BEGIN
    IF current_database() <> '${name}' OR NOT EXISTS
      (SELECT 1 FROM pg_database WHERE oid = ${oid} AND datname = current_database() AND pg_get_userbyid(datdba) = 'postgres')
    THEN RAISE EXCEPTION 'Incorrect source PostgreSQL ownership target'; END IF;
    IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname IN ('public', 'drizzle')
      AND pg_get_userbyid(nspowner) NOT IN ('postgres', 'pg_database_owner'))
    THEN RAISE EXCEPTION 'Unexpected Core schema owner'; END IF;
  END $ficus_target$;
  ALTER DATABASE "${name}" OWNER TO "${owner}";
  REVOKE ALL ON DATABASE "${name}" FROM PUBLIC;
  GRANT CONNECT ON DATABASE "${name}" TO "${runtime}", "${migrator}";
  CREATE SCHEMA IF NOT EXISTS drizzle AUTHORIZATION "${owner}";
  ALTER SCHEMA drizzle OWNER TO "${owner}";
  REVOKE CREATE ON SCHEMA public FROM PUBLIC;
  DO $ficus_ownership$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'public' AND pg_get_userbyid(nspowner) = 'postgres')
    THEN ALTER SCHEMA public OWNER TO "${owner}"; END IF;
    ${transfers.join('\n')}
  END $ficus_ownership$;
  COMMIT;`
}
