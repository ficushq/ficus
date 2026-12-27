import { afterEach, expect, test } from 'bun:test'
import { eq, getTableName, sql, type SQL } from 'drizzle-orm'
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core'
import { drizzle } from 'drizzle-orm/postgres-js'
import { db } from '../../db'
import { createPostgresConnection, getDirectConnectionString } from '../../db/connection'
import { agentQuestions, agents, executions, messages, squadActivity, squads, inbox, users } from '../../db/schema'
import * as schema from '../../db/schema'
import { ensureQueryIndex, generatedIndexStatement } from '../../test-utils/message-query-indexes'
import { relatedInboxPageSql } from './event-handlers'
import { chatSourcePageSql } from './source-loaders'
import { workStreamRuntimesSql } from '../../entities/WorkStream'
import { workStreamLastEventsSql } from './global-presence'
import { settledCountSql } from './settled'
import { globalActivityPageSql } from './global-activity'
import { personActionsSql } from '../squad-people/actions'

const squadIds: string[] = []
const recipientIds: string[] = []
afterEach(async () => {
  for (const id of recipientIds.splice(0)) await db.delete(inbox).where(eq(inbox.recipientId, id))
  for (const id of squadIds.splice(0)) {
    // squad_activity has no foreign key to squads: left behind, fixture rows look orphaned to later repair tests.
    await db.delete(squadActivity).where(eq(squadActivity.squadId, id))
    await db.delete(squads).where(eq(squads.id, id))
  }
})
async function fixtureAgent() {
  const [squad] = await db
    .insert(squads)
    .values({ name: `scan-cost-${crypto.randomUUID()}`, purpose: 'test' })
    .returning()
  squadIds.push(squad.id)
  const [agent] = await db.insert(agents).values({ squadId: squad.id, agentTypeId: 'engineer' }).returning()
  return agent
}
type Session = Pick<typeof db, 'execute' | 'transaction'>

async function explain(query: SQL, session: Session = db) {
  const [row] = await session.execute(sql`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${query}`)
  return (row['QUERY PLAN'] as any)[0].Plan
}
function planNodes(plan: any): any[] {
  return [plan, ...(plan.Plans ?? []).flatMap(planNodes)]
}
/** Blocks read through shared buffers and, for a temporary table, local ones. */
function buffers(plan: any): number {
  return plan['Shared Hit Blocks'] + plan['Shared Read Blocks'] + localBuffers(plan)
}
/** Blocks read through local buffers: only a temporary table, so only a shadow fixture. */
function localBuffers(plan: any): number {
  return plan['Local Hit Blocks'] + plan['Local Read Blocks']
}
async function withoutIndex(index: string, query: SQL, session: Session = db) {
  const rollback = new Error('restore index')
  let plan: any
  await expect(
    session.transaction(async (tx) => {
      await tx.execute(sql.raw(`DROP INDEX "${index}"`))
      const [row] = await tx.execute(sql`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${query}`)
      plan = (row['QUERY PLAN'] as any)[0].Plan
      throw rollback
    })
  ).rejects.toBe(rollback)
  return plan
}

/**
 * Runs `fn` on one dedicated session that holds a temporary copy of each of `tables` shadowing the
 * shared one (pg_temp is searched first), with every index the schema declares for it built from the
 * generated production DDL, so a change to those indexes fails here. Autovacuum never touches a
 * temporary table, so its statistics are exactly what the test makes them.
 *
 * Index-only plans depend on the visibility map, and VACUUM marks a page all-visible only once no
 * session's snapshot could still miss its rows. On the shared table any other session holding an
 * older snapshot (an autoanalyze, a transaction left open by an earlier test file) keeps VACUUM from
 * marking the fixture all-visible, and the planner then rightly prefers a heap plan, so the
 * assertion depended on what else ran at that moment. VACUUM on a temporary table only waits for
 * this session's own snapshots, so the fixture is reliably all-visible, as settled history becomes
 * under normal autovacuum. The fixture also leaves nothing behind in the shared table.
 */
async function withShadowTables<T>(tables: PgTable[], fn: (session: Session) => Promise<T>): Promise<T> {
  // One direct connection that is never recycled, never through a transaction pooler: the temporary
  // table lives in this one backend. Fixture writes name pg_temp explicitly, so they can never land
  // in the shared table.
  const client = createPostgresConnection(getDirectConnectionString(), {
    max: 1,
    idle_timeout: 0,
    max_lifetime: 0,
    onnotice: () => {},
  })
  try {
    const session = drizzle(client, { schema })
    for (const table of tables) {
      const name = getTableName(table)
      await session.execute(
        sql.raw(`CREATE TEMP TABLE "${name}" (LIKE public."${name}" INCLUDING DEFAULTS INCLUDING GENERATED)`)
      )
      const indexes = getTableConfig(table).indexes.map((index) => index.config.name!)
      expect(indexes.length).toBeGreaterThan(0)
      for (const index of indexes) {
        const statement = generatedIndexStatement(index)
        const temp = statement.replace(` ON "${name}" `, ` ON pg_temp."${name}" `)
        expect(temp).not.toBe(statement)
        await session.execute(sql.raw(temp))
      }
    }
    return await fn(session)
  } finally {
    await client.end()
  }
}

test('inbox work-stream pages seek the requested stream and cursor', async () => {
  await ensureQueryIndex('idx_inbox_work_stream_id')
  const recipient = `scan-${crypto.randomUUID()}`
  recipientIds.push(recipient)
  const workStreamId = crypto.randomUUID()
  await db.execute(sql`INSERT INTO inbox(recipient_type,recipient_id,sender_type,sender_id,content,metadata)
    SELECT 'system',${recipient},'system','system',repeat(md5(n::text),20),
      jsonb_build_object('workStreamId',CASE WHEN n<=3 THEN ${workStreamId} ELSE 'unrelated' END)
    FROM generate_series(1,12000) n`)
  await db.execute(sql`ANALYZE inbox`)
  const first = await db.execute(relatedInboxPageSql(workStreamId, null, 2))
  const second = await db.execute(relatedInboxPageSql(workStreamId, String(first[1].id), 2))
  expect(first).toHaveLength(2)
  expect(second).toHaveLength(1)
  expect(new Set([...first, ...second].map((row) => row.id)).size).toBe(3)
  for (const cursor of [null, String(first[1].id)]) {
    const query = relatedInboxPageSql(workStreamId, cursor, 250)
    const plan = await explain(query)
    expect(JSON.stringify(plan)).toContain('idx_inbox_work_stream_id')
    expect(buffers(plan)).toBeLessThan(100)
    expect(buffers(await withoutIndex('idx_inbox_work_stream_id', query))).toBeGreaterThan(100)
  }
})

test('chat repair pages use an execution cursor without rescanning full message history', async () => {
  await withShadowTables([messages], async (session) => {
    const agentId = crypto.randomUUID()
    const executionPrefix = crypto.randomUUID().slice(0, 24)
    await session.execute(sql`INSERT INTO pg_temp.messages(agent_id,role,content,metadata,created_at)
      SELECT ${agentId}::uuid,'assistant',repeat(md5(n::text),20),
        jsonb_build_object('executionId',${executionPrefix} || lpad((n%10000)::text,12,'0')),
        CASE WHEN n<=16000 THEN '2098-01-01'::timestamp ELSE '2099-01-01'::timestamp END + n * interval '1 second'
      FROM generate_series(1,20000) n`)
    // Settled history becomes all-visible under normal autovacuum; model that state.
    await session.execute(sql`VACUUM (ANALYZE) pg_temp.messages`)
    const from = new Date('2099-01-01T00:00:00Z')
    const to = new Date('2099-01-03T00:00:00Z')
    const page = async (after: { id: string } | null) =>
      (await session.execute(chatSourcePageSql(from, to, after, 250))) as unknown as Array<{
        source_id: string
        cursor_id: string
      }>
    const first = await page(null)
    const next = { id: first.at(-1)!.cursor_id }
    const second = await page(next)
    expect(first).toHaveLength(250)
    expect(second).toHaveLength(250)
    expect(new Set([...first, ...second].map((row) => row.source_id)).size).toBe(500)
    for (const after of [null, next]) {
      const query = chatSourcePageSql(from, to, after, 250)
      const plan = await explain(query, session)
      const old = await withoutIndex('idx_messages_chat_source_page', query, session)
      if (process.env.CORE_DB_PRINT_EXPLAIN === '1') console.log('chat plans', JSON.stringify({ plan, old }))
      expect(JSON.stringify(plan)).toContain('idx_messages_chat_source_page')
      expect(buffers(plan)).toBeLessThan(buffers(old) / 2)
      expect(buffers(plan)).toBeLessThan(1500)
    }
  })
})

test('runtime aggregation reads a covering index rather than wide execution rows', async () => {
  await withShadowTables([executions], async (session) => {
    const agentId = crypto.randomUUID()
    await session.execute(sql`INSERT INTO pg_temp.executions(agent_id,status,started_at,ended_at,usage)
      SELECT ${agentId}::uuid,'completed','2026-01-01'::timestamp+n*interval '1 minute',
        '2026-01-01'::timestamp+n*interval '1 minute'+interval '1 second',jsonb_build_object('test',repeat(md5(n::text),30))
      FROM generate_series(1,12000) n`)
    // Settled history becomes all-visible under normal autovacuum; model that state.
    await session.execute(sql`VACUUM (ANALYZE) pg_temp.executions`)
    const query = workStreamRuntimesSql([{ wsId: crypto.randomUUID(), agentIds: [agentId] }])
    const [total] = await session.execute(query)
    expect(Number(total.total_ms)).toBe(12000000)
    expect(Number(total.active_count)).toBe(0)
    const plan = await explain(query, session)
    const old = await withoutIndex('idx_executions_agent_run_runtime', query, session)
    if (process.env.CORE_DB_PRINT_EXPLAIN === '1') console.log('runtime plans', JSON.stringify({ plan, old }))
    expect(JSON.stringify(plan)).toContain('idx_executions_agent_run_runtime')
    expect(JSON.stringify(plan)).toContain('Index Only Scan')
    expect(buffers(plan)).toBeLessThan(buffers(old) / 3)
  })
})

test('the stale cap probes only long executions and stops at their newest message', async () => {
  await ensureQueryIndex('idx_executions_agent_run_runtime')
  await ensureQueryIndex('idx_messages_agent_id_role_created_at')
  const agent = await fixtureAgent()
  // 2000 short settled runs, then one run that has been open for a week with 6000 messages
  // early in it and a system notice at the end.
  await db.execute(sql`INSERT INTO executions(agent_id,status,started_at,run_started_at,ended_at)
    SELECT ${agent.id}::uuid,'completed','2026-01-01'::timestamp+n*interval '1 minute',
      '2026-01-01'::timestamptz+n*interval '1 minute','2026-01-01'::timestamp+n*interval '1 minute'+interval '1 second'
    FROM generate_series(1,2000) n`)
  const started = new Date(Date.now() - 7 * 24 * 3_600_000)
  await db.execute(sql`INSERT INTO executions(agent_id,status,started_at,run_started_at)
    VALUES (${agent.id}::uuid,'running',${started.toISOString()}::timestamptz,${started.toISOString()}::timestamptz)`)
  await db.execute(sql`INSERT INTO messages(agent_id,role,content,created_at)
    SELECT ${agent.id}::uuid,'assistant',repeat(md5(n::text),10),${started.toISOString()}::timestamptz + n * interval '100 milliseconds'
    FROM generate_series(1,6000) n`)
  await db.execute(sql`INSERT INTO messages(agent_id,role,content,created_at)
    VALUES (${agent.id}::uuid,'assistant','[System] Agent was interrupted.',now())`)
  await db.execute(sql`VACUUM (ANALYZE) executions`)
  await db.execute(sql`VACUUM (ANALYZE) messages`)
  const query = workStreamRuntimesSql([{ wsId: crypto.randomUUID(), agentIds: [agent.id] }])
  const [total] = await db.execute(query)
  // 2000 one-second runs plus the long run up to its last real message (600s in).
  expect(Number(total.total_ms)).toBe(2000 * 1000 + 600_000)
  expect(Number(total.working_count)).toBe(0)
  const plan = await explain(query)
  if (process.env.CORE_DB_PRINT_EXPLAIN === '1') console.log('stale cap plan', JSON.stringify(plan))
  const probes = planNodes(plan).filter((node) => node['Index Name'] === 'idx_messages_agent_id_role_created_at')
  expect(probes).toHaveLength(1)
  // Probed once, for the one long execution, not for every short one.
  expect(probes[0]['Actual Loops']).toBe(1)
  expect(buffers(plan)).toBeLessThan(500)
})

test('Active work last events probe each participant once instead of scanning its history', async () => {
  const [squad] = await db
    .insert(squads)
    .values({ name: `scan-cost-${crypto.randomUUID()}`, purpose: 'test' })
    .returning()
  squadIds.push(squad.id)
  // 40 active streams, one bound participant each, 600 retained rows per participant.
  const streams = 40
  const rowsPerAgent = 600
  const streamIds = (
    await db.execute<{ id: string }>(sql`
      WITH agent_rows AS (
        INSERT INTO agents(squad_id,agent_type_id) SELECT ${squad.id}::uuid,'engineer' FROM generate_series(1,${streams})
        RETURNING id
      ), numbered AS (SELECT id,row_number() OVER (ORDER BY id) n FROM agent_rows),
      stream_rows AS (
        INSERT INTO work_streams(squad_id,title) SELECT ${squad.id}::uuid,'Stream ' || n FROM numbered RETURNING id,title
      ), bound AS (
        INSERT INTO workflow_bindings(agent_id,work_stream_id,participant_id,binding_key,agent_snapshot)
        SELECT numbered.id,stream_rows.id,'engineer','engineer','{}'::jsonb
        FROM numbered JOIN stream_rows ON stream_rows.title='Stream ' || numbered.n
        RETURNING work_stream_id
      )
      SELECT work_stream_id id FROM bound`)
  ).map((row) => row.id)
  const query = workStreamLastEventsSql(streamIds, new Date(Date.now() - 30 * 24 * 60 * 60_000))

  // The 24,000 activity rows live in a temporary squad_activity that shadows the shared table
  // for this transaction only (pg_temp is searched first) and disappears on rollback. Inserting
  // and deleting them in the shared table would leave dead entries in its agent index and skew
  // later plan tests (schema.test.ts) toward the feed index. Its agent index is the generated
  // production DDL retargeted at the temporary table, so a change to the real index fails here.
  const agentIndex = generatedIndexStatement('idx_squad_activity_agent')
  const tempAgentIndex = agentIndex.replace(' ON "squad_activity" ', ' ON pg_temp."squad_activity" ')
  expect(tempAgentIndex).not.toBe(agentIndex)
  const rollback = new Error('discard fixture')
  let result: Array<{ last_at: Date | string }> = []
  let plan: any
  await expect(
    db.transaction(async (tx) => {
      await tx.execute(
        sql`CREATE TEMP TABLE squad_activity (LIKE public.squad_activity INCLUDING DEFAULTS) ON COMMIT DROP`
      )
      await tx.execute(sql.raw(tempAgentIndex))
      await tx.execute(sql`INSERT INTO squad_activity(squad_id,lane,row_id,source_family,source_group_id,at,agent_id,
          agent_type_id,kind,summary,preview,ref,quiet_eligible,access_scope,payload_hash)
        SELECT ${squad.id}::uuid,10,gen_random_uuid(),'chat',gen_random_uuid()::text,
          now() - (n * interval '1 minute'),b.agent_id,'engineer','message',repeat(md5(n::text),8),'[]'::jsonb,
          jsonb_build_object('type','agent','agentId',b.agent_id,'view','chat'),true,'agents',md5(n::text) || md5(b.agent_id::text)
        FROM workflow_bindings b CROSS JOIN generate_series(1,${rowsPerAgent}) n
        WHERE b.work_stream_id IN (${sql.join(
          streamIds.map((id) => sql`${id}::uuid`),
          sql`,`
        )})`)
      await tx.execute(sql`ANALYZE squad_activity`)
      result = (await tx.execute(query)) as unknown as Array<{ last_at: Date | string }>
      const [row] = await tx.execute(sql`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${query}`)
      plan = (row['QUERY PLAN'] as any)[0].Plan
      throw rollback
    })
  ).rejects.toBe(rollback)

  expect(result).toHaveLength(streams)
  // The newest row per participant is one minute old.
  for (const row of result) expect(Date.now() - new Date(row.last_at).getTime()).toBeLessThan(5 * 60_000)
  if (process.env.CORE_DB_PRINT_EXPLAIN === '1') console.log('last event plan', JSON.stringify(plan))
  // Each participant's probe stops at its newest row instead of reading (and sorting) its 600-row
  // history, which needs the ORDER BY to match the index. Sorting the 40 grouped results above the
  // probes is fine, so the assertion is on the probe itself, not on the whole plan.
  const probes = planNodes(plan).filter((node) => node['Index Name'] === 'idx_squad_activity_agent')
  expect(probes).toHaveLength(1)
  expect(probes[0]['Actual Loops']).toBe(streams)
  expect(probes[0]['Actual Rows']).toBeLessThanOrEqual(1)
  // Only the temporary squad_activity is read through local buffers, so this counts every activity
  // block the query read, anywhere in the plan. Each probe descends the index to its participant's
  // newest entry and checks that row's heap page (4 blocks measured, one more when the entry starts
  // the next leaf); a probe that reads and sorts a participant's 600-row history reads about 600.
  // The participant lookup reads the shared work_streams and workflow_bindings, whose size depends
  // on what earlier tests left there, so it is not counted: 2,000 unrelated streams added 165 blocks.
  expect(localBuffers(plan)).toBeLessThan(streams * 6)
})

/**
 * Plans for `queries` over a temporary squad_activity (same shadowing as above, with the generated
 * production feed and kind indexes) holding 20,000 rows in the period and a handful of wait rows the
 * settled queries have to look at. The other rows carry thousands of distinct kinds (the temporary
 * table has no lane/kind check), so Postgres 18's skip scan cannot reach the wait rows through the
 * kind index unless the query names the kind: Postgres 16, which production compose runs, has no skip
 * scan at all.
 */
async function settledFixturePlans(squadId: string, queries: SQL[]) {
  const indexes = ['idx_squad_activity_feed', 'idx_squad_activity_kind'].map((name) =>
    generatedIndexStatement(name).replace(' ON "squad_activity" ', ' ON pg_temp."squad_activity" ')
  )
  const rollback = new Error('discard fixture')
  const plans: any[] = []
  await expect(
    db.transaction(async (tx) => {
      await tx.execute(
        sql`CREATE TEMP TABLE squad_activity (LIKE public.squad_activity INCLUDING DEFAULTS) ON COMMIT DROP`
      )
      for (const index of indexes) await tx.execute(sql.raw(index))
      await tx.execute(sql`INSERT INTO squad_activity(squad_id,lane,row_id,source_family,source_group_id,at,agent_id,
          agent_type_id,kind,summary,preview,ref,quiet_eligible,access_scope,payload_hash)
        SELECT ${squadId}::uuid,CASE WHEN n<=5 THEN 41 ELSE 10 END,gen_random_uuid(),
          CASE WHEN n<=5 THEN 'wait' ELSE 'chat' END,gen_random_uuid()::text,
          now() - (n * interval '300 milliseconds'),NULL,'engineer',CASE WHEN n<=5 THEN 'wait' ELSE 'message-' || n END,
          repeat(md5(n::text),8),'[]'::jsonb,'{}'::jsonb,true,(CASE WHEN n<=5 THEN 'workstreams' ELSE 'agents' END)::squad_activity_access_scope,
          md5(n::text) || md5(n::text)
        FROM generate_series(1,20000) n`)
      await tx.execute(sql`ANALYZE squad_activity`)
      for (const query of queries) {
        const [row] = await tx.execute(sql`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${query}`)
        plans.push((row['QUERY PLAN'] as any)[0].Plan)
      }
      throw rollback
    })
  ).rejects.toBe(rollback)
  return plans
}

/** The plan seeks the kind index; it never walks the period through the feed index or a sequential scan. */
function expectKindSeek(plan: any) {
  const indexesUsed = planNodes(plan).map((node) => node['Index Name'])
  expect(indexesUsed).toContain('idx_squad_activity_kind')
  expect(indexesUsed).not.toContain('idx_squad_activity_feed')
  expect(
    planNodes(plan).some((node) => node['Node Type'] === 'Seq Scan' && node['Relation Name'] === 'squad_activity')
  ).toBe(false)
  // The temporary squad_activity is read through local buffers, which buffers() counts.
  const blocks = buffers(plan)
  if (process.env.CORE_DB_PRINT_EXPLAIN === '1') console.log('settled blocks', blocks)
  expect(blocks).toBeLessThan(100)
}

async function scanCostSquad() {
  const [squad] = await db
    .insert(squads)
    .values({ name: `scan-cost-${crypto.randomUUID()}`, purpose: 'test' })
    .returning()
  squadIds.push(squad.id)
  return squad.id
}

const FULL_ACCESS = { agentsRead: true, workstreamsRead: true, inbox: { mode: 'all' as const } }

test("the Feed's settled count seeks its two row kinds instead of reading every row of the period", async () => {
  const squadId = await scanCostSquad()
  const since = new Date(Date.now() - 2 * 60 * 60_000)
  const [plan] = await settledFixturePlans(squadId, [settledCountSql([{ squadId, access: FULL_ACCESS }], since)])
  if (process.env.CORE_DB_PRINT_EXPLAIN === '1') console.log('settled count plan', JSON.stringify(plan))
  expectKindSeek(plan)
})

test('Activity filtered to a settled count (GET /api/activity?settled=) seeks the same rows', async () => {
  const squadId = await scanCostSquad()
  const since = new Date(Date.now() - 2 * 60 * 60_000).toISOString()
  // The Feed's links also carry the count's end (`until`, its `through`), a minute behind the clock.
  const until = new Date(Date.now() - 60_000).toISOString()
  // The first page and a later page (from a cursor) for each kind, with and without the end. Nothing
  // in the fixture matches, the worst case for a LIMIT: a plan that walked the period newest first
  // would read all of it.
  const cursor = {
    at: new Date(Date.now() - 60_000),
    squadId,
    lane: 41 as const,
    rowId: crypto.randomUUID(),
    retentionFloor: new Date(Date.now() - 30 * 24 * 60 * 60_000),
  }
  const queries = (['questions', 'reviews'] as const).flatMap((kind) =>
    [
      { kind, since },
      { kind, since, until },
    ].flatMap((settled) =>
      [null, cursor].map((page) =>
        globalActivityPageSql(
          {
            limit: 50,
            verbose: false,
            agentIds: [],
            kinds: [],
            settled,
            squadAccess: [{ squadId, access: FULL_ACCESS }],
          },
          page
        )
      )
    )
  )
  const plans = await settledFixturePlans(squadId, queries)
  if (process.env.CORE_DB_PRINT_EXPLAIN === '1') console.log('settled list plans', JSON.stringify(plans))
  expect(plans).toHaveLength(8)
  for (const plan of plans) expectKindSeek(plan)
})

/**
 * Most rows any scan of `table` produced, thrown-away rows and repeats included. A bitmap index scan
 * names only its index, so it is matched by that.
 */
function mostRowsRead(plan: any, table: string): number {
  const reads = planNodes(plan).filter(
    (node) => node['Relation Name'] === table || String(node['Index Name']).startsWith(`idx_${table}_`)
  )
  expect(reads.length).toBeGreaterThan(0)
  return Math.max(
    ...reads.map(
      (node) =>
        (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Index Recheck'] ?? 0)) *
        node['Actual Loops']
    )
  )
}

// The planner's choice depends on what its statistics know, and on a live database that is anything
// from nothing to everything. What the query reads must not: with fresh statistics it once walked
// every message of the window through idx_messages_agent_visible.
for (const { size, transcript, questions } of [
  { size: 'small', transcript: 3000, questions: 2000 },
  { size: 'large', transcript: 40000, questions: 8000 },
])
  for (const statistics of ['missing', 'stale', 'fresh'] as const)
    test(`a squad's People actions read the person's side, not the squad's message or question history (${size} tables, ${statistics} statistics)`, async () => {
      const agent = await fixtureAgent()
      const [person] = await db
        .insert(users)
        .values({ email: `scan-cost-${crypto.randomUUID()}@test.local` })
        .returning()
      const deliveries = 300
      const chats = 3
      try {
        await withShadowTables([messages, agentQuestions], async (session) => {
          const analyze = async () => {
            await session.execute(sql`ANALYZE pg_temp.messages`)
            await session.execute(sql`ANALYZE pg_temp.agent_questions`)
          }
          const addTranscript = (rows: number, newest: SQL) =>
            session.execute(sql`INSERT INTO pg_temp.messages(agent_id,role,content,metadata,created_at)
              SELECT ${agent.id}::uuid,'assistant',repeat(md5(n::text),5),'{}'::jsonb,${newest}-n*interval '1 second'
              FROM generate_series(1,${rows}::int) n`)
          // History from before the window: all that stale statistics have seen.
          await addTranscript(3000, sql`now()-interval '30 days'`)
          if (statistics === 'stale') await analyze()
          // In the window: a long transcript and many open questions, some deliveries that share the
          // person's role, and the person's few actions.
          await addTranscript(transcript, sql`now()`)
          await session.execute(sql`INSERT INTO pg_temp.messages(agent_id,role,content,metadata,created_at)
            SELECT ${agent.id}::uuid,'human','delivery '||n,'{"source":"inbox"}'::jsonb,now()-n*interval '1 minute'
            FROM generate_series(1,${deliveries}::int) n`)
          await session.execute(sql`INSERT INTO pg_temp.messages(agent_id,role,content,metadata,created_at)
            SELECT ${agent.id}::uuid,'human','idea '||n,
              jsonb_build_object('source','user_chat','sender',jsonb_build_object('userId',${person.id}::text,'name','P')),
              now()-n*interval '1 minute'
            FROM generate_series(1,${chats}::int) n`)
          await session.execute(sql`INSERT INTO pg_temp.agent_questions(agent_id,squad_id,question_data,status)
            SELECT ${agent.id}::uuid,${agent.squadId}::uuid,jsonb_build_object('questions',jsonb_build_array(jsonb_build_object('question',repeat(md5(n::text),10)))),'open'
            FROM generate_series(1,${questions}::int) n`)
          await session.execute(sql`INSERT INTO pg_temp.agent_questions(agent_id,squad_id,question_data,status,answer,answered_by_user_id,answered_at)
            VALUES (${agent.id}::uuid,${agent.squadId}::uuid,'{"questions":[]}'::jsonb,'answered','yes',${person.id}::uuid,now())`)
          if (statistics === 'fresh') await analyze()

          const query = personActionsSql({
            squadId: agent.squadId!,
            since: new Date(Date.now() - 7 * 86_400_000),
            limit: 500,
          })
          const rows = await session.execute(query)
          expect(rows.map((row) => row.kind).sort()).toEqual(['chat', 'chat', 'chat', 'question_answered'])
          const plan = await explain(query, session)
          if (process.env.CORE_DB_PRINT_EXPLAIN === '1') console.log('people plan', JSON.stringify(plan))
          // Never the transcript. idx_messages_agent_chat_sender finds the chats alone; the planner may
          // take idx_messages_agent_id_role_created_at instead, which adds only the deliveries.
          expect(mostRowsRead(plan, 'messages')).toBeLessThanOrEqual(chats + deliveries)
          // Only the decided question, never the open ones.
          expect(JSON.stringify(plan)).toContain('idx_agent_questions_squad_decided')
          expect(mostRowsRead(plan, 'agent_questions')).toBe(1)
          const old = await withoutIndex('idx_agent_questions_squad_decided', query, session)
          expect(mostRowsRead(old, 'agent_questions')).toBeGreaterThan(questions)
        })
      } finally {
        await db.delete(users).where(eq(users.id, person.id))
      }
    })
