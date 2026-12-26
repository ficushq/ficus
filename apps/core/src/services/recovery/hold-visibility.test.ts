import type { ExtensionToolContext, ToolDefinition } from '@earendil-works/pi-coding-agent'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { and, eq, sql } from 'drizzle-orm'
import {
  db,
  agents,
  agentTypes,
  agentExtraScopes,
  executions,
  inbox,
  recoveryEpisodes,
  squads,
  users,
  workStreams,
  workStreamFlowRuns,
  workflowBindings,
} from '../../db'
import { Agent } from '../../entities/Agent'
import { AgentType } from '../../entities/AgentType'
import { Squad } from '../../entities/Squad'
import type { WorkStream } from '../../entities/WorkStream'
import { storedLegacyWorkStream } from '../../test-utils/stored-legacy-work-stream'
import { authHeaders, createTestAdmin, cleanupTestRbac } from '../../test-utils'

const prefix = `hold-visibility-${crypto.randomUUID()}`
let squad: Squad
let worker: Agent
let coordinator: Agent
let stream: WorkStream
let ownerId: string
let ownerToken: string
let stepId: string

beforeEach(async () => {
  const owner = await createTestAdmin({ prefix })
  ownerId = owner.id
  ownerToken = owner.token
  await db.update(users).set({ displayName: 'Robin Example' }).where(eq(users.id, ownerId))
  await AgentType.upsert({ id: prefix, name: 'Hold fixture', model: 'test:model', systemPrompt: 'test' })
  squad = await Squad.create({ name: `${prefix}-${crypto.randomUUID()}`, purpose: 'test' })
  await db
    .insert(agentExtraScopes)
    .values(['workstreams:respond', 'agents:run'].map((permission) => ({ agentId: squad.managerAgentId!, permission })))
  worker = await Agent.create({ agentTypeId: prefix, squadId: squad.id })
  coordinator = await Agent.create({ agentTypeId: prefix, squadId: squad.id })
  stream = await storedLegacyWorkStream({
    squadId: squad.id,
    title: 'Hold visibility fixture',
    assigneeAgentId: worker.id,
    agentIds: [worker.id],
    ownerAgentId: coordinator.id,
    requestingUserId: ownerId,
  })
  const { createBlankWorkflow, createWorkflowRun, resolveWorkflow } = await import('@ficus/shared')
  const [snapshot] = await db.select().from(agentTypes).where(eq(agentTypes.id, prefix))
  const definition = createBlankWorkflow()
  const state = createWorkflowRun(definition)
  stepId = state.attempts[0]!.stepId
  await db.insert(workStreamFlowRuns).values({
    workStreamId: stream.id,
    activated: true,
    state,
    source: resolveWorkflow({ kind: 'inline', definition }),
    attemptAgents: { '1': worker.id },
    participantSnapshots: { worker: snapshot! },
    createRequestId: crypto.randomUUID(),
    createRequestHash: 'fixture',
    createdBy: 'fixture',
  })
  await db.insert(workflowBindings).values({
    workStreamId: stream.id,
    agentId: worker.id,
    participantId: 'worker',
    bindingKey: 'worker',
    agentSnapshot: snapshot!,
  })
})

afterEach(async () => {
  if (squad) {
    if (stream) await db.delete(inbox).where(sql`${inbox.metadata}->>'workStreamId' = ${stream.id}`)
    await db.delete(workStreams).where(eq(workStreams.squadId, squad.id))
    await db.delete(agents).where(eq(agents.squadId, squad.id))
    await db.delete(squads).where(eq(squads.id, squad.id))
  }
  await db.delete(agentTypes).where(eq(agentTypes.id, prefix))
  await cleanupTestRbac(prefix)
})

/** `attributed: false` is a run of the bound worker that carries no flow attempt. */
async function runningOrigin(attributed: boolean) {
  const [row] = await db
    .insert(executions)
    .values({
      agentId: worker.id,
      status: 'running',
      flowContext: attributed ? { workStreamId: stream.id, attemptId: 1, stepId } : null,
    })
    .returning()
  return { agentId: worker.id, executionId: row!.id }
}

function call(tool: Pick<ToolDefinition, 'execute'>, id: string, params: unknown) {
  return tool.execute(id, params as never, undefined, undefined, {
    sessionManager: { getSessionId: () => 'hold-fixture', getSessionFile: () => undefined },
    model: undefined,
  } as ExtensionToolContext)
}

async function wrappedTools(origin: { agentId: string; executionId: string }) {
  const { Type } = await import('@sinclair/typebox')
  const { wrapToolWithRecovery } = await import('./runtime')
  const { createNotifyContactTool } = await import('../../tools/notify-contact')
  const ran: string[] = []
  let failing = false
  const shell = (name: string) =>
    wrapToolWithRecovery(
      {
        name,
        label: name,
        description: 'fixture',
        parameters: Type.Object({ command: Type.String() }),
        execute: async (_id, params) => {
          if (failing) throw new Error('Lost outcome')
          ran.push((params as { command: string }).command)
          return { content: [{ type: 'text' as const, text: 'ok' }], details: {} }
        },
      },
      () => origin
    )
  return {
    ran,
    fail: (value: boolean) => (failing = value),
    bash: shell('bash'),
    squadBash: shell('squad_bash'),
    notify: wrapToolWithRecovery(createNotifyContactTool(origin), () => origin),
  }
}

async function episode() {
  const rows = await db.select().from(recoveryEpisodes).where(eq(recoveryEpisodes.agentId, worker.id))
  expect(rows).toHaveLength(1)
  return rows[0]!
}

async function holdNotices(recipientId: string) {
  return db
    .select()
    .from(inbox)
    .where(and(eq(inbox.recipientId, recipientId), sql`${inbox.metadata}->>'source' = 'recovery-hold-opened'`))
    .orderBy(inbox.createdAt)
}

async function flowOutput() {
  const { Hono } = await import('hono')
  const { identityMiddleware } = await import('../../middleware/identity')
  const { workflowsRouter } = await import('../../routes/workflows')
  const response = await new Hono()
    .use('*', identityMiddleware)
    .route('/api/workflows', workflowsRouter)
    .fetch(new Request(`http://test/api/workflows/runs/${stream.id}`, { headers: authHeaders(ownerToken) }))
  expect(response.status).toBe(200)
  return (await response.json()) as import('@ficus/client-core').WorkflowRunDetail
}

const CLAIM = '0b8f3a52-7a8e-4c55-9d0b-3a6f0a1c2d3e'

/** Three unexplained failures of one operation: the worker is held on whatever it works on. */
async function exhaust(origin: { agentId: string; executionId: string }) {
  const { recordRecoveryFailure } = await import('./store')
  for (let n = 1; n <= 3; n++)
    await recordRecoveryFailure(origin, {
      operationKey: 'exhausted',
      attempted: 'run the requested command',
      invocationId: `failure-${n}`,
      error: new Error('Lost outcome'),
    })
  return episode()
}

/**
 * A run of the bound worker that carries no flow attempt. Its first failure used to hold the whole
 * stream for a person who could only press Stop.
 */
test('a failure in a run without a flow attempt holds nobody until its budget is spent, then asks the manager', async () => {
  const origin = await runningOrigin(false)
  const tools = await wrappedTools(origin)
  tools.fail(true)
  const failure = await call(tools.bash, 'first', { command: 'make' }).catch((error: Error) => error)
  expect((failure as Error).message).toContain('Inspect the affected state')
  const first = await episode()
  expect(first).toMatchObject({ version: 1, waitId: null, workStreamId: stream.id })
  expect(first.state).toMatchObject({ state: 'recovering', failures: 1, withoutAttempt: true })
  tools.fail(false)
  await call(tools.bash, 'other', { command: 'ls' })
  expect((await flowOutput()).recoveryHolds).toBeUndefined()
  await db.delete(recoveryEpisodes).where(eq(recoveryEpisodes.id, first.id))

  const held = await exhaust(origin)
  expect(held).toMatchObject({ flowAttemptId: 1, state: { state: 'waiting-manager', failures: 3 } })
  const refusal = (await call(tools.bash, 'refused', { command: 'ls' }).catch((error: Error) => error)) as Error
  expect(refusal.message).toContain(`decided by the squad manager (agent ${squad.managerAgentId})`)
  expect(refusal.message).toContain('Accepted now: Continue, Stop or forward to the owner')
  const flow = await flowOutput()
  expect(flow.state.attempts[0]!.status).toBe('running')
  expect(flow.recoveryHolds).toMatchObject([
    {
      recoveryId: held.id,
      agentId: worker.id,
      waitId: held.waitId,
      flowAttemptId: 1,
      wholeStream: false,
      decidedBy: 'manager',
      actions: ['continue', 'stop', 'forward'],
    },
  ])
})

test('a held worker can release a slot and send one notice, and nothing else', async () => {
  const { heldContactNoticeKey } = await import('./store')
  const origin = await runningOrigin(false)
  const tools = await wrappedTools(origin)
  await exhaust(origin)
  tools.fail(true)
  // A failed release stays outside the budget: it neither opens a second hold nor moves the version.
  await expect(call(tools.bash, 'lost', { command: `ficus slot release ${CLAIM}` })).rejects.toThrow('does not count')
  expect(await episode()).toMatchObject({ version: 3, state: { failures: 3 } })
  tools.fail(false)

  await call(tools.bash, 'release', { command: `ficus slot release ${CLAIM}` })
  await call(tools.squadBash, 'release-squad', { command: `ficus slot release ${CLAIM}` })
  expect(tools.ran).toHaveLength(2)
  for (const command of [
    'ficus slot list',
    `ficus slot renew ${CLAIM}`,
    'ficus slot release heavy-work',
    `ficus slot release ${CLAIM}; make`,
    `ficus slot release ${CLAIM} && make`,
    `ficus slot release ${CLAIM}\nmake`,
    `make; ficus slot release ${CLAIM}`,
    `ficus slot release ${CLAIM} > notes`,
    'ficus workstream resolve-input 1 2',
  ])
    await expect(call(tools.bash, command, { command })).rejects.toThrow('Recovery is held')
  expect(tools.ran).toHaveLength(2)

  const notice = { title: 'Held', message: 'I am held and released my slot.' }
  const sent = (await call(tools.notify, 'notify-1', notice)) as { details: { success?: boolean } }
  expect(sent.details.success).toBe(true)
  const second = (await call(tools.notify, 'notify-2', { title: 'Again', message: 'More' })) as {
    details: { error?: string }
  }
  expect(second.details.error).toContain('already sent your one notice')
  const rows = await db.select().from(inbox).where(eq(inbox.senderId, worker.id))
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ recipientId: coordinator.id, subject: 'Held' })
  expect(rows[0]!.idempotencyKey).toBe(await heldContactNoticeKey((await episode()).id))

  // The hold itself is untouched and the worker still cannot settle it.
  const { decideRecovery } = await import('./store')
  await expect(
    decideRecovery((await episode()).id, { action: 'stop', expectedVersion: 3 }, { agentId: worker.id })
  ).rejects.toThrow('Only the authorized manager')
})

test('concurrent notices during one hold send only one', async () => {
  const origin = await runningOrigin(false)
  const tools = await wrappedTools(origin)
  await exhaust(origin)
  const results = (await Promise.all(
    ['a', 'b', 'c'].map((id) => call(tools.notify, id, { title: `Held ${id}`, message: id }))
  )) as { details: { success?: boolean } }[]
  expect(results.filter((result) => result.details.success)).toHaveLength(1)
  expect(await db.select().from(inbox).where(eq(inbox.senderId, worker.id))).toHaveLength(1)
})

test('a hold the manager decides asks the manager once, tells the owner agent once, and both again when it is forwarded', async () => {
  const { recordRecoveryFailure, decideRecovery, recoveryHoldGuidance } = await import('./store')
  const origin = await runningOrigin(true)
  const fail = (n: number) =>
    recordRecoveryFailure(origin, {
      operationKey: 'manager-hold',
      attempted: 'run the requested command',
      invocationId: `failure-${n}`,
      error: new Error('Lost outcome'),
    })
  for (let n = 1; n <= 3; n++) await fail(n)
  const held = await episode()
  expect(held.state.state).toBe('waiting-manager')
  // A late failure moves the version, not the hold.
  await fail(4)
  const late = await episode()

  expect(await holdNotices(squad.managerAgentId!)).toHaveLength(0)
  const asked = await db
    .select()
    .from(inbox)
    .where(
      and(
        eq(inbox.recipientId, squad.managerAgentId!),
        sql`${inbox.metadata}->>'source' = 'recovery-decision-required'`
      )
    )
  expect(asked.length).toBeGreaterThan(0)
  const informed = await holdNotices(coordinator.id)
  expect(informed).toHaveLength(1)
  expect(informed[0]!.content).toContain(`decided by the squad manager (agent ${squad.managerAgentId})`)
  expect(await recoveryHoldGuidance(late)).toContain('Accepted now: Continue, Stop or forward to the owner')
  expect((await flowOutput()).recoveryHolds).toMatchObject([
    { waitId: held.waitId, flowAttemptId: 1, wholeStream: false, decidedBy: 'manager' },
  ])

  await decideRecovery(
    held.id,
    { action: 'forward', expectedVersion: late.version },
    { agentId: squad.managerAgentId! }
  )
  expect(await holdNotices(squad.managerAgentId!)).toHaveLength(1)
  const again = await holdNotices(coordinator.id)
  expect(again).toHaveLength(2)
  expect(again[1]!.content).toContain('Accepted now: Continue or Stop. No agent can decide it')
  // A current attempt owns it, so the manager who passed it on cannot take it back.
  const forwarded = await episode()
  for (const action of ['stop', 'continue'] as const)
    await expect(
      decideRecovery(held.id, { action, expectedVersion: forwarded.version }, { agentId: squad.managerAgentId! })
    ).rejects.toThrow('Only the authorized owner')
})

test('an owner agent that is also the manager gets one message, and an unavailable one does not silence the other', async () => {
  const { decideRecovery } = await import('./store')
  await db.update(agents).set({ status: 'terminated' }).where(eq(agents.id, coordinator.id))
  const held = await exhaust(await runningOrigin(true))
  await db.update(workStreams).set({ ownerAgentId: squad.managerAgentId }).where(eq(workStreams.id, stream.id))
  await decideRecovery(
    held.id,
    { action: 'forward', expectedVersion: held.version },
    { agentId: squad.managerAgentId! }
  )
  expect(await holdNotices(coordinator.id)).toHaveLength(0)
  expect(await holdNotices(squad.managerAgentId!)).toHaveLength(1)
})
