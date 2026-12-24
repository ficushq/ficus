import { expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'
import { db } from './index'

// Apply the generated migration's own SQL to an isolated pre-migration copy of known_hosts_conflicts,
// never to the shared table.
const migration = await Bun.file(new URL('../../drizzle/0303_damp_lady_ursula.sql', import.meta.url)).text()
const statements = migration.split('--> statement-breakpoint').filter((statement) => statement.trim())
const addConstraint = statements.find((statement) => statement.includes('ADD CONSTRAINT'))!

const OLD_CONSTRAINT = 'known_hosts_conflicts_sandbox_id_host_key_type_box_key_core_key_unique'

// The same key with and without base64 padding: two rows under the old key-text constraint, one fingerprint.
const FP = { box: 'SHA256:boxfp', core: 'SHA256:corefp' }
const row = (id: string, sandbox: string, status: string, lastSeen: string, boxKey: string, fp = FP) =>
  `('${id}', '${sandbox}', 'git.example', 'ssh-mldsa44-ed25519', '${boxKey}', '${fp.box}', 'core', '${fp.core}', '${status}', '${lastSeen}')`

const ROWS = [
  // kept-box beats a newer open row
  row('00000000-0000-0000-0000-000000000001', 'a', 'open', '2026-12-02', 'k=='),
  row('00000000-0000-0000-0000-000000000002', 'a', 'kept-box', '2026-12-01', 'k'),
  // the most recently seen of two open rows
  row('00000000-0000-0000-0000-000000000003', 'b', 'open', '2026-12-01', 'k='),
  row('00000000-0000-0000-0000-000000000004', 'b', 'open', '2026-12-02', 'k'),
  // resolved-core and open: the newer one wins, whatever its status
  row('00000000-0000-0000-0000-000000000005', 'c', 'resolved-core', '2026-12-03', 'k=='),
  row('00000000-0000-0000-0000-000000000006', 'c', 'open', '2026-12-02', 'k'),
  // exact tie: the highest id
  row('00000000-0000-0000-0000-000000000007', 'd', 'open', '2026-12-01', 'k=='),
  row('00000000-0000-0000-0000-000000000008', 'd', 'open', '2026-12-01', 'k'),
  // unrelated: a different fingerprint pair on the same box and host survives
  row('00000000-0000-0000-0000-000000000009', 'a', 'open', '2026-12-01', 'other', {
    box: 'SHA256:x',
    core: 'SHA256:y',
  }),
]

async function withFixture(run: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<void>) {
  const namespace = `khc_pair_migration_${crypto.randomUUID().replaceAll('-', '')}`
  const rollback = new Error('owned migration fixture rollback')
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql.raw(`CREATE SCHEMA "${namespace}"`))
      await tx.execute(sql.raw(`SET LOCAL search_path TO "${namespace}", public`))
      await tx.execute(
        sql.raw(`CREATE TABLE "known_hosts_conflicts" (
          "id" uuid PRIMARY KEY, "sandbox_id" text NOT NULL, "host" text NOT NULL, "key_type" text NOT NULL,
          "box_key" text NOT NULL, "box_fingerprint" text NOT NULL, "core_key" text NOT NULL,
          "core_fingerprint" text NOT NULL, "status" text NOT NULL, "last_seen_at" timestamp NOT NULL,
          CONSTRAINT "${OLD_CONSTRAINT}" UNIQUE ("sandbox_id", "host", "key_type", "box_key", "core_key"))`)
      )
      await tx.execute(
        sql.raw(
          `INSERT INTO "known_hosts_conflicts" ("id","sandbox_id","host","key_type","box_key","box_fingerprint","core_key","core_fingerprint","status","last_seen_at") VALUES ${ROWS.join(',')}`
        )
      )
      await run(tx)
      throw rollback
    })
  } catch (error) {
    if (error !== rollback) throw error
  }
}

test('the migration keeps one row per fingerprint pair and the new constraint then holds', async () => {
  await withFixture(async (tx) => {
    for (const statement of statements) await tx.execute(sql.raw(statement))
    const rows = await tx.execute(sql.raw(`SELECT "id" FROM "known_hosts_conflicts" ORDER BY "id"`))
    expect(rows.map((r) => (r.id as string).slice(-1))).toEqual(['2', '4', '5', '8', '9'])
  })
})

test('the constraint alone fails on those rows, so the cleanup is needed', async () => {
  await withFixture(async (tx) => {
    await tx.execute(sql.raw(`ALTER TABLE "known_hosts_conflicts" DROP CONSTRAINT "${OLD_CONSTRAINT}"`))
    await expect(
      (async () => {
        await tx.execute(sql.raw(addConstraint))
      })()
    ).rejects.toThrow()
  })
})
