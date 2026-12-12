import { expect, test } from 'bun:test'
import { eq, inArray } from 'drizzle-orm'
import { agentTypes, db, schedules, squads } from './index'
import { createPostgresConnection, getDirectConnectionString } from './connection'
import { backfillLegacyWorkStreamSchedules } from './work-stream-schedule-migration'

test('guarded schedule import preserves triggers on conversion and retains a disputed in-flight action', async () => {
  const typeId = `legacy-schedule-${crypto.randomUUID()}`
  const [squad] = await db.insert(squads).values({ name: typeId, purpose: 'Fixture' }).returning()
  await db.insert(agentTypes).values({ id: typeId, name: 'Fixture', systemPrompt: 'Fixture', model: 'test:model' })
  const scheduledAt = new Date('2026-12-20T00:00:00Z')
  const attemptExpires = new Date('2026-12-11T23:00:00Z')
  const attemptId = crypto.randomUUID()
  const client = createPostgresConnection(getDirectConnectionString(), { max: 1, onnotice: () => {} })
  const connection = await client.reserve()
  try {
    const action = {
      type: 'create_work_stream' as const,
      title: 'Scheduled regression',
      agentTypes: [typeId],
      assigneeAgentIndex: 0,
      completionMode: 'review-approval' as const,
    }
    const base = {
      scopeType: 'squad' as const,
      scopeId: squad!.id,
      schedule: { interval: '1d' },
      action,
      enabled: true,
      nextTriggerAt: scheduledAt,
      webhookEnabled: true,
      webhookTokenHash: 'disposable-fixture-hash',
      triggerCount: 5,
    }
    const [clean, disputed] = await db
      .insert(schedules)
      .values([
        { ...base, name: 'Eligible' },
        { ...base, name: 'Disputed', activeAttemptId: attemptId, activeAttemptLeaseUntil: attemptExpires },
      ])
      .returning()
    await connection`BEGIN`
    await backfillLegacyWorkStreamSchedules(connection)
    await backfillLegacyWorkStreamSchedules(connection)
    await connection`COMMIT`
    const rows = await db
      .select()
      .from(schedules)
      .where(inArray(schedules.id, [clean!.id, disputed!.id]))
    expect(rows.find((row) => row.id === clean!.id)).toMatchObject({
      enabled: true,
      webhookEnabled: true,
      nextTriggerAt: scheduledAt,
      triggerCount: 5,
      webhookTokenHash: base.webhookTokenHash,
      action: {
        type: 'create_work_stream',
        workflow: {
          kind: 'inline',
          definition: {
            participants: { worker: { agentTypeId: typeId } },
            completion: { mode: 'review-approval' },
          },
        },
      },
    })
    expect(rows.find((row) => row.id === disputed!.id)).toMatchObject({
      enabled: false,
      webhookEnabled: false,
      activeAttemptId: attemptId,
      activeAttemptLeaseUntil: attemptExpires,
      triggerCount: 5,
      action,
      metadata: { legacyWorkStreamSchedule: { reason: 'in-flight' } },
    })
  } finally {
    await connection`ROLLBACK`.catch(() => undefined)
    connection.release()
    await client.end({ timeout: 1 })
    await db.delete(schedules).where(eq(schedules.scopeId, squad!.id))
    await db.delete(squads).where(eq(squads.id, squad!.id))
    await db.delete(agentTypes).where(eq(agentTypes.id, typeId))
  }
})
