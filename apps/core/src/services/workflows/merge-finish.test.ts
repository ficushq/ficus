import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { workflowPresetSchema, type WorkflowDefinition } from '@ficus/shared'
import {
  agentQuestions,
  agents,
  agentTypes,
  db,
  inbox,
  squads,
  users,
  workflowBindings,
  workStreamReviewChanges,
  workStreams,
  workStreamWaits,
} from '../../db'
import * as dependencyEdges from '../work-streams/dependency-edges'
import * as deliveryPasses from './delivery-passes'
import { flowWaitReference } from './wait-policy'
import { Agent } from '../../entities/Agent'
import { WorkStream } from '../../entities/WorkStream'
import * as githubApi from '../github/api-client'
import * as githubConnection from '../integrations/github/resolve-connection'
import { closeOpenWaits, listOpenWaits, listWaitHistory, openWait } from '../work-streams/waits'
import {
  advanceFlow,
  attachFlow,
  dispatchFlow,
  deliverFlow,
  finishFlow,
  getFlow,
  isCurrentFlowMessage,
} from './execution'
import { wakeDeliveryParticipantIfReady } from './delivery-readiness'
import { loadDeliveryPresentations } from './delivery-state'
import {
  finishMergedAfterHoldClosed,
  finishOnVerifiedMerge,
  initMergeFinishHandlers,
  mergeFinishRetryForTest,
  observedDeliveryEnd,
  reconcileMergeFinishes,
  resetMergeFinishHandlersForTest,
  setMergeFinishClockForTest,
  ESCALATE_AFTER,
  MERGE_SETTLED_NOTE,
} from './merge-finish'
import { requestStructuredInput, resolveStructuredInput } from '../recovery/structured-input'
import { answerAgentQuestion, dismissAgentQuestion } from '../agents/questions'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { restsOnPullRequest } from '../work-streams/pull-request-rest'
import { addTrackedResources } from '../work-streams/tracked-resources'

const prefix = `merge-finish-${randomUUID()}`
const agentTypeId = `${prefix}-worker`
const actor = { type: 'legacy' } as const
const primaryKey = 'github:example/repo:pull_request:42'
let squadId: string
let managerId: string
let userId: string
let flow: WorkflowDefinition
let send: ReturnType<typeof spyOn<Agent, 'sendMessage'>>
let terminate: ReturnType<typeof spyOn<Agent, 'tryTerminate'>>
let account: ReturnType<typeof spyOn<typeof githubConnection, 'hasGitHubAssignment'>>
let api: ReturnType<typeof spyOn<typeof githubApi, 'githubApiGet'>>

const HEAD = 'a'.repeat(40)
const pull = (state: 'merged' | 'closed' | 'open', overrides: Record<string, unknown> = {}) => ({
  merged: state === 'merged',
  state: state === 'open' ? 'open' : 'closed',
  base: { ref: 'main' },
  head: { ref: 'work/s', sha: HEAD },
  ...overrides,
})

beforeAll(async () => {
  flow = workflowPresetSchema.parse(
    Bun.YAML.parse(
      await Bun.file(new URL('../../../../../config/workflows/builder-reviewer.yaml', import.meta.url)).text()
    )
  ).definition
  for (const participant of Object.values(flow.participants)) participant.agentTypeId = agentTypeId
  await db.insert(agentTypes).values({
    id: agentTypeId,
    name: 'Merge finish worker',
    model: 'anthropic:claude-sonnet-4-5',
    systemPrompt: 'Merge finish fixtures',
    extraScopes: ['workstreams:respond'],
  })
  const [squad] = await db.insert(squads).values({ name: prefix, purpose: 'Server merge finish fixtures' }).returning()
  squadId = squad!.id
  const [manager] = await db
    .insert(agents)
    .values({ squadId, agentTypeId, status: 'idle', metadata: { name: `${prefix}-manager` } })
    .returning()
  managerId = manager!.id
  await db.update(squads).set({ managerAgentId: managerId }).where(eq(squads.id, squadId))
  const [user] = await db
    .insert(users)
    .values({ email: `${prefix}@example.com`, displayName: 'Noah' })
    .returning()
  userId = user!.id
  send = spyOn(Agent.prototype, 'sendMessage').mockResolvedValue({ success: true, status: 'queued', queued: true })
  terminate = spyOn(Agent.prototype, 'tryTerminate').mockResolvedValue(undefined)
})
afterAll(async () => {
  send?.mockRestore()
  terminate?.mockRestore()
  if (squadId) {
    const owned = await db.select({ id: agents.id }).from(agents).where(eq(agents.squadId, squadId))
    if (owned.length)
      await db.delete(inbox).where(
        inArray(
          inbox.recipientId,
          owned.map((a) => a.id)
        )
      )
    await db.update(squads).set({ managerAgentId: null }).where(eq(squads.id, squadId))
    await db.delete(workStreams).where(eq(workStreams.squadId, squadId))
    await db.delete(agents).where(eq(agents.squadId, squadId))
    await db.delete(squads).where(eq(squads.id, squadId))
  }
  await db.delete(agentTypes).where(eq(agentTypes.id, agentTypeId))
  if (userId) await db.delete(users).where(eq(users.id, userId))
})
beforeEach(() => {
  account = spyOn(githubConnection, 'hasGitHubAssignment').mockResolvedValue(true)
  api = spyOn(githubApi, 'githubApiGet').mockResolvedValue(pull('merged'))
})
afterEach(() => {
  account.mockRestore()
  api.mockRestore()
  setMergeFinishClockForTest(undefined)
  resetMergeFinishHandlersForTest()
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

/** A builder-reviewer stream at completion-ready whose bound pull request a webhook reported. */
async function completionReady(
  options: { mode?: 'reviewed-merge' | 'auto-merge' | 'pr-review'; observed?: 'merged' | 'closed' | 'open' } = {}
) {
  const definition = structuredClone(flow)
  definition.completion.mode = options.mode ?? 'reviewed-merge'
  const id = await db.transaction(async (tx) => {
    const [stream] = await tx.insert(workStreams).values({ squadId, title: prefix, status: 'active' }).returning()
    const run = await attachFlow(tx, stream!, { kind: 'inline', definition })
    await dispatchFlow(tx, stream!, run, [])
    return stream!.id
  })
  await advance(id, 'completed')
  await advance(id, 'approved')
  await db
    .update(workStreams)
    .set({
      metadata: {
        codeHost: { integration: 'github', repository: 'example/repo', changeRequest: { number: 42 } },
        git: { branch: 'work/s', baseBranch: 'main' },
        delivery: {
          pullRequests: { [primaryKey]: { state: options.observed ?? 'merged', at: new Date().toISOString() } },
        },
      },
    })
    .where(eq(workStreams.id, id))
  return id
}

async function park(id: string) {
  await db.update(workStreams).set({ status: 'queued' }).where(eq(workStreams.id, id))
}

async function crewAgent(id: string) {
  const [binding] = await db.select().from(workflowBindings).where(eq(workflowBindings.workStreamId, id))
  return binding!.agentId
}

async function mail(id: string, source = 'merge-finish') {
  return db
    .select()
    .from(inbox)
    .where(and(sql`${inbox.metadata}->>'source' = ${source}`, sql`${inbox.metadata}->>'workStreamId' = ${id}`))
}

async function crewQuestion(id: string) {
  const agentId = await crewAgent(id)
  const [question] = await db
    .insert(agentQuestions)
    .values({ agentId, squadId, flowWorkStreamId: id, questionData: { questions: [] } })
    .returning()
  await openWait(db, { workStreamId: id, type: 'question', referenceId: question!.id, message: 'Ship the docs too?' })
  return question!.id
}

/** Reopen a finished or canceled stream and run its new pass to completion-ready, admitted. */
async function reopenToCompletionReady(id: string) {
  await (await WorkStream.mustFind(id)).reopen()
  await db.update(workStreams).set({ status: 'active' }).where(eq(workStreams.id, id))
  await advance(id, 'completed')
  await advance(id, 'approved')
  expect((await getFlow(id))!.state.status).toBe('completion-ready')
}

/** What the poller or an event recorded about one delivery pull request. */
async function observe(id: string, key: string, state: 'merged' | 'closed' | 'open') {
  await db
    .update(workStreams)
    .set({
      metadata: sql`jsonb_set(${workStreams.metadata}, ${`{delivery,pullRequests,${key}}`}::text[], ${JSON.stringify({ state, at: new Date().toISOString() })}::jsonb)`,
    })
    .where(eq(workStreams.id, id))
}

/** A pull request as the head-branch lookup lists it. */
const branchPull = (
  number: number,
  state: 'merged' | 'open' | 'closed',
  options: { headRepository?: string; base?: string } = {}
) => ({
  number,
  state: state === 'open' ? 'open' : 'closed',
  merged_at: state === 'merged' ? new Date().toISOString() : null,
  html_url: `https://github.com/example/repo/pull/${number}`,
  head: { ref: 'work/s', repo: { full_name: options.headRepository ?? 'example/repo' } },
  base: { ref: options.base ?? 'main' },
})

/**
 * The code host for an agent's finish on a reopened stream: the branch lists `listed`, each pull
 * request reads as `states` says (merged when unlisted), and `compare` answers containment.
 */
function codeHost(
  listed: ReturnType<typeof branchPull>[],
  options: { states?: Record<number, 'merged' | 'open'>; compare?: string; branchHead?: string } = {}
) {
  api.mockImplementation(((path: string) => {
    if (path.includes('pulls?head=')) return Promise.resolve(listed)
    if (path.includes('/compare/')) return Promise.resolve(options.compare ? { status: options.compare } : null)
    if (path.includes('/git/ref/'))
      return Promise.resolve(
        options.branchHead ? { ref: 'refs/heads/work/s', object: { sha: options.branchHead, type: 'commit' } } : null
      )
    const number = Number(path.split('/pulls/')[1])
    const later = new Date(Date.now() + 60_000).toISOString()
    return Promise.resolve(
      options.states?.[number] === 'open' ? pull('open') : pull('merged', { merged_at: later, closed_at: later })
    )
  }) as never)
}

function boundNumber(stream: WorkStream) {
  return (stream.metadata as { codeHost?: { changeRequest?: { number?: number } } }).codeHost?.changeRequest?.number
}

describe('the server finishes on a verified merge', () => {
  test('a merged delivery pull request finishes an active stream without an agent', async () => {
    const id = await completionReady()
    expect(await wakeDeliveryParticipantIfReady(id)).toBe('finished')
    expect((await WorkStream.mustFind(id)).status).toBe('done')
    // The live check decided, not the observation, and no agent was asked to finish.
    expect(api).toHaveBeenCalled()
    expect(await mail(id)).toHaveLength(0)
    expect(await mail(id, 'delivery-readiness')).toHaveLength(0)
  })

  test('a parked stream finishes too, and takes no capacity to do it', async () => {
    const id = await completionReady()
    await park(id)
    expect(await finishOnVerifiedMerge(id)).toBe('finished')
    expect((await WorkStream.mustFind(id)).status).toBe('done')
  })

  test('auto-merge finishes the same way', async () => {
    const id = await completionReady({ mode: 'auto-merge' })
    expect(await finishOnVerifiedMerge(id)).toBe('finished')
    expect((await WorkStream.mustFind(id)).status).toBe('done')
  })

  test('a reviewed pull request that closed without merging finishes a pr-review stream', async () => {
    api.mockResolvedValue(pull('closed'))
    const id = await completionReady({ mode: 'pr-review', observed: 'closed' })
    await park(id)
    expect(await finishOnVerifiedMerge(id)).toBe('finished')
    expect((await WorkStream.mustFind(id)).status).toBe('done')
  })

  test('nothing is observed merged: no code-host request and nothing finishes', async () => {
    const id = await completionReady({ observed: 'open' })
    expect(await finishOnVerifiedMerge(id)).toBe('not-merged')
    expect(api).not.toHaveBeenCalled()
    expect((await WorkStream.mustFind(id)).status).toBe('active')
  })

  test('a paused stream is left for a person', async () => {
    const id = await completionReady()
    await db
      .update(workStreams)
      .set({
        pause: { id: randomUUID(), pausedAt: new Date().toISOString(), reason: 'hold', parkAt: null, agentIds: [] },
      })
      .where(eq(workStreams.id, id))
    expect(await finishOnVerifiedMerge(id)).toBe('not-applicable')
    expect(api).not.toHaveBeenCalled()
    await db.update(workStreams).set({ pause: null }).where(eq(workStreams.id, id))
  })

  test('the reconciler finishes a merge the event path missed', async () => {
    const id = await completionReady()
    await park(id)
    await reconcileMergeFinishes([id])
    expect((await WorkStream.mustFind(id)).status).toBe('done')
  })
})

describe('open waits when the pull request merges', () => {
  test("the crew's own question is closed by the merge, not answered, and the owner is told once", async () => {
    const id = await completionReady()
    const questionId = await crewQuestion(id)
    expect(await finishOnVerifiedMerge(id)).toBe('finished')
    expect((await WorkStream.mustFind(id)).status).toBe('done')
    const [question] = await db.select().from(agentQuestions).where(eq(agentQuestions.id, questionId))
    expect(question).toMatchObject({ status: 'dismissed', dismissalReason: 'delivery-merged', answer: null })
    const [wait] = (await listWaitHistory(db, id)).filter((entry) => entry.referenceId === questionId)
    expect(wait).toMatchObject({ resolution: 'cleared', resolutionNote: MERGE_SETTLED_NOTE })
    const notices = await mail(id)
    expect(notices).toHaveLength(1)
    expect(notices[0]!.recipientId).toBe(managerId)
    expect(notices[0]!.content).toContain('Ship the docs too?')
    expect(notices[0]!.content).toContain('closed by the merge, not answered')
  })

  test("a crew agent's own input request closes with the merge", async () => {
    const id = await completionReady()
    const agentId = await crewAgent(id)
    // Opened by the builder during its step and still open at completion-ready.
    await db.insert(workStreamWaits).values({
      workStreamId: id,
      type: 'manual',
      flowAttemptId: 1,
      createdBy: 'agent',
      createdByAgentId: agentId,
      message: 'Confirm the release note wording',
    })
    expect(await finishOnVerifiedMerge(id)).toBe('finished')
    expect(await listOpenWaits(db, id)).toHaveLength(0)
  })

  test('a hold from a person keeps the merged stream open, and its closing goes to the delivery participant', async () => {
    const id = await completionReady()
    await park(id)
    const { wait } = await openWait(db, {
      workStreamId: id,
      type: 'manual',
      createdBy: 'operator',
      message: 'Hold until the release is announced',
    })
    const questionId = await crewQuestion(id)
    expect(await finishOnVerifiedMerge(id)).toBe('held')
    // An outside hold is checked before any code-host request, and nothing of the crew's is closed.
    expect(api).not.toHaveBeenCalled()
    expect((await WorkStream.mustFind(id)).status).toBe('queued')
    expect((await db.select().from(agentQuestions).where(eq(agentQuestions.id, questionId)))[0]!.status).toBe('open')
    const held = (await mail(id)).filter((row) => (row.metadata as { reason?: string }).reason === 'held')
    expect(held).toHaveLength(1)
    expect(held[0]!.content).toContain('Hold until the release is announced')
    // Asking again with the same hold tells nobody twice.
    expect(await finishOnVerifiedMerge(id)).toBe('held')
    expect((await mail(id)).filter((row) => (row.metadata as { reason?: string }).reason === 'held')).toHaveLength(1)

    // The hold closing without an approval hands the decision to the delivery participant.
    await closeOpenWaits(db, { waitId: wait.id }, 'cleared')
    await finishMergedAfterHoldClosed([id])
    expect((await WorkStream.mustFind(id)).status).toBe('queued')
    expect((await mail(id)).filter((row) => (row.metadata as { reason?: string }).reason === 'decided')).toHaveLength(1)
    expect((await db.select().from(agentQuestions).where(eq(agentQuestions.id, questionId)))[0]!.status).toBe('open')
  })

  test('a crew review handoff or a typed decision for a person keeps it open', async () => {
    for (const kind of ['review', 'decide'] as const) {
      const id = await completionReady()
      const agentId = await crewAgent(id)
      await db.insert(workStreamWaits).values({
        workStreamId: id,
        type: kind === 'review' ? 'review' : 'manual',
        createdBy: 'agent',
        createdByAgentId: agentId,
        actor: 'human',
        completesOnApproval: false,
        message: 'Pick the rollout date',
        ...(kind === 'decide'
          ? {
              structured: {
                request: { schemaVersion: 1, kind: 'decide', purpose: 'task-decision', actor: 'human' },
                summary: { text: 'Pick the rollout date' },
                version: 0,
              } as never,
            }
          : {}),
      })
      expect(await finishOnVerifiedMerge(id)).toBe('held')
      expect(api).not.toHaveBeenCalled()
      expect((await WorkStream.mustFind(id)).status).toBe('active')
      expect(await listOpenWaits(db, id)).toHaveLength(1)
    }
  })

  test("the manager's hold and an outside agent's question keep it open too", async () => {
    const id = await completionReady()
    await openWait(db, {
      workStreamId: id,
      type: 'manual',
      createdBy: 'manager',
      createdByAgentId: managerId,
      message: 'Wait for the migration window',
    })
    expect(await finishOnVerifiedMerge(id)).toBe('held')
    const other = await completionReady({ observed: 'open' })
    const [question] = await db
      .insert(agentQuestions)
      .values({ agentId: managerId, squadId, questionData: { questions: [] } })
      .returning()
    await openWait(db, { workStreamId: other, type: 'question', referenceId: question!.id })
    await db
      .update(workStreams)
      .set({
        metadata: sql`jsonb_set(${workStreams.metadata}, '{delivery,pullRequests,${sql.raw(primaryKey)},state}', '"merged"')`,
      })
      .where(eq(workStreams.id, other))
    expect(await finishOnVerifiedMerge(other)).toBe('held')
  })
})

describe('how the last hold closes decides who finishes the merged stream', () => {
  // The file's beforeEach resets the handlers, which removes only the listeners they registered.
  beforeEach(() => initMergeFinishHandlers())
  afterAll(() => resetMergeFinishHandlersForTest())

  /** The event handlers run after the call returns; no reconciler runs in these tests. */
  async function settlesDone(id: string) {
    for (let i = 0; i < 120; i++) {
      if ((await WorkStream.mustFind(id)).status === 'done') return true
      await Bun.sleep(50)
    }
    return false
  }

  /** Decision notices for the stream, once the handlers have had time to run. */
  async function decided(id: string) {
    for (let i = 0; i < 40; i++) {
      const rows = (await mail(id)).filter((row) => (row.metadata as { reason?: string }).reason === 'decided')
      if (rows.length) {
        await Bun.sleep(300)
        return (await mail(id)).filter((row) => (row.metadata as { reason?: string }).reason === 'decided')
      }
      await Bun.sleep(50)
    }
    return []
  }

  /** Left open, with one notice to the delivery participant naming the merge and the decision. */
  async function handedOver(id: string, decision: string) {
    const notices = await decided(id)
    expect(notices).toHaveLength(1)
    expect((await WorkStream.mustFind(id)).status).not.toBe('done')
    const run = (await getFlow(id))!
    expect(notices[0]!.recipientId).toBe(run.attemptAgents[String(run.state.attempts.at(-1)!.id)])
    expect(notices[0]!.content).toContain('merged')
    expect(notices[0]!.content).toContain(decision)
    expect(notices[0]!.content).toContain('ficus workstream finish')
    // Later triggers and the reconciler neither finish it nor tell anyone again, and ask no code host.
    api.mockClear()
    eventEmitter.emit('workStream.updated', { workStreamId: id, squadId })
    expect(await finishOnVerifiedMerge(id)).toBe('handed-over')
    await reconcileMergeFinishes([id], { ignoreBackoff: true })
    await Bun.sleep(300)
    expect((await WorkStream.mustFind(id)).status).not.toBe('done')
    expect(await decided(id)).toHaveLength(1)
    expect(api).not.toHaveBeenCalled()
    return notices[0]!
  }

  async function heldBy(hold: 'person' | 'request-input' | 'review') {
    const id = await completionReady()
    await park(id)
    const opened =
      hold === 'request-input'
        ? await requestStructuredInput(
            id,
            {
              schemaVersion: 1,
              kind: 'decide',
              purpose: 'task-decision',
              actor: 'owner',
              subject: 'Announce the release first?',
              options: [
                { id: 'yes', label: 'Announce first' },
                { id: 'no', label: 'Ship now' },
              ],
            },
            { createdBy: 'manager', createdByAgentId: managerId }
          )
        : (
            await openWait(db, {
              workStreamId: id,
              type: hold === 'review' ? 'review' : 'manual',
              createdBy: 'operator',
              createdByUserId: userId,
              ...(hold === 'review' ? { completesOnApproval: false } : {}),
              message: hold === 'review' ? 'One more look before this counts' : 'Hold until the release is announced',
            })
          ).wait
    expect(await finishOnVerifiedMerge(id)).toBe('held')
    return { id, wait: opened }
  }

  /**
   * Approve a review hold the way an approval reaches it on a flow stream: the wait closes as
   * `approved` and the stream announces the change. (`resolveWait` refuses to approve a review wait on
   * a flow stream; the flow owns approval.)
   */
  async function approve(id: string, waitId: string) {
    await closeOpenWaits(db, { waitId }, 'approved', { note: 'Ship it' })
    eventEmitter.emit('workStream.updated', { workStreamId: id, squadId })
  }

  async function outsideQuestion() {
    const id = await completionReady()
    await park(id)
    const [question] = await db
      .insert(agentQuestions)
      .values({ agentId: managerId, squadId, questionData: { questions: [] } })
      .returning()
    await openWait(db, { workStreamId: id, type: 'question', referenceId: question!.id, message: 'Ship it on Friday?' })
    expect(await finishOnVerifiedMerge(id)).toBe('held')
    return { id, questionId: question!.id }
  }

  test('an approved review gate finishes the stream at once', async () => {
    const { id, wait } = await heldBy('review')
    await approve(id, wait.id)
    expect(await settlesDone(id)).toBe(true)
    expect(await decided(id)).toHaveLength(0)
  })

  test('a sent-back review leaves it open and tells the delivery participant', async () => {
    const { id, wait } = await heldBy('review')
    await (await WorkStream.mustFind(id)).resolveWait(wait.id, { resolution: 'sent_back', note: 'Rename the flag' })
    await handedOver(id, 'Rename the flag')
  })

  test('a person clearing their hold leaves it open and tells the delivery participant', async () => {
    const { id, wait } = await heldBy('person')
    await (await WorkStream.mustFind(id)).resolveWait(wait.id, { resolution: 'cleared', note: 'Announced' })
    await handedOver(id, 'Hold until the release is announced')
  })

  test('a decided input request, whichever option, leaves it open and tells the delivery participant', async () => {
    const { id, wait } = await heldBy('request-input')
    await resolveStructuredInput(
      id,
      wait.id,
      { action: 'choose', optionId: 'no', expectedVersion: 0 },
      { agentId: managerId, userId: null }
    )
    await handedOver(id, 'Selected: Ship now')
  })

  test('an answered outside question leaves it open and tells the delivery participant', async () => {
    const { id, questionId } = await outsideQuestion()
    await answerAgentQuestion(questionId, 'Go ahead', userId)
    await handedOver(id, 'Ship it on Friday?')
  })

  test('a dismissed outside question leaves it open and tells the delivery participant', async () => {
    const { id, questionId } = await outsideQuestion()
    await dismissAgentQuestion(questionId, { dismissedBy: { type: 'user', userId } })
    await handedOver(id, 'Ship it on Friday?')
  })

  test('a dependency hold that lifts is not a decision: the stream finishes at once', async () => {
    const dependency = await completionReady({ observed: 'open' })
    const id = await completionReady()
    await (await WorkStream.mustFind(id)).update({ dependsOn: [dependency] })
    expect((await listOpenWaits(db, id)).map((wait) => wait.type)).toEqual(['dependency'])
    expect(await finishOnVerifiedMerge(id)).toBe('held')
    await (await WorkStream.mustFind(id)).update({ dependsOn: [] })
    expect(await settlesDone(id)).toBe(true)
  })

  test('an approved review gate with another hold still open leaves it held until that one closes', async () => {
    const { id, wait } = await heldBy('review')
    const { wait: second } = await openWait(db, {
      workStreamId: id,
      type: 'manual',
      createdBy: 'manager',
      createdByAgentId: managerId,
      message: 'Wait for the window',
    })
    await approve(id, wait.id)
    await Bun.sleep(750)
    expect((await WorkStream.mustFind(id)).status).toBe('queued')
    expect(await decided(id)).toHaveLength(0)
    // The manager clearing the remaining hold is not an approval: the participant decides.
    await (await WorkStream.mustFind(id)).resolveWait(second.id, { resolution: 'cleared' })
    await handedOver(id, 'Wait for the window')
  })

  test('one hold decided while another is still open: no notice until the last one closes', async () => {
    const { id, wait } = await heldBy('person')
    const { wait: review } = await openWait(db, {
      workStreamId: id,
      type: 'review',
      createdBy: 'operator',
      createdByUserId: userId,
      completesOnApproval: false,
      message: 'One more look',
    })
    await (await WorkStream.mustFind(id)).resolveWait(wait.id, { resolution: 'cleared' })
    await Bun.sleep(750)
    expect(await decided(id)).toHaveLength(0)
    // Approving the last one does not undo the earlier decision: the agent still decides.
    await approve(id, review.id)
    await handedOver(id, 'Hold until the release is announced')
  })

  test('a hold closing on a stream whose pull request has not merged finishes nothing', async () => {
    const id = await completionReady({ observed: 'open' })
    const { wait } = await openWait(db, {
      workStreamId: id,
      type: 'manual',
      createdBy: 'operator',
      createdByUserId: userId,
    })
    await (await WorkStream.mustFind(id)).resolveWait(wait.id, { resolution: 'cleared' })
    await Bun.sleep(750)
    expect((await WorkStream.mustFind(id)).status).toBe('active')
    expect(api).not.toHaveBeenCalled()
    expect(await mail(id)).toHaveLength(0)
  })

  test('a hold closing on a paused merged stream leaves it for a person', async () => {
    const { id, wait } = await heldBy('review')
    await db
      .update(workStreams)
      .set({
        pause: { id: randomUUID(), pausedAt: new Date().toISOString(), reason: 'hold', parkAt: null, agentIds: [] },
      })
      .where(eq(workStreams.id, id))
    api.mockClear()
    await closeOpenWaits(db, { waitId: wait.id }, 'approved')
    eventEmitter.emit('workStream.updated', { workStreamId: id, squadId })
    await Bun.sleep(750)
    expect((await WorkStream.mustFind(id)).status).toBe('queued')
    expect(api).not.toHaveBeenCalled()
    await db.update(workStreams).set({ pause: null }).where(eq(workStreams.id, id))
  })
})

describe('what a held merged stream presents', () => {
  test('the delivery names the holds from outside the crew, and only those', async () => {
    const id = await completionReady()
    const dependency = await completionReady({ observed: 'open' })
    const [{ number }] = await db
      .select({ number: workStreams.number })
      .from(workStreams)
      .where(eq(workStreams.id, dependency))
    await crewQuestion(id)
    const person = await openWait(db, {
      workStreamId: id,
      type: 'manual',
      createdBy: 'operator',
      createdByUserId: userId,
      message: 'Hold for the announcement',
    })
    const manager = await openWait(db, {
      workStreamId: id,
      type: 'manual',
      createdBy: 'manager',
      createdByAgentId: managerId,
      message: 'Wait for the window',
    })
    const dep = await openWait(db, { workStreamId: id, type: 'dependency', referenceId: dependency })
    const delivery = (await loadDeliveryPresentations(db, [id])).get(id)
    expect(delivery?.explanation?.heldBy).toEqual(
      expect.arrayContaining([
        { waitId: person.wait.id, by: 'person', name: 'Noah' },
        { waitId: manager.wait.id, by: 'manager' },
        { waitId: dep.wait.id, by: 'dependency', name: `#${number}` },
      ])
    )
    expect(delivery?.explanation?.heldBy).toHaveLength(3)
  })

  test('a question re-scoped onto the stream names the agent that asked it, not the manager', async () => {
    const id = await completionReady()
    const [scout] = await db
      .insert(agents)
      .values({ squadId, agentTypeId, status: 'idle', metadata: { name: 'Scout' } })
      .returning()
    const [question] = await db
      .insert(agentQuestions)
      .values({ agentId: scout!.id, squadId, questionData: { questions: [] } })
      .returning()
    // The re-scope path records the wait as opened by the manager, with the asker's id.
    const { wait } = await openWait(db, {
      workStreamId: id,
      type: 'question',
      referenceId: question!.id,
      createdBy: 'manager',
      createdByAgentId: scout!.id,
    })
    expect((await loadDeliveryPresentations(db, [id])).get(id)?.explanation?.heldBy).toEqual([
      { waitId: wait.id, by: 'agent', name: 'Scout' },
    ])
  })

  test('once a hold closed without an approval, the delivery says the participant decides, not held', async () => {
    const id = await completionReady()
    const { wait } = await openWait(db, {
      workStreamId: id,
      type: 'manual',
      createdBy: 'operator',
      createdByUserId: userId,
    })
    const { wait: other } = await openWait(db, {
      workStreamId: id,
      type: 'manual',
      createdBy: 'manager',
      createdByAgentId: managerId,
    })
    await closeOpenWaits(db, { waitId: wait.id }, 'cleared')
    // Still held while another hold is open.
    let explanation = (await loadDeliveryPresentations(db, [id])).get(id)?.explanation
    expect(explanation?.heldBy).toEqual([{ waitId: other.id, by: 'manager' }])
    expect(explanation?.mergeDecided).toBeUndefined()
    await closeOpenWaits(db, { waitId: other.id }, 'cleared')
    explanation = (await loadDeliveryPresentations(db, [id])).get(id)?.explanation
    expect(explanation?.heldBy).toBeUndefined()
    expect(explanation?.mergeDecided).toBe(true)
  })

  test('a merged stream whose finish was already refused is not shown as held', async () => {
    api.mockResolvedValue(pull('merged', { base: { ref: 'release' } }))
    const id = await completionReady()
    expect(await finishOnVerifiedMerge(id)).toBe('refused')
    await openWait(db, { workStreamId: id, type: 'manual', createdBy: 'operator', createdByUserId: userId })
    expect((await loadDeliveryPresentations(db, [id])).get(id)?.explanation?.heldBy).toBeUndefined()
  })

  test('a merged stream with no outside hold carries no holds', async () => {
    const id = await completionReady()
    await crewQuestion(id)
    const delivery = (await loadDeliveryPresentations(db, [id])).get(id)
    expect(delivery?.kind).toBe('external')
    expect(delivery?.explanation?.heldBy).toBeUndefined()
    // A person's hold on a stream whose pull request has not merged is just its wait.
    const open = await completionReady({ observed: 'open' })
    await openWait(db, { workStreamId: open, type: 'manual', createdBy: 'operator', createdByUserId: userId })
    expect((await loadDeliveryPresentations(db, [open])).get(open)?.explanation?.heldBy).toBeUndefined()
  })
})

describe('when verification refuses', () => {
  test('a pull request that does not match the stream reaches the delivery participant once', async () => {
    api.mockResolvedValue(pull('merged', { base: { ref: 'release' } }))
    const id = await completionReady()
    const questionId = await crewQuestion(id)
    expect(await finishOnVerifiedMerge(id)).toBe('refused')
    expect((await WorkStream.mustFind(id)).status).toBe('active')
    // A refusal leaves the crew's waits as they were.
    expect((await db.select().from(agentQuestions).where(eq(agentQuestions.id, questionId)))[0]!.status).toBe('open')
    const [refusal, ...rest] = await mail(id)
    expect(rest).toHaveLength(0)
    const run = (await getFlow(id))!
    const owner = run.attemptAgents[String(run.state.attempts.at(-1)!.id)]
    expect(refusal!.recipientId).toBe(owner)
    expect(refusal!.content).toContain('Change request does not match this work stream branch')
    expect(refusal!.content).toContain(`ficus workstream finish`)
    expect(await isCurrentFlowMessage(refusal!)).toBe(true)
    // The same observation is not verified again on every pass.
    const calls = api.mock.calls.length
    expect(await finishOnVerifiedMerge(id)).toBe('refused')
    expect(api.mock.calls.length).toBe(calls)
    expect(await mail(id)).toHaveLength(1)
    // Correcting what verification reads earns a new check, which now passes.
    await db
      .update(workStreams)
      .set({ metadata: sql`jsonb_set(${workStreams.metadata}, '{git,baseBranch}', '"release"')` })
      .where(eq(workStreams.id, id))
    expect(await finishOnVerifiedMerge(id)).toBe('finished')
    expect((await WorkStream.mustFind(id)).status).toBe('done')
  })

  test('a refusal on a parked stream waits for admission, then reaches the delivery participant', async () => {
    api.mockResolvedValue(pull('merged', { base: { ref: 'release' } }))
    const id = await completionReady()
    await park(id)
    expect(await finishOnVerifiedMerge(id)).toBe('refused')
    const [refusal] = await mail(id)
    expect(await isCurrentFlowMessage(refusal!)).toBe(false)
    await db.update(workStreams).set({ status: 'active' }).where(eq(workStreams.id, id))
    expect(await isCurrentFlowMessage(refusal!)).toBe(true)
    send.mockClear()
    await deliverFlow(id)
    expect(send).toHaveBeenCalled()
  })

  test('a code host that cannot confirm the merge is retried, and nobody is told', async () => {
    api.mockResolvedValue(null as never)
    const id = await completionReady()
    expect(await finishOnVerifiedMerge(id)).toBe('retry')
    expect(await mail(id)).toHaveLength(0)
    expect((await WorkStream.mustFind(id)).status).toBe('active')
    api.mockResolvedValue(pull('merged'))
    await reconcileMergeFinishes([id], { ignoreBackoff: true })
    expect((await WorkStream.mustFind(id)).status).toBe('done')
  })

  test('a code host that stays unreachable is asked with a growing backoff, and the owner is told once', async () => {
    let now = 1_000_000
    setMergeFinishClockForTest(() => now)
    api.mockResolvedValue(null as never)
    const id = await completionReady()
    await reconcileMergeFinishes([id])
    expect(api).toHaveBeenCalledTimes(1)
    // Within the backoff the reconciler asks nothing.
    now += 10_000
    await reconcileMergeFinishes([id])
    expect(api).toHaveBeenCalledTimes(1)
    // Past it, once more; the next wait is longer.
    now += 6_000
    await reconcileMergeFinishes([id])
    expect(api).toHaveBeenCalledTimes(2)
    now += 16_000
    await reconcileMergeFinishes([id])
    expect(api).toHaveBeenCalledTimes(2)
    const unverified = async () =>
      (await mail(id)).filter((row) => (row.metadata as { reason?: string }).reason === 'unverified')
    expect(await unverified()).toHaveLength(0)
    for (let attempt = 3; attempt <= ESCALATE_AFTER + 1; attempt++) {
      now += 60 * 60_000
      await reconcileMergeFinishes([id])
    }
    expect(api).toHaveBeenCalledTimes(ESCALATE_AFTER + 1)
    const [notice, ...more] = await unverified()
    expect(more).toHaveLength(0)
    expect(notice!.recipientId).toBe(managerId)
    expect(notice!.content).toContain('Could not verify delivery pull request')
    expect((await WorkStream.mustFind(id)).status).toBe('active')
    // A new event does not wait for the backoff, and a confirmed merge finishes.
    api.mockResolvedValue(pull('merged'))
    expect(await finishOnVerifiedMerge(id)).toBe('finished')
  })

  test('a stale merge review on a pull request stream reaches the delivery participant', async () => {
    const id = await completionReady()
    const { wait } = await openWait(db, {
      workStreamId: id,
      type: 'manual',
      resolutionHandler: 'workflow',
      referenceId: flowWaitReference(id, 'delivery', 0),
      message: 'Review the changes',
    })
    await closeOpenWaits(db, { waitId: wait.id }, 'approved', { allowStructured: true })
    await db.insert(workStreamReviewChanges).values({
      waitId: wait.id,
      workStreamId: id,
      status: 'ready',
      approvedHeadCommit: 'b'.repeat(40),
      approvedAt: new Date(),
    })
    expect(await finishOnVerifiedMerge(id)).toBe('refused')
    expect((await WorkStream.mustFind(id)).status).toBe('active')
    const [refusal] = await mail(id)
    expect(refusal!.content).toContain(`The approved review covers commit ${'b'.repeat(40)}`)
  })

  test('a merge review that was never approved reaches the delivery participant', async () => {
    const id = await completionReady()
    const { wait } = await openWait(db, {
      workStreamId: id,
      type: 'manual',
      resolutionHandler: 'workflow',
      referenceId: flowWaitReference(id, 'delivery', 0),
      message: 'Review the changes',
    })
    // Closed without an approval, as when the review was cleared rather than decided.
    await closeOpenWaits(db, { waitId: wait.id }, 'cleared', { allowStructured: true })
    expect(await finishOnVerifiedMerge(id)).toBe('refused')
    expect((await WorkStream.mustFind(id)).status).toBe('active')
    expect((await mail(id))[0]!.content).toContain('a person must approve the changes')
  })

  test('another designated delivery pull request still open reaches the delivery participant', async () => {
    const docsKey = 'github:example/docs:pull_request:7'
    const id = await completionReady()
    await db
      .update(workStreams)
      .set({
        metadata: {
          codeHost: { integration: 'github', repository: 'example/repo', changeRequest: { number: 42 } },
          tracked: [
            { integration: 'github', repository: 'example/docs', kind: 'pull_request', number: 7, delivery: true },
          ],
          git: { branch: 'work/s', baseBranch: 'main' },
          delivery: {
            pullRequests: {
              [primaryKey]: { state: 'merged', at: new Date().toISOString() },
              [docsKey]: { state: 'merged', at: new Date().toISOString() },
            },
          },
        },
      })
      .where(eq(workStreams.id, id))
    api.mockImplementation(((path: string) =>
      Promise.resolve(path.includes('example/docs') ? pull('open') : pull('merged'))) as never)
    expect(await finishOnVerifiedMerge(id)).toBe('refused')
    expect((await WorkStream.mustFind(id)).status).toBe('active')
    expect((await mail(id))[0]!.content).toContain('example/docs#7 must be merged before completion')
  })

  test('a stacked dependency still holding delivery is retried, and nobody is told', async () => {
    const hold = spyOn(dependencyEdges, 'assertNoStackedDeliveryHold').mockRejectedValue(
      new dependencyEdges.WorkStreamStackedDeliveryHoldError([])
    )
    try {
      const id = await completionReady()
      expect(await finishOnVerifiedMerge(id)).toBe('retry')
      expect(await mail(id)).toHaveLength(0)
      expect((await WorkStream.mustFind(id)).status).toBe('active')
    } finally {
      hold.mockRestore()
    }
  })
})

describe('every designated delivery pull request must be merged', () => {
  const docs = {
    integration: 'github',
    repository: 'example/docs',
    kind: 'pull_request' as const,
    number: 7,
    delivery: true as const,
  }
  const docsKey = 'github:example/docs:pull_request:7'
  const isPrimary = (path: string) => path.includes('example/repo/pulls/42')
  /** The primary is merged; the docs pull request reads as `state` says. */
  const hostWith = (state: () => 'open' | 'merged') =>
    api.mockImplementation(((path: string) =>
      Promise.resolve(path.includes('example/docs') ? pull(state()) : pull('merged'))) as never)

  test('designated before the attempt: no trigger finishes until it merges, then one does', async () => {
    let state: 'open' | 'merged' = 'open'
    hostWith(() => state)
    const id = await completionReady()
    await addTrackedResources(id, [docs])
    api.mockClear()
    expect(await finishOnVerifiedMerge(id)).toBe('not-merged')
    await reconcileMergeFinishes([id])
    await finishMergedAfterHoldClosed([id])
    expect(api).not.toHaveBeenCalled()
    expect((await WorkStream.mustFind(id)).status).toBe('active')
    const run = (await getFlow(id))!
    await expect(finishFlow(id, run.version, actor)).rejects.toThrow('example/docs#7 must be merged before completion')

    state = 'merged'
    await observe(id, docsKey, 'merged')
    await reconcileMergeFinishes([id])
    expect((await WorkStream.mustFind(id)).status).toBe('done')
    expect(await mail(id)).toHaveLength(0)
  })

  test('designated while the code host is asked: the attempt in flight does not finish', async () => {
    let state: 'open' | 'merged' = 'open'
    let designated = false
    const id = await completionReady()
    api.mockImplementation((async (path: string) => {
      if (isPrimary(path) && !designated) {
        designated = true
        await addTrackedResources(id, [docs])
      }
      return path.includes('example/docs') ? pull(state) : pull('merged')
    }) as never)
    expect(await finishOnVerifiedMerge(id)).toBe('retry')
    expect(designated).toBe(true)
    expect((await WorkStream.mustFind(id)).status).toBe('active')
    // The next pass sees the open pull request locally: nobody is told, and no backoff is left behind.
    expect(await finishOnVerifiedMerge(id)).toBe('not-merged')
    expect(await mergeFinishRetryForTest(id)).toBeUndefined()
    expect(await mail(id)).toHaveLength(0)

    state = 'merged'
    await observe(id, docsKey, 'merged')
    expect(await finishOnVerifiedMerge(id)).toBe('finished')
  })

  test('designated after verification, before the row lock: the attempt in flight does not finish', async () => {
    const id = await completionReady()
    hostWith(() => 'open')
    const original = WorkStream.prototype.update
    const update = spyOn(WorkStream.prototype, 'update').mockImplementation(async function (
      this: WorkStream,
      ...args: Parameters<typeof original>
    ) {
      await addTrackedResources(id, [docs])
      return original.apply(this, args)
    } as never)
    try {
      expect(await finishOnVerifiedMerge(id)).toBe('retry')
      expect(update).toHaveBeenCalledTimes(1)
    } finally {
      update.mockRestore()
    }
    expect((await WorkStream.mustFind(id)).status).toBe('active')
  })

  test("designated during an agent's finish: the finish is refused and names the pull request", async () => {
    const id = await completionReady()
    const run = (await getFlow(id))!
    api.mockImplementation((async (path: string) => {
      if (isPrimary(path)) await addTrackedResources(id, [docs])
      return path.includes('example/docs') ? pull('open') : pull('merged')
    }) as never)
    await expect(finishFlow(id, run.version, actor)).rejects.toThrow(
      'Delivery pull request example/docs#7 was designated while this finish was being verified'
    )
    expect((await WorkStream.mustFind(id)).status).toBe('active')
  })

  test('designated on a stream the server just finished: the caller is told, and nothing is recorded', async () => {
    const id = await completionReady()
    expect(await finishOnVerifiedMerge(id)).toBe('finished')
    await expect(addTrackedResources(id, [docs])).rejects.toMatchObject({ status: 409 })
    expect((await WorkStream.mustFind(id)).metadata).not.toHaveProperty('tracked')
  })
})

describe('streams the server leaves alone', () => {
  test('done and canceled streams are not touched', async () => {
    for (const status of ['done', 'canceled'] as const) {
      const id = await completionReady()
      await db.update(workStreams).set({ status }).where(eq(workStreams.id, id))
      expect(await finishOnVerifiedMerge(id)).toBe('not-applicable')
      await reconcileMergeFinishes([id])
      expect((await WorkStream.mustFind(id)).status).toBe(status)
    }
    expect(api).not.toHaveBeenCalled()
  })

  test('two passes at once finish the stream once and refuse nothing', async () => {
    const id = await completionReady()
    const results = await Promise.all([finishOnVerifiedMerge(id), finishOnVerifiedMerge(id)])
    expect(results).toContain('finished')
    expect(results.filter((result) => result === 'refused')).toHaveLength(0)
    expect((await WorkStream.mustFind(id)).status).toBe('done')
    expect(await mail(id)).toHaveLength(0)
  })

  test('racing an agent finish completes the stream once and refuses nothing', async () => {
    const id = await completionReady()
    const run = (await getFlow(id))!
    const [agent, server] = await Promise.allSettled([finishFlow(id, run.version, actor), finishOnVerifiedMerge(id)])
    expect(agent.status === 'fulfilled' || server.status === 'fulfilled').toBe(true)
    if (server.status === 'fulfilled') expect(server.value).not.toBe('refused')
    expect((await WorkStream.mustFind(id)).status).toBe('done')
    expect(await mail(id)).toHaveLength(0)
    // A later pass finds nothing to do.
    expect(await finishOnVerifiedMerge(id)).toBe('not-applicable')
  })

  test('a reopened stream is not finished on the pull request that delivered its earlier pass', async () => {
    const id = await completionReady()
    expect(await finishOnVerifiedMerge(id)).toBe('finished')
    await reopenToCompletionReady(id)
    expect((await getFlow(id))!.state.settledDeliveries).toEqual([expect.objectContaining({ key: primaryKey })])
    api.mockClear()
    // Neither the server nor the missed-merge wake treats the old merge as this pass's.
    expect(await finishOnVerifiedMerge(id)).toBe('not-merged')
    await reconcileMergeFinishes([id])
    expect(await wakeDeliveryParticipantIfReady(id)).toBe('not-ready')
    expect(await mail(id, 'delivery-readiness')).toHaveLength(0)
    expect(api).not.toHaveBeenCalled()
    // An agent's finish refuses the old merge too: the stream's head moved past it.
    const head = spyOn(deliveryPasses, 'readStreamHead').mockResolvedValue('b'.repeat(40))
    try {
      api.mockImplementation(((path: string) =>
        Promise.resolve(path.includes('pulls?head=') ? [branchPull(42, 'merged')] : pull('merged'))) as never)
      const run = (await getFlow(id))!
      await expect(finishFlow(id, run.version, actor)).rejects.toThrow('delivered an earlier pass')
      expect((await WorkStream.mustFind(id)).status).toBe('active')
    } finally {
      head.mockRestore()
    }
  })

  test("an agent's finish on a reopened stream moves to the pass's new pull request", async () => {
    const id = await completionReady()
    expect(await finishOnVerifiedMerge(id)).toBe('finished')
    await reopenToCompletionReady(id)
    api.mockImplementation(((path: string) =>
      Promise.resolve(
        path.includes('pulls?head=') ? [branchPull(42, 'merged'), branchPull(43, 'merged')] : pull('merged')
      )) as never)
    const run = (await getFlow(id))!
    await finishFlow(id, run.version, actor)
    expect((await WorkStream.mustFind(id)).status).toBe('done')
    expect(boundNumber(await WorkStream.mustFind(id))).toBe(43)
    expect(api.mock.calls.some(([path]) => String(path).endsWith('/pulls/43'))).toBe(true)
  })

  test('an agent may finish a reopened pass that changed nothing on the earlier merge', async () => {
    const id = await completionReady()
    expect(await finishOnVerifiedMerge(id)).toBe('finished')
    await reopenToCompletionReady(id)
    api.mockImplementation(((path: string) =>
      Promise.resolve(path.includes('pulls?head=') ? [branchPull(42, 'merged')] : pull('merged'))) as never)
    const head = spyOn(deliveryPasses, 'readStreamHead').mockResolvedValue(HEAD)
    try {
      const run = (await getFlow(id))!
      await finishFlow(id, run.version, actor)
      expect((await WorkStream.mustFind(id)).status).toBe('done')
      expect(boundNumber(await WorkStream.mustFind(id))).toBe(42)
    } finally {
      head.mockRestore()
    }
  })

  test('canceled with its pull request open, merged anyway, then reopened: the old merge does not finish it', async () => {
    const id = await completionReady({ observed: 'open' })
    await (await WorkStream.mustFind(id)).cancel()
    const mergedAt = new Date(Date.now() - 1000).toISOString()
    await reopenToCompletionReady(id)
    // Nothing was observed merged while it was canceled, so the reopen settled nothing.
    expect((await getFlow(id))!.state.settledDeliveries).toBeUndefined()
    // The poller then observes the merge.
    await observe(id, primaryKey, 'merged')
    api.mockResolvedValue(pull('merged', { merged_at: mergedAt, closed_at: mergedAt }))
    expect(await finishOnVerifiedMerge(id)).toBe('refused')
    expect((await WorkStream.mustFind(id)).status).toBe('active')
    expect((await mail(id))[0]!.content).toContain('merged before this stream was reopened')
    // Recorded, so later passes leave it alone and a new pull request can take the binding.
    expect((await getFlow(id))!.state.settledDeliveries).toEqual([expect.objectContaining({ key: primaryKey })])
    expect(await finishOnVerifiedMerge(id)).toBe('not-merged')
    expect(await wakeDeliveryParticipantIfReady(id)).toBe('not-ready')
  })

  test('a pull request merged after the reopen still finishes the pass', async () => {
    const id = await completionReady({ observed: 'open' })
    await (await WorkStream.mustFind(id)).cancel()
    await reopenToCompletionReady(id)
    await observe(id, primaryKey, 'merged')
    const mergedAt = new Date(Date.now() + 1000).toISOString()
    api.mockResolvedValue(pull('merged', { merged_at: mergedAt, closed_at: mergedAt }))
    expect(await finishOnVerifiedMerge(id)).toBe('finished')
  })

  test('a docs pull request an earlier pass merged does not block the next pass', async () => {
    const docsKey = 'github:example/docs:pull_request:7'
    const id = await completionReady()
    const tracked = [
      { integration: 'github', repository: 'example/docs', kind: 'pull_request', number: 7, delivery: true },
    ]
    await db
      .update(workStreams)
      .set({ metadata: sql`${workStreams.metadata} || ${JSON.stringify({ tracked })}::jsonb` })
      .where(eq(workStreams.id, id))
    await observe(id, docsKey, 'merged')
    expect(await finishOnVerifiedMerge(id)).toBe('finished')
    await reopenToCompletionReady(id)
    expect((await getFlow(id))!.state.settledDeliveries?.map((entry) => entry.key).sort()).toEqual(
      [docsKey, primaryKey].sort()
    )
    // This pass delivers through PR 43; the docs pull request stays merged and designated.
    await db
      .update(workStreams)
      .set({
        metadata: sql`jsonb_set(${workStreams.metadata}, '{codeHost,changeRequest}', '{"number":43}')`,
      })
      .where(eq(workStreams.id, id))
    await observe(id, 'github:example/repo:pull_request:43', 'merged')
    expect(await finishOnVerifiedMerge(id)).toBe('finished')
    expect((await WorkStream.mustFind(id)).status).toBe('done')
  })
})

describe('a reopened stream at finish', () => {
  /** Reopened after its earlier pass merged PR 42; the stream's branch has moved past that merge. */
  async function reopened() {
    const id = await completionReady()
    expect(await finishOnVerifiedMerge(id)).toBe('finished')
    await reopenToCompletionReady(id)
    return id
  }
  async function agentFinish(id: string, head: string | undefined) {
    const read = spyOn(deliveryPasses, 'readStreamHead').mockResolvedValue(head)
    try {
      await finishFlow(id, (await getFlow(id))!.version, actor)
    } finally {
      read.mockRestore()
    }
  }

  test('never moves to a fork, a wrong base, a closed-unmerged or an older merged pull request', async () => {
    const id = await reopened()
    codeHost(
      [
        branchPull(42, 'merged'),
        branchPull(41, 'merged'),
        branchPull(43, 'merged', { headRepository: 'someone/fork' }),
        branchPull(44, 'merged', { base: 'release' }),
        branchPull(45, 'closed'),
      ],
      { compare: 'diverged' }
    )
    await expect(agentFinish(id, 'b'.repeat(40))).rejects.toThrow('delivered an earlier pass')
    expect(boundNumber(await WorkStream.mustFind(id))).toBe(42)
    expect((await WorkStream.mustFind(id)).status).toBe('active')
  })

  test("prefers the pass's own open pull request to an older merged one", async () => {
    const id = await reopened()
    codeHost([branchPull(42, 'merged'), branchPull(41, 'merged'), branchPull(46, 'open')], { states: { 46: 'open' } })
    await expect(agentFinish(id, 'b'.repeat(40))).rejects.toThrow('must be merged before completion')
    expect(boundNumber(await WorkStream.mustFind(id))).toBe(46)
  })

  test('reopened before the reopen time was recorded, it moves only to an open pull request', async () => {
    const id = await reopened()
    await db.execute(sql`update work_stream_flow_runs set state = state - 'reopenedAt' where work_stream_id = ${id}`)
    codeHost([branchPull(42, 'merged'), branchPull(43, 'merged')], { compare: 'diverged' })
    await expect(agentFinish(id, 'b'.repeat(40))).rejects.toThrow('delivered an earlier pass')
    expect(boundNumber(await WorkStream.mustFind(id))).toBe(42)
    codeHost([branchPull(42, 'merged'), branchPull(43, 'open')], { states: { 43: 'open' } })
    await expect(agentFinish(id, 'b'.repeat(40))).rejects.toThrow('must be merged before completion')
    expect(boundNumber(await WorkStream.mustFind(id))).toBe(43)
  })

  test('a pass that changed nothing finishes when its branch head is already in the base', async () => {
    // The branch was fast-forwarded to the base after the earlier merge.
    const id = await reopened()
    codeHost([branchPull(42, 'merged')], { compare: 'behind' })
    await agentFinish(id, 'c'.repeat(40))
    expect((await WorkStream.mustFind(id)).status).toBe('done')
    expect(api.mock.calls.some(([path]) => String(path).includes(`/compare/main...${'c'.repeat(40)}`))).toBe(true)
  })

  test('with the local head unreadable, the branch head on the code host decides', async () => {
    const id = await reopened()
    codeHost([branchPull(42, 'merged')], { compare: 'identical', branchHead: 'c'.repeat(40) })
    await agentFinish(id, undefined)
    expect((await WorkStream.mustFind(id)).status).toBe('done')
    const other = await reopened()
    codeHost([branchPull(42, 'merged')], { compare: 'identical' })
    await expect(agentFinish(other, undefined)).rejects.toThrow('could not be read')
  })

  test('a pull request an earlier pass closed, reopened on the code host and merged, finishes the pass', async () => {
    const id = await completionReady({ observed: 'open' })
    await (await WorkStream.mustFind(id)).cancel()
    await observe(id, primaryKey, 'closed')
    await reopenToCompletionReady(id)
    expect((await getFlow(id))!.state.settledDeliveries).toEqual([
      expect.objectContaining({ key: primaryKey, state: 'closed' }),
    ])
    // Reopened on the code host and merged: the server finishes on it like any merge of this pass.
    await observe(id, primaryKey, 'open')
    await observe(id, primaryKey, 'merged')
    codeHost([branchPull(42, 'merged')])
    expect(await finishOnVerifiedMerge(id)).toBe('finished')
  })

  test("an agent's finish sees the reopen of a pull request closed by an earlier pass even when no event did", async () => {
    const id = await completionReady({ observed: 'open' })
    await (await WorkStream.mustFind(id)).cancel()
    await observe(id, primaryKey, 'closed')
    await reopenToCompletionReady(id)
    codeHost([branchPull(42, 'merged')], { compare: 'diverged' })
    await agentFinish(id, 'b'.repeat(40))
    expect((await WorkStream.mustFind(id)).status).toBe('done')
  })

  test('a reopened pr-review stream rests on the reviewed pull request again', async () => {
    const id = await completionReady({ mode: 'pr-review' })
    expect(await finishOnVerifiedMerge(id)).toBe('finished')
    await reopenToCompletionReady(id)
    // Delivery events reach a flow that follows the pull request.
    await db.execute(
      sql`update work_stream_flow_runs set state = jsonb_set(state, '{definition,completion,followChanges}', 'true') where work_stream_id = ${id}`
    )
    // It never rebinds (the reviewed pull request is not its own branch), so nothing else would let it park.
    expect(restsOnPullRequest(await getFlow(id), (await WorkStream.mustFind(id)).metadata)).toBe(true)
    expect(await finishOnVerifiedMerge(id)).toBe('not-merged')
  })

  test('the reopen time comes from the database clock, not the host clock', async () => {
    const id = await completionReady()
    expect(await finishOnVerifiedMerge(id)).toBe('finished')
    setSystemTime(new Date('2001-01-01T00:00:00Z'))
    try {
      await (await WorkStream.mustFind(id)).reopen()
    } finally {
      setSystemTime()
    }
    const reopenedAt = Date.parse((await getFlow(id))!.state.reopenedAt!)
    expect(Math.abs(reopenedAt - Date.now())).toBeLessThan(60_000)
  })
})

describe('the backoff survives a restart', () => {
  test('a restarted worker keeps the schedule and the count, and still tells the owner once', async () => {
    let now = 2_000_000
    setMergeFinishClockForTest(() => now)
    api.mockResolvedValue(null as never)
    const id = await completionReady()
    await reconcileMergeFinishes([id])
    expect(api).toHaveBeenCalledTimes(1)
    // A restart forgets nothing: within the backoff nothing is asked.
    resetMergeFinishHandlersForTest()
    now += 10_000
    await reconcileMergeFinishes([id])
    expect(api).toHaveBeenCalledTimes(1)
    // The count carries across restarts, so the owner is told after ESCALATE_AFTER deferrals.
    for (let attempt = 2; attempt <= ESCALATE_AFTER; attempt++) {
      resetMergeFinishHandlersForTest()
      now += 60 * 60_000
      await reconcileMergeFinishes([id])
    }
    expect(api).toHaveBeenCalledTimes(ESCALATE_AFTER)
    expect((await mergeFinishRetryForTest(id))!.failures).toBe(ESCALATE_AFTER)
    const unverified = (await mail(id)).filter((row) => (row.metadata as { reason?: string }).reason === 'unverified')
    expect(unverified).toHaveLength(1)
  })

  test('the backoff of a stream that left candidacy is dropped', async () => {
    api.mockResolvedValue(null as never)
    const paused = await completionReady()
    const unmerged = await completionReady()
    expect(await finishOnVerifiedMerge(paused)).toBe('retry')
    expect(await finishOnVerifiedMerge(unmerged)).toBe('retry')
    expect(await mergeFinishRetryForTest(paused)).toBeDefined()
    await db
      .update(workStreams)
      .set({
        pause: { id: randomUUID(), pausedAt: new Date().toISOString(), reason: 'hold', parkAt: null, agentIds: [] },
      })
      .where(eq(workStreams.id, paused))
    await observe(unmerged, primaryKey, 'open')
    await reconcileMergeFinishes([paused, unmerged])
    expect(await mergeFinishRetryForTest(paused)).toBeUndefined()
    expect(await mergeFinishRetryForTest(unmerged)).toBeUndefined()
    await db.update(workStreams).set({ pause: null }).where(eq(workStreams.id, paused))
  })

  test('a new flow version starts the count again', async () => {
    api.mockResolvedValue(null as never)
    const id = await completionReady()
    expect(await finishOnVerifiedMerge(id)).toBe('retry')
    expect(await finishOnVerifiedMerge(id)).toBe('retry')
    expect((await mergeFinishRetryForTest(id))!.failures).toBe(2)
    await db.execute(sql`update work_stream_flow_runs set version = version + 1,
      state = jsonb_set(state, '{version}', to_jsonb(version + 1)) where work_stream_id = ${id}`)
    expect(await finishOnVerifiedMerge(id)).toBe('retry')
    expect((await mergeFinishRetryForTest(id))!).toMatchObject({ failures: 1 })
  })
})

describe('what local evidence says', () => {
  test('pr-review ends on merged or closed; the merge modes only on merged', async () => {
    const review = (await getFlow(await completionReady({ mode: 'pr-review', observed: 'open' })))!.state
    const meta = (state: string) => ({
      codeHost: { integration: 'github', repository: 'example/repo', changeRequest: { number: 42 } },
      delivery: { pullRequests: { [primaryKey]: { state, at: new Date().toISOString() } } },
    })
    const end = (state: typeof review, observed: string) =>
      observedDeliveryEnd({ state, metadata: meta(observed), events: [], policies: {} })
    expect(end(review, 'closed')).toBe('closed')
    expect(end(review, 'merged')).toBe('merged')
    expect(end(review, 'open')).toBeUndefined()
    const merge = (await getFlow(await completionReady({ observed: 'open' })))!.state
    expect(end(merge, 'merged')).toBe('merged')
    expect(end(merge, 'closed')).toBeUndefined()
  })
})
