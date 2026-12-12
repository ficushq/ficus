import { expect, test } from 'bun:test'
import { workStreamAssignmentContractMigrations } from './work-stream-contract-marker'

const marker = 'SELECT 1 AS "ficus_work_stream_assignment_contract_v1";'
const assignee = 'ALTER TABLE "work_streams" DROP COLUMN "assignee_agent_id";'
const ledger = 'DROP TABLE "work_stream_continuations";'
const legacyAssignee = 'ALTER TABLE "work_stream_continuations" DROP COLUMN "assignee_agent_id";'
const classify = (migrations: string[][]) => workStreamAssignmentContractMigrations(migrations, (sql) => sql)

test('only a single canonical marker with both removals identifies the schema floor', () => {
  const ordinary = ['ALTER TABLE "work_streams" ADD COLUMN "name" text;']
  const marked = [marker, assignee, ledger]
  expect(classify([ordinary, marked])).toEqual(new Set([marked]))
  expect(classify([ordinary])).toEqual(new Set())
  expect(() => classify([marked, [...marked]])).toThrow('must run in exactly one migration')
})

test('refuses unmarked, incomplete, and non-canonical assignment retirements', () => {
  for (const sql of [assignee, ledger, legacyAssignee]) {
    expect(() => classify([[sql]])).toThrow('requires the guarded assignment import')
  }
  for (const statements of [
    [marker, assignee],
    [marker, ledger],
    [marker, assignee, `-- ${ledger}`],
  ]) {
    expect(() => classify([statements])).toThrow('must share the same migration with both legacy schema removals')
  }
  for (const malformed of [`-- ${marker}`, marker.replace('1', '0'), marker.replaceAll('"', '')]) {
    expect(() => classify([[malformed, assignee, ledger]])).toThrow('Malformed work stream assignment contract marker')
  }
  expect(() => classify([[marker, marker, assignee, ledger]])).toThrow(
    'Malformed work stream assignment contract marker'
  )
})
