import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  normalizeContext,
  type Api,
  type AssistantMessage,
  type Message,
  type Model,
  type ToolResultMessage,
} from '@earendil-works/pi-ai'
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import {
  CLAUDE_CODE_EXITED,
  CLAUDE_CODE_SESSION_CLOSED,
  CLAUDE_CODE_SIDE_REQUEST,
  createClaudeCodeStream,
} from './bridge'
import { claudeSystemPrompt, emptyUsage, renderHistoryPrompt } from './convert'
import {
  answerInterruptedToolCalls,
  INTERRUPTED_TOOL_CALLS_TYPE,
  interruptedToolCalls,
  interruptedToolResultText,
} from '../interrupted-tool-calls'
import { isRetryableAssistantError } from '@earendil-works/pi-ai'
import { classifyCaughtProviderError } from '../../../lib/error'
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic'
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux'
import {
  createAgentSession,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession as PiAgentSession,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { recordInterruptedToolCalls } from '../interrupted-tool-calls'
import { FicusResourceLoader } from '../resource-loader'
import { clearClaudeCodeToolLabelsForTest, registerClaudeCodeToolLabels } from '../tool-search/claude-code'

const model = anthropicProvider()
  .getModels()
  .find((candidate) => candidate.id === 'claude-opus-5-5') as Model<Api>
const bash = {
  name: 'bash',
  description: 'Run a command',
  parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
} as any

const TOOL_NAME_NOTE =
  'Tool names: this prompt refers to your tools by short names such as bash. ' +
  'In this session they are named mcp__ficus__<name> (for example mcp__ficus__bash); always call them by that full name.'

/** A scripted stand-in for one Claude Code process (one `query()`). */
class FakeClaude {
  readonly prompts: any[] = []
  interrupted = 0
  closed = false
  private queue: any[] = []
  private wake: (() => void) | undefined
  private promptWaiters: (() => void)[] = []
  client: Client | undefined

  constructor(
    readonly options: Options,
    prompt: AsyncIterable<any>
  ) {
    void (async () => {
      for await (const message of prompt) {
        this.prompts.push(message)
        for (const waiter of this.promptWaiters.splice(0)) waiter()
      }
    })()
  }

  /** The MCP client Claude Code would use for the agent's tools. */
  async tools() {
    if (this.client) return this.client
    const server = (this.options.mcpServers!.ficus as any).instance
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await server.connect(serverSide)
    this.client = new Client({ name: 'claude-code', version: '1' })
    await this.client.connect(clientSide)
    return this.client
  }

  callTool(name: string, args: Record<string, unknown>, toolUseId: string) {
    return this.tools().then((client) =>
      client.request(
        { method: 'tools/call', params: { name, arguments: args, _meta: { 'claudecode/toolUseId': toolUseId } } },
        CallToolResultSchema
      )
    )
  }

  async nextPrompt(count: number) {
    while (this.prompts.length < count) await new Promise<void>((resolve) => this.promptWaiters.push(resolve))
    return this.prompts[count - 1]
  }

  emit(...messages: any[]) {
    this.queue.push(...messages)
    this.wake?.()
  }

  end() {
    this.closed = true
    this.wake?.()
  }

  async interrupt() {
    this.interrupted++
  }

  close() {
    this.end()
  }

  async *[Symbol.asyncIterator]() {
    for (;;) {
      if (this.queue.length) {
        yield this.queue.shift()
        continue
      }
      if (this.closed) return
      await new Promise<void>((resolve) => (this.wake = resolve))
      this.wake = undefined
    }
  }
}

const event = (payload: any) => ({ type: 'stream_event', event: payload, parent_tool_use_id: null, session_id: 'cc-1' })
function textResponse(id: string, text: string) {
  return [
    event({
      type: 'message_start',
      message: {
        id,
        model: 'claude-opus-5-5',
        usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 5 },
      },
    }),
    event({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }),
    event({ type: 'content_block_stop', index: 0 }),
    event({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } }),
    event({ type: 'message_stop' }),
    { type: 'result', subtype: 'success', result: text, session_id: 'cc-1', is_error: false },
  ]
}
function toolResponse(id: string, toolUseId: string, input: Record<string, unknown>, name = 'mcp__ficus__bash') {
  return [
    event({
      type: 'message_start',
      message: { id, model: 'claude-opus-5-5', usage: { input_tokens: 20, output_tokens: 1 } },
    }),
    event({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: toolUseId, name, input: {} },
    }),
    event({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) },
    }),
    event({ type: 'content_block_stop', index: 0 }),
    event({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 4 } }),
    event({ type: 'message_stop' }),
  ]
}

// A persisted pi message keeps its timestamp, so the same text rebuilt for a later turn is the same message.
const userTimestamps = new Map<string, number>()
const user = (text: string): Message => {
  let timestamp = userTimestamps.get(text)
  if (timestamp === undefined) userTimestamps.set(text, (timestamp = Date.UTC(2026, 0, 1) + userTimestamps.size))
  return { role: 'user', content: text, timestamp }
}
const toolResult = (toolCallId: string, text: string): ToolResultMessage =>
  ({
    role: 'toolResult',
    toolCallId,
    toolName: 'bash',
    content: [{ type: 'text', text }],
    isError: false,
    timestamp: Date.now(),
  }) as ToolResultMessage
const context = (messages: Message[], systemPrompt = 'You are a Ficus worker.') =>
  normalizeContext({ systemPrompt, tools: [bash], messages })

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function harness(stateDir = mkdtempSync(join(tmpdir(), 'claude-code-bridge-')), now?: () => number) {
  dirs.push(stateDir)
  const processes: FakeClaude[] = []
  // The idle-close clock: tests fire pending closes themselves.
  const timers = new Set<() => void>()
  const stream = createClaudeCodeStream({
    executable: () => '/usr/local/bin/claude',
    stateDir: () => stateDir,
    query: ({ prompt, options }) => {
      const fake = new FakeClaude(options, prompt)
      processes.push(fake)
      return fake as any
    },
    schedule: (fn) => {
      timers.add(fn)
      return () => timers.delete(fn)
    },
    now,
  })
  const fireIdleTimers = () => {
    const due = [...timers]
    timers.clear()
    for (const fn of due) fn()
  }
  return { stream, processes, stateDir, fireIdleTimers, timers }
}

test('runs Claude Code with no built-in tools, only the agent tools pre-approved, and Ficus’s own prompt', async () => {
  const { stream, processes } = harness()
  const previous = { key: process.env.ANTHROPIC_API_KEY, db: process.env.DATABASE_URL }
  process.env.ANTHROPIC_API_KEY = 'sk-ant-api03-core'
  process.env.DATABASE_URL = 'postgres://secret'
  try {
    const out = stream(model, context([user('hi')]), { sessionId: 's1', reasoning: 'high' })
    const [claude] = processes
    expect(claude!.options).toMatchObject({
      model: 'claude-opus-5-5',
      pathToClaudeCodeExecutable: '/usr/local/bin/claude',
      systemPrompt: `You are a Ficus worker.\n\n${TOOL_NAME_NOTE}`,
      tools: [],
      allowedTools: ['mcp__ficus__bash'],
      permissionMode: 'dontAsk',
      settingSources: [],
      strictMcpConfig: true,
      effort: 'high',
    })
    expect(claude!.options.env!.ANTHROPIC_API_KEY).toBeUndefined()
    expect(claude!.options.env!.DATABASE_URL).toBeUndefined()
    expect((await claude!.tools()).listTools()).resolves.toMatchObject({ tools: [{ name: 'bash' }] })
    expect((await claude!.nextPrompt(1)).message.content).toEqual([{ type: 'text', text: 'hi' }])
    claude!.emit(...textResponse('msg_1', 'hello'))
    const message = await out.result()
    expect(message.content).toEqual([{ type: 'text', text: 'hello' }])
    expect(message.stopReason).toBe('stop')
    expect(message.usage).toMatchObject({ input: 10, output: 7, cacheRead: 5, cost: { total: 0 } })
  } finally {
    if (previous.key === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = previous.key
    if (previous.db === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = previous.db
  }
})

test('the prompt tells the model its tools’ Claude Code names, and keeps the session across turns', async () => {
  const { stream, processes } = harness()
  const first = stream(model, context([user('hi')]), { sessionId: 's-names' })
  const claude = processes[0]!
  expect(claude.options.systemPrompt).toBe(`You are a Ficus worker.\n\n${TOOL_NAME_NOTE}`)
  await claude.nextPrompt(1)
  claude.emit(...textResponse('msg_1', 'hello'))
  const reply = (await first.result()) as AssistantMessage

  // The same base prompt yields the same signature: the next turn reuses the live process.
  const second = stream(model, context([user('hi'), reply, user('again')]), { sessionId: 's-names' })
  expect((await claude.nextPrompt(2)).message.content).toEqual([{ type: 'text', text: 'again' }])
  claude.emit(...textResponse('msg_2', 'hello again'))
  expect((await second.result()).stopReason).toBe('stop')
  expect(processes).toHaveLength(1)
})

test('the tool-name note is left out when the agent has no tools', () => {
  expect(claudeSystemPrompt('Base prompt.', [])).toBe('Base prompt.')
  expect(claudeSystemPrompt(undefined, ['bash'])).toBe(TOOL_NAME_NOTE)
})

test('a tool call ends the turn; Core’s result goes back to the waiting MCP call in the same process', async () => {
  const { stream, processes } = harness()
  const first = stream(model, context([user('list files')]), { sessionId: 's2' })
  const claude = processes[0]!
  await claude.nextPrompt(1)
  claude.emit(...toolResponse('msg_1', 'toolu_1', { command: 'ls' }))
  const call = await first.result()
  expect(call.stopReason).toBe('toolUse')
  expect(call.content).toEqual([{ type: 'toolCall', id: 'toolu_1', name: 'bash', arguments: { command: 'ls' } }])

  // Claude Code calls the tool and waits; Core runs it and starts the next turn with the result.
  const pending = claude.callTool('bash', { command: 'ls' }, 'toolu_1')
  const history = [user('list files'), call as AssistantMessage, toolResult('toolu_1', 'a.txt')]
  const second = stream(model, context(history), { sessionId: 's2' })
  expect(await pending).toEqual({ content: [{ type: 'text', text: 'a.txt' }], isError: false })
  claude.emit(...textResponse('msg_2', 'One file: a.txt'))
  expect((await second.result()).content).toEqual([{ type: 'text', text: 'One file: a.txt' }])

  // The next user message goes to the same Claude Code process.
  const third = stream(model, context([...history, (await second.result()) as AssistantMessage, user('thanks')]), {
    sessionId: 's2',
  })
  expect((await claude.nextPrompt(2)).message.content).toEqual([{ type: 'text', text: 'thanks' }])
  claude.emit(...textResponse('msg_3', 'Any time'))
  expect((await third.result()).stopReason).toBe('stop')
  expect(processes).toHaveLength(1)
})

test('a restarted worker resumes the Claude Code session and sends only what is new', async () => {
  const before = harness()
  const first = before.stream(model, context([user('hi')]), { sessionId: 's3' })
  await before.processes[0]!.nextPrompt(1)
  before.processes[0]!.emit(...textResponse('msg_1', 'hello'))
  const reply = (await first.result()) as AssistantMessage

  const after = harness(before.stateDir)
  const next = after.stream(model, context([user('hi'), reply, user('again')]), { sessionId: 's3' })
  const claude = after.processes[0]!
  expect(claude.options.resume).toBe('cc-1')
  expect((await claude.nextPrompt(1)).message.content).toEqual([{ type: 'text', text: 'again' }])
  claude.emit(...textResponse('msg_2', 'hello again'))
  expect((await next.result()).stopReason).toBe('stop')
})

test('a tool Claude Code calls without its mcp__ficus__ name is never matched to a real tool', async () => {
  // Claude Code rejects an unprefixed name itself ("No such tool available"); Core must not run it.
  const { stream, processes } = harness()
  const first = stream(model, context([user('list files')]), { sessionId: 's-unknown' })
  const claude = processes[0]!
  await claude.nextPrompt(1)
  claude.emit(...toolResponse('msg_1', 'toolu_1', { command: 'ls' }, 'bash'))
  const call = await first.result()
  expect(call.content).toEqual([
    { type: 'toolCall', id: 'toolu_1', name: 'claude-code-unknown:bash', arguments: { command: 'ls' } },
  ])
})

test('a seeded transcript names tool calls the way Claude Code knows them', async () => {
  const history: Message[] = [
    user('list files'),
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'toolu_9', name: 'bash', arguments: { command: 'ls' } }],
      api: 'claude-code',
      provider: 'claude-code',
      model: 'claude-opus-5-5',
      usage: emptyUsage(),
      stopReason: 'toolUse',
      timestamp: Date.now(),
    } as AssistantMessage,
    toolResult('toolu_9', 'a.txt'),
    user('and now?'),
  ]
  const prompt = renderHistoryPrompt(history)
  expect(prompt).toContain('<tool_call name="mcp__ficus__bash" id="toolu_9">')
  expect(prompt).not.toContain('<tool_call name="bash"')
})

test('after a hard restart mid tool call, the re-seeded session shows the restart-aware result pi shows', async () => {
  const before = harness()
  const first = before.stream(model, context([user('list files')]), { sessionId: 's-crash' })
  await before.processes[0]!.nextPrompt(1)
  before.processes[0]!.emit(...toolResponse('msg_1', 'toolu_1', { command: 'ls' }))
  const call = (await first.result()) as AssistantMessage
  // Core dies while the call runs: the session keeps the call, never its result. On resume the
  // context hook answers the recorded call before the conversation reaches the bridge.
  const recorded = interruptedToolCalls([
    {
      type: 'custom',
      id: 'entry-1',
      parentId: null,
      timestamp: new Date().toISOString(),
      customType: INTERRUPTED_TOOL_CALLS_TYPE,
      data: {
        noticeId: 'notice-1',
        executionId: 'execution-1',
        cause: 'core_restart',
        recoveredAt: '2026-11-27T08:05:00.000Z',
        calls: [{ toolCallId: 'toolu_1', toolName: 'bash', replay: 'unsafe' }],
      },
    },
  ])
  const resumed = answerInterruptedToolCalls([user('list files'), call, user('Continue.')], recorded) as Message[]

  const after = harness(before.stateDir)
  const next = after.stream(model, context(resumed), { sessionId: 's-crash' })
  const claude = after.processes[0]!
  // Claude Code's own transcript has no answer for the call, so the session is seeded, not resumed.
  expect(claude.options.resume).toBeUndefined()
  const [transcript, latest] = (await claude.nextPrompt(1)).message.content
  expect(transcript.text).toContain(
    `<tool_result id="toolu_1" error="true">\n${interruptedToolResultText({ toolName: 'bash', replay: 'unsafe' }, { cause: 'core_restart', recoveredAt: '2026-11-27T08:05:00.000Z' })}\n</tool_result>`
  )
  expect(transcript.text).not.toContain('No result provided')
  expect(latest).toEqual({ type: 'text', text: 'Continue.' })
  claude.emit(...textResponse('msg_2', 'checking state first'))
  expect((await next.result()).stopReason).toBe('stop')
})

describe('cut-off tool calls on a real pi session through the bridge', () => {
  const sessions: PiAgentSession[] = []
  afterEach(() => {
    for (const session of sessions.splice(0)) session.dispose()
  })

  /** One worker's pi session over the agent's session file, with Ficus's own extensions. */
  async function startSession(
    sessionManager: SessionManager,
    stream: ReturnType<typeof harness>['stream'],
    toolStarted: () => void
  ) {
    const faux = fauxProvider({ provider: 'faux-claude-code', models: [{ id: 'claude-opus-5-5' }] })
    const modelRuntime = await ModelRuntime.create({ allowModelNetwork: false })
    modelRuntime.registerNativeProvider({ ...faux.provider, stream, streamSimple: stream } as any)
    // A read that never returns: Core dies while it runs.
    const read: ToolDefinition = {
      name: 'read',
      label: 'read',
      description: 'Read a file',
      parameters: Type.Object({ path: Type.String() }),
      execute: () => {
        toolStarted()
        return new Promise(() => {})
      },
    }
    const { session } = await createAgentSession({
      cwd: process.cwd(),
      agentDir: '/tmp/ficus-claude-code-bridge-test',
      modelRuntime,
      model: faux.getModel(),
      thinkingLevel: 'off',
      noTools: 'builtin',
      customTools: [read],
      resourceLoader: await FicusResourceLoader.create('You are a Ficus worker.'),
      sessionManager,
      settingsManager: SettingsManager.inMemory({
        retry: { enabled: false },
        compaction: { enabled: false, keepRecentTokens: 1 },
      }),
    })
    sessions.push(session)
    return session
  }

  /** The Claude Code process a pi prompt starts; pi calls the provider asynchronously. */
  async function claudeProcess(processes: FakeClaude[]) {
    for (let waited = 0; !processes[0] && waited < 5000; waited += 10) await Bun.sleep(10)
    return processes[0]!
  }

  test('each worker after a crash seeds Claude Code with the same results pi shows, a repeated call marked, and never again', async () => {
    const sessionManager = SessionManager.inMemory(process.cwd())
    const huge = { path: 'huge.log' }
    const startedAt = new Date(Date.now() - 1000).toISOString()
    let toolStarted = () => {}
    const toolRan = () => new Promise<void>((resolve) => (toolStarted = resolve))

    // Worker 1: Claude Code calls read on a huge log, and Core dies while it runs.
    const first = harness()
    const session1 = await startSession(sessionManager, first.stream, () => toolStarted())
    let ran = toolRan()
    void session1.prompt('read the log')
    const claude1 = await claudeProcess(first.processes)
    await claude1.nextPrompt(1)
    claude1.emit(...toolResponse('msg_1', 'toolu_1', huge, 'mcp__ficus__read'))
    await ran

    // Worker 2 picks the run up after startup recovery and records the cut-off call.
    const notice1 = {
      noticeId: 'notice-1',
      executionId: 'execution-1',
      cause: 'core_restart' as const,
      recoveredAt: new Date().toISOString(),
      executionStartedAt: startedAt,
    }
    expect(recordInterruptedToolCalls(sessionManager, notice1).calls).toMatchObject([
      { toolCallId: 'toolu_1', toolName: 'read', replay: 'safe' },
    ])
    const firstResult = `<tool_result id="toolu_1" error="true">\n${interruptedToolResultText({ toolName: 'read', replay: 'safe' }, notice1)}\n</tool_result>`
    const second = harness(first.stateDir)
    const session2 = await startSession(sessionManager, second.stream, () => toolStarted())
    ran = toolRan()
    void session2.prompt('Continue.')
    const claude2 = await claudeProcess(second.processes)
    // Claude Code's transcript has no answer for the call, so it is seeded, not resumed.
    expect(claude2.options.resume).toBeUndefined()
    const [seed2, latest2] = (await claude2.nextPrompt(1)).message.content
    expect(seed2.text).toContain(firstResult)
    expect(seed2.text).not.toContain('No result provided')
    expect(latest2).toEqual({ type: 'text', text: 'Continue.' })
    // The model reads the same file again, and Core goes down again.
    claude2.emit(...toolResponse('msg_2', 'toolu_2', { ...huge }, 'mcp__ficus__read'))
    await ran

    // Worker 3: the same call cut off a second time gets the cautious wording, whatever its class.
    const notice2 = { ...notice1, noticeId: 'notice-2', recoveredAt: new Date(Date.now() + 1).toISOString() }
    expect(recordInterruptedToolCalls(sessionManager, notice2).calls).toMatchObject([
      { toolCallId: 'toolu_2', toolName: 'read', replay: 'safe', repeated: true },
    ])
    const repeatedText = interruptedToolResultText({ toolName: 'read', replay: 'safe', repeated: true }, notice2)
    expect(repeatedText).toContain('Do not run it again as is')
    const third = harness(first.stateDir)
    const session3 = await startSession(sessionManager, third.stream, () => toolStarted())
    const resumed = session3.prompt('Continue.')
    const claude3 = await claudeProcess(third.processes)
    expect(claude3.options.resume).toBeUndefined()
    const [seed3] = (await claude3.nextPrompt(1)).message.content
    expect(seed3.text).toContain(firstResult)
    expect(seed3.text).toContain(`<tool_result id="toolu_2" error="true">\n${repeatedText}\n</tool_result>`)
    // Each result once: answered where pi answers it, not repeated anywhere else.
    expect(seed3.text.split('<tool_result ').length - 1).toBe(2)
    expect(seed3.text.split('was interrupted by an unexpected Core restart').length - 1).toBe(2)
    claude3.emit(...textResponse('msg_3', 'I will read the log in smaller parts.'))
    await resumed

    // Later turns carry only what is new, in the same process and after a worker restart.
    const later = session3.prompt('thanks')
    expect((await claude3.nextPrompt(2)).message.content).toEqual([{ type: 'text', text: 'thanks' }])
    claude3.emit(...textResponse('msg_4', 'Any time'))
    await later
    expect(third.processes).toHaveLength(1)

    const fourth = harness(first.stateDir)
    const session4 = await startSession(sessionManager, fourth.stream, () => toolStarted())
    const again = session4.prompt('and again')
    const claude4 = await claudeProcess(fourth.processes)
    expect(claude4.options.resume).toBe('cc-1')
    expect((await claude4.nextPrompt(1)).message.content).toEqual([{ type: 'text', text: 'and again' }])
    claude4.emit(...textResponse('msg_5', 'Sure'))
    await again
  }, 30_000)
})

test('a history Claude Code never saw starts a fresh session seeded with the transcript', async () => {
  const { stream, processes } = harness()
  const compacted: Message[] = [
    user('summary of earlier work'),
    { role: 'assistant', content: [{ type: 'text', text: 'noted' }], responseId: 'elsewhere' } as AssistantMessage,
    user('continue'),
  ]
  const out = stream(model, context(compacted), { sessionId: 's4' })
  const claude = processes[0]!
  expect(claude.options.resume).toBeUndefined()
  const [transcript, latest] = (await claude.nextPrompt(1)).message.content
  expect(transcript.text).toContain('<user>\nsummary of earlier work\n</user>')
  expect(transcript.text).toContain('<assistant>\nnoted\n</assistant>')
  expect(latest).toEqual({ type: 'text', text: 'continue' })
  claude.emit(...textResponse('msg_1', 'continuing'))
  expect((await out.result()).stopReason).toBe('stop')
})

describe('a compacted history', () => {
  // A compaction keeps the latest reply but replaces everything before it with a summary. Claude
  // Code still holds the uncompacted transcript, so the bridge must seed a fresh session from pi's
  // compacted conversation instead of sending only the new messages.
  const summary = () => user('Summary: the user said hi and was greeted.')

  async function firstTurn(stream: ReturnType<typeof harness>['stream'], processes: FakeClaude[], sessionId: string) {
    const first = stream(model, context([user('hi')]), { sessionId })
    await processes[0]!.nextPrompt(1)
    processes[0]!.emit(...textResponse('msg_1', 'hello'))
    return (await first.result()) as AssistantMessage
  }

  test('seeds a fresh Claude Code session from the compacted conversation, then continues it', async () => {
    const { stream, processes } = harness()
    const reply = await firstTurn(stream, processes, 's-compact')

    const next = stream(model, context([summary(), reply, user('next')]), { sessionId: 's-compact' })
    expect(processes).toHaveLength(2)
    expect(processes[0]!.closed).toBe(true)
    const claude = processes[1]!
    expect(claude.options.resume).toBeUndefined()
    const [transcript, latest] = (await claude.nextPrompt(1)).message.content
    expect(transcript.text).toContain('<user>\nSummary: the user said hi and was greeted.\n</user>')
    expect(transcript.text).toContain('<assistant>\nhello\n</assistant>')
    expect(transcript.text).not.toContain('<user>\nhi\n</user>')
    expect(latest).toEqual({ type: 'text', text: 'next' })
    claude.emit(...textResponse('msg_2', 'ok'))
    const second = (await next.result()) as AssistantMessage

    // The seeded session is the new baseline: the following turn sends only what is new.
    const third = stream(model, context([summary(), reply, user('next'), second, user('more')]), {
      sessionId: 's-compact',
    })
    expect((await claude.nextPrompt(2)).message.content).toEqual([{ type: 'text', text: 'more' }])
    claude.emit(...textResponse('msg_3', 'done'))
    expect((await third.result()).stopReason).toBe('stop')
    expect(processes).toHaveLength(2)
  })

  test('does not resume the saved, uncompacted session after a restart', async () => {
    const before = harness()
    const reply = await firstTurn(before.stream, before.processes, 's-compact-restart')

    const after = harness(before.stateDir)
    const next = after.stream(model, context([summary(), reply, user('next')]), { sessionId: 's-compact-restart' })
    const claude = after.processes[0]!
    expect(claude.options.resume).toBeUndefined()
    const [transcript, latest] = (await claude.nextPrompt(1)).message.content
    expect(transcript.text).toContain('Summary: the user said hi and was greeted.')
    expect(latest).toEqual({ type: 'text', text: 'next' })
    claude.emit(...textResponse('msg_2', 'ok'))
    expect((await next.result()).stopReason).toBe('stop')
  })

  test('a compaction in the middle of a tool call seeds the call and its result', async () => {
    const { stream, processes } = harness()
    const first = stream(model, context([user('list files')]), { sessionId: 's-compact-tool' })
    await processes[0]!.nextPrompt(1)
    processes[0]!.emit(...toolResponse('msg_1', 'toolu_1', { command: 'ls' }))
    const call = (await first.result()) as AssistantMessage

    const next = stream(model, context([summary(), call, toolResult('toolu_1', 'a.txt')]), {
      sessionId: 's-compact-tool',
    })
    expect(processes).toHaveLength(2)
    const claude = processes[1]!
    expect(claude.options.resume).toBeUndefined()
    const text = JSON.stringify((await claude.nextPrompt(1)).message.content)
    expect(text).toContain('Summary: the user said hi and was greeted.')
    expect(text).toContain('<tool_call name=\\"mcp__ficus__bash\\" id=\\"toolu_1\\">')
    expect(text).toContain('<tool_result id=\\"toolu_1\\">\\na.txt\\n</tool_result>')
    expect(text).toContain('Continue from where the transcript ends.')
    claude.emit(...textResponse('msg_2', 'One file'))
    expect((await next.result()).stopReason).toBe('stop')
  })

  test('an unchanged history with a changed system prompt still resumes the same session', async () => {
    const { stream, processes } = harness()
    const reply = await firstTurn(stream, processes, 's-compact-prompt')

    const next = stream(model, context([user('hi'), reply, user('again')], 'You are a Ficus worker. (changed)'), {
      sessionId: 's-compact-prompt',
    })
    expect(processes).toHaveLength(2)
    const claude = processes[1]!
    expect(claude.options.resume).toBe('cc-1')
    expect((await claude.nextPrompt(1)).message.content).toEqual([{ type: 'text', text: 'again' }])
    claude.emit(...textResponse('msg_2', 'hello again'))
    expect((await next.result()).stopReason).toBe('stop')
  })

  test('a resume point saved before the history check existed is seeded once, then continued', async () => {
    const before = harness()
    const reply = await firstTurn(before.stream, before.processes, 's-legacy')
    const file = join(before.stateDir, 'sessions.json')
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    expect(saved['s-legacy'].anchor.head).toBeDefined()
    delete saved['s-legacy'].anchor.head
    writeFileSync(file, JSON.stringify(saved))

    const after = harness(before.stateDir)
    const next = after.stream(model, context([user('hi'), reply, user('again')]), { sessionId: 's-legacy' })
    const claude = after.processes[0]!
    expect(claude.options.resume).toBeUndefined()
    const [transcript, latest] = (await claude.nextPrompt(1)).message.content
    expect(transcript.text).toContain('<user>\nhi\n</user>')
    expect(latest).toEqual({ type: 'text', text: 'again' })
    claude.emit(...textResponse('msg_2', 'hello again'))
    const second = (await next.result()) as AssistantMessage

    const third = after.stream(model, context([user('hi'), reply, user('again'), second, user('more')]), {
      sessionId: 's-legacy',
    })
    expect((await claude.nextPrompt(2)).message.content).toEqual([{ type: 'text', text: 'more' }])
    claude.emit(...textResponse('msg_3', 'done'))
    expect((await third.result()).stopReason).toBe('stop')
    expect(after.processes).toHaveLength(1)
  })
})

describe('an edited latest message', () => {
  // pi rewinds its session to before the original message, so the conversation no longer ends with
  // the reply Claude Code last gave. That is not a continuation: Claude Code must start over from
  // pi's transcript, or it would still hold the original message and its reply.
  async function originalTurn(
    stream: ReturnType<typeof harness>['stream'],
    processes: FakeClaude[],
    sessionId: string
  ) {
    const first = stream(model, context([user('hi')]), { sessionId })
    await processes[0]!.nextPrompt(1)
    processes[0]!.emit(...textResponse('msg_1', 'hello'))
    const reply = (await first.result()) as AssistantMessage
    const second = stream(model, context([user('hi'), reply, user('original question')]), { sessionId })
    await processes[0]!.nextPrompt(2)
    processes[0]!.emit(...textResponse('msg_2', 'original answer'))
    await second.result()
    return reply
  }

  test('re-seeds a fresh Claude Code session without the original turn', async () => {
    const { stream, processes } = harness()
    const reply = await originalTurn(stream, processes, 's-edit')

    const edited = stream(model, context([user('hi'), reply, user('edited question')]), { sessionId: 's-edit' })
    expect(processes).toHaveLength(2)
    const claude = processes[1]!
    expect(claude.options.resume).toBeUndefined()
    const [transcript, latest] = (await claude.nextPrompt(1)).message.content
    expect(transcript.text).toContain('<user>\nhi\n</user>')
    expect(transcript.text).toContain('<assistant>\nhello\n</assistant>')
    expect(transcript.text).not.toContain('original')
    expect(latest).toEqual({ type: 'text', text: 'edited question' })
    claude.emit(...textResponse('msg_3', 'edited answer'))
    expect((await edited.result()).stopReason).toBe('stop')
  })

  test('does not resume the saved session after a restart either', async () => {
    const before = harness()
    const reply = await originalTurn(before.stream, before.processes, 's-edit-restart')

    const after = harness(before.stateDir)
    const edited = after.stream(model, context([user('hi'), reply, user('edited question')]), {
      sessionId: 's-edit-restart',
    })
    const claude = after.processes[0]!
    expect(claude.options.resume).toBeUndefined()
    const [transcript, latest] = (await claude.nextPrompt(1)).message.content
    expect(transcript.text).not.toContain('original')
    expect(latest).toEqual({ type: 'text', text: 'edited question' })
    claude.emit(...textResponse('msg_3', 'edited answer'))
    expect((await edited.result()).stopReason).toBe('stop')
  })
})

describe('a session closed while idle', () => {
  async function idleClosedTurn(sessionId: string) {
    const h = harness()
    const first = h.stream(model, context([user('hi')]), { sessionId })
    await h.processes[0]!.nextPrompt(1)
    h.processes[0]!.emit(...textResponse('msg_1', 'hello'))
    const reply = (await first.result()) as AssistantMessage
    // Let the turn's `result` arm the idle close, then let it fire.
    await Bun.sleep(0)
    h.fireIdleTimers()
    expect(h.processes[0]!.closed).toBe(true)
    return { ...h, reply }
  }

  test('resumes its Claude Code session on the next turn and sends only what is new', async () => {
    const { stream, processes, reply } = await idleClosedTurn('s-idle')

    const next = stream(model, context([user('hi'), reply, user('again')]), { sessionId: 's-idle' })
    expect(processes).toHaveLength(2)
    const claude = processes[1]!
    expect(claude.options.resume).toBe('cc-1')
    expect((await claude.nextPrompt(1)).message.content).toEqual([{ type: 'text', text: 'again' }])
    claude.emit(...textResponse('msg_2', 'hello again'))
    const second = (await next.result()) as AssistantMessage

    // The resumed process carries on as the live session.
    const third = stream(model, context([user('hi'), reply, user('again'), second, user('more')]), {
      sessionId: 's-idle',
    })
    expect((await claude.nextPrompt(2)).message.content).toEqual([{ type: 'text', text: 'more' }])
    claude.emit(...textResponse('msg_3', 'done'))
    expect((await third.result()).stopReason).toBe('stop')
    expect(processes).toHaveLength(2)
  })

  test('is seeded again when pi compacted the conversation in the meantime', async () => {
    const { stream, processes, reply } = await idleClosedTurn('s-idle-compact')

    const summary = user('Summary: the user said hi and was greeted.')
    const next = stream(model, context([summary, reply, user('next')]), { sessionId: 's-idle-compact' })
    expect(processes).toHaveLength(2)
    const claude = processes[1]!
    expect(claude.options.resume).toBeUndefined()
    const [transcript, latest] = (await claude.nextPrompt(1)).message.content
    expect(transcript.text).toContain('<user>\nSummary: the user said hi and was greeted.\n</user>')
    expect(transcript.text).not.toContain('<user>\nhi\n</user>')
    expect(latest).toEqual({ type: 'text', text: 'next' })
    claude.emit(...textResponse('msg_2', 'ok'))
    expect((await next.result()).stopReason).toBe('stop')
  })

  test('is seeded again when the latest message was edited in the meantime', async () => {
    const { stream, processes, reply, fireIdleTimers } = await idleClosedTurn('s-idle-edit')

    const second = stream(model, context([user('hi'), reply, user('original question')]), { sessionId: 's-idle-edit' })
    const resumed = processes[1]!
    expect(resumed.options.resume).toBe('cc-1')
    await resumed.nextPrompt(1)
    resumed.emit(...textResponse('msg_2', 'original answer'))
    await second.result()
    // Idle again, then pi rewinds to before the original question.
    await Bun.sleep(0)
    fireIdleTimers()
    expect(resumed.closed).toBe(true)
    const edited = stream(model, context([user('hi'), reply, user('edited question')]), { sessionId: 's-idle-edit' })
    expect(processes).toHaveLength(3)
    const claude = processes[2]!
    expect(claude.options.resume).toBeUndefined()
    const [transcript, latest] = (await claude.nextPrompt(1)).message.content
    expect(transcript.text).not.toContain('original')
    expect(latest).toEqual({ type: 'text', text: 'edited question' })
    claude.emit(...textResponse('msg_3', 'edited answer'))
    expect((await edited.result()).stopReason).toBe('stop')
  })
})

describe('a one-off session (a compaction or branch summary)', () => {
  // What pi's completeSummarization sends: no prompt caching, and a fresh routing session id.
  const summaryOptions = (extra: Record<string, unknown> = {}) => ({
    sessionId: `0190c0de-${Math.random().toString(16).slice(2)}`,
    cacheRetention: 'none' as const,
    ...extra,
  })
  const saved = (stateDir: string): Record<string, any> => {
    try {
      return JSON.parse(readFileSync(join(stateDir, 'sessions.json'), 'utf8'))
    } catch {
      return {}
    }
  }
  const savedKeys = (stateDir: string) => Object.keys(saved(stateDir)).sort()

  test('is closed and never saved once it answers', async () => {
    const { stream, processes, stateDir } = harness()
    const out = stream(model, context([user('summarize this')]), summaryOptions())
    await processes[0]!.nextPrompt(1)
    processes[0]!.emit(...textResponse('msg_1', 'a summary'))
    expect((await out.result()).stopReason).toBe('stop')
    await Bun.sleep(0)
    expect(processes[0]!.closed).toBe(true)
    expect(savedKeys(stateDir)).toEqual([])
  })

  test('is closed and never saved when it fails', async () => {
    const { stream, processes, stateDir } = harness()
    const out = stream(model, context([user('summarize this')]), summaryOptions())
    await processes[0]!.nextPrompt(1)
    processes[0]!.emit({
      type: 'assistant',
      error: 'rate_limit',
      message: { content: [{ type: 'text', text: 'API Error: usage limit reached' }] },
      parent_tool_use_id: null,
      session_id: 'cc-1',
    })
    expect((await out.result()).stopReason).toBe('error')
    await Bun.sleep(0)
    expect(processes[0]!.closed).toBe(true)
    expect(savedKeys(stateDir)).toEqual([])
  })

  test('is closed and never saved when it is aborted', async () => {
    const { stream, processes, stateDir } = harness()
    const controller = new AbortController()
    const out = stream(model, context([user('summarize this')]), summaryOptions({ signal: controller.signal }))
    await processes[0]!.nextPrompt(1)
    // Claude Code has reported its session id before the abort.
    processes[0]!.emit(event({ type: 'message_start', message: { id: 'msg_1', model: 'claude-opus-5-5', usage: {} } }))
    await Bun.sleep(0)
    controller.abort()
    expect((await out.result()).stopReason).toBe('aborted')
    await Bun.sleep(0)
    expect(processes[0]!.closed).toBe(true)
    expect(savedKeys(stateDir)).toEqual([])
  })

  test('never touches the agent session, even when the summary is routed with its session id', async () => {
    const { stream, processes, stateDir } = harness()
    const first = stream(model, context([user('hi')]), { sessionId: 's-agent' })
    await processes[0]!.nextPrompt(1)
    processes[0]!.emit(...textResponse('msg_1', 'hello'))
    const reply = (await first.result()) as AssistantMessage

    const summary = stream(model, context([user('summarize this')]), summaryOptions({ sessionId: 's-agent' }))
    expect(processes).toHaveLength(2)
    await processes[1]!.nextPrompt(1)
    processes[1]!.emit(...textResponse('msg_2', 'a summary'))
    expect((await summary.result()).stopReason).toBe('stop')
    await Bun.sleep(0)
    expect(processes[1]!.closed).toBe(true)
    expect(processes[0]!.closed).toBe(false)
    expect(savedKeys(stateDir)).toEqual(['s-agent'])

    // The agent's next turn continues its live process.
    const next = stream(model, context([user('hi'), reply, user('again')]), { sessionId: 's-agent' })
    expect((await processes[0]!.nextPrompt(2)).message.content).toEqual([{ type: 'text', text: 'again' }])
    processes[0]!.emit(...textResponse('msg_3', 'hello again'))
    expect((await next.result()).stopReason).toBe('stop')
    expect(processes).toHaveLength(2)
  })

  test('resume points not saved for 30 days are dropped; undated ones from earlier versions get the full 30', async () => {
    const day = 24 * 60 * 60_000
    let clock = Date.UTC(2026, 11, 1)
    const now = () => clock
    const before = harness(undefined, now)
    const first = before.stream(model, context([user('hi')]), { sessionId: 's-agent' })
    await before.processes[0]!.nextPrompt(1)
    before.processes[0]!.emit(...textResponse('msg_1', 'hello'))
    const reply = (await first.result()) as AssistantMessage
    expect(saved(before.stateDir)['s-agent'].savedAt).toBe(clock)

    // Earlier versions saved every summary's session, keyed like an agent session and undated.
    const file = join(before.stateDir, 'sessions.json')
    const legacy = saved(before.stateDir)
    legacy['0190aaaa-old-summary'] = { claudeSessionId: 'cc-old', anchor: { responseId: 'x', consumedAfter: 0 } }
    delete legacy['s-agent'].savedAt
    writeFileSync(file, JSON.stringify(legacy))

    // A worker starts a day later: undated entries are dated now and kept, and the agent resumes.
    clock += day
    const after = harness(before.stateDir, now)
    const next = after.stream(model, context([user('hi'), reply, user('again')]), { sessionId: 's-agent' })
    expect(after.processes[0]!.options.resume).toBe('cc-1')
    expect(savedKeys(before.stateDir)).toEqual(['0190aaaa-old-summary', 's-agent'])
    expect(saved(before.stateDir)['0190aaaa-old-summary'].savedAt).toBe(clock)
    clock += 19 * day
    after.processes[0]!.emit(...textResponse('msg_2', 'hello again'))
    const second = (await next.result()) as AssistantMessage

    // 31 days after it was dated, the summary entry is gone; the agent, saved 12 days ago, resumes.
    clock += 12 * day
    const later = harness(before.stateDir, now)
    const third = later.stream(model, context([user('hi'), reply, user('again'), second, user('more')]), {
      sessionId: 's-agent',
    })
    expect(later.processes[0]!.options.resume).toBe('cc-1')
    expect(savedKeys(before.stateDir)).toEqual(['s-agent'])
    later.processes[0]!.emit(...textResponse('msg_3', 'done'))
    expect((await third.result()).stopReason).toBe('stop')
  })
})

test('abort interrupts Claude Code and ends the turn as aborted', async () => {
  const { stream, processes } = harness()
  const controller = new AbortController()
  const out = stream(model, context([user('long task')]), { sessionId: 's5', signal: controller.signal })
  await processes[0]!.nextPrompt(1)
  controller.abort()
  const message = await out.result()
  expect(message.stopReason).toBe('aborted')
  expect(processes[0]!.interrupted).toBe(1)
})

test('an API error from Claude Code ends the turn with its message', async () => {
  const { stream, processes } = harness()
  const out = stream(model, context([user('hi')]), { sessionId: 's6' })
  await processes[0]!.nextPrompt(1)
  processes[0]!.emit({
    type: 'assistant',
    error: 'rate_limit',
    message: { content: [{ type: 'text', text: 'API Error: usage limit reached' }] },
    parent_tool_use_id: null,
    session_id: 'cc-1',
  })
  const message = await out.result()
  expect(message.stopReason).toBe('error')
  expect(message.errorMessage).toBe('Claude Code rate limit: API Error: usage limit reached')
  expect(isRetryableAssistantError(message)).toBe(true)
})

test('no claude executable fails the turn with a clear error', async () => {
  const stream = createClaudeCodeStream({ executable: () => undefined, stateDir: () => tmpdir() })
  const message = await stream(model, context([user('hi')]), { sessionId: 's7' }).result()
  expect(message.stopReason).toBe('error')
  expect(message.errorMessage).toBe('Claude Code is not installed')
})

for (const shape of ['assistant', 'result']) {
  test(`Claude Code ${shape} session-limit errors remain eligible for tier failover`, async () => {
    const { stream, processes } = harness()
    const out = stream(model, context([user('hi')]), { sessionId: `limit-${shape}` })
    await processes[0]!.nextPrompt(1)
    const text = "You've hit your session limit · resets 2:20am (UTC)"
    processes[0]!.emit(
      shape === 'assistant'
        ? {
            type: 'assistant',
            error: 'rate_limit',
            message: { content: [{ type: 'text', text }] },
            parent_tool_use_id: null,
            session_id: 'cc-1',
          }
        : { type: 'result', subtype: 'error_during_execution', errors: [text], is_error: true, session_id: 'cc-1' }
    )
    const message = await out.result()
    expect(message.stopReason).toBe('error')
    expect(isRetryableAssistantError(message)).toBe(false)
    expect(classifyCaughtProviderError(message.errorMessage, { now: Date.parse('2026-09-29T01:00:00Z') })).toEqual({
      kind: 'plan-credit',
      retryAt: Date.parse('2026-09-29T02:20:00Z'),
    })
  })
}

const weeklyLimit = "You've hit your weekly limit · resets Oct 6, 6am (UTC)"

for (const shape of ['assistant', 'result']) {
  test(`Claude Code ${shape} weekly exhaustion settles without Pi retries and retains its reset`, async () => {
    const { stream, processes } = harness()
    const out = stream(model, context([user('hi')]), { sessionId: `weekly-${shape}` })
    await processes[0]!.nextPrompt(1)
    processes[0]!.emit(
      shape === 'assistant'
        ? {
            type: 'assistant',
            error: 'rate_limit',
            parent_tool_use_id: null,
            message: { content: [{ type: 'text', text: weeklyLimit }] },
            session_id: 'cc-1',
          }
        : {
            type: 'result',
            subtype: 'error_during_execution',
            errors: [weeklyLimit],
            is_error: true,
            session_id: 'cc-1',
          }
    )
    const message = await out.result()
    expect(message.stopReason).toBe('error')
    expect(message.errorMessage).toContain(weeklyLimit)
    expect(isRetryableAssistantError(message)).toBe(false)
    expect(classifyCaughtProviderError(message.errorMessage, { now: Date.parse('2026-10-01T18:00:00Z') })).toEqual({
      kind: 'plan-credit',
      retryAt: Date.parse('2026-10-06T06:00:00Z'),
    })
  })
}

test('quoted quota text in normal output and nested tool errors is not a turn failure', async () => {
  const { stream, processes } = harness()
  const out = stream(model, context([user(weeklyLimit)]), { sessionId: 'quoted-limit' })
  await processes[0]!.nextPrompt(1)
  processes[0]!.emit(
    {
      type: 'assistant',
      error: 'rate_limit',
      parent_tool_use_id: 'nested-tool',
      message: { content: [{ type: 'text', text: weeklyLimit }] },
      session_id: 'cc-1',
    },
    ...textResponse('quoted-response', weeklyLimit)
  )
  const message = await out.result()
  expect(message.stopReason).toBe('stop')
  expect(message.errorMessage).toBeUndefined()
  expect(isRetryableAssistantError(message)).toBe(false)
})

test('cancellation wins over a late weekly quota error', async () => {
  const { stream, processes } = harness()
  const controller = new AbortController()
  const out = stream(model, context([user('hi')]), { sessionId: 'abort-limit', signal: controller.signal })
  await processes[0]!.nextPrompt(1)
  controller.abort()
  processes[0]!.emit({ type: 'result', subtype: 'error_during_execution', errors: [weeklyLimit] })
  const message = await out.result()
  expect(message.stopReason).toBe('aborted')
  expect(isRetryableAssistantError(message)).toBe(false)
})

test('a late result from the previous turn never closes the session under the next one', async () => {
  const { stream, processes, fireIdleTimers } = harness()
  const first = stream(model, context([user('hi')]), { sessionId: 's8' })
  const claude = processes[0]!
  await claude.nextPrompt(1)
  const [result, ...events] = textResponse('msg_1', 'hello').reverse()
  claude.emit(...events.reverse())
  const reply = (await first.result()) as AssistantMessage

  // pi starts the next turn before Claude Code's `result` for the first one arrives.
  const second = stream(model, context([user('hi'), reply, user('long task')]), { sessionId: 's8' })
  await claude.nextPrompt(2)
  claude.emit(result)
  await Bun.sleep(0)
  // Whatever idle close that late result armed must not end the turn in flight.
  fireIdleTimers()
  claude.emit(...textResponse('msg_2', 'done'))
  const message = await second.result()
  expect(message.stopReason).toBe('stop')
  expect(claude.closed).toBe(false)

  // Once the session is idle, it still closes.
  await Bun.sleep(0)
  fireIdleTimers()
  expect(claude.closed).toBe(true)
})

test('a session that ends under a live turn fails it retryably, and the retry gets a new session', async () => {
  for (const text of [CLAUDE_CODE_SESSION_CLOSED, CLAUDE_CODE_EXITED]) {
    expect(isRetryableAssistantError({ stopReason: 'error', errorMessage: text } as AssistantMessage)).toBe(true)
  }

  const { stream, processes } = harness()
  const request = context([user('long task')])
  const live = stream(model, request, { sessionId: 's9' })
  await processes[0]!.nextPrompt(1)
  // The Claude Code process dies mid-response.
  processes[0]!.end()
  const failed = await live.result()
  expect(failed.stopReason).toBe('error')
  expect(isRetryableAssistantError(failed)).toBe(true)

  // pi's retry of the failed turn starts over in a fresh Claude Code process.
  const retry = stream(model, request, { sessionId: 's9' })
  expect(processes).toHaveLength(2)
  const claude = processes[1]!
  await claude.nextPrompt(1)
  claude.emit(...textResponse('msg_2', 'finished'))
  expect((await retry.result()).stopReason).toBe('stop')
})

test('a Claude Code process that exits mid-turn fails it retryably', async () => {
  const { stream, processes } = harness()
  const out = stream(model, context([user('hi')]), { sessionId: 's10' })
  await processes[0]!.nextPrompt(1)
  processes[0]!.end()
  const message = await out.result()
  expect(message.errorMessage).toBe(CLAUDE_CODE_EXITED)
  expect(isRetryableAssistantError(message)).toBe(true)
})

test('pi’s cache warm during a long turn never touches the live session', async () => {
  const { stream, processes } = harness()
  const request = context([user('think hard')])
  const live = stream(model, request, { sessionId: 's11', reasoning: 'xhigh' })
  const claude = processes[0]!
  await claude.nextPrompt(1)

  // ~270s in, pi's cache warmer replays the same request with a one-token cap.
  const warm = await stream(model, request, {
    sessionId: 's11',
    reasoning: 'xhigh',
    maxTokens: 1,
    maxRetries: 0,
  }).result()
  expect(warm.stopReason).toBe('error')
  expect(warm.errorMessage).toBe(CLAUDE_CODE_SIDE_REQUEST)
  // Any other call while the turn is in flight is a side request too.
  const other = await stream(model, request, { sessionId: 's11' }).result()
  expect(other.errorMessage).toBe(CLAUDE_CODE_SIDE_REQUEST)

  expect(claude.closed).toBe(false)
  expect(processes).toHaveLength(1)
  expect(claude.prompts).toHaveLength(1)
  claude.emit(...textResponse('msg_1', 'thought it through'))
  const message = await live.result()
  expect(message.stopReason).toBe('stop')
  expect(message.content).toEqual([{ type: 'text', text: 'thought it through' }])
})

test('a cache warm between turns starts no Claude Code turn and keeps the session', async () => {
  const { stream, processes } = harness()
  const first = stream(model, context([user('hi')]), { sessionId: 's12' })
  const claude = processes[0]!
  await claude.nextPrompt(1)
  claude.emit(...textResponse('msg_1', 'hello'))
  const reply = (await first.result()) as AssistantMessage

  const warm = await stream(model, context([user('hi')]), { sessionId: 's12', maxTokens: 1 }).result()
  expect(warm.errorMessage).toBe(CLAUDE_CODE_SIDE_REQUEST)
  expect(processes).toHaveLength(1)
  expect(claude.prompts).toHaveLength(1)

  // The next real turn continues the same Claude Code process.
  const next = stream(model, context([user('hi'), reply, user('again')]), { sessionId: 's12' })
  expect((await claude.nextPrompt(2)).message.content).toEqual([{ type: 'text', text: 'again' }])
  claude.emit(...textResponse('msg_2', 'hello again'))
  expect((await next.result()).stopReason).toBe('stop')
  expect(processes).toHaveLength(1)
})

describe('Ficus tool labels in Claude Code', () => {
  const browserOpen = {
    name: 'browser_open',
    description: 'Open a URL in the browser',
    parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
  } as any
  const labelled = (messages: Message[]) =>
    normalizeContext({ systemPrompt: 'You are a Ficus worker.', tools: [bash, browserOpen], messages })
  afterEach(() => clearClaudeCodeToolLabelsForTest())

  test('direct tools are always-load, deferrable ones are left to Claude Code tool search', async () => {
    registerClaudeCodeToolLabels('s-labels', { mode: 'claude-code', hidden: ['browser_open'], reason: 'test' })
    const { stream, processes } = harness()
    stream(model, labelled([user('hi')]), { sessionId: 's-labels' })
    const claude = processes[0]!
    expect(claude.options.env!.ENABLE_TOOL_SEARCH).toBe('true')
    const { tools } = await (await claude.tools()).listTools()
    expect(tools.find((tool) => tool.name === 'bash')!._meta).toEqual({ 'anthropic/alwaysLoad': true })
    expect(tools.find((tool) => tool.name === 'browser_open')!._meta).toEqual({
      'anthropic/searchHint': expect.stringContaining('Browser automation'),
    })
  })

  test('a session that holds nothing back loads every tool up front with Claude Code tool search off', async () => {
    registerClaudeCodeToolLabels('s-off', { mode: 'direct', hidden: [], reason: 'search is off' })
    const { stream, processes } = harness()
    stream(model, labelled([user('hi')]), { sessionId: 's-off' })
    const claude = processes[0]!
    expect(claude.options.env!.ENABLE_TOOL_SEARCH).toBe('false')
    const { tools } = await (await claude.tools()).listTools()
    expect(tools.map((tool) => tool._meta)).toEqual([
      { 'anthropic/alwaysLoad': true },
      { 'anthropic/alwaysLoad': true },
    ])
  })

  test('a session that holds tools back offers Claude Code’s tool search, pre-approved; one that does not stays without', async () => {
    registerClaudeCodeToolLabels('s-offer', { mode: 'claude-code', hidden: ['browser_open'], reason: 'test' })
    registerClaudeCodeToolLabels('s-plain', { mode: 'direct', hidden: [], reason: 'search is off' })
    const { stream, processes } = harness()
    stream(model, labelled([user('hi')]), { sessionId: 's-offer' })
    stream(model, labelled([user('hi')]), { sessionId: 's-plain' })
    expect(processes[0]!.options).toMatchObject({
      tools: ['ToolSearch'],
      allowedTools: ['ToolSearch', 'mcp__ficus__bash', 'mcp__ficus__browser_open'],
    })
    expect(processes[1]!.options).toMatchObject({
      tools: [],
      allowedTools: ['mcp__ficus__bash', 'mcp__ficus__browser_open'],
    })
  })

  /** The model calls Claude Code's tool search; Claude Code runs it and sends its result back. */
  function toolSearchResponse(id: string, toolUseId: string, extra: any[] = []) {
    const query = { query: 'select:mcp__ficus__browser_open' }
    return [
      event({
        type: 'message_start',
        message: {
          id,
          model: 'claude-opus-5-5',
          usage: { input_tokens: 30, output_tokens: 1, cache_read_input_tokens: 100 },
        },
      }),
      event({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Loading the browser.' } }),
      event({ type: 'content_block_stop', index: 0 }),
      event({
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'tool_use', id: toolUseId, name: 'ToolSearch', input: {} },
      }),
      event({
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(query) },
      }),
      event({ type: 'content_block_stop', index: 1 }),
      ...extra,
      event({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } }),
      event({ type: 'message_stop' }),
      {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: toolUseId, name: 'ToolSearch', input: query }] },
        parent_tool_use_id: null,
        session_id: 'cc-1',
      },
      {
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: toolUseId,
              content: [{ type: 'tool_reference', tool_name: 'mcp__ficus__browser_open' }],
            },
          ],
        },
        parent_tool_use_id: null,
        session_id: 'cc-1',
      },
    ]
  }

  test('Claude Code’s tool search stays inside Claude Code: pi sees only the loaded tool’s call, and the process carries on', async () => {
    registerClaudeCodeToolLabels('s-search', { mode: 'claude-code', hidden: ['browser_open'], reason: 'test' })
    const { stream, processes } = harness()
    const first = stream(model, labelled([user('open the page')]), { sessionId: 's-search' })
    const events: string[] = []
    void (async () => {
      for await (const part of first) events.push(part.type)
    })()
    const claude = processes[0]!
    await claude.nextPrompt(1)
    claude.emit(
      ...toolSearchResponse('msg_1', 'toolu_search'),
      ...toolResponse('msg_2', 'toolu_1', { url: 'https://example.com' }, 'mcp__ficus__browser_open')
    )
    const call = (await first.result()) as AssistantMessage
    // One pi turn holds both model responses; the search call and its result are not in it.
    expect(call.stopReason).toBe('toolUse')
    expect(call.content).toEqual([
      { type: 'text', text: 'Loading the browser.' },
      { type: 'toolCall', id: 'toolu_1', name: 'browser_open', arguments: { url: 'https://example.com' } },
    ])
    expect(call.responseId).toBe('msg_2')
    expect(call.usage).toMatchObject({ input: 50, output: 13, cacheRead: 100 })
    await Bun.sleep(0)
    expect(events).not.toContain('error')
    expect(events.filter((type) => type === 'toolcall_start')).toHaveLength(1)

    // The loaded tool runs through pi as usual and its result reaches the waiting MCP call.
    const pending = claude.callTool('browser_open', { url: 'https://example.com' }, 'toolu_1')
    const history = [user('open the page'), call, { ...toolResult('toolu_1', 'opened'), toolName: 'browser_open' }]
    const second = stream(model, labelled(history), { sessionId: 's-search' })
    expect(await pending).toEqual({ content: [{ type: 'text', text: 'opened' }], isError: false })
    claude.emit(...textResponse('msg_3', 'Opened it'))
    const reply = (await second.result()) as AssistantMessage
    expect(reply.stopReason).toBe('stop')

    // The following user turn continues the same process: nothing restarted or re-seeded it.
    const third = stream(model, labelled([...history, reply, user('thanks')]), { sessionId: 's-search' })
    expect((await claude.nextPrompt(2)).message.content).toEqual([{ type: 'text', text: 'thanks' }])
    claude.emit(...textResponse('msg_4', 'Any time'))
    expect((await third.result()).stopReason).toBe('stop')
    expect(processes).toHaveLength(1)
    expect(claude.closed).toBe(false)
  })

  test('a tool search next to an agent tool call hides only the search', async () => {
    registerClaudeCodeToolLabels('s-both', { mode: 'claude-code', hidden: ['browser_open'], reason: 'test' })
    const { stream, processes } = harness()
    const first = stream(model, labelled([user('check and open')]), { sessionId: 's-both' })
    const claude = processes[0]!
    await claude.nextPrompt(1)
    claude.emit(
      ...toolSearchResponse('msg_1', 'toolu_search', [
        event({
          type: 'content_block_start',
          index: 2,
          content_block: { type: 'tool_use', id: 'toolu_2', name: 'mcp__ficus__bash', input: {} },
        }),
        event({
          type: 'content_block_delta',
          index: 2,
          delta: { type: 'input_json_delta', partial_json: '{"command":"ls"}' },
        }),
        event({ type: 'content_block_stop', index: 2 }),
      ])
    )
    const call = (await first.result()) as AssistantMessage
    expect(call.stopReason).toBe('toolUse')
    expect(call.content).toEqual([
      { type: 'text', text: 'Loading the browser.' },
      { type: 'toolCall', id: 'toolu_2', name: 'bash', arguments: { command: 'ls' } },
    ])
  })

  test('any other Claude Code tool, and tool search where it is not offered, is still reported as unknown', async () => {
    registerClaudeCodeToolLabels('s-other', { mode: 'claude-code', hidden: ['browser_open'], reason: 'test' })
    const { stream, processes } = harness()
    const other = stream(model, labelled([user('run it')]), { sessionId: 's-other' })
    await processes[0]!.nextPrompt(1)
    processes[0]!.emit(...toolResponse('msg_1', 'toolu_1', { command: 'ls' }, 'Bash'))
    expect((await other.result()).content).toEqual([
      { type: 'toolCall', id: 'toolu_1', name: 'claude-code-unknown:Bash', arguments: { command: 'ls' } },
    ])

    const plain = stream(model, labelled([user('search')]), { sessionId: 's-not-offered' })
    await processes[1]!.nextPrompt(1)
    processes[1]!.emit(...toolResponse('msg_2', 'toolu_2', { query: 'browser' }, 'ToolSearch'))
    expect((await plain.result()).content).toEqual([
      { type: 'toolCall', id: 'toolu_2', name: 'claude-code-unknown:ToolSearch', arguments: { query: 'browser' } },
    ])
  })

  test('calling a deferred tool keeps the signature, so the same Claude Code process carries on', async () => {
    registerClaudeCodeToolLabels('s-stable', { mode: 'claude-code', hidden: ['browser_open'], reason: 'test' })
    const { stream, processes } = harness()
    const first = stream(model, labelled([user('open the page')]), { sessionId: 's-stable' })
    const claude = processes[0]!
    await claude.nextPrompt(1)
    // Claude Code found browser_open with its own tool search and calls it.
    claude.emit(...toolResponse('msg_1', 'toolu_1', { url: 'https://example.com' }, 'mcp__ficus__browser_open'))
    const call = (await first.result()) as AssistantMessage
    expect(call.content).toEqual([
      { type: 'toolCall', id: 'toolu_1', name: 'browser_open', arguments: { url: 'https://example.com' } },
    ])
    const pending = claude.callTool('browser_open', { url: 'https://example.com' }, 'toolu_1')
    const history = [user('open the page'), call, { ...toolResult('toolu_1', 'opened'), toolName: 'browser_open' }]
    const second = stream(model, labelled(history), { sessionId: 's-stable' })
    expect(await pending).toEqual({ content: [{ type: 'text', text: 'opened' }], isError: false })
    claude.emit(...textResponse('msg_2', 'Opened it'))
    const reply = (await second.result()) as AssistantMessage
    const third = stream(model, labelled([...history, reply, user('thanks')]), { sessionId: 's-stable' })
    expect((await claude.nextPrompt(2)).message.content).toEqual([{ type: 'text', text: 'thanks' }])
    claude.emit(...textResponse('msg_3', 'Any time'))
    expect((await third.result()).stopReason).toBe('stop')
    expect(processes).toHaveLength(1)
    expect(claude.closed).toBe(false)
  })
})

describe('a refusal ends Claude Code’s part in it', () => {
  const refusalDelta = { stop_reason: 'refusal', stop_details: { type: 'refusal', explanation: 'synthetic reason' } }
  const refusedText = 'Provider stopped the reply (refusal): synthetic reason'
  const partial = (id: string) => textResponse(id, 'half an answ').slice(0, 4)
  const refusedStream = (id: string) => [
    ...partial(id),
    event({ type: 'message_delta', delta: refusalDelta, usage: { output_tokens: 2 } }),
    event({ type: 'message_stop' }),
  ]
  const advice = 'API Error: safeguards flagged this message. Try rephrasing the request or change your model.'

  test('every claude runs with its own refusal retry and model fallback off', async () => {
    const { stream, processes } = harness()
    void stream(model, context([user('hi')]), { sessionId: 'refusal-env' })
    expect(processes[0]!.options.env).toMatchObject({
      CLAUDE_CODE_DISABLE_REFUSAL_RETRY: '1',
      CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: '1',
    })
  })

  // Claude Code sends its own notice and a synthetic error message before the response's last events.
  const reports: Record<string, any[]> = {
    'the response stream': refusedStream('msg_r'),
    'its notice': [
      ...partial('msg_r'),
      { type: 'system', subtype: 'model_refusal_no_fallback', api_refusal_explanation: 'synthetic reason' },
    ],
    'a notice that another model answered': [
      ...partial('msg_r'),
      { type: 'system', subtype: 'model_refusal_fallback', api_refusal_explanation: 'synthetic reason' },
    ],
    'its error message': [
      ...partial('msg_r'),
      {
        type: 'assistant',
        error: 'invalid_request',
        parent_tool_use_id: null,
        message: { content: [{ type: 'text', text: advice }], ...refusalDelta },
      },
    ],
  }
  for (const [source, messages] of Object.entries(reports)) {
    test(`reported by ${source}: the provider's words, and the process is closed`, async () => {
      const { stream, processes } = harness()
      const out = stream(model, context([user('hi')]), { sessionId: 'refused' })
      await processes[0]!.nextPrompt(1)
      processes[0]!.emit(...messages)
      const message = await out.result()
      expect(message).toMatchObject({ stopReason: 'error', rawStopReason: 'refusal', errorMessage: refusedText })
      expect(isRetryableAssistantError(message)).toBe(false)
      expect(classifyCaughtProviderError(message.errorMessage)).toBeNull()
      expect(processes[0]!.closed).toBe(true)
    })
  }

  test('reported only by the result, without an explanation', async () => {
    const { stream, processes } = harness()
    const out = stream(model, context([user('hi')]), { sessionId: 'refused-result' })
    await processes[0]!.nextPrompt(1)
    processes[0]!.emit({ type: 'result', subtype: 'success', is_error: true, result: advice, stop_reason: 'refusal' })
    expect((await out.result()).errorMessage).toBe(
      'Provider stopped the reply (refusal): The model refused to complete the request'
    )
  })

  test('the next turn starts a fresh session without the refused text', async () => {
    const { stream, processes } = harness()
    const first = stream(model, context([user('hi')]), { sessionId: 'after-refusal' })
    await processes[0]!.nextPrompt(1)
    processes[0]!.emit(...refusedStream('msg_r'))
    const message = (await first.result()) as AssistantMessage
    void stream(model, context([user('hi'), message, user('something else')]), { sessionId: 'after-refusal' })
    expect(processes).toHaveLength(2)
    expect(processes[1]!.options.resume).toBeUndefined()
    const prompt = JSON.stringify((await processes[1]!.nextPrompt(1)).message.content)
    expect(prompt).toContain('something else')
    expect(prompt).not.toContain('half an answ')
  })
})

test('an abort while a paused reply waits to carry on ends the turn and sends nothing more', async () => {
  const { stream, processes } = harness()
  const controller = new AbortController()
  const out = stream(model, context([user('hi')]), { sessionId: 'paused-abort', signal: controller.signal })
  await processes[0]!.nextPrompt(1)
  processes[0]!.emit(
    ...textResponse('msg_p', 'part one').slice(0, 4),
    event({ type: 'message_delta', delta: { stop_reason: 'pause_turn' }, usage: {} }),
    event({ type: 'message_stop' })
  )
  await Bun.sleep(0)
  controller.abort()
  expect((await out.result()).stopReason).toBe('aborted')
  processes[0]!.emit({ type: 'result', subtype: 'success', result: '', session_id: 'cc-1', is_error: false })
  await Bun.sleep(0)
  expect(processes[0]!.prompts).toHaveLength(1)
})

describe('Claude Code asks the model again after an empty reply', () => {
  const result = { type: 'result', subtype: 'success', result: '', session_id: 'cc-1', is_error: false }
  const reAsk = {
    type: 'user',
    isSynthetic: true,
    parent_tool_use_id: null,
    session_id: 'cc-1',
    message: { role: 'user', content: [{ type: 'text', text: '[Your previous response had no visible output.]' }] },
  }
  const start = (id: string) =>
    event({ type: 'message_start', message: { id, usage: { input_tokens: 10, cache_read_input_tokens: 100 } } })
  const thinkingOnly = (id: string, delta: any = { stop_reason: 'end_turn' }) => [
    start(id),
    event({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
    event({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: `thought ${id}` } }),
    event({ type: 'content_block_stop', index: 0 }),
    event({ type: 'message_delta', delta, usage: { output_tokens: 3 } }),
    event({ type: 'message_stop' }),
  ]
  const thought = (id: string) => ({ type: 'thinking', thinking: `thought ${id}` })

  /** One turn, up to the point where Claude Code has the prompt. */
  async function begin(sessionId: string, signal?: AbortSignal) {
    const h = harness()
    const out = h.stream(model, context([user('hi')]), { sessionId, signal })
    let settled = false
    void out.result().then(() => (settled = true))
    const claude = h.processes[0]!
    await claude.nextPrompt(1)
    return { ...h, out, claude, settled: () => settled }
  }

  /** The next user turn reaches the same process, and ends on its own reply. */
  async function carriesOn({ stream, processes, claude }: Awaited<ReturnType<typeof begin>>, history: Message[]) {
    const sent = claude.prompts.length
    const sessionId = 'empty'
    const next = stream(model, context([...history, user('next')]), { sessionId })
    expect((await claude.nextPrompt(sent + 1)).message.content).toEqual([{ type: 'text', text: 'next' }])
    claude.emit(...textResponse('msg_next', 'still here'))
    expect((await next.result()).content).toEqual([{ type: 'text', text: 'still here' }])
    expect(processes).toHaveLength(1)
  }

  test('its answer is part of the same reply, with the tokens of both responses', async () => {
    const turn = await begin('empty')
    turn.claude.emit(...thinkingOnly('msg_1'))
    await Bun.sleep(0)
    expect(turn.settled()).toBe(false)
    turn.claude.emit(reAsk, ...textResponse('msg_2', 'the answer'))
    const message = (await turn.out.result()) as AssistantMessage
    expect(message.content).toMatchObject([thought('msg_1'), { type: 'text', text: 'the answer' }])
    expect(message).toMatchObject({ stopReason: 'stop', rawStopReason: 'end_turn', responseId: 'msg_2' })
    expect(message.usage).toMatchObject({ input: 20, output: 10, cacheRead: 105 })
    // pi sizes the context by the total: the last response alone, not the prompt counted twice.
    expect(message.usage.totalTokens).toBe(10 + 7 + 5)
    await carriesOn(turn, [user('hi'), message])
  })

  test('one-hour cache writes add up over both responses, and are unknown when one does not report them', async () => {
    const wrote = (id: string, cacheWrite: number, oneHour?: number) =>
      event({
        type: 'message_start',
        message: {
          id,
          usage: {
            input_tokens: 1,
            cache_creation_input_tokens: cacheWrite,
            ...(oneHour === undefined
              ? {}
              : {
                  cache_creation: {
                    ephemeral_1h_input_tokens: oneHour,
                    ephemeral_5m_input_tokens: cacheWrite - oneHour,
                  },
                }),
          },
        },
      })
    // Like the API, the closing delta repeats the cache-write count without the split.
    const delta = (stop_reason: string, cacheWrite: number) =>
      event({
        type: 'message_delta',
        delta: { stop_reason },
        usage: { output_tokens: 1, cache_creation_input_tokens: cacheWrite },
      })
    const usageOf = async (first: [number, number?], second: [number, number?]) => {
      const turn = await begin(crypto.randomUUID())
      turn.claude.emit(wrote('msg_1', ...first), delta('end_turn', first[0]), event({ type: 'message_stop' }), reAsk)
      turn.claude.emit(
        wrote('msg_2', ...second),
        event({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
        event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'done' } }),
        event({ type: 'content_block_stop', index: 0 }),
        delta('end_turn', second[0]),
        event({ type: 'message_stop' })
      )
      const { usage } = (await turn.out.result()) as AssistantMessage
      return [usage.cacheWrite, usage.cacheWrite1h]
    }
    expect(await usageOf([100, 70], [10, 10])).toEqual([110, 80])
    expect(await usageOf([100, 0], [10, 0])).toEqual([110, 0])
    expect(await usageOf([100, 70], [10])).toEqual([110, undefined])
    expect(await usageOf([100], [10, 10])).toEqual([110, undefined])
    expect(await usageOf([100, 70], [0])).toEqual([100, 70])
  })

  test('a tool call in it reaches pi once, and its result goes back to the same process', async () => {
    const turn = await begin('empty')
    turn.claude.emit(...thinkingOnly('msg_1'), reAsk, ...toolResponse('msg_2', 'toolu_1', { command: 'ls' }))
    const call = (await turn.out.result()) as AssistantMessage
    expect(call.stopReason).toBe('toolUse')
    expect(call.content).toMatchObject([thought('msg_1'), { type: 'toolCall', id: 'toolu_1', name: 'bash' }])
    const pending = turn.claude.callTool('bash', { command: 'ls' }, 'toolu_1')
    const history = [user('hi'), call, toolResult('toolu_1', 'a.txt')]
    const second = turn.stream(model, context(history), { sessionId: 'empty' })
    expect(await pending).toEqual({ content: [{ type: 'text', text: 'a.txt' }], isError: false })
    turn.claude.emit(...textResponse('msg_3', 'One file'))
    await carriesOn(turn, [...history, (await second.result()) as AssistantMessage])
  })

  test('a second empty reply ends the turn as empty once Claude Code sends its result', async () => {
    const turn = await begin('empty')
    turn.claude.emit(...thinkingOnly('msg_1'), reAsk, ...thinkingOnly('msg_2'))
    await Bun.sleep(0)
    expect(turn.settled()).toBe(false)
    turn.claude.emit(result)
    const message = (await turn.out.result()) as AssistantMessage
    expect(message.content).toMatchObject([thought('msg_1'), thought('msg_2')])
    expect(message).toMatchObject({ stopReason: 'stop', rawStopReason: 'end_turn', usage: { input: 20, output: 6 } })
    expect(message.errorMessage).toBeUndefined()
    // That result was this turn's own: the next turn's is not mistaken for it.
    const next = turn.stream(model, context([user('hi'), message, user('more')]), { sessionId: 'empty' })
    await turn.claude.nextPrompt(2)
    turn.claude.emit({ ...result, is_error: true, result: 'synthetic failure' })
    expect(await next.result()).toMatchObject({ stopReason: 'error', errorMessage: 'synthetic failure' })
  })

  test('no content at all and blank text count as empty too', async () => {
    const turn = await begin('empty')
    const nothing = thinkingOnly('msg_1').filter((item) => !item.event.type.startsWith('content_block'))
    turn.claude.emit(...nothing, reAsk, ...textResponse('msg_2', ' \n').slice(0, -1))
    await Bun.sleep(0)
    expect(turn.settled()).toBe(false)
    turn.claude.emit(...textResponse('msg_3', 'the answer'))
    expect((await turn.out.result()).content.at(-1)).toEqual({ type: 'text', text: 'the answer' })
  })

  test('an agent that ends silently after a tool call is left alone, and the session carries on', async () => {
    const turn = await begin('empty')
    // What tells Claude Code not to ask again after a tool call.
    expect(turn.claude.options.env!.CLAUDE_CODE_TERMINAL_MCP_TOOLS).toBe('mcp__ficus__bash')
    turn.claude.emit(...toolResponse('msg_1', 'toolu_1', { command: 'hand off' }))
    const call = (await turn.out.result()) as AssistantMessage
    const history = [user('hi'), call, toolResult('toolu_1', 'handed off')]
    const second = turn.stream(model, context(history), { sessionId: 'empty' })
    turn.claude.emit(...thinkingOnly('msg_2'), result)
    const silent = (await second.result()) as AssistantMessage
    expect(silent).toMatchObject({ stopReason: 'stop', rawStopReason: 'end_turn', content: [thought('msg_2')] })
    expect(turn.claude.prompts).toHaveLength(1)
    await carriesOn(turn, [...history, silent])
  })

  test('replies cut off before any text end as cut off when Claude Code gives up', async () => {
    const turn = await begin('empty')
    turn.claude.emit(...thinkingOnly('msg_1', { stop_reason: 'max_tokens' }), {
      type: 'assistant',
      error: 'max_output_tokens',
      parent_tool_use_id: null,
      message: { content: [{ type: 'text', text: 'API Error: exceeded the output token maximum.' }] },
    })
    const message = (await turn.out.result()) as AssistantMessage
    expect(message).toMatchObject({ stopReason: 'length', rawStopReason: 'max_tokens' })
    expect(message.errorMessage).toBeUndefined()
    turn.claude.emit({ ...result, is_error: true })
    await carriesOn(turn, [user('hi'), message])
  })

  test('a refusal is never held open', async () => {
    const turn = await begin('refused-empty')
    turn.claude.emit(...thinkingOnly('msg_1', { stop_reason: 'refusal' }))
    expect(await turn.out.result()).toMatchObject({ stopReason: 'error', rawStopReason: 'refusal' })
    expect(turn.claude.closed).toBe(true)
  })

  test('a refusal of the second request is final', async () => {
    const turn = await begin('refused-again')
    turn.claude.emit(...thinkingOnly('msg_1'), reAsk, ...thinkingOnly('msg_2', { stop_reason: 'refusal' }))
    const message = (await turn.out.result()) as AssistantMessage
    expect(message).toMatchObject({ stopReason: 'error', rawStopReason: 'refusal' })
    expect(isRetryableAssistantError(message)).toBe(false)
    expect(turn.claude.closed).toBe(true)
  })

  test('an abort while held ends the turn', async () => {
    const controller = new AbortController()
    const turn = await begin('empty', controller.signal)
    turn.claude.emit(...thinkingOnly('msg_1'))
    await Bun.sleep(0)
    controller.abort()
    const message = (await turn.out.result()) as AssistantMessage
    expect(message.stopReason).toBe('aborted')
    expect(turn.claude.interrupted).toBe(1)
    turn.claude.emit(result)
    await Bun.sleep(0)
    await carriesOn(turn, [user('hi'), message])
  })

  test('a process that exits while held fails the turn retryably', async () => {
    const turn = await begin('empty')
    turn.claude.emit(...thinkingOnly('msg_1'))
    await Bun.sleep(0)
    turn.claude.end()
    const message = (await turn.out.result()) as AssistantMessage
    expect(message).toMatchObject({ stopReason: 'error', errorMessage: CLAUDE_CODE_EXITED })
    expect(isRetryableAssistantError(message)).toBe(true)
  })

  test('a Claude Code that then stays silent ends the turn as empty, and is closed', async () => {
    const turn = await begin('empty')
    turn.claude.emit(...thinkingOnly('msg_1'))
    await Bun.sleep(0)
    turn.fireIdleTimers()
    const message = (await turn.out.result()) as AssistantMessage
    expect(message).toMatchObject({ stopReason: 'stop', rawStopReason: 'end_turn' })
    expect(turn.claude.closed).toBe(true)
    void turn.stream(model, context([user('hi'), message, user('next')]), { sessionId: 'empty' })
    expect(turn.processes).toHaveLength(2)
  })

  test('the silence limit is lifted when the next response starts, and idle close still follows the turn', async () => {
    const turn = await begin('empty')
    turn.claude.emit(...thinkingOnly('msg_1'), reAsk)
    await Bun.sleep(0)
    expect(turn.timers.size).toBe(1)
    const [first, ...rest] = textResponse('msg_2', 'the answer')
    turn.claude.emit(first)
    await Bun.sleep(0)
    expect(turn.timers.size).toBe(0)
    turn.claude.emit(...rest)
    expect((await turn.out.result()).stopReason).toBe('stop')
    await Bun.sleep(0)
    expect(turn.timers.size).toBe(1)
    turn.fireIdleTimers()
    expect(turn.claude.closed).toBe(true)
  })
})

describe('tool results Claude Code never asks for', () => {
  async function delivered(sessionId: string) {
    const harnessed = harness()
    const first = harnessed.stream(model, context([user('list files')]), { sessionId })
    const claude = harnessed.processes[0]!
    await claude.nextPrompt(1)
    claude.emit(...toolResponse('msg_1', 'toolu_1', { command: 'ls' }))
    const history = [
      user('list files'),
      (await first.result()) as AssistantMessage,
      toolResult('toolu_1', 'a.txt'),
    ] satisfies Message[]
    const out = harnessed.stream(model, context(history), { sessionId })
    return { ...harnessed, claude, history, out }
  }

  test('end the turn as a lost connection, and the retry gives a fresh session the result', async () => {
    const turn = await delivered('unclaimed')
    expect(turn.timers.size).toBe(1)
    turn.fireIdleTimers()
    const message = (await turn.out.result()) as AssistantMessage
    expect(message).toMatchObject({ stopReason: 'error', errorMessage: CLAUDE_CODE_SESSION_CLOSED })
    expect(isRetryableAssistantError(message)).toBe(true)
    void turn.stream(model, context(turn.history), { sessionId: 'unclaimed' })
    expect(turn.processes).toHaveLength(2)
    expect(JSON.stringify((await turn.processes[1]!.nextPrompt(1)).message.content)).toContain('a.txt')
  })

  test('are not waited for once Claude Code has them, however long the model then thinks', async () => {
    const turn = await delivered('claimed')
    expect(await turn.claude.callTool('bash', { command: 'ls' }, 'toolu_1')).toMatchObject({ isError: false })
    expect(turn.timers.size).toBe(0)
    turn.claude.emit(...textResponse('msg_2', 'One file'))
    expect((await turn.out.result()).stopReason).toBe('stop')
  })
})
