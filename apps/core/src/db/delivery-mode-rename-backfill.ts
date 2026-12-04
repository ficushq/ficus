import type postgres from 'postgres'

/*
 * Migration 0280: the delivery modes pr-merge and pr-auto-merge are stored as reviewed-merge and
 * auto-merge, a flow that selected local-merge becomes auto-merge, and a stream that merges locally
 * keeps its flow's mode with the record at completion.merge instead of completion.mode =
 * 'local-merge' plus completion.localMergeFallback.
 *
 * The transforms are frozen copies of the rename as it shipped. They must not import the runtime
 * helpers in @ficus/shared, so later edits to those cannot change what this migration did.
 */

type JsonObject = Record<string, unknown>
const object = (value: unknown): value is JsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const RENAMED: Record<string, string> = {
  'pr-merge': 'reviewed-merge',
  'pr-auto-merge': 'auto-merge',
  'local-merge': 'auto-merge',
}
const renamed = (mode: unknown): string | undefined =>
  typeof mode === 'string' && Object.hasOwn(RENAMED, mode) ? RENAMED[mode] : undefined
const MERGE_MODES = ['reviewed-merge', 'auto-merge']
const LOCAL_MERGE_REASONS = ['no-github-connection', 'no-code-host-remote']

/**
 * Deep walk of flow-shaped JSON: wherever an object has a `completion` object whose `mode` is a
 * former name, write the current one. That covers definitions, set-completion customizations,
 * recorded revisions, preset templates and held-back merge bases. A legacy stream-create action
 * (schedules) names the mode as `completionMode`, which is renamed the same way. Prose (a step's
 * instructions that mention pr-merge) is never touched.
 */
export function upgradeFlowDeliveryModes(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(upgradeFlowDeliveryModes)
  if (!object(value)) return value
  const next = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, upgradeFlowDeliveryModes(item)]))
  if (object(next.completion)) {
    const mode = renamed(next.completion.mode)
    if (mode) next.completion = { ...next.completion, mode }
  }
  const completionMode = renamed(next.completionMode)
  if (completionMode) next.completionMode = completionMode
  return next
}

/**
 * A work stream's top-level `metadata.completion` only:
 * - a former name in `mode` becomes the current one;
 * - `{ mode: 'local-merge', localMergeFallback: { from, reason, resolvedAt } }` with a valid record
 *   becomes `{ mode: <current name of from>, merge: { method: 'local', reason, resolvedAt } }`,
 *   keeping every other key (such as completedAt);
 * - `{ mode: 'local-merge' }` with no record is a stream whose flow selected local-merge: it becomes
 *   `{ mode: 'auto-merge', merge: { method: 'local', reason: 'flow-selected-local-merge', resolvedAt: '' } }`,
 *   so it keeps merging locally until a delivery pull request is bound (a code host that repository
 *   setup recorded does not end it);
 * - a malformed record is left as it is.
 * Nothing else in the stream's metadata changes.
 */
export function upgradeStreamCompletion(metadata: unknown): unknown {
  if (!object(metadata) || !object(metadata.completion)) return metadata
  const { localMergeFallback: record, ...completion } = metadata.completion
  if (completion.mode === 'local-merge' && record === undefined)
    return {
      ...metadata,
      completion: {
        ...completion,
        mode: 'auto-merge',
        merge: { method: 'local', reason: 'flow-selected-local-merge', resolvedAt: '' },
      },
    }
  if (completion.mode === 'local-merge' && object(record)) {
    const mode =
      record.from === 'local-merge'
        ? undefined
        : (renamed(record.from) ?? (MERGE_MODES.includes(record.from as string) ? (record.from as string) : undefined))
    if (!mode || !LOCAL_MERGE_REASONS.includes(record.reason as string)) return metadata
    return {
      ...metadata,
      completion: {
        ...completion,
        mode,
        merge: {
          method: 'local',
          reason: record.reason,
          resolvedAt: typeof record.resolvedAt === 'string' ? record.resolvedAt : '',
        },
      },
    }
  }
  const mode = renamed(completion.mode)
  if (!mode) return metadata
  return { ...metadata, completion: { ...metadata.completion, mode } }
}

const NEEDLES = ['"pr-merge"', '"pr-auto-merge"', '"local-merge"']

const FLOW_TARGETS = [
  ['workflows', ['id'], ['definition', 'yaml_template', 'yaml_template_hold']],
  ['squad_presets', ['id'], ['workflows', 'yaml_template', 'schedule_templates']],
  ['squads', ['id'], ['metadata']],
  ['schedules', ['id'], ['action']],
  ['work_stream_flow_runs', ['work_stream_id'], ['source', 'state']],
  ['work_stream_flow_transitions', ['work_stream_id', 'request_id'], ['command']],
  ['assistant_conversations', ['id'], ['editor']],
] as const

/** Runs just before the 0280 marker statement, inside that migration's transaction. */
export async function backfillDeliveryModeNames(connection: postgres.ReservedSql): Promise<void> {
  for (const [table, keys, columns] of FLOW_TARGETS)
    await rewrite(connection, table, keys, columns, upgradeFlowDeliveryModes, NEEDLES)
  await rewrite(connection, 'work_streams', ['id'], ['metadata'], upgradeStreamCompletion, NEEDLES)
}

/**
 * Keyset-paged over the table's primary key (so each page walks the key index from where the last
 * one stopped, as 0196 does), reading candidate rows only. Writes only changed values and touches no
 * timestamp.
 */
async function rewrite(
  connection: postgres.ReservedSql,
  table: string,
  keys: readonly string[],
  columns: readonly string[],
  transform: (value: unknown) => unknown,
  needles: string[]
): Promise<void> {
  const keyList = keys.join(', ')
  const candidate = columns
    .flatMap((column) => needles.map((needle) => `${column}::text LIKE '%${needle}%'`))
    .join(' OR ')
  let after: unknown[] | null = null
  while (true) {
    const afterKey = after ? `(${keyList}) > (${keys.map((_, index) => `$${index + 1}`).join(', ')})` : 'true'
    const rows: JsonObject[] = await connection.unsafe(
      `SELECT ${keyList}, ${columns.join(', ')} FROM ${table}
       WHERE ${afterKey} AND (${candidate}) ORDER BY ${keyList} LIMIT 250 FOR UPDATE`,
      (after ?? []) as never
    )
    if (!rows.length) break
    for (const row of rows) {
      for (const column of columns) {
        const next = transform(row[column])
        if (JSON.stringify(next) !== JSON.stringify(row[column]))
          await connection.unsafe(
            `UPDATE ${table} SET ${column}=$1::text::jsonb WHERE ${keys.map((key, index) => `${key} = $${index + 2}`).join(' AND ')}`,
            [next === null ? null : JSON.stringify(next), ...keys.map((key) => row[key])] as never
          )
      }
    }
    if (rows.length < 250) break
    const last = rows.at(-1)!
    after = keys.map((key) => last[key])
  }
}
