import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import { randomUUID } from 'crypto'
import { eq, inArray } from 'drizzle-orm'
import { Hono } from 'hono'
import { join } from 'path'
import { createBlankWorkflow, type ScheduleAction } from '@ficus/shared'
import { agents, agentTypes, db, roles, schedules, squads, systemTokens, workflows } from '../db'
import { AgentType } from '../entities/AgentType'
import { InboxMessage } from '../entities/InboxMessage'
import { Schedule } from '../entities/Schedule'
import { Squad } from '../entities/Squad'
import { WorkStream } from '../entities/WorkStream'
import { identityMiddleware } from '../middleware/identity'
import { rolePermissions } from '../services/agent-evals/prompt'
import { createSystemToken } from '../services/auth/system-tokens'
import {
  assignRole,
  authHeaders,
  cleanupTestRbac,
  createTestAgentToken,
  createTestRole,
  createTestUser,
} from '../test-utils'
import { schedulesRouter } from './schedules'
import { webhooksRouter } from './webhooks'

const app = new Hono()
app.use('/api/schedules/*', identityMiddleware)
app.route('/api/schedules', schedulesRouter)
app.route('/api/webhooks', webhooksRouter)

const prefix = `schedule-action-${randomUUID().slice(0, 8)}`
const agentTypeId = `${prefix}-type`
const TIMING = { interval: '1h' }

type Member = { id: string; squadId: string; token: string }
const squadIds: string[] = []
let home: string
let other: string
let manager: Member
let consultant: Member
let worker: Member
let teammate: Member
let subagent: Member
let otherWorker: Member
let otherManager: Member

async function createSquad(name: string): Promise<string> {
  const [squad] = await db
    .insert(squads)
    .values({ name: `${prefix} ${name}`, purpose: 'test' })
    .returning()
  squadIds.push(squad.id)
  return squad.id
}

async function createMember(squadId: string, type: string, parentAgentId?: string): Promise<Member> {
  const [agent] = await db.insert(agents).values({ agentTypeId: type, squadId, parentAgentId }).returning()
  const { token } = await createTestAgentToken({ agentId: agent.id, squadId })
  return { id: agent.id, squadId, token }
}

/** A person whose only grant is these permissions in the home squad. */
async function createPerson(permissions: string[]): Promise<{ token: string }> {
  const user = await createTestUser({ prefix })
  const role = await createTestRole({ prefix, permissions })
  await assignRole({ userId: user.id, roleId: role.id, scope: 'squad', squadId: home })
  return { token: user.token }
}

beforeAll(async () => {
  // What the shipped roles really grant, not a copy that can drift.
  for (const slug of ['default-worker', 'default-manager'])
    await createTestRole({
      slug,
      isSystem: true,
      permissions: rolePermissions(join(import.meta.dir, '../../../..'), slug),
    })
  await AgentType.upsert({ id: agentTypeId, name: 'Scheduled', model: 'test:model', systemPrompt: 'test' })
  await db.insert(workflows).values({ id: `${prefix}-preset`, definition })
  home = await createSquad('home')
  other = await createSquad('other')
  manager = await createMember(home, 'manager')
  consultant = await createMember(home, 'consultant')
  worker = await createMember(home, 'engineer')
  teammate = await createMember(home, 'engineer')
  subagent = await createMember(home, 'engineer', teammate.id)
  otherWorker = await createMember(other, 'engineer')
  otherManager = await createMember(other, 'manager')
  await db.update(squads).set({ managerAgentId: manager.id }).where(eq(squads.id, home))
})

afterAll(async () => {
  await db.delete(schedules).where(inArray(schedules.scopeId, squadIds))
  await db.delete(squads).where(inArray(squads.id, squadIds))
  await db.delete(roles).where(inArray(roles.slug, ['default-worker', 'default-manager']))
  await db.delete(workflows).where(eq(workflows.id, `${prefix}-preset`))
  await db.delete(agentTypes).where(eq(agentTypes.id, agentTypeId))
  await cleanupTestRbac(prefix)
})

const definition = createBlankWorkflow()
definition.participants.worker!.agentTypeId = agentTypeId
const createStream: ScheduleAction = {
  type: 'create_work_stream',
  title: 'Scheduled work',
  workflow: { kind: 'inline', definition },
}
const presetStream: ScheduleAction = {
  type: 'create_work_stream',
  title: 'Scheduled work',
  workflow: { kind: 'preset', id: `${prefix}-preset`, customizations: [] },
}
const spawnAgent = (): ScheduleAction => ({ type: 'spawn_agent', agentTypeId, prompt: 'Do it' })
const message = (agentId: string): ScheduleAction => ({
  type: 'inbox_message',
  target: { type: 'agent', agentId },
  content: 'hello',
})
const toManager: ScheduleAction = { type: 'inbox_message', target: { type: 'squad_manager' }, content: 'hello' }

const send = (caller: { token: string }, method: string, path: string, body?: unknown) =>
  app.request(`/api/schedules${path}`, {
    method,
    headers: { ...authHeaders(caller.token), 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
const create = (caller: { token: string }, action: ScheduleAction) =>
  send(caller, 'POST', '', { scopeType: 'squad', scopeId: home, name: 'New', schedule: TIMING, action })
const stored = (action: ScheduleAction, extra: { enabled?: boolean } = {}) =>
  Schedule.create({ scopeType: 'squad', scopeId: home, name: 'Stored', schedule: TIMING, action, ...extra })

async function expectRefused(response: Response, permission: string, advice = 'Ask your manager') {
  const body = (await response.json()) as { error: string }
  expect({ status: response.status, error: body.error }).toEqual({
    status: 403,
    error: expect.stringContaining(permission),
  })
  expect(body.error).toContain(advice)
}

/** Creating streams and agents for real needs a workflow and a machine; only that it was asked for matters here. */
async function withStubbedEffects(run: (effects: { count: () => number }) => Promise<void>) {
  const stream = spyOn(WorkStream, 'create').mockRejectedValue(new Error('stub'))
  const spawn = spyOn(Squad.prototype, 'spawnAgent').mockRejectedValue(new Error('stub'))
  const inbox = spyOn(InboxMessage, 'send').mockResolvedValue({} as InboxMessage)
  try {
    await run({ count: () => stream.mock.calls.length + spawn.mock.calls.length + inbox.mock.calls.length })
  } finally {
    stream.mockRestore()
    spawn.mockRestore()
    inbox.mockRestore()
  }
}

describe('a worker with the shipped role', () => {
  it('cannot schedule what it may not do, and is told what is missing', async () => {
    const before = (await Schedule.list({ scopeType: 'squad', scopeId: home })).length
    await expectRefused(await create(worker, createStream), 'workstreams:create')
    // Named even with a preset the worker cannot read.
    await expectRefused(await create(worker, presetStream), 'workstreams:create')
    await expectRefused(await create(worker, spawnAgent()), 'agents:create')
    await expectRefused(await create(worker, message(otherWorker.id)), 'inbox:write')
    await expectRefused(await create(worker, message(subagent.id)), 'inbox:write')
    expect(await Schedule.list({ scopeType: 'squad', scopeId: home })).toHaveLength(before)
  })

  it('keeps reminders to itself, its teammates and the manager', async () => {
    for (const action of [message(worker.id), message(teammate.id), toManager])
      expect((await create(worker, action)).status).toBe(201)
    const own = await send(worker, 'POST', '', {
      scopeType: 'agent',
      scopeId: worker.id,
      name: 'Own',
      schedule: TIMING,
      action: message(worker.id),
    })
    expect(own.status).toBe(201)
    const { id } = (await own.json()) as { id: string }
    expect((await send(worker, 'PATCH', `/${id}`, { schedule: { interval: '2h' } })).status).toBe(200)
    for (const path of ['disable', 'enable', 'webhook/enable', 'webhook/regenerate-token'])
      expect({ path, status: (await send(worker, 'POST', `/${id}/${path}`)).status }).toEqual({ path, status: 200 })
    await withStubbedEffects(async ({ count }) => {
      expect((await send(worker, 'POST', `/${id}/trigger`)).status).toBe(200)
      expect(count()).toBe(1)
    })
  })

  it('cannot turn a reminder into other work', async () => {
    const reminder = await stored(message(worker.id))
    await expectRefused(await send(worker, 'PATCH', `/${reminder.id}`, { action: createStream }), 'workstreams:create')
    await expectRefused(await send(worker, 'PATCH', `/${reminder.id}`, { action: spawnAgent() }), 'agents:create')
    await expectRefused(
      await send(worker, 'PATCH', `/${reminder.id}`, { enabled: true, action: message(otherWorker.id) }),
      'inbox:write'
    )
    expect((await Schedule.mustFind(reminder.id)).action).toEqual(message(worker.id))
  })

  it('cannot make someone else’s work-stream or agent schedule run, but can rename and pause it', async () => {
    await withStubbedEffects(async ({ count }) => {
      for (const [action, permission] of [
        [createStream, 'workstreams:create'],
        [spawnAgent(), 'agents:create'],
      ] as const) {
        const { id } = await stored(action)
        await expectRefused(await send(worker, 'POST', `/${id}/trigger`), permission)
        await expectRefused(await send(worker, 'POST', `/${id}/enable`), permission)
        await expectRefused(await send(worker, 'POST', `/${id}/webhook/enable`), permission)
        await expectRefused(await send(worker, 'PATCH', `/${id}`, { enabled: true }), permission)
        await expectRefused(await send(worker, 'PATCH', `/${id}`, { schedule: { interval: '1s' } }), permission)
        await (await Schedule.mustFind(id)).enableWebhook('http://localhost')
        await expectRefused(await send(worker, 'POST', `/${id}/webhook/regenerate-token`), permission)

        expect((await send(worker, 'PATCH', `/${id}`, { name: 'Renamed', enabled: false })).status).toBe(200)
        expect((await send(worker, 'POST', `/${id}/webhook/disable`)).status).toBe(200)
        expect((await send(worker, 'POST', `/${id}/disable`)).status).toBe(200)
        expect(await Schedule.mustFind(id)).toMatchObject({ name: 'Renamed', enabled: false, schedule: TIMING })
      }
      expect(count()).toBe(0)
    })
  })
})

describe('a schedule whose workflow preset the caller cannot read', () => {
  it('can be renamed and paused by a worker, but not retimed', async () => {
    const { id } = await stored(presetStream)
    expect((await send(worker, 'PATCH', `/${id}`, { name: 'Renamed' })).status).toBe(200)
    expect((await send(worker, 'PATCH', `/${id}`, { enabled: false })).status).toBe(200)
    await expectRefused(await send(worker, 'PATCH', `/${id}`, { schedule: { interval: '2h' } }), 'workstreams:create')
    expect(await Schedule.mustFind(id)).toMatchObject({ name: 'Renamed', enabled: false, schedule: TIMING })
  })

  it('can be retimed by a person with only schedule permissions', async () => {
    const scheduler = await createPerson(['schedules:*'])
    const { id, action } = await stored(presetStream)
    for (const body of [{ schedule: { interval: '2h' } }, { schedule: { interval: '3h' }, action }])
      expect((await send(scheduler, 'PATCH', `/${id}`, body)).status).toBe(200)
    expect((await Schedule.mustFind(id)).schedule).toEqual({ interval: '3h' })
  })

  it('cannot be given that preset, even by someone who may create work streams', async () => {
    const creator = await createPerson(['schedules:*', 'workstreams:create'])
    const { id } = await stored(createStream)
    const response = await send(creator, 'PATCH', `/${id}`, { action: presetStream })
    expect(response.status).toBe(404)
    expect((await Schedule.mustFind(id)).action).toMatchObject({ workflow: { kind: 'inline' } })
    expect((await create(creator, presetStream)).status).toBe(404)
    expect((await send(creator, 'PATCH', `/${id}`, { action: { ...createStream, title: 'Mine' } })).status).toBe(200)
  })
})

describe('schedules that already exist', () => {
  it('still run on their timer and by webhook, whoever may no longer create them', async () => {
    await withStubbedEffects(async ({ count }) => {
      const schedule = await stored(createStream)
      const { token } = await schedule.enableWebhook('http://localhost')
      await db
        .update(schedules)
        .set({ nextTriggerAt: new Date(Date.now() - 1_000) })
        .where(eq(schedules.id, schedule.id))
      await expect((await Schedule.mustFind(schedule.id)).triggerIfDue()).rejects.toThrow('Scheduled action failed')
      expect(count()).toBe(1)
      // The stub fails the action, so 500 means the webhook reached it.
      const response = await app.request(`/api/webhooks/trigger/${schedule.id}`, {
        method: 'POST',
        headers: authHeaders(token),
      })
      expect(response.status).toBe(500)
      expect(count()).toBe(2)
    })
  })
})

describe('managers and consultants', () => {
  it('schedule and run every action in their squad', async () => {
    for (const caller of [manager, consultant])
      for (const action of [createStream, spawnAgent(), toManager, message(worker.id), message(caller.id)]) {
        const created = await create(caller, action)
        expect({ action: action.type, status: created.status }).toEqual({ action: action.type, status: 201 })
        const { id } = (await created.json()) as { id: string }
        expect((await send(caller, 'PATCH', `/${id}`, { action, schedule: { interval: '2h' } })).status).toBe(200)
        for (const path of ['disable', 'enable', 'webhook/enable'])
          expect((await send(caller, 'POST', `/${id}/${path}`)).status).toBe(200)
      }
  })

  it('reach another squad only as a direct message would', async () => {
    await expectRefused(await create(manager, message(otherWorker.id)), 'inbox:write', 'Ask an admin')
    await expectRefused(await create(consultant, message(otherManager.id)), 'inbox:write')
    await expectRefused(await create(manager, message(otherManager.id)), 'not connected', 'Ask an admin')
    await (await Squad.mustFind(home)).addRelationship(other, 'collaborates')
    expect((await create(manager, message(otherManager.id))).status).toBe(201)
  })

  it('still run a stored message a person addressed to another squad', async () => {
    const { id } = await stored(message(otherWorker.id))
    expect((await send(manager, 'POST', `/${id}/enable`)).status).toBe(200)
  })
})

describe('people and system tokens', () => {
  it('need the action permission to write it, in the squad where it takes effect', async () => {
    const scheduler = await createPerson(['schedules:*'])
    await expectRefused(await create(scheduler, createStream), 'workstreams:create', 'Ask an admin')
    await expectRefused(await create(scheduler, spawnAgent()), 'agents:create', 'Ask an admin')
    await expectRefused(await create(scheduler, toManager), 'inbox:write', 'Ask an admin')

    const operator = await createPerson(rolePermissions(join(import.meta.dir, '../../../..'), 'operator'))
    for (const action of [createStream, spawnAgent(), toManager, message(worker.id)])
      expect((await create(operator, action)).status).toBe(201)
    // The operator role covers the home squad only.
    await expectRefused(await create(operator, message(otherWorker.id)), 'inbox:write', 'Ask an admin')
  })

  it('keep running and retiming existing schedules, including from a form that sends the action back', async () => {
    const scheduler = await createPerson(['schedules:*'])
    const { id, action } = await stored(createStream, { enabled: false })
    expect((await send(scheduler, 'POST', `/${id}/enable`)).status).toBe(200)
    const retimed = await send(scheduler, 'PATCH', `/${id}`, { schedule: { interval: '2h' }, action })
    expect(retimed.status).toBe(200)
    await expectRefused(
      await send(scheduler, 'PATCH', `/${id}`, { action: { ...action, title: 'Different' } }),
      'workstreams:create',
      'Ask an admin'
    )
    // A webhook token would let its holder add text to the action.
    await expectRefused(await send(scheduler, 'POST', `/${id}/webhook/enable`), 'workstreams:create', 'Ask an admin')
    await withStubbedEffects(async ({ count }) => {
      expect((await send(scheduler, 'POST', `/${id}/trigger`)).status).toBe(500)
      expect(count()).toBe(1)
    })
  })

  it('cannot borrow another squad’s permission by naming it in an update', async () => {
    const user = await createTestUser({ prefix })
    const here = await createTestRole({ prefix, permissions: ['schedules:*'] })
    const there = await createTestRole({ prefix, permissions: ['schedules:*', 'workstreams:*'] })
    await assignRole({ userId: user.id, roleId: here.id, scope: 'squad', squadId: home })
    await assignRole({ userId: user.id, roleId: there.id, scope: 'squad', squadId: other })
    const { id } = await stored(toManager)
    await expectRefused(
      await send(user, 'PATCH', `/${id}`, { scopeType: 'squad', scopeId: other, action: createStream }),
      'workstreams:create',
      'Ask an admin'
    )
  })

  it('let a system token schedule messages only with inbox:system, which system-authored mail needs', async () => {
    const plain = await createSystemToken({ name: `${prefix}-plain`, scopes: ['schedules:create', 'inbox:write'] })
    const system = await createSystemToken({ name: `${prefix}-system`, scopes: ['schedules:create', 'inbox:system'] })
    try {
      await expectRefused(await create(plain, toManager), 'inbox:system', 'Ask an admin')
      expect((await create(system, toManager)).status).toBe(201)
    } finally {
      await db.delete(systemTokens).where(inArray(systemTokens.id, [plain.record.id, system.record.id]))
    }
  })
})
