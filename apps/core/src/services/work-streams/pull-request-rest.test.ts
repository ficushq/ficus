import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { workflowPresetSchema, type WorkflowDefinition } from '@ficus/shared'
import {
  agents,
  agentTypes,
  db,
  executions,
  inbox,
  squads,
  workflowBindings,
  workStreamFlowRuns,
  workStreams,
  workStreamWaits,
} from '../../db'
import { Agent } from '../../entities/Agent'
import { WorkStream } from '../../entities/WorkStream'
import * as githubApi from '../github/api-client'
import * as githubConnection from '../integrations/github/resolve-connection'
import { advanceFlow, attachFlow, dispatchFlow, getFlow, isCurrentFlowMessage } from '../workflows/execution'
import { finishOnVerifiedMerge } from '../workflows/merge-finish'
import { promoteEligibleQueuedStreams, runAdmissionReconcilerOnce, runSquadAdmissionMaintenance } from './admission'
import { recordInboxArrival } from './arrivals'
import { recordChangeRequestBinding } from './change-request-binding'
import { restsOnPullRequest } from './pull-request-rest'
import { computeWorkStreamCapacity } from './capacity'
import { deliverStackNoticesForDependency, reconcileStackedStreams, recordDependencyHead } from './dependency-stacking'

/**
 * Parked streams phase 5 (docs/wiki/workflows.md, "Pause, park, and resume"): a completion-ready
 * stream that waits only for its pull request rests, and parks after the grace like any other, so it
 * stops holding capacity. What needs its agent (a failed CI run, a person's message) asks for
 * capacity again; the merge finishes it without any.
 */

const prefix = `pr-rest-${randomUUID()}`
const agentTypeId = `${prefix}-worker`
const actor = { type: 'legacy' } as const
const primaryKey = 'github:example/repo:pull_request:42'
const GRACE = 30
let squadId: string
let flow: WorkflowDefinition
let send: ReturnType<typeof spyOn<Agent, 'sendMessage'>>
let terminate: ReturnType<typeof spyOn<Agent, 'tryTerminate'>>
let account: ReturnType<typeof spyOn<typeof githubConnection, 'hasGitHubAssignment'>>
let api: ReturnType<typeof spyOn<typeof githubApi, 'githubApiGet'>>
const hostZone = process.env.TZ
const removeSandbox = async () => {}

beforeAll(async () => {
  flow = workflowPresetSchema.parse(
    Bun.YAML.parse(
      await Bun.file(new URL('../../../../../config/workflows/builder-reviewer.yaml', import.meta.url)).text()
    )
  ).definition
  for (const participant of Object.values(flow.participants)) participant.agentTypeId = agentTypeId
  await db.insert(agentTypes).values({
    id: agentTypeId,
    name: 'Pull request rest worker',
    model: 'anthropic:claude-sonnet-4-5',
    systemPrompt: 'Pull request rest fixtures',
    extraScopes: ['workstreams:respond'],
  })
  const [squad] = await db
    .insert(squads)
    .values({ name: prefix, purpose: 'Pull request rest fixtures', blockedGraceMinutes: GRACE })
    .returning()
  squadId = squad!.id
  send = spyOn(Agent.prototype, 'sendMessage').mockResolvedValue({ success: true, status: 'queued', queued: true })
  terminate = spyOn(Agent.prototype, 'tryTerminate').mockResolvedValue(undefined)
})
afterAll(async () => {
  send?.mockRestore()
  terminate?.mockRestore()
  if (squadId) {
    const owned = await db.select({ id: agents.id }).from(agents).where(eq(agents.squadId, squadId))
    if (owned.length) {
      const ids = owned.map((a) => a.id)
      await db.delete(inbox).where(inArray(inbox.recipientId, ids))
      await db.delete(executions).where(inArray(executions.agentId, ids))
    }
    await db.delete(workStreams).where(eq(workStreams.squadId, squadId))
    await db.delete(agents).where(eq(agents.squadId, squadId))
    await db.delete(squads).where(eq(squads.id, squadId))
  }
  await db.delete(agentTypes).where(eq(agentTypes.id, agentTypeId))
})
beforeEach(async () => {
  account = spyOn(githubConnection, 'hasGitHubAssignment').mockResolvedValue(true)
  api = spyOn(githubApi, 'githubApiGet').mockResolvedValue({
    merged: true,
    state: 'closed',
    base: { ref: 'main' },
    head: { ref: 'work/s', sha: 'a'.repeat(40) },
  })
  // Each test owns the squad's streams.
  await db.delete(workStreams).where(eq(workStreams.squadId, squadId))
})
afterEach(() => {
  account.mockRestore()
  api.mockRestore()
  // Here rather than in the test that changes it, so a timed-out test cannot leave the process in another zone.
  if (hostZone === undefined) delete process.env.TZ
  else process.env.TZ = hostZone
})

async function advance(id: string, outcome: string) {
  const run = (await getFlow(id))!
  return advanceFlow(
    id,
    {
      expectedVersion: run.version,
      attemptId: run.state.activeAttemptId,
      action: 'complete',
      outcome,
      evidence: 'Verified result',
    },
    randomUUID(),
    actor
  )
}

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000)

/**
 * A builder-reviewer stream at completion-ready with its delivery pull request open, its crew idle,
 * and (unless `fresh`) everything that would restart the grace older than the grace.
 */
async function waitingForPullRequest(
  options: { mode?: 'reviewed-merge' | 'auto-merge' | 'pr-review'; bound?: boolean; fresh?: boolean } = {}
) {
  const definition = structuredClone(flow)
  definition.completion.mode = options.mode ?? 'reviewed-merge'
  if (options.mode === 'pr-review') definition.completion.followChanges = true
  const id = await db.transaction(async (tx) => {
    const [stream] = await tx.insert(workStreams).values({ squadId, title: prefix, status: 'active' }).returning()
    const run = await attachFlow(tx, stream!, { kind: 'inline', definition })
    await dispatchFlow(tx, stream!, run, [])
    return stream!.id
  })
  await advance(id, 'completed')
  await advance(id, 'approved')
  expect((await getFlow(id))!.state.status).toBe('completion-ready')
  await db
    .update(workStreams)
    .set({
      metadata: {
        codeHost: {
          integration: 'github',
          repository: 'example/repo',
          ...(options.bound === false ? {} : { changeRequest: { number: 42 } }),
        },
        git: { branch: 'work/s', baseBranch: 'main' },
        ...(options.bound === false
          ? {}
          : { delivery: { pullRequests: { [primaryKey]: { state: 'open', at: new Date().toISOString() } } } }),
      },
    })
    .where(eq(workStreams.id, id))
  await idleFor(id, options.fresh)
  return id
}

/** The crew idle and (unless `fresh`) everything that would restart the grace older than the grace. */
async function idleFor(id: string, fresh?: boolean) {
  await db
    .update(workStreams)
    .set({ lastAdmittedAt: fresh ? new Date() : minutesAgo(GRACE + 5) })
    .where(eq(workStreams.id, id))
  await db
    .update(workStreamFlowRuns)
    .set({ updatedAt: fresh ? new Date() : minutesAgo(GRACE + 5) })
    .where(eq(workStreamFlowRuns.workStreamId, id))
  // The crew received its step assignments (the mocked turns never accept them).
  const crew = await db
    .select({ agentId: workflowBindings.agentId })
    .from(workflowBindings)
    .where(eq(workflowBindings.workStreamId, id))
  await db
    .update(inbox)
    .set({ deliveredAt: minutesAgo(GRACE + 5) })
    .where(
      and(
        inArray(
          inbox.recipientId,
          crew.map((row) => row.agentId)
        ),
        isNull(inbox.deliveredAt)
      )
    )
}

async function deliveryAgent(id: string) {
  const run = (await getFlow(id))!
  const last = run.state.attempts.at(-1)!
  return run.attemptAgents[String(last.id)]!
}

async function statusOf(id: string) {
  return (await WorkStream.mustFind(id)).status
}

async function capacityOf(id: string) {
  const stream = await WorkStream.mustFind(id)
  return (await computeWorkStreamCapacity([stream])).get(id)
}

/** An undelivered inbox row for a crew agent, recorded as an arrival, as the inbox write does. */
async function hold(id: string, input: { senderType?: 'user' | 'system'; metadata?: Record<string, unknown> } = {}) {
  const agentId = await deliveryAgent(id)
  await db.transaction(async (tx) => {
    const metadata = { workStreamId: id, ...input.metadata }
    const [row] = await tx
      .insert(inbox)
      .values({
        recipientType: 'agent',
        recipientId: agentId,
        senderType: input.senderType ?? 'user',
        subject: 'Held',
        content: 'Recorded while parked',
        metadata,
      })
      .returning()
    expect(
      await recordInboxArrival(tx, {
        id: row!.id,
        recipientType: 'agent',
        recipientId: agentId,
        senderType: row!.senderType,
        metadata,
      })
    ).not.toBeNull()
  })
}

describe('a completion-ready stream waiting only for its pull request', () => {
  test.each(['reviewed-merge', 'auto-merge', 'pr-review'] as const)(
    '%s: rests, parks once idle for the grace, and stays parked with capacity free',
    async (mode) => {
      const id = await waitingForPullRequest({ mode })
      expect((await capacityOf(id))?.state).toBe('resting')

      const { parked } = await runSquadAdmissionMaintenance(squadId, { removeSandbox })
      expect(parked.map((ws) => ws.id)).toContain(id)
      expect(await statusOf(id)).toBe('queued')
      // Nothing an agent could do: waiting on someone, holding no queue position.
      expect(await capacityOf(id)).toMatchObject({ state: 'waiting_on_someone', pendingCount: 0 })
      expect((await capacityOf(id))?.position).toBeUndefined()

      // Free capacity does not readmit it: a rest is not work.
      await promoteEligibleQueuedStreams(squadId)
      await runSquadAdmissionMaintenance(squadId, { removeSandbox })
      expect(await statusOf(id)).toBe('queued')
    }
  )

  test('is not parked inside the grace, which runs from reaching completion-ready and from admission', async () => {
    const id = await waitingForPullRequest({ fresh: true })
    await runSquadAdmissionMaintenance(squadId, { removeSandbox })
    expect(await statusOf(id)).toBe('active')

    // Completion-ready long ago, but admitted a minute ago (for example to handle a failed CI run).
    await db
      .update(workStreamFlowRuns)
      .set({ updatedAt: minutesAgo(GRACE + 5) })
      .where(eq(workStreamFlowRuns.workStreamId, id))
    await db
      .update(workStreams)
      .set({ lastAdmittedAt: minutesAgo(1) })
      .where(eq(workStreams.id, id))
    await runSquadAdmissionMaintenance(squadId, { removeSandbox })
    expect(await statusOf(id)).toBe('active')
  })

  test('is never parked while a crew execution is live, nor within the grace after it ends', async () => {
    const id = await waitingForPullRequest()
    const agentId = await deliveryAgent(id)
    const [running] = await db.insert(executions).values({ agentId, status: 'running' }).returning()
    await runSquadAdmissionMaintenance(squadId, { removeSandbox })
    expect(await statusOf(id)).toBe('active')

    await db
      .update(executions)
      .set({ status: 'completed', endedAt: minutesAgo(1) })
      .where(eq(executions.id, running!.id))
    await runSquadAdmissionMaintenance(squadId, { removeSandbox })
    expect(await statusOf(id)).toBe('active')

    await db
      .update(executions)
      .set({ endedAt: minutesAgo(GRACE + 1) })
      .where(eq(executions.id, running!.id))
    await runSquadAdmissionMaintenance(squadId, { removeSandbox })
    expect(await statusOf(id)).toBe('queued')
  })

  test('is not parked while something deliverable waits for its agent', async () => {
    const id = await waitingForPullRequest()
    await hold(id)
    await runSquadAdmissionMaintenance(squadId, { removeSandbox })
    expect(await statusOf(id)).toBe('active')
  })

  test('without a bound delivery pull request there is still work to do, so it neither rests nor parks', async () => {
    const id = await waitingForPullRequest({ bound: false })
    await runSquadAdmissionMaintenance(squadId, { removeSandbox })
    expect(await statusOf(id)).toBe('active')
    // Parked by hand, it is admitted again at once, as before.
    await db.update(workStreams).set({ status: 'queued' }).where(eq(workStreams.id, id))
    await promoteEligibleQueuedStreams(squadId)
    expect(await statusOf(id)).toBe('active')
  })

  test('a reopened stream still bound to the pull request its earlier pass settled does not rest; rebound, it rests on the new one', async () => {
    const id = await waitingForPullRequest()
    await db
      .update(workStreams)
      .set({
        metadata: sql`jsonb_set(${workStreams.metadata}, ${`{delivery,pullRequests,${primaryKey},state}`}::text[], '"merged"')`,
      })
      .where(eq(workStreams.id, id))
    expect(await finishOnVerifiedMerge(id)).toBe('finished')
    await (await WorkStream.mustFind(id)).reopen()
    await db.update(workStreams).set({ status: 'active' }).where(eq(workStreams.id, id))
    await advance(id, 'completed')
    await advance(id, 'approved')
    await idleFor(id)
    const run = (await getFlow(id))!
    expect(run.state.settledDeliveries).toEqual([expect.objectContaining({ key: primaryKey })])
    // Nothing would finish it on PR 42, so it stays admitted where its participant can act.
    expect(restsOnPullRequest(run, (await WorkStream.mustFind(id)).metadata)).toBe(false)
    await runSquadAdmissionMaintenance(squadId, { removeSandbox })
    expect(await statusOf(id)).toBe('active')

    // The next pass's pull request takes the binding, and the stream rests on it.
    expect(
      await recordChangeRequestBinding(
        id,
        { integration: 'github', repository: 'example/repo' },
        { number: 43 },
        { replaceSettled: true }
      )
    ).toBe(true)
    expect(restsOnPullRequest(run, (await WorkStream.mustFind(id)).metadata)).toBe(true)
    await idleFor(id)
    await runSquadAdmissionMaintenance(squadId, { removeSandbox })
    expect(await statusOf(id)).toBe('queued')
  })

  test('a paused stream is left to its pause', async () => {
    const id = await waitingForPullRequest()
    await db
      .update(workStreams)
      .set({
        pause: { id: randomUUID(), pausedAt: new Date().toISOString(), reason: null, parkAt: null, agentIds: [] },
      })
      .where(eq(workStreams.id, id))
    await runSquadAdmissionMaintenance(squadId, { removeSandbox })
    expect(await statusOf(id)).toBe('active')
  })
})

describe('a stream parked while it waits for its pull request', () => {
  async function parkedOnPullRequest() {
    const id = await waitingForPullRequest()
    await runSquadAdmissionMaintenance(squadId, { removeSandbox })
    expect(await statusOf(id)).toBe('queued')
    return id
  }

  test('a successful CI run travels with the next batch; a failed one asks for capacity and admits it', async () => {
    const id = await parkedOnPullRequest()
    await hold(id, { senderType: 'system', metadata: { source: 'integration-notification', conclusion: 'success' } })
    await promoteEligibleQueuedStreams(squadId)
    expect(await statusOf(id)).toBe('queued')
    expect(await capacityOf(id)).toMatchObject({ state: 'waiting_on_someone', pendingCount: 1 })

    await hold(id, { senderType: 'system', metadata: { source: 'integration-notification', conclusion: 'failure' } })
    expect(await capacityOf(id)).toMatchObject({ state: 'waiting_for_capacity', position: 1 })
    await promoteEligibleQueuedStreams(squadId)
    expect(await statusOf(id)).toBe('active')
  })

  test("a person's message admits it", async () => {
    const id = await parkedOnPullRequest()
    await hold(id)
    await promoteEligibleQueuedStreams(squadId)
    expect(await statusOf(id)).toBe('active')
  })

  test('the merge finishes it without admission', async () => {
    const id = await parkedOnPullRequest()
    const [stream] = await db.select().from(workStreams).where(eq(workStreams.id, id))
    await db
      .update(workStreams)
      .set({
        metadata: {
          ...(stream!.metadata as object),
          delivery: { pullRequests: { [primaryKey]: { state: 'merged', at: new Date().toISOString() } } },
        },
      })
      .where(eq(workStreams.id, id))
    expect(await finishOnVerifiedMerge(id)).toBe('finished')
    expect(await statusOf(id)).toBe('done')
  })
})

describe('a stream stacked on another that parks while it waits for its pull request', () => {
  /** Parked after the grace, built on `dependency`'s branch, which still holds its delivery. */
  async function parkedOnStack() {
    const [dependency] = await db
      .insert(workStreams)
      .values({ squadId, title: `${prefix} dependency`, status: 'active' })
      .returning()
    const id = await waitingForPullRequest()
    await db
      .update(workStreams)
      .set({
        dependsOn: [dependency!.id],
        dependencyEdges: {
          [dependency!.id]: {
            condition: 'ready',
            readyUnlockedAt: minutesAgo(60).toISOString(),
            stack: { mode: 'stacked', decidedAt: minutesAgo(60).toISOString(), branch: 'work/dependency' },
          },
        },
      })
      .where(eq(workStreams.id, id))
    await runSquadAdmissionMaintenance(squadId, { removeSandbox })
    expect(await statusOf(id)).toBe('queued')
    return { id, dependencyId: dependency!.id }
  }

  const notices = (id: string, event: string) =>
    db
      .select()
      .from(inbox)
      .where(and(sql`${inbox.metadata}->>'workStreamId' = ${id}`, sql`${inbox.metadata}->>'event' = ${event}`))

  test('the dependency merging tells its delivery agent, which asks for capacity and admits it', async () => {
    const { id, dependencyId } = await parkedOnStack()
    await db.update(workStreams).set({ status: 'done' }).where(eq(workStreams.id, dependencyId))
    await deliverStackNoticesForDependency(dependencyId)
    const [notice] = await notices(id, 'dependency_merged')
    expect(notice?.recipientId).toBe(await deliveryAgent(id))
    const run = (await getFlow(id))!
    expect(notice?.metadata).toMatchObject({
      source: 'work-stream-stack',
      attemptId: run.state.attempts.at(-1)!.id,
      deliveryVersion: run.version,
    })
    expect(await isCurrentFlowMessage(notice!, { ignoreParked: true })).toBe(true)
    expect(
      await isCurrentFlowMessage(
        { ...notice!, metadata: { ...notice!.metadata, deliveryVersion: run.version - 1 } },
        { ignoreParked: true }
      )
    ).toBe(false)
    expect(await capacityOf(id)).toMatchObject({ state: 'waiting_for_capacity', pendingCount: 1 })
    await promoteEligibleQueuedStreams(squadId)
    expect(await statusOf(id)).toBe('active')
  })

  test('the reconciler backstop sends the same notice once', async () => {
    const { id, dependencyId } = await parkedOnStack()
    await db.update(workStreams).set({ status: 'done' }).where(eq(workStreams.id, dependencyId))
    await reconcileStackedStreams()
    await reconcileStackedStreams()
    expect(await notices(id, 'dependency_merged')).toHaveLength(1)
  })

  test('a new head on the dependency is only a notice: it waits for the stream to run again', async () => {
    const { id, dependencyId } = await parkedOnStack()
    await recordDependencyHead(dependencyId, 'b'.repeat(40))
    await reconcileStackedStreams()
    expect(await notices(id, 'dependency_head_changed')).toHaveLength(0)
    expect(await statusOf(id)).toBe('queued')
  })
})

describe('review fixes', () => {
  test('the admission reconciler parks a resting stream in a squad with nothing queued and no wait', async () => {
    const id = await waitingForPullRequest()
    await runAdmissionReconcilerOnce()
    expect(await statusOf(id)).toBe('queued')
  })

  test('a wait cleared on a parked resting stream tells its delivery agent and admits it', async () => {
    const id = await waitingForPullRequest()
    await (await WorkStream.mustFind(id)).block({ message: 'Hold the merge' })
    await db
      .update(workStreamWaits)
      .set({ openedAt: minutesAgo(GRACE + 1) })
      .where(eq(workStreamWaits.workStreamId, id))
    await runSquadAdmissionMaintenance(squadId, { removeSandbox })
    expect(await statusOf(id)).toBe('queued')

    await (await WorkStream.mustFind(id)).unblock({ note: 'Go ahead' })
    const resolved = await db
      .select()
      .from(inbox)
      .where(
        and(
          eq(inbox.recipientId, await deliveryAgent(id)),
          sql`${inbox.metadata}->>'source' = 'workflow-wait-resolution'`
        )
      )
    expect(resolved).toHaveLength(1)
    // Closing the wait asks for admission at once; with capacity free the notice admits it.
    await promoteEligibleQueuedStreams(squadId)
    expect(await statusOf(id)).toBe('active')
    // Delivered on the admitted stream, the resolution is still current for the delivery agent.
    expect(await isCurrentFlowMessage(resolved[0]!)).toBe(true)
  })

  test("a delivery agent's failed turn keeps the stream admitted, where the failure shows, until a newer turn", async () => {
    const id = await waitingForPullRequest()
    const agentId = await deliveryAgent(id)
    await db
      .insert(executions)
      .values({ agentId, status: 'failed', failureReason: 'Turn died', endedAt: minutesAgo(GRACE + 2) })
    await runSquadAdmissionMaintenance(squadId, { removeSandbox })
    expect(await statusOf(id)).toBe('active')
    const { computeDerivedStates } = await import('./derived-state')
    expect((await computeDerivedStates([await WorkStream.mustFind(id)])).get(id)?.derivedState).toBe('execution_failed')

    // Newer than the failed turn, and past the grace by a minute, not exactly on it: the database's
    // clock decides, and it can run slightly behind this host's.
    await db.insert(executions).values({ agentId, status: 'completed', endedAt: minutesAgo(GRACE + 1) })
    await runSquadAdmissionMaintenance(squadId, { removeSandbox })
    expect(await statusOf(id)).toBe('queued')
  })
})

test('the grace from completion-ready reads the stored time as UTC, whatever the host zone', async () => {
  // The test runner forces UTC, which would hide a local-time read; run west of UTC.
  process.env.TZ = 'America/Los_Angeles'
  const id = await waitingForPullRequest()
  await db
    .update(workStreamFlowRuns)
    .set({ updatedAt: minutesAgo(1) })
    .where(eq(workStreamFlowRuns.workStreamId, id))
  await runSquadAdmissionMaintenance(squadId, { removeSandbox })
  expect(await statusOf(id)).toBe('active')

  await db
    .update(workStreamFlowRuns)
    .set({ updatedAt: minutesAgo(GRACE + 1) })
    .where(eq(workStreamFlowRuns.workStreamId, id))
  await runSquadAdmissionMaintenance(squadId, { removeSandbox })
  expect(await statusOf(id)).toBe('queued')
})

test('the fixture binds its delivery agent to the stream', async () => {
  const id = await waitingForPullRequest()
  const agentId = await deliveryAgent(id)
  const [binding] = await db.select().from(workflowBindings).where(eq(workflowBindings.agentId, agentId))
  expect(binding?.workStreamId).toBe(id)
})
