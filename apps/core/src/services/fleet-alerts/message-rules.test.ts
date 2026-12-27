import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { createBlankWorkflow, createWorkflowRun, resolveWorkflow, type WorkflowRun } from '@ficus/shared'
import { eq, sql } from 'drizzle-orm'
import { db } from '../../db'
import {
  agentQuestions,
  agents,
  agentTypes,
  executions,
  inbox,
  integrationEventPollingCursors,
  integrationOutputDeliveries,
  integrationOutputEvents,
  recoveryDecisions,
  recoveryEpisodes,
  slotPools,
  slotWaiters,
  squads,
  workflowBindings,
  workStreamFlowRuns,
  workStreamReviewChanges,
  workStreams,
  workStreamWaits,
} from '../../db/schema'
import { stallCheckCounts } from '../../test-utils/stall-check'
import { currentFlowMessages, isCurrentFlowMessage } from '../workflows/execution'
import { FLOW_MESSAGE_METADATA_FIELDS, type FlowMessage } from '../workflows/flow-message'
import { getSquadDemandSnapshots } from './demand'

/**
 * The stall check reads a few fields of each message, delivery the whole row. Both must come to the same
 * answer for every message source: these tests compare them on the stored row. The two code-host sources
 * are compared where their fixtures are, in integrations/outputs/runtime.test.ts.
 */
const agentTypeId = `message-rules-${crypto.randomUUID()}`
const HEAD = 'a'.repeat(40)
const OLD_HEAD = 'b'.repeat(40)
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000)
const pullRequest = { repository: 'acme/widgets', number: 7 }

let squadId: string
let agentId: string
let streamId: string
let state: WorkflowRun
let stepId: string

beforeAll(async () => {
  await db
    .insert(agentTypes)
    .values({ id: agentTypeId, name: 'Message rules', model: 'anthropic:claude-sonnet-4-5', systemPrompt: 'x' })
})
afterAll(async () => {
  await db.delete(agentTypes).where(eq(agentTypes.id, agentTypeId))
})

beforeEach(async () => {
  const [squad] = await db
    .insert(squads)
    .values({ name: 'Message rules', purpose: 'test', metadata: { policies: { allowAutoMerge: true } } })
    .returning()
  squadId = squad!.id
  const [agent] = await db.insert(agents).values({ squadId, agentTypeId, status: 'idle' }).returning()
  agentId = agent!.id
  const [stream] = await db
    .insert(workStreams)
    .values({ squadId, title: 'Message rules', status: 'active', agentIds: [agentId], createdAt: minutesAgo(300) })
    .returning()
  streamId = stream!.id
  const definition = createBlankWorkflow()
  definition.completion = { mode: 'auto-merge', followChanges: true }
  state = createWorkflowRun(definition)
  stepId = definition.steps[0]!.id
  await db.insert(workStreamFlowRuns).values({
    workStreamId: streamId,
    activated: true,
    state,
    version: 3,
    source: resolveWorkflow({ kind: 'inline', definition }),
    attemptAgents: { '1': agentId },
    createRequestId: crypto.randomUUID(),
    createRequestHash: 'test',
    createdBy: 'test',
  })
})

afterEach(async () => {
  await db.delete(inbox).where(eq(inbox.recipientId, agentId))
  await db.delete(slotWaiters).where(eq(slotWaiters.ownerAgentId, agentId))
  await db.delete(slotPools).where(eq(slotPools.squadId, squadId))
  await db
    .delete(integrationEventPollingCursors)
    .where(sql`${integrationEventPollingCursors.cursor}->'deliveryPresentation'->>'squadId' = ${squadId}`)
  await db.delete(integrationOutputEvents).where(eq(integrationOutputEvents.sourceKey, squadId))
  await db.delete(squads).where(eq(squads.id, squadId))
})

/** Store the mail undelivered, as a missed delivery leaves it. */
async function store(metadata: Record<string, unknown>, row: Partial<typeof inbox.$inferInsert> = {}) {
  const [message] = await db
    .insert(inbox)
    .values({
      recipientType: 'agent',
      recipientId: agentId,
      senderType: 'system',
      content: 'mail',
      metadata,
      createdAt: minutesAgo(200),
      ...row,
    })
    .returning()
  return message!
}

/** What each of the two says about the stored mail. */
async function answers(message: { id: string }) {
  const [stored] = await db.select().from(inbox).where(eq(inbox.id, message.id))
  return { delivery: await isCurrentFlowMessage(stored!), stallCheck: await stallCheckCounts(message.id) }
}
const CURRENT = { delivery: true, stallCheck: true }
const NOT_CURRENT = { delivery: false, stallCheck: false }

/** The agent's attempt is complete, so it is the delivery participant of version 3. */
async function completionReady() {
  state.status = 'completion-ready'
  Object.assign(state.attempts[0]!, { status: 'completed', outcome: 'completed' })
  await db.update(workStreamFlowRuns).set({ state }).where(eq(workStreamFlowRuns.workStreamId, streamId))
}

async function bindPullRequest(snapshot: Record<string, unknown> = {}) {
  const connectionId = crypto.randomUUID()
  await db
    .update(workStreams)
    .set({
      metadata: {
        codeHost: {
          integration: 'github',
          repository: pullRequest.repository,
          connectionId,
          changeRequest: { number: pullRequest.number },
        },
      },
    })
    .where(eq(workStreams.id, streamId))
  await db.insert(integrationEventPollingCursors).values({
    providerKey: 'github',
    resourceKey: `${squadId}:${connectionId}`,
    cursor: {
      deliveryPresentation: {
        version: 1,
        squadId,
        connectionId,
        ...pullRequest,
        observedAt: new Date().toISOString(),
        draft: false,
        pendingHumanReview: false,
        state: 'open',
        reviewDecision: 'approved',
        mergeState: 'clean',
        checksState: 'success',
        headSha: HEAD,
        ...snapshot,
      },
    },
  })
  return connectionId
}

/** A pull request that is ready to merge: clean, green, and approved on its head. */
async function readyPullRequest() {
  const connectionId = await bindPullRequest()
  const [event] = await db
    .insert(integrationOutputEvents)
    .values({
      integration: 'github',
      sourceKey: squadId,
      eventKey: 'approval',
      authority: { kind: 'connection', connectionId, squadId },
      fact: {
        output: 'pull_request.reviewed',
        version: 1,
        eventKey: 'approval',
        resourceKey: 'acme/widgets#7',
        subject: 'Approved',
        body: '',
        occurredAt: minutesAgo(5).toISOString(),
        data: {
          repository: pullRequest.repository,
          pullRequest: { number: pullRequest.number, headSha: HEAD },
          state: 'approved',
          actor: 'reviewer',
          reviewedHeadSha: HEAD,
          authorAssociation: 'MEMBER',
        },
      },
      matchedAt: new Date(),
    })
    .returning()
  await db.insert(integrationOutputDeliveries).values({
    eventId: event!.id,
    workStreamId: streamId,
    subscriptionId: 'fixture',
    status: 'delivered',
    subscription: {
      id: 'fixture',
      source: { integration: 'github', output: 'pull_request.reviewed', version: 1 },
      match: {},
      deliver: { to: 'delivery-owner', whenInactive: 'retain' },
    },
  })
}

/** A recovery the manager let continue, and the mail that tells the agent. */
async function continuedRecovery(deliveryVersion?: number, attempt = true) {
  const scope = {
    workStreamId: attempt ? streamId : null,
    attemptId: attempt ? 1 : null,
    ...(deliveryVersion === undefined ? {} : { deliveryVersion }),
  }
  const [execution] = await db
    .insert(executions)
    .values({
      agentId,
      status: 'failed',
      startedAt: minutesAgo(210),
      runStartedAt: minutesAgo(210),
      endedAt: minutesAgo(205),
      flowContext: attempt ? { workStreamId: streamId, attemptId: 1, stepId, deliveryVersion } : null,
    })
    .returning()
  const [record] = await db
    .insert(recoveryEpisodes)
    .values({
      agentId,
      executionId: execution!.id,
      workStreamId: scope.workStreamId,
      flowAttemptId: scope.attemptId,
      operationKey: 'fixture',
      version: 2,
      state: {
        state: 'recovering',
        attempted: 'fixture',
        failures: 1,
        cycleFailures: 0,
        managerCycles: 1,
        ownerEscalated: false,
        nextRetryAt: null,
        lastError: null,
      },
    })
    .returning()
  await db.insert(recoveryDecisions).values({ recoveryId: record!.id, version: 1, action: 'continue' })
  const message = await store(
    {
      source: attempt ? 'workflow-wait-resolution' : 'recovery-decision',
      recoveryId: record!.id,
      decisionVersion: 2,
      ...scope,
    },
    { idempotencyKey: `recovery-continued:${record!.id}:2` }
  )
  const resolve = () =>
    db
      .update(recoveryEpisodes)
      .set({ state: { ...record!.state, state: 'resolved' } })
      .where(eq(recoveryEpisodes.id, record!.id))
  return { message, record: record!, resolve }
}

describe('the stall check agrees with delivery on', () => {
  test('mail without a rule of its own', async () => {
    expect(await answers(await store({}))).toEqual(CURRENT)
    expect(await answers(await store({ source: 'something-new' }, { senderType: 'agent' }))).toEqual(CURRENT)
  })

  test('workflow', async () => {
    const assignment = { source: 'workflow', workStreamId: streamId, attemptId: 1 }
    expect(await answers(await store(assignment))).toEqual(CURRENT)
    expect(await answers(await store({ ...assignment, attemptId: 2 }))).toEqual(NOT_CURRENT)
    // Whatever starts or continues the attempt waits while the agent is queued for a slot. Other mail does not.
    const readmission = await store({ ...assignment, workStreamReadmission: true })
    expect(await answers(readmission)).toEqual(CURRENT)
    const [pool] = await db.insert(slotPools).values({ squadId, key: 'heavy', createdBy: 'test' }).returning()
    await db.insert(slotWaiters).values({ poolId: pool!.id, ownerAgentId: agentId, status: 'queued' })
    expect(await answers(readmission)).toEqual(NOT_CURRENT)
    expect(await answers(await store(assignment))).toEqual(NOT_CURRENT)
    expect(
      await answers(await store({ source: 'workflow-wait-resolution', workStreamId: streamId, attemptId: 1 }))
    ).toEqual(CURRENT)
    expect(await answers(await store({}))).toEqual(CURRENT)
  })

  test('workflow-wait-resolution', async () => {
    const resolution = { source: 'workflow-wait-resolution', workStreamId: streamId, attemptId: 1 }
    const message = await store(resolution)
    const forDelivery = await store({ ...resolution, delivery: true })
    expect(await answers(message)).toEqual(CURRENT)
    expect(await answers(await store({ ...resolution, attemptId: 2 }))).toEqual(NOT_CURRENT)
    // Once the attempt is complete only the delivery participant's resolution is still owed.
    await completionReady()
    expect(await answers(message)).toEqual(NOT_CURRENT)
    expect(await answers(forDelivery)).toEqual(CURRENT)
  })

  test('workflow-wait-resolution for a recovery', async () => {
    const { message, resolve } = await continuedRecovery()
    expect(await answers(message)).toEqual(CURRENT)
    // The recovery is over, the attempt it belonged to is not.
    await resolve()
    expect(await answers(message)).toEqual(NOT_CURRENT)
  })

  test('workflow-wait-resolution for a recovery of the delivery participant', async () => {
    await completionReady()
    const { message, resolve } = await continuedRecovery(3)
    expect(await answers(message)).toEqual(CURRENT)
    await resolve()
    expect(await answers(message)).toEqual(NOT_CURRENT)
  })

  test('recovery-decision and recovery-retry', async () => {
    const { message, record, resolve } = await continuedRecovery(undefined, false)
    const retry = await store(
      { source: 'recovery-retry', recoveryId: record.id, retryVersion: 2, workStreamId: null, attemptId: null },
      { idempotencyKey: `recovery-startup:${record.id}:2` }
    )
    expect(await answers(message)).toEqual(CURRENT)
    expect(await answers(retry)).toEqual(CURRENT)
    await resolve()
    expect(await answers(message)).toEqual(NOT_CURRENT)
    expect(await answers(retry)).toEqual(NOT_CURRENT)
  })

  test('work-stream-resume', async () => {
    const message = await store({ source: 'work-stream-resume', workStreamId: streamId })
    expect(await answers(message)).toEqual(CURRENT)
    await db.update(workStreams).set({ status: 'done' }).where(eq(workStreams.id, streamId))
    expect(await answers(message)).toEqual(NOT_CURRENT)
  })

  test('agent-question-answer', async () => {
    const [question] = await db
      .insert(agentQuestions)
      .values({
        agentId,
        squadId,
        flowWorkStreamId: streamId,
        flowAttemptId: 1,
        questionData: { questions: [{ id: 'q', type: 'text', question: 'Which?' }] },
        status: 'answered',
        answer: 'This one.',
        answerDeliveryStatus: 'pending',
      })
      .returning()
    const message = await store(
      { source: 'agent-question-answer', questionId: question!.id, wakeEligible: true },
      { senderType: 'user' }
    )
    expect(await answers(message)).toEqual(CURRENT)
    await db.update(agentQuestions).set({ flowAttemptId: 2 }).where(eq(agentQuestions.id, question!.id))
    expect(await answers(message)).toEqual(NOT_CURRENT)
  })

  for (const source of ['work-stream-continuation', 'work-stream-stack'])
    test(source, async () => {
      const notice = { source, workStreamId: streamId, attemptId: 1, stepId }
      const message = await store(notice)
      const forDelivery = await store({ ...notice, deliveryVersion: 3 })
      expect(await answers(message)).toEqual(CURRENT)
      expect(await answers(forDelivery)).toEqual(NOT_CURRENT)
      expect(await answers(await store({ ...notice, attemptId: 2 }))).toEqual(NOT_CURRENT)
      if (source === 'work-stream-stack')
        expect(await answers(await store({ ...notice, stepId: 'another' }))).toEqual(NOT_CURRENT)
      await completionReady()
      expect(await answers(message)).toEqual(NOT_CURRENT)
      expect(await answers(forDelivery)).toEqual(CURRENT)
      expect(await answers(await store({ ...notice, deliveryVersion: 2 }))).toEqual(NOT_CURRENT)
      // While the pull request waits for its reviewers, only a merged dependency is news to its owner.
      await bindPullRequest({ reviewDecision: 'required', mergeState: 'blocked' })
      expect(await answers(forDelivery)).toEqual(NOT_CURRENT)
      expect(await answers(await store({ ...notice, deliveryVersion: 3, event: 'dependency_merged' }))).toEqual(
        source === 'work-stream-stack' ? CURRENT : NOT_CURRENT
      )
    })

  test('merge-review-approval', async () => {
    await completionReady()
    const [wait] = await db
      .insert(workStreamWaits)
      .values({ workStreamId: streamId, type: 'manual', closedAt: minutesAgo(200) })
      .returning()
    await db.insert(workStreamReviewChanges).values({
      waitId: wait!.id,
      workStreamId: streamId,
      status: 'ready',
      approvedHeadCommit: HEAD,
      approvedAt: minutesAgo(200),
    })
    const approval = { source: 'merge-review-approval', workStreamId: streamId, waitId: wait!.id, flowVersion: 3 }
    const message = await store(approval)
    expect(await answers(message)).toEqual(CURRENT)
    expect(await answers(await store({ ...approval, flowVersion: 2 }))).toEqual(NOT_CURRENT)
    expect(await answers(await store({ ...approval, waitId: crypto.randomUUID() }))).toEqual(NOT_CURRENT)
    await db.update(workStreamReviewChanges).set({ approvalSupersededAt: new Date() })
    expect(await answers(message)).toEqual(NOT_CURRENT)
  })

  test('merge-finish', async () => {
    await completionReady()
    for (const reason of ['refused', 'decided']) {
      const notice = { source: 'merge-finish', reason, workStreamId: streamId, flowVersion: 3 }
      expect(await answers(await store(notice))).toEqual(CURRENT)
      expect(await answers(await store({ ...notice, flowVersion: 2 }))).toEqual(NOT_CURRENT)
    }
    // A notice for the owner does not go stale.
    expect(await answers(await store({ source: 'merge-finish', reason: 'held', workStreamId: streamId }))).toEqual(
      CURRENT
    )
  })

  test('delivery-readiness', async () => {
    await completionReady()
    await readyPullRequest()
    const wake = { source: 'delivery-readiness', workStreamId: streamId, flowVersion: 3 }
    const message = await store({ ...wake, pullRequests: [{ ...pullRequest, headSha: HEAD }] })
    expect(await answers(message)).toEqual(CURRENT)
    expect(await answers(await store({ ...wake, pullRequests: [{ ...pullRequest, headSha: OLD_HEAD }] }))).toEqual(
      NOT_CURRENT
    )
    await db.update(workStreamFlowRuns).set({ version: 4 }).where(eq(workStreamFlowRuns.workStreamId, streamId))
    expect(await answers(message)).toEqual(NOT_CURRENT)
  })

  test('delivery-readiness for a merge the flow missed', async () => {
    await completionReady()
    await bindPullRequest({ state: 'merged' })
    const wake = { source: 'delivery-readiness', reason: 'merged', workStreamId: streamId, flowVersion: 3 }
    expect(await answers(await store({ ...wake, pullRequests: [pullRequest] }))).toEqual(CURRENT)
    expect(await answers(await store({ ...wake, pullRequests: [{ ...pullRequest, number: 8 }] }))).toEqual(NOT_CURRENT)
  })

  test('mail to an agent of a parked stream, which only the person’s Assistant can reach', async () => {
    const [agentType] = await db.select().from(agentTypes).where(eq(agentTypes.id, agentTypeId))
    await db.insert(workflowBindings).values({
      agentId,
      workStreamId: streamId,
      participantId: Object.keys(state.definition.participants)[0]!,
      bindingKey: crypto.randomUUID(),
      agentSnapshot: agentType!,
    })
    await db.update(workStreams).set({ status: 'queued' }).where(eq(workStreams.id, streamId))
    const mark = { assistantForPerson: true }
    const assistant = `assistant:${crypto.randomUUID()}`
    const key = () => `assistant-message:${crypto.randomUUID()}`
    expect(await answers(await store({}))).toEqual(NOT_CURRENT)
    expect(await answers(await store(mark, { senderType: 'agent' }))).toEqual(CURRENT)
    expect(await answers(await store(mark, { senderType: 'voice_assistant', senderId: assistant }))).toEqual(CURRENT)
    expect(await answers(await store(mark, { senderType: 'voice_assistant', senderId: 'workspace:1' }))).toEqual(
      NOT_CURRENT
    )
    expect(await answers(await store(mark, { senderType: 'user', idempotencyKey: key() }))).toEqual(CURRENT)
    expect(await answers(await store(mark, { senderType: 'user' }))).toEqual(NOT_CURRENT)
    expect(await answers(await store({}, { senderType: 'user', idempotencyKey: key() }))).toEqual(NOT_CURRENT)
  })
})

test('a rule that reads a field the stall check does not pass does not compile', () => {
  const message: FlowMessage = { metadata: {} }
  // @ts-expect-error not listed in FLOW_MESSAGE_METADATA_FIELDS
  expect(message.metadata?.headCommit).toBeUndefined()
  // @ts-expect-error not listed in FLOW_MESSAGE_FIELDS
  expect(message.content).toBeUndefined()
})

const SOURCES = [
  'agent-question-answer',
  'delivery-readiness',
  'integration-notification',
  'integration-output',
  'merge-finish',
  'merge-review-approval',
  'recovery-decision',
  'recovery-retry',
  'work-stream-continuation',
  'work-stream-resume',
  'work-stream-stack',
  'workflow',
  'workflow-wait-resolution',
]

for (const phase of ['running', 'completion-ready'])
  test(`one malformed message never ends the check while the flow is ${phase}`, async () => {
    if (phase === 'completion-ready') {
      await completionReady()
      await readyPullRequest()
    }
    // Everything else is valid, so every rule gets as far as it can with the one wrong value.
    const valid = {
      attemptId: 1,
      flowVersion: 3,
      integrationDeliveryId: crypto.randomUUID(),
      integrationEventId: crypto.randomUUID(),
      pullRequests: [{ ...pullRequest, headSha: HEAD }],
      questionId: crypto.randomUUID(),
      reason: 'refused',
      stepId,
      waitId: crypto.randomUUID(),
      workStreamId: streamId,
    }
    const mail = SOURCES.flatMap((source) =>
      [...FLOW_MESSAGE_METADATA_FIELDS, 'integrationEventId', 'questionId']
        .filter((field) => field !== 'source')
        .flatMap((field) =>
          ['no such ID', 7, null, [null]].map(
            (value) => ({ ...valid, source, [field]: value }) as Record<string, unknown>
          )
        )
    )
    // Metadata that is no object at all, and an ordinary message that must still be counted.
    for (const metadata of ['text', [1], {}]) mail.push(metadata as Record<string, unknown>)
    const stored = await db
      .insert(inbox)
      .values(
        mail.map((metadata) => ({
          recipientType: 'agent' as const,
          recipientId: agentId,
          senderType: 'system' as const,
          content: 'mail',
          metadata,
        }))
      )
      .returning()

    // The answer protocol owes none of these answers, so their rows are no demand whatever the rules say.
    const others = stored.filter((message) => message.metadata.source !== 'agent-question-answer')
    const current = await db.transaction((tx) => currentFlowMessages(others, tx))
    expect(current).toContainEqual(expect.objectContaining({ metadata: {} }))
    const count = async () =>
      (await getSquadDemandSnapshots({ now: new Date(), timeLimitMs: 60_000 })).get(squadId)!.count
    const all = await count()
    await db.update(inbox).set({ readAt: new Date() }).where(eq(inbox.recipientId, agentId))
    expect(all - (await count())).toBe(current.length)
  }, 60_000)

describe('mail its rule held back gets a new clock when it becomes deliverable', () => {
  const unservedSince = async (now: Date) => (await getSquadDemandSnapshots({ now })).get(squadId)!.unservedSince
  const wake = () => ({
    source: 'delivery-readiness',
    workStreamId: streamId,
    flowVersion: 3,
    pullRequests: [{ ...pullRequest, headSha: HEAD }],
  })

  test('at the end of the wait that held a readiness notice', async () => {
    await completionReady()
    await readyPullRequest()
    const message = await store(wake())
    // Waiting for its pull request, the stream is no demand itself, so the clock is the message's.
    expect(await unservedSince(new Date())).toEqual(message.createdAt)
    const [wait] = await db
      .insert(workStreamWaits)
      .values({ workStreamId: streamId, type: 'question', flowAttemptId: 1, openedAt: minutesAgo(190) })
      .returning()
    expect(await unservedSince(new Date())).toBeNull()
    const closedAt = minutesAgo(1)
    await db.update(workStreamWaits).set({ closedAt }).where(eq(workStreamWaits.id, wait!.id))
    expect(await unservedSince(new Date())).toEqual(closedAt)
  })

  test('at the admission of its parked stream', async () => {
    await completionReady()
    await readyPullRequest()
    const lastAdmittedAt = minutesAgo(1)
    await db.update(workStreams).set({ lastAdmittedAt }).where(eq(workStreams.id, streamId))
    await store(wake())
    await store({ source: 'merge-finish', reason: 'refused', workStreamId: streamId, flowVersion: 3 })
    expect(await unservedSince(new Date())).toEqual(lastAdmittedAt)
    // Ordinary mail keeps its own.
    const ordinary = await store({ workStreamId: streamId })
    expect(await unservedSince(new Date())).toEqual(ordinary.createdAt)
  })
})
