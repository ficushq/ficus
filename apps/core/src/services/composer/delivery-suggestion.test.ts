import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { db } from '../../db'
import { agents, executions, squads, workStreams } from '../../db/schema'
import { buildComposerDeliveryState } from './delivery-suggestion'

test('composer context names only the work stream captured by the busy execution', async () => {
  const [squad] = await db
    .insert(squads)
    .values({ name: `Composer ${crypto.randomUUID()}`, purpose: 'Composer test' })
    .returning()
  try {
    const [agent] = await db.insert(agents).values({ squadId: squad!.id, agentTypeId: 'engineer' }).returning()
    const [, exact] = await db
      .insert(workStreams)
      .values([
        { squadId: squad!.id, status: 'active', title: 'Unrelated crew workload', agentIds: [agent!.id] },
        { squadId: squad!.id, status: 'active', title: 'This captured work' },
      ])
      .returning()
    const [execution] = await db
      .insert(executions)
      .values({ agentId: agent!.id, status: 'running', message: 'Review the input' })
      .returning()
    const draft = 'Please check the latest details'
    expect(await buildComposerDeliveryState(agent!.id, draft)).toMatchObject({ asked: 'Review the input', draft })
    expect((await buildComposerDeliveryState(agent!.id, draft))?.workStream).toBeUndefined()
    await db
      .update(executions)
      .set({ flowContext: { workStreamId: exact!.id, stepId: 'work', attemptId: 2 } })
      .where(eq(executions.id, execution!.id))
    expect((await buildComposerDeliveryState(agent!.id, draft))?.workStream).toBe('This captured work')
  } finally {
    await db.delete(squads).where(eq(squads.id, squad!.id))
  }
})
