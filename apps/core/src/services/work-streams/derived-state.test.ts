import {
  CODE_HOST_DELIVERY_PRESENTATION_CASES,
  WORK_STREAM_PRESENTATION_CASES,
} from '@ficus/shared/test-fixtures/work-stream-presentation'
import { storedLegacyWorkStream } from '../../test-utils/stored-legacy-work-stream'
import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { and, eq, like, inArray } from 'drizzle-orm'
import { db } from '../../db'
import {
  agents,
  agentTypes,
  executions,
  squads,
  workStreamFlowRuns,
  workStreams,
  workStreamWaits,
} from '../../db/schema'
import { Squad } from '../../entities/Squad'
import { Agent } from '../../entities/Agent'
import { WorkStream } from '../../entities/WorkStream'
import { AgentType } from '../../entities/AgentType'
import { computeDerivedStates, sortWaitsByDisplayPrecedence } from './derived-state'
import {
  createBlankWorkflow,
  createWorkflowRun,
  resolveWorkflow,
  workflowDefinitionSchema,
  type WorkStreamTerminalFailure,
  type WorkStreamWait,
} from '@ficus/shared'

describe('work-stream derived state', () => {
  let testPrefix: string
  let squad: Squad
  let testAgentTypeId: string
  const createdAgentIds: string[] = []

  beforeEach(async () => {
    testPrefix = `wsder-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    testAgentTypeId = `${testPrefix}-agent-type`
    await AgentType.create({
      id: testAgentTypeId,
      model: 'anthropic:claude-sonnet-4-5',
      name: 'Derived Test Agent Type',
      systemPrompt: 'You are a test agent.',
    })
    squad = await Squad.create({ name: `${testPrefix} Squad`, purpose: 'derived tests' })
  })

  afterEach(async () => {
    await db.delete(workStreams).where(eq(workStreams.squadId, squad.id))
    if (createdAgentIds.length) {
      await db.delete(executions).where(inArray(executions.agentId, createdAgentIds))
      await db.delete(agents).where(inArray(agents.id, createdAgentIds))
      createdAgentIds.length = 0
    }
    await db.delete(squads).where(like(squads.name, `${testPrefix}%`))
    await db.delete(agentTypes).where(like(agentTypes.id, `${testPrefix}%`))
  })

  async function createAgent(): Promise<Agent> {
    const agent = await Agent.create({ agentTypeId: testAgentTypeId, squadId: squad.id })
    createdAgentIds.push(agent.id)
    return agent
  }

  async function createStream(title: string, overrides: Partial<Parameters<typeof WorkStream.create>[0]> = {}) {
    return storedLegacyWorkStream({ squadId: squad.id, title: `${testPrefix} ${title}`, ...overrides })
  }

  async function derived(ws: WorkStream) {
    const fresh = await WorkStream.mustFind(ws.id)
    return (await computeDerivedStates([fresh])).get(ws.id)!
  }

  it('queues a canonical gate behind owner/manager holds, but not sibling holds, and retains wait identity', async () => {
    const ws = await createStream('queued human review')
    const { flowWaitReference } = await import('../workflows/wait-policy')
    const [gate] = await db
      .insert(workStreamWaits)
      .values({
        workStreamId: ws.id,
        type: 'manual',
        resolutionHandler: 'workflow',
        flowAttemptId: 2,
        referenceId: flowWaitReference(ws.id, 'human', 2),
        createdBy: 'system',
      })
      .returning()
    expect((await derived(ws)).derivedState).toBe('in_review')
    for (const actor of ['owner', 'manager'] as const) {
      const [hold] = await db
        .insert(workStreamWaits)
        .values({ workStreamId: ws.id, type: 'manual', actor, createdBy: 'system' })
        .returning()
      const blocked = await derived(ws)
      expect(blocked.derivedState).toBe('blocked')
      expect(blocked.openWaits.map((wait) => wait.id)).toEqual([hold!.id, gate!.id])
      await db.update(workStreamWaits).set({ flowAttemptId: 3 }).where(eq(workStreamWaits.id, hold!.id))
      expect((await derived(ws)).derivedState).toBe('in_review')
      await db.delete(workStreamWaits).where(eq(workStreamWaits.id, hold!.id))
    }
    expect((await derived(ws)).openWaits[0]!.id).toBe(gate!.id)
  })

  it("puts the approver of each workflow gate's step on its wait, so clients apply the same decide rule", async () => {
    const ws = await createStream('gate approvers')
    const { flowWaitReference } = await import('../workflows/wait-policy')
    const definition = createBlankWorkflow()
    definition.steps[0]!.outcomes = { completed: { parallel: ['design-approval', 'scope-approval'], join: 'finish' } }
    for (const [id, approver] of [
      ['design-approval', 'reviewers'],
      ['scope-approval', 'assigned-reviewers'],
    ] as const)
      definition.steps.push({
        id,
        kind: 'human-approval',
        approver,
        instructions: 'Decide.',
        output: 'A decision.',
        outcomes: { approved: { next: 'finish' } },
      })
    const state = createWorkflowRun(workflowDefinitionSchema.parse(definition))
    // Both gates running: attempt 2 is the any-reviewer gate, attempt 3 the assigned-reviewers one.
    const { step: _agentStep, ...first } = state.attempts[0]!
    state.attempts.push(
      { ...first, id: 2, stepId: 'design-approval', status: 'running' },
      { ...first, id: 3, stepId: 'scope-approval', status: 'running' }
    )
    await db.insert(workStreamFlowRuns).values({
      workStreamId: ws.id,
      activated: true,
      state,
      source: resolveWorkflow({ kind: 'inline', definition }),
      createRequestId: crypto.randomUUID(),
      createRequestHash: 'test',
      createdBy: 'test',
    })
    const gate = (attemptId: number) => ({
      workStreamId: ws.id,
      type: 'manual' as const,
      resolutionHandler: 'workflow' as const,
      flowAttemptId: attemptId,
      referenceId: flowWaitReference(ws.id, 'human', attemptId),
      createdBy: 'system' as const,
    })
    const rows = await db
      .insert(workStreamWaits)
      .values([gate(2), gate(3), { workStreamId: ws.id, type: 'question', flowAttemptId: 2, createdBy: 'agent' }])
      .returning()
    const byId = new Map((await derived(ws)).openWaits.map((wait) => [wait.id, wait]))
    expect(byId.get(rows[0]!.id)?.workflowGateApprover).toBe('reviewers')
    expect(byId.get(rows[1]!.id)?.workflowGateApprover).toBe('assigned-reviewers')
    // Only a gate's own wait carries it.
    expect(byId.get(rows[2]!.id)).not.toHaveProperty('workflowGateApprover')
  })

  it('serializes authoritative delivery and projects its approval wait without altering the wait', async () => {
    const ws = await createStream('approval')
    const { flowWaitReference } = await import('../workflows/wait-policy')
    const [wait] = await db
      .insert(workStreamWaits)
      .values({
        workStreamId: ws.id,
        type: 'manual',
        resolutionHandler: 'workflow',
        referenceId: flowWaitReference(ws.id, 'delivery', 0),
        createdBy: 'system',
      })
      .returning()
    const result = (
      await computeDerivedStates([ws], {
        loadDelivery: async () => new Map([[ws.id, { kind: 'approval' }]]),
      })
    ).get(ws.id)!
    const { selectWorkStreamPresentationState, workStreamNeedsHumanAttention, buildWorkInterestSnapshot } =
      await import('@ficus/shared')
    const json = { ...ws.toJson(), ...result }
    expect(result.derivedState).toBe('in_review')
    expect(result.delivery).toEqual({ kind: 'approval', approvalWaitId: wait!.id })
    expect(result.openWaits[0]!.type).toBe('manual')
    expect(selectWorkStreamPresentationState(json)).toBe('delivery_approval')
    expect(workStreamNeedsHumanAttention(json)).toBe(true)
    // Counted for a user who may act on every wait (the Live Activity counts per viewer).
    const actsOnAll = { can: () => true, identity: { type: 'user', userId: 'user-1' } }
    expect(buildWorkInterestSnapshot([json], { viewerFor: () => actsOnAll }).liveActivity.needsYouCount).toBe(1)
  })

  it('batch-loads active flow delivery independently of callers selecting metadata', async () => {
    const { workStreamFlowRuns } = await import('../../db/schema')
    const { attachFlow } = await import('../workflows/execution')
    const { workflowPresetSchema } = await import('@ficus/shared')
    const definition = workflowPresetSchema.parse(
      Bun.YAML.parse(
        await Bun.file(new URL('../../../../../config/workflows/builder-reviewer.yaml', import.meta.url)).text()
      )
    ).definition
    for (const participant of Object.values(definition.participants)) participant.agentTypeId = testAgentTypeId
    definition.completion = { mode: 'review-approval' }
    const ws = await createStream('batched delivery')
    await db.transaction(async (tx) => {
      const [stored] = await tx.select().from(workStreams).where(eq(workStreams.id, ws.id))
      const flow = await attachFlow(tx, stored!, { kind: 'inline', definition })
      await tx
        .update(workStreamFlowRuns)
        .set({ activated: true, state: { ...flow.state, status: 'completion-ready' } })
        .where(eq(workStreamFlowRuns.workStreamId, ws.id))
    })
    const states = await computeDerivedStates([{ id: ws.id, status: 'active', agentIds: [] }])
    expect(states.get(ws.id)).toMatchObject({
      derivedState: 'in_review',
      delivery: { kind: 'approval' },
      openWaits: [],
    })
  })

  it('a completion-ready flow waiting on its own delivery PR derives awaiting_delivery, never a dependency', async () => {
    const { workStreamFlowRuns } = await import('../../db/schema')
    const { attachFlow } = await import('../workflows/execution')
    const { workflowPresetSchema, selectWorkStreamPresentationState } = await import('@ficus/shared')
    const definition = workflowPresetSchema.parse(
      Bun.YAML.parse(
        await Bun.file(new URL('../../../../../config/workflows/builder-reviewer.yaml', import.meta.url)).text()
      )
    ).definition
    for (const participant of Object.values(definition.participants)) participant.agentTypeId = testAgentTypeId
    definition.completion = { mode: 'auto-merge', followChanges: true }
    // The stalled wire shape: an open bound PR, no dependsOn, no waits, no running attempt.
    const ws = await createStream('own delivery PR', {
      metadata: { codeHost: { integration: 'github', repository: 'acme/synthetic', changeRequest: { number: 4242 } } },
    })
    await db.transaction(async (tx) => {
      const [stored] = await tx.select().from(workStreams).where(eq(workStreams.id, ws.id))
      const flow = await attachFlow(tx, stored!, { kind: 'inline', definition })
      await tx
        .update(workStreamFlowRuns)
        .set({ activated: true, state: { ...flow.state, status: 'completion-ready' } })
        .where(eq(workStreamFlowRuns.workStreamId, ws.id))
    })
    const info = await derived(ws)
    expect(info).toMatchObject({ derivedState: 'awaiting_delivery', delivery: { kind: 'external' }, openWaits: [] })
    const json = JSON.parse(JSON.stringify({ ...(await WorkStream.mustFind(ws.id)).toJson(), ...info }))
    expect(selectWorkStreamPresentationState(json)).toBe('delivery_external')
    // Only a real dependency wait reads as one.
    await db
      .insert(workStreamWaits)
      .values({ workStreamId: ws.id, type: 'dependency', referenceId: crypto.randomUUID() })
    expect((await derived(ws)).derivedState).toBe('waiting_on_dependency')
  })

  it('a completion-ready stream stacked on an unmerged dependency waits on it, never on its code host', async () => {
    const { attachFlow } = await import('../workflows/execution')
    const { loadDeliveryPresentations } = await import('../workflows/delivery-state')
    const { workflowPresetSchema, selectWorkStreamPresentationState, buildWorkInterestSnapshot } =
      await import('@ficus/shared')
    const definition = workflowPresetSchema.parse(
      Bun.YAML.parse(
        await Bun.file(new URL('../../../../../config/workflows/builder-reviewer.yaml', import.meta.url)).text()
      )
    ).definition
    for (const participant of Object.values(definition.participants)) participant.agentTypeId = testAgentTypeId
    definition.completion = { mode: 'auto-merge', followChanges: true }
    const dependency = await createStream('stacked dependency')
    const ws = await createStream('stacked dependent', {
      metadata: { codeHost: { integration: 'github', repository: 'acme/synthetic', changeRequest: { number: 4243 } } },
    })
    const stackedEdge = {
      condition: 'ready' as const,
      readyUnlockedAt: new Date().toISOString(),
      stack: { mode: 'stacked' as const, decidedAt: new Date().toISOString(), branch: 'work/dependency' },
    }
    await db
      .update(workStreams)
      .set({ dependsOn: [dependency.id], dependencyEdges: { [dependency.id]: stackedEdge } })
      .where(eq(workStreams.id, ws.id))
    const completionReady = async (id: string) =>
      db.transaction(async (tx) => {
        const [stored] = await tx.select().from(workStreams).where(eq(workStreams.id, id))
        const flow = await attachFlow(tx, stored!, { kind: 'inline', definition })
        await tx
          .update(workStreamFlowRuns)
          .set({ activated: true, state: { ...flow.state, status: 'completion-ready' } })
          .where(eq(workStreamFlowRuns.workStreamId, id))
      })
    await completionReady(ws.id)
    const hold = [{ workStreamId: dependency.id, number: dependency.number }]
    const wire = async (info: Awaited<ReturnType<typeof derived>>) =>
      JSON.parse(JSON.stringify({ ...(await WorkStream.mustFind(ws.id)).toJson(), ...info }))

    // Real evidence (an open bound PR) would read as a code-host wait; the hold replaces it.
    const info = await derived(ws)
    expect(info).toMatchObject({ derivedState: 'waiting_on_dependency', deliveryHeldBy: hold, openWaits: [] })
    expect(info.delivery).toBeUndefined()
    expect((await loadDeliveryPresentations(db, [ws.id])).has(ws.id)).toBe(false)
    const json = await wire(info)
    expect(selectWorkStreamPresentationState(json)).toBe('waiting_on_dependency')
    expect(buildWorkInterestSnapshot([json]).top[0]).toMatchObject({
      presentationState: 'waiting_on_dependency',
      bucket: 'externalWait',
      deliveryHeldBy: hold,
    })

    // Changes requested on an older head of its own pull request is not surfaced while held.
    const changesRequested = { kind: 'failure', explanation: { codeHostReason: 'changes-requested' } } as const
    const withFailure = (
      await computeDerivedStates([await WorkStream.mustFind(ws.id)], {
        loadDelivery: async () => new Map([[ws.id, changesRequested]]),
      })
    ).get(ws.id)!
    expect(withFailure).toMatchObject({ derivedState: 'waiting_on_dependency', deliveryHeldBy: hold })
    expect(withFailure.delivery).toBeUndefined()

    // A stream not yet at delivery is not held in its status.
    const implementing = await createStream('stacked, still implementing')
    await db
      .update(workStreams)
      .set({ dependsOn: [dependency.id], dependencyEdges: { [dependency.id]: stackedEdge } })
      .where(eq(workStreams.id, implementing.id))
    expect((await derived(implementing)).deliveryHeldBy).toBeUndefined()

    // A ready edge that did not stack (different repository, say) holds nothing.
    await db
      .update(workStreams)
      .set({
        dependencyEdges: {
          [dependency.id]: {
            ...stackedEdge,
            stack: { mode: 'none', decidedAt: stackedEdge.readyUnlockedAt, reason: 'x' },
          },
        },
      })
      .where(eq(workStreams.id, ws.id))
    expect((await derived(ws)).derivedState).toBe('awaiting_delivery')
    await db
      .update(workStreams)
      .set({ dependencyEdges: { [dependency.id]: stackedEdge } })
      .where(eq(workStreams.id, ws.id))

    // Once the dependency is done, the existing code-host states apply again.
    await db.update(workStreams).set({ status: 'done' }).where(eq(workStreams.id, dependency.id))
    const released = await derived(ws)
    expect(released).toMatchObject({ derivedState: 'awaiting_delivery', delivery: { kind: 'external' } })
    expect(released.deliveryHeldBy).toBeUndefined()
    const failureAgain = (
      await computeDerivedStates([await WorkStream.mustFind(ws.id)], {
        loadDelivery: async () => new Map([[ws.id, changesRequested]]),
      })
    ).get(ws.id)!
    expect(selectWorkStreamPresentationState(await wire(failureAgain))).toBe('delivery_failure')
  })

  it('shared matrix survives derivation, JSON serialization, attention and both native projections', async () => {
    const { selectWorkStreamPresentationState, workStreamNeedsHumanAttention, buildWorkInterestSnapshot } =
      await import('@ficus/shared')
    for (const row of [...WORK_STREAM_PRESENTATION_CASES, ...CODE_HOST_DELIVERY_PRESENTATION_CASES].filter(
      (row) => row.facts.openWaits !== undefined
    )) {
      const ws = await createStream(row.name)
      for (const wait of row.facts.openWaits ?? [])
        await db.insert(workStreamWaits).values({
          workStreamId: ws.id,
          type: wait.type,
          createdBy: 'system',
          // Unknown actors are stored as-is and must serialize as human.
          ...(wait.actor ? { actor: wait.actor as 'human' } : {}),
        })
      const input = { ...ws.toJson(), ...row.facts, agentIds: ['matrix-agent'], assigneeAgentId: null }
      const derived = (
        await computeDerivedStates([input], {
          loadSlotWaits: async () =>
            new Map(
              row.facts.hasActiveSlotWait
                ? [[ws.id, { poolKey: 'heavy-work', attemptId: 1, position: 1, queuedCount: 1, queuedAt: '' }]]
                : []
            ),
          loadMonitoringAgentIds: async () => new Set(row.facts.hasActiveMonitor ? ['matrix-agent'] : []),
          loadDelivery: async () => new Map(row.facts.delivery ? [[ws.id, row.facts.delivery]] : []),
          loadDeliveryHolds: async () =>
            new Map(row.facts.deliveryHeldBy?.length ? [[ws.id, [...row.facts.deliveryHeldBy]]] : []),
          loadBusyAgentIds: async () => new Set(row.facts.derivedState === 'in_progress' ? ['matrix-agent'] : []),
          loadSurfacedFailures: async () =>
            new Map(
              row.facts.derivedState === 'execution_failed'
                ? [
                    [
                      'matrix-agent',
                      {
                        executionId: 'failure',
                        failureClass: null,
                        failureReason: null,
                        endedAt: new Date(),
                      },
                    ],
                  ]
                : []
            ),
        })
      ).get(ws.id)!
      expect(derived.derivedState).not.toBe('waiting_for_slot') // presentation-only, even with annotated input
      expect(derived.derivedState).not.toBe('monitoring')
      // A dependency hold replaces every delivery fact but a person's approval gate.
      const held = !!row.facts.deliveryHeldBy?.length
      expect(derived.delivery).toEqual(held && row.facts.delivery?.kind !== 'approval' ? undefined : row.facts.delivery)
      expect(derived.deliveryHeldBy).toEqual(held ? [...row.facts.deliveryHeldBy!] : undefined)
      const { delivery: _fixtureDelivery, ...rest } = input
      const json = JSON.parse(JSON.stringify({ ...rest, ...derived }))
      if (row.state === 'in_progress') expect(json.derivedState).toBe('in_progress')
      expect(selectWorkStreamPresentationState(json)).toBe(row.state)
      expect(workStreamNeedsHumanAttention(json)).toBe(row.attention)
      const actsOnAll = { can: () => true, identity: { type: 'user', userId: 'user-1' } }
      const snapshot = buildWorkInterestSnapshot([json], { viewerFor: () => actsOnAll })
      expect(snapshot.top[0]?.bucket).toBe(row.bucket)
      expect(snapshot.liveActivity.top[0]?.bucket).toBe(row.bucket)
      expect(snapshot.liveActivity.needsYouCount).toBe(row.attention ? 1 : 0)
    }
  })

  it('projects only queued waits enqueued in a current flow attempt, never historical or unrelated agents', async () => {
    const { slotPools, slotWaiters, workStreamFlowRuns } = await import('../../db/schema')
    const { attachFlow } = await import('../workflows/execution')
    const { workflowPresetSchema } = await import('@ficus/shared')
    const definition = workflowPresetSchema.parse(
      Bun.YAML.parse(
        await Bun.file(new URL('../../../../../config/workflows/builder-reviewer.yaml', import.meta.url)).text()
      )
    ).definition
    for (const participant of Object.values(definition.participants)) participant.agentTypeId = testAgentTypeId
    const agent = await createAgent()
    const other = await createAgent()
    const ws = await createStream('slot context', { assigneeAgentId: agent.id, agentIds: [agent.id, other.id] })
    await db.delete(executions).where(inArray(executions.agentId, [agent.id, other.id]))
    await db.transaction(async (tx) => {
      const [stored] = await tx.select().from(workStreams).where(eq(workStreams.id, ws.id))
      const flow = await attachFlow(tx, stored!, { kind: 'inline', definition })
      await tx
        .update(workStreamFlowRuns)
        .set({ activated: true, attemptAgents: { '1': agent.id }, state: flow.state })
        .where(eq(workStreamFlowRuns.workStreamId, ws.id))
    })
    const [pool] = await db
      .insert(slotPools)
      .values({ squadId: squad.id, key: 'test-wait', capacity: 1, createdBy: 'system' })
      .returning()
    const queuedAt = new Date()
    const [execution] = await db
      .insert(executions)
      .values({
        agentId: agent.id,
        status: 'completed',
        startedAt: new Date(queuedAt.getTime() - 1000),
        endedAt: new Date(queuedAt.getTime() + 1000),
        flowContext: { workStreamId: ws.id, attemptId: 1, stepId: 'build' },
      })
      .returning()
    const [waiter] = await db
      .insert(slotWaiters)
      .values({ poolId: pool!.id, ownerAgentId: agent.id, queuedAt })
      .returning()
    try {
      expect((await derived(ws)).hasActiveSlotWait).toBe(true)
      expect((await derived(ws)).derivedState).toBe('idle') // old client contract unchanged
      await db.update(executions).set({ status: 'running', endedAt: null }).where(eq(executions.id, execution!.id))
      expect((await derived(ws)).derivedState).toBe('in_progress')
      await db
        .update(executions)
        .set({ status: 'completed', endedAt: new Date(queuedAt.getTime() + 1000) })
        .where(eq(executions.id, execution!.id))
      for (const status of ['granted', 'canceled'] as const) {
        await db.update(slotWaiters).set({ status, endedAt: new Date() }).where(eq(slotWaiters.id, waiter!.id))
        expect((await derived(ws)).hasActiveSlotWait).toBe(false)
      }
      await db.update(slotWaiters).set({ status: 'queued', endedAt: null }).where(eq(slotWaiters.id, waiter!.id))
      await db
        .update(executions)
        .set({ startedAt: new Date(queuedAt.getTime() + 1) })
        .where(eq(executions.id, execution!.id))
      expect((await derived(ws)).hasActiveSlotWait).toBe(false)
      await db
        .update(executions)
        .set({ startedAt: new Date(queuedAt.getTime() - 1000) })
        .where(eq(executions.id, execution!.id))
      await db
        .update(executions)
        .set({ flowContext: { workStreamId: ws.id, attemptId: 99, stepId: 'old' } })
        .where(eq(executions.id, execution!.id))
      expect((await derived(ws)).hasActiveSlotWait).toBe(false)
      await db.update(slotWaiters).set({ ownerAgentId: other.id }).where(eq(slotWaiters.id, waiter!.id))
      expect((await derived(ws)).hasActiveSlotWait).toBe(false)
      // A second pool and current parallel participant keep the projection true
      // until the final relevant subscription ends, independently of the assignee.
      const [flow] = await db.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, ws.id))
      const parallel = { ...flow!.state, attempts: [...flow!.state.attempts, { ...flow!.state.attempts[0]!, id: 2 }] }
      await db
        .update(workStreamFlowRuns)
        .set({ state: parallel, attemptAgents: { '1': agent.id, '2': other.id } })
        .where(eq(workStreamFlowRuns.workStreamId, ws.id))
      await db.insert(executions).values({
        agentId: other.id,
        status: 'completed',
        startedAt: new Date(queuedAt.getTime() - 1000),
        endedAt: new Date(queuedAt.getTime() + 1000),
        flowContext: { workStreamId: ws.id, attemptId: 2, stepId: 'build' },
      })
      expect((await derived(ws)).hasActiveSlotWait).toBe(true)
      const [secondPool] = await db
        .insert(slotPools)
        .values({ squadId: squad.id, key: 'second-pool', capacity: 1, createdBy: 'system' })
        .returning()
      try {
        await db.insert(slotWaiters).values({ poolId: secondPool!.id, ownerAgentId: other.id, queuedAt })
        await db
          .update(slotWaiters)
          .set({ status: 'canceled', endedAt: new Date() })
          .where(eq(slotWaiters.id, waiter!.id))
        expect((await derived(ws)).hasActiveSlotWait).toBe(true)
        await db
          .update(workStreamFlowRuns)
          .set({
            state: { ...parallel, attempts: parallel.attempts.map((a) => ({ ...a, status: 'completed' as const })) },
          })
          .where(eq(workStreamFlowRuns.workStreamId, ws.id))
        expect((await derived(ws)).hasActiveSlotWait).toBe(false)
        await db.update(workStreamFlowRuns).set({ state: parallel }).where(eq(workStreamFlowRuns.workStreamId, ws.id))
        expect((await derived(ws)).hasActiveSlotWait).toBe(true)
        await db.delete(slotWaiters).where(eq(slotWaiters.poolId, secondPool!.id))
        expect((await derived(ws)).hasActiveSlotWait).toBe(false)
      } finally {
        await db.delete(slotWaiters).where(eq(slotWaiters.poolId, secondPool!.id))
        await db.delete(slotPools).where(eq(slotPools.id, secondPool!.id))
      }
    } finally {
      await db.delete(slotWaiters).where(eq(slotWaiters.poolId, pool!.id))
      await db.delete(slotPools).where(eq(slotPools.id, pool!.id))
    }
  })

  describe('live monitor context', () => {
    const createdMonitorAgentIds: string[] = []

    afterEach(async () => {
      const { monitors } = await import('../../db/schema')
      if (createdMonitorAgentIds.length)
        await db.delete(monitors).where(inArray(monitors.agentId, createdMonitorAgentIds.splice(0)))
    })

    async function startMonitor(agentId: string, status: 'starting' | 'running' | 'canceling' = 'running') {
      const { monitors } = await import('../../db/schema')
      createdMonitorAgentIds.push(agentId)
      const [row] = await db
        .insert(monitors)
        .values({
          agentId,
          sandboxId: 'sandbox',
          label: 'watch',
          command: 'tail -F log',
          processId: 'process',
          status,
          timeoutMs: 60_000,
          maxBatchLines: 20,
          maxBatchBytes: 4096,
          batchDebounceMs: 750,
        })
        .returning()
      return row!
    }

    async function setMonitorStatus(id: string, status: 'exited' | 'canceled' | 'timed-out' | 'failed' | 'overload') {
      const { monitors } = await import('../../db/schema')
      await db.update(monitors).set({ status, endedAt: new Date() }).where(eq(monitors.id, id))
    }

    it('marks an otherwise idle stream while a bound agent has a live monitor, keeping derivedState idle', async () => {
      const agent = await createAgent()
      const ws = await createStream('monitored', { assigneeAgentId: agent.id, agentIds: [agent.id] })
      expect(await derived(ws)).toMatchObject({ derivedState: 'idle', hasActiveMonitor: false })
      const monitor = await startMonitor(agent.id, 'starting')
      expect(await derived(ws)).toMatchObject({ derivedState: 'idle', hasActiveMonitor: true })
      for (const status of ['running', 'canceling'] as const) {
        const { monitors } = await import('../../db/schema')
        await db.update(monitors).set({ status }).where(eq(monitors.id, monitor.id))
        expect((await derived(ws)).hasActiveMonitor).toBe(true)
      }
      for (const status of ['exited', 'canceled', 'timed-out', 'failed', 'overload'] as const) {
        await setMonitorStatus(monitor.id, status)
        expect(await derived(ws)).toMatchObject({ derivedState: 'idle', hasActiveMonitor: false })
      }
    })

    it('counts any bound agent and their direct subagents, never unrelated agents', async () => {
      const assignee = await createAgent()
      const participant = await createAgent()
      const unrelated = await createAgent()
      const subagent = await Agent.create({
        agentTypeId: testAgentTypeId,
        squadId: squad.id,
        parentAgentId: participant.id,
      })
      createdAgentIds.unshift(subagent.id) // delete the child before its parent
      const ws = await createStream('participants', { assigneeAgentId: assignee.id, agentIds: [participant.id] })

      const unrelatedMonitor = await startMonitor(unrelated.id)
      expect((await derived(ws)).hasActiveMonitor).toBe(false)
      await setMonitorStatus(unrelatedMonitor.id, 'exited')

      const childMonitor = await startMonitor(subagent.id)
      expect((await derived(ws)).hasActiveMonitor).toBe(true)
      await setMonitorStatus(childMonitor.id, 'exited')
      expect((await derived(ws)).hasActiveMonitor).toBe(false)

      await startMonitor(participant.id)
      expect((await derived(ws)).hasActiveMonitor).toBe(true)
    })

    it('is not evaluated for streams that cannot present it: paused, waiting, queued or terminal', async () => {
      const agent = await createAgent()
      await startMonitor(agent.id)
      const binding = { assigneeAgentId: agent.id, agentIds: [agent.id] }
      const waiting = await createStream('waiting', binding)
      await db.insert(workStreamWaits).values({ workStreamId: waiting.id, type: 'question', createdBy: 'system' })
      const idle = await createStream('idle control', binding)
      const shape = (id: string, overrides: Record<string, unknown> = {}) => ({
        id,
        status: 'active' as const,
        ...binding,
        ...overrides,
      })
      const inputs = [
        shape(waiting.id),
        shape(crypto.randomUUID(), { status: 'queued' }),
        shape(crypto.randomUUID(), { status: 'done' }),
        shape(crypto.randomUUID(), { status: 'canceled' }),
        shape(crypto.randomUUID(), { pause: { id: 'p' } }),
      ]
      const states = await computeDerivedStates([...inputs, shape(idle.id)])
      for (const input of inputs) expect(states.get(input.id)?.hasActiveMonitor).toBe(false)
      expect(states.get(idle.id)?.hasActiveMonitor).toBe(true)
    })

    it('loads monitor context for a whole batch with one call, alongside a running execution', async () => {
      const { loadAgentsWithActiveMonitors } = await import('./active-monitors')
      const quiet = await createAgent()
      const watching = await createAgent()
      const working = await createAgent()
      await startMonitor(watching.id)
      await startMonitor(working.id)
      await db.insert(executions).values({ agentId: working.id, status: 'running', startedAt: new Date() })
      const streams = await Promise.all(
        [quiet, watching, working].map((agent, index) =>
          createStream(`batch ${index}`, { assigneeAgentId: agent.id, agentIds: [agent.id] })
        )
      )
      const calls: string[][] = []
      const states = await computeDerivedStates(await Promise.all(streams.map((ws) => WorkStream.mustFind(ws.id))), {
        loadMonitoringAgentIds: async (ids) => {
          calls.push(ids)
          return loadAgentsWithActiveMonitors(ids)
        },
      })
      expect(calls).toHaveLength(1)
      expect(calls[0]!.sort()).toEqual([quiet.id, watching.id, working.id].sort())
      expect(states.get(streams[0]!.id)).toMatchObject({ derivedState: 'idle', hasActiveMonitor: false })
      expect(states.get(streams[1]!.id)).toMatchObject({ derivedState: 'idle', hasActiveMonitor: true })
      // Running work keeps its own state; the selector lets in_progress win.
      expect(states.get(streams[2]!.id)).toMatchObject({ derivedState: 'in_progress', hasActiveMonitor: true })
      expect(await loadAgentsWithActiveMonitors([])).toEqual(new Set())
    })
  })

  it('in_progress requires a RUNNING execution for an assigned agent — assignee presence alone is NOT enough', async () => {
    const agent = await createAgent()
    const ws = await createStream('exec-check', { assigneeAgentId: agent.id, agentIds: [agent.id] })
    // The assignment notification queues a wake-up turn; clear it so the
    // no-execution baseline is real.
    await db.delete(executions).where(eq(executions.agentId, agent.id))

    // Assigned but no execution: ordinary neutral idle.
    expect((await derived(ws)).derivedState).toBe('idle')

    // A live execution flips it to in_progress.
    await db.insert(executions).values({ agentId: agent.id, status: 'running' })
    expect((await derived(ws)).derivedState).toBe('in_progress')

    // A settled execution does not count.
    await db
      .update(executions)
      .set({ status: 'completed', endedAt: new Date() })
      .where(eq(executions.agentId, agent.id))
    expect((await derived(ws)).derivedState).toBe('idle')
  })

  it('idle ONLY when no execution AND no wait', async () => {
    const agent = await createAgent()
    const ws = await createStream('idle-check', { assigneeAgentId: agent.id, agentIds: [agent.id] })
    await db.delete(executions).where(eq(executions.agentId, agent.id))
    expect((await derived(ws)).derivedState).toBe('idle')

    await ws.block({ message: 'held' })
    expect((await derived(ws)).derivedState).toBe('blocked')
    await ws.unblock()
    // The unblock notification wakes the assignee (queued execution) — clear
    // it to observe the no-execution/no-wait baseline again.
    await db.delete(executions).where(eq(executions.agentId, agent.id))
    expect((await derived(ws)).derivedState).toBe('idle')
  })

  it('open waits WIN over a running execution (the wait is the actionable fact)', async () => {
    const agent = await createAgent()
    const ws = await createStream('wait-beats-exec', { assigneeAgentId: agent.id, agentIds: [agent.id] })
    await db.insert(executions).values({ agentId: agent.id, status: 'running' })
    await ws.handoffForReview({ message: 'please review' })
    expect((await derived(ws)).derivedState).toBe('in_review')
  })

  it('display precedence pinned: review > question > dependency > manual', async () => {
    const ws = await createStream('precedence')
    const wsRow = await WorkStream.mustFind(ws.id)
    await db.insert(workStreamWaits).values([
      { workStreamId: wsRow.id, type: 'manual' },
      { workStreamId: wsRow.id, type: 'dependency', referenceId: crypto.randomUUID() },
      { workStreamId: wsRow.id, type: 'question', referenceId: crypto.randomUUID() },
      { workStreamId: wsRow.id, type: 'review' },
    ])

    const info = await derived(ws)
    expect(info.derivedState).toBe('in_review')
    expect(info.openWaits.map((w) => w.type)).toEqual(['review', 'question', 'dependency', 'manual'])

    // Peel off the front and re-derive: each next type takes over.
    await db
      .update(workStreamWaits)
      .set({ closedAt: new Date(), resolution: 'sent_back', resolutionNote: 'n' })
      .where(and(eq(workStreamWaits.workStreamId, wsRow.id), eq(workStreamWaits.type, 'review')))
    expect((await derived(ws)).derivedState).toBe('waiting_on_answer')
    await db
      .update(workStreamWaits)
      .set({ closedAt: new Date(), resolution: 'answered' })
      .where(and(eq(workStreamWaits.workStreamId, wsRow.id), eq(workStreamWaits.type, 'question')))
    expect((await derived(ws)).derivedState).toBe('waiting_on_dependency')
    await db
      .update(workStreamWaits)
      .set({ closedAt: new Date(), resolution: 'satisfied' })
      .where(and(eq(workStreamWaits.workStreamId, wsRow.id), eq(workStreamWaits.type, 'dependency')))
    expect((await derived(ws)).derivedState).toBe('blocked')
  })

  it('queued and terminal statuses derive as themselves; queued with a wait shows the wait display', async () => {
    const q = await createStream('queued-plain')
    await db.update(workStreams).set({ status: 'queued' }).where(eq(workStreams.id, q.id))
    expect((await derived(q)).derivedState).toBe('queued')

    await (await WorkStream.mustFind(q.id)).block({ message: 'parked hold' })
    expect((await derived(q)).derivedState).toBe('blocked')

    const d = await createStream('done-stream')
    await d.update({ status: 'done' })
    expect((await derived(d)).derivedState).toBe('done')

    const c = await createStream('canceled-stream')
    await c.cancel()
    expect((await derived(c)).derivedState).toBe('canceled')
  })

  it('execution_failed: a pre-tool platform refusal surfaces with terminal detail, never plain idle', async () => {
    const agent = await createAgent()
    const ws = await createStream('platform-refusal', { assigneeAgentId: agent.id, agentIds: [agent.id] })
    await db.delete(executions).where(eq(executions.agentId, agent.id))
    const endedAt = new Date()
    await db.insert(executions).values({
      agentId: agent.id,
      status: 'failed',
      error: 'Admission effect was refused by the durable fence',
      failureClass: 'platform_pre_tool_refusal',
      failureReason: 'admission_fence-closed',
      endedAt,
    })

    const info = await derived(ws)
    expect(info.derivedState).toBe('execution_failed')
    expect(info.terminalFailure).toEqual({
      executionId: expect.any(String),
      failureClass: 'platform_pre_tool_refusal',
      failureReason: 'admission_fence-closed',
      endedAt,
    })
  })

  it('execution_failed: a legacy NULL failed row still surfaces (the ambiguous idle case)', async () => {
    const agent = await createAgent()
    const ws = await createStream('legacy-failure', { assigneeAgentId: agent.id, agentIds: [agent.id] })
    await db.delete(executions).where(eq(executions.agentId, agent.id))
    await db.insert(executions).values({
      agentId: agent.id,
      status: 'failed',
      error: 'some old failure',
      failureClass: null,
      endedAt: new Date(),
    })

    const info = await derived(ws)
    expect(info.derivedState).toBe('execution_failed')
    expect(info.terminalFailure?.failureClass).toBeNull()
  })

  it('a provider_transport failure stays idle (auto-continued by the watchdog)', async () => {
    const agent = await createAgent()
    const ws = await createStream('transport-failure', { assigneeAgentId: agent.id, agentIds: [agent.id] })
    await db.delete(executions).where(eq(executions.agentId, agent.id))
    await db.insert(executions).values({
      agentId: agent.id,
      status: 'failed',
      error: 'Provider transport failure: The socket connection was closed unexpectedly',
      failureClass: 'provider_transport',
      failureReason: 'transport',
      endedAt: new Date(),
    })

    const info = await derived(ws)
    expect(info.derivedState).toBe('idle')
    expect(info.terminalFailure).toBeUndefined()
  })

  it('a newer running execution wins over a stale failure (in_progress, no terminal detail)', async () => {
    const agent = await createAgent()
    const ws = await createStream('race-running', { assigneeAgentId: agent.id, agentIds: [agent.id] })
    await db.delete(executions).where(eq(executions.agentId, agent.id))
    await db.insert(executions).values({
      agentId: agent.id,
      status: 'failed',
      failureClass: 'platform_pre_tool_refusal',
      failureReason: 'admission_fence-closed',
      endedAt: new Date(Date.now() - 60_000),
    })
    // Scheduler re-admitted: a NEWER execution is live.
    await db.insert(executions).values({ agentId: agent.id, status: 'running', startedAt: new Date() })

    const info = await derived(ws)
    expect(info.derivedState).toBe('in_progress')
    expect(info.terminalFailure).toBeUndefined()
  })

  it('a newer completed execution deterministically clears the failure display', async () => {
    const agent = await createAgent()
    const ws = await createStream('race-completed', { assigneeAgentId: agent.id, agentIds: [agent.id] })
    await db.delete(executions).where(eq(executions.agentId, agent.id))
    await db.insert(executions).values({
      agentId: agent.id,
      status: 'failed',
      failureClass: 'platform_pre_tool_refusal',
      failureReason: 'admission_fence-closed',
      endedAt: new Date(Date.now() - 120_000),
    })
    await db.insert(executions).values({
      agentId: agent.id,
      status: 'completed',
      endedAt: new Date(Date.now() - 60_000),
    })

    const info = await derived(ws)
    expect(info.derivedState).toBe('idle')
    expect(info.terminalFailure).toBeUndefined()
  })

  it('an open wait still wins over a surfaced failure', async () => {
    const agent = await createAgent()
    const ws = await createStream('wait-wins', { assigneeAgentId: agent.id, agentIds: [agent.id] })
    await db.delete(executions).where(eq(executions.agentId, agent.id))
    await db.insert(executions).values({
      agentId: agent.id,
      status: 'failed',
      failureClass: 'platform_pre_tool_refusal',
      failureReason: 'admission_fence-closed',
      endedAt: new Date(),
    })
    await ws.handoffForReview({ message: 'please review' })

    const info = await derived(ws)
    expect(info.derivedState).toBe('in_review')
    expect(info.terminalFailure).toBeUndefined()
  })

  it('the failure probe runs only for active-no-wait-no-busy agent ids', async () => {
    const busyAgent = await createAgent()
    const idleAgent = await createAgent()
    const waitedAgent = await createAgent()
    const busyStream = await createStream('probe-busy', {
      assigneeAgentId: busyAgent.id,
      agentIds: [busyAgent.id],
    })
    const idleStream = await createStream('probe-idle', {
      assigneeAgentId: idleAgent.id,
      agentIds: [idleAgent.id],
    })
    const waitedStream = await createStream('probe-waited', {
      assigneeAgentId: waitedAgent.id,
      agentIds: [waitedAgent.id],
    })
    await db.delete(executions).where(inArray(executions.agentId, [busyAgent.id, idleAgent.id, waitedAgent.id]))
    await db.insert(executions).values({ agentId: busyAgent.id, status: 'running' })
    await waitedStream.block({ message: 'held' })

    const probed: string[][] = []
    const failure: WorkStreamTerminalFailure = {
      executionId: 'exec-x',
      failureClass: 'platform_pre_tool_refusal',
      failureReason: 'admission_fence-closed',
      endedAt: new Date(),
    }
    const infos = await computeDerivedStates(
      [
        await WorkStream.mustFind(busyStream.id),
        await WorkStream.mustFind(idleStream.id),
        await WorkStream.mustFind(waitedStream.id),
      ],
      {
        loadSurfacedFailures: async (agentIds) => {
          probed.push([...agentIds])
          return new Map([[idleAgent.id, failure]])
        },
      }
    )
    expect(probed).toEqual([[idleAgent.id]])
    expect(infos.get(busyStream.id)!.derivedState).toBe('in_progress')
    expect(infos.get(idleStream.id)!.derivedState).toBe('execution_failed')
    expect(infos.get(idleStream.id)!.terminalFailure).toBe(failure)
    expect(infos.get(waitedStream.id)!.derivedState).toBe('blocked')
  })

  it('sortWaitsByDisplayPrecedence orders by type precedence then newest first', () => {
    const wait = (type: WorkStreamWait['type'], openedAt: string): WorkStreamWait => ({
      id: crypto.randomUUID(),
      workStreamId: 'ws',
      type,
      referenceId: null,
      message: null,
      createdBy: 'system',
      createdByAgentId: null,
      createdByUserId: null,
      completesOnApproval: true,
      openedAt,
      closedAt: null,
      resolution: null,
      resolutionNote: null,
    })
    const sorted = sortWaitsByDisplayPrecedence([
      wait('manual', '2026-01-02T00:00:00Z'),
      wait('dependency', '2026-01-01T00:00:00Z'),
      wait('manual', '2026-01-03T00:00:00Z'),
      wait('review', '2026-01-01T00:00:00Z'),
    ])
    expect(sorted.map((w) => [w.type, w.openedAt])).toEqual([
      ['review', '2026-01-01T00:00:00Z'],
      ['dependency', '2026-01-01T00:00:00Z'],
      ['manual', '2026-01-03T00:00:00Z'],
      ['manual', '2026-01-02T00:00:00Z'],
    ])
  })
})
