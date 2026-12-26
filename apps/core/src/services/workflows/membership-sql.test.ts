import { expect, test } from 'bun:test'
import { createBlankWorkflow, createWorkflowRun, resolveWorkflow, type WorkflowRun } from '@ficus/shared'
import { sql } from 'drizzle-orm'
import { db } from '../../db'
import { squads, workStreamFlowRuns, workStreams } from '../../db/schema'
import {
  borrowedWorkflowActorIdsSql,
  borrowedWorkflowActorSql,
  currentWorkflowActorIdsSql,
  currentWorkflowActorSql,
} from './membership-sql'

const [first, second, third] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()] as const
const definition = createBlankWorkflow()
const base = createWorkflowRun(definition)
const attempt = (id: number, change: object = {}) => ({ ...base.attempts[0]!, id, ...change })
const run = (status: string, attempts: object[]) => ({ ...base, status, attempts }) as unknown as WorkflowRun
const agentStep = { ...definition.steps[0]!, kind: 'agent', participant: 'engineer' }

const cases: Array<[string, WorkflowRun, { current: string[]; borrowed: string[] }]> = [
  [
    'running attempts only',
    run('running', [attempt(1, { status: 'completed' }), attempt(2), attempt(3)]),
    { current: [second, third], borrowed: [] },
  ],
  ['a paused run', run('paused', [attempt(1)]), { current: [first], borrowed: [] }],
  [
    'the last completed agent step at delivery',
    run('completion-ready', [
      attempt(1, { status: 'completed', step: agentStep }),
      attempt(2, { status: 'completed', step: agentStep }),
      attempt(3, { status: 'completed', step: { ...agentStep, kind: 'human' } }),
    ]),
    { current: [second], borrowed: [] },
  ],
  [
    'a borrowed agent',
    run('running', [attempt(1, { legacyAssignment: { disposition: 'admit' } }), attempt(2)]),
    { current: [first, second], borrowed: [first] },
  ],
  ['an attempt without an agent', run('running', [attempt(4)]), { current: [], borrowed: [] }],
  ['a finished run', run('completed', [attempt(1)]), { current: [], borrowed: [] }],
]

// The two forms answer the same question from either end, so they must never disagree.
test.each(cases)('listing the members agrees with asking for each agent: %s', async (_name, state, expected) => {
  const squadId = crypto.randomUUID()
  const workStreamId = crypto.randomUUID()
  await db.insert(squads).values({ id: squadId, name: `membership-${squadId}`, purpose: 'membership' })
  try {
    await db.insert(workStreams).values({ id: workStreamId, squadId, title: 'membership' })
    await db.insert(workStreamFlowRuns).values({
      workStreamId,
      activated: true,
      state,
      source: resolveWorkflow({ kind: 'inline', definition }),
      attemptAgents: { '1': first, '2': second, '3': third },
      createRequestId: crypto.randomUUID(),
      createRequestHash: 'test',
      createdBy: 'test',
    })
    const listed = async (ids: ReturnType<typeof currentWorkflowActorIdsSql>) => {
      const rows = await db.execute(sql`SELECT member.agent_id FROM work_stream_flow_runs AS flow
        CROSS JOIN LATERAL (${ids}) AS member(agent_id)
        WHERE flow.work_stream_id = ${workStreamId} AND member.agent_id IS NOT NULL`)
      return rows.map((row) => String(row.agent_id)).sort()
    }
    const asked = async (predicate: typeof currentWorkflowActorSql) => {
      const rows =
        await db.execute(sql`SELECT agent.id FROM unnest(ARRAY[${first}, ${second}, ${third}]::uuid[]) AS agent(id)
        WHERE ${predicate(sql`${workStreamId}::uuid`, sql`agent.id`)}`)
      return rows.map((row) => String(row.id)).sort()
    }
    expect(await listed(currentWorkflowActorIdsSql(sql`flow`))).toEqual([...expected.current].sort())
    expect(await asked(currentWorkflowActorSql)).toEqual([...expected.current].sort())
    expect(await listed(borrowedWorkflowActorIdsSql(sql`flow`))).toEqual([...expected.borrowed].sort())
    expect(await asked(borrowedWorkflowActorSql)).toEqual([...expected.borrowed].sort())
  } finally {
    await db.delete(squads).where(sql`${squads.id} = ${squadId}`)
  }
})
