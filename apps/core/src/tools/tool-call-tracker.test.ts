import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { controlledPiSession } from '../test-utils/controlled-pi-session'
import { manualSchedule } from '../test-utils/manual-schedule'
import {
  LOST_RESULTS_ON_ABORT_MS,
  LOST_RESULTS_SILENCE_MS,
  followCommand,
  TOOL_ABORT_SETTLE_MS,
  saveReturnedToolCalls,
  ToolCallTracker,
  trackModelRequests,
} from './tool-call-tracker'

const HOUR = 60 * 60_000
const never = () => new Promise<never>(() => {})
const text = (value: string) => ({ content: [{ type: 'text' as const, text: value }], details: {} })
const tool = (name: string, execute: (...args: any[]) => Promise<any>) =>
  ({ name, label: name, description: name, parameters: { type: 'object', properties: {} }, execute }) as ToolDefinition
const calls = [
  { id: 'call-bash', name: 'squad_bash', arguments: {} },
  { id: 'call-read', name: 'read', arguments: {} },
]

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/**
 * A real pi session with tracked tools, whose model and clock the test owns. `stuckIn` is a step on the
 * way from the tools to the model that never answers: the one after a tool, or the one before the request.
 */
async function run(
  execute: { squad_bash: (...args: any[]) => Promise<any> },
  stuckIn?: 'afterToolCall' | 'transformContext'
) {
  const root = mkdtempSync(join(tmpdir(), 'tool-call-tracker-'))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const clock = manualSchedule()
  let now = 0
  let lost = 0
  const started = Promise.withResolvers<void>()
  const tracker = new ToolCallTracker(
    () => lost++,
    clock.schedule,
    () => now
  )
  const fixture = await controlledPiSession(root, undefined, {
    tools: [
      tool('squad_bash', (...args) => {
        started.resolve()
        return execute.squad_bash(...args)
      }),
      tool('read', async () => text('file')),
    ].map((t) => tracker.wrap(t)),
  })
  trackModelRequests(fixture.session, tracker)
  fixture.session.subscribe((event) => tracker.observe(event))
  const swallowed = Promise.withResolvers<void>()
  const { agent } = fixture.session
  const { afterToolCall, transformContext } = agent
  const stuck = () => {
    swallowed.resolve()
    return never()
  }
  if (stuckIn === 'afterToolCall')
    agent.afterToolCall = (context, signal) =>
      context.toolCall.id === 'call-bash' ? stuck() : afterToolCall!(context, signal)
  if (stuckIn === 'transformContext')
    agent.transformContext = async (messages, signal) =>
      messages.some((message) => message.role === 'toolResult')
        ? stuck()
        : ((await transformContext?.(messages, signal)) ?? messages)
  const prompt = fixture.session.prompt('go').catch(() => {})
  cleanups.push(() => void fixture.session.abort().catch(() => {}))
  await fixture.waitForRequest(1)
  return {
    ...fixture,
    tracker,
    clock,
    prompt,
    lost: () => lost,
    commandStarted: started.promise,
    /** Answer with both calls, and wait until the stuck step has swallowed the results. */
    async loseResults() {
      fixture.replyWithTools(0, calls)
      await swallowed.promise
      await clock.settle()
    },
    async advance(ms: number) {
      now += ms
      await clock.advance(ms)
    },
  }
}

describe('finished tool calls whose results go nowhere', () => {
  test('one stuck step after a tool holds back every result of the message, and is reported once', async () => {
    const agent = await run({ squad_bash: async () => text('done') }, 'afterToolCall')
    await agent.loseResults()
    await agent.advance(LOST_RESULTS_SILENCE_MS - 1)
    expect(agent.lost()).toBe(0)
    await agent.advance(1)
    expect(agent.lost()).toBe(1)
    // pi saved neither: it stores the results of one message together. Both are kept here.
    expect(agent.tracker.unsavedResults()).toEqual([
      { toolCallId: 'call-bash', toolName: 'squad_bash', ...text('done'), isError: false },
      { toolCallId: 'call-read', toolName: 'read', ...text('file'), isError: false },
    ])
    expect(agent.requests).toHaveLength(1)
    await agent.advance(HOUR)
    expect(agent.lost()).toBe(1)
  })

  test('a step between the saved results and the model request counts too, and its results are not saved twice', async () => {
    const agent = await run({ squad_bash: async () => text('done') }, 'transformContext')
    await agent.loseResults()
    await agent.advance(LOST_RESULTS_SILENCE_MS)
    expect(agent.lost()).toBe(1)
    expect(agent.tracker.unsavedResults()).toEqual([])
  })

  test('neither a running tool nor a thinking model is ever cut off', async () => {
    const command = Promise.withResolvers<any>()
    const agent = await run({ squad_bash: () => command.promise })
    agent.replyWithTools(0, calls)
    await agent.commandStarted
    await agent.advance(HOUR)
    expect(agent.lost()).toBe(0)
    command.resolve(text('done'))
    await agent.waitForRequest(2)
    // The model has the results and says nothing for a long time.
    await agent.advance(HOUR)
    expect(agent.lost()).toBe(0)
    expect(agent.clock.pending).toBe(0)
    agent.reply(1)
    await agent.prompt
  })

  test('a compaction may take its time, but what follows it may not', async () => {
    const agent = await run({ squad_bash: async () => text('done') }, 'transformContext')
    await agent.loseResults()
    agent.tracker.observe({ type: 'compaction_start', reason: 'threshold' })
    await agent.advance(HOUR)
    expect(agent.lost()).toBe(0)
    agent.tracker.observe({ type: 'compaction_end' } as never)
    await agent.advance(LOST_RESULTS_SILENCE_MS)
    expect(agent.lost()).toBe(1)
  })

  test('a cache or background compaction request without the results does not count as asking the model', () => {
    const clock = manualSchedule()
    const tracker = new ToolCallTracker(() => {}, clock.schedule)
    tracker.observe({
      type: 'message_end',
      message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'a', name: 'read' }] },
    } as never)
    tracker.requested([{ role: 'user' }, { role: 'toolResult', toolCallId: 'older' }])
    expect(clock.pending).toBe(1)
    tracker.requested([{ role: 'toolResult', toolCallId: 'a' }])
    expect(clock.pending).toBe(0)
  })
})

describe('what a run is doing', () => {
  test('a running call has its start and what its command says, and a noisy one makes no progress', async () => {
    const command = Promise.withResolvers<any>()
    let noAnswerSince: number | undefined = undefined
    const agent = await run({
      squad_bash: async (_id, _params, _signal, onUpdate) => {
        await Promise.resolve()
        followCommand(() => noAnswerSince)
        onUpdate(text('line'))
        return command.promise
      },
    })
    expect(agent.tracker.activity()).toEqual({ lastActivityAt: new Date(0), runningCalls: new Map() })
    await agent.advance(1000)
    agent.replyWithTools(0, calls)
    await agent.commandStarted
    await agent.clock.settle()
    await agent.advance(HOUR)
    agent.tracker.observe({ type: 'tool_execution_update' } as never)
    const startedAt = new Date(1000)
    // The read has returned; only the command still runs.
    expect(agent.tracker.activity()).toEqual({
      lastActivityAt: startedAt,
      runningCalls: new Map([['call-bash', { startedAt }]]),
    })
    noAnswerSince = 5000
    expect(agent.tracker.activity().runningCalls.get('call-bash')).toEqual({ startedAt, noAnswerSince: new Date(5000) })

    command.resolve(text('done'))
    await agent.waitForRequest(2)
    const returned = { lastActivityAt: new Date(1000 + HOUR), runningCalls: new Map() }
    expect(agent.tracker.activity()).toEqual(returned)
    // Retries of a request that brings nothing are not progress; the first words or thoughts are.
    await agent.advance(HOUR)
    agent.tracker.observe({ type: 'auto_retry_start' } as never)
    expect(agent.tracker.activity()).toEqual(returned)
    agent.tracker.observe({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta' } } as never)
    expect(agent.tracker.activity().lastActivityAt).toEqual(new Date(1000 + 2 * HOUR))
    agent.reply(1)
    await agent.prompt
  })
})

describe('aborting tools', () => {
  test('stops the running call, keeps the finished one, and the run carries on', async () => {
    const agent = await run({
      squad_bash: (_id, _params, signal: AbortSignal) =>
        new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
    })
    agent.replyWithTools(0, calls)
    await agent.commandStarted
    await agent.clock.settle()
    expect(agent.tracker.abortRunning()).toEqual({ code: 'aborting', tools: ['squad_bash'] })
    await agent.waitForRequest(2)
    const results = agent.requests[1]!.messages.filter((message) => message.role === 'toolResult')
    expect(results.map((result) => [result.isError, (result.content[0] as { text: string }).text])).toEqual([
      [true, 'Command aborted'],
      [false, 'file'],
    ])
    expect(agent.clock.pending).toBe(0)
  })

  test('a tool that ignores the abort is ended as unknown', async () => {
    const agent = await run({ squad_bash: never })
    agent.replyWithTools(0, calls)
    await agent.commandStarted
    await agent.clock.settle()
    agent.tracker.abortRunning()
    await agent.advance(TOOL_ABORT_SETTLE_MS - 1)
    expect(agent.requests).toHaveLength(1)
    await agent.advance(1)
    await agent.waitForRequest(2)
    const [result] = agent.requests[1]!.messages.filter((message) => message.role === 'toolResult')
    expect((result!.content[0] as { text: string }).text).toContain('Its outcome is unknown')
  })

  test('says that no tool runs, and continues a run whose results are already stuck', async () => {
    const agent = await run({ squad_bash: async () => text('done') }, 'transformContext')
    expect(agent.tracker.abortRunning()).toEqual({ code: 'no_tool_running' })
    await agent.loseResults()
    await agent.advance(LOST_RESULTS_ON_ABORT_MS - 1)
    // This soon it may still be the ordinary way to the model.
    expect(agent.tracker.abortRunning()).toEqual({ code: 'no_tool_running' })
    await agent.advance(1)
    expect(agent.tracker.abortRunning()).toEqual({ code: 'results_lost' })
    expect(agent.lost()).toBe(1)
  })
})

// Relies on a private method of pi's SessionManager: this fails when a pi update renames it.
test('a session that was given up stores the kept results and can then write nothing more', async () => {
  const agent = await run({ squad_bash: async () => text('done') }, 'afterToolCall')
  await agent.loseResults()
  const manager = agent.session.sessionManager
  const image = { type: 'image' as const, mimeType: 'image/png', data: 'AAAA' }
  const [bash, read] = agent.tracker.unsavedResults()
  saveReturnedToolCalls(manager, [bash!, { ...read!, content: [image] }])
  const file = manager.getSessionFile()!
  const stored = readFileSync(file, 'utf8')

  const attempts = [
    () => manager.appendMessage({ role: 'user', content: 'late', timestamp: 0 }),
    () => manager.appendCustomEntry('late', {}),
    () => manager.appendModelChange('late', 'late'),
  ]
  for (const attempt of attempts) expect(attempt).toThrow('given up')
  expect(readFileSync(file, 'utf8')).toBe(stored)
  const results = SessionManager.open(file)
    .getEntries()
    .flatMap((entry) => (entry.type === 'message' && entry.message.role === 'toolResult' ? [entry.message] : []))
  expect(results.map((result) => [result.toolCallId, (result.content[0] as { text: string }).text])).toEqual([
    ['call-bash', 'done'],
    ['call-read', '[Image not kept. Read it again if you need it.]'],
  ])
})
