import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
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
  workStreams,
  workStreamWaits,
} from '../../db'
import { Agent } from '../../entities/Agent'
import { WorkStream } from '../../entities/WorkStream'
import * as githubApi from '../github/api-client'
import * as githubConnection from '../integrations/github/resolve-connection'
import { closeOpenWaits, listOpenWaits, listWaitHistory, openWait } from '../work-streams/waits'
import { advanceFlow, attachFlow, dispatchFlow, deliverFlow, getFlow, isCurrentFlowMessage } from './execution'
import { wakeDeliveryParticipantIfReady } from './delivery-readiness'
import { loadDeliveryPresentations } from './delivery-state'
import {
  finishMergedAfterHoldClosed,
  finishOnVerifiedMerge,
  initMergeFinishHandlers,
  observedDeliveryEnd,
  reconcileMergeFinishes,
  resetMergeFinishHandlersForTest,
  MERGE_SETTLED_NOTE,
} from './merge-finish'
import { requestStructuredInput, resolveStructuredInput } from '../recovery/structured-input'
import { answerAgentQuestion, dismissAgentQuestion } from '../agents/questions'
import { eventEmitter } from '../../lib/infra/event-emitter'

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

  test('a hold from a person keeps the merged stream open, and it finishes when the hold closes', async () => {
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

    await closeOpenWaits(db, { waitId: wait.id }, 'cleared')
    await finishMergedAfterHoldClosed([id])
    expect((await WorkStream.mustFind(id)).status).toBe('done')
    expect((await db.select().from(agentQuestions).where(eq(agentQuestions.id, questionId)))[0]!.status).toBe(
      'dismissed'
    )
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

describe('a hold that closes finishes the merged stream at once', () => {
  beforeAll(() => {
    resetMergeFinishHandlersForTest()
    initMergeFinishHandlers()
  })
  afterAll(() => {
    eventEmitter.removeAllListeners()
    resetMergeFinishHandlersForTest()
  })

  /** The event handlers run after the call returns; no reconciler runs in these tests. */
  async function settlesDone(id: string) {
    for (let i = 0; i < 60; i++) {
      if ((await WorkStream.mustFind(id)).status === 'done') return true
      await Bun.sleep(50)
    }
    return false
  }

  async function heldBy(hold: 'person' | 'request-input') {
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
              type: 'manual',
              createdBy: 'operator',
              createdByUserId: userId,
              message: 'Hold until the release is announced',
            })
          ).wait
    expect(await finishOnVerifiedMerge(id)).toBe('held')
    return { id, wait: opened }
  }

  test('a person clearing their hold through resolveWait', async () => {
    const { id, wait } = await heldBy('person')
    await (await WorkStream.mustFind(id)).resolveWait(wait.id, { resolution: 'cleared', note: 'Announced' })
    expect(await settlesDone(id)).toBe(true)
  })

  test('the owner deciding a request-input hold', async () => {
    const { id, wait } = await heldBy('request-input')
    await resolveStructuredInput(
      id,
      wait.id,
      { action: 'choose', optionId: 'no', expectedVersion: 0 },
      { agentId: managerId, userId: null }
    )
    expect(await settlesDone(id)).toBe(true)
  })

  test("a person answering an outside agent's question", async () => {
    const id = await completionReady()
    await park(id)
    const [question] = await db
      .insert(agentQuestions)
      .values({ agentId: managerId, squadId, questionData: { questions: [] } })
      .returning()
    await openWait(db, { workStreamId: id, type: 'question', referenceId: question!.id })
    expect(await finishOnVerifiedMerge(id)).toBe('held')
    await answerAgentQuestion(question!.id, 'Go ahead', userId)
    expect(await settlesDone(id)).toBe(true)
  })

  test("a person dismissing an outside agent's question", async () => {
    const id = await completionReady()
    const [question] = await db
      .insert(agentQuestions)
      .values({ agentId: managerId, squadId, questionData: { questions: [] } })
      .returning()
    await openWait(db, { workStreamId: id, type: 'question', referenceId: question!.id })
    expect(await finishOnVerifiedMerge(id)).toBe('held')
    await dismissAgentQuestion(question!.id, { dismissedBy: { type: 'user', userId } })
    expect(await settlesDone(id)).toBe(true)
  })

  test('a person sending back their own review', async () => {
    const id = await completionReady()
    const { wait } = await openWait(db, {
      workStreamId: id,
      type: 'review',
      createdBy: 'operator',
      createdByUserId: userId,
      message: 'One more look before this counts',
    })
    expect(await finishOnVerifiedMerge(id)).toBe('held')
    await (await WorkStream.mustFind(id)).resolveWait(wait.id, { resolution: 'sent_back', note: 'Looked again' })
    expect(await settlesDone(id)).toBe(true)
  })

  test('a dependency edge removed from the stream', async () => {
    const dependency = await completionReady({ observed: 'open' })
    const id = await completionReady()
    await (await WorkStream.mustFind(id)).update({ dependsOn: [dependency] })
    expect((await listOpenWaits(db, id)).map((wait) => wait.type)).toEqual(['dependency'])
    expect(await finishOnVerifiedMerge(id)).toBe('held')
    await (await WorkStream.mustFind(id)).update({ dependsOn: [] })
    expect(await settlesDone(id)).toBe(true)
  })

  test('with two holds, the stream stays open until the second one closes', async () => {
    const { id, wait } = await heldBy('person')
    const { wait: second } = await openWait(db, {
      workStreamId: id,
      type: 'manual',
      createdBy: 'manager',
      createdByAgentId: managerId,
      message: 'Wait for the window',
    })
    await (await WorkStream.mustFind(id)).resolveWait(wait.id, { resolution: 'cleared' })
    await Bun.sleep(750)
    expect((await WorkStream.mustFind(id)).status).toBe('queued')
    await (await WorkStream.mustFind(id)).resolveWait(second.id, { resolution: 'cleared' })
    expect(await settlesDone(id)).toBe(true)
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
  })

  test('a hold closing on a paused merged stream leaves it for a person', async () => {
    const { id, wait } = await heldBy('person')
    await db
      .update(workStreams)
      .set({
        pause: { id: randomUUID(), pausedAt: new Date().toISOString(), reason: 'hold', parkAt: null, agentIds: [] },
      })
      .where(eq(workStreams.id, id))
    api.mockClear()
    await closeOpenWaits(db, { waitId: wait.id }, 'cleared')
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
    await reconcileMergeFinishes([id])
    expect((await WorkStream.mustFind(id)).status).toBe('done')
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
