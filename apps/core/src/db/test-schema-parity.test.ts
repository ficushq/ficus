import '../test-utils/require-test-db'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'
import { MONOREPO_ROOT } from '../lib/paths'
import { createPostgresConnection, getDirectConnectionString } from './connection'
import { expectedTableColumns } from './expected-schema'
import { migrateDatabase } from './migrator'

/**
 * The deliberate differences: tables that a migration renamed. Postgres keeps the names of a renamed
 * table's constraints, so production has them under the former table name and the test database under
 * the present one. Only the prefix of the name may differ, and only for these tables; an entry without
 * a difference fails too. Prefer a migration that renames the constraints over a new entry.
 */
const RENAMED_TABLES: Record<string, string> = {
  local_deployments: 'sandbox_previews', // migration 0014
  squad_presets: 'squad_types', // migration 0169
  workflow_bindings: 'work_style_bindings', // migration 0169
  workflows: 'work_styles', // migration 0169
}

/**
 * Left on the shared table by `ensureLegacyWorkStreamFixtureSchema`, which gives fixture tests the
 * column from before the work stream assignment migration. Present only when such a file ran earlier.
 */
const FIXTURE_LEFTOVERS = new Set(['work_streams.work_streams_assignee_agent_id_fkey'])

const databaseName = `schema_parity_${crypto.randomUUID().replaceAll('-', '')}`
const urlFor = (name: string) => {
  const url = new URL(getDirectConnectionString())
  url.pathname = `/${name}`
  return url.toString()
}
const connect = (name: string) => createPostgresConnection(urlFor(name), { max: 1, onnotice: () => {} })
let admin: ReturnType<typeof connect>
let migrated: ReturnType<typeof connect>
let shared: ReturnType<typeof connect>

/**
 * Every index and constraint on the tables schema.ts declares: `table.name` -> definition. NOT NULL
 * constraints go by their column: Postgres names them itself, and a renamed column keeps the old name.
 */
async function definitions(client: ReturnType<typeof connect>): Promise<Map<string, string>> {
  const tables = [...expectedTableColumns().keys()]
  const rows = await client<{ key: string; definition: string }[]>`
    SELECT t.relname || '.' || i.relname AS key,
      pg_get_indexdef(i.oid) || CASE WHEN x.indisvalid AND x.indisready THEN '' ELSE ' (invalid)' END AS definition
    FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_class t ON t.oid = x.indrelid
    WHERE t.relnamespace = 'public'::regnamespace AND t.relname IN ${client(tables)}
      AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = i.oid AND c.contype IN ('p', 'u', 'x'))
    UNION ALL
    SELECT t.relname || '.' || CASE WHEN c.contype = 'n' THEN pg_get_constraintdef(c.oid) ELSE c.conname END,
      pg_get_constraintdef(c.oid)
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
    WHERE t.relnamespace = 'public'::regnamespace AND t.relname IN ${client(tables)}`
  return new Map(rows.map((row) => [row.key, row.definition]))
}

beforeAll(async () => {
  admin = connect('postgres')
  await admin.unsafe(`CREATE DATABASE "${databaseName}"`)
  migrated = connect(databaseName)
  const connection = await migrated.reserve()
  try {
    await migrateDatabase(connection, { migrationsFolder: join(MONOREPO_ROOT, 'apps/core/drizzle') })
  } finally {
    connection.release()
  }
  shared = createPostgresConnection(getDirectConnectionString(), { max: 1, onnotice: () => {} })
}, 60_000)

afterAll(async () => {
  await shared?.end()
  await migrated?.end()
  if (admin) {
    await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`)
    await admin.end()
  }
})

/** Production's definitions with the constraints of a renamed table under its present name. */
function underPresentNames(production: Map<string, string>) {
  const used = new Set<string>()
  const renamed = new Map(
    [...production].map(([key, definition]) => {
      const [table, name] = [key.slice(0, key.indexOf('.')), key.slice(key.indexOf('.') + 1)]
      const former = RENAMED_TABLES[table]
      if (!former || definition.includes('INDEX') || !name.startsWith(`${former}_`)) return [key, definition]
      used.add(table)
      return [`${table}.${table}${name.slice(former.length)}`, definition]
    })
  )
  return { renamed, used }
}

test('the test database has the indexes and constraints of a migrated production database', async () => {
  const { renamed: production, used } = underPresentNames(await definitions(migrated))
  const actual = await definitions(shared)
  expect(production.size).toBeGreaterThan(500)
  const differences = [...new Set([...production.keys(), ...actual.keys()])]
    .filter((key) => production.get(key) !== actual.get(key) && !FIXTURE_LEFTOVERS.has(key))
    .sort()
    .map((key) => `${key}: production has ${production.get(key) ?? 'none'}, test has ${actual.get(key) ?? 'none'}`)
  expect(differences).toEqual([])
  expect([...used].sort()).toEqual(Object.keys(RENAMED_TABLES).sort())
})
