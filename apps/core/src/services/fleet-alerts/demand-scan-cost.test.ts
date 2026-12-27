import { expect, test } from 'bun:test'
import { createBlankWorkflow, createWorkflowRun, resolveWorkflow } from '@ficus/shared'
import { sql, type SQL } from 'drizzle-orm'
import { db, type DbTx } from '../../db'
import { ensureQueryIndex } from '../../test-utils/message-query-indexes'
import { squadDemandQuery } from './demand'
import { overdueCandidatesQuery } from './overdue-tool-calls'
import { streamDemandClocksQuery, type StreamDemandRoute } from './scoped-progress'

const NOW = new Date('2026-08-18T12:00:00.000Z')
const ACTIVE = 12
const HISTORY = 4000
const OTHER_SQUADS = 40

interface PlanNode {
  'Relation Name'?: string
  Alias?: string
  'Actual Rows': number
  'Actual Loops': number
  'Rows Removed by Filter'?: number
  'Rows Removed by Index Recheck'?: number
  Plans?: PlanNode[]
}

/** Rows each table gave to a statement, counting the ones it threw away and every repeat. */
async function rowsRead(tx: DbTx, query: SQL) {
  const [row] = await tx.execute(sql`EXPLAIN (ANALYZE, FORMAT JSON) ${query}`)
  const read: Record<string, number> = {}
  const visit = (node: PlanNode) => {
    const table = node['Relation Name']
    // The parked rule for one agent (`boundToParkedFlowSql`). For many turns Postgres answers it by agent or
    // from all queued streams, whichever its statistics favor, so the rows read could change without new work.
    expect(node.Alias).not.toBe('parked_binding')
    if (table) {
      const each =
        node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Index Recheck'] ?? 0)
      read[table] = (read[table] ?? 0) + each * node['Actual Loops']
    }
    node.Plans?.forEach(visit)
  }
  visit((row!['QUERY PLAN'] as [{ Plan: PlanNode }])[0].Plan)
  return read
}

// Wall-clock time says little on a shared machine; the rows a plan touches do not depend on it.
test('the snapshot reads active work, not the agents, streams and messages a squad has collected', async () => {
  // Migrations create these; the test schema push leaves them out.
  for (const index of [
    'idx_agents_squad_id',
    'idx_executions_status_started_at',
    'idx_executions_flow_stream',
    'idx_executions_agent_run_runtime',
    'idx_work_streams_status_updated_at',
    'idx_workflow_binding_key',
    'idx_work_stream_waits_open',
    'idx_work_stream_waits_stream_closed',
    'idx_slot_waiters_owner_status_ended',
    'idx_inbox_agent_undelivered',
    'idx_monitors_agent_status',
    'idx_messages_agent_execution',
    'idx_messages_pending_uninjected_fifo',
  ])
    await ensureQueryIndex(index)

  const squadId = crypto.randomUUID()
  const poolId = crypto.randomUUID()
  const definition = createBlankWorkflow()
  const state = JSON.stringify(createWorkflowRun(definition))
  const source = JSON.stringify(resolveWorkflow({ kind: 'inline', definition }))
  const rollback = new Error('rollback')
  type Reads = Record<string, number>
  // One entry per state of the crew statistics: not analyzed, analyzed.
  const alone: Reads[] = []
  // The same, for each state of the squad statistics.
  const small: Reads[][] = []
  const large: Reads[][] = []
  await db
    .transaction(async (tx) => {
      await tx.execute(sql`CREATE FUNCTION pg_temp.fid(kind text, n int) RETURNS uuid LANGUAGE sql IMMUTABLE
        AS $$ SELECT md5(kind || ${sql.raw(`'${squadId}'`)} || n)::uuid $$`)
      await tx.execute(
        sql`INSERT INTO squads (id, name, purpose) VALUES (${squadId}, ${`scan-${squadId}`}, 'scan cost')`
      )
      await tx.execute(sql`INSERT INTO slot_pools (id, squad_id, key, capacity, created_by)
        VALUES (${poolId}, ${squadId}, 'scan', 1, 'test')`)
      // Numbers 1 to ACTIVE are open work; everything after them is finished.
      const add = async (from: number, to: number) => {
        const open = sql`n <= ${ACTIVE}`
        const series = sql`generate_series(${from}::int, ${to}::int) AS n`
        const then = sql`${NOW.toISOString()}::timestamptz - n * interval '1 minute' - interval '1 hour'`
        await tx.execute(sql`INSERT INTO agents (id, agent_type_id, squad_id, status)
          SELECT pg_temp.fid('agent', n), 'engineer', ${squadId},
            (CASE WHEN ${open} THEN 'idle' WHEN n % 2 = 0 THEN 'dormant' ELSE 'terminated' END)::agent_status FROM ${series}`)
        await tx.execute(sql`INSERT INTO work_streams (id, squad_id, title, status, agent_ids, created_at, updated_at)
          SELECT pg_temp.fid('stream', n), ${squadId}, 'scan', (CASE WHEN ${open} THEN 'active' ELSE 'done' END)::work_stream_status,
            ARRAY[pg_temp.fid('agent', n)], ${then}, ${then} FROM ${series}`)
        await tx.execute(sql`INSERT INTO work_stream_flow_runs
          (work_stream_id, create_request_id, create_request_hash, source, state, created_by, activated, attempt_agents)
          SELECT pg_temp.fid('stream', n), gen_random_uuid(), 'test', ${source}::text::jsonb,
            CASE WHEN ${open} THEN ${state}::text::jsonb ELSE jsonb_set(${state}::text::jsonb, '{status}', '"completed"') END,
            'test', true, jsonb_build_object('1', pg_temp.fid('agent', n)) FROM ${series}`)
        await tx.execute(sql`INSERT INTO workflow_bindings (agent_id, work_stream_id, participant_id, binding_key, agent_snapshot)
          SELECT pg_temp.fid('agent', n), pg_temp.fid('stream', n), 'worker', 'worker', '{}' FROM ${series}`)
        await tx.execute(sql`INSERT INTO work_stream_waits (work_stream_id, type, opened_at, closed_at)
          SELECT pg_temp.fid('stream', n), 'manual', ${then}, ${then} FROM ${series}`)
        await tx.execute(sql`INSERT INTO executions (id, agent_id, status, flow_context, started_at, run_started_at, ended_at)
          SELECT pg_temp.fid('execution', n), pg_temp.fid('agent', n),
            (CASE WHEN n <= 3 THEN 'running' WHEN n <= 6 THEN 'queued' ELSE 'completed' END)::execution_status,
            jsonb_build_object('workStreamId', pg_temp.fid('stream', n), 'attemptId', 1, 'stepId', ${definition.steps[0]!.id}::text),
            ${then}, ${then}, CASE WHEN n > 6 THEN ${then} END FROM ${series}`)
        await tx.execute(sql`INSERT INTO messages (agent_id, role, content, created_at, metadata)
          SELECT pg_temp.fid('agent', n), 'assistant', '', ${then},
            jsonb_build_object('executionId', pg_temp.fid('execution', n)) FROM ${series}`)
        // A readiness notice is looked up in its stream and the waits of that stream.
        await tx.execute(sql`INSERT INTO inbox
          (recipient_type, recipient_id, sender_type, content, read_at, delivered_at, created_at, metadata)
          SELECT 'agent', pg_temp.fid('agent', n)::text, 'system', 'mail', CASE WHEN n > ${ACTIVE} THEN ${then} END,
            CASE WHEN n > ${ACTIVE} THEN ${then} END, ${then},
            jsonb_build_object('source', 'delivery-readiness', 'workStreamId', pg_temp.fid('stream', n)) FROM ${series}`)
        await tx.execute(sql`INSERT INTO slot_waiters (pool_id, owner_agent_id, status, queued_at, ended_at)
          SELECT ${poolId}, pg_temp.fid('agent', n), 'granted', ${then}, ${then} FROM ${series}`)
        await tx.execute(sql`INSERT INTO monitors
          (agent_id, sandbox_id, label, command, process_id, status, timeout_ms, max_batch_lines, max_batch_bytes, batch_debounce_ms)
          SELECT pg_temp.fid('agent', n), 's', 'l', 'c', 'p', 'exited', 1000, 10, 1000, 500 FROM ${series}`)
        await tx.execute(
          sql`ANALYZE agents, work_streams, work_stream_flow_runs, workflow_bindings, work_stream_waits, executions, messages, inbox, slot_waiters, monitors`
        )
      }
      // Queued turns of many crews, one of them parked.
      const addCrews = async () => {
        const series = sql`generate_series(1, 30) AS n`
        await tx.execute(sql`INSERT INTO work_streams (id, squad_id, title, status)
          SELECT pg_temp.fid('crew-stream', n), ${squadId}, 'crew', (CASE WHEN n = 1 THEN 'queued' ELSE 'done' END)::work_stream_status
          FROM ${series}`)
        await tx.execute(sql`INSERT INTO agents (id, agent_type_id, squad_id, status)
          SELECT pg_temp.fid('crew', n), 'engineer', ${squadId}, 'idle' FROM ${series}`)
        await tx.execute(sql`INSERT INTO workflow_bindings (agent_id, work_stream_id, participant_id, binding_key, agent_snapshot)
          SELECT pg_temp.fid('crew', n), pg_temp.fid('crew-stream', n), 'worker', 'worker', '{}' FROM ${series}`)
        await tx.execute(sql`INSERT INTO work_stream_flow_runs
          (work_stream_id, create_request_id, create_request_hash, source, state, created_by, activated, attempt_agents)
          SELECT pg_temp.fid('crew-stream', n), gen_random_uuid(), 'test', ${source}::text::jsonb, ${state}::text::jsonb,
            'test', true, jsonb_build_object('1', pg_temp.fid('crew', n)) FROM ${series}`)
        await tx.execute(sql`INSERT INTO executions (agent_id, status, started_at)
          SELECT pg_temp.fid('crew', n), 'queued', ${NOW.toISOString()}::timestamptz - interval '1 hour' FROM ${series}`)
      }
      // Squads that other tests left behind, each with a pool and a due schedule that asks for its open stream.
      const addOtherSquads = async () => {
        const series = sql`generate_series(1, ${OTHER_SQUADS}::int) AS n`
        await tx.execute(sql`INSERT INTO squads (id, name, purpose)
          SELECT pg_temp.fid('squad', n), 'other-' || pg_temp.fid('squad', n), 'left over' FROM ${series}`)
        await tx.execute(sql`INSERT INTO slot_pools (squad_id, key, capacity, created_by)
          SELECT pg_temp.fid('squad', n), 'other', 1, 'test' FROM ${series}`)
        await tx.execute(sql`INSERT INTO schedules (scope_type, scope_id, name, schedule, action, next_trigger_at)
          SELECT 'squad', pg_temp.fid('squad', n), 'other', '{}', '{"type": "create_work_stream"}',
            ${NOW.toISOString()}::timestamptz - interval '1 hour' FROM ${series}`)
      }
      const measure = async (analyzed: boolean) => {
        await tx.execute(sql`SAVEPOINT crews`)
        await addCrews()
        if (analyzed)
          await tx.execute(sql`ANALYZE agents, work_streams, work_stream_flow_runs, workflow_bindings, executions`)
        const streams = await tx.execute<{ id: string; agent: string }>(sql`
          SELECT pg_temp.fid('stream', n) AS id, pg_temp.fid('agent', n) AS agent FROM generate_series(1, ${ACTIVE}::int) AS n`)
        const routes = streams.flatMap(({ id, agent }): StreamDemandRoute[] => [
          { key: `${id}:0`, streamId: id, agentId: agent, attemptId: 1, stepId: definition.steps[0]!.id, readyAt: NOW },
          { key: `${id}:1`, streamId: id, agentId: agent, readyAt: NOW },
        ])
        const total: Record<string, number> = {}
        for (const query of [
          squadDemandQuery({ now: NOW }),
          streamDemandClocksQuery(routes, NOW),
          overdueCandidatesQuery(NOW),
        ])
          for (const [table, rows] of Object.entries(await rowsRead(tx, query)))
            total[table] = (total[table] ?? 0) + rows
        await tx.execute(sql`ROLLBACK TO SAVEPOINT crews`)
        return total
      }
      // Fresh statistics know every squad. Stale ones come from a time with a single squad, pool and schedule.
      const measureSquadStatistics = async (into: Reads[][]) => {
        for (const stale of [false, true]) {
          await tx.execute(sql`ANALYZE squads, slot_pools, schedules`)
          if (stale)
            for (const table of ['squads', 'slot_pools', 'schedules'])
              await tx.execute(sql`SELECT pg_restore_relation_stats('schemaname', 'public', 'relname', ${table}::text,
                'relpages', (pg_relation_size(${table}::regclass) / 8192)::int, 'reltuples', 1::real)`)
          into.push([await measure(false), await measure(true)])
        }
      }
      await add(1, ACTIVE)
      await add(ACTIVE + 1, HISTORY)
      for (const analyzed of [false, true]) alone.push(await measure(analyzed))
      await addOtherSquads()
      await measureSquadStatistics(small)
      await add(HISTORY + 1, HISTORY * 3)
      await measureSquadStatistics(large)
      throw rollback
    })
    .catch((error) => {
      if (error !== rollback) throw error
    })

  // The same must hold whether or not the statistics know the crews.
  for (const crews of [0, 1]) {
    // The fixture is really read, so an empty result cannot pass.
    for (const table of ['agents', 'work_streams', 'work_stream_flow_runs', 'executions', 'inbox', 'slot_waiters'])
      expect(alone[crews]![table]).toBeGreaterThanOrEqual(3)
    // Another squad costs its own rows (one per table here, read by up to two of the statements), not another
    // read of the open work, which would add ACTIVE rows per squad.
    for (const after of small)
      for (const [table, rows] of Object.entries(after[crews]!))
        expect({ table, perSquad: rows > (alone[crews]![table] ?? 0) + 2 * OTHER_SQUADS + 20 }).toEqual({
          table,
          perSquad: false,
        })
    // Every pair, because the statistics can also change between two reads: from stale to fresh or back.
    for (const before of small)
      for (const after of large)
        for (const [table, rows] of Object.entries(after[crews]!)) {
          expect({ table, few: rows < HISTORY / 4 }).toEqual({ table, few: true })
          // Three times the history; other tests' leftovers may add a row or two.
          expect({ table, grew: rows > (before[crews]![table] ?? 0) + 20 }).toEqual({ table, grew: false })
        }
  }
}, 60_000)
