import {
  createBlankWorkflow,
  type ScheduleCreateWorkStreamAction,
  workflowCompletionSchema,
  workflowSourceSchema,
} from '@ficus/shared'
import type postgres from 'postgres'

const assignmentKeys = [
  'agents',
  'agentTypes',
  'agentIds',
  'assignee',
  'assigneeAgentId',
  'assigneeAgentIndex',
  'assigneeIndex',
]

type ScheduleMigrationPlan =
  | { disposition: 'unchanged' }
  | { disposition: 'convert'; action: ScheduleCreateWorkStreamAction; agentTypeId: string }
  | { disposition: 'owner-hold'; reason: 'in-flight' | 'legacy-configuration' | 'unavailable-agent-type' }

const hold = (
  reason: Extract<ScheduleMigrationPlan, { disposition: 'owner-hold' }>['reason'] = 'legacy-configuration'
) => ({ disposition: 'owner-hold', reason }) as const

/** Convert explicit facts only; do not choose a new worker or a review policy for a schedule owner. */
export function planLegacyWorkStreamSchedule(action: Record<string, unknown>, inFlight = false): ScheduleMigrationPlan {
  const spawnWithWork = action.type === 'spawn_agent' && action.workStream !== undefined
  const directCreation =
    action.type === 'create_work_stream' &&
    [...assignmentKeys, 'completionMode'].some((key) => action[key] !== undefined)
  if (!spawnWithWork && !directCreation) return { disposition: 'unchanged' }
  if (inFlight) return hold('in-flight')

  let brief = action
  let agentTypeId: unknown
  let handoffMessage: unknown = action.handoffMessage
  if (spawnWithWork) {
    if (!action.workStream || typeof action.workStream !== 'object' || Array.isArray(action.workStream)) return hold()
    brief = action.workStream as Record<string, unknown>
    agentTypeId = action.agentTypeId
    handoffMessage = action.prompt
    if (typeof handoffMessage !== 'string' || !handoffMessage.trim()) return hold()
  } else {
    if (
      action.workflow !== undefined ||
      action.assigneeAgentIndex !== 0 ||
      !Array.isArray(action.agentTypes) ||
      action.agentTypes.length !== 1 ||
      assignmentKeys.some((key) => !['agentTypes', 'assigneeAgentIndex'].includes(key) && action[key] !== undefined)
    )
      return hold()
    agentTypeId = action.agentTypes[0]
  }
  if (
    typeof agentTypeId !== 'string' ||
    typeof brief.title !== 'string' ||
    !brief.title.trim() ||
    (brief.description !== undefined && typeof brief.description !== 'string') ||
    (handoffMessage !== undefined && typeof handoffMessage !== 'string')
  )
    return hold()

  const completion = workflowCompletionSchema.safeParse({ mode: brief.completionMode })
  if (!completion.success) return hold()
  const definition = createBlankWorkflow()
  definition.name = 'Scheduled work'
  definition.participants.worker = { agentTypeId, session: 'reuse-within-stream' }
  definition.completion = completion.data
  const workflow = workflowSourceSchema.safeParse({ kind: 'inline', definition })
  if (!workflow.success) return hold()
  return {
    disposition: 'convert',
    agentTypeId,
    action: {
      type: 'create_work_stream',
      title: brief.title,
      ...(typeof brief.description === 'string' ? { description: brief.description } : {}),
      ...(typeof handoffMessage === 'string' ? { handoffMessage } : {}),
      workflow: workflow.data,
    },
  }
}

/** The reserved migration connection is already fenced against schedule acceptance by an older worker. */
export async function backfillLegacyWorkStreamSchedules(connection: postgres.ReservedSql): Promise<void> {
  let after: string | null = null
  for (;;) {
    const batch: { id: string; action: Record<string, unknown>; active_attempt_id: string | null }[] = await connection`
      SELECT id, action, active_attempt_id FROM schedules WHERE (${after}::uuid IS NULL OR id > ${after}::uuid)
        AND action->>'type' IN ('create_work_stream', 'spawn_agent') ORDER BY id LIMIT 128`
    if (!batch.length) return
    for (const row of batch) {
      let plan = planLegacyWorkStreamSchedule(row.action, row.active_attempt_id !== null)
      if (plan.disposition === 'convert') {
        const [candidate] = await connection`SELECT id FROM agent_types WHERE id = ${plan.agentTypeId} AND NOT disabled`
        if (!candidate) plan = hold('unavailable-agent-type')
        else {
          const payload = JSON.stringify(plan.action)
          await connection`UPDATE schedules SET action = ${payload}::text::jsonb, updated_at = now() WHERE id = ${row.id}`
        }
      }
      if (plan.disposition === 'owner-hold') {
        const summary =
          'This schedule needs an explicit workflow and participant selection before it can run again. Inspect any in-flight attempt first.'
        // Keep the original action, attempt lease, token and failure counters.
        // An inactive schedule remains inactive. This marker must not be a wake.
        await connection`UPDATE schedules SET
          enabled = false, webhook_enabled = false,
          automatically_disabled_at = coalesce(automatically_disabled_at, CASE WHEN enabled OR webhook_enabled THEN now() END),
          metadata = metadata || jsonb_build_object('legacyWorkStreamSchedule', jsonb_build_object('reason', ${plan.reason}::text, 'summary', ${summary}::text)),
          updated_at = now()
          WHERE id = ${row.id} AND (enabled OR webhook_enabled OR NOT (metadata ? 'legacyWorkStreamSchedule'))`
      }
    }
    after = batch.at(-1)!.id
  }
}
