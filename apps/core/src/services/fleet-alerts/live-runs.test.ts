import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createBlankWorkflow, createWorkflowRun, resolveWorkflow } from '@ficus/shared'
import { eq, inArray } from 'drizzle-orm'
import { db } from '../../db'
import {
  agents,
  executions,
  fleetIncidentNotifications,
  fleetIncidents,
  inbox,
  messages,
  squads,
  workStreamFlowRuns,
  workStreams,
} from '../../db/schema'
import type { RunActivity, RunningCallState } from '../../tools/tool-call-tracker'
import { registerSession, removeSession, type ActiveSession } from '../execution/session-state'
import { computeDerivedStates } from '../work-streams/derived-state'
import { reconcileDeadFleet } from './dead-fleet'
import { getSquadDemandSnapshots } from './demand'
import { judgeLiveRuns, NO_ANSWER_GRACE_MS } from './live-runs'
import type { SavedStep } from './overdue-tool-calls'
import { FleetAlertRuntime } from './runtime'

/** The reported run: a CI wait of up to 3,500 seconds that prints nothing, checked half an hour later. */
const CALLED = new Date('2026-12-27T04:09:16Z')
const CHECKED = new Date('2026-12-27T04:39:56Z')
const after = (minutes: number) => new Date(CALLED.getTime() + minutes * 60_000)
const savedCall = (toolName: string, args: unknown, toolCallId = 'call-1', result = '') => ({
  type: 'tool_use' as const,
  id: toolCallId,
  toolCall: { toolCallId, toolName, args: JSON.stringify(args), result, isError: false },
})
const waitForCi = savedCall('squad_bash', { command: 'until ci_done; do sleep 30; done', timeout: 3500 })
const activity = (
  running: Record<string, Partial<RunningCallState>> = { 'call-1': {} },
  lastActivityAt = CALLED
): RunActivity => ({
  lastActivityAt,
  runningCalls: new Map(Object.entries(running).map(([id, call]) => [id, { startedAt: CALLED, ...call }])),
})

describe('judging a live run', () => {
  const judge = (now: Date, run: RunActivity | undefined, step: Partial<SavedStep> = {}) => {
    const saved: SavedStep = {
      executionId: 'run',
      agentId: 'agent',
      squadId: 'squad',
      status: 'running',
      since: CALLED,
      content: [waitForCi],
      ...step,
    }
    const { atWork, noAnswer } = judgeLiveRuns([saved], new Map(run ? [['run', run]] : []), now)
    return atWork.has('run') ? 'at work' : noAnswer.length ? `no answer: ${noAnswer[0]!.toolName}` : 'not at work'
  }

  test('a silent call is at work until its own limit and the time Core needs to end it have passed', () => {
    expect(judge(CHECKED, activity())).toBe('at work')
    // 3,500 seconds, then ten minutes: where the overdue check takes over.
    expect(judge(new Date(CALLED.getTime() + 3_500_000 + 600_000), activity())).toBe('at work')
    expect(judge(new Date(CALLED.getTime() + 3_500_000 + 600_001), activity())).toBe('not at work')
  })

  test('without a known limit a silent call is at work for the normal window only', () => {
    const content = [savedCall('dispatch', { task: 'x' })]
    expect(judge(after(29), activity(), { content })).toBe('at work')
    expect(judge(after(30), activity(), { content })).toBe('not at work')
    // Another call of the same message that runs within its limit still counts.
    expect(
      judge(after(30), activity({ 'call-1': {}, 'call-2': {} }), {
        content: [...content, savedCall('bash', { timeout: 3500 }, 'call-2')],
      })
    ).toBe('at work')
  })

  test('a call whose box no longer answers is reported, but not while Core may still settle it', () => {
    const lostAt = after(35)
    const run = activity({ 'call-1': { noAnswerSince: lostAt } })
    expect(judge(new Date(lostAt.getTime() + NO_ANSWER_GRACE_MS), run)).toBe('at work')
    expect(judge(new Date(lostAt.getTime() + NO_ANSWER_GRACE_MS + 1), run)).toBe('no answer: squad_bash')
    // One lost command does not make a run stuck whose other command still works.
    expect(
      judge(after(45), activity({ 'call-1': { noAnswerSince: lostAt }, 'call-2': {} }), {
        content: [waitForCi, savedCall('bash', { timeout: 3500 }, 'call-2')],
      })
    ).toBe('at work')
  })

  test('the saved row alone proves nothing: the worker must still run that call', () => {
    expect(judge(CHECKED, undefined)).toBe('not at work')
    expect(judge(CHECKED, activity({}))).toBe('not at work')
    expect(judge(CHECKED, activity(), { status: 'stopping' })).toBe('not at work')
    expect(judge(CHECKED, activity(), { content: [savedCall('squad_bash', { timeout: 3500 }, 'call-1', 'x')] })).toBe(
      'not at work'
    )
  })

  test('a model that still sends something is at work, one that went silent is not', () => {
    const content = [savedCall('squad_bash', {}, 'call-1', 'done')]
    expect(judge(after(90), activity({}, after(61)), { content })).toBe('at work')
    expect(judge(after(90), activity({}, after(60)), { content })).toBe('not at work')
  })
})

describe('a silent command in the squad stall check', () => {
  let squadId: string
  let agentId: string
  let streamId: string
  let executionId: string

  beforeEach(async () => {
    const [squad] = await db.insert(squads).values({ name: 'Silent call fixture', purpose: 'stall check' }).returning()
    squadId = squad!.id
    const [agent] = await db.insert(agents).values({ squadId, agentTypeId: 'engineer', status: 'active' }).returning()
    agentId = agent!.id
    const [stream] = await db
      .insert(workStreams)
      .values({ squadId, title: 'Wait for CI', status: 'active', agentIds: [agentId], createdAt: after(-60) })
      .returning()
    streamId = stream!.id
    const definition = createBlankWorkflow()
    await db.insert(workStreamFlowRuns).values({
      workStreamId: streamId,
      activated: true,
      state: createWorkflowRun(definition),
      source: resolveWorkflow({ kind: 'inline', definition }),
      attemptAgents: { '1': agentId },
      createRequestId: crypto.randomUUID(),
      createRequestHash: 'test',
      createdBy: 'test',
      createdAt: after(-60),
      updatedAt: after(-60),
    })
    const [execution] = await db
      .insert(executions)
      .values({
        agentId,
        status: 'running',
        startedAt: after(-50),
        runStartedAt: after(-50),
        flowContext: { workStreamId: streamId, attemptId: 1, stepId: definition.entry },
      })
      .returning()
    executionId = execution!.id
    await db.insert(messages).values({
      agentId,
      role: 'assistant',
      content: '',
      createdAt: CALLED,
      metadata: { executionId, content: [waitForCi] },
    })
    // Mail for a busy agent waits for the end of its turn, however long the command takes.
    await db.insert(inbox).values({
      recipientType: 'agent',
      recipientId: agentId,
      senderType: 'human',
      content: 'by the way',
      createdAt: after(1),
    })
  })

  afterEach(async () => {
    removeSession(agentId)
    const incidents = db
      .select({ id: fleetIncidents.id })
      .from(fleetIncidents)
      .where(eq(fleetIncidents.squadId, squadId))
    await db.delete(fleetIncidentNotifications).where(inArray(fleetIncidentNotifications.incidentId, incidents))
    await db.delete(fleetIncidents).where(eq(fleetIncidents.squadId, squadId))
    await db.delete(inbox).where(eq(inbox.recipientId, agentId))
    await db.delete(squads).where(eq(squads.id, squadId))
  })

  const snapshot = async (now: Date, run?: RunActivity) =>
    (await getSquadDemandSnapshots({ now, runs: new Map(run ? [[executionId, run]] : []) })).get(squadId)!

  /** One round of the check with its incident, and whether that incident is open afterwards. */
  async function stalledAt(now: Date, run?: RunActivity) {
    await reconcileDeadFleet({ now, demand: new Map([[squadId, await snapshot(now, run)]]) })
    const rows = await db.select().from(fleetIncidents).where(eq(fleetIncidents.squadId, squadId))
    return rows.some((row) => !row.resolvedAt)
  }

  test('the reported alert is not raised, and stream and agent say the same: they work', async () => {
    // Without the live run this is exactly the false alert.
    expect(await snapshot(CHECKED)).toMatchObject({ count: 2, stalled: [{ agentId, workStreamId: streamId }] })
    expect(await snapshot(CHECKED, activity())).toEqual({ count: 0, firstDemandAt: null, unservedSince: null })
    expect(await stalledAt(CHECKED, activity())).toBe(false)

    const [stream] = await db.select().from(workStreams).where(eq(workStreams.id, streamId))
    expect((await computeDerivedStates([stream!])).get(streamId)!.derivedState).toBe('in_progress')
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId))
    expect(agent!.status).toBe('active')
  })

  test('the worker passes its own runs to the check', async () => {
    registerSession(agentId, { agentId, executionId, session: {}, activity } as unknown as ActiveSession)
    const counts: Array<number | undefined> = []
    const runtime = new FleetAlertRuntime({
      now: () => CHECKED,
      getEnabledChains: async () => [],
      getHealth: () => ({ records: [] }),
      reconcileProvider: async () => ({ fleetStarved: false }),
      reconcileDeadFleet: async ({ demand }) => void counts.push(demand.get(squadId)?.count),
      reconcileSandboxOverload: async () => {},
      reconcileSlotCapacity: async () => {},
      drainNotifications: async () => {},
      setIntervalFn: () => 1,
      clearIntervalFn: () => {},
    })
    runtime.start()
    await runtime.stop()
    expect(counts).toEqual([0])
  })

  test('past its limit it is reported as overdue, with the time of the call', async () => {
    expect(await stalledAt(after(68), activity())).toBe(false)
    expect((await snapshot(after(69), activity())).stalled).toEqual([
      { agentId, workStreamId: streamId, since: CALLED, toolName: 'squad_bash', items: 2 },
    ])
    expect(await stalledAt(after(69), activity())).toBe(true)
  })

  test('on a box that is gone it is reported long before its limit, and the alert ends when the run goes on', async () => {
    const lost = activity({ 'call-1': { noAnswerSince: after(20) } })
    expect(await stalledAt(after(29), lost)).toBe(false)
    expect((await snapshot(after(31), lost)).stalled).toEqual([
      { agentId, workStreamId: streamId, since: CALLED, toolName: 'squad_bash', noAnswer: true, items: 2 },
    ])
    expect(await stalledAt(after(31), lost)).toBe(true)
    // Core ended the call, and the model works with its result; no new step is saved yet.
    expect(await stalledAt(after(34), activity({}, after(33)))).toBe(false)
  })

  test('on a box that is gone it is reported for an agent without a work stream too', async () => {
    await db.delete(workStreams).where(eq(workStreams.id, streamId))
    await db.delete(inbox).where(eq(inbox.recipientId, agentId))
    expect((await snapshot(CHECKED, activity())).count).toBe(0)
    expect(await snapshot(CHECKED, activity({ 'call-1': { noAnswerSince: after(20) } }))).toMatchObject({
      count: 1,
      stalled: [{ agentId, since: CALLED, toolName: 'squad_bash', noAnswer: true }],
    })
  })

  test('a model that thinks after a long command has its own window, counted from its last sign', async () => {
    // The command took 58 minutes. Its result is saved in the row of the call, which keeps its time.
    const content = [{ ...waitForCi, toolCall: { ...waitForCi.toolCall, result: 'CI passed' } }]
    await db.update(messages).set({ metadata: { executionId, content } }).where(eq(messages.agentId, agentId))
    const thinking = activity({}, after(58))
    expect(await stalledAt(after(60), thinking)).toBe(false)
    expect(await stalledAt(after(87), thinking)).toBe(false)
    expect((await snapshot(after(89), thinking)).stalled).toMatchObject([{ agentId, since: after(58) }])
    expect(await stalledAt(after(89), thinking)).toBe(true)
  })
})
