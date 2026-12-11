import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { createPostgresConnection, getDirectConnectionString } from './connection'
import { agents, db, squads, workStreams } from './index'
import { backfillWorkStreamCompatibilityAttribution } from './work-stream-compatibility-attribution'
import { loadWorkStreamWireActors } from '../services/workflows/current-routing-store'

test('terminal projection retains the observed legacy actor and explicit null without restoring routing', async () => {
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
    .insert(workStreams)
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
    await db.update(workStreams).set({ assigneeAgentId: crew!.id }).where(eq(workStreams.id, done!.id))
    const actors = await loadWorkStreamWireActors(db, [done!.id, canceled!.id])
    expect(actors.get(done!.id)).toEqual({ routing: null, assigneeAgentId: former!.id })
    expect(actors.get(canceled!.id)).toEqual({ routing: null, assigneeAgentId: null })
    await db.update(workStreams).set({ status: 'queued', assigneeAgentId: null }).where(eq(workStreams.id, done!.id))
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
