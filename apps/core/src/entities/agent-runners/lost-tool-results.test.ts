// A run whose finished tool results never reach the model (tools/tool-call-tracker.ts), driven through
// real pickup, the production runner and a real pi session, with the model and the clock in the test's hands.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { MessageMetadata, SessionUsage } from '@ficus/shared'
import { asc, eq } from 'drizzle-orm'
import { db } from '../../db'
import { agents, agentTypes, executionAdmissionReservations, executions, messages, squads } from '../../db/schema'
import { handleControlSignal, TRANSITION_TIMEOUT_MS } from '../../services/execution/control-signals'
import { concurrencyLimiter } from '../../services/execution/concurrency-limiter-instance'
import { executionLifecycleRegistry } from '../../services/execution/lifecycle-registry'
import { attemptPickup } from '../../services/execution/pickup'
import { getSession, isSessionActive, removeSession } from '../../services/execution/session-state'
import { TOOL_RESULTS_LOST_NOTICE } from '../../services/execution/startup-recovery'
import type { AdmissionScope } from '../../services/maintenance/admission-reservation'
import { maintenanceStore } from '../../services/maintenance'
import { INTERRUPTED_TOOL_CALLS_TYPE } from '../../services/agent/interrupted-tool-calls'
import { controlledPiSession } from '../../test-utils/controlled-pi-session'
import { acquireMaintenanceTestIsolation } from '../../test-utils/maintenance-test-isolation'
import { manualSchedule } from '../../test-utils/manual-schedule'
import { LOST_RESULTS_SILENCE_MS, trackModelRequests, type ToolCallTracker } from '../../tools/tool-call-tracker'
import { Agent } from '../Agent'
import { AgentSession } from '../AgentSession'
import { AgentType } from '../AgentType'
import { Execution } from '../Execution'
import { AgentRunner } from './base'
import { SubagentRunner } from './subagent-runner'
import * as runners from './index'

type Fixture = Awaited<ReturnType<typeof controlledPiSession>>

const clock = manualSchedule()
const typeId = `lost-results-${randomUUID()}`
let releaseIsolation: (() => Promise<void>) | undefined
let squadId: string
let agent: Agent
let root: string
let fixtures: Fixture[]
/** Resolved when the first and the second pickup have opened their session. */
let opened: Array<ReturnType<typeof Promise.withResolvers<void>>>
let ran: string[]
let delivered: Array<[status: string, result: string]>
let created: AgentRunner[]
let completed = Promise.withResolvers<void>()
let swallowed = Promise.withResolvers<void>()
let release: () => void
let createRunner: ReturnType<typeof spyOn> | undefined

/** A session on the test's root, in which the first one never gets past the step after squad_bash. */
async function controlledSession(toolCalls: ToolCallTracker) {
  const tool = (name: string) =>
    toolCalls.wrap({
      name,
      label: name,
      description: name,
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        ran.push(name)
        return { content: [{ type: 'text', text: `${name} result` }], details: {} }
      },
    } as unknown as ToolDefinition)
  const fixture = await controlledPiSession(root, SessionManager.continueRecent(root, root), {
    tools: [tool('squad_bash'), tool('read')],
  })
  trackModelRequests(fixture.session, toolCalls)
  if (fixtures.length === 0) {
    const { afterToolCall } = fixture.session.agent
    fixture.session.agent.afterToolCall = (context, signal) => {
      if (context.toolCall.name !== 'squad_bash') return afterToolCall!(context, signal)
      swallowed.resolve()
      // Until the test releases it.
      return new Promise((resolve) => (release = () => resolve(undefined)))
    }
  }
  fixtures.push(fixture)
  opened[fixtures.length - 1]?.resolve()
  return new AgentSession(fixture.session)
}

/** The production runners; only their session factory and their clock are the test's. */
class ControlledRunner extends AgentRunner {
  protected override schedule = clock.schedule

  protected createSession(scope: AdmissionScope | null) {
    return this.createPiSession(scope, () => controlledSession(this.toolCalls))
  }

  protected async onComplete(response: string, metadata: MessageMetadata | undefined, usage: SessionUsage) {
    await this.completeNormally(response, metadata, usage).finally(() => completed.resolve())
  }
}

class ControlledSubagentRunner extends SubagentRunner {
  protected override schedule = clock.schedule

  protected override createSession(scope: AdmissionScope | null) {
    return this.createPiSession(scope, () => controlledSession(this.toolCalls))
  }

  /** What the parent would be told. */
  protected override async deliverResultAndSelfTerminate(status: 'completed' | 'failed' | 'stopped', result: string) {
    delivered.push([status, result])
  }

  failLate() {
    this.onError('late failure')
  }
}

beforeAll(async () => {
  releaseIsolation = await acquireMaintenanceTestIsolation()
  await AgentType.create({ id: typeId, model: 'anthropic:claude-sonnet-4-6', name: 'Lost results', systemPrompt: 'T' })
  const [squad] = await db.insert(squads).values({ name: typeId, purpose: 'lost tool results' }).returning()
  squadId = squad!.id
})
afterAll(async () => {
  await db.delete(squads).where(eq(squads.id, squadId))
  await db.delete(agentTypes).where(eq(agentTypes.id, typeId))
  await releaseIsolation?.()
})
beforeEach(async () => {
  await maintenanceStore.refresh()
  root = mkdtempSync(join(tmpdir(), 'lost-tool-results-'))
  fixtures = []
  opened = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  ran = []
  delivered = []
  created = []
  completed = Promise.withResolvers()
  swallowed = Promise.withResolvers()
  release = () => {}
  agent = await Agent.create({ agentTypeId: typeId, squadId })
  useRunner(ControlledRunner)
})
afterEach(async () => {
  createRunner?.mockRestore()
  release()
  for (const { session } of fixtures) void session.abort().catch(() => {})
  if (isSessionActive(agent.id)) removeSession(agent.id)
  concurrencyLimiter.reset()
  const owned = await db.select({ id: executions.id }).from(executions).where(eq(executions.agentId, agent.id))
  for (const { id } of owned) {
    executionLifecycleRegistry.get(id)?.settle()
    await db.delete(executionAdmissionReservations).where(eq(executionAdmissionReservations.executionId, id))
  }
  await db.delete(messages).where(eq(messages.agentId, agent.id))
  await db.delete(executions).where(eq(executions.agentId, agent.id))
  await db.delete(agents).where(eq(agents.id, agent.id))
  rmSync(root, { recursive: true, force: true })
})

/** Read the database until `condition` holds; a state that never comes fails the test instead of hanging it. */
async function until(condition: () => Promise<boolean>) {
  for (let turn = 0; turn < 2_000; turn++) {
    if (await condition()) return
    await clock.settle()
  }
  throw new Error(`Never happened: ${condition}`)
}

function useRunner(Runner: typeof ControlledRunner | typeof ControlledSubagentRunner) {
  createRunner?.mockRestore()
  createRunner = spyOn(runners, 'createRunner').mockImplementation(async (owner, execution) => {
    const runner = new Runner(execution, owner, await AgentType.mustFind(typeId))
    created.push(runner)
    return runner
  })
}

/** Pick up a turn whose model makes both calls, and wait until their results are stuck. */
async function stuckRun() {
  const execution = await agent.queueExecution({ message: 'do the work' })
  expect(await attemptPickup(execution)).toBe('started')
  await opened[0]!.promise
  await fixtures[0]!.waitForRequest(1)
  fixtures[0]!.replyWithTools(0, [
    { id: 'call-bash', name: 'squad_bash', arguments: {} },
    { id: 'call-read', name: 'read', arguments: {} },
  ])
  await swallowed.promise
  await clock.settle()
  return { execution, runner: executionLifecycleRegistry.get(execution.id)!.runnerFinished }
}

const rows = () => db.select().from(messages).where(eq(messages.agentId, agent.id)).orderBy(asc(messages.createdAt))
const statusOf = async (execution: Execution) => (await Execution.mustFind(execution.id)).status
const toolResults = (fixture: Fixture, request: number) =>
  fixture.requests[request]!.messages.flatMap((message) =>
    message.role === 'toolResult' ? [[message.toolCallId, (message.content[0] as { text: string }).text]] : []
  )

test('the run is continued with the kept results and the waiting steer message, and no tool runs again', async () => {
  const { execution, runner } = await stuckRun()
  // A steer waits for the end of the tools, so it cannot reach the stuck session.
  const steered = fixtures[0]!.waitForQueue(1)
  await agent.sendMessage('look at this first', { deliveryMode: 'steer' })
  await steered

  await clock.advance(LOST_RESULTS_SILENCE_MS - 1)
  expect(await statusOf(execution)).toBe('running')
  await clock.advance(1)
  await runner
  await until(async () => (await statusOf(execution)) !== 'running')
  expect(await statusOf(execution)).toBe('queued')
  expect(getSession(agent.id)).toBeUndefined()
  expect((await rows()).map((row) => row.content)).toContain(TOOL_RESULTS_LOST_NOTICE)

  expect(await attemptPickup(await Execution.mustFind(execution.id))).toBe('started')
  await opened[1]!.promise
  await fixtures[1]!.waitForRequest(1)
  expect(toolResults(fixtures[1]!, 0)).toEqual([
    ['call-bash', 'squad_bash result'],
    ['call-read', 'read result'],
  ])
  const prompt = JSON.stringify(fixtures[1]!.requests[0]!.messages.at(-1))
  expect(prompt).toContain('their results did not reach you')
  expect(prompt).toContain('look at this first')
  expect(ran.sort()).toEqual(['read', 'squad_bash'])

  // The stuck step answers after all. The old session may neither ask the model nor write anything.
  const file = fixtures[1]!.session.sessionManager.getSessionFile()!
  const before = await Bun.file(file).text()
  release()
  await clock.settle()
  expect(fixtures[0]!.requests).toHaveLength(1)
  expect(await Bun.file(file).text()).toBe(before)
  expect(await statusOf(execution)).toBe('running')

  fixtures[1]!.reply(0)
  await completed.promise
  await until(async () => (await statusOf(execution)) !== 'running')
  expect(await statusOf(execution)).toBe('completed')
  const saved = (await rows()).flatMap((row) => (row.metadata as MessageMetadata | null)?.content ?? [])
  const results = saved.flatMap((block) => (block.type === 'tool_use' ? [block.toolCall] : []))
  expect(results.map((call) => [call.toolCallId, call.isError])).toEqual([
    ['call-bash', false],
    ['call-read', false],
  ])
  for (const call of results) expect(call.result).toContain(`${call.toolName} result`)
})

test('abort-tool continues a stuck run at once, and records nothing as cut off when every result was kept', async () => {
  const { execution, runner } = await stuckRun()
  const now = Date.now()
  const time = spyOn(Date, 'now').mockReturnValue(now + 60_000)
  try {
    await handleControlSignal({ action: 'abort-tool', agentId: agent.id, executionId: execution.id })
  } finally {
    time.mockRestore()
  }
  await runner
  await until(async () => (await statusOf(execution)) !== 'running')
  expect(await statusOf(execution)).toBe('queued')
  const entries = SessionManager.continueRecent(root, root).getEntries()
  expect(entries.filter((entry) => entry.type === 'message' && entry.message.role === 'toolResult')).toHaveLength(2)
  expect(entries.some((entry) => entry.type === 'custom' && entry.customType === INTERRUPTED_TOOL_CALLS_TYPE)).toBe(
    false
  )
})

test('a person who stops the agent wins over continuing it', async () => {
  const { execution, runner } = await stuckRun()
  await db.update(executions).set({ status: 'stopping' }).where(eq(executions.id, execution.id))
  await clock.advance(LOST_RESULTS_SILENCE_MS)
  await runner
  await until(async () => (await statusOf(execution)) !== 'stopping')
  expect(await statusOf(execution)).toBe('stopped')
  expect(getSession(agent.id)).toBeUndefined()
})

describe.each([
  ['a normal runner', ControlledRunner],
  ['a subagent runner', ControlledSubagentRunner],
] as const)('%s', (_name, Runner) => {
  test('a stuck step that answers while its session is being given up does not end the run', async () => {
    useRunner(Runner)
    const { execution, runner } = await stuckRun()
    const settling = Promise.withResolvers<void>()
    const proceed = Promise.withResolvers<void>()
    const reconcile = Agent.prototype.reconcileSessionDeliveries
    const held = spyOn(Agent.prototype, 'reconcileSessionDeliveries').mockImplementationOnce(async function (
      this: Agent,
      ...args: Parameters<typeof reconcile>
    ) {
      settling.resolve()
      await proceed.promise
      return reconcile.apply(this, args)
    })
    try {
      const { session } = fixtures[0]!
      const settled = new Promise<void>((resolve) =>
        session.subscribe((event) => {
          if (event.type === 'agent_settled') resolve()
        })
      )
      await clock.advance(LOST_RESULTS_SILENCE_MS)
      await settling.promise
      // The session is still registered here. It comes back to life and settles.
      release()
      await settled
      await runner
      const late = created[0]!
      if (late instanceof ControlledSubagentRunner) late.failLate()
      // Far more database turns than completing the run would take: it must not even begin.
      for (let turn = 0; turn < 300; turn++) {
        await clock.settle()
        expect(await statusOf(execution)).toBe('running')
      }
      proceed.resolve()
      await until(async () => (await statusOf(execution)) !== 'running')
    } finally {
      proceed.resolve()
      held.mockRestore()
    }
    expect(await statusOf(execution)).toBe('queued')
    expect(delivered).toEqual([])
  })

  test('a stop that the stuck session does not answer to is finished, and everyone is told', async () => {
    useRunner(Runner)
    const { execution, runner } = await stuckRun()
    await db.update(executions).set({ status: 'stopping' }).where(eq(executions.id, execution.id))
    const signal = handleControlSignal({ action: 'stop', agentId: agent.id, executionId: execution.id }, clock.schedule)
    // Waiting for the session to become idle, then for it to settle the stop: both have a limit.
    await clock.advance(TRANSITION_TIMEOUT_MS)
    await signal
    await clock.advance(TRANSITION_TIMEOUT_MS)
    await runner
    const stopped = async () =>
      (await statusOf(execution)) === 'stopped' && (Runner === ControlledRunner || delivered.length > 0)
    await until(stopped)
    const interrupted = (await rows()).filter((row) => row.content === '[System] Agent was interrupted.')
    expect(interrupted).toHaveLength(1)
    expect(delivered).toEqual(Runner === ControlledRunner ? [] : [['stopped', 'Subagent stopped.']])
    expect(getSession(agent.id)).toBeUndefined()
  })
})

test('a stop that arrives while the run is being continued also tells the parent of a subagent', async () => {
  useRunner(ControlledSubagentRunner)
  const { execution, runner } = await stuckRun()
  await db.update(executions).set({ status: 'stopping' }).where(eq(executions.id, execution.id))
  await clock.advance(LOST_RESULTS_SILENCE_MS)
  await runner
  await until(async () => (await statusOf(execution)) === 'stopped' && delivered.length > 0)
  expect(await statusOf(execution)).toBe('stopped')
  expect(delivered).toEqual([['stopped', 'Subagent stopped.']])
  expect((await rows()).map((row) => row.content)).toContain('[System] Agent was interrupted.')
})
