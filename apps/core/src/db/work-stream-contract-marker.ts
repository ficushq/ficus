export const WORK_STREAM_SCHEMA_CONTRACT = 'work-stream-assignees-v1'
export const WORK_STREAM_ASSIGNMENT_CONTRACT_MARKER = 'ficus_work_stream_assignment_contract_v1'

const MARKER_STATEMENT = `SELECT 1 AS "${WORK_STREAM_ASSIGNMENT_CONTRACT_MARKER}"`
const DROPPED_ASSIGNEE =
  /\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:("public"|public)\s*\.\s*)?("(?:work_streams|work_stream_continuations)"|work_streams|work_stream_continuations)\s+DROP\s+COLUMN\s+(?:IF\s+EXISTS\s+)?("assignee_agent_id"|assignee_agent_id)(?![a-z_0-9])/i
const DROPPED_LEGACY_LEDGER =
  /\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:("public"|public)\s*\.\s*)?("work_stream_continuations"|work_stream_continuations)(?![a-z_0-9])/i

// For a marked migration, a commented-out removal or string literal does not
// count. Require a standalone DROP and preserve the case of quoted names.
function standaloneDrop(pattern: RegExp, statement: string): string | undefined {
  const sql = statement.trim()
  const match = pattern.exec(sql)
  if (match?.index !== 0 || !/^(?:\s+(?:CASCADE|RESTRICT))?\s*;?$/i.test(sql.slice(match[0].length))) return
  const [schema, table, column] = match
    .slice(1)
    .map((name) => (name?.startsWith('"') ? name.slice(1, -1) : name?.toLowerCase()))
  if ((schema && schema !== 'public') || (column && column !== 'assignee_agent_id')) return
  return table
}

/** Classify the canonical assignment import without loading the migrator or connecting to PostgreSQL. */
export function workStreamAssignmentContractMigrations<T>(
  migrations: readonly T[],
  statementsOf: (migration: T) => readonly string[]
): Set<T> {
  const contracts = new Set<T>()
  for (const migration of migrations) {
    const statements = statementsOf(migration)
    const markers = statements.filter((statement) =>
      statement.toLowerCase().includes(WORK_STREAM_ASSIGNMENT_CONTRACT_MARKER)
    )
    const [marker] = markers
    if (!marker) {
      if (statements.some((statement) => DROPPED_ASSIGNEE.test(statement) || DROPPED_LEGACY_LEDGER.test(statement)))
        throw new Error('Retiring a work stream assignment store requires the guarded assignment import')
      continue
    }
    if (markers.length !== 1 || marker.trim().replace(/;$/, '').trimEnd() !== MARKER_STATEMENT)
      throw new Error('Malformed work stream assignment contract marker')

    const dropsAssignee = statements.some((sql) => standaloneDrop(DROPPED_ASSIGNEE, sql) === 'work_streams')
    const dropsLegacyLedger = statements.some(
      (sql) => standaloneDrop(DROPPED_LEGACY_LEDGER, sql) === 'work_stream_continuations'
    )
    if (!dropsAssignee || !dropsLegacyLedger)
      throw new Error('The assignment import must share the same migration with both legacy schema removals')
    contracts.add(migration)
  }
  if (contracts.size > 1) throw new Error('The work stream assignment import must run in exactly one migration')
  return contracts
}
