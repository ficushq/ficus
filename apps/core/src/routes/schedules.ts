import { isDeepStrictEqual } from 'util'
import { z } from 'zod'
import { isJsonObject } from '../middleware/json-body-errors'
import { workflowSourceSchema } from '@ficus/shared'
import { authorizeWorkflowSource } from '../services/workflows/access'
import { WorkflowError } from '../services/workflows/catalog'
import { Hono } from 'hono'
import type { Context } from 'hono'
import { Schedule } from '../entities/Schedule'
import { Agent } from '../entities/Agent'
import { inArray } from 'drizzle-orm'
import { agents, db } from '../db'
import type { ScheduleAction, ScheduleScopeType } from '@ficus/shared'
import { filterToAccessibleSquads, requireEntityPermission } from '../middleware/require-entity-permission'
import { hasPermission } from '../services/rbac'
import type { Identity } from '../services/rbac'
import { scheduleActionRefusal, scheduleRunRefusal } from '../services/scheduling/action-access'
import { ScheduleExecutionError } from '../services/scheduling/failure-classifier'
import { routeParam } from '../lib/route-param'
import { publicAppUrlForRequest } from '../lib/request-app-url'

const schedulesRouter = new Hono()

// An explicit null on an optional text field means "not set", as it did when the raw body was stored.
const optionalText = z
  .string()
  .nullish()
  .transform((value) => value ?? undefined)
const scopeTypeSchema = z.enum(['squad', 'agent'])
const scheduleConfigSchema = z.looseObject({
  interval: optionalText,
  cron: optionalText,
  runAt: optionalText,
  expiresAt: optionalText,
  skipIfUnresolved: z.boolean().optional(),
})
// Keep extra action fields visible to Schedule.validateAction, which rejects
// legacy work-stream creation settings rather than silently dropping them.
const scheduleActionSchema = z.discriminatedUnion('type', [
  z.looseObject({
    type: z.literal('inbox_message'),
    target: z.discriminatedUnion('type', [
      z.looseObject({ type: z.literal('agent'), agentId: z.string() }),
      z.looseObject({ type: z.literal('squad_manager') }),
    ]),
    subject: optionalText,
    content: z.string(),
  }),
  z.looseObject({ type: z.literal('spawn_agent'), agentTypeId: z.string(), prompt: z.string() }),
  z.looseObject({
    type: z.literal('create_work_stream'),
    workflow: workflowSourceSchema.optional(),
    title: z.string(),
    description: optionalText,
    handoffMessage: optionalText,
  }),
])
const scheduleInputSchema = z.object({
  name: z.string(),
  enabled: z.boolean().optional(),
  schedule: scheduleConfigSchema,
  action: scheduleActionSchema,
  metadata: z.record(z.string(), z.unknown()).optional(),
})
const createScheduleInputSchema = scheduleInputSchema.extend({
  scopeType: scopeTypeSchema,
  scopeId: z.string(),
  webhookOnly: z.boolean().optional(),
})
const updateScheduleInputSchema = scheduleInputSchema.partial()

function safeScheduleError(error: unknown, fallback = 'Schedule request failed.'): string {
  return error instanceof ScheduleExecutionError ? error.safeSummary : fallback
}

function scheduleSquadId(
  schedule: Pick<Schedule, 'scopeType' | 'scopeId'>,
  agentSquads: ReadonlyMap<string, string | null>
): string | null {
  return schedule.scopeType === 'squad' ? schedule.scopeId : (agentSquads.get(schedule.scopeId) ?? null)
}

async function loadScheduleSquadId(c: Context): Promise<string | null> {
  const schedule = await Schedule.find(routeParam(c, 'id'))
  if (!schedule) throw new Error('Schedule not found')
  if (schedule.scopeType === 'squad') return schedule.scopeId
  // Agent-scoped schedules resolve to the owning agent's squad so the entity
  // permission check is squad-scoped (previously null -> unscoped check).
  if (schedule.scopeType === 'agent') {
    const agent = await Agent.find(schedule.scopeId)
    return agent?.squadId ?? null
  }
  return null
}

async function canAccessScheduleScope(
  identity: Identity,
  permission: string,
  scopeType: ScheduleScopeType,
  scopeId: string
) {
  if (scopeType === 'squad') return hasPermission(identity, permission, scopeId)
  // Resolve an agent scope to the owning agent's squad so the check is
  // squad-scoped. Previously this was an UNSCOPED check, letting a squad-bound
  // agent create/read/update/delete/trigger schedules targeting ANY squad's
  // agents. Fail closed when the agent's squad can't be resolved.
  if (scopeType === 'agent') {
    const agent = await Agent.find(scopeId)
    if (!agent?.squadId) return false
    return hasPermission(identity, permission, agent.squadId)
  }
  return hasPermission(identity, permission)
}

/** Whether an update carries a different action; edit forms send the stored one back unchanged. */
function changesAction(schedule: Schedule, action: ScheduleAction | undefined): action is ScheduleAction {
  return action !== undefined && !isDeepStrictEqual(JSON.parse(JSON.stringify(action)), schedule.action)
}

// GET /api/schedules
schedulesRouter.get('/', async (c) => {
  const identity: Identity | undefined = c.get('identity')
  if (!identity) return c.json({ error: 'Unauthorized' }, 401)

  const scopeType = c.req.query('scopeType') as ScheduleScopeType | undefined
  const scopeId = c.req.query('scopeId')
  const enabledParam = c.req.query('enabled')
  const enabled = enabledParam === 'true' ? true : enabledParam === 'false' ? false : undefined
  const kind = c.req.query('kind')
  const excludeKind = c.req.query('excludeKind')

  const schedules = await Schedule.list({ scopeType, scopeId, enabled, kind, excludeKind })
  const agentScopeIds = [
    ...new Set(schedules.filter((schedule) => schedule.scopeType === 'agent').map((schedule) => schedule.scopeId)),
  ]
  const agentScopeRows = agentScopeIds.length
    ? await db.select({ id: agents.id, squadId: agents.squadId }).from(agents).where(inArray(agents.id, agentScopeIds))
    : []
  const agentSquads = new Map(agentScopeRows.map((agent) => [agent.id, agent.squadId] as const))
  const visibleSchedules = await filterToAccessibleSquads(identity, schedules, (schedule) =>
    scheduleSquadId(schedule, agentSquads)
  )
  const visibleSquadIds = [
    ...new Set(
      visibleSchedules
        .map((schedule) => scheduleSquadId(schedule, agentSquads))
        .filter((id): id is string => Boolean(id))
    ),
  ]
  const readableSquads = new Set(
    (
      await Promise.all(
        visibleSquadIds.map(
          async (squadId) => [squadId, await hasPermission(identity, 'schedules:read', squadId)] as const
        )
      )
    )
      .filter(([, readable]) => readable)
      .map(([squadId]) => squadId)
  )
  const readableSchedules = visibleSchedules.filter((schedule) => {
    const squadId = scheduleSquadId(schedule, agentSquads)
    return squadId ? readableSquads.has(squadId) : false
  })
  c.set('authzChecked', true)
  return c.json(readableSchedules.map((s) => s.toJson()))
})

// GET /api/schedules/:id
schedulesRouter.get('/:id', requireEntityPermission('schedules:read', loadScheduleSquadId), async (c) => {
  const schedule = await Schedule.find(c.req.param('id'))
  if (!schedule) return c.json({ error: 'Not found' }, 404)
  return c.json(schedule.toJson())
})

// POST /api/schedules
schedulesRouter.post('/', async (c) => {
  try {
    const body = await c.req.json()
    const identity: Identity | undefined = c.get('identity')
    if (!identity) return c.json({ error: 'Unauthorized' }, 401)
    const { scopeType, scopeId } = isJsonObject(body) ? body : {}
    const scope = scopeTypeSchema.safeParse(scopeType)
    if (
      !scope.success ||
      typeof scopeId !== 'string' ||
      !scopeId ||
      !(await canAccessScheduleScope(identity, 'schedules:create', scope.data, scopeId))
    ) {
      return c.json({ error: 'Forbidden' }, 403)
    }
    c.set('authzChecked', true)
    const input = createScheduleInputSchema.parse(body)
    const refusal = await scheduleActionRefusal(identity, input, input.action)
    if (refusal) return c.json({ error: refusal }, 403)
    if (input.action.type === 'create_work_stream' && input.action.workflow)
      await authorizeWorkflowSource(identity, input.action.workflow, scopeId)
    const schedule = await Schedule.create(input)
    return c.json(schedule.toJson(), 201)
  } catch (error) {
    if (error instanceof WorkflowError) return c.json({ error: error.message }, error.status)
    return c.json({ error: safeScheduleError(error, 'Invalid schedule request.') }, 400)
  }
})

// PATCH /api/schedules/:id
schedulesRouter.patch('/:id', requireEntityPermission('schedules:update', loadScheduleSquadId), async (c) => {
  const schedule = await Schedule.find(c.req.param('id'))
  if (!schedule) return c.json({ error: 'Not found' }, 404)

  try {
    const body = await c.req.json()
    if (!isJsonObject(body)) return c.json({ error: 'Invalid schedule request.' }, 400)
    const identity: Identity = c.get('identity')!
    if (body.scopeType !== undefined || body.scopeId !== undefined) {
      const nextScope = scopeTypeSchema.safeParse(body.scopeType ?? schedule.scopeType)
      const nextScopeId = body.scopeId ?? schedule.scopeId
      if (
        !nextScope.success ||
        typeof nextScopeId !== 'string' ||
        !(await canAccessScheduleScope(identity, 'schedules:update', nextScope.data, nextScopeId))
      ) {
        return c.json({ error: 'Forbidden' }, 403)
      }
    }
    const input = updateScheduleInputSchema.parse(body)
    // An update never moves a schedule, so its action is authorized where it will run: the stored scope.
    if (changesAction(schedule, input.action)) {
      const refusal = await scheduleActionRefusal(identity, schedule, input.action)
      if (refusal) return c.json({ error: refusal }, 403)
      if (input.action.type === 'create_work_stream' && input.action.workflow)
        await authorizeWorkflowSource(identity, input.action.workflow, schedule.scopeId)
    } else if (input.schedule || input.enabled) {
      const refusal = await scheduleRunRefusal(identity, schedule, schedule.action)
      if (refusal) return c.json({ error: refusal }, 403)
    }
    await schedule.update(input)
    return c.json(schedule.toJson())
  } catch (error) {
    if (error instanceof WorkflowError) return c.json({ error: error.message }, error.status)
    return c.json({ error: safeScheduleError(error, 'Invalid schedule request.') }, 400)
  }
})

// DELETE /api/schedules/:id
schedulesRouter.delete('/:id', requireEntityPermission('schedules:delete', loadScheduleSquadId), async (c) => {
  await Schedule.delete(c.req.param('id'))
  return c.body(null, 204)
})

// POST /api/schedules/:id/trigger
schedulesRouter.post('/:id/trigger', requireEntityPermission('schedules:trigger', loadScheduleSquadId), async (c) => {
  const schedule = await Schedule.find(c.req.param('id'))
  if (!schedule) return c.json({ error: 'Not found' }, 404)

  try {
    const refusal = await scheduleRunRefusal(c.get('identity')!, schedule, schedule.action)
    if (refusal) return c.json({ error: refusal }, 403)
    await schedule.trigger()
    return c.json({ triggered: true, schedule: schedule.toJson() })
  } catch (error) {
    return c.json({ error: safeScheduleError(error, 'Scheduled action failed. Inspect Core logs for details.') }, 500)
  }
})

// POST /api/schedules/:id/enable
schedulesRouter.post('/:id/enable', requireEntityPermission('schedules:update', loadScheduleSquadId), async (c) => {
  const schedule = await Schedule.find(c.req.param('id'))
  if (!schedule) return c.json({ error: 'Not found' }, 404)

  try {
    const refusal = await scheduleRunRefusal(c.get('identity')!, schedule, schedule.action)
    if (refusal) return c.json({ error: refusal }, 403)
    await schedule.enable()
    return c.json(schedule.toJson())
  } catch (error) {
    return c.json({ error: safeScheduleError(error) }, 400)
  }
})

// POST /api/schedules/:id/disable
schedulesRouter.post('/:id/disable', requireEntityPermission('schedules:update', loadScheduleSquadId), async (c) => {
  const schedule = await Schedule.find(c.req.param('id'))
  if (!schedule) return c.json({ error: 'Not found' }, 404)

  await schedule.disable()
  return c.json(schedule.toJson())
})

// POST /api/schedules/:id/webhook/enable
schedulesRouter.post(
  '/:id/webhook/enable',
  requireEntityPermission('schedules:update', loadScheduleSquadId),
  async (c) => {
    const schedule = await Schedule.find(c.req.param('id'))
    if (!schedule) return c.json({ error: 'Not found' }, 404)

    // The public address (with its base path), else this request's origin and base path.
    const baseUrl = publicAppUrlForRequest(c)

    try {
      // The token lets its holder run the action with added text, so this counts as writing it.
      const refusal = await scheduleActionRefusal(c.get('identity')!, schedule, schedule.action)
      if (refusal) return c.json({ error: refusal }, 403)
      const result = await schedule.enableWebhook(baseUrl)
      return c.json(result)
    } catch (error) {
      if (error instanceof WorkflowError) return c.json({ error: error.message }, error.status)
      return c.json({ error: safeScheduleError(error, 'Invalid schedule request.') }, 400)
    }
  }
)

// POST /api/schedules/:id/webhook/disable
schedulesRouter.post(
  '/:id/webhook/disable',
  requireEntityPermission('schedules:update', loadScheduleSquadId),
  async (c) => {
    const schedule = await Schedule.find(c.req.param('id'))
    if (!schedule) return c.json({ error: 'Not found' }, 404)

    await schedule.disableWebhook()
    return c.json(schedule.toJson())
  }
)

// POST /api/schedules/:id/webhook/regenerate-token
schedulesRouter.post(
  '/:id/webhook/regenerate-token',
  requireEntityPermission('schedules:update', loadScheduleSquadId),
  async (c) => {
    const schedule = await Schedule.find(c.req.param('id'))
    if (!schedule) return c.json({ error: 'Not found' }, 404)

    // The public address (with its base path), else this request's origin and base path.
    const baseUrl = publicAppUrlForRequest(c)

    try {
      const refusal = await scheduleActionRefusal(c.get('identity')!, schedule, schedule.action)
      if (refusal) return c.json({ error: refusal }, 403)
      const result = await schedule.regenerateWebhookToken(baseUrl)
      return c.json(result)
    } catch (error) {
      if (error instanceof WorkflowError) return c.json({ error: error.message }, error.status)
      return c.json({ error: safeScheduleError(error, 'Invalid schedule request.') }, 400)
    }
  }
)

export { schedulesRouter }
