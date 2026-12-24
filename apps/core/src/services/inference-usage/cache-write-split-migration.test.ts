import { expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'
import { db } from '../../db'

// Apply the generated migration's own SQL to isolated copies of the ledger tables, never to the shared ones.
const migration = await Bun.file(new URL('../../../drizzle/0304_flawless_dragon_man.sql', import.meta.url)).text()
const statements = migration.split('--> statement-breakpoint').filter((statement) => statement.trim())

test('existing calls and rollups get an unknown one-hour split, without rewriting either table', async () => {
  const namespace = `ledger_cache_split_${crypto.randomUUID().replaceAll('-', '')}`
  const rollback = new Error('owned migration fixture rollback')
  try {
    await db.transaction(async (tx) => {
      const run = (statement: string) => tx.execute(sql.raw(statement))
      await run(`CREATE SCHEMA "${namespace}"`)
      await run(`SET LOCAL search_path TO "${namespace}", public`)
      for (const table of ['inference_usage', 'inference_usage_daily']) {
        await run(`CREATE TABLE "${table}" (LIKE public.${table} INCLUDING DEFAULTS)`)
        await run(`ALTER TABLE "${table}" DROP COLUMN cache_write_1h_tokens`)
      }
      await run(`ALTER TABLE "inference_usage_daily" DROP COLUMN cache_write_split_tokens`)
      await run(`INSERT INTO "inference_usage" (feature, cache_write_tokens) VALUES ('agent-turn', 100)`)
      await run(
        `INSERT INTO "inference_usage_daily" (day, feature, billing, cache_write_tokens)
         VALUES ('2026-01-01', 'agent-turn', 'api', 100)`
      )
      // A table rewrite, which would lock a large ledger for its duration, changes the file node.
      const files = async () => [
        ...(await run(
          `SELECT pg_relation_filenode('inference_usage') AS calls, pg_relation_filenode('inference_usage_daily') AS days`
        )),
      ]
      const before = await files()

      for (const statement of statements) await run(statement)

      expect(await files()).toEqual(before)
      expect([
        ...(await run(`SELECT cache_write_tokens::int AS w, cache_write_1h_tokens AS h FROM inference_usage`)),
      ]).toEqual([{ w: 100, h: null }])
      expect([
        ...(await run(
          `SELECT cache_write_tokens::int AS w, cache_write_1h_tokens::int AS h, cache_write_split_tokens::int AS s
           FROM inference_usage_daily`
        )),
      ]).toEqual([{ w: 100, h: 0, s: 0 }])
      throw rollback
    })
  } catch (error) {
    if (error !== rollback) throw error
  }
})
