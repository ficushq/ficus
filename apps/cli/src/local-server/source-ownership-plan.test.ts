import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  identifyManagedSourceObjects,
  managedOwnershipTransfer,
  type SourceCatalogObject,
} from './source-ownership-plan'

let stage: string
const old = '0000_legacy-failure'
const next = '0001_contract'
const sql = 'CREATE TABLE work_streams(id int);\n'
const applied = [{ timestamp: '1234', hash: createHash('sha256').update(sql).digest('hex') }]
const appObjects: SourceCatalogObject[] = [
  { schema: 'public', name: 'work_streams', kind: 'table', owner: 'postgres', extensionOwned: false },
  { schema: 'public', name: 'work_stream_state', kind: 'enum', owner: 'postgres', extensionOwned: false },
  { schema: 'public', name: 'work_stream_number_seq', kind: 'sequence', owner: 'postgres', extensionOwned: false },
  {
    schema: 'public',
    name: 'work_streams_identity_seq',
    kind: 'sequence',
    owner: 'postgres',
    extensionOwned: false,
    ownedBy: { schema: 'public', name: 'work_streams' },
  },
  { schema: 'drizzle', name: '__drizzle_migrations', kind: 'table', owner: 'postgres', extensionOwned: false },
  {
    schema: 'drizzle',
    name: '__drizzle_migrations_id_seq',
    kind: 'sequence',
    owner: 'postgres',
    extensionOwned: false,
  },
]
const snapshot = {
  tables: { 'public.work_streams': { name: 'work_streams', schema: '' } },
  enums: { 'public.work_stream_state': { name: 'work_stream_state', schema: 'public' } },
  sequences: { 'public.work_stream_number_seq': { name: 'work_stream_number_seq', schema: 'public' } },
}

beforeEach(() => {
  stage = mkdtempSync(join(tmpdir(), 'ficus-ownership-'))
  const migrations = join(stage, 'apps/core/drizzle')
  mkdirSync(join(migrations, 'meta'), { recursive: true })
  writeFileSync(join(migrations, `${old}.sql`), sql)
  writeFileSync(join(migrations, `${next}.sql`), 'SELECT 1;\n')
  writeFileSync(
    join(migrations, 'meta/_journal.json'),
    JSON.stringify({
      entries: [
        { tag: old, when: 1234 },
        { tag: next, when: 1235 },
      ],
    })
  )
})
afterEach(() => rmSync(stage, { recursive: true, force: true }))

describe('managed source catalog ownership preflight', () => {
  test('identifies only application and journal objects matched by the applied Core snapshot', async () => {
    const files: string[] = []
    const result = await identifyManagedSourceObjects(
      stage,
      applied,
      [
        ...appObjects,
        { schema: 'public', name: 'vector_index_catalog', kind: 'table', owner: 'postgres', extensionOwned: true },
        { schema: 'cron', name: 'job', kind: 'table', owner: 'postgres', extensionOwned: false },
      ],
      async (path) => {
        files.push(path)
        return snapshot
      }
    )
    expect(result).toEqual(appObjects)
    expect(files).toEqual(['apps/core/drizzle/meta/0000_snapshot.json'])
  })

  test('refuses mismatched applied SQL before using the catalog as authority', async () => {
    let snapshots = 0
    await expect(
      identifyManagedSourceObjects(stage, [{ ...applied[0]!, hash: 'f'.repeat(64) }], appObjects, async () => {
        snapshots++
        return snapshot
      })
    ).rejects.toThrow('applied Core journal does not match')
    expect(snapshots).toBe(0)
  })

  test('does not take a known object from a different owner or silently transfer an unknown target object', async () => {
    const known = appObjects[0]!
    await expect(
      identifyManagedSourceObjects(stage, applied, [{ ...known, owner: 'different_login' }], async () => snapshot)
    ).rejects.toThrow('ownership')
    await expect(
      identifyManagedSourceObjects(
        stage,
        applied,
        [...appObjects, { ...known, name: 'operator_table' }],
        async () => snapshot
      )
    ).rejects.toThrow('outside the applied Core snapshot')
  })

  test('renders scoped role change statements without globally reassigning the bootstrap role', () => {
    const transfer = managedOwnershipTransfer(
      {
        name: 'ficus',
        oid: 42,
        owner: 'ficus_owner_0123',
        runtime: 'ficus_runtime_0123',
        migrator: 'ficus_migrator_0123',
      },
      appObjects
    )
    expect(transfer).toContain('oid = 42')
    expect(transfer).toContain('ALTER DATABASE "ficus" OWNER TO "ficus_owner_0123"')
    expect(transfer).toContain('ALTER TABLE "public"."work_streams" OWNER TO "ficus_owner_0123"')
    expect(transfer).toContain('ALTER TYPE "public"."work_stream_state" OWNER TO "ficus_owner_0123"')
    expect(transfer).toContain('ALTER TABLE "drizzle"."__drizzle_migrations" OWNER TO "ficus_owner_0123"')
    expect(transfer).not.toContain('REASSIGN OWNED')
    expect(transfer).not.toContain('ALTER ROLE postgres')
    expect(() =>
      managedOwnershipTransfer({ name: 'ficus', oid: 42, owner: 'x', runtime: 'y', migrator: 'z' }, [])
    ).toThrow('Invalid managed source role scope')
  })

  test('allows an empty target with provider extensions without using a source snapshot', async () => {
    const result = await identifyManagedSourceObjects(
      stage,
      [],
      [
        {
          schema: 'public',
          name: 'vector_index_catalog',
          kind: 'table',
          owner: 'postgres',
          extensionOwned: true,
        },
      ],
      async () => {
        throw new Error('There should not be an applied snapshot')
      }
    )
    expect(result).toEqual([])
  })
})
