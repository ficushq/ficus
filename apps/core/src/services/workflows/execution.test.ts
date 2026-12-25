import {
  ensureLegacyWorkStreamFixtureSchema,
  legacyWorkStreams,
  workStreamContinuations,
} from '../../test-utils/legacy-work-stream-schema'
import { loadReviewContexts } from './review-context'
import { brief } from '@ficus/shared/test-fixtures/workflow-review'
import { getPostgresError } from '../../db/errors'
import { externalDeliveryStreamIds } from './delivery-state'
import { listPendingActions, listPendingActionsForIdentity } from '../agents/actions'
import { EMPTY_USER_ATTENTION } from '../attention/resolver'
import { evaluatePendingAction } from '../agents/pending-action-policy'
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { eq, like, inArray, sql } from 'drizzle-orm'
import {
  workflowPresetSchema,
  type WorkflowDefinition,
  createBlankWorkflow,
  workflowStepSchema,
  activeWorkflowAttempts,
  workflowReworkAttempt,
  type WorkflowStep,
} from '@ficus/shared'
import {
  db,
  agents,
  agentExtraScopes,
  agentTypes,
  modelTiers,
  squads,
  workStreams,
  worktreeCleanupJobs,
  workflowBindings,
  inbox,
  executions,
  messages as chatMessages,
  workStreamWaits,
  workStreamFlowTransitions,
  workStreamWorktrees,
  users,
  roles,
  roleAssignments,
} from '../../db'
import { Agent } from '../../entities/Agent'
import { eventEmitter } from '../../lib/infra/event-emitter'
import * as questionAnswerRouting from '../agents/question-answer-routing'
import { AGENT_NAME_POOL_SIZE, generateAgentName } from '../../lib/utils/agent-names'
import { WorkStream } from '../../entities/WorkStream'
import { Schedule } from '../../entities/Schedule'
import * as githubApi from '../github/api-client'
import * as githubConnection from '../integrations/github/resolve-connection'
import * as localMerge from './local-merge'
import { boxShapedGitExec } from '../../test-utils/git-stacking-fixture'
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTestUser, createTestRole, createTestAdmin, assignRole, cleanupTestRbac } from '../../test-utils/rbac'
import { invalidatePermissionCache } from '../rbac/permissions'
import { loadInactiveAssignedReviewers } from './reviewers'
import { validateSquadWorkflows } from './access'
import { openWait, closeOpenWaits, listOpenWaits, toWaitJson } from '../work-streams/waits'
import {
  attachFlow,
  dispatchFlow,
  ensureFlowDispatch,
  advanceFlow,
  getFlow,
  guardFlowMutation,
  isCurrentFlowMessage,
  flowAgentType,
  finishFlow,
  guardFlowWaitResolution,
  activeOutcomeBindings,
} from './execution'

const prefix = `flow-execution-${randomUUID()}`
const agentTypeId = `${prefix}-worker`
const overrideTier = `${prefix}-override`
let squadId: string
let flow: WorkflowDefinition
let send: ReturnType<typeof spyOn<Agent, 'sendMessage'>>
const actor = { type: 'legacy' } as const

beforeAll(async () => {
  flow = workflowPresetSchema.parse(
    Bun.YAML.parse(
      await Bun.file(new URL('../../../../../config/workflows/builder-reviewer.yaml', import.meta.url)).text()
    )
  ).definition
  for (const participant of Object.values(flow.participants)) participant.agentTypeId = agentTypeId
  await db.insert(agentTypes).values({
    id: agentTypeId,
    name: 'Flow worker',
    model: 'anthropic:claude-sonnet-4-5',
    systemPrompt: 'Shared role expertise and operational guidance',
    extraScopes: ['workstreams:respond'],
  })
  await db
    .insert(modelTiers)
    .values({ slug: overrideTier, label: 'Override fixture', chain: 'anthropic:claude-haiku-4-5' })
  const [squad] = await db.insert(squads).values({ name: prefix, purpose: 'Flow execution fixtures' }).returning()
  squadId = squad!.id
  // Exercise durable dispatch and inbox claims without starting a model or sandbox.
  send = spyOn(Agent.prototype, 'sendMessage').mockResolvedValue({ success: true, status: 'queued', queued: true })
})
afterAll(async () => {
  send?.mockRestore()
  if (squadId) {
    const owned = await db.select({ id: agents.id }).from(agents).where(eq(agents.squadId, squadId))
    if (owned.length)
      await db.delete(inbox).where(
        inArray(
          inbox.recipientId,
          owned.map((a) => a.id)
        )
      )
    await db.delete(workStreams).where(eq(workStreams.squadId, squadId))
    await db.delete(agents).where(eq(agents.squadId, squadId))
    await db.delete(squads).where(eq(squads.id, squadId))
  }
  await cleanupTestRbac(prefix)
  await db.delete(agentTypes).where(eq(agentTypes.id, agentTypeId))
  await db.delete(modelTiers).where(eq(modelTiers.slug, overrideTier))
})
/**
 * Pull request delivery is only reachable with a GitHub account: without one, a pull request flow
 * delivers by local merge. Tests of GitHub pull request finishing declare the account they assume.
 */
let githubAccount: { mockRestore(): void } | undefined
function assumeGitHubAccount() {
  githubAccount = spyOn(githubConnection, 'hasGitHubAssignment').mockResolvedValue(true)
}
afterEach(() => {
  githubAccount?.mockRestore()
  githubAccount = undefined
})
async function create(status: 'active' | 'queued' = 'active', definition = flow) {
  return db.transaction(async (tx) => {
    const [stream] = await tx.insert(workStreams).values({ squadId, title: prefix, status }).returning()
    const run = await attachFlow(tx, stream!, { kind: 'inline', definition })
    const callbacks: Array<() => void> = []
    await dispatchFlow(tx, stream!, run, callbacks)
    return stream!.id
  })
}
async function bindings(id: string) {
  return db.select().from(workflowBindings).where(eq(workflowBindings.workStreamId, id))
}
async function messages(id: string) {
  return db
    .select()
    .from(inbox)
    .where(like(inbox.idempotencyKey, `flow:${id}:%`))
}
async function advance(id: string, outcome: string, decisionBrief?: typeof brief) {
  const run = (await getFlow(id))!
  return advanceFlow(
    id,
    {
      expectedVersion: run.version,
      attemptId: run.state.activeAttemptId,
      action: 'complete',
      outcome,
      evidence: 'Verified result',
      ...(decisionBrief ? { decisionBrief } : {}),
    },
    randomUUID(),
    actor
  )
}

describe('lazy flow execution', () => {
  test('queued work snapshots the flow without creating any participants or messages', async () => {
    const id = await create('queued')
    expect((await getFlow(id))!.participantSnapshots.builder!.systemPrompt).toBe(
      'Shared role expertise and operational guidance'
    )
    await ensureFlowDispatch(id)
    expect(await bindings(id)).toHaveLength(0)
    expect(await messages(id)).toHaveLength(0)
    await db.update(workStreams).set({ status: 'active' }).where(eq(workStreams.id, id))
    await ensureFlowDispatch(id)
    expect(await bindings(id)).toHaveLength(1)
    expect(await messages(id)).toHaveLength(1)
    expect((await messages(id))[0]!.content).toContain('Delegation: disabled')
    expect((await messages(id))[0]!.content).toContain('Outcomes:')
  })
  test('a new worker is announced with agent.created only after the dispatch commits', async () => {
    const created: Array<{ agentId: string; squadId: string | null }> = []
    const unsubscribe = eventEmitter.on('agent.created', (data) => created.push(data))
    try {
      const callbacks: Array<() => void> = []
      const id = await db.transaction(async (tx) => {
        const [stream] = await tx.insert(workStreams).values({ squadId, title: prefix, status: 'active' }).returning()
        await dispatchFlow(tx, stream!, await attachFlow(tx, stream!, { kind: 'inline', definition: flow }), callbacks)
        // The worker is inserted, but nothing is announced while the transaction is still open.
        expect(created).toHaveLength(0)
        return stream!.id
      })
      expect(created).toHaveLength(0)
      callbacks.forEach((callback) => callback())
      const [binding] = await bindings(id)
      expect(created).toEqual([{ agentId: binding!.agentId, squadId }])

      // The same production path end to end: the next step's new worker is announced once, and a
      // later dispatch that reuses an existing binding announces nothing.
      created.length = 0
      await advance(id, 'completed')
      const reviewer = (await bindings(id)).find((row) => row.participantId === 'reviewer')!
      expect(created).toEqual([{ agentId: reviewer.agentId, squadId }])
      await ensureFlowDispatch(id)
      expect(created).toHaveLength(1)
    } finally {
      unsubscribe()
    }
  })
  test('a rolled-back dispatch never announces the worker it inserted', async () => {
    const id = await create('queued')
    await db.update(workStreams).set({ status: 'active' }).where(eq(workStreams.id, id))
    const created: string[] = []
    const unsubscribe = eventEmitter.on('agent.created', ({ agentId }) => created.push(agentId))
    // Fails after the worker and its binding are inserted, inside the same transaction.
    const failing = spyOn(questionAnswerRouting, 'lateAnswersNotice').mockRejectedValue(new Error('boom'))
    try {
      await expect(ensureFlowDispatch(id)).rejects.toThrow('boom')
      expect(created).toHaveLength(0)
      expect(await bindings(id)).toHaveLength(0)
      failing.mockRestore()
      // The retried dispatch commits and announces its worker.
      await ensureFlowDispatch(id)
      const [binding] = await bindings(id)
      expect(created).toEqual([binding!.agentId])
    } finally {
      failing.mockRestore()
      unsubscribe()
    }
  })
  test('workers get generated squad-unique names, not their participant or the stream title', async () => {
    // A squad of its own, so the name pool is not drained by the other fixtures in this file.
    const [own] = await db
      .insert(squads)
      .values({ name: `${prefix}-names`, purpose: 'Worker names' })
      .returning()
    try {
      await db.insert(agents).values({ squadId: own!.id, agentTypeId, status: 'idle', metadata: { name: 'Cedar' } })
      const title = 'Forward the client IP'
      const id = await db.transaction(async (tx) => {
        const [stream] = await tx.insert(workStreams).values({ squadId: own!.id, title, status: 'active' }).returning()
        await dispatchFlow(tx, stream!, await attachFlow(tx, stream!, { kind: 'inline', definition: flow }), [])
        return stream!.id
      })
      await advance(id, 'completed')
      const rows = await bindings(id)
      expect(rows.map((row) => row.participantId).sort()).toEqual(['builder', 'reviewer'])
      const names = await Promise.all(
        rows.map(
          async (row) =>
            ((await db.select().from(agents).where(eq(agents.id, row.agentId)))[0]!.metadata as { name: string }).name
        )
      )
      for (const name of names) {
        expect(name).toMatch(/^[A-Z][a-z]+$/)
        expect(name).not.toContain(title)
        expect(name.toLowerCase()).not.toContain('builder')
        expect(name.toLowerCase()).not.toContain('reviewer')
      }
      // Unique within the squad, like Agent.create: neither repeats the other or the existing agent.
      expect(new Set([...names, 'Cedar']).size).toBe(3)
    } finally {
      const owned = await db.select({ id: agents.id }).from(agents).where(eq(agents.squadId, own!.id))
      await db.delete(inbox).where(
        inArray(
          inbox.recipientId,
          owned.map((a) => a.id)
        )
      )
      await db.delete(workStreams).where(eq(workStreams.squadId, own!.id))
      await db.delete(agents).where(eq(agents.squadId, own!.id))
      await db.delete(squads).where(eq(squads.id, own!.id))
    }
  })
  test('a dispatched worker reuses a terminated agent name, never a live or dormant one', async () => {
    // Every pool name in the order the generator hands them out against a growing taken list.
    const pool: string[] = []
    for (let i = 0; i < AGENT_NAME_POOL_SIZE; i++) pool.push(generateAgentName(pool))
    const dormantName = pool[pool.length - 2]!
    const terminatedName = pool[pool.length - 1]!
    const [own] = await db
      .insert(squads)
      .values({ name: `${prefix}-reuse`, purpose: 'Worker name reuse' })
      .returning()
    try {
      const now = new Date()
      await db.insert(agents).values([
        ...pool
          .slice(0, -2)
          .map((name) => ({ squadId: own!.id, agentTypeId, status: 'idle' as const, metadata: { name } })),
        { squadId: own!.id, agentTypeId, status: 'dormant' as const, dormantAt: now, metadata: { name: dormantName } },
        {
          squadId: own!.id,
          agentTypeId,
          status: 'terminated' as const,
          terminatedAt: now,
          metadata: { name: terminatedName },
        },
      ])
      const id = await db.transaction(async (tx) => {
        const [stream] = await tx
          .insert(workStreams)
          .values({ squadId: own!.id, title: `${prefix}-reuse`, status: 'active' })
          .returning()
        await dispatchFlow(tx, stream!, await attachFlow(tx, stream!, { kind: 'inline', definition: flow }), [])
        return stream!.id
      })
      const [builder] = await bindings(id)
      const [worker] = await db.select().from(agents).where(eq(agents.id, builder!.agentId))
      expect((worker!.metadata as { name: string }).name).toBe(terminatedName)
    } finally {
      const owned = await db.select({ id: agents.id }).from(agents).where(eq(agents.squadId, own!.id))
      await db.delete(inbox).where(
        inArray(
          inbox.recipientId,
          owned.map((a) => a.id)
        )
      )
      await db.delete(workStreams).where(eq(workStreams.squadId, own!.id))
      await db.delete(agents).where(eq(agents.squadId, own!.id))
      await db.delete(squads).where(eq(squads.id, own!.id))
    }
  })
  test('a person who manages the flow can finish an agent step; one who does not is refused', async () => {
    const id = await create()
    const command = {
      action: 'complete',
      expectedVersion: 0,
      attemptId: 1,
      outcome: 'completed',
      evidence: 'Finished by hand',
    }
    const manager = await createTestUser({ prefix })
    const outsider = await createTestUser({ prefix })
    const manages = await createTestRole({ prefix, permissions: ['workstreams:respond', 'workstreams:revise-flow'] })
    const responds = await createTestRole({ prefix, permissions: ['workstreams:respond'] })
    await assignRole({ userId: manager.id, roleId: manages.id, scope: 'squad', squadId })
    await assignRole({ userId: outsider.id, roleId: responds.id, scope: 'squad', squadId })
    await expect(advanceFlow(id, command, randomUUID(), { type: 'user', userId: outsider.id })).rejects.toThrow(
      'management permission'
    )
    await advanceFlow(id, command, randomUUID(), { type: 'user', userId: manager.id })
    expect((await getFlow(id))!.version).toBe(1)
  })

  test('reviewer is created only on handoff; return reuses both sessions', async () => {
    const id = await create()
    const { workflowContinuations } = await import('../../db')
    const initial = await bindings(id)
    expect(initial).toHaveLength(1)
    expect(initial[0]!.participantId).toBe('builder')
    expect((await (await WorkStream.mustFind(id)).toWireJson()).assigneeAgentId).toBe(initial[0]!.agentId)
    expect(
      await db.select().from(workflowContinuations).where(eq(workflowContinuations.workStreamId, id))
    ).toHaveLength(0)
    await advance(id, 'completed')
    expect(await bindings(id)).toHaveLength(2)
    await advance(id, 'changes-requested')
    expect((await (await WorkStream.mustFind(id)).toWireJson()).assigneeAgentId).toBe(initial[0]!.agentId)
    await advance(id, 'completed')
    await advance(id, 'approved')
    expect(await bindings(id)).toHaveLength(2)
    expect(await messages(id)).toHaveLength(4)
    expect((await getFlow(id))!.state.status).toBe('completion-ready')
  })
  test('an advance that ends an agent attempt stops what that attempt left running, once per ended attempt', async () => {
    const leftovers = await import('../sandbox/leftover-processes')
    const stop = spyOn(leftovers, 'stopLeftoversForEndedAttempts').mockResolvedValue([])
    try {
      const id = await create()
      const before = (await getFlow(id))!
      const builderAttempt = before.state.activeAttemptId!
      const builder = before.attemptAgents[String(builderAttempt)]
      expect(builder).toBeDefined()
      await advance(id, 'completed')
      expect(stop).toHaveBeenCalledTimes(1)
      expect(stop).toHaveBeenCalledWith(id, squadId, [{ attemptId: builderAttempt, agentId: builder! }])
      const review = (await getFlow(id))!
      const reviewAttempt = review.state.activeAttemptId!
      await advance(id, 'changes-requested')
      expect(stop).toHaveBeenCalledTimes(2)
      expect(stop.mock.calls[1]![2]).toEqual([
        { attemptId: reviewAttempt, agentId: review.attemptAgents[String(reviewAttempt)]! },
      ])
    } finally {
      stop.mockRestore()
    }
  })
  test('fresh-per-attempt creates a new session only when the return activates', async () => {
    const definition = structuredClone(flow)
    definition.participants.builder!.session = 'fresh-per-attempt'
    const id = await create('active', definition)
    expect(await bindings(id)).toHaveLength(1)
    await advance(id, 'completed')
    expect(await bindings(id)).toHaveLength(2)
    await advance(id, 'changes-requested')
    const rows = await bindings(id)
    expect(rows).toHaveLength(3)
    expect(new Set(rows.filter((r) => r.participantId === 'builder').map((r) => r.agentId)).size).toBe(2)
  })
  test('recovery and racing retries create one binding and dispatch per attempt', async () => {
    const id = await create()
    await Promise.all([ensureFlowDispatch(id), ensureFlowDispatch(id)])
    const command = {
      expectedVersion: 0,
      attemptId: 1,
      action: 'complete',
      outcome: 'completed',
      evidence: 'One result',
    }
    const requestId = randomUUID()
    const results = await Promise.all([
      advanceFlow(id, command, requestId, actor),
      advanceFlow(id, command, requestId, actor),
    ])
    expect(results[0]).toEqual(results[1])
    expect(await bindings(id)).toHaveLength(2)
    expect(await messages(id)).toHaveLength(2)
    await expect(advanceFlow(id, command, randomUUID(), actor)).rejects.toThrow('Stale')
  })
  test('human approval steps create no agent and reject automation as approver', async () => {
    const definition = structuredClone(flow)
    definition.steps[0] = {
      id: 'build',
      kind: 'human-approval',
      approver: 'assigned-reviewers',
      instructions: 'Approve scope',
      output: 'Decision',

      outcomes: { completed: { next: 'review' } },
    }
    const id = await create('active', definition)
    expect(await bindings(id)).toHaveLength(0)
    expect(await messages(id)).toHaveLength(0)
    await expect(advance(id, 'completed')).rejects.toThrow('designated human approver')
  })
  test('unassigned human gates allow squad reviewers by default, separate from settings or wait responses', async () => {
    const reviewer = await createTestUser({ prefix })
    const manager = await createTestUser({ prefix })
    const responder = await createTestUser({ prefix })
    const outsider = await createTestUser({ prefix })
    const reviewRole = await createTestRole({ prefix, permissions: ['workstreams:review'] })
    const settingsRole = await createTestRole({ prefix, permissions: ['squads:update'] })
    const responseRole = await createTestRole({ prefix, permissions: ['workstreams:respond'] })
    await assignRole({ userId: reviewer.id, roleId: reviewRole.id, scope: 'squad', squadId })
    await assignRole({ userId: manager.id, roleId: settingsRole.id, scope: 'squad', squadId })
    await assignRole({ userId: responder.id, roleId: responseRole.id, scope: 'squad', squadId })
    const [otherSquad] = await db
      .insert(squads)
      .values({ name: `${prefix}-other`, purpose: 'Permission isolation' })
      .returning()
    try {
      await assignRole({ userId: outsider.id, roleId: reviewRole.id, scope: 'squad', squadId: otherSquad!.id })
      const definition = structuredClone(flow)
      definition.steps[0] = workflowStepSchema.parse({
        id: 'build',
        kind: 'human-approval',
        instructions: 'Approve scope',
        output: 'Decision',
        outcomes: { completed: { next: 'review' } },
      })
      expect(definition.steps[0]!.kind === 'human-approval' && definition.steps[0]!.approver).toBe('assigned-reviewers')
      const id = await create('active', definition)
      const command = {
        action: 'complete',
        expectedVersion: 0,
        attemptId: 1,
        outcome: 'completed',
        evidence: 'Scope approved',
      }
      for (const user of [manager, responder, outsider])
        await expect(advanceFlow(id, command, randomUUID(), { type: 'user', userId: user.id })).rejects.toThrow()
      await expect(advanceFlow(id, command, randomUUID(), actor)).rejects.toThrow('designated human approver')
      expect((await getFlow(id))!.version).toBe(0)
      await advanceFlow(id, command, randomUUID(), { type: 'user', userId: reviewer.id })
      expect((await getFlow(id))!.version).toBe(1)
      // Assigned gates require assignment as well as review permission.
      const requesterGate = structuredClone(definition)
      if (requesterGate.steps[0]!.kind === 'human-approval') requesterGate.steps[0]!.approver = 'assigned-reviewers'
      const empty = await create('active', requesterGate)
      await advanceFlow(empty, command, randomUUID(), { type: 'user', userId: reviewer.id })
      const restricted = await create('active', requesterGate)
      await db
        .update(workStreams)
        .set({ assignedReviewerIds: [manager.id] })
        .where(eq(workStreams.id, restricted))
      await expect(
        advanceFlow(restricted, command, randomUUID(), { type: 'user', userId: reviewer.id })
      ).rejects.toThrow('designated human approver')
      await expect(
        advanceFlow(restricted, command, randomUUID(), { type: 'user', userId: manager.id })
      ).rejects.toThrow()
      await expect(WorkStream.update(restricted, { assignedReviewerIds: [outsider.id] })).rejects.toThrow(
        'review permission'
      )
      await assignRole({ userId: responder.id, roleId: reviewRole.id, scope: 'squad', squadId })
      await WorkStream.update(restricted, { assignedReviewerIds: [reviewer.id, responder.id] })
      expect((await WorkStream.mustFind(restricted)).toJson().assignedReviewerIds).toEqual([reviewer.id, responder.id])
      await advanceFlow(restricted, command, randomUUID(), { type: 'user', userId: responder.id })
    } finally {
      await db.delete(squads).where(eq(squads.id, otherSquad!.id))
    }
  })
  test('fresh and reused sessions both receive recent results in every activation handoff', async () => {
    for (const session of ['reuse-within-stream', 'fresh-per-attempt'] as const) {
      const definition = structuredClone(flow)
      definition.participants.builder!.session = session
      const id = await create('active', definition)
      const originalAgent = (await bindings(id))[0]!.agentId
      await advance(id, 'completed')
      await advance(id, 'changes-requested')
      const returned = (await messages(id)).find((message) => message.idempotencyKey === `flow:${id}:3`)!
      expect(returned.content).toContain('Incoming results:\n\nreview (attempt 2): Verified result')
      expect(returned.content).not.toContain('build (attempt 1): Verified result')
      expect(returned.content).toContain('Expected output:')
      // Follow-graph rework has no separate direct-return obligation.
      expect(returned.content).not.toContain('Open return requests:')
      expect(returned.recipientId === originalAgent).toBe(session === 'reuse-within-stream')
    }
  })
  test('a reused session is not sent its unchanged brief again; a changed brief or a reset repeats it', async () => {
    const id = await create()
    const setBrief = (description: string) => db.update(workStreams).set({ description }).where(eq(workStreams.id, id))
    // The first assignment predates the brief text, so give the stream one before the next dispatches.
    await setBrief('BRIEF-ONE: keep config loading compatible.')
    const message = async (attemptId: number) =>
      (await messages(id)).find((entry) => entry.idempotencyKey === `flow:${id}:${attemptId}`)!.content
    const builder = (await bindings(id))[0]!.agentId
    await advance(id, 'completed') // attempt 2: the reviewer's first assignment
    expect(await message(2)).toContain('BRIEF-ONE')
    await advance(id, 'changes-requested') // attempt 3: back to the same builder session
    expect(await message(3)).toContain('BRIEF-ONE') // attempt 1 carried a different (empty) brief
    await advance(id, 'completed') // attempt 4: the same reviewer session, unchanged brief
    const repeat = await message(4)
    expect(repeat).not.toContain('BRIEF-ONE')
    expect(repeat).toContain("You already have this work stream's brief from your attempt 2 assignment")
    expect(repeat).toContain('Incoming results:')
    expect(repeat).toContain('ficus workstream advance')
    expect(repeat).not.toContain('Attach the documents your result refers to')
    await advance(id, 'changes-requested') // attempt 5: builder, unchanged since attempt 3
    expect(await message(5)).not.toContain('BRIEF-ONE')
    await setBrief('BRIEF-TWO: the manager amended the scope.')
    await advance(id, 'completed') // attempt 6: the reviewer gets the amended brief
    expect(await message(6)).toContain('BRIEF-TWO')
    const [row] = await db.select({ metadata: agents.metadata }).from(agents).where(eq(agents.id, builder))
    await db
      .update(agents)
      .set({ metadata: { ...(row!.metadata as object), sessionResetCount: 1 } })
      .where(eq(agents.id, builder))
    await advance(id, 'changes-requested') // attempt 7: builder session was reset, so the brief repeats
    expect(await message(7)).toContain('BRIEF-TWO')
    const attempts = (await getFlow(id))!.state.attempts
    expect(attempts.find((entry) => entry.id === 7)!.briefContext).toMatchObject({ sessionResets: 1 })
  })
  test('a fresh-per-attempt session always receives the full brief', async () => {
    const definition = structuredClone(flow)
    definition.participants.builder!.session = 'fresh-per-attempt'
    const id = await create('active', definition)
    await db.update(workStreams).set({ description: 'BRIEF-FRESH' }).where(eq(workStreams.id, id))
    await advance(id, 'completed')
    await advance(id, 'changes-requested')
    const returned = (await messages(id)).find((entry) => entry.idempotencyKey === `flow:${id}:3`)!
    expect(returned.content).toContain('BRIEF-FRESH')
  })
  test('bare ownership, approval, metadata, and completion writes cannot bypass flow gates', async () => {
    const id = await create()
    const [stream] = await db.select().from(workStreams).where(eq(workStreams.id, id))
    for (const mutation of [
      { status: 'done' },
      { assigneeAgentId: randomUUID() },
      { agentIds: [] },
      { completionMode: 'deliverable' },
      { metadata: { completion: { mode: 'deliverable' } } },
    ])
      // Each refusal names the flow command that replaces the pre-flow verb.
      await expect(db.transaction((tx) => guardFlowMutation(tx, stream!, mutation))).rejects.toThrow(
        'ficus workstream advance'
      )
    await expect(db.transaction((tx) => guardFlowMutation(tx, stream!, {}, true))).rejects.toThrow(
      'ficus workstream advance'
    )
    await advance(id, 'completed')
    await advance(id, 'approved')
    const ready = await getFlow(id)
    await expect(db.transaction((tx) => guardFlowMutation(tx, stream!, { status: 'done' }))).rejects.toThrow(
      `Use flow completion to evaluate the configured delivery policy: ficus workstream finish ${id} --version ${ready!.version}`
    )
  })
  test('superseded and parked handoff messages cannot wake a participant', async () => {
    const id = await create()
    const [first] = await messages(id)
    expect(await isCurrentFlowMessage(first!)).toBe(true)
    await advance(id, 'completed')
    expect(await isCurrentFlowMessage(first!)).toBe(false)
    await db.update(workStreams).set({ status: 'queued' }).where(eq(workStreams.id, id))
    for (const message of await messages(id)) expect(await isCurrentFlowMessage(message)).toBe(false)
  })
  test('participant expertise is pinned while live disable still revokes execution', async () => {
    const id = await create()
    const [binding] = await bindings(id)
    await db.update(agentTypes).set({ systemPrompt: 'Changed catalog prompt' }).where(eq(agentTypes.id, agentTypeId))
    try {
      expect((await flowAgentType(binding!.agentId))!.systemPrompt).toBe(
        'Shared role expertise and operational guidance'
      )
      await db.update(agentTypes).set({ disabled: true }).where(eq(agentTypes.id, agentTypeId))
      await expect(flowAgentType(binding!.agentId)).rejects.toThrow('disabled')
    } finally {
      await db
        .update(agentTypes)
        .set({ systemPrompt: 'Shared role expertise and operational guidance', disabled: false })
        .where(eq(agentTypes.id, agentTypeId))
    }
  })
})

describe('flow lifecycle and authority', () => {
  test('preserves the completion-ready primary across terminal serialization and discards it on reopen', async () => {
    const definition = createBlankWorkflow()
    definition.participants.worker!.agentTypeId = agentTypeId
    const id = await create('active', definition)
    const [binding] = await bindings(id)
    const { loadWorkStreamWireActors } = await import('./current-routing-store')
    const wire = async () => (await loadWorkStreamWireActors(db, [id])).get(id)
    await advance(id, 'completed')
    expect(await wire()).toMatchObject({
      assigneeAgentId: binding!.agentId,
      routing: { delivery: { agentId: binding!.agentId } },
    })
    await finishFlow(id, 1, actor)
    expect(await wire()).toMatchObject({ assigneeAgentId: binding!.agentId, routing: { attempts: [], delivery: null } })
    await (await WorkStream.mustFind(id)).reopen()
    expect((await wire())?.assigneeAgentId).not.toBe(binding!.agentId)
  })

  test('squad setup and queued creation use the default without spawning a roster', async () => {
    const metadata = {
      workflow: { kind: 'inline' as const, definition: flow },
      workflowSetup: { guidance: 'Use the default for ordinary work.', choices: [] },
    }
    const before = await db.select({ id: agents.id }).from(agents).where(eq(agents.squadId, squadId))
    await validateSquadWorkflows(metadata, squadId)
    await db.update(squads).set({ metadata, maxConcurrentWorkStreams: 0 }).where(eq(squads.id, squadId))
    try {
      const stream = await WorkStream.create({ squadId, title: 'Default flow while capacity is full' })
      expect(stream.status).toBe('queued')
      expect((await getFlow(stream.id))!.state.definition).toEqual(flow)
      expect(await bindings(stream.id)).toHaveLength(0)
      expect(await messages(stream.id)).toHaveLength(0)
      expect(await db.select({ id: agents.id }).from(agents).where(eq(agents.squadId, squadId))).toEqual(before)
      await expect(advance(stream.id, 'completed')).rejects.toThrow('waiting for capacity')
    } finally {
      await db.update(squads).set({ metadata: {}, maxConcurrentWorkStreams: null }).where(eq(squads.id, squadId))
    }
  })
  test('human approval cannot be bypassed by generic unblock and resumes only for the designated user', async () => {
    const user = await createTestUser({ prefix })
    const role = await createTestRole({ prefix, permissions: ['workstreams:review'] })
    await assignRole({ userId: user.id, roleId: role.id, scope: 'squad', squadId })
    const definition = structuredClone(flow)
    definition.steps[0] = {
      id: 'build',
      kind: 'human-approval',
      approver: 'assigned-reviewers',
      instructions: 'Approve scope',
      output: 'Decision',

      outcomes: { completed: { next: 'review' } },
    }
    const id = await create('active', definition)
    await db
      .update(workStreams)
      .set({ assignedReviewerIds: [user.id] })
      .where(eq(workStreams.id, id))
    expect(toWaitJson((await listOpenWaits(db, id))[0]!).resolutionHandler).toBe('workflow')
    await expect(db.transaction((tx) => guardFlowWaitResolution(tx, id))).rejects.toThrow('workflow decision')
    await expect((await WorkStream.mustFind(id)).unblock()).rejects.toThrow('workflow decision')
    // Approving forward needs no notes; the closed gate records none.
    await advanceFlow(
      id,
      { action: 'complete', expectedVersion: 0, attemptId: 1, outcome: 'completed', evidence: '' },
      randomUUID(),
      { type: 'user', userId: user.id }
    )
    const [gateWait] = await db.select().from(workStreamWaits).where(eq(workStreamWaits.workStreamId, id))
    expect(gateWait).toMatchObject({ resolution: 'approved', resolutionNote: null })
    const [reviewer] = await bindings(id)
    expect(await bindings(id)).toHaveLength(1)
    const run = (await getFlow(id))!
    expect(run.state.activeAttemptId).toBe(2)
    expect(run.state.attempts[0]!.evidence).toBeUndefined()
    // Agent results still need evidence.
    await expect(
      advanceFlow(
        id,
        { action: 'complete', expectedVersion: run.version, attemptId: 2, outcome: 'approved', evidence: ' ' },
        randomUUID(),
        { type: 'agent', agentId: reviewer!.agentId, squadId }
      )
    ).rejects.toThrow('Evidence is required')
  })
  test('only the active worker can submit an outcome and adaptive workers cannot weaken required participant settings', async () => {
    const definition = structuredClone(flow)
    definition.routing.mode = 'adaptive'
    const id = await create('active', definition)
    const [builder] = await bindings(id)
    const worker = { type: 'agent' as const, agentId: builder!.agentId, squadId }
    await expect(
      advanceFlow(
        id,
        {
          action: 'revise',
          expectedVersion: 0,
          attemptId: 1,
          active: 'keep',
          reason: 'Use cheaper required reviewer',
          operations: [
            {
              op: 'put-participant',
              id: 'reviewer',
              participant: { ...definition.participants.reviewer!, tier: overrideTier },
            },
          ],
        },
        randomUUID(),
        worker
      )
    ).rejects.toThrow('management permission')
    expect((await getFlow(id))!.version).toBe(0)
    await advanceFlow(
      id,
      { action: 'complete', expectedVersion: 0, attemptId: 1, outcome: 'completed', evidence: 'Built' },
      randomUUID(),
      worker
    )
    await expect(
      advanceFlow(
        id,
        { action: 'complete', expectedVersion: 1, attemptId: 2, outcome: 'approved', evidence: 'Self approval' },
        randomUUID(),
        worker
      )
    ).rejects.toThrow('active participant')
  })
  test.each(['maxStepAttempts', 'maxParallelAttempts'] as const)(
    'adaptive workers cannot remove an explicit %s cap',
    async (key) => {
      const definition = structuredClone(flow)
      definition.routing.mode = 'adaptive'
      definition.limits[key] = 8
      const id = await create('active', definition)
      const [builder] = await bindings(id)
      const limits = { ...definition.limits }
      delete limits[key]
      await expect(
        advanceFlow(
          id,
          {
            action: 'revise',
            expectedVersion: 0,
            attemptId: 1,
            active: 'keep',
            reason: 'Remove explicit cap',
            operations: [{ op: 'set-limits', limits }],
          },
          randomUUID(),
          { type: 'agent', agentId: builder!.agentId, squadId }
        )
      ).rejects.toThrow('management permission')
      expect((await getFlow(id))!.version).toBe(0)
      expect((await getFlow(id))!.state.definition.limits[key]).toBe(8)
    }
  )
  test('kept attempts retain their agent snapshot, but future rework uses the revised participant', async () => {
    const id = await create()
    const [builder] = await bindings(id)
    const model = 'anthropic:claude-haiku-4-5'
    await advanceFlow(
      id,
      {
        action: 'revise',
        expectedVersion: 0,
        attemptId: 1,
        active: 'keep',
        reason: 'Change future model',
        operations: [
          { op: 'put-participant', id: 'builder', participant: { ...flow.participants.builder!, tier: overrideTier } },
        ],
      },
      randomUUID(),
      actor
    )
    expect((await flowAgentType(builder!.agentId))!.model).toBe('anthropic:claude-sonnet-4-5')
    expect(await bindings(id)).toHaveLength(1)
    await advance(id, 'completed')
    await advance(id, 'changes-requested')
    const current = (await (await WorkStream.mustFind(id)).toWireJson()).assigneeAgentId!
    expect(current).not.toBe(builder!.agentId)
    expect((await flowAgentType(current))!.model).toBe(model)
  })
  test('tracked delegation waits for the result and returns to the same requesting session', async () => {
    const definition = structuredClone(flow)
    definition.routing.delegation = 'allowed'
    definition.limits.maxDelegations = 3
    const id = await create('active', definition)
    const [builder] = await bindings(id)
    await advanceFlow(
      id,
      {
        action: 'delegate',
        expectedVersion: 0,
        attemptId: 1,
        participant: { agentTypeId: agentTypeId, session: 'reuse-within-stream' },
        task: 'Assess accessibility',
      },
      randomUUID(),
      actor
    )
    expect(await bindings(id)).toHaveLength(2)
    await advance(id, 'completed')
    expect((await (await WorkStream.mustFind(id)).toWireJson()).assigneeAgentId).toBe(builder!.agentId)
    expect((await getFlow(id))!.state.returns[0]!.status).toBe('open')
    await advance(id, 'completed')
    expect((await getFlow(id))!.state.returns[0]!.status).toBe('resolved')
    expect(await bindings(id)).toHaveLength(3)
  })
  test('delivery enforces gates, marks done through the entity, and reopening starts a fresh session', async () => {
    const definition = structuredClone(flow)
    definition.completion.mode = 'deliverable'
    const id = await create('active', definition)
    const first = (await bindings(id))[0]!.agentId
    await expect(finishFlow(id, 0, actor)).rejects.toThrow('not ready')
    await advance(id, 'completed')
    await advance(id, 'approved')
    // No sandbox was provisioned by this fixture; retain durable teardown intent without running a driver.
    const stop = spyOn(Agent.prototype, 'tryTerminate').mockResolvedValue(undefined)
    try {
      const completed = await finishFlow(id, 2, actor)
      expect(completed.status).toBe('done')
      const stream = await WorkStream.mustFind(id)
      await stream.reopen()
      await ensureFlowDispatch(id)
      const reopened = (await getFlow(id))!
      expect(reopened.state.status).toBe('running')
      expect(reopened.state.attempts).toHaveLength(3)
      expect(reopened.state.completedStepIds).toEqual([])
      expect((await (await WorkStream.mustFind(id)).toWireJson()).assigneeAgentId).not.toBe(first)
    } finally {
      stop.mockRestore()
    }
  })
  test('canceling settles the running attempt in the cancel transaction, and reopening starts cleanly from it', async () => {
    const id = await create()
    await advance(id, 'completed')
    const before = (await getFlow(id))!
    expect(before.state.activeAttemptId).toBe(2)
    const [assignment] = (await messages(id)).filter((message) => message.recipientId === before.attemptAgents['2'])
    expect(await isCurrentFlowMessage(assignment!)).toBe(true)
    const stop = spyOn(Agent.prototype, 'tryTerminate').mockResolvedValue(undefined)
    try {
      const stream = await WorkStream.mustFind(id)
      await stream.cancel()
      expect(stream.status).toBe('canceled')
      const canceled = (await getFlow(id))!
      expect(canceled.state.attempts.map((attempt) => [attempt.stepId, attempt.status])).toEqual([
        ['build', 'completed'],
        ['review', 'canceled'],
      ])
      expect(activeWorkflowAttempts(canceled.state)).toEqual([])
      expect(canceled.state.activeAttemptId).toBeNull()
      expect(canceled.state.pendingStarts).toEqual([])
      expect(canceled.state.version).toBe(before.version + 1)
      expect(canceled.version).toBe(canceled.state.version)
      expect(await isCurrentFlowMessage(assignment!)).toBe(false)
      // A repeated cancel is a no-op on the settled flow.
      await (await WorkStream.mustFind(id)).cancel()
      expect((await getFlow(id))!.version).toBe(canceled.version)

      await (await WorkStream.mustFind(id)).reopen()
      await ensureFlowDispatch(id)
      const reopened = (await getFlow(id))!
      expect(reopened.state.status).toBe('running')
      expect(reopened.state.attempts.map((attempt) => [attempt.stepId, attempt.status])).toEqual([
        ['build', 'completed'],
        ['review', 'canceled'],
        ['build', 'running'],
      ])
      expect(reopened.state.activeAttemptId).toBe(3)
      expect(reopened.state.attempts[2]!.freshSession).toBe(true)
      expect(reopened.state.version).toBe(canceled.version + 1)
      expect(reopened.attemptAgents['3']).toBeDefined()
      expect(reopened.attemptAgents['3']).not.toBe(before.attemptAgents['1'])
      expect((await (await WorkStream.mustFind(id)).toWireJson()).assigneeAgentId).toBe(reopened.attemptAgents['3']!)
    } finally {
      stop.mockRestore()
    }
  })
})

test('saved schedule definitions create only the active participant when triggered', async () => {
  const schedule = await Schedule.create({
    scopeType: 'squad',
    scopeId: squadId,
    name: `${prefix}-schedule`,
    schedule: { interval: '1h' },
    action: {
      type: 'create_work_stream',
      title: `${prefix}-scheduled`,
      workflow: { kind: 'inline', definition: flow },
    },
  })
  const before = await db.select({ id: agents.id }).from(agents).where(eq(agents.squadId, squadId))
  try {
    expect(await db.select({ id: agents.id }).from(agents).where(eq(agents.squadId, squadId))).toEqual(before)
    await schedule.trigger()
    const [stream] = await db
      .select()
      .from(workStreams)
      .where(eq(workStreams.title, `${prefix}-scheduled`))
    expect(stream).toBeDefined()
    expect(await bindings(stream!.id)).toHaveLength(1)
    expect((await getFlow(stream!.id))!.state.definition).toEqual(flow)
  } finally {
    await Schedule.delete(schedule.id)
  }
})
test('PR and direct-merge delivery require independently fetched merge evidence', async () => {
  const api = spyOn(githubApi, 'githubApiGet')
  const stop = spyOn(Agent.prototype, 'tryTerminate').mockResolvedValue(undefined)
  try {
    for (const mode of ['reviewed-merge', 'auto-merge', 'direct-merge'] as const) {
      for (const canonical of [false, true]) {
        const definition = structuredClone(flow)
        definition.completion.mode = mode
        const id = await create('active', definition)
        const [assignment] = await messages(id)
        expect(assignment!.content).not.toContain('Delivery policy:')
        expect(assignment!.content).toContain(`ficus workstream advance ${(await WorkStream.mustFind(id)).number}`)
        await advance(id, 'completed')
        await advance(id, 'approved')
        await db
          .update(workStreams)
          .set({
            metadata: {
              completion: { mode },
              ...(canonical
                ? { codeHost: { integration: 'github', repository: 'example/repo', changeRequest: { number: 42 } } }
                : { github: { repo: 'example/repo', pr: { number: 42 } } }),
              git: { branch: 'feature', baseBranch: 'main', commit: 'a'.repeat(40) },
            },
          })
          .where(eq(workStreams.id, id))
        api.mockResolvedValue(
          mode === 'direct-merge'
            ? { status: 'ahead' }
            : { merged: false, base: { ref: 'main' }, head: { ref: 'feature' } }
        )
        await expect(finishFlow(id, 2, actor)).rejects.toThrow(
          mode === 'direct-merge' ? 'included in the base' : 'must be merged'
        )
        expect((await WorkStream.mustFind(id)).status).toBe('active')
        api.mockResolvedValue(
          mode === 'direct-merge'
            ? { status: 'behind' }
            : { merged: true, base: { ref: 'main' }, head: { ref: 'feature', sha: 'a'.repeat(40) } }
        )
        expect((await finishFlow(id, 2, actor)).status).toBe('done')
        const [cleanup] = await db.select().from(worktreeCleanupJobs).where(eq(worktreeCleanupJobs.workStreamId, id))
        expect(cleanup).toHaveProperty('deliveredHead', 'a'.repeat(40))
      }
    }
    expect(api.mock.calls.map((call) => call[0])).toContain('/repos/example/repo/pulls/42')
    expect(api.mock.calls.map((call) => call[0])).toContain(`/repos/example/repo/compare/main...${'a'.repeat(40)}`)
  } finally {
    api.mockRestore()
    stop.mockRestore()
  }
})
test('every designated delivery pull request must be merged before the flow finishes', async () => {
  const api = spyOn(githubApi, 'githubApiGet')
  const stop = spyOn(Agent.prototype, 'tryTerminate').mockResolvedValue(undefined)
  try {
    const definition = structuredClone(flow)
    definition.completion.mode = 'reviewed-merge'
    const id = await create('active', definition)
    await advance(id, 'completed')
    await advance(id, 'approved')
    const tracked = {
      integration: 'github',
      repository: 'example/docs',
      kind: 'pull_request' as const,
      number: 7,
      delivery: true as const,
    }
    await db
      .update(workStreams)
      .set({
        metadata: {
          codeHost: { integration: 'github', repository: 'example/repo', changeRequest: { number: 42 } },
          tracked: [tracked],
          git: { branch: 'feature', baseBranch: 'main' },
        },
      })
      .where(eq(workStreams.id, id))
    const primary = { merged: true, base: { ref: 'main' }, head: { ref: 'feature', sha: 'a'.repeat(40) } }
    const additional = (merged: boolean) => ({
      merged,
      base: { ref: 'main' },
      head: { ref: 'docs', sha: 'b'.repeat(40) },
    })
    api.mockImplementation(((path: string) =>
      Promise.resolve(path.includes('example/docs') ? additional(false) : primary)) as any)
    await expect(finishFlow(id, 2, actor)).rejects.toThrow(
      'Delivery pull request example/docs#7 must be merged before completion'
    )
    expect((await WorkStream.mustFind(id)).status).toBe('active')
    api.mockImplementation(((path: string) =>
      Promise.resolve(path.includes('example/docs') ? additional(true) : primary)) as any)
    expect((await finishFlow(id, 2, actor)).status).toBe('done')
    const metadata = (await WorkStream.mustFind(id)).metadata as any
    // JSONB does not preserve key order, so assert the map, not its ordering.
    expect(
      Object.fromEntries(
        Object.entries(metadata.delivery.pullRequests).map(([key, value]: [string, any]) => [key, value.state])
      )
    ).toEqual({
      'github:example/repo:pull_request:42': 'merged',
      'github:example/docs:pull_request:7': 'merged',
    })
    const [cleanup] = await db.select().from(worktreeCleanupJobs).where(eq(worktreeCleanupJobs.workStreamId, id))
    expect(cleanup).toHaveProperty('deliveredHead', 'a'.repeat(40))
  } finally {
    api.mockRestore()
    stop.mockRestore()
  }
})

describe('a delivery pull request pushed under another branch name', () => {
  let root: string
  let repo: string
  let base: string
  const run = async (args: string[]) => {
    const child = Bun.spawn(args, {
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    })
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (code !== 0) throw new Error(err)
    return out
  }
  const git = (...args: string[]) =>
    run(['git', '-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args]).then((out) =>
      out.trim()
    )
  async function commit(file: string) {
    await writeFile(join(repo, file), `${file}\n`)
    await git('add', file)
    await git('commit', '-qm', file)
    return git('rev-parse', 'HEAD')
  }
  const primaryKey = 'github:example/repo:pull_request:42'
  const pull = (headSha: string, merged = true) => ({
    merged,
    state: merged ? 'closed' : 'open',
    base: { ref: 'main' },
    head: { ref: 'fix-renamed-docs', sha: headSha },
  })
  async function completionReady(webhookState?: 'open') {
    const definition = structuredClone(flow)
    definition.completion.mode = 'reviewed-merge'
    const id = await create('active', definition)
    await advance(id, 'completed')
    await advance(id, 'approved')
    await db
      .update(workStreams)
      .set({
        metadata: {
          codeHost: { integration: 'github', repository: 'example/repo', changeRequest: { number: 42 } },
          git: { branch: 'work/s', baseBranch: 'main', repository: repo, baseCommit: base },
          // What a webhook-derived observation left behind before the merge event was missed.
          ...(webhookState
            ? { delivery: { pullRequests: { [primaryKey]: { state: webhookState, at: '2026-12-03T20:00:00.000Z' } } } }
            : {}),
        },
      })
      .where(eq(workStreams.id, id))
    return id
  }
  let repositoryExec: { mockRestore(): void }
  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'ficus-finish-renamed-')))
    repo = join(root, 'repo')
    await mkdir(repo)
    await run(['git', 'init', '-q', '-b', 'main', repo])
    base = await commit('README')
    await git('checkout', '-q', '-b', 'work/s')
    repositoryExec = spyOn(localMerge, 'squadRepositoryExec').mockResolvedValue({
      workspace: root,
      exec: (args) => run(args),
    })
  })
  afterAll(async () => {
    repositoryExec.mockRestore()
    await rm(root, { recursive: true, force: true })
  })

  test("each agent result records the branch head it was submitted at, so a review's approval names its commit", async () => {
    const id = await create('active')
    await db
      .update(workStreams)
      .set({ metadata: { git: { branch: 'work/s', baseBranch: 'main', repository: repo, baseCommit: base } } })
      .where(eq(workStreams.id, id))
    const agentAdvance = async (outcome: string) => {
      const run = (await getFlow(id))!
      const attemptId = run.state.activeAttemptId!
      return advanceFlow(
        id,
        { expectedVersion: run.version, attemptId, action: 'complete', outcome, evidence: 'Verified result' },
        randomUUID(),
        { type: 'agent', agentId: run.attemptAgents[String(attemptId)]!, squadId }
      )
    }
    const built = await commit('built')
    await agentAdvance('completed')
    // A new commit lands after the build result, before the review approves it.
    const fixed = await commit('fixed')
    await agentAdvance('approved')
    const attempts = (await getFlow(id))!.state.attempts
    expect(attempts.map((attempt) => [attempt.stepId, attempt.status, attempt.headCommit])).toEqual([
      ['build', 'completed', built],
      ['review', 'completed', fixed],
    ])
  })

  test('a replayed or stale completion is answered without reading the branch head', async () => {
    const id = await create('active')
    await db
      .update(workStreams)
      .set({ metadata: { git: { branch: 'work/s', baseBranch: 'main', repository: repo, baseCommit: base } } })
      .where(eq(workStreams.id, id))
    const run = (await getFlow(id))!
    const agent = { type: 'agent' as const, agentId: run.attemptAgents['1']!, squadId }
    const command = {
      expectedVersion: run.version,
      attemptId: 1,
      action: 'complete',
      outcome: 'completed',
      evidence: 'Verified result',
    }
    const reads = () => (localMerge.squadRepositoryExec as unknown as { mock: { calls: unknown[] } }).mock.calls.length
    const requestId = randomUUID()
    let before = reads()
    await advanceFlow(id, command, requestId, agent)
    expect(reads()).toBeGreaterThan(before)
    before = reads()
    await advanceFlow(id, command, requestId, agent)
    await expect(advanceFlow(id, command, randomUUID(), agent)).rejects.toThrow()
    expect(reads()).toBe(before)
  })

  test('a result submitted by a person, or for a stream without a branch, records no head', async () => {
    const id = await create('active')
    await db
      .update(workStreams)
      .set({ metadata: { git: { branch: 'work/s', repository: repo } } })
      .where(eq(workStreams.id, id))
    await advance(id, 'completed')
    expect((await getFlow(id))!.state.attempts[0]!.headCommit).toBeUndefined()
    const bare = await create('active')
    const run = (await getFlow(bare))!
    await advanceFlow(
      bare,
      { expectedVersion: run.version, attemptId: 1, action: 'complete', outcome: 'completed', evidence: 'Done' },
      randomUUID(),
      { type: 'agent', agentId: run.attemptAgents['1']!, squadId }
    )
    expect((await getFlow(bare))!.state.attempts[0]!.headCommit).toBeUndefined()
  })

  test("an agent result records its stream's head through the ownership receipt and a runtime that returns stderr with stdout", async () => {
    const id = await create('active')
    // As setup leaves a real stream: the receipt names the repository; the editable metadata is stale.
    await db
      .update(workStreams)
      .set({ metadata: { git: { branch: 'work/elsewhere', repository: `${root}/elsewhere` } } })
      .where(eq(workStreams.id, id))
    await db.insert(workStreamWorktrees).values({
      workStreamId: id,
      squadId,
      ownership: {
        workspace: root,
        repository: repo,
        commonDirectory: `${repo}/.git`,
        gitDirectory: `${repo}/.git`,
        worktree: repo,
        directoryIdentity: '1:1',
        branch: 'work/s',
        baseBranch: 'main',
      },
    })
    // The vm and k8s runtimes return what git prints on stderr with its stdout.
    const runtime = localMerge.squadRepositoryExec as unknown as {
      mockResolvedValueOnce(value: Awaited<ReturnType<typeof localMerge.squadRepositoryExec>>): void
    }
    runtime.mockResolvedValueOnce({ workspace: root, exec: boxShapedGitExec })
    const head = await commit('through-the-box')
    const run = (await getFlow(id))!
    await advanceFlow(
      id,
      { expectedVersion: run.version, attemptId: 1, action: 'complete', outcome: 'completed', evidence: 'Done' },
      randomUUID(),
      { type: 'agent', agentId: run.attemptAgents['1']!, squadId }
    )
    expect((await getFlow(id))!.state.attempts[0]!.headCommit).toBe(head)
  })

  test('an agent result recorded without a head logs a warning that says why, and expected skips do not', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const id = await create('active')
      await db
        .update(workStreams)
        .set({ metadata: { git: { branch: 'work/gone', repository: repo } } })
        .where(eq(workStreams.id, id))
      const run = (await getFlow(id))!
      const agent = { type: 'agent' as const, agentId: run.attemptAgents['1']!, squadId }
      const command = {
        expectedVersion: run.version,
        attemptId: 1,
        action: 'complete',
        outcome: 'completed',
        evidence: 'Done',
      }
      const requestId = randomUUID()
      await advanceFlow(id, command, requestId, agent)
      expect((await getFlow(id))!.state.attempts[0]!.headCommit).toBeUndefined()
      // A retry of the same request is answered from its receipt, also without a head, and that is
      // expected: it is not warned about.
      await advanceFlow(id, command, requestId, agent)
      // So is a stale version, which is refused before anything is recorded.
      await advanceFlow(id, command, randomUUID(), agent).catch(() => undefined)
      const warnings = warn.mock.calls.map((call) => call.join(' ')).filter((line) => line.includes(id))
      expect(warnings).toEqual([
        expect.stringContaining(
          `Recording no head for attempt 1 of work stream ${id} (agent ${agent.agentId}): git printed no commit for branch work/gone in ${repo}`
        ),
      ])
      // A stream with no repository has no head to record, and is not warned about either.
      const plain = await create('active')
      const plainRun = (await getFlow(plain))!
      await advanceFlow(plain, { ...command, expectedVersion: plainRun.version }, randomUUID(), {
        ...agent,
        agentId: plainRun.attemptAgents['1']!,
      })
      expect(warn.mock.calls.map((call) => call.join(' ')).filter((line) => line.includes(plain))).toEqual([])
      // A person's result is not an agent's submission, so nothing is skipped and nothing is logged.
      const person = await create('active')
      warn.mockClear()
      await advance(person, 'completed')
      expect(warn.mock.calls.map((call) => call.join(' ')).filter((line) => line.includes(person))).toEqual([])
    } finally {
      warn.mockRestore()
    }
  })

  test('finishes when the pull request head is the stream branch head, and records the commit match', async () => {
    const head = await commit('feature')
    const api = spyOn(githubApi, 'githubApiGet').mockResolvedValue(pull(head))
    const stop = spyOn(Agent.prototype, 'tryTerminate').mockResolvedValue(undefined)
    try {
      const id = await completionReady()
      expect((await finishFlow(id, 2, actor)).status).toBe('done')
      const metadata = (await WorkStream.mustFind(id)).metadata as any
      expect(metadata.delivery.pullRequests[primaryKey]).toMatchObject({
        state: 'merged',
        headSha: head,
        matchedBy: 'commit',
        headBranch: 'fix-renamed-docs',
      })
      const [cleanup] = await db.select().from(worktreeCleanupJobs).where(eq(worktreeCleanupJobs.workStreamId, id))
      expect(cleanup).toHaveProperty('deliveredHead', head)
    } finally {
      api.mockRestore()
      stop.mockRestore()
    }
  })

  test("refuses a pull request under another name that does not carry the stream's commits", async () => {
    await git('checkout', '-q', '-b', 'unrelated', base)
    const unrelated = await commit('unrelated')
    await git('checkout', '-q', 'work/s')
    const api = spyOn(githubApi, 'githubApiGet').mockResolvedValue(pull(unrelated))
    try {
      const id = await completionReady()
      await expect(finishFlow(id, 2, actor)).rejects.toThrow(
        "Change request does not match this work stream branch: The pull request's head branch 'fix-renamed-docs' is not this stream's branch 'work/s'"
      )
      const stream = await WorkStream.mustFind(id)
      expect(stream.status).toBe('active')
      expect((stream.metadata as any).delivery.pullRequests[primaryKey].matchedBy).toBeUndefined()
      // A base mismatch is never rescued by a commit match.
      api.mockResolvedValue({ ...pull(await git('rev-parse', 'work/s')), base: { ref: 'release' } })
      await expect(finishFlow(id, 2, actor)).rejects.toThrow(/^Change request does not match this work stream branch$/)
    } finally {
      api.mockRestore()
    }
  })

  test('a stale open state from missed webhooks is refreshed to merged from the code host', async () => {
    const head = await git('rev-parse', 'work/s')
    const api = spyOn(githubApi, 'githubApiGet').mockResolvedValue(pull(head, false))
    const stop = spyOn(Agent.prototype, 'tryTerminate').mockResolvedValue(undefined)
    try {
      const id = await completionReady('open')
      // Still open on the code host: finish refuses and the state stays open, now verified live.
      await expect(finishFlow(id, 2, actor)).rejects.toThrow('must be merged before completion')
      expect(((await WorkStream.mustFind(id)).metadata as any).delivery.pullRequests[primaryKey]).toMatchObject({
        state: 'open',
        headSha: head,
      })
      // Merged on the code host while the merge webhook never arrived.
      api.mockResolvedValue(pull(head))
      const { listTrackedResources } = await import('../work-streams/tracked-resources')
      expect((await finishFlow(id, 2, actor)).status).toBe('done')
      expect((await listTrackedResources(id)).delivery).toMatchObject({
        complete: true,
        pullRequests: [expect.objectContaining({ key: primaryKey, state: 'merged', matchedBy: 'commit' })],
      })
    } finally {
      api.mockRestore()
      stop.mockRestore()
    }
  })

  test('a refusal for another reason still records the live merged state', async () => {
    await git('checkout', '-q', 'unrelated')
    const unrelated = await git('rev-parse', 'HEAD')
    await git('checkout', '-q', 'work/s')
    const api = spyOn(githubApi, 'githubApiGet').mockResolvedValue(pull(unrelated))
    try {
      const id = await completionReady('open')
      await expect(finishFlow(id, 2, actor)).rejects.toThrow('Change request does not match this work stream branch')
      expect(((await WorkStream.mustFind(id)).metadata as any).delivery.pullRequests[primaryKey]).toMatchObject({
        state: 'merged',
        headSha: unrelated,
      })
    } finally {
      api.mockRestore()
    }
  })
})

test('review-approval completion requires a human even after every agent gate has passed', async () => {
  const definition = structuredClone(flow)
  definition.completion.mode = 'review-approval'
  const id = await create('active', definition)
  await advance(id, 'completed')
  await advance(id, 'approved')
  await expect(finishFlow(id, 2, actor)).rejects.toThrow('human must approve')
  await ensureFlowDispatch(id)
  const deliveryWaits = await listOpenWaits(db, id)
  expect(deliveryWaits).toHaveLength(1)
  expect(deliveryWaits[0]!.resolutionHandler).toBe('workflow')
  const deliveryAction = (await listPendingActions()).find(
    (a) => 'workStreamId' in a.data && a.data.workStreamId === id
  )
  expect(deliveryAction).toBeDefined()
  // Clients present the final delivery approval as a review, not as a blocker.
  expect((deliveryAction!.data as import('@ficus/shared').WorkStreamActionData).deliveryApproval).toBe(true)
  await expect(guardFlowWaitResolution(db as any, id, deliveryWaits[0]!.id)).rejects.toThrow('workflow decision')
  const user = await createTestUser({ prefix })
  const role = await createTestRole({ prefix, permissions: ['workstreams:respond'] })
  await assignRole({ userId: user.id, roleId: role.id, scope: 'squad', squadId })
  const stop = spyOn(Agent.prototype, 'tryTerminate').mockResolvedValue(undefined)
  try {
    const blocker = await openWait(db, {
      workStreamId: id,
      type: 'manual',
      scope: 'stream',
      message: 'Additional operator input',
    })
    await expect(finishFlow(id, 2, { type: 'user', userId: user.id })).rejects.toThrow('wait')
    expect(await listOpenWaits(db, id)).toHaveLength(2)
    await closeOpenWaits(db, { waitId: blocker.wait.id }, 'cleared')
    expect((await finishFlow(id, 2, { type: 'user', userId: user.id })).status).toBe('done')
    expect(await listOpenWaits(db, id)).toHaveLength(0)
  } finally {
    stop.mockRestore()
  }
})

test('completion stays ready with a clear conflict while another blocking wait is open', async () => {
  const definition = structuredClone(flow)
  definition.completion.mode = 'deliverable'
  const id = await create('active', definition)
  await advance(id, 'completed')
  await advance(id, 'approved')
  const { wait } = await openWait(db, { workStreamId: id, type: 'manual', message: 'Wait for the requested input' })
  try {
    await expect(finishFlow(id, 2, actor)).rejects.toMatchObject({ status: 409 })
    expect((await getFlow(id))!.state.status).toBe('completion-ready')
    expect((await WorkStream.mustFind(id)).status).toBe('active')
  } finally {
    await closeOpenWaits(db, { waitId: wait.id }, 'cleared')
  }
})

test('a flow manager can retire a disputed import only by explicitly replacing its exact attempt', async () => {
  const { legacyContinuationOwnerWaitRef } = await import('../../db/work-stream-continuation-import-plan')
  const { workflowContinuationImportHolds, workflowContinuations } = await import('../../db')
  const id = await create('active')
  const admin = await createTestAdmin({ prefix })
  const owner = { type: 'user', userId: admin.id } as const
  const initial = await getFlow(id)
  const oldAgent = initial!.attemptAgents['1']!
  const referenceId = legacyContinuationOwnerWaitRef(id, null)
  const snapshot = { generation: 6, transportAttemptCount: 3, clientId: 'retained-original-receipt' }
  await db
    .insert(workflowContinuationImportHolds)
    .values({ workStreamId: id, reason: 'unbound-execution', blockedTargetKeys: null, snapshot })
  const { wait } = await openWait(db, {
    workStreamId: id,
    type: 'manual',
    actor: 'owner',
    resolutionHandler: 'workflow',
    message: 'Inspect the retained legacy budget.',
    referenceId,
  })
  const revise = {
    action: 'revise',
    active: 'restart',
    expectedVersion: 0,
    attemptId: 1,
    operations: [
      { op: 'put-participant', id: 'builder', participant: { ...flow.participants.builder!, tier: overrideTier } },
    ],
    reason: 'Keep the old receipt in history and replace the disputed obligation.',
  }
  await expect(guardFlowWaitResolution(db, id, wait.id)).rejects.toThrow('retireLegacyImport')
  await expect(advanceFlow(id, revise, randomUUID(), owner)).rejects.toThrow('retireLegacyImport')
  await expect(
    advanceFlow(id, { ...revise, retireLegacyImport: true }, randomUUID(), {
      type: 'agent',
      agentId: oldAgent,
      squadId,
    })
  ).rejects.toMatchObject({ status: 403 })
  const requestId = randomUUID()
  const authorized = { ...revise, retireLegacyImport: true }
  const advanced = await advanceFlow(id, authorized, requestId, owner)
  expect(advanced.activeAttemptId).not.toBe(1)
  await advanceFlow(id, authorized, requestId, owner)
  const [closed] = await db.select().from(workStreamWaits).where(eq(workStreamWaits.id, wait.id))
  expect(closed).toMatchObject({ resolution: 'cleared', resolutionNote: expect.stringContaining('retired') })
  const [preserved] = await db
    .select()
    .from(workflowContinuationImportHolds)
    .where(eq(workflowContinuationImportHolds.workStreamId, id))
  expect(preserved).toMatchObject({ snapshot, blockedTargetKeys: ['attempt:1'] })
  const recorded = await db
    .select()
    .from(workStreamFlowTransitions)
    .where(eq(workStreamFlowTransitions.requestId, requestId))
  expect(recorded).toHaveLength(1)
  expect(recorded[0]?.command).toMatchObject({ retireLegacyImport: true, attemptId: 1 })
  expect(await db.select().from(workflowContinuations).where(eq(workflowContinuations.workStreamId, id))).toHaveLength(
    0
  )
})

test('a disputed whole-stream import cannot be retired by replacing one parallel branch', async () => {
  const { legacyContinuationOwnerWaitRef } = await import('../../db/work-stream-continuation-import-plan')
  const { workflowContinuationImportHolds } = await import('../../db')
  const definition = parallelDefinition()
  const id = await create('active', definition)
  await advance(id, 'completed')
  const run = await getFlow(id)
  const admin = await createTestAdmin({ prefix })
  await db
    .insert(workflowContinuationImportHolds)
    .values({ workStreamId: id, reason: 'mixed-executions', snapshot: { generation: 4 } })
  const { wait } = await openWait(db, {
    workStreamId: id,
    type: 'manual',
    actor: 'owner',
    resolutionHandler: 'workflow',
    message: 'Inspect both old branches.',
    referenceId: legacyContinuationOwnerWaitRef(id, null),
  })
  const oldAttempt = activeWorkflowAttempts(run!.state)[0]!
  await expect(
    advanceFlow(
      id,
      {
        action: 'revise',
        active: 'restart',
        expectedVersion: run!.version,
        attemptId: oldAttempt.id,
        retireLegacyImport: true,
        operations: [
          {
            op: 'put-participant',
            id: 'worker',
            participant: { ...definition.participants.worker!, tier: overrideTier },
          },
        ],
        reason: 'Retire one legacy branch.',
      },
      randomUUID(),
      { type: 'user', userId: admin.id }
    )
  ).rejects.toThrow('cannot be isolated')
  expect((await listOpenWaits(db, id)).map(({ id }) => id)).toContain(wait.id)
  expect((await getFlow(id))?.version).toBe(run!.version)
  expect(
    (
      await db
        .select()
        .from(workflowContinuationImportHolds)
        .where(eq(workflowContinuationImportHolds.workStreamId, id))
    )[0]
  ).toMatchObject({ blockedTargetKeys: null, snapshot: { generation: 4 } })
})

test('a revised participant reuses its replacement session after agent snapshot timestamps round-trip through JSONB', async () => {
  const id = await create()
  await advanceFlow(
    id,
    {
      action: 'revise',
      expectedVersion: 0,
      attemptId: 1,
      active: 'restart',
      reason: 'Change the active model',
      operations: [
        {
          op: 'put-participant',
          id: 'builder',
          participant: { ...flow.participants.builder!, tier: overrideTier },
        },
      ],
    },
    randomUUID(),
    actor
  )
  const replacement = (await (await WorkStream.mustFind(id)).toWireJson()).assigneeAgentId
  await advance(id, 'completed')
  await advance(id, 'changes-requested')
  expect((await (await WorkStream.mustFind(id)).toWireJson()).assigneeAgentId).toBe(replacement)
  expect(await bindings(id)).toHaveLength(3)
})

function parallelDefinition(limit = 8) {
  const definition = createBlankWorkflow()
  definition.participants.worker!.agentTypeId = agentTypeId
  definition.limits.maxParallelAttempts = limit
  definition.steps[0]!.outcomes.completed = { parallel: ['security', 'qa'], join: 'deliver' }
  for (const id of ['security', 'qa', 'deliver'])
    definition.steps.push(
      workflowStepSchema.parse({
        id,
        participant: 'worker',
        instructions: id,
        output: 'Evidence',
        outcomes: { completed: { next: id === 'deliver' ? 'finish' : 'deliver' } },
      })
    )
  return definition
}
async function completeStep(id: string, stepId: string) {
  const run = (await getFlow(id))!
  return advanceFlow(
    id,
    {
      expectedVersion: run.version,
      attemptId: activeWorkflowAttempts(run.state).find((a) => a.stepId === stepId)!.id,
      action: 'complete',
      outcome: 'completed',
      evidence: 'Verified',
    },
    randomUUID(),
    actor
  )
}

describe('parallel dispatch and pause', () => {
  test('inferred convergence dispatches one destination agent after isolated parallel branches, respecting capacity', async () => {
    for (const limit of [1, 8]) {
      const flow = parallelDefinition(limit)
      flow.steps[0]!.outcomes.completed = { parallel: ['security', 'qa'], join: 'finish' }
      const id = await create('active', flow)
      await completeStep(id, 'execute')
      const fork = (await getFlow(id))!
      expect(fork.state.joins![0]!.join).toBe('deliver')
      expect(activeWorkflowAttempts(fork.state)).toHaveLength(limit === 1 ? 1 : 2)
      expect(await bindings(id)).toHaveLength(limit === 1 ? 2 : 3)
      if (limit === 8) {
        const ids = activeWorkflowAttempts(fork.state).map((a) => fork.attemptAgents[String(a.id)])
        expect(new Set(ids).size).toBe(2)
        for (const a of activeWorkflowAttempts(fork.state))
          expect(
            await isCurrentFlowMessage({
              metadata: { source: 'workflow', workStreamId: id, attemptId: a.id },
              recipientId: fork.attemptAgents[String(a.id)]!,
            })
          ).toBe(true)
      }
      await completeStep(id, 'security')
      expect(activeWorkflowAttempts((await getFlow(id))!.state).map((a) => a.stepId)).toEqual(['qa'])
      await completeStep(id, 'qa')
      await Promise.all([ensureFlowDispatch(id), ensureFlowDispatch(id)])
      expect(activeWorkflowAttempts((await getFlow(id))!.state).map((a) => a.stepId)).toEqual(['deliver'])
      expect((await messages(id)).filter((m) => (m.metadata as any)?.attemptId === 4)).toHaveLength(1)
      await completeStep(id, 'deliver')
    }
  })

  test('finish names an invalid code host binding instead of claiming the fields are missing', async () => {
    assumeGitHubAccount()
    const definition = structuredClone(flow)
    definition.completion.mode = 'reviewed-merge'
    const id = await create('active', definition)
    await advance(id, 'completed')
    await advance(id, 'approved')
    await db
      .update(workStreams)
      .set({
        metadata: {
          completion: { mode: 'reviewed-merge' },
          codeHost: {
            integration: 'github',
            repository: 'example/repo',
            changeRequest: { number: 1482, url: 'https://github.com/example/repo/pull/1482', state: 'MERGED' },
          },
        },
      })
      .where(eq(workStreams.id, id))
    await expect(finishFlow(id, 2, actor)).rejects.toThrow(
      'codeHost metadata is present but invalid: codeHost.changeRequest: unknown keys `state` (allowed: number, url)'
    )
    await db
      .update(workStreams)
      .set({
        metadata: { completion: { mode: 'reviewed-merge' }, codeHost: { integration: 'bitbucket', repository: 'x/y' } },
      })
      .where(eq(workStreams.id, id))
    await expect(finishFlow(id, 2, actor)).rejects.toThrow("codeHost.integration 'bitbucket' is not a supported")
    await db
      .update(workStreams)
      .set({ metadata: { completion: { mode: 'reviewed-merge' } } })
      .where(eq(workStreams.id, id))
    await expect(finishFlow(id, 2, actor)).rejects.toThrow(
      'Set codeHost.integration and codeHost.repository to a supported code hosting integration before completion'
    )
    await expect(finishFlow(id, 2, actor)).rejects.toThrow(
      `ficus workstream set-meta ${id} codeHost '{"integration":"github","repository":"<owner/repo>"}'`
    )
  })
  test('finish names the exact repair for each delivery binding failure class', async () => {
    assumeGitHubAccount()
    const api = spyOn(githubApi, 'githubApiGet')
    const stop = spyOn(Agent.prototype, 'tryTerminate').mockResolvedValue(undefined)
    try {
      const definition = structuredClone(flow)
      definition.completion.mode = 'reviewed-merge'
      const id = await create('active', definition)
      await advance(id, 'completed')
      await advance(id, 'approved')
      // (b) no branch recorded: resolution is impossible, so the manual bind is required.
      await db
        .update(workStreams)
        .set({
          metadata: {
            completion: { mode: 'reviewed-merge' },
            codeHost: { integration: 'github', repository: 'example/repo' },
          },
        })
        .where(eq(workStreams.id, id))
      let missing = await finishFlow(id, 2, actor).catch((error: Error) => error.message)
      expect(missing).toContain('codeHost.changeRequest is not set')
      expect(missing).toContain('records no branch (metadata.git.branch)')
      expect(missing).toContain(
        `ficus workstream set-meta ${id} codeHost.changeRequest '{"number":<pr-number>,"url":"<pr-url>"}'`
      )
      expect(missing).toContain(`ficus workstream track ${id} --pr <owner/repo#n> --delivery`)
      // (b) with a branch: an empty owner-namespace lookup and an ambiguous one both fail with
      // the exact repair, and the legacy shape gets a shape-matching command.
      await db
        .update(workStreams)
        .set({
          metadata: {
            completion: { mode: 'reviewed-merge' },
            codeHost: { integration: 'github', repository: 'example/repo' },
            git: { branch: 'feature', baseBranch: 'main' },
          },
        })
        .where(eq(workStreams.id, id))
      api.mockImplementation(((path: string) => Promise.resolve(path.includes('pulls?head=') ? [] : null)) as any)
      missing = await finishFlow(id, 2, actor).catch((error: Error) => error.message)
      expect(missing).toContain("No pull request was found for branch 'feature' in example/repo")
      expect(missing).toContain('owner-namespace head lookup excludes fork pull requests')
      api.mockImplementation(((path: string) =>
        Promise.resolve(
          path.includes('pulls?head=')
            ? [
                {
                  number: 1,
                  merged: false,
                  state: 'open',
                  head: { ref: 'feature', repo: { full_name: 'example/repo' } },
                  base: { ref: 'main' },
                },
                {
                  number: 2,
                  merged: false,
                  state: 'open',
                  head: { ref: 'feature', repo: { full_name: 'example/repo' } },
                  base: { ref: 'main' },
                },
              ]
            : null
        )) as any)
      missing = await finishFlow(id, 2, actor).catch((error: Error) => error.message)
      expect(missing).toContain(
        "Branch 'feature' does not identify one delivery pull request (candidates PR #1, PR #2)"
      )
      api.mockImplementation(((path: string) => Promise.resolve(path.includes('pulls?head=') ? null : null)) as any)
      missing = await finishFlow(id, 2, actor).catch((error: Error) => error.message)
      expect(missing).toContain("pull requests for branch 'feature' could not be read through the github integration")
      // A legacy github-repo stream is told to bind github.pr, never a partial codeHost.
      await db
        .update(workStreams)
        .set({
          metadata: {
            completion: { mode: 'reviewed-merge' },
            github: { repo: 'example/repo' },
            git: { branch: 'feature' },
          },
        })
        .where(eq(workStreams.id, id))
      api.mockImplementation(((path: string) => Promise.resolve(path.includes('pulls?head=') ? [] : null)) as any)
      missing = await finishFlow(id, 2, actor).catch((error: Error) => error.message)
      expect(missing).toContain(`ficus workstream set-meta ${id} github.pr '{"number":<pr-number>,"url":"<pr-url>"}'`)
      // (c) the binding exists but cannot be verified at all, distinct from not-merged.
      await db
        .update(workStreams)
        .set({
          metadata: {
            completion: { mode: 'reviewed-merge' },
            codeHost: { integration: 'github', repository: 'example/repo', changeRequest: { number: 42 } },
            git: { branch: 'feature' },
          },
        })
        .where(eq(workStreams.id, id))
      api.mockResolvedValue(null)
      await expect(finishFlow(id, 2, actor)).rejects.toThrow(
        "Could not verify delivery pull request example/repo#42 through the github integration: it is missing, inaccessible to the squad's connection, or the connection is unavailable"
      )
      expect((await WorkStream.mustFind(id)).status).toBe('active')
      // The not-merged class keeps its own message once the pull request is visible again.
      api.mockResolvedValue({ merged: false, base: { ref: 'main' }, head: { ref: 'feature' } })
      await expect(finishFlow(id, 2, actor)).rejects.toThrow('The change request must be merged before completion')
    } finally {
      api.mockRestore()
      stop.mockRestore()
    }
  })
  test('finish resolves the delivery pull request from the stream branch and persists the binding', async () => {
    assumeGitHubAccount()
    const api = spyOn(githubApi, 'githubApiGet')
    const stop = spyOn(Agent.prototype, 'tryTerminate').mockResolvedValue(undefined)
    try {
      const definition = structuredClone(flow)
      definition.completion.mode = 'reviewed-merge'
      const id = await create('active', definition)
      await advance(id, 'completed')
      await advance(id, 'approved')
      await db
        .update(workStreams)
        .set({
          metadata: {
            completion: { mode: 'reviewed-merge' },
            github: { repo: 'example/repo' },
            git: { branch: 'feature', baseBranch: 'main' },
          },
        })
        .where(eq(workStreams.id, id))
      // One open pull request on the branch: it is bound and persisted, then verified unmerged.
      api.mockImplementation(((path: string) =>
        Promise.resolve(
          path.includes('pulls?head=')
            ? [
                {
                  number: 42,
                  html_url: 'https://github.com/example/repo/pull/42',
                  merged: false,
                  state: 'open',
                  head: { ref: 'feature', repo: { full_name: 'example/repo' } },
                  base: { ref: 'main' },
                },
              ]
            : { merged: false, base: { ref: 'main' }, head: { ref: 'feature' } }
        )) as any)
      await expect(finishFlow(id, 2, actor)).rejects.toThrow('The change request must be merged before completion')
      const bound = ((await WorkStream.mustFind(id)).metadata as Record<string, any>).codeHost
      expect(bound).toEqual({
        integration: 'github',
        repository: 'example/repo',
        changeRequest: { number: 42, url: 'https://github.com/example/repo/pull/42' },
      })
      expect((await WorkStream.mustFind(id)).status).toBe('active')
      // Once merged, the same persisted binding finishes the flow.
      api.mockImplementation(((path: string) =>
        Promise.resolve(
          path.includes('pulls?head=')
            ? [
                {
                  number: 42,
                  merged: true,
                  state: 'closed',
                  head: { ref: 'feature', sha: 'a'.repeat(40), repo: { full_name: 'example/repo' } },
                  base: { ref: 'main' },
                },
              ]
            : { merged: true, base: { ref: 'main' }, head: { ref: 'feature', sha: 'a'.repeat(40) } }
        )) as any)
      expect((await finishFlow(id, 2, actor)).status).toBe('done')
      const [cleanup] = await db.select().from(worktreeCleanupJobs).where(eq(worktreeCleanupJobs.workStreamId, id))
      expect(cleanup).toHaveProperty('deliveredHead', 'a'.repeat(40))
      // The lookup is owner-namespace scoped, which is what excludes fork pull requests.
      expect(api.mock.calls.map((call) => call[0])).toContain(
        `/repos/example/repo/pulls?head=${encodeURIComponent('example:feature')}&state=all`
      )
    } finally {
      api.mockRestore()
      stop.mockRestore()
    }
  })
  test('usage is captured at acceptance even when it settles after a handoff', async () => {
    const { getFlowUsage } = await import('./usage')
    const id = await create()
    const first = (await bindings(id))[0]!
    const execution = await (await Agent.mustFind(first.agentId)).queueExecution({ message: 'Build' })
    expect(execution.flowContext).toEqual({ workStreamId: id, stepId: 'build', attemptId: 1 })
    await advance(id, 'completed')
    await db
      .update(executions)
      .set({
        status: 'completed',
        usage: {
          context: null,
          stats: {
            userMessages: 1,
            assistantMessages: 1,
            totalMessages: 2,
            tokens: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, total: 12 },
            cost: 0.1,
          },
          delta: { tokens: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, total: 12 }, cost: 0.1 },
        },
      })
      .where(eq(executions.id, execution.id))
    const usage = await getFlowUsage(id, (await getFlow(id))!.state)
    expect(usage.attempts['1']!.tokens).toBe(12)
    expect(usage.steps.build!.tokens).toBe(12)
    expect(usage.steps.review?.tokens ?? 0).toBe(0)
  })
  test('workflow usage follows the captured execution stream even when the actor belongs to another flow', async () => {
    const { getFlowUsage } = await import('./usage')
    const first = await create()
    const second = await create()
    const [owned] = await bindings(first)
    const [borrowed] = await bindings(second)
    await db.insert(executions).values([
      { agentId: owned!.agentId, status: 'completed', flowContext: null },
      {
        agentId: borrowed!.agentId,
        status: 'completed',
        flowContext: { workStreamId: first, stepId: 'build', attemptId: 1 },
      },
    ])
    const usage = await getFlowUsage(first, (await getFlow(first))!.state)
    expect(usage.attempts['1']!.executions).toBe(1)
    expect(usage.unattributed.executions).toBe(1)
    const other = await getFlowUsage(second, (await getFlow(second))!.state)
    expect(other.total.executions).toBe(0)
  })
  test('pause stops every queued branch, blocks new executions/advances and watchdog nudges, resume retains attempts', async () => {
    const { pauseWorkStream, resumeWorkStream } = await import('../work-streams/pause')
    const { reconcileWorkflowTargetContinuationsOnce } = await import('../work-streams/target-continuation')
    const id = await create('active', parallelDefinition())
    await completeStep(id, 'execute')
    const run = (await getFlow(id))!
    const crew = activeWorkflowAttempts(run.state).map((a) => run.attemptAgents[String(a.id)]!)
    const queued = []
    for (const agentId of crew) queued.push(await (await Agent.mustFind(agentId)).queueExecution({ message: 'Review' }))
    const paused = await pauseWorkStream(id, { reason: 'Hold for feedback' })
    expect(paused.status).toBe('active')
    expect(paused.pause?.reason).toBe('Hold for feedback')
    for (const execution of queued) {
      await execution.reload()
      expect(execution.status).toBe('stopped')
    }
    for (const agentId of crew)
      await expect((await Agent.mustFind(agentId)).queueExecution({ message: 'No continuation' })).rejects.toThrow(
        'paused'
      )
    await expect(completeStep(id, 'security')).rejects.toThrow('paused')
    await expect(paused.update({ status: 'done' })).rejects.toThrow('Resume')
    const countBefore = (await db.select().from(inbox).where(inArray(inbox.recipientId, crew))).length
    await reconcileWorkflowTargetContinuationsOnce({ squadId, now: new Date(Date.now() + 600000) })
    expect((await db.select().from(inbox).where(inArray(inbox.recipientId, crew))).length).toBe(countBefore)

    expect(await db.select().from(inbox).where(like(inbox.idempotencyKey, 'pause:%'))).toHaveLength(0)
    const firstPause = paused.pause
    expect((await pauseWorkStream(id)).pause).toEqual(firstPause)
    await resumeWorkStream(id)
    expect((await WorkStream.mustFind(id)).pause).toBeNull()
    expect((await getFlow(id))!.state).toEqual(run.state)
    const resumes = await db
      .select()
      .from(inbox)
      .where(like(inbox.idempotencyKey, `resume:${firstPause!.id}:%`))
    expect(resumes).toHaveLength(2)
    expect(resumes.every((message) => message.content.includes('Hold for feedback'))).toBe(true)
    expect(await bindings(id)).toHaveLength(3)
    for (const a of activeWorkflowAttempts(run.state))
      expect(
        await isCurrentFlowMessage({
          metadata: { source: 'workflow', workStreamId: id, attemptId: a.id },
          recipientId: run.attemptAgents[String(a.id)]!,
        })
      ).toBe(true)
    await completeStep(id, 'security')
    await completeStep(id, 'qa')
  })
})

test('paused streams retain admission unless parked; auto-park and manual park never auto-resume', async () => {
  const { pauseWorkStream, resumeWorkStream } = await import('../work-streams/pause')
  const { runSquadAdmissionMaintenance, parkWorkStream } = await import('../work-streams/admission')
  const [squad] = await db
    .insert(squads)
    .values({ name: prefix + '-pause-admission', purpose: 'Pause admission', maxConcurrentWorkStreams: 1 })
    .returning()
  const sid = squad!.id
  const deps = { loadAgent: async () => null }
  try {
    const [first, second] = await db
      .insert(workStreams)
      .values([
        { squadId: sid, title: 'First', status: 'active' },
        { squadId: sid, title: 'Second', status: 'queued' },
      ])
      .returning()
    await pauseWorkStream(first!.id.slice(0, 8))
    await runSquadAdmissionMaintenance(sid, deps)
    expect((await WorkStream.mustFind(first!.id)).status).toBe('active')
    expect((await WorkStream.mustFind(second!.id)).status).toBe('queued')
    await parkWorkStream(first!.id, deps)
    expect((await WorkStream.mustFind(first!.id)).pause).not.toBeNull()
    expect((await WorkStream.mustFind(second!.id)).status).toBe('active')
    await resumeWorkStream(first!.id.slice(0, 8))
    expect((await WorkStream.mustFind(first!.id)).status).toBe('queued')
    await pauseWorkStream(second!.id, { parkAfterMinutes: 1 })
    await db
      .update(workStreams)
      .set({
        pause: sql`jsonb_set(${workStreams.pause}, '{parkAt}', to_jsonb((clock_timestamp() - interval '1 second')::text))`,
      })
      .where(eq(workStreams.id, second!.id))
    const result = await runSquadAdmissionMaintenance(sid, deps)
    expect(result.parked.map((s) => s.id)).toContain(second!.id)
    expect((await WorkStream.mustFind(first!.id)).status).toBe('active')
    expect((await WorkStream.mustFind(second!.id)).status).toBe('queued')
    expect((await WorkStream.mustFind(second!.id)).pause).not.toBeNull()
    await runSquadAdmissionMaintenance(sid, deps)
    expect((await WorkStream.mustFind(second!.id)).status).toBe('queued')
    await expect((await WorkStream.mustFind(second!.id)).update({ status: 'done' })).rejects.toThrow('Resume')
  } finally {
    await db.delete(workStreams).where(eq(workStreams.squadId, sid))
    await db.delete(squads).where(eq(squads.id, sid))
  }
})

test('resume waits for the interrupted turn to settle and duplicate stop retries cannot stop resumed work', async () => {
  const { pauseWorkStream, resumeWorkStream } = await import('../work-streams/pause')
  const id = await create()
  const agent = await Agent.mustFind((await bindings(id))[0]!.agentId)
  const interrupted = await agent.queueExecution({ message: 'Working' })
  await interrupted.update({ status: 'running' })
  const paused = await pauseWorkStream(id)
  await interrupted.reload()
  expect(interrupted.status).toBe('stopping')
  const sent = send.mock.calls.length
  await resumeWorkStream(id)
  expect(send.mock.calls.length).toBe(sent)
  await interrupted.stop()
  await ensureFlowDispatch(id)
  expect(send.mock.calls.length).toBeGreaterThan(sent)
  const resumed = await agent.queueExecution({ message: 'Resumed turn' })
  await pauseWorkStream(id, {}, paused.pause!.id)
  await resumed.reload()
  expect(resumed.status).toBe('queued')
  expect((await WorkStream.mustFind(id)).pause).toBeNull()
  await resumed.stop()
})

describe('attempt-scoped waits', () => {
  test('an unbound manager defaults to a whole-stream wait while a retired participant cannot block an old attempt', async () => {
    const { resolveWaitAttempt } = await import('../work-streams/wait-scope')
    const id = await create()
    const oldAgent = (await getFlow(id))!.attemptAgents['1']!
    expect(
      await resolveWaitAttempt(db, { workStreamId: id, type: 'manual', createdByAgentId: randomUUID() })
    ).toBeNull()
    await advance(id, 'completed')
    await expect(
      resolveWaitAttempt(db, { workStreamId: id, type: 'manual', createdByAgentId: oldAgent })
    ).rejects.toThrow('currently active')
  })

  test('question creation locks the flow before reaching the locked-agent boundary', async () => {
    const { createAgentQuestion } = await import('../agents/questions')
    const id = await create()
    const agentId = (await getFlow(id))!.attemptAgents['1']!
    const execution = await (await Agent.mustFind(agentId)).queueExecution({ message: 'Question fixture' })
    const locked = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const question = createAgentQuestion(
      { agentId, executionId: execution.id },
      { questions: [{ id: 'input', type: 'text', question: 'Which input?' }] },
      {
        testHooks: {
          afterAgentLocked: async () => {
            locked.resolve()
            await release.promise
          },
        },
      }
    )
    // Propagate an early failure instead of waiting indefinitely for the fixture boundary.
    void question.catch(locked.reject)
    try {
      await locked.promise
      await expect(
        db
          .transaction((tx) => tx.execute(sql`SELECT id FROM work_streams WHERE id = ${id} FOR UPDATE NOWAIT`))
          .catch(getPostgresError)
      ).resolves.toEqual({ code: '55P03' })
    } finally {
      release.resolve()
      await question
      await execution.stop()
    }
  })

  test('a security blocker leaves QA runnable, holds the join, and resolves to the same security attempt', async () => {
    const { admissionBlockingWaits, waitsForAgent, waitingAssigneeStreamIds, admissionBlockedStreamIds } =
      await import('../work-streams/wait-scope')
    const id = await create('active', parallelDefinition())
    await completeStep(id, 'execute')
    const run = (await getFlow(id))!
    const security = activeWorkflowAttempts(run.state).find((a) => a.stepId === 'security')!
    const qa = activeWorkflowAttempts(run.state).find((a) => a.stepId === 'qa')!
    const securityAgent = run.attemptAgents[String(security.id)]!
    const qaAgent = run.attemptAgents[String(qa.id)]!
    const { requestStructuredInput, resolveStructuredInput } = await import('../recovery/structured-input')
    const wait = await requestStructuredInput(
      id,
      {
        schemaVersion: 1,
        kind: 'provide',
        purpose: 'task-input',
        input: { type: 'file', path: 'threat-model.md' },
        use: 'review the security assumptions',
      },
      { createdBy: 'agent', createdByAgentId: securityAgent }
    )
    expect(wait.flowAttemptId).toBe(security.id)
    const action = (await listPendingActions()).find((a) => 'waitId' in a.data && a.data.waitId === wait.id)!
    expect((action.data as import('@ficus/shared').WorkStreamActionData).assigneeAgentId).toBe(securityAgent)
    expect((action.data as import('@ficus/shared').WorkStreamActionData).deliveryApproval).toBeUndefined()
    expect(await admissionBlockingWaits(db, id)).toHaveLength(0)
    expect(await waitsForAgent(db, id, qaAgent)).toHaveLength(0)
    expect(await waitsForAgent(db, id, securityAgent)).toHaveLength(1)
    expect(await waitingAssigneeStreamIds(db, [{ id, assigneeAgentId: qaAgent }])).toEqual(new Set())
    expect(await waitingAssigneeStreamIds(db, [{ id, assigneeAgentId: securityAgent }])).toEqual(new Set([id]))
    expect(await admissionBlockedStreamIds(db, [id])).toEqual(new Set())
    expect((await (await WorkStream.mustFind(id)).toWireJson()).assigneeAgentId).toBe(qaAgent)
    await expect(completeStep(id, 'security')).rejects.toThrow('Resolve the waits')
    await completeStep(id, 'qa')
    expect(activeWorkflowAttempts((await getFlow(id))!.state).map((a) => a.id)).toEqual([security.id])
    expect(await admissionBlockingWaits(db, id)).toHaveLength(1)
    const human = await createTestUser({ prefix })
    await resolveStructuredInput(
      id,
      wait.id,
      { action: 'provide', expectedVersion: 0, value: 'documented-threat-model.md' },
      { userId: human.id }
    )
    const current = (await getFlow(id))!
    expect(activeWorkflowAttempts(current.state).map((a) => a.id)).toEqual([security.id])
    expect(current.attemptAgents[String(security.id)]).toBe(securityAgent)
    expect((await (await WorkStream.mustFind(id)).toWireJson()).assigneeAgentId).toBe(securityAgent)
    const [resolution] = await db
      .select()
      .from(inbox)
      .where(eq(inbox.idempotencyKey, `flow-wait:${wait.id}:${security.id}`))
    expect(resolution?.recipientId).toBe(securityAgent)
    expect(resolution?.content).toBe(
      `Work stream ${id}, step security (attempt ${security.id})\nWait resolved: Provide threat-model.md to review the security assumptions.\n\nthreat-model.md: documented-threat-model.md`
    )
    await completeStep(id, 'security')
    expect(activeWorkflowAttempts((await getFlow(id))!.state).map((a) => a.stepId)).toEqual(['deliver'])
  })

  test('explicit whole-stream waits hold both reviewers without being mistaken for step approval', async () => {
    const id = await create('active', parallelDefinition())
    await completeStep(id, 'execute')
    const run = (await getFlow(id))!
    const agentId = run.attemptAgents[String(run.state.activeAttemptId)]!
    const { requestStructuredInput } = await import('../recovery/structured-input')
    const wait = await requestStructuredInput(
      id,
      {
        schemaVersion: 1,
        kind: 'decide',
        purpose: 'task-decision',
        scope: 'stream',
        subject: 'Release timing',
        options: [
          { id: 'proceed', label: 'Proceed' },
          { id: 'defer', label: 'Defer' },
        ],
      },
      { createdBy: 'agent', createdByAgentId: agentId }
    )
    expect(wait.flowAttemptId).toBeNull()
    await expect(completeStep(id, 'security')).rejects.toThrow('Resolve the waits')
    await expect(completeStep(id, 'qa')).rejects.toThrow('Resolve the waits')
  })

  test('restart retires old scoped waits and rejects delayed messages even when a session is reused', async () => {
    const { lockFlowInboxDelivery } = await import('../work-streams/wait-scope')
    const id = await create()
    const run = (await getFlow(id))!
    const first = (await messages(id))[0]!
    const agentId = run.attemptAgents['1']!
    await openWait(db, { workStreamId: id, type: 'manual', flowAttemptId: 1, message: 'Old input' })
    await advanceFlow(
      id,
      {
        action: 'revise',
        expectedVersion: run.version,
        attemptId: 1,
        operations: [
          {
            op: 'put-participant',
            id: 'builder',
            participant: { ...flow.participants.builder!, tier: overrideTier },
          },
        ],
        reason: 'Restart with a fresh brief',
        active: 'restart',
      },
      randomUUID(),
      actor
    )
    expect(await listOpenWaits(db, id)).toHaveLength(0)
    await expect(db.transaction((tx) => lockFlowInboxDelivery(tx, agentId, [first.id]))).rejects.toThrow('superseded')
    await expect(
      openWait(db, { workStreamId: id, type: 'question', flowAttemptId: 1, createdByAgentId: agentId })
    ).rejects.toThrow('currently active')
  })

  test('all branches must be blocked for the full parking grace', async () => {
    const { admissionBlockingWaits, admissionBlockedSince } = await import('../work-streams/wait-scope')
    const id = await create('active', parallelDefinition())
    await completeStep(id, 'execute')
    const attempts = activeWorkflowAttempts((await getFlow(id))!.state)
    const first = await openWait(db, {
      workStreamId: id,
      type: 'manual',
      flowAttemptId: attempts[0]!.id,
      message: 'First input',
    })
    expect(await admissionBlockingWaits(db, id)).toHaveLength(0)
    const second = await openWait(db, {
      workStreamId: id,
      type: 'manual',
      flowAttemptId: attempts[1]!.id,
      message: 'Second input',
    })
    const waits = await admissionBlockingWaits(db, id)
    expect(waits).toHaveLength(2)
    expect(admissionBlockedSince(waits)).toBe(Math.max(first.wait.openedAt.getTime(), second.wait.openedAt.getTime()))
  })
})

test('blocking questions pin their origin attempt and a late answer goes to the attempt that replaced it', async () => {
  const { createAgentQuestion, answerAgentQuestion, setQuestionBlocking } = await import('../agents/questions')
  const { waitForQuestionAnswerDeliveryDrains } = await import('../agents/question-answer-delivery')
  const id = await create('active', parallelDefinition())
  await completeStep(id, 'execute')
  const run = (await getFlow(id))!
  const attempt = activeWorkflowAttempts(run.state).find((a) => a.stepId === 'security')!
  const agentId = run.attemptAgents[String(attempt.id)]!
  const agent = await Agent.mustFind(agentId)
  const execution = await agent.queueExecution({ message: 'Review security' })
  const [handoff] = await db
    .select()
    .from(inbox)
    .where(eq(inbox.idempotencyKey, `flow:${id}:${attempt.id}`))
  expect((handoff!.metadata as any).source).toBe('workflow')
  await db.insert(chatMessages).values({
    agentId,
    role: 'human',
    content: 'Review security',
    pending: false,
    metadata: {
      source: 'inbox',
      inboxMessageIds: [handoff!.id],
      executionId: execution.id,
      consumedAt: execution.startedAt.toISOString(),
    },
  })
  const question = await createAgentQuestion(
    { agentId, executionId: execution.id },
    { questions: [{ id: 'threat', type: 'text', question: 'Which threat model?' }] },
    { blocking: true }
  )
  expect(question.openedWaitWorkStreamIds).toEqual([id])
  expect((await listOpenWaits(db, id))[0]?.flowAttemptId).toBe(attempt.id)
  await completeStep(id, 'qa')
  await expect(completeStep(id, 'security')).rejects.toThrow('Resolve the waits')
  await setQuestionBlocking(question.id, false)
  await setQuestionBlocking(question.id, true)
  expect((await listOpenWaits(db, id))[0]?.flowAttemptId).toBe(attempt.id)
  await execution.stop()
  const current = (await getFlow(id))!
  await advanceFlow(
    id,
    {
      action: 'revise',
      expectedVersion: current.version,
      attemptId: attempt.id,
      operations: [
        {
          op: 'put-participant',
          id: 'worker',
          participant: { ...current.state.definition.participants.worker!, tier: overrideTier },
        },
      ],
      reason: 'Restart review with new instructions',
      active: 'restart',
    },
    randomUUID(),
    actor
  )
  await expect(setQuestionBlocking(question.id, true)).rejects.toThrow('superseded')
  const restarted = (await getFlow(id))!
  const replacement = activeWorkflowAttempts(restarted.state).find((a) => a.stepId === 'security')!
  const replacementAgent = restarted.attemptAgents[String(replacement.id)]!
  expect(replacement.id).not.toBe(attempt.id)
  const user = await createTestUser({ prefix })
  await answerAgentQuestion(question.id, 'Use the documented threat model', user.id)
  await waitForQuestionAnswerDeliveryDrains()
  const { agentQuestions } = await import('../../db/schema')
  const [settled] = await db.select().from(agentQuestions).where(eq(agentQuestions.id, question.id))
  // Not a reply bound to the replaced attempt, which could never be accepted: the answer goes to the
  // attempt of the same step that took the work over, with a note saying who asked and why.
  expect(settled!.answerDeliveryStatus).toBe('delivered')
  expect(settled!.answerDeliveryForward).toMatchObject({
    reason: 'attempt-replaced',
    originAttemptId: attempt.id,
    originStepId: 'security',
    recipients: [{ role: 'current-work', agentId: replacementAgent, attemptId: replacement.id, stepId: 'security' }],
  })
  const bound = await db
    .select()
    .from(inbox)
    .where(eq(inbox.idempotencyKey, `agent-question-answer:v1:${question.id}`))
  expect(bound).toHaveLength(0)
  const [forwarded] = await db
    .select()
    .from(inbox)
    .where(eq(inbox.idempotencyKey, `agent-question-answer:v1:${question.id}:forward:${replacementAgent}`))
  expect(forwarded!.recipientId).toBe(replacementAgent)
  expect(forwarded!.content).toContain('had been replaced when the answer arrived')
  expect(forwarded!.content).toContain(`you are running step security (attempt ${replacement.id})`)
  expect(forwarded!.content).toContain('Use the documented threat model')
  expect(await isCurrentFlowMessage(forwarded!)).toBe(true)
})

/** A builder execution that consumed its assignment, so its questions have a trusted origin. */
async function runAssignment(id: string, attemptId: number) {
  const run = (await getFlow(id))!
  const agentId = run.attemptAgents[String(attemptId)]!
  const execution = await (await Agent.mustFind(agentId)).queueExecution({ message: 'Do the step' })
  const [handoff] = await db
    .select()
    .from(inbox)
    .where(eq(inbox.idempotencyKey, `flow:${id}:${attemptId}`))
  await db.insert(chatMessages).values({
    agentId,
    role: 'human',
    content: 'Do the step',
    pending: false,
    metadata: {
      source: 'inbox',
      inboxMessageIds: [handoff!.id],
      executionId: execution.id,
      consumedAt: execution.startedAt.toISOString(),
    },
  })
  return { agentId, execution }
}

describe('answers to a question whose asking attempt has finished', () => {
  // The reported case: a non-blocking question asked during design, answered after design completed
  // and implementation started with another agent. The answer was refused as "replaced" and dropped.
  test('are passed to the step that took over the work, and shown to the asker when it is reused', async () => {
    const { createAgentQuestion, answerAgentQuestion, getAgentQuestion } = await import('../agents/questions')
    const { waitForQuestionAnswerDeliveryDrains } = await import('../agents/question-answer-delivery')
    const { agentQuestions } = await import('../../db/schema')
    const id = await create()
    const { agentId: builder, execution } = await runAssignment(id, 1)
    const question = await createAgentQuestion(
      { agentId: builder, executionId: execution.id },
      {
        questions: [
          {
            id: 'store',
            type: 'select',
            question: 'Which store should the cache use?',
            options: [
              { value: 'redis', label: 'Redis' },
              { value: 'memory', label: 'In memory' },
            ],
          },
        ],
      }
    )
    // The asking attempt is recorded on the question, not inferred later.
    expect(question.flowAttempt).toEqual({ workStreamId: id, attemptId: 1 })
    await execution.stop()
    await advance(id, 'completed')
    const reviewer = (await getFlow(id))!.attemptAgents['2']!
    expect(reviewer).not.toBe(builder)

    const user = await createTestUser({ prefix })
    await answerAgentQuestion(question.id, 'redis', user.id)
    await waitForQuestionAnswerDeliveryDrains()

    const [settled] = await db.select().from(agentQuestions).where(eq(agentQuestions.id, question.id))
    expect(settled!.answerDeliveryStatus).toBe('delivered')
    expect(settled!.answerDeliveryLastError).toBeNull()
    expect(settled!.answerDeliveryForward).toMatchObject({
      reason: 'attempt-finished',
      workStreamId: id,
      originAttemptId: 1,
      originStepId: 'build',
      recipients: [{ role: 'current-work', agentId: reviewer, attemptId: 2, stepId: 'review' }],
    })
    const [forwarded] = await db
      .select()
      .from(inbox)
      .where(eq(inbox.idempotencyKey, `agent-question-answer:v1:${question.id}:forward:${reviewer}`))
    expect(forwarded).toMatchObject({ recipientId: reviewer, senderType: 'user', senderId: user.id })
    expect(forwarded!.content).toContain('asked this question during step build (attempt 1)')
    expect(forwarded!.content).toContain('That step had already finished when the answer arrived')
    expect(forwarded!.content).toContain('you are running step review (attempt 2)')
    expect(forwarded!.content).toContain('You did not ask it: first decide whether the answer still applies')
    expect(forwarded!.content).toContain('Redis (redis)')
    expect(await isCurrentFlowMessage(forwarded!)).toBe(true)
    // The idle asker is not woken: nothing was addressed to it.
    const toBuilder = await db.select().from(inbox).where(eq(inbox.recipientId, builder))
    expect(toBuilder.filter((message) => (message.metadata as any)?.questionId === question.id)).toEqual([])
    // The question's history says where the answer went, and no failure is shown.
    const json = await getAgentQuestion(question.id)
    expect(json!.answerDelivery).toMatchObject({ status: 'delivered', refusal: null, canRetry: false })
    expect(json!.answerDelivery!.forwarded?.recipients[0]?.agentId).toBe(reviewer)

    // The builder is reused for the rework: its assignment carries the answer, once.
    await advance(id, 'changes-requested')
    const [rework] = await db
      .select()
      .from(inbox)
      .where(eq(inbox.idempotencyKey, `flow:${id}:3`))
    expect(rework!.recipientId).toBe(builder)
    expect(rework!.content).toContain('Answers to your earlier questions')
    expect(rework!.content).toContain('From your attempt 1 (step build), passed to')
    expect(rework!.content).toContain('Redis (redis)')
    const [shown] = await db.select().from(agentQuestions).where(eq(agentQuestions.id, question.id))
    expect(shown!.answerDeliveryForward?.askerShownInAttemptId).toBe(3)
    await advance(id, 'completed')
    await advance(id, 'changes-requested')
    const [again] = await db
      .select()
      .from(inbox)
      .where(eq(inbox.idempotencyKey, `flow:${id}:5`))
    expect(again!.recipientId).toBe(builder)
    expect(again!.content).not.toContain('Answers to your earlier questions')
  })

  test('go to the delivery participant at completion-ready', async () => {
    const { createAgentQuestion, answerAgentQuestion } = await import('../agents/questions')
    const { waitForQuestionAnswerDeliveryDrains } = await import('../agents/question-answer-delivery')
    const { agentQuestions } = await import('../../db/schema')
    const id = await create()
    const { agentId: builder, execution } = await runAssignment(id, 1)
    const question = await createAgentQuestion(
      { agentId: builder, executionId: execution.id },
      { questions: [{ id: 'docs', type: 'text', question: 'Should the README mention the flag?' }] }
    )
    await execution.stop()
    await advance(id, 'completed')
    await advance(id, 'approved')
    expect((await getFlow(id))!.state.status).toBe('completion-ready')
    const reviewer = (await getFlow(id))!.attemptAgents['2']!
    await answerAgentQuestion(question.id, 'Yes, one line', (await createTestUser({ prefix })).id)
    await waitForQuestionAnswerDeliveryDrains()
    const [settled] = await db.select().from(agentQuestions).where(eq(agentQuestions.id, question.id))
    expect(settled!.answerDeliveryStatus).toBe('delivered')
    expect(settled!.answerDeliveryForward?.recipients).toMatchObject([{ role: 'delivery', agentId: reviewer }])
    const [forwarded] = await db
      .select()
      .from(inbox)
      .where(eq(inbox.idempotencyKey, `agent-question-answer:v1:${question.id}:forward:${reviewer}`))
    expect(forwarded!.content).toContain('because you are delivering the work stream')
  })

  test('go to the stream owner when no agent holds the work, and to the asker when there is no owner', async () => {
    const { createAgentQuestion, answerAgentQuestion } = await import('../agents/questions')
    const { waitForQuestionAnswerDeliveryDrains } = await import('../agents/question-answer-delivery')
    const { agentQuestions } = await import('../../db/schema')
    const id = await create()
    const { agentId: builder, execution } = await runAssignment(id, 1)
    const ask = (text: string) =>
      createAgentQuestion(
        { agentId: builder, executionId: execution.id },
        { questions: [{ id: 'q', type: 'text', question: text }] }
      )
    const first = await ask('First question?')
    const second = await ask('Second question?')
    await execution.stop()
    await advance(id, 'completed')
    // The review attempt's agent is gone, so no running attempt has a live agent.
    const reviewer = (await getFlow(id))!.attemptAgents['2']!
    await db.update(agents).set({ status: 'terminated' }).where(eq(agents.id, reviewer))
    const [owner] = await db
      .insert(agents)
      .values({ squadId, agentTypeId, status: 'idle', metadata: { name: 'stream-owner' } })
      .returning()
    await db.update(workStreams).set({ ownerAgentId: owner!.id }).where(eq(workStreams.id, id))
    const user = await createTestUser({ prefix })

    await answerAgentQuestion(first.id, 'First answer', user.id)
    await waitForQuestionAnswerDeliveryDrains()
    const [toOwner] = await db.select().from(agentQuestions).where(eq(agentQuestions.id, first.id))
    expect(toOwner!.answerDeliveryForward?.recipients).toMatchObject([
      { role: 'owner', agentId: owner!.id, label: 'stream-owner' },
    ])
    const [ownerMessage] = await db
      .select()
      .from(inbox)
      .where(eq(inbox.idempotencyKey, `agent-question-answer:v1:${first.id}:forward:${owner!.id}`))
    expect(ownerMessage!.content).toContain('as the work stream owner')

    await db.update(workStreams).set({ ownerAgentId: null }).where(eq(workStreams.id, id))
    await answerAgentQuestion(second.id, 'Second answer', user.id)
    await waitForQuestionAnswerDeliveryDrains()
    const [toAsker] = await db.select().from(agentQuestions).where(eq(agentQuestions.id, second.id))
    expect(toAsker!.answerDeliveryStatus).toBe('delivered')
    expect(toAsker!.answerDeliveryForward?.recipients).toMatchObject([{ role: 'asker', agentId: builder }])
    const [askerMessage] = await db
      .select()
      .from(inbox)
      .where(eq(inbox.idempotencyKey, `agent-question-answer:v1:${second.id}:forward:${builder}`))
    expect(askerMessage).toMatchObject({ subject: 'Answer to your question', deliveryMode: 'follow-up' })
    expect(askerMessage!.content).toContain('You asked this question during step build (attempt 1)')
    expect(askerMessage!.content).toContain('No flow step is assigned to you by it')
  })

  // Regression (review of the first pass): when the asker had stopped too, the last fallback sent the
  // answer to the stopped asker and recorded it as delivered, so nobody saw it and nothing alerted.
  test('go to the squad manager when the asker has stopped, and are refused when nobody is left', async () => {
    const { reconcileQuestionAnswerDeliveriesOnce } = await import('../agents/question-answer-delivery')
    const { getAgentQuestion } = await import('../agents/questions')
    const { questionDeliveryFailureAlertContent } = await import('../agents/question-delivery-failure-alert')
    const { ANSWER_NO_RECIPIENT_MESSAGE } = await import('../work-streams/wait-scope')
    const { agentQuestions } = await import('../../db/schema')
    const id = await create()
    const builder = (await getFlow(id))!.attemptAgents['1']!
    await advance(id, 'completed')
    const reviewer = (await getFlow(id))!.attemptAgents['2']!
    const user = await createTestUser({ prefix })
    const now = new Date()
    const answered = async (text: string) => {
      const [row] = await db
        .insert(agentQuestions)
        .values({
          agentId: builder,
          squadId,
          flowWorkStreamId: id,
          flowAttemptId: 1,
          questionData: { questions: [{ id: 'q', type: 'text', question: text }] },
          status: 'answered',
          answer: 'An answer',
          answeredByUserId: user.id,
          answeredAt: now,
          answerDeliveryStatus: 'pending',
          answerDeliveryNextAttemptAt: now,
        })
        .returning()
      return row!
    }
    const nobody = await answered('Nobody left?')
    const managed = await answered('Manager left?')
    // The asker and the agent running the work have both stopped, and the stream has no owner.
    await db
      .update(agents)
      .set({ status: 'terminated' })
      .where(inArray(agents.id, [builder, reviewer]))

    // No squad manager either: refused with its own cause, not recorded as delivered.
    expect(await reconcileQuestionAnswerDeliveriesOnce({ now, questionId: nobody.id })).toMatchObject({ failed: 1 })
    const [refused] = await db.select().from(agentQuestions).where(eq(agentQuestions.id, nobody.id))
    expect(refused!.answerDeliveryStatus).toBe('failed')
    expect(refused!.answerDeliveryLastError).toBe(ANSWER_NO_RECIPIENT_MESSAGE)
    expect(refused!.answerDeliveryForward).toBeNull()
    expect(
      await db
        .select()
        .from(inbox)
        .where(like(inbox.idempotencyKey, `agent-question-answer:v1:${nobody.id}%`))
    ).toEqual([])
    expect((await getAgentQuestion(nobody.id))!.answerDelivery).toMatchObject({
      status: 'failed',
      refusal: 'no-recipient',
      canRetry: false,
    })
    expect(
      questionDeliveryFailureAlertContent({ agentId: builder, lastError: refused!.answerDeliveryLastError })
    ).toContain('nobody was left to receive it')

    // With a live squad manager, the manager receives it.
    const [manager] = await db
      .insert(agents)
      .values({ squadId, agentTypeId: 'manager', status: 'idle', metadata: { name: 'squad-manager' } })
      .returning()
    await db.update(squads).set({ managerAgentId: manager!.id }).where(eq(squads.id, squadId))
    try {
      expect(await reconcileQuestionAnswerDeliveriesOnce({ now, questionId: managed.id })).toMatchObject({
        delivered: 1,
      })
      const [toManager] = await db.select().from(agentQuestions).where(eq(agentQuestions.id, managed.id))
      expect(toManager!.answerDeliveryForward?.recipients).toMatchObject([
        { role: 'manager', agentId: manager!.id, label: 'squad-manager' },
      ])
      const [message] = await db
        .select()
        .from(inbox)
        .where(eq(inbox.idempotencyKey, `agent-question-answer:v1:${managed.id}:forward:${manager!.id}`))
      expect(message!.content).toContain('as the squad manager because the asking agent has stopped')
      expect(message!.content).toContain('first decide whether the answer still applies')
    } finally {
      await db.update(squads).set({ managerAgentId: null }).where(eq(squads.id, squadId))
    }
  })

  test('are still refused once the stream has finished', async () => {
    const { createAgentQuestion, answerAgentQuestion } = await import('../agents/questions')
    const { waitForQuestionAnswerDeliveryDrains } = await import('../agents/question-answer-delivery')
    const { FLOW_WAIT_STREAM_ENDED_MESSAGES } = await import('../work-streams/wait-scope')
    const { agentQuestions } = await import('../../db/schema')
    const id = await create()
    const { agentId: builder, execution } = await runAssignment(id, 1)
    const question = await createAgentQuestion(
      { agentId: builder, executionId: execution.id },
      { questions: [{ id: 'q', type: 'text', question: 'Still needed?' }] }
    )
    await execution.stop()
    await advance(id, 'completed')
    await advance(id, 'approved')
    const stop = spyOn(Agent.prototype, 'tryTerminate').mockResolvedValue(undefined)
    try {
      expect((await finishFlow(id, 2, actor)).status).toBe('done')
    } finally {
      stop.mockRestore()
    }
    await answerAgentQuestion(question.id, 'Too late', (await createTestUser({ prefix })).id)
    await waitForQuestionAnswerDeliveryDrains()
    const [settled] = await db.select().from(agentQuestions).where(eq(agentQuestions.id, question.id))
    expect(settled!.answerDeliveryStatus).toBe('failed')
    expect(settled!.answerDeliveryLastError).toBe(FLOW_WAIT_STREAM_ENDED_MESSAGES.done)
    expect(settled!.answerDeliveryForward).toBeNull()
    const forwards = await db
      .select()
      .from(inbox)
      .where(like(inbox.idempotencyKey, `agent-question-answer:v1:${question.id}:forward:%`))
    expect(forwards).toEqual([])
  })
})

test('an agent cannot complete its step while its own blocking question is open', async () => {
  const { createAgentQuestion, answerAgentQuestion } = await import('../agents/questions')
  const id = await create()
  const { agentId: builder, execution } = await runAssignment(id, 1)
  const question = await createAgentQuestion(
    { agentId: builder, executionId: execution.id },
    { questions: [{ id: 'q', type: 'text', question: 'Which API version?' }] },
    { blocking: true }
  )
  expect(question.openedWaitWorkStreamIds).toEqual([id])
  await expect(advance(id, 'completed')).rejects.toThrow('Resolve the waits blocking this attempt')
  expect((await getFlow(id))!.state.activeAttemptId).toBe(1)
  await answerAgentQuestion(question.id, 'v2', (await createTestUser({ prefix })).id)
  await execution.stop()
  await advance(id, 'completed')
  expect((await getFlow(id))!.state.attempts[0]!.status).toBe('completed')
})

// Regression: approving makes the reviewer the delivery participant, and its attempt is then
// completed, not running. A question it asked on that attempt ("should I merge?") was treated as
// belonging to a superseded attempt: the accepted answer was never delivered, retrying could not
// help, and a blocking question asked after approving was refused outright.
test('the delivery participant can ask on the attempt it delivers from, and receives the answers', async () => {
  const { createAgentQuestion, answerAgentQuestion } = await import('../agents/questions')
  const { waitForQuestionAnswerDeliveryDrains } = await import('../agents/question-answer-delivery')
  const { isCurrentQuestionAttempt, isCurrentWaitAttempt, lockFlowInboxDelivery } =
    await import('../work-streams/wait-scope')
  const { agentQuestions } = await import('../../db/schema')
  const id = await create('active')
  await advance(id, 'completed')
  const run = (await getFlow(id))!
  const builder = run.attemptAgents['1']!
  const reviewer = run.attemptAgents['2']!
  const agent = await Agent.mustFind(reviewer)
  const execution = await agent.queueExecution({ message: 'Review the change' })
  const [handoff] = await db
    .select()
    .from(inbox)
    .where(eq(inbox.idempotencyKey, `flow:${id}:2`))
  await db.insert(chatMessages).values({
    agentId: reviewer,
    role: 'human',
    content: 'Review the change',
    pending: false,
    metadata: {
      source: 'inbox',
      inboxMessageIds: [handoff!.id],
      executionId: execution.id,
      consumedAt: execution.startedAt.toISOString(),
    },
  })
  // Asked without blocking while the review attempt still runs, then the reviewer approves.
  const early = await createAgentQuestion(
    { agentId: reviewer, executionId: execution.id },
    { questions: [{ id: 'merge', type: 'text', question: 'Should I merge once CI passes?' }] }
  )
  await advance(id, 'approved')
  expect((await getFlow(id))!.state.status).toBe('completion-ready')
  expect(await isCurrentQuestionAttempt(db, id, 2, reviewer)).toBe(true)
  // Only the delivery participant's own attempt: the builder's finished attempt is not current,
  // and nobody else can claim the reviewer's.
  expect(await isCurrentQuestionAttempt(db, id, 1, builder)).toBe(false)
  expect(await isCurrentQuestionAttempt(db, id, 2, builder)).toBe(false)
  // Only for questions: handoffs, wait resolutions and recovery still need a running attempt.
  expect(await isCurrentWaitAttempt(db, id, 2, reviewer)).toBe(false)

  // Asked after approving, in the same turn, and blocking: nothing runs any more, so the wait
  // holds the whole stream.
  const late = await createAgentQuestion(
    { agentId: reviewer, executionId: execution.id },
    { questions: [{ id: 'head', type: 'text', question: 'Which head should I merge?' }] },
    { blocking: true }
  )
  expect(late.openedWaitWorkStreamIds).toEqual([id])
  expect(await listOpenWaits(db, id)).toMatchObject([{ type: 'question', flowAttemptId: null }])
  await execution.stop()

  const user = await createTestUser({ prefix })
  for (const question of [early, late]) {
    await answerAgentQuestion(question.id, 'Yes, merge the approved head', user.id)
    await waitForQuestionAnswerDeliveryDrains()
    const replies = await db.select().from(inbox).where(eq(inbox.recipientId, reviewer))
    const answer = replies.find((message) => (message.metadata as any)?.questionId === question.id)!
    expect(answer).toBeDefined()
    expect(await isCurrentFlowMessage(answer)).toBe(true)
    await db.transaction((tx) => lockFlowInboxDelivery(tx, reviewer, [answer.id]))
    const [settled] = await db.select().from(agentQuestions).where(eq(agentQuestions.id, question.id))
    expect(settled!.answerDeliveryStatus).not.toBe('failed')
  }
  expect(await listOpenWaits(db, id)).toHaveLength(0)

  // A rework replaces the attempt: it stops being current like any superseded attempt.
  const ready = (await getFlow(id))!
  await advanceFlow(
    id,
    { action: 'rework', expectedVersion: ready.version, attemptId: 2, feedback: 'CI failed on the current head' },
    randomUUID(),
    { type: 'agent', agentId: reviewer, squadId }
  )
  expect(await isCurrentQuestionAttempt(db, id, 2, reviewer)).toBe(false)
  expect(await isCurrentQuestionAttempt(db, id, 3, reviewer)).toBe(true)
})

// Regression: finishing keeps the flow run's completion-ready state, so the delivery participant's
// attempt stayed "current" after the stream was done. An unread answer to its merge question then
// counted as executable squad demand forever and raised a false stall alert.
test('finishing the stream ends the delivery participant question currency', async () => {
  const { createAgentQuestion } = await import('../agents/questions')
  const {
    FLOW_WAIT_STREAM_ENDED_MESSAGES,
    FlowWaitStreamEndedError,
    FlowWaitSupersededError,
    isCurrentQuestionAttempt,
    lockFlowInboxDelivery,
  } = await import('../work-streams/wait-scope')
  const definition = structuredClone(flow)
  definition.completion.mode = 'deliverable'
  const id = await create('active', definition)
  await advance(id, 'completed')
  const reviewer = (await getFlow(id))!.attemptAgents['2']!
  const execution = await (await Agent.mustFind(reviewer)).queueExecution({ message: 'Review the change' })
  expect(execution.flowContext).toMatchObject({ workStreamId: id, attemptId: 2 })
  const question = await createAgentQuestion(
    { agentId: reviewer, executionId: execution.id },
    { questions: [{ id: 'merge', type: 'text', question: 'Should I merge once CI passes?' }] }
  )
  await advance(id, 'approved')
  await execution.stop()
  const [answer] = await db
    .insert(inbox)
    .values({
      recipientType: 'agent',
      recipientId: reviewer,
      senderType: 'user',
      content: 'Yes, merge it',
      deliveryMode: 'steer',
      metadata: { source: 'agent-question-answer', questionId: question.id },
      idempotencyKey: `agent-question-answer:v1:${question.id}`,
    })
    .returning()
  expect(await isCurrentQuestionAttempt(db, id, 2, reviewer)).toBe(true)
  expect(await isCurrentFlowMessage(answer!)).toBe(true)

  const stop = spyOn(Agent.prototype, 'tryTerminate').mockResolvedValue(undefined)
  try {
    expect((await finishFlow(id, 2, actor)).status).toBe('done')
  } finally {
    stop.mockRestore()
  }
  // The flow run is left completion-ready; only the stream status records the finish.
  expect((await getFlow(id))!.state.status).toBe('completion-ready')
  expect(await isCurrentQuestionAttempt(db, id, 2, reviewer)).toBe(false)
  expect(await isCurrentFlowMessage(answer!)).toBe(false)
  // Refused as superseded (terminal, no wake), with the finished stream as the recorded cause.
  const refused = await db.transaction((tx) => lockFlowInboxDelivery(tx, reviewer, [answer!.id])).catch((e) => e)
  expect(refused).toBeInstanceOf(FlowWaitSupersededError)
  expect(refused).toBeInstanceOf(FlowWaitStreamEndedError)
  expect(refused.message).toBe(FLOW_WAIT_STREAM_ENDED_MESSAGES.done)
})

test('only completed PR workflows with a linked change and event routing suppress idle nudges', async () => {
  const definition = structuredClone(flow)
  definition.completion = { mode: 'reviewed-merge', followChanges: true }
  const id = await create('active', definition)
  const metadata = { codeHost: { integration: 'github', repository: 'owner/repo', changeRequest: { number: 1 } } }
  expect((await externalDeliveryStreamIds(db, [{ id, metadata }])).size).toBe(0)
  await advance(id, 'completed')
  await advance(id, 'approved')
  expect((await externalDeliveryStreamIds(db, [{ id, metadata }])).has(id)).toBe(true)
  expect((await externalDeliveryStreamIds(db, [{ id, metadata: {} }])).size).toBe(0)
  expect(
    (
      await externalDeliveryStreamIds(db, [
        { id, metadata: { codeHost: { integration: 'github', repository: 'owner/repo' } } },
      ])
    ).size
  ).toBe(0)
})

test('action center human gates use review permission and assigned reviewer filter', async () => {
  const definition = structuredClone(flow)
  definition.steps[0] = {
    id: 'build',
    kind: 'human-approval',
    approver: 'assigned-reviewers',
    instructions: 'Approve scope',
    output: 'Decision',
    outcomes: { completed: { next: 'review' } },
  }
  const id = await create('active', definition)
  const reviewer = await createTestUser({ prefix })
  const responder = await createTestUser({ prefix })
  const reviewRole = await createTestRole({ prefix, permissions: ['actions:read', 'workstreams:review'] })
  const responseRole = await createTestRole({ prefix, permissions: ['actions:read', 'workstreams:respond'] })
  await assignRole({ userId: reviewer.id, roleId: reviewRole.id, scope: 'squad', squadId })
  await assignRole({ userId: responder.id, roleId: responseRole.id, scope: 'squad', squadId })
  const action = (await listPendingActions()).find((a) => 'workStreamId' in a.data && a.data.workStreamId === id)!
  // The card names who decides the gate, so it can say why a viewer may not.
  expect((action.data as import('@ficus/shared').WorkStreamActionData).wait.workflowGateApprover).toBe(
    'assigned-reviewers'
  )
  const openDefinition = structuredClone(definition)
  openDefinition.steps[0] = { ...definition.steps[0]!, approver: 'reviewers' } as (typeof definition.steps)[number]
  const openId = await create('active', openDefinition)
  const openAction = (await listPendingActions()).find(
    (a) => 'workStreamId' in a.data && a.data.workStreamId === openId
  )!
  expect((openAction.data as import('@ficus/shared').WorkStreamActionData).wait.workflowGateApprover).toBe('reviewers')
  const context = { attention: EMPTY_USER_ATTENTION }
  expect(await evaluatePendingAction({ type: 'user', userId: reviewer.id }, action, context)).toEqual({
    visible: true,
    canRespond: true,
  })
  expect(await evaluatePendingAction({ type: 'user', userId: responder.id }, action, context)).toEqual({
    visible: true,
    canRespond: false,
  })
  const hold = await openWait(db, {
    workStreamId: id,
    type: 'manual',
    actor: 'owner',
    scope: 'stream',
    message: 'Wait for the staging prerequisite.',
  })
  const findAction = async () =>
    (await listPendingActions()).filter((a) => 'workStreamId' in a.data && a.data.workStreamId === id)
  expect(await findAction()).toHaveLength(0)
  expect(await evaluatePendingAction({ type: 'user', userId: reviewer.id }, action, context)).toEqual({
    visible: false,
    canRespond: false,
  })
  const gateRun = (await getFlow(id))!
  await expect(
    advanceFlow(
      id,
      {
        action: 'complete',
        expectedVersion: gateRun.version,
        attemptId: gateRun.state.activeAttemptId,
        outcome: 'completed',
        evidence: '',
      },
      randomUUID(),
      { type: 'user', userId: reviewer.id }
    )
  ).rejects.toThrow('Resolve the waits')
  await db.update(workStreamWaits).set({ actor: 'manager' }).where(eq(workStreamWaits.id, hold.wait.id))
  expect(await findAction()).toHaveLength(0)
  expect(await evaluatePendingAction({ type: 'user', userId: reviewer.id }, action, context)).toEqual({
    visible: false,
    canRespond: false,
  })
  const question = await openWait(db, {
    workStreamId: id,
    type: 'manual',
    actor: 'human',
    scope: 'stream',
    message: 'Provide the staging credential.',
  })
  const questionActions = await findAction()
  expect(questionActions.map((a) => (a.data as { waitId: string }).waitId)).toEqual([question.wait.id])
  // Only a workflow gate names an approver.
  expect((questionActions[0]!.data as import('@ficus/shared').WorkStreamActionData).wait).not.toHaveProperty(
    'workflowGateApprover'
  )
  await closeOpenWaits(db, { workStreamId: id, waitId: question.wait.id }, 'cleared')
  await closeOpenWaits(db, { workStreamId: id, waitId: hold.wait.id }, 'cleared')
  expect((await findAction()).map((a) => (a.data as { waitId: string }).waitId)).toEqual([
    (action.data as { waitId: string }).waitId,
  ])
  await db
    .update(workStreams)
    .set({ assignedReviewerIds: [responder.id] })
    .where(eq(workStreams.id, id))
  expect((await evaluatePendingAction({ type: 'user', userId: reviewer.id }, action, context)).canRespond).toBe(false)
})

test('an assigned-reviewers gate falls back to the owner and admins only while no assigned reviewer is active', async () => {
  const definition = structuredClone(flow)
  definition.steps[0] = {
    id: 'build',
    kind: 'human-approval',
    approver: 'assigned-reviewers',
    instructions: 'Approve scope',
    output: 'Decision',
    outcomes: { completed: { next: 'review' } },
  }
  const id = await create('active', definition)
  const reviewRole = await createTestRole({ prefix, permissions: ['actions:read', 'workstreams:review'] })
  const first = await createTestUser({ prefix })
  const second = await createTestUser({ prefix })
  const requester = await createTestUser({ prefix })
  const other = await createTestUser({ prefix })
  const admin = await createTestAdmin({ prefix })
  const requesterReadRole = await createTestRole({ prefix, permissions: ['actions:read', 'workstreams:read'] })
  await assignRole({ userId: requester.id, roleId: requesterReadRole.id, scope: 'squad', squadId })
  for (const user of [first, other])
    await assignRole({ userId: user.id, roleId: reviewRole.id, scope: 'squad', squadId })
  // The second reviewer's own role, so it can lose the permission without touching the others.
  const secondRole = await createTestRole({ prefix, permissions: ['actions:read', 'workstreams:review'] })
  const secondAssignment = await assignRole({ userId: second.id, roleId: secondRole.id, scope: 'squad', squadId })
  await db
    .update(workStreams)
    .set({ assignedReviewerIds: [first.id, second.id], requestingUserId: requester.id })
    .where(eq(workStreams.id, id))
  const stream = { id, squadId, assignedReviewerIds: [first.id, second.id], requestingUserId: requester.id }
  const inactive = async () => (await loadInactiveAssignedReviewers([stream])).get(id) ?? []
  const getAction = async () =>
    (await listPendingActions()).find((a) => 'workStreamId' in a.data && a.data.workStreamId === id)!
  const action = await getAction()
  expect(action.data).not.toHaveProperty('noActiveAssignedReviewer')
  const context = { attention: EMPTY_USER_ATTENTION }
  const canRespond = async (userId: string) =>
    (await evaluatePendingAction({ type: 'user', userId }, action, context)).canRespond
  const getViewerAction = async (userId: string) =>
    (await listPendingActionsForIdentity({ type: 'user', userId })).find((candidate) => candidate.id === action.id)!
  const command = (version: number) => ({
    action: 'complete' as const,
    expectedVersion: version,
    attemptId: 1,
    outcome: 'completed',
    evidence: '',
  })
  const setDisabled = async (userId: string, disabled: boolean) => {
    await db
      .update(users)
      .set({ disabledAt: disabled ? new Date() : null })
      .where(eq(users.id, userId))
    invalidatePermissionCache()
  }

  // Everyone active: only the assigned reviewers decide.
  expect(await inactive()).toEqual([])
  expect(await canRespond(first.id)).toBe(true)
  for (const user of [requester, admin, other]) expect(await canRespond(user.id)).toBe(false)

  // A deactivated account is inactive; one of two inactive opens no fallback.
  await setDisabled(first.id, true)
  expect(await inactive()).toEqual([first.id])
  for (const user of [requester, admin]) expect(await canRespond(user.id)).toBe(false)

  // Removed from the squad (its squad role taken away): now none is active, so the owner and admins decide.
  await db.delete(roleAssignments).where(eq(roleAssignments.id, secondAssignment))
  invalidatePermissionCache()
  expect(await inactive()).toEqual([first.id, second.id])
  expect((await getAction()).data).toHaveProperty('noActiveAssignedReviewer', true)
  // Requesting the stream is not enough: the fallback requires squad review permission.
  const requesterIdentity = { type: 'user', userId: requester.id } as const
  const adminIdentity = { type: 'user', userId: admin.id } as const
  const noReview = await getViewerAction(requester.id)
  expect(noReview.canRespond).toBe(false)
  expect(noReview).not.toHaveProperty('workflowGateFallbackBasis')
  await expect(advanceFlow(id, command(0), randomUUID(), requesterIdentity)).rejects.toMatchObject({ status: 403 })
  expect((await evaluatePendingAction(actor, action, context)).canRespond).toBe(false)
  await expect(advanceFlow(id, command(0), randomUUID(), actor)).rejects.toMatchObject({ status: 403 })
  await expect(advanceFlow(id, command(1), randomUUID(), adminIdentity)).rejects.toMatchObject({
    status: 409,
    message: 'Stale flow version',
  })
  await assignRole({ userId: requester.id, roleId: reviewRole.id, scope: 'squad', squadId })
  expect(await getViewerAction(requester.id)).toMatchObject({ canRespond: true, workflowGateFallbackBasis: 'owner' })
  expect(await getViewerAction(admin.id)).toMatchObject({ canRespond: true, workflowGateFallbackBasis: 'admin' })
  expect(await getViewerAction(other.id)).not.toHaveProperty('workflowGateFallbackBasis')
  expect(await canRespond(requester.id)).toBe(true)
  expect(await canRespond(admin.id)).toBe(true)
  expect(await canRespond(other.id)).toBe(false)

  // Reactivated: the fallback ends.
  await setDisabled(first.id, false)
  expect(await inactive()).toEqual([second.id])
  expect((await getAction()).data).not.toHaveProperty('noActiveAssignedReviewer')
  expect(await getViewerAction(requester.id)).not.toHaveProperty('workflowGateFallbackBasis')
  expect(await getViewerAction(first.id)).not.toHaveProperty('workflowGateFallbackBasis')
  expect(await canRespond(requester.id)).toBe(false)
  expect(await canRespond(admin.id)).toBe(false)
  await expect(advanceFlow(id, command(0), randomUUID(), adminIdentity)).rejects.toMatchObject({
    status: 403,
    message: 'This step requires its designated human approver',
  })
  expect((await getFlow(id))!.version).toBe(0)

  // Back in the squad, but its role lost the review permission: inactive again.
  await assignRole({ userId: second.id, roleId: secondRole.id, scope: 'squad', squadId })
  expect(await inactive()).toEqual([])
  await db
    .update(roles)
    .set({ permissions: ['actions:read'] })
    .where(eq(roles.id, secondRole.id))
  invalidatePermissionCache()
  expect(await inactive()).toEqual([second.id])

  // A deleted account counts as inactive too.
  const gone = { ...stream, assignedReviewerIds: [randomUUID()] }
  expect((await loadInactiveAssignedReviewers([gone])).get(id)).toEqual(gone.assignedReviewerIds)

  // With both inactive again, the server enforces the same fallback on the decision itself.
  await setDisabled(first.id, true)
  await expect(advanceFlow(id, command(0), randomUUID(), { type: 'user', userId: other.id })).rejects.toThrow(
    'designated human approver'
  )
  await advanceFlow(id, command(0), randomUUID(), { type: 'user', userId: requester.id })
  expect((await getFlow(id))!.state.attempts[0]!.status).not.toBe('running')
})

test('a worker without a participant tier runs the snapshot model as the workflow model, not an agent override', async () => {
  const id = await create('active')
  const binding = (await bindings(id))[0]!
  expect(binding.agentSnapshot).toMatchObject({ model: 'anthropic:claude-sonnet-4-5', tier: null })
  const worker = await Agent.mustFind(binding.agentId)
  expect(worker.modelOverride).toBeNull()
  expect(await worker.describeModel()).toEqual({
    chain: 'anthropic:claude-sonnet-4-5',
    source: { kind: 'workflow-model' },
  })
  expect(await worker.getEffectiveModelSpec()).toBe('anthropic:claude-sonnet-4-5')
})

test('participant tier resolves for each execution without changing the snapshotted role or current runner', async () => {
  const slug = prefix + '-deep'
  const initial = 'anthropic:claude-haiku-4-5'
  const updated = 'anthropic:claude-opus-4-5'
  await db.insert(modelTiers).values({ slug, label: 'Deep fixture', chain: initial })
  try {
    const definition = structuredClone(flow)
    definition.participants.builder!.tier = slug
    const id = await create('queued', definition)
    expect((await getFlow(id))!.participantSnapshots.builder).toMatchObject({ id: agentTypeId, model: '', tier: slug })
    expect((await getFlow(id))!.participantSnapshots.reviewer!.model).toBe('anthropic:claude-sonnet-4-5')
    await db.update(modelTiers).set({ chain: updated }).where(eq(modelTiers.slug, slug))
    await db.update(workStreams).set({ status: 'active' }).where(eq(workStreams.id, id))
    await ensureFlowDispatch(id)
    const binding = (await bindings(id))[0]!
    expect(binding.agentSnapshot).toMatchObject({ model: '', tier: slug })
    const worker = await Agent.mustFind(binding.agentId)
    expect(worker.modelOverride).toBeNull()
    const runningType = (await flowAgentType(worker.id))!
    expect(runningType.model).toBe(updated)
    expect(await worker.getEffectiveModelSpec(runningType.model)).toBe(updated)
    // Callers without the runner's type (compaction, reset, provider auto-restart, the info tab)
    // resolve the participant's tier, not the agent type's own model.
    expect(await worker.getEffectiveModelSpec()).toBe(updated)
    expect(await worker.describeModel()).toEqual({
      chain: updated,
      source: { kind: 'workflow-tier', tier: slug, tierLabel: 'Deep fixture' },
    })
    await db.update(modelTiers).set({ chain: initial }).where(eq(modelTiers.slug, slug))
    expect(runningType.model).toBe(updated)
    expect((await flowAgentType(worker.id))!.model).toBe(initial)
    expect(await worker.getEffectiveModelSpec()).toBe(initial)
    expect((await flowAgentType(worker.id))!.systemPrompt).toBe('Shared role expertise and operational guidance')
    // A person's tier override on the worker wins over the participant tier.
    await worker.update({ tierOverride: overrideTier })
    expect(await worker.getEffectiveModelSpec(runningType.model)).toBe('anthropic:claude-haiku-4-5')
    expect((await worker.describeModel()).source.kind).toBe('agent-tier-override')
    await worker.update({ tierOverride: null })
    await db.update(modelTiers).set({ disabled: true }).where(eq(modelTiers.slug, slug))
    await expect(flowAgentType(worker.id)).rejects.toThrow('does not exist or is disabled')
    await expect(worker.getEffectiveModelSpec()).rejects.toThrow('does not exist or is disabled')
  } finally {
    await db.delete(modelTiers).where(eq(modelTiers.slug, slug))
  }
})

test('workflow tier overrides reject missing and disabled tiers without falling back', async () => {
  const definition = structuredClone(flow)
  const slug = prefix + '-disabled'
  definition.participants.builder!.tier = slug
  await expect(create('queued', definition)).rejects.toThrow('does not exist or is disabled')
  await db
    .insert(modelTiers)
    .values({ slug, label: 'Disabled fixture', chain: 'anthropic:claude-haiku-4-5', disabled: true })
  try {
    await expect(create('queued', definition)).rejects.toThrow('does not exist or is disabled')
  } finally {
    await db.delete(modelTiers).where(eq(modelTiers.slug, slug))
  }
})

test('completion-ready rework is authorized, idempotent, tracked, and respects unrelated waits', async () => {
  const definition = structuredClone(flow)
  definition.completion.mode = 'review-approval'
  const id = await create('active', definition)
  await advance(id, 'completed')
  await advance(id, 'approved')
  const ready = (await getFlow(id))!
  const command = {
    action: 'rework',
    expectedVersion: ready.version,
    attemptId: 2,
    feedback: 'CI literal-type failure on current head',
  }
  await expect(
    advanceFlow(id, command, randomUUID(), { type: 'agent', agentId: ready.attemptAgents['1']!, squadId })
  ).rejects.toThrow(
    `Only the delivery participant (agent ${ready.attemptAgents['2']}), a delivery approver while final delivery approval is open, or a flow manager can request rework. The request must reference attempt 2 (step review), the latest completed agent attempt.`
  )
  const { wait } = await openWait(db, {
    workStreamId: id,
    type: 'manual',
    scope: 'stream',
    message: 'Operator maintenance',
  })
  await expect(advanceFlow(id, command, randomUUID(), actor)).rejects.toThrow('Resolve the waits')
  expect((await listOpenWaits(db, id)).some((w) => w.id === wait.id)).toBe(true)
  await closeOpenWaits(db, { waitId: wait.id }, 'cleared')
  const requestId = randomUUID()
  const result = await advanceFlow(id, command, requestId, {
    type: 'agent',
    agentId: ready.attemptAgents['2']!,
    squadId,
  })
  expect(
    await advanceFlow(id, command, requestId, { type: 'agent', agentId: ready.attemptAgents['2']!, squadId })
  ).toEqual(result)
  expect(result.stateStatus).toBe('running')
  const run = (await getFlow(id))!
  expect(run.state.attempts).toHaveLength(3)
  expect(run.attemptAgents['3']).toBe(ready.attemptAgents['2'])
  expect(await listOpenWaits(db, id)).toHaveLength(0)
  expect(result.assignments?.[0]).toMatchObject({ attemptId: 3, stepId: 'review', version: result.version })
  expect(result.assignments?.[0]?.content).toContain('CI literal-type failure')
  expect((await messages(id)).some((m) => m.metadata?.attemptId === 3)).toBe(false)
  await ensureFlowDispatch(id)
  expect((await messages(id)).some((m) => m.metadata?.attemptId === 3)).toBe(false)
  await advance(id, 'changes-requested')
  await advance(id, 'completed')
  await advance(id, 'approved')
  expect((await getFlow(id))!.state.status).toBe('completion-ready')
  expect(await listOpenWaits(db, id)).toHaveLength(1)
})

test('the delivery participant can rework the changeEventsTo attempt another agent owns; others are refused with directions', async () => {
  const definition = structuredClone(flow)
  definition.completion.mode = 'deliverable'
  definition.completion.changeEventsTo = { step: 'build' }
  const id = await create('active', definition)
  await advance(id, 'completed')
  await advance(id, 'approved')
  const ready = (await getFlow(id))!
  expect(ready.state.status).toBe('completion-ready')
  const builder = ready.attemptAgents['1']!
  const reviewer = ready.attemptAgents['2']!
  expect(builder).not.toBe(reviewer)
  const other = (await getFlow(await create()))!.attemptAgents['1']!
  const rework = (attemptId: number) => ({
    action: 'rework',
    expectedVersion: ready.version,
    attemptId,
    feedback: 'Merge the moved base branch before the pull request opens',
  })
  const as = (agentId: string) => ({ type: 'agent' as const, agentId, squadId })

  // An agent that is neither the delivery participant nor the attempt owner is still refused, and told who may act.
  await expect(advanceFlow(id, rework(1), randomUUID(), as(other))).rejects.toMatchObject({
    status: 403,
    message:
      `Only the delivery participant (agent ${reviewer}), the agent that owns attempt 1 (agent ${builder}), ` +
      'a delivery approver while final delivery approval is open, or a flow manager can request rework. ' +
      'The request must reference attempt 1 (step build), the latest completed attempt of step build (completion.changeEventsTo).',
  })
  // The delivery participant referencing its own review attempt is told which attempt to send.
  await expect(advanceFlow(id, rework(2), randomUUID(), as(reviewer))).rejects.toMatchObject({
    status: 409,
    message:
      'Rework must reference attempt 1 (step build), the latest completed attempt of step build (completion.changeEventsTo); this request referenced attempt 2.',
  })
  expect((await getFlow(id))!.version).toBe(ready.version)

  const result = await advanceFlow(id, rework(1), randomUUID(), as(reviewer))
  expect(result.stateStatus).toBe('running')
  const run = (await getFlow(id))!
  expect(run.state.attempts[2]).toMatchObject({ id: 3, stepId: 'build', sourceAttemptIds: [1] })
  expect(run.attemptAgents['3']).toBe(builder)
  await advance(id, 'completed')
  await advance(id, 'approved')
  const again = (await getFlow(id))!
  expect(again.state.status).toBe('completion-ready')
  // The owner of the referenced attempt keeps the right to request rework.
  expect(
    (
      await advanceFlow(
        id,
        { ...rework(3), expectedVersion: again.version, feedback: 'CI failed on the new head' },
        randomUUID(),
        as(builder)
      )
    ).stateStatus
  ).toBe('running')
})

test('a human who can approve delivery can send it back, but only while delivery approval is open', async () => {
  const user = await createTestUser({ prefix })
  const role = await createTestRole({ prefix, permissions: ['workstreams:respond'] })
  await assignRole({ userId: user.id, roleId: role.id, scope: 'squad', squadId })
  const approver = { type: 'user' as const, userId: user.id }
  const readyFlow = async (mode: WorkflowDefinition['completion']['mode']) => {
    const definition = structuredClone(flow)
    definition.completion.mode = mode
    const id = await create('active', definition)
    await advance(id, 'completed')
    await advance(id, 'approved')
    const ready = (await getFlow(id))!
    const command = {
      action: 'rework',
      expectedVersion: ready.version,
      attemptId: workflowReworkAttempt(ready.state)!.id,
      feedback: 'The summary misses the migration risk',
    }
    return { id, command }
  }

  const unreviewed = await readyFlow('deliverable')
  await expect(advanceFlow(unreviewed.id, unreviewed.command, randomUUID(), approver)).rejects.toThrow(
    'delivery approver'
  )

  const reviewed = await readyFlow('review-approval')
  const [delivery] = await listOpenWaits(db, reviewed.id)
  expect(delivery!.resolutionHandler).toBe('workflow')
  const result = await advanceFlow(reviewed.id, reviewed.command, randomUUID(), approver)
  expect(result.stateStatus).toBe('running')
  expect(await listOpenWaits(db, reviewed.id)).toHaveLength(0)
  const [closed] = await db.select().from(workStreamWaits).where(eq(workStreamWaits.id, delivery!.id))
  expect(closed).toMatchObject({ resolution: 'sent_back', resolutionNote: 'The summary misses the migration risk' })
})

test('parked completion-ready rework clears delivery review but waits for capacity admission', async () => {
  const { parkWorkStream, promoteEligibleQueuedStreams } = await import('../work-streams/admission')
  const definition = structuredClone(flow)
  definition.completion.mode = 'review-approval'
  const id = await create('active', definition)
  await advance(id, 'completed')
  await advance(id, 'approved')
  const ready = (await getFlow(id))!
  await parkWorkStream(id)
  expect((await WorkStream.mustFind(id)).status).toBe('queued')
  const [squad] = await db.select().from(squads).where(eq(squads.id, squadId))
  await create('active') // Own a competing slot even when this test runs alone.
  await db.update(squads).set({ maxConcurrentWorkStreams: 1 }).where(eq(squads.id, squadId))
  try {
    const result = await advanceFlow(
      id,
      {
        action: 'rework',
        expectedVersion: ready.version,
        attemptId: 2,
        feedback: 'CI needs correction after delivery was parked',
      },
      randomUUID(),
      { type: 'agent', agentId: ready.attemptAgents['2']!, squadId }
    )
    expect(result.stateStatus).toBe('running')
    expect(result.assignments).toBeUndefined()
    expect((await WorkStream.mustFind(id)).status).toBe('queued')
    expect((await getFlow(id))!.attemptAgents['3']).toBeUndefined()
    expect(await listOpenWaits(db, id)).toHaveLength(0)
    await db.update(squads).set({ maxConcurrentWorkStreams: null }).where(eq(squads.id, squadId))
    await promoteEligibleQueuedStreams(squadId)
    expect((await WorkStream.mustFind(id)).status).toBe('active')
    expect((await getFlow(id))!.attemptAgents['3']).toBe(ready.attemptAgents['2'])
    expect((await messages(id)).find((m) => m.metadata?.attemptId === 3)?.recipientId).toBe(ready.attemptAgents['2'])
  } finally {
    await db
      .update(squads)
      .set({ maxConcurrentWorkStreams: squad!.maxConcurrentWorkStreams })
      .where(eq(squads.id, squadId))
  }
})

test('same-agent step transitions return durable assignments without inbox duplicates, including racing retries', async () => {
  const definition = structuredClone(flow)
  definition.steps[1] = {
    ...(definition.steps[1] as Extract<WorkflowStep, { kind: 'agent' }>),
    kind: 'agent',
    participant: 'builder',
  }
  const id = await create('active', definition)
  const initial = (await getFlow(id))!
  const worker = { type: 'agent' as const, agentId: initial.attemptAgents['1']!, squadId }
  const requestId = randomUUID()
  const command = {
    action: 'complete',
    expectedVersion: initial.version,
    attemptId: 1,
    outcome: 'completed',
    evidence: 'Build checks passed',
  }
  const [first, retry] = await Promise.all([
    advanceFlow(id, command, requestId, worker),
    advanceFlow(id, command, requestId, worker),
  ])
  expect(retry).toEqual(first)
  expect(first.assignments).toHaveLength(1)
  expect(first.assignments![0]).toMatchObject({ workStreamId: id, stepId: 'review', attemptId: 2, version: 1 })
  expect(first.assignments![0]!.content).toContain('Build checks passed')
  expect(await messages(id)).toHaveLength(1) // Only the original assignment.
  expect(await bindings(id)).toHaveLength(1)
  await db.update(workStreams).set({ title: 'Changed after response' }).where(eq(workStreams.id, id))
  await ensureFlowDispatch(id)
  expect(await advanceFlow(id, command, requestId, worker)).toEqual(first)
  expect(await messages(id)).toHaveLength(1)
  expect((await getFlow(id))!.state.attempts[1]!.responseAssignment).toMatchObject({
    requestId,
    agentId: worker.agentId,
  })
  const correction = await advanceFlow(
    id,
    {
      action: 'complete',
      expectedVersion: 1,
      attemptId: 2,
      outcome: 'changes-requested',
      evidence: 'Correct the literal type',
    },
    randomUUID(),
    worker
  )
  expect(correction.assignments?.[0]).toMatchObject({ attemptId: 3, stepId: 'build' })
  expect(correction.assignments?.[0]?.content).toContain('Correct the literal type')
  await ensureFlowDispatch(id)
  expect(await messages(id)).toHaveLength(1)
  expect(await advanceFlow(id, command, requestId, worker)).toEqual(first)
})

test.each(['different-participant', 'fresh-session'] as const)(
  'a %s handoff still notifies the receiving agent',
  async (mode) => {
    const definition = structuredClone(flow)
    if (mode === 'fresh-session') {
      definition.participants.builder!.session = 'fresh-per-attempt'
      definition.steps[1] = {
        ...(definition.steps[1] as Extract<WorkflowStep, { kind: 'agent' }>),
        kind: 'agent',
        participant: 'builder',
      }
    }
    const id = await create('active', definition)
    const initial = (await getFlow(id))!
    const caller = initial.attemptAgents['1']!
    const result = await advanceFlow(
      id,
      { action: 'complete', expectedVersion: 0, attemptId: 1, outcome: 'completed', evidence: 'Ready' },
      randomUUID(),
      { type: 'agent', agentId: caller, squadId }
    )
    expect(result.assignments).toBeUndefined()
    const next = (await getFlow(id))!.attemptAgents['2']!
    expect(next).not.toBe(caller)
    expect((await messages(id)).find((m) => m.metadata?.attemptId === 2)?.recipientId).toBe(next)
  }
)

test('a self-handoff in a parallel branch stays durable while an earlier sibling remains active', async () => {
  const definition = parallelDefinition()
  definition.steps.find((step) => step.id === 'qa')!.outcomes.completed = { next: 'qa-followup' }
  definition.steps.push(
    workflowStepSchema.parse({
      id: 'qa-followup',
      participant: 'worker',
      instructions: 'Follow up QA',
      output: 'Evidence',
      outcomes: { completed: { next: 'deliver' } },
    })
  )
  const id = await create('active', definition)
  await completeStep(id, 'execute')
  const run = (await getFlow(id))!
  const qa = run.state.attempts.find((attempt) => attempt.stepId === 'qa')!
  const worker = { type: 'agent' as const, agentId: run.attemptAgents[String(qa.id)]!, squadId }
  const result = await advanceFlow(
    id,
    { action: 'complete', expectedVersion: run.version, attemptId: qa.id, outcome: 'completed', evidence: 'QA passed' },
    randomUUID(),
    worker
  )
  expect(result.assignments?.[0]).toMatchObject({ stepId: 'qa-followup', attemptId: 4 })
  await ensureFlowDispatch(id)
  expect((await messages(id)).some((message) => message.metadata?.attemptId === 4)).toBe(false)
  expect(activeWorkflowAttempts((await getFlow(id))!.state).map((attempt) => attempt.stepId)).toEqual([
    'security',
    'qa-followup',
  ])
})

describe('live outcome binding', () => {
  test('manager keep updates routing without dispatch or session changes; retries return the original binding', async () => {
    const id = await create()
    await ensureFlowDispatch(id)
    const manager = await createTestUser({ prefix })
    const role = await createTestRole({ prefix, permissions: ['workstreams:revise-flow'] })
    await assignRole({ userId: manager.id, roleId: role.id, scope: 'squad', squadId })
    const managerIdentity = { type: 'user', userId: manager.id } as const
    const initial = (await getFlow(id))!
    const agentId = initial.attemptAgents['1']!
    const worker = { type: 'agent', agentId, squadId } as const
    const binding = await bindings(id)
    const handoffs = await messages(id)
    const dispatchCount = send.mock.calls.length
    const execution = await (await Agent.mustFind(agentId)).queueExecution({ message: 'Preserved conversation' })
    await db
      .insert(chatMessages)
      .values({ agentId, role: 'human', content: 'Initial session context', metadata: { executionId: execution.id } })
    const history = await db.select().from(chatMessages).where(eq(chatMessages.agentId, agentId))
    const step = initial.state.definition.steps[0]!
    const command = {
      action: 'revise',
      expectedVersion: 0,
      attemptId: 1,
      active: 'keep',
      reason: 'Owner waived build',
      operations: [
        {
          op: 'put-step',
          step: {
            ...step,
            instructions: 'Future instructions',
            output: 'Future output',
            outcomes: { ...step.outcomes, waived: { next: 'review' } },
          },
        },
      ],
    }
    const requestId = randomUUID()
    const first = await advanceFlow(id, command, requestId, managerIdentity)
    expect(first.outcomeUpdates).toEqual([
      {
        attemptId: 1,
        stepId: 'build',
        agentId,
        version: 1,
        outcomes: { ...step.outcomes, waived: { next: 'review' } },
      },
    ])
    expect(await advanceFlow(id, command, requestId, managerIdentity)).toEqual(first)
    const kept = (await getFlow(id))!
    expect(kept.state.attempts[0]!.step).toEqual(initial.state.attempts[0]!.step)
    expect(kept.attemptAgents).toEqual(initial.attemptAgents)
    expect(activeOutcomeBindings(kept)).toEqual(first.outcomeUpdates!)
    expect(send.mock.calls.length).toBe(dispatchCount)
    expect(await bindings(id)).toEqual(binding)
    expect(await messages(id)).toEqual(handoffs)
    expect(await db.select().from(chatMessages).where(eq(chatMessages.agentId, agentId))).toEqual(history)
    expect(await isCurrentFlowMessage(handoffs[0]!)).toBe(true)
    await expect(
      advanceFlow(
        id,
        { action: 'complete', expectedVersion: 0, attemptId: 1, outcome: 'completed', evidence: 'Stale' },
        randomUUID(),
        worker
      )
    ).rejects.toThrow('Stale')
    await advanceFlow(
      id,
      {
        ...command,
        expectedVersion: 1,
        operations: [{ op: 'put-step', step: { ...step, outcomes: { waived: { next: 'review' } } } }],
      },
      randomUUID(),
      managerIdentity
    )
    await expect(
      advanceFlow(
        id,
        { action: 'complete', expectedVersion: 2, attemptId: 1, outcome: 'completed', evidence: 'Removed' },
        randomUUID(),
        worker
      )
    ).rejects.toThrow('Unknown outcome')
    expect(await advanceFlow(id, command, requestId, managerIdentity)).toEqual(first)
    await advanceFlow(
      id,
      { action: 'complete', expectedVersion: 2, attemptId: 1, outcome: 'waived', evidence: 'Actual owner waiver' },
      randomUUID(),
      worker
    )
    expect((await getFlow(id))!.state.attempts[1]!.stepId).toBe('review')
    await execution.stop()
  })

  test('limited adaptive workers may revise future outcomes but not any kept active outcomes', async () => {
    const definition = structuredClone(flow)
    definition.routing.mode = 'adaptive'
    const id = await create('active', definition)
    const agentId = (await getFlow(id))!.attemptAgents['1']!
    const worker = { type: 'agent', agentId, squadId } as const
    const command = {
      action: 'revise',
      expectedVersion: 0,
      attemptId: 1,
      active: 'keep',
      reason: 'Attempt to bypass review',
      operations: [
        {
          op: 'put-step',
          step: { ...definition.steps[0]!, outcomes: { completed: { next: 'review' }, waived: { next: 'finish' } } },
        },
      ],
    }
    await expect(advanceFlow(id, command, randomUUID(), worker)).rejects.toThrow('flow management permission')
    expect((await getFlow(id))!.version).toBe(0)
    await advanceFlow(
      id,
      {
        ...command,
        operations: [
          {
            op: 'put-step',
            step: {
              ...definition.steps[1]!,
              outcomes: { ...definition.steps[1]!.outcomes, verified: { next: 'finish' } },
            },
          },
        ],
      },
      randomUUID(),
      worker
    )
    expect((await getFlow(id))!.state.attempts[0]!.effectiveOutcomes).toBeUndefined()
  })

  test('limited adaptive workers cannot remove or widen the delegation allow-list but may narrow it', async () => {
    const definition = structuredClone(flow)
    definition.routing = {
      mode: 'adaptive',
      returnTo: definition.routing.returnTo,
      delegation: 'allowed',
      delegates: [{ agentTypeId: 'architect' }, { agentTypeId: 'general', tiers: ['deep'] }],
    }
    definition.limits.maxDelegations = 2
    const id = await create('active', definition)
    const agentId = (await getFlow(id))!.attemptAgents['1']!
    const worker = { type: 'agent', agentId, squadId } as const
    const revise = (routing: typeof definition.routing) =>
      advanceFlow(
        id,
        {
          action: 'revise',
          expectedVersion: 0,
          attemptId: 1,
          active: 'keep',
          reason: 'Change who may help',
          operations: [{ op: 'set-routing', routing }],
        },
        randomUUID(),
        worker
      )
    const { delegates: _dropped, ...unrestricted } = definition.routing
    for (const routing of [
      unrestricted,
      { ...definition.routing, delegates: [...definition.routing.delegates!, { agentTypeId: 'reviewer' }] },
      { ...definition.routing, delegates: [{ agentTypeId: 'architect', tiers: ['exhaustive'] }] },
      { ...definition.routing, delegates: [{ agentTypeId: 'general', tiers: ['deep', 'exhaustive'] }] },
    ])
      await expect(revise(routing)).rejects.toThrow('delegation policy')
    expect((await getFlow(id))!.version).toBe(0)
    await revise({ ...definition.routing, delegates: [{ agentTypeId: 'architect' }] })
    expect((await getFlow(id))!.state.definition.routing.delegates).toEqual([{ agentTypeId: 'architect' }])
  })

  test('outcome keep preserves waits and human gates; restart explicitly replaces the session and stale token', async () => {
    const id = await create()
    const initial = (await getFlow(id))!
    const oldAgent = initial.attemptAgents['1']!
    const { wait } = await openWait(db, {
      workStreamId: id,
      type: 'manual',
      flowAttemptId: 1,
      message: 'Required input',
    })
    const step = initial.state.definition.steps[0]!
    const gate = {
      id: 'approval',
      kind: 'human-approval',
      approver: 'reviewers',
      instructions: 'Human verdict',
      output: 'Approval',
      outcomes: { approved: { next: 'review' } },
    }
    await advanceFlow(
      id,
      {
        action: 'revise',
        expectedVersion: 0,
        attemptId: 1,
        active: 'keep',
        reason: 'Route through human',
        operations: [
          { op: 'put-step', step: gate },
          { op: 'put-step', step: { ...step, outcomes: { verified: { next: 'approval' } } } },
        ],
      },
      randomUUID(),
      actor
    )
    expect((await listOpenWaits(db, id)).map((w) => w.id)).toEqual([wait.id])
    await expect(advance(id, 'verified')).rejects.toThrow('Resolve the waits')
    await advanceFlow(
      id,
      {
        action: 'revise',
        expectedVersion: 1,
        attemptId: 1,
        active: 'restart',
        reason: 'Deliberate fresh context',
        operations: [{ op: 'set-name', name: 'Restart' }],
      },
      randomUUID(),
      actor
    )
    const restarted = (await getFlow(id))!
    expect(restarted.state.attempts[0]!.status).toBe('canceled')
    expect(restarted.state.attempts[1]!.freshSession).toBe(true)
    expect(restarted.attemptAgents['2']).not.toBe(oldAgent)
    expect(await bindings(id)).toHaveLength(2)
    expect(await listOpenWaits(db, id)).toHaveLength(0)
    await expect(
      advanceFlow(
        id,
        { action: 'complete', expectedVersion: 2, attemptId: 1, outcome: 'verified', evidence: 'Old token' },
        randomUUID(),
        actor
      )
    ).rejects.toThrow('Stale step attempt')
    await advance(id, 'verified', brief)
    const human = (await getFlow(id))!
    expect(human.state.attempts.at(-1)!.stepId).toBe('approval')
    const waits = await listOpenWaits(db, id)
    await advanceFlow(
      id,
      {
        action: 'revise',
        expectedVersion: human.version,
        attemptId: human.state.activeAttemptId,
        active: 'keep',
        reason: 'Alternate human verdict',
        operations: [{ op: 'put-step', step: { ...gate, outcomes: { accepted: { next: 'review' } } } }],
      },
      randomUUID(),
      actor
    )
    expect(await listOpenWaits(db, id)).toEqual(waits)
    await expect(advance(id, 'accepted')).rejects.toThrow('designated human approver')
  })
})

test('live outcome revision reports the affected sibling agent without touching unrelated active work', async () => {
  const definition = parallelDefinition()
  definition.routing.mode = 'adaptive'
  const id = await create('active', definition)
  await completeStep(id, 'execute')
  await ensureFlowDispatch(id)
  const initial = (await getFlow(id))!
  const security = activeWorkflowAttempts(initial.state).find((a) => a.stepId === 'security')!
  const qa = activeWorkflowAttempts(initial.state).find((a) => a.stepId === 'qa')!
  const command = {
    action: 'revise',
    expectedVersion: initial.version,
    attemptId: qa.id,
    active: 'keep',
    reason: 'Accurate security verdict',
    operations: [
      {
        op: 'put-step',
        step: { ...security.step!, outcomes: { ...security.step!.outcomes, waived: { next: 'deliver' } } },
      },
    ],
  }
  const bindingsBefore = await bindings(id)
  const messagesBefore = await messages(id)
  await expect(
    advanceFlow(id, command, randomUUID(), { type: 'agent', agentId: initial.attemptAgents[String(qa.id)]!, squadId })
  ).rejects.toThrow('flow management permission')
  const result = await advanceFlow(id, command, randomUUID(), actor)
  expect(result.outcomeUpdates).toEqual([
    {
      attemptId: security.id,
      stepId: 'security',
      agentId: initial.attemptAgents[String(security.id)],
      version: initial.version + 1,
      outcomes: { ...security.step!.outcomes, waived: { next: 'deliver' } },
    },
  ])
  const revised = (await getFlow(id))!
  expect(revised.state.attempts.find((a) => a.id === qa.id)).toEqual(qa)
  expect(revised.state.joins).toEqual(initial.state.joins)
  expect(revised.attemptAgents).toEqual(initial.attemptAgents)
  expect(await bindings(id)).toEqual(bindingsBefore)
  expect(await messages(id)).toEqual(messagesBefore)
})

test('queued live revision receipts retain unbound identities after admission and dispatch', async () => {
  const id = await create('queued')
  const initial = (await getFlow(id))!
  const step = initial.state.definition.steps[0]!
  const command = {
    action: 'revise',
    expectedVersion: initial.version,
    attemptId: initial.state.activeAttemptId,
    active: 'keep',
    reason: 'Add a truthful verdict while awaiting admission',
    operations: [{ op: 'put-step', step: { ...step, outcomes: { ...step.outcomes, waived: { next: 'review' } } } }],
  }
  const requestId = randomUUID()
  const first = await advanceFlow(id, command, requestId, actor)
  expect(first.outcomeUpdates).toEqual([
    {
      attemptId: 1,
      stepId: 'build',
      agentId: null,
      version: 1,
      outcomes: { ...step.outcomes, waived: { next: 'review' } },
    },
  ])
  // A revision on parked work asks for admission at once, and this squad has a free slot. The receipt
  // still records the identity as unbound: it was decided before admission dispatched the attempt.
  expect((await WorkStream.mustFind(id)).status).toBe('active')
  await ensureFlowDispatch(id)
  const admitted = (await getFlow(id))!
  expect(admitted.attemptAgents['1']).toBeString()
  expect(activeOutcomeBindings(admitted)[0]!.agentId).toBe(admitted.attemptAgents['1']!)
  expect(await advanceFlow(id, command, requestId, actor)).toEqual(first)
  expect(admitted.state.revisions!.at(-1)!.outcomeUpdates).toEqual(first.outcomeUpdates!)
})

test('inline handoff rebinds only its exact running execution and keeps stale question origins rejected', async () => {
  const definition = structuredClone(flow)
  definition.steps[1] = {
    ...(definition.steps[1] as Extract<WorkflowStep, { kind: 'agent' }>),
    kind: 'agent',
    participant: 'builder',
  }
  const id = await create('active', definition)
  const initial = (await getFlow(id))!
  const agentId = initial.attemptAgents['1']!
  const origin = { workStreamId: id, attemptId: 1, stepId: 'build' }
  const [running] = await db.insert(executions).values({ agentId, status: 'running', flowContext: origin }).returning()
  const [stale] = await db.insert(executions).values({ agentId, status: 'completed', flowContext: origin }).returning()
  const [handoff] = await db
    .select()
    .from(inbox)
    .where(eq(inbox.idempotencyKey, `flow:${id}:1`))
  for (const execution of [running!, stale!])
    await db.insert(chatMessages).values({
      agentId,
      role: 'human',
      content: 'Build the deliverable',
      pending: false,
      metadata: {
        source: 'inbox',
        inboxMessageIds: [handoff!.id],
        executionId: execution.id,
        consumedAt: execution.startedAt.toISOString(),
      },
    })
  const result = await advanceFlow(
    id,
    { action: 'complete', expectedVersion: initial.version, attemptId: 1, outcome: 'completed', evidence: 'Verified' },
    randomUUID(),
    { type: 'agent', agentId, squadId }
  )
  expect(result.assignments?.[0]?.attemptId).toBe(2)
  const [rebound] = await db.select().from(executions).where(eq(executions.id, running!.id))
  expect(rebound!.flowContext).toEqual({ workStreamId: id, attemptId: 2, stepId: 'review' })
  expect((await getFlow(id))!.state.attempts[1]!.responseAssignment?.executionId).toBe(running!.id)
  const { createAgentQuestion } = await import('../agents/questions')
  const data = { questions: [{ id: 'layout', type: 'text' as const, question: 'Which layout?' }] }
  await expect(createAgentQuestion({ agentId, executionId: stale!.id }, data, { blocking: true })).rejects.toThrow(
    'superseded'
  )
  const question = await createAgentQuestion({ agentId, executionId: running!.id }, data, { blocking: true })
  expect(question.openedWaitWorkStreamIds).toEqual([id])
  expect((await listOpenWaits(db, id))[0]?.flowAttemptId).toBe(2)
})

test('inline handoff does not rebind an unrelated, stale or ambiguous running execution', async () => {
  for (const [kind, ambiguous] of [
    ['unrelated', false],
    ['stale', false],
    ['same', true],
    ['none', true],
  ] as const) {
    const definition = structuredClone(flow)
    definition.steps[1] = {
      ...(definition.steps[1] as Extract<WorkflowStep, { kind: 'agent' }>),
      kind: 'agent',
      participant: 'builder',
    }
    const id = await create('active', definition)
    const initial = (await getFlow(id))!
    const agentId = initial.attemptAgents['1']!
    const context =
      kind === 'none'
        ? null
        : {
            workStreamId: kind === 'unrelated' ? randomUUID() : id,
            attemptId: kind === 'stale' ? 99 : 1,
            stepId: 'build',
          }
    const [running] = await db
      .insert(executions)
      .values({ agentId, status: 'running', flowContext: context })
      .returning()
    if (ambiguous) await db.insert(executions).values({ agentId, status: 'running', flowContext: context })
    await advanceFlow(
      id,
      {
        action: 'complete',
        expectedVersion: initial.version,
        attemptId: 1,
        outcome: 'completed',
        evidence: 'Verified',
      },
      randomUUID(),
      { type: 'agent', agentId, squadId }
    )
    const [unchanged] = await db.select().from(executions).where(eq(executions.id, running!.id))
    expect(unchanged!.flowContext).toEqual(context)
    expect((await getFlow(id))!.state.attempts[1]!.responseAssignment?.executionId).toBeUndefined()
  }
})

// Regression: after a pull request opened, a delivery execution woken at completion-ready has no flow
// context. When that agent reworked its own attempt inline, the execution kept naming no attempt, so a
// slot it then queued on was unattributable and the stream read Idle instead of Waiting for slot.
test.each([true, false])(
  'completion-ready rework binds delivery execution before a slot wait (version captured: %s)',
  async (captured) => {
    const { executionFlowContext } = await import('./usage')
    const { computeDerivedStates } = await import('../work-streams/derived-state')
    const { slotPools, slotWaiters } = await import('../../db/schema')
    const id = await create('active')
    await advance(id, 'completed')
    await advance(id, 'approved')
    const ready = (await getFlow(id))!
    expect(ready.state.status).toBe('completion-ready')
    const deliverer = ready.attemptAgents['2']!
    const binding = await db.transaction((tx) => executionFlowContext(deliverer, tx))
    expect(binding).toEqual({ workStreamId: id, attemptId: 2, stepId: 'review', deliveryVersion: ready.version })
    const startedAt = new Date(Date.now() - 60_000)
    const [delivery] = await db
      .insert(executions)
      .values({ agentId: deliverer, status: 'running', startedAt, flowContext: captured ? binding : null })
      .returning()
    const result = await advanceFlow(
      id,
      { action: 'rework', expectedVersion: ready.version, attemptId: 2, feedback: 'CI failed on the current head' },
      randomUUID(),
      { type: 'agent', agentId: deliverer, squadId }
    )
    expect(result.assignments?.[0]).toMatchObject({ attemptId: 3, stepId: 'review' })
    expect((await getFlow(id))!.attemptAgents['3']).toBe(deliverer)
    const [rebound] = await db.select().from(executions).where(eq(executions.id, delivery!.id))
    expect(rebound!.flowContext).toEqual({ workStreamId: id, attemptId: 3, stepId: 'review' })
    expect((await getFlow(id))!.state.attempts[2]!.responseAssignment?.executionId).toBe(delivery!.id)

    // The reworked attempt queues on a full pool, then ends its turn to wait for the grant.
    const [pool] = await db
      .insert(slotPools)
      .values({ squadId, key: `${prefix}-heavy-tests`, capacity: 1, createdBy: 'system' })
      .returning()
    try {
      const queuedAt = new Date(startedAt.getTime() + 30_000)
      await db.insert(slotWaiters).values({ poolId: pool!.id, ownerAgentId: deliverer, queuedAt })
      await db
        .update(executions)
        .set({ status: 'completed', endedAt: new Date(queuedAt.getTime() + 1000) })
        .where(eq(executions.id, delivery!.id))
      const stream = await WorkStream.mustFind(id)
      const derived = (await computeDerivedStates([stream])).get(id)!
      expect(derived.derivedState).toBe('idle')
      expect(derived.hasActiveSlotWait).toBe(true)
    } finally {
      await db.delete(slotWaiters).where(eq(slotWaiters.poolId, pool!.id))
      await db.delete(slotPools).where(eq(slotPools.id, pool!.id))
    }
  }
)

test('authorized replanning retires a wait binding without resetting its recovery budget', async () => {
  const id = await create('active')
  const run = (await getFlow(id))!
  const agentId = run.attemptAgents['1']!
  const [execution] = await db
    .insert(executions)
    .values({ agentId, status: 'running', flowContext: { workStreamId: id, attemptId: 1, stepId: 'build' } })
    .returning()
  const { recordRecoveryFailure } = await import('../recovery/store')
  for (const invocationId of ['one', 'two', 'three'])
    await recordRecoveryFailure(
      { agentId, executionId: execution!.id },
      { operationKey: 'replan-fixture', invocationId, attempted: 'Read project files', error: new Error('Read failed') }
    )
  const stream = await WorkStream.mustFind(id)
  await expect(stream.unblock()).rejects.toThrow('typed')
  await advanceFlow(
    id,
    {
      action: 'revise',
      expectedVersion: run.version,
      attemptId: 1,
      operations: [
        { op: 'put-step', step: { ...run.state.definition.steps[0]!, instructions: 'Use the alternative task plan' } },
      ],
      reason: 'Choose an alternative supported path',
      active: 'restart',
    },
    randomUUID(),
    actor
  )
  expect(await listOpenWaits(db, id)).toHaveLength(0)
  const { recoveryEpisodes } = await import('../../db')
  const [record] = await db.select().from(recoveryEpisodes).where(eq(recoveryEpisodes.agentId, agentId))
  expect(record!.state.cycleFailures).toBe(3)
  expect(record!.state.failures).toBe(3)
  const { recoveryRetryDelay } = await import('../recovery/store')
  const current = (await getFlow(id))!
  const next = activeWorkflowAttempts(current.state)[0]!
  const successor = current.attemptAgents[String(next.id)]!
  const [replacement] = await db
    .insert(executions)
    .values({
      agentId: successor,
      status: 'running',
      flowContext: { workStreamId: id, attemptId: next.id, stepId: next.stepId },
    })
    .returning()
  await expect(
    recoveryRetryDelay({ agentId: successor, executionId: replacement!.id }, 'replan-fixture')
  ).rejects.toThrow('Recovery is held')
  const [wait] = await listOpenWaits(db, id)
  expect(wait!.flowAttemptId).toBe(next.id)
  expect(wait!.structured?.request.kind).toBe('continue')
})

test('parked recovery Continue durably resumes the inline current attempt once through normal admission', async () => {
  const definition = structuredClone(flow)
  definition.steps[1] = {
    ...(definition.steps[1] as Extract<WorkflowStep, { kind: 'agent' }>),
    kind: 'agent',
    participant: 'builder',
  }
  const id = await create('active', definition)
  await ensureFlowDispatch(id)
  const initial = (await getFlow(id))!
  const agentId = initial.attemptAgents['1']!
  const [execution] = await db
    .insert(executions)
    .values({ agentId, status: 'running', flowContext: { workStreamId: id, attemptId: 1, stepId: 'build' } })
    .returning()
  await advanceFlow(
    id,
    { action: 'complete', expectedVersion: initial.version, attemptId: 1, outcome: 'completed', evidence: 'Verified' },
    randomUUID(),
    { type: 'agent', agentId, squadId }
  )
  const manager = await Agent.create({ agentTypeId, squadId })
  const [original] = await db.select().from(squads).where(eq(squads.id, squadId))
  const [capacityHolder] = await db
    .insert(workStreams)
    .values({ squadId, title: 'Capacity holder', status: 'active' })
    .returning()
  await db.insert(agentExtraScopes).values({ agentId: manager.id, permission: 'workstreams:respond' })
  await db.update(squads).set({ managerAgentId: manager.id, maxConcurrentWorkStreams: 1 }).where(eq(squads.id, squadId))
  try {
    const recovery = await import('../recovery/store')
    let record
    for (const invocationId of ['one', 'two', 'three'])
      record = await recovery.recordRecoveryFailure(
        { agentId, executionId: execution!.id },
        {
          operationKey: 'parked-tool',
          attempted: 'Read project files',
          invocationId,
          error: new Error('Connection closed'),
        }
      )
    expect(record!.flowAttemptId).toBe(2)
    await db
      .update(executions)
      .set({ status: 'completed', endedAt: new Date() })
      .where(eq(executions.id, execution!.id))
    await db.update(workStreams).set({ status: 'queued' }).where(eq(workStreams.id, id))
    record = await recovery.decideRecovery(
      record!.id,
      { action: 'continue', expectedVersion: record!.version },
      { agentId: manager.id }
    )
    const [intent] = await db
      .select()
      .from(inbox)
      .where(eq(inbox.idempotencyKey, `recovery-continued:${record.id}:${record.version}`))
    expect(intent!.metadata?.attemptId).toBe(2)
    expect(intent!.deliveredAt).toBeNull()
    expect(await isCurrentFlowMessage(intent!)).toBe(false)
    const continuationCalls = () =>
      send.mock.calls.filter(([, options]) => {
        const ids = options?.metadata?.inboxMessageIds
        return Array.isArray(ids) && ids.includes(intent!.id)
      }).length
    expect(continuationCalls()).toBe(0)
    await db.update(squads).set({ maxConcurrentWorkStreams: null }).where(eq(squads.id, squadId))
    const { promoteEligibleQueuedStreams } = await import('../work-streams/admission')
    await promoteEligibleQueuedStreams(squadId)
    await promoteEligibleQueuedStreams(squadId)
    await ensureFlowDispatch(id)
    expect(continuationCalls()).toBe(1)
    const [delivered] = await db.select().from(inbox).where(eq(inbox.id, intent!.id))
    expect(delivered!.deliveredAt).not.toBeNull()
    expect(await isCurrentFlowMessage(delivered!)).toBe(true)
    const run = (await getFlow(id))!
    await advanceFlow(
      id,
      { action: 'complete', expectedVersion: run.version, attemptId: 2, outcome: 'approved', evidence: 'Reviewed' },
      randomUUID(),
      { type: 'agent', agentId, squadId }
    )
    expect(await isCurrentFlowMessage(delivered!)).toBe(false)
  } finally {
    await db.delete(workStreams).where(eq(workStreams.id, capacityHolder!.id))
    await db
      .update(squads)
      .set({ managerAgentId: original!.managerAgentId, maxConcurrentWorkStreams: original!.maxConcurrentWorkStreams })
      .where(eq(squads.id, squadId))
  }
})

test('late third failure survives a revision and the replacement inherits owner escalation', async () => {
  const manager = await Agent.create({ agentTypeId, squadId })
  await db.insert(agentExtraScopes).values({ agentId: manager.id, permission: 'workstreams:respond' })
  const [original] = await db.select().from(squads).where(eq(squads.id, squadId))
  await db.update(squads).set({ managerAgentId: manager.id }).where(eq(squads.id, squadId))
  try {
    const id = await create('active')
    const run = (await getFlow(id))!
    const agentId = run.attemptAgents['1']!
    const [execution] = await db
      .insert(executions)
      .values({ agentId, status: 'running', flowContext: { workStreamId: id, attemptId: 1, stepId: 'build' } })
      .returning()
    const api = await import('../recovery/store')
    const origin = { agentId, executionId: execution!.id }
    const input = (invocationId: string) => ({
      operationKey: 'late-fixture',
      invocationId,
      attempted: 'Read files',
      error: new Error('Lost outcome'),
    })
    let record
    for (let n = 0; n < 3; n++) record = await api.recordRecoveryFailure(origin, input(`first-${n}`))
    record = await api.decideRecovery(
      record!.id,
      { action: 'continue', expectedVersion: record!.version },
      { agentId: manager.id }
    )
    await api.recordRecoveryFailure(origin, input('second-one'))
    await api.recordRecoveryFailure(origin, input('second-two'))
    await advanceFlow(
      id,
      {
        action: 'revise',
        expectedVersion: run.version,
        attemptId: 1,
        operations: [
          { op: 'put-step', step: { ...run.state.definition.steps[0]!, instructions: 'Use an alternate plan' } },
        ],
        reason: 'Replan',
        active: 'restart',
      },
      randomUUID(),
      actor
    )
    record = await api.recordRecoveryFailure(origin, input('late-third'))
    expect(record.state).toMatchObject({ state: 'waiting-owner', failures: 6, managerCycles: 1 })
    expect(await listOpenWaits(db, id)).toHaveLength(0)
    const current = (await getFlow(id))!
    const next = activeWorkflowAttempts(current.state)[0]!
    const successor = current.attemptAgents[String(next.id)]!
    const [replacement] = await db
      .insert(executions)
      .values({
        agentId: successor,
        status: 'running',
        flowContext: { workStreamId: id, attemptId: next.id, stepId: next.stepId },
      })
      .returning()
    await expect(
      api.recoveryRetryDelay({ agentId: successor, executionId: replacement!.id }, 'late-fixture')
    ).rejects.toThrow('Recovery is held')
    const [wait] = await listOpenWaits(db, id)
    expect(wait).toMatchObject({ flowAttemptId: next.id, actor: 'human' })
    const { recoveryEpisodes, recoveryAttempts } = await import('../../db')
    const [persisted] = await db.select().from(recoveryEpisodes).where(eq(recoveryEpisodes.id, record.id))
    expect(persisted).toMatchObject({
      agentId: successor,
      state: { managerCycles: 1, ownerEscalated: true, failures: 6 },
    })
    expect(await db.select().from(recoveryAttempts).where(eq(recoveryAttempts.recoveryId, record.id))).toHaveLength(6)
  } finally {
    await db.update(squads).set({ managerAgentId: original!.managerAgentId }).where(eq(squads.id, squadId))
  }
})

test('recovery accepts older flow attempts without a stored step snapshot and still guards their scope', async () => {
  const { workStreamFlowRuns } = await import('../../db')
  const { recordRecoveryFailure, assertNoPendingRecovery } = await import('../recovery/store')
  const id = await create('active')
  const run = (await getFlow(id))!
  const agentId = run.attemptAgents['1']!
  delete run.state.attempts[0]!.step
  await db.update(workStreamFlowRuns).set({ state: run.state }).where(eq(workStreamFlowRuns.workStreamId, id))
  const [execution] = await db
    .insert(executions)
    .values({ agentId, status: 'running', flowContext: { workStreamId: id, attemptId: 1, stepId: 'build' } })
    .returning()
  const fail = (invocationId: string) =>
    recordRecoveryFailure(
      { agentId, executionId: execution!.id },
      { operationKey: 'legacy-snapshot', invocationId, attempted: 'Run the task', error: new Error('Unknown outcome') }
    )
  const record = await fail('legacy-first')
  expect(record.state.failures).toBe(1)
  // An automatic retry has no typed decision yet, so it does not block asking a person.
  expect(await assertNoPendingRecovery(db, agentId, id)).toBeUndefined()
  await fail('legacy-second')
  expect(['waiting-manager', 'waiting-owner']).toContain((await fail('legacy-third')).state.state)
  await expect(assertNoPendingRecovery(db, agentId, id)).rejects.toThrow('unresolved recovery')
})

test('a stale legacy primary cannot exhaust a current workflow attempt’s budget', async () => {
  const { recoveryEpisodes } = await import('../../db')
  const { reconcileWorkflowTargetContinuationsOnce } = await import('../work-streams/target-continuation')
  const { resetContinuationCycle } = await import('../../test-utils/legacy-continuation-state')
  const id = await create('active')
  const orphan = await Agent.create({ agentTypeId, squadId })
  await ensureLegacyWorkStreamFixtureSchema()
  await db.update(legacyWorkStreams).set({ assigneeAgentId: orphan.id }).where(eq(workStreams.id, id))
  await db.transaction((tx) => resetContinuationCycle(tx, id, orphan.id))
  const [cycle] = await db
    .update(workStreamContinuations)
    .set({ deliveryAttemptCount: 3 })
    .where(eq(workStreamContinuations.workStreamId, id))
    .returning()
  await reconcileWorkflowTargetContinuationsOnce({ squadId })
  expect(await db.select().from(recoveryEpisodes).where(eq(recoveryEpisodes.workStreamId, id))).toHaveLength(0)
  const [unchanged] = await db
    .select()
    .from(workStreamContinuations)
    .where(eq(workStreamContinuations.workStreamId, id))
  expect(unchanged).toMatchObject({ generation: cycle!.generation, status: 'idle', deliveryAttemptCount: 3 })
})

test('decision brief rejection leaves run, waits, participants and handoff outbox unchanged', async () => {
  const definition = structuredClone(flow)
  definition.steps[1]!.outcomes.approved = { next: 'brief-gate' }
  definition.steps.push({
    id: 'brief-gate',
    kind: 'human-approval',
    instructions: 'Review the staging design.',
    output: 'Decision.',
    approver: 'reviewers',
    outcomes: { approved: { next: 'finish' } },
  })
  const id = await create('active', definition)
  await advance(id, 'completed')
  const before = {
    run: await getFlow(id),
    waits: await listOpenWaits(db, id),
    bindings: await bindings(id),
    messages: await messages(id),
  }
  const receiptsBefore = await db
    .select()
    .from(workStreamFlowTransitions)
    .where(eq(workStreamFlowTransitions.workStreamId, id))
  await expect(advance(id, 'approved')).rejects.toThrow('decisionBrief')
  expect(
    await db.select().from(workStreamFlowTransitions).where(eq(workStreamFlowTransitions.workStreamId, id))
  ).toEqual(receiptsBefore)
  expect({
    run: await getFlow(id),
    waits: await listOpenWaits(db, id),
    bindings: await bindings(id),
    messages: await messages(id),
  }).toEqual(before)
})

test('accepted brief snapshots exact interruptions, preserves receipt retries, and rejects changed retry payloads', async () => {
  const definition = structuredClone(flow)
  definition.steps[1]!.outcomes.approved = { next: 'snapshot-gate' }
  definition.steps.push({
    id: 'snapshot-gate',
    kind: 'human-approval',
    instructions: 'Review the staging design.',
    output: 'Decision.',
    approver: 'reviewers',
    outcomes: { approved: { next: 'finish' } },
  })
  const id = await create('active', definition)
  await advance(id, 'completed')
  const run = (await getFlow(id))!
  const agentId = run.attemptAgents['2']!
  const inserted = await db
    .insert(executions)
    .values([
      {
        agentId,
        status: 'failed',
        endedAt: new Date(),
        flowContext: { workStreamId: id, attemptId: 2, stepId: 'review' },
        error: 'Raw private diagnostic, not review context.',
        failureReason: 'Private failure reason that must never leave the database',
      },
      {
        agentId,
        status: 'stopped',
        endedAt: new Date(),
        flowContext: { workStreamId: id, attemptId: 2, stepId: 'review' },
      },
      {
        agentId,
        status: 'failed',
        endedAt: new Date(),
        flowContext: { workStreamId: randomUUID(), attemptId: 2, stepId: 'review' },
      },
      {
        agentId,
        status: 'failed',
        startedAt: new Date('2000-01-01T00:00:00Z'),
        endedAt: new Date(),
        flowContext: { workStreamId: id, attemptId: 2, stepId: 'review' },
      },
    ])
    .returning()
  const command = {
    action: 'complete',
    expectedVersion: run.version,
    attemptId: 2,
    outcome: 'approved',
    evidence: 'Audited staging result.',
    decisionBrief: brief,
  }
  const requestId = randomUUID()
  const result = await advanceFlow(id, command, requestId, actor)
  expect(await advanceFlow(id, command, requestId, actor)).toMatchObject({ version: result.version })
  await expect(
    advanceFlow(
      id,
      { ...command, decisionBrief: { ...brief, risks: 'The maintenance cost increases temporarily.' } },
      requestId,
      actor
    )
  ).rejects.toThrow('Request ID already used')
  const accepted = (await getFlow(id))!.state.attempts[1]!.decisionBrief!
  expect(accepted.contexts[0]!.interruptedExecutions.map((e) => e.executionId).sort()).toEqual(
    inserted
      .slice(0, 2)
      .map((e) => e.id)
      .sort()
  )
  expect(JSON.stringify(accepted)).not.toContain('Raw private diagnostic')
  expect(JSON.stringify(accepted)).not.toContain('Private failure reason')
  expect(JSON.stringify(accepted)).not.toContain('failureReason')
})

test('explicit human-directed return is atomic on rejection and snapshots bounded context on acceptance', async () => {
  const definition = structuredClone(flow)
  definition.steps[0]!.outcomes.recheck = { returnTo: 'return-gate', afterRework: 'return-to-requester' }
  definition.steps.push({
    id: 'return-gate',
    kind: 'human-approval',
    instructions: 'Review the staging return.',
    output: 'Decision.',
    approver: 'reviewers',
    outcomes: { yes: { next: 'finish' } },
  })
  const id = await create('active', definition)
  const run = (await getFlow(id))!
  const [stopped] = await db
    .insert(executions)
    .values({
      agentId: run.attemptAgents['1']!,
      status: 'stopped',
      endedAt: new Date(),
      flowContext: { workStreamId: id, attemptId: 1, stepId: 'build' },
    })
    .returning()
  const command = {
    action: 'return',
    expectedVersion: run.version,
    attemptId: 1,
    targetStepId: 'return-gate',
    resumeAt: 'build',
    feedback: 'Review the revised staging scope before resuming.',
  }
  const snapshot = async () => ({
    run: await getFlow(id),
    waits: await listOpenWaits(db, id),
    bindings: await bindings(id),
    messages: await messages(id),
    receipts: await db.select().from(workStreamFlowTransitions).where(eq(workStreamFlowTransitions.workStreamId, id)),
  })
  const before = await snapshot()
  await expect(advanceFlow(id, command, randomUUID(), actor)).rejects.toThrow('decisionBrief')
  await expect(
    advanceFlow(id, { ...command, decisionBrief: { ...brief, risks: 'pls approve this' } }, randomUUID(), actor)
  ).rejects.toThrow()
  expect(await snapshot()).toEqual(before)
  const requestId = randomUUID()
  const valid = { ...command, decisionBrief: brief }
  const accepted = await advanceFlow(id, valid, requestId, actor)
  expect(await advanceFlow(id, valid, requestId, actor)).toMatchObject({ version: accepted.version })
  const after = (await getFlow(id))!
  expect(after.state.attempts[0]!.decisionBrief!.contexts[0]!.interruptedExecutions.map((e) => e.executionId)).toEqual([
    stopped!.id,
  ])
  expect(after.state.attempts.at(-1)!.reviewBrief).toEqual({ kind: 'authored', sourceAttemptIds: [1] })
  expect(after.state.attempts[0]!.feedback).toBe(command.feedback)
})

test('dedicated PR reviews keep the agent until live merge or closure, including fork reviews', async () => {
  const api = spyOn(githubApi, 'githubApiGet')
  const stop = spyOn(Agent.prototype, 'tryTerminate').mockResolvedValue(undefined)
  try {
    for (const merged of [false, true]) {
      const definition = structuredClone(flow)
      definition.completion = { mode: 'pr-review', followChanges: true }
      const id = await create('active', definition)
      await db
        .update(workStreams)
        .set({
          metadata: {
            codeHost: { integration: 'github', repository: 'example/repo', changeRequest: { number: 757 } },
            git: { branch: 'review-checkout', baseBranch: 'main' },
          },
        })
        .where(eq(workStreams.id, id))
      await advance(id, 'completed')
      await advance(id, 'approved')
      const before = await WorkStream.mustFind(id)
      const assigned = (await before.toWireJson()).assigneeAgentId
      const crew = before.agentIds
      expect(assigned).toBeTruthy()
      expect(await externalDeliveryStreamIds(db, [{ id, metadata: before.metadata }])).toEqual(new Set([id]))
      api.mockResolvedValue(null)
      await expect(finishFlow(id, 2, actor)).rejects.toThrow('Could not verify the reviewed pull request')
      api.mockResolvedValue({ merged: false, state: 'open', head: { ref: 'author-fork' }, base: { ref: 'main' } })
      await expect(finishFlow(id, 2, actor)).rejects.toThrow('Keep this reviewer available')
      await expect(WorkStream.update(id, { status: 'done' })).rejects.toThrow('Use flow completion')
      await ensureFlowDispatch(id)
      expect((await (await WorkStream.mustFind(id)).toWireJson()).assigneeAgentId).toBe(assigned)
      expect((await WorkStream.mustFind(id)).agentIds).toEqual(crew)
      api.mockResolvedValue({ merged, state: 'closed', head: { ref: 'author-fork' }, base: { ref: 'main' } })
      expect((await finishFlow(id, 2, actor)).status).toBe('done')
    }
  } finally {
    api.mockRestore()
    stop.mockRestore()
  }
})

test('review interruption reads are bounded to the latest 200 stream-lifetime failures and expose no reason text', async () => {
  const definition = structuredClone(flow)
  definition.steps[1]!.outcomes.approved = { next: 'bounded-gate' }
  definition.steps.push({
    id: 'bounded-gate',
    kind: 'human-approval',
    approver: 'reviewers',
    instructions: 'Review staging.',
    output: 'Decision.',
    outcomes: { yes: { next: 'finish' } },
  })
  const id = await create('active', definition)
  await advance(id, 'completed')
  const run = (await getFlow(id))!
  const started = Date.now()
  const rows = await db
    .insert(executions)
    .values(
      Array.from({ length: 201 }, (_, index) => ({
        agentId: run.attemptAgents['2']!,
        status: 'failed' as const,
        flowContext: { workStreamId: id, attemptId: 2, stepId: 'review' },
        startedAt: new Date(started + index * 1000),
        endedAt: new Date(started + index * 1000 + 100),
        failureReason: 'Private reason text',
        error: 'Private execution diagnostic',
      }))
    )
    .returning({ id: executions.id })
  const contexts = await loadReviewContexts(db, id, run.state, run)
  const interrupted = contexts['2']![0]!.interruptedExecutions
  expect(interrupted).toHaveLength(200)
  expect(interrupted.map((item) => item.executionId)).not.toContain(rows[0]!.id)
  expect(JSON.stringify(contexts)).not.toContain('Private')
  expect(JSON.stringify(contexts)).not.toContain('failureReason')
})

describe('local merge delivery', () => {
  const sha = (value: string) => value.trim()
  /** A person approves the stream's current head for its reviewed local merge. */
  async function approveLocalMerge(id: string) {
    const { ensureReviewChanges } = await import('../work-streams/review-changes-store')
    const { approveMergeReview } = await import('./merge-review')
    const { workStreamReviewChanges } = await import('../../db')
    await ensureFlowDispatch(id)
    await ensureReviewChanges(id)
    const [snapshot] = await db
      .select()
      .from(workStreamReviewChanges)
      .where(eq(workStreamReviewChanges.workStreamId, id))
    const reviewer = await createTestAdmin({ prefix })
    await approveMergeReview(
      id,
      { version: (await getFlow(id))!.version, headCommit: snapshot!.headCommit! },
      { type: 'user', userId: reviewer.id }
    )
  }

  async function localRepository() {
    const { mkdtemp, realpath, writeFile } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const root = await realpath(await mkdtemp(join(tmpdir(), 'ficus-finish-local-')))
    const repository = join(root, 'repo')
    const exec = async (args: string[]) => {
      const child = Bun.spawn(args, {
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      })
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      if (code !== 0) throw new Error(err)
      return out
    }
    const git = (...args: string[]) =>
      exec(['git', '-C', repository, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args]).then(sha)
    await exec(['git', 'init', '-q', '-b', 'main', repository])
    await writeFile(join(repository, 'a'), 'a\n')
    await git('add', 'a')
    await git('commit', '-qm', 'a')
    await git('checkout', '-q', '-b', 'work/local')
    await writeFile(join(repository, 'b'), 'b\n')
    await git('add', 'b')
    await git('commit', '-qm', 'b')
    const head = await git('rev-parse', 'HEAD')
    await git('checkout', '-q', 'main')
    return { root, repository, exec, git, head }
  }

  test('finish verifies the merge with local git: a clear 409 until merged, then done with cleanup queued', async () => {
    // A flow that selected local-merge is read as auto-merge, and a stream an older Core marked
    // local-merge keeps that flow's behaviour until it finishes: a local merge with no review.
    const localMerge = await import('./local-merge')
    const { rm } = await import('node:fs/promises')
    const repo = await localRepository()
    const runtime = spyOn(localMerge, 'squadRepositoryExec').mockResolvedValue({
      exec: repo.exec,
      workspace: repo.root,
    })
    const api = spyOn(githubApi, 'githubApiGet')
    const stop = spyOn(Agent.prototype, 'tryTerminate').mockResolvedValue(undefined)
    try {
      const definition = structuredClone(flow)
      definition.completion.mode = 'local-merge' as never
      const id = await create('active', definition)
      await advance(id, 'completed')
      await advance(id, 'approved')
      const metadata = {
        completion: { mode: 'local-merge' },
        git: { repository: repo.repository, branch: 'work/local', baseBranch: 'main', commit: repo.head },
      }
      await db.update(workStreams).set({ metadata }).where(eq(workStreams.id, id))
      const refusal = await finishFlow(id, 2, actor).catch((error) => error)
      expect(refusal).toMatchObject({ status: 409 })
      expect(refusal.message).toContain(
        `The deliverable commit ${repo.head} is not contained in local base branch 'main'`
      )
      expect((await WorkStream.mustFind(id)).status).toBe('active')
      await repo.git('merge', '-q', '--no-edit', 'work/local')
      const done = await finishFlow(id, 2, actor)
      expect(done.status).toBe('done')
      const stored = await WorkStream.mustFind(id)
      expect(stored.completionMode).toBe('auto-merge')
      expect(stored.mergeMethod).toBe('local')
      expect(stored.metadata.delivery).toMatchObject({
        localMerge: { repository: repo.repository, baseBranch: 'main', commit: repo.head },
      })
      const [cleanup] = await db.select().from(worktreeCleanupJobs).where(eq(worktreeCleanupJobs.workStreamId, id))
      expect(cleanup).toHaveProperty('deliveredHead', repo.head)
      // No code host was consulted at any point.
      expect(api).not.toHaveBeenCalled()
    } finally {
      runtime.mockRestore()
      api.mockRestore()
      stop.mockRestore()
      await rm(repo.root, { recursive: true, force: true })
    }
  })

  test('a stream of a flow that selected local-merge keeps merging locally in a repository with a GitHub remote', async () => {
    const localMerge = await import('./local-merge')
    const { rm } = await import('node:fs/promises')
    const repo = await localRepository()
    await repo.git('remote', 'add', 'origin', 'git@github.com:example/repo.git')
    const runtime = spyOn(localMerge, 'squadRepositoryExec').mockResolvedValue({
      exec: repo.exec,
      workspace: repo.root,
    })
    const stop = spyOn(Agent.prototype, 'tryTerminate').mockResolvedValue(undefined)
    const [squad] = await db.select({ metadata: squads.metadata }).from(squads).where(eq(squads.id, squadId))
    await db
      .update(squads)
      .set({ metadata: { ...(squad!.metadata as object), policies: { allowAutoMerge: false } } })
      .where(eq(squads.id, squadId))
    try {
      assumeGitHubAccount()
      // As an older Core stored it, and as migration 0280 rewrote it; setup recorded the GitHub remote.
      for (const completion of [
        { mode: 'local-merge' },
        { mode: 'auto-merge', merge: { method: 'local', reason: 'flow-selected-local-merge', resolvedAt: '' } },
      ]) {
        const definition = structuredClone(flow)
        definition.completion.mode = 'local-merge' as never
        const id = await create('active', definition)
        await advance(id, 'completed')
        await advance(id, 'approved')
        const metadata = {
          completion,
          codeHost: { integration: 'github', repository: 'example/repo' },
          git: { repository: repo.repository, branch: 'work/local', baseBranch: 'main', commit: repo.head },
        }
        await db.update(workStreams).set({ metadata }).where(eq(workStreams.id, id))
        const stream = await WorkStream.mustFind(id)
        expect(stream.completionMode).toBe('auto-merge')
        expect(stream.mergeMethod).toBe('local')
        // Already merged locally by its agent: finish proves it with local git, asks for no pull request,
        // and, keeping the flow's old behaviour, needs no review even without allowAutoMerge.
        await repo.git('merge', '-q', '--no-edit', 'work/local')
        expect((await finishFlow(id, 2, actor)).status).toBe('done')
        expect((await WorkStream.mustFind(id)).metadata.delivery).toMatchObject({
          localMerge: { repository: repo.repository, baseBranch: 'main', commit: repo.head },
        })
      }
    } finally {
      await db.update(squads).set({ metadata: squad!.metadata }).where(eq(squads.id, squadId))
      runtime.mockRestore()
      stop.mockRestore()
      await rm(repo.root, { recursive: true, force: true })
    }
  })

  test('a pull request flow resolves to local merge at creation only when no code host is usable', async () => {
    const pr = structuredClone(flow)
    pr.completion.mode = 'reviewed-merge'
    const attach = (hasGitHubAccount: boolean | undefined, metadata: Record<string, unknown> = {}) =>
      db
        .transaction(async (tx) => {
          const [stream] = await tx.insert(workStreams).values({ squadId, title: prefix, metadata }).returning()
          await attachFlow(tx, stream!, { kind: 'inline', definition: pr }, { hasGitHubAccount })
          return stream!.id
        })
        .then((id) => WorkStream.mustFind(id))
    // No GitHub account: local merge, recorded and visible.
    const offline = await attach(false)
    expect(offline.metadata.completion).toMatchObject({
      mode: 'reviewed-merge',
      merge: { method: 'local', reason: 'no-github-connection' },
    })
    expect(offline.completionMode).toBe('reviewed-merge')
    expect(offline.mergeMethod).toBe('local')
    // GitHub connected with a GitHub repository, or before any repository setup: exactly as before.
    const github = { integration: 'github', repository: 'example/repo' }
    expect((await attach(true, { codeHost: github, git: { repository: '/w/repo' } })).metadata.completion).toEqual({
      mode: 'reviewed-merge',
    })
    expect((await attach(true)).metadata.completion).toEqual({ mode: 'reviewed-merge' })
    expect((await attach(undefined)).metadata.completion).toEqual({ mode: 'reviewed-merge' })
    // GitHub connected and git metadata without a codeHost: unchanged, the agent binds it as before.
    expect((await attach(true, { git: { repository: '/w/repo' } })).metadata.completion).toEqual({
      mode: 'reviewed-merge',
    })
    // GitHub connected, and repository setup found no remote.
    const noRemote = await db.transaction(async (tx) => {
      const [stream] = await tx
        .insert(workStreams)
        .values({ squadId, title: prefix, metadata: { git: { repository: '/w/repo' } } })
        .returning()
      await attachFlow(
        tx,
        stream!,
        { kind: 'inline', definition: pr },
        { hasGitHubAccount: true, setupFoundNoCodeHostRemote: true }
      )
      return stream!.id
    })
    expect((await WorkStream.mustFind(noRemote)).metadata.completion).toMatchObject({
      mode: 'reviewed-merge',
      merge: { method: 'local', reason: 'no-code-host-remote' },
    })
    // A delivery pull request bound later switches the stream to a pull request.
    await db
      .update(workStreams)
      .set({
        metadata: {
          ...offline.metadata,
          codeHost: { ...github, changeRequest: { number: 9 } },
        },
      })
      .where(eq(workStreams.id, offline.id))
    expect((await WorkStream.mustFind(offline.id)).completionMode).toBe('reviewed-merge')
    expect((await WorkStream.mustFind(offline.id)).mergeMethod).toBe('pull-request')
  })

  test('repository setup on a queued stream resolves the delivery policy from what it detected', async () => {
    const { rm } = await import('node:fs/promises')
    const repositorySetup = await import('../work-streams/repository-setup')
    const repo = await localRepository()
    const setup = spyOn(repositorySetup, 'setupWorkStreamRepository').mockImplementation(
      async (_squad, input, key, metadata, record) =>
        repositorySetup.prepareRepository(repo.exec, repo.root, input, key, metadata, record)
    )
    try {
      const definition = structuredClone(flow)
      definition.completion.mode = 'reviewed-merge'
      // A local repository with no remote: local merge, from the current branch as base.
      const offline = await WorkStream.mustFind(await create('queued', definition))
      expect(offline.metadata.completion).toEqual({ mode: 'reviewed-merge' })
      await offline.update({ repository: 'repo' })
      const local = await WorkStream.mustFind(offline.id)
      expect(local.metadata.git).toMatchObject({ baseBranch: 'main', baseSource: 'local' })
      expect(local.metadata.completion).toMatchObject({
        mode: 'reviewed-merge',
        merge: { method: 'local', reason: 'no-github-connection' },
      })
      // GitHub connected and a GitHub remote: unchanged pull request delivery.
      await repo.git('remote', 'add', 'origin', 'git@github.com:example/repo.git')
      assumeGitHubAccount()
      const online = await WorkStream.mustFind(await create('queued', definition))
      await online.update({ repository: 'repo', baseBranch: 'main', baseSource: 'local', branch: 'work/online' })
      const github = await WorkStream.mustFind(online.id)
      expect(github.metadata.codeHost).toEqual({ integration: 'github', repository: 'example/repo' })
      expect(github.metadata.completion).toEqual({ mode: 'reviewed-merge' })
      expect(github.completionMode).toBe('reviewed-merge')
    } finally {
      setup.mockRestore()
      await rm(repo.root, { recursive: true, force: true })
    }
  })

  test('repository setup on a stream with a recorded local merge keeps it when the account lookup fails', async () => {
    const { rm } = await import('node:fs/promises')
    const repositorySetup = await import('../work-streams/repository-setup')
    const repo = await localRepository()
    await repo.git('remote', 'add', 'origin', 'git@github.com:example/repo.git')
    const setup = spyOn(repositorySetup, 'setupWorkStreamRepository').mockImplementation(
      async (_squad, input, key, metadata, record) =>
        repositorySetup.prepareRepository(repo.exec, repo.root, input, key, metadata, record)
    )
    const merge = { method: 'local', reason: 'no-github-connection', resolvedAt: '2026-12-02T00:00:00.000Z' }
    const recorded = { completion: { mode: 'reviewed-merge', merge } }
    const definition = structuredClone(flow)
    definition.completion.mode = 'reviewed-merge'
    const setUp = async (branch: string) => {
      const id = await create('queued', definition)
      await db.update(workStreams).set({ metadata: recorded }).where(eq(workStreams.id, id))
      await (
        await WorkStream.mustFind(id)
      ).update({ repository: 'repo', baseBranch: 'main', baseSource: 'local', branch })
      return WorkStream.mustFind(id)
    }
    try {
      // The lookup fails: the recorded local merge stays, exactly as finish would keep it.
      githubAccount = spyOn(githubConnection, 'hasGitHubAssignment').mockRejectedValue(
        new Error('settings unavailable')
      )
      const doubt = await setUp('work/doubt')
      expect(doubt.metadata.codeHost).toEqual({ integration: 'github', repository: 'example/repo' })
      expect(doubt.metadata.completion).toEqual(recorded.completion)
      expect(doubt.completionMode).toBe('reviewed-merge')
      expect(doubt.mergeMethod).toBe('local')
      // A definite answer still decides: GitHub connected with a GitHub remote clears it, as before.
      githubAccount.mockRestore()
      assumeGitHubAccount()
      const online = await setUp('work/online')
      expect(online.metadata.completion).toEqual({ mode: 'reviewed-merge' })
      expect(online.completionMode).toBe('reviewed-merge')
    } finally {
      setup.mockRestore()
      await rm(repo.root, { recursive: true, force: true })
    }
  })

  test('finish never converts a stream in a squad with a GitHub account: it asks for the binding, as before', async () => {
    assumeGitHubAccount()
    const definition = structuredClone(flow)
    definition.completion.mode = 'reviewed-merge'
    const id = await create('active', definition)
    await advance(id, 'completed')
    await advance(id, 'approved')
    const metadata = {
      completion: { mode: 'reviewed-merge' },
      git: { repository: '/w/repo', branch: 'work/x', baseBranch: 'main' },
    }
    await db.update(workStreams).set({ metadata }).where(eq(workStreams.id, id))
    await expect(finishFlow(id, 2, actor)).rejects.toThrow('Set codeHost.integration and codeHost.repository')
    expect((await WorkStream.mustFind(id)).metadata.completion).toEqual({ mode: 'reviewed-merge' })
  })

  test('an account connected before the local merge switches the stream back to pull request delivery', async () => {
    const { rm } = await import('node:fs/promises')
    const localMerge = await import('./local-merge')
    const repo = await localRepository()
    const runtime = spyOn(localMerge, 'squadRepositoryExec').mockResolvedValue({
      exec: repo.exec,
      workspace: repo.root,
    })
    const stop = spyOn(Agent.prototype, 'tryTerminate').mockResolvedValue(undefined)
    try {
      const definition = structuredClone(flow)
      definition.completion.mode = 'reviewed-merge'
      const merge = { method: 'local', reason: 'no-github-connection', resolvedAt: '2026-12-02T00:00:00.000Z' }
      const metadata = {
        completion: { mode: 'reviewed-merge', merge },
        git: { repository: repo.repository, branch: 'work/local', baseBranch: 'main' },
      }
      // Not merged yet, with a GitHub remote: the local merge is cleared and the agent is told to
      // deliver by pull request.
      await repo.git('remote', 'add', 'origin', 'git@github.com:example/repo.git')
      const pending = await create('active', definition)
      await advance(pending, 'completed')
      await advance(pending, 'approved')
      await db.update(workStreams).set({ metadata }).where(eq(workStreams.id, pending))
      assumeGitHubAccount()
      const refusal = await finishFlow(pending, 2, actor).catch((error) => error)
      expect(refusal).toMatchObject({ status: 409 })
      expect(refusal.message).toContain('this reviewed-merge stream merges through a pull request again')
      expect((await WorkStream.mustFind(pending)).metadata.completion).toEqual({ mode: 'reviewed-merge' })
      // Already merged locally: it finishes as a local merge rather than being undone.
      await repo.git('merge', '-q', '--no-edit', 'work/local')
      const merged = await create('active', definition)
      await advance(merged, 'completed')
      await advance(merged, 'approved')
      await db.update(workStreams).set({ metadata }).where(eq(workStreams.id, merged))
      // A reviewed-merge flow delivering by local merge needs a person's approval of the head first.
      await approveLocalMerge(merged)
      expect((await finishFlow(merged, 2, actor)).status).toBe('done')
      expect((await WorkStream.mustFind(merged)).mergeMethod).toBe('local')
    } finally {
      runtime.mockRestore()
      stop.mockRestore()
      await rm(repo.root, { recursive: true, force: true })
    }
  })

  test('an account connected before the local merge keeps local merge when the repository has no GitHub remote', async () => {
    const { rm } = await import('node:fs/promises')
    const { workStreamWorktrees } = await import('../../db')
    const localMerge = await import('./local-merge')
    const repo = await localRepository()
    const runtime = spyOn(localMerge, 'squadRepositoryExec').mockResolvedValue({
      exec: repo.exec,
      workspace: repo.root,
    })
    const stop = spyOn(Agent.prototype, 'tryTerminate').mockResolvedValue(undefined)
    try {
      const definition = structuredClone(flow)
      definition.completion.mode = 'reviewed-merge'
      const merge = { method: 'local', reason: 'no-github-connection', resolvedAt: '2026-12-02T00:00:00.000Z' }
      // The ownership receipt names the repository; the editable metadata points elsewhere.
      const metadata = {
        completion: { mode: 'reviewed-merge', merge },
        git: { repository: `${repo.root}/elsewhere`, branch: 'work/local', baseBranch: 'main' },
      }
      const ready = async () => {
        const id = await create('active', definition)
        await advance(id, 'completed')
        await advance(id, 'approved')
        await db.update(workStreams).set({ metadata }).where(eq(workStreams.id, id))
        await db.insert(workStreamWorktrees).values({
          workStreamId: id,
          squadId,
          ownership: {
            workspace: repo.root,
            repository: repo.repository,
            commonDirectory: `${repo.repository}/.git`,
            gitDirectory: `${repo.repository}/.git/worktrees/none`,
            worktree: `${repo.root}/missing-worktree-${id}`,
            directoryIdentity: '1:1',
            branch: 'work/local',
            baseBranch: 'main',
          },
        })
        return id
      }
      assumeGitHubAccount()
      // No remote at all: no pull request could open, so the stream stays a local merge, under
      // the reason that now holds, and finish asks for the merge rather than a pull request.
      const noRemote = await ready()
      await expect(finishFlow(noRemote, 2, actor)).rejects.toThrow('a person must approve the changes first')
      const kept = await WorkStream.mustFind(noRemote)
      expect(kept.completionMode).toBe('reviewed-merge')
      expect(kept.mergeMethod).toBe('local')
      expect(kept.metadata.completion).toMatchObject({
        mode: 'reviewed-merge',
        merge: { method: 'local', reason: 'no-code-host-remote' },
      })
      // A remote that is clearly not GitHub keeps local merge too.
      await repo.git('remote', 'add', 'origin', 'https://gitlab.example.com/example/repo.git')
      const otherHost = await ready()
      await expect(finishFlow(otherHost, 2, actor)).rejects.toThrow('a person must approve the changes first')
      expect((await WorkStream.mustFind(otherHost)).metadata.completion).toMatchObject({
        mode: 'reviewed-merge',
        merge: { method: 'local', reason: 'no-code-host-remote' },
      })
      // Once approved, finish asks for the merge; once merged locally, both finish as local merges.
      await approveLocalMerge(noRemote)
      await approveLocalMerge(otherHost)
      await expect(finishFlow(noRemote, 2, actor)).rejects.toThrow("not contained in local base branch 'main'")
      await repo.git('merge', '-q', '--no-edit', 'work/local')
      expect((await finishFlow(noRemote, 2, actor)).status).toBe('done')
      expect((await finishFlow(otherHost, 2, actor)).status).toBe('done')
      expect((await WorkStream.mustFind(noRemote)).metadata.delivery).toMatchObject({
        localMerge: { repository: repo.repository, baseBranch: 'main' },
      })
    } finally {
      runtime.mockRestore()
      stop.mockRestore()
      await rm(repo.root, { recursive: true, force: true })
    }
  })

  test('a delivery pull request designated while a local merge is verified keeps the stream open', async () => {
    const { rm } = await import('node:fs/promises')
    const localMerge = await import('./local-merge')
    const { addTrackedResources } = await import('../work-streams/tracked-resources')
    const repo = await localRepository()
    let designate: (() => Promise<unknown>) | undefined
    const runtime = spyOn(localMerge, 'squadRepositoryExec').mockResolvedValue({
      exec: async (args: string[]) => {
        const run = designate
        designate = undefined
        await run?.()
        return repo.exec(args)
      },
      workspace: repo.root,
    })
    const stop = spyOn(Agent.prototype, 'tryTerminate').mockResolvedValue(undefined)
    try {
      const definition = structuredClone(flow)
      definition.completion.mode = 'reviewed-merge'
      const id = await create('active', definition)
      await advance(id, 'completed')
      await advance(id, 'approved')
      const merge = { method: 'local', reason: 'flow-selected-local-merge', resolvedAt: '2026-12-02T00:00:00.000Z' }
      await db
        .update(workStreams)
        .set({
          metadata: {
            completion: { mode: 'reviewed-merge', merge },
            git: { repository: repo.repository, branch: 'work/local', baseBranch: 'main', commit: repo.head },
          },
        })
        .where(eq(workStreams.id, id))
      await repo.git('merge', '-q', '--no-edit', 'work/local')
      designate = () =>
        addTrackedResources(id, [
          { integration: 'github', repository: 'example/docs', kind: 'pull_request', number: 7, delivery: true },
        ])
      await expect(finishFlow(id, 2, actor)).rejects.toThrow(
        'Delivery pull request example/docs#7 was designated while this finish was being verified'
      )
      expect((await WorkStream.mustFind(id)).status).toBe('active')
    } finally {
      runtime.mockRestore()
      stop.mockRestore()
      await rm(repo.root, { recursive: true, force: true })
    }
  })

  test('finish verifies against the base recorded at setup, not the editable metadata base', async () => {
    const { rm } = await import('node:fs/promises')
    const { workStreamWorktrees } = await import('../../db')
    const localMerge = await import('./local-merge')
    const repo = await localRepository()
    const runtime = spyOn(localMerge, 'squadRepositoryExec').mockResolvedValue({
      exec: repo.exec,
      workspace: repo.root,
    })
    const stop = spyOn(Agent.prototype, 'tryTerminate').mockResolvedValue(undefined)
    try {
      const definition = structuredClone(flow)
      definition.completion.mode = 'local-merge' as never
      const id = await create('active', definition)
      await advance(id, 'completed')
      await advance(id, 'approved')
      await db.insert(workStreamWorktrees).values({
        workStreamId: id,
        squadId,
        ownership: {
          workspace: repo.root,
          repository: repo.repository,
          commonDirectory: `${repo.repository}/.git`,
          gitDirectory: `${repo.repository}/.git/worktrees/none`,
          worktree: `${repo.root}/missing-worktree`,
          directoryIdentity: '1:1',
          branch: 'work/local',
          baseBranch: 'main',
        },
      })
      // The agent points the metadata base at its own branch, which trivially "contains" the work.
      await db
        .update(workStreams)
        .set({
          metadata: {
            completion: { mode: 'local-merge' },
            git: { repository: repo.repository, branch: 'work/local', baseBranch: 'work/local', commit: repo.head },
          },
        })
        .where(eq(workStreams.id, id))
      await expect(finishFlow(id, 2, actor)).rejects.toThrow("not contained in local base branch 'main'")
      await repo.git('merge', '-q', '--no-edit', 'work/local')
      expect((await finishFlow(id, 2, actor)).status).toBe('done')
      expect((await WorkStream.mustFind(id)).metadata.delivery).toMatchObject({ localMerge: { baseBranch: 'main' } })
    } finally {
      runtime.mockRestore()
      stop.mockRestore()
      await rm(repo.root, { recursive: true, force: true })
    }
  })

  test('a pull request stream finishing with no usable code host switches to local merge and says so', async () => {
    const { rm } = await import('node:fs/promises')
    const localMerge = await import('./local-merge')
    const repo = await localRepository()
    const runtime = spyOn(localMerge, 'squadRepositoryExec').mockResolvedValue({
      exec: repo.exec,
      workspace: repo.root,
    })
    const stop = spyOn(Agent.prototype, 'tryTerminate').mockResolvedValue(undefined)
    try {
      const definition = structuredClone(flow)
      definition.completion.mode = 'reviewed-merge'
      const id = await create('active', definition)
      await advance(id, 'completed')
      await advance(id, 'approved')
      await db
        .update(workStreams)
        .set({
          metadata: {
            completion: { mode: 'reviewed-merge' },
            git: { repository: repo.repository, branch: 'work/local', baseBranch: 'main' },
          },
        })
        .where(eq(workStreams.id, id))
      // The fixture squad has no GitHub account, so finish records a local merge instead of failing forever.
      const refusal = await finishFlow(id, 2, actor).catch((error) => error)
      expect(refusal).toMatchObject({ status: 409 })
      expect(refusal.message).toContain('this squad has no GitHub account connected')
      expect(refusal.message).toContain(`ficus workstream flow ${id}`)
      expect((await WorkStream.mustFind(id)).metadata.completion).toMatchObject({
        mode: 'reviewed-merge',
        merge: { method: 'local', reason: 'no-github-connection' },
      })
      await approveLocalMerge(id)
      await repo.git('merge', '-q', '--no-edit', 'work/local')
      expect((await finishFlow(id, 2, actor)).status).toBe('done')
    } finally {
      runtime.mockRestore()
      stop.mockRestore()
      await rm(repo.root, { recursive: true, force: true })
    }
  })
})

beforeAll(ensureLegacyWorkStreamFixtureSchema)
