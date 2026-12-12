import { ensureLegacyWorkStreamFixtureSchema, legacyWorkStreams } from '../test-utils/legacy-work-stream-schema'
import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { createBlankWorkflow, createWorkflowRun, resolveWorkflow } from '@ficus/shared'
import { createPostgresConnection, getDirectConnectionString } from './connection'
import { agents, db, squads, workStreamFlowRuns, workStreamCompatibilityAttributions, workStreams } from './index'
import {
  backfillWorkStreamCompatibilityAttribution,
  recordCompletionReadyCompatibilityActor,
  recordTerminalCompatibilityActor,
} from './work-stream-compatibility-attribution'
import { loadWorkStreamWireActors } from '../services/workflows/current-routing-store'

test('terminal projection retains the observed legacy actor and explicit null without restoring routing', async () => {
  await ensureLegacyWorkStreamFixtureSchema()
  const [squad] = await db
    .insert(squads)
    .values({ name: `projection-${crypto.randomUUID()}`, purpose: 'Retention test' })
    .returning()
  const [former, crew] = await db
    .insert(agents)
    .values([
      { squadId: squad!.id, agentTypeId: 'general' },
      { squadId: squad!.id, agentTypeId: 'general' },
    ])
    .returning()
  const [done, canceled] = await db
    .insert(legacyWorkStreams)
    .values([
      { squadId: squad!.id, status: 'done', title: 'Done', agentIds: [crew!.id], assigneeAgentId: former!.id },
      { squadId: squad!.id, status: 'canceled', title: 'Canceled', agentIds: [crew!.id], assigneeAgentId: null },
    ])
    .returning()
  const client = createPostgresConnection(getDirectConnectionString(), { max: 1, onnotice: () => {} })
  const connection = await client.reserve()
  try {
    await connection`BEGIN`
    await backfillWorkStreamCompatibilityAttribution(connection)
    await backfillWorkStreamCompatibilityAttribution(connection)
    await connection`COMMIT`
    // The pre-contraction bridge still has a column. Change it after capture
    // to distinguish a historical projection from a read of the mutable row.
    await db.update(legacyWorkStreams).set({ assigneeAgentId: crew!.id }).where(eq(workStreams.id, done!.id))
    const actors = await loadWorkStreamWireActors(db, [done!.id, canceled!.id])
    expect(actors.get(done!.id)).toEqual({ routing: null, assigneeAgentId: former!.id })
    expect(actors.get(canceled!.id)).toEqual({ routing: null, assigneeAgentId: null })
    await db.update(workStreams).set({ status: 'queued' }).where(eq(workStreams.id, done!.id))
    expect((await loadWorkStreamWireActors(db, [done!.id])).get(done!.id)).toEqual({ routing: null })
  } finally {
    await connection`ROLLBACK`.catch(() => undefined)
    connection.release()
    await client.end({ timeout: 1 })
    await db.delete(workStreams).where(eq(workStreams.squadId, squad!.id))
    await db.delete(agents).where(eq(agents.squadId, squad!.id))
    await db.delete(squads).where(eq(squads.id, squad!.id))
  }
})

test('a reopened pass cannot inherit the previous completion-ready attribution', async () => {
  const [squad] = await db
    .insert(squads)
    .values({ name: `reopened-${crypto.randomUUID()}`, purpose: 'Retention test' })
    .returning()
  const [former] = await db.insert(agents).values({ squadId: squad!.id, agentTypeId: 'general' }).returning()
  try {
    const [stream] = await db
      .insert(workStreams)
      .values({ squadId: squad!.id, title: 'Another pass', status: 'active' })
      .returning()
    const definition = createBlankWorkflow()
    const state = createWorkflowRun(definition)
    state.status = 'completion-ready'
    state.version = 10
    state.reopenedAt = '2025-06-01T00:00:00Z'
    state.attempts[0]!.status = 'completed'
    await db.insert(workStreamFlowRuns).values({
      workStreamId: stream!.id,
      activated: true,
      state,
      version: state.version,
      attemptAgents: { '1': former!.id },
      source: resolveWorkflow({ kind: 'inline', definition }),
      createRequestId: crypto.randomUUID(),
      createRequestHash: 'fixture',
      createdBy: 'test',
    })
    await db.insert(workStreamCompatibilityAttributions).values({
      workStreamId: stream!.id,
      phase: 'completion-ready',
      passKey: '5',
      agentId: former!.id,
      recordedAt: new Date('2025-05-31T23:59:59Z'),
    })
    const ready = async () => (await loadWorkStreamWireActors(db, [stream!.id])).get(stream!.id)
    expect((await ready())?.assigneeAgentId).toBeNull()
    await db.transaction((tx) => recordCompletionReadyCompatibilityActor(tx, stream!.id, 9, null))
    expect((await ready())?.assigneeAgentId).toBeNull()
    await db.transaction(async (tx) => {
      const [done] = await tx
        .update(workStreams)
        .set({ status: 'done', assigneeAgentId: former!.id })
        .where(eq(workStreams.id, stream!.id))
        .returning()
      await recordTerminalCompatibilityActor(tx, done!)
    })
    expect(await ready()).toMatchObject({ assigneeAgentId: null, routing: { attempts: [], delivery: null } })
  } finally {
    await db.delete(workStreams).where(eq(workStreams.squadId, squad!.id))
    await db.delete(agents).where(eq(agents.squadId, squad!.id))
    await db.delete(squads).where(eq(squads.id, squad!.id))
  }
})
