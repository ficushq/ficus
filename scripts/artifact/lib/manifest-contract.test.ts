import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildManifest } from './manifest'

test('only a candidate carrying an assignment schema contraction advertises the signed floor', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'manifest-contract-'))
  try {
    const folder = join(rootDir, 'apps/core/drizzle')
    await mkdir(join(folder, 'meta'), { recursive: true })
    const journal = (tags: string[]) =>
      writeFile(
        join(folder, 'meta/_journal.json'),
        JSON.stringify({
          entries: tags.map((tag, idx) => ({ tag, idx, when: idx + 1, breakpoints: true })),
        })
      )
    const opts = { rootDir, commit: 'a'.repeat(40), commitDate: '2026-12-11T00:00:00Z', bun: '1.4.2', builder: 'test' }
    await writeFile(join(folder, '0100_expansion.sql'), 'CREATE TABLE "workflow_continuations" (id uuid);')
    await journal(['0100_expansion'])
    expect((await buildManifest(opts)).schemaContract).toBeUndefined()
    await writeFile(join(folder, '0101_contract.sql'), 'ALTER TABLE "work_streams" DROP COLUMN "assignee_agent_id";')
    // Unjournaled scratch SQL is not part of the migration set or schema floor.
    expect((await buildManifest(opts)).schemaContract).toBeUndefined()
    await journal(['0100_expansion', '0101_contract'])
    await expect(buildManifest(opts)).rejects.toThrow('requires the guarded assignment import')
    await writeFile(
      join(folder, '0101_contract.sql'),
      `SELECT 1 AS "ficus_work_stream_assignment_contract_v1";--> statement-breakpoint
      ALTER TABLE "work_streams" DROP COLUMN "assignee_agent_id";`
    )
    await expect(buildManifest(opts)).rejects.toThrow('both legacy schema removals')
    await writeFile(
      join(folder, '0101_contract.sql'),
      `SELECT 1 AS "ficus_work_stream_assignment_contract_v1";--> statement-breakpoint
      ALTER TABLE "work_streams" DROP COLUMN "assignee_agent_id";--> statement-breakpoint
      DROP TABLE "work_stream_continuations";`
    )
    expect((await buildManifest(opts)).schemaContract).toBe('work-stream-assignees-v1')
  } finally {
    await rm(rootDir, { recursive: true, force: true })
  }
})
