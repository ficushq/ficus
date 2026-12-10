/**
 * A real pi session with Ficus's 800k compaction ceiling, talking through the Claude Code bridge to
 * a stand-in that keeps its own transcript and reports that transcript's size as usage, the way
 * Claude Code does. pi's threshold check and the precompaction controller read that usage, so a
 * compaction only helps if the bridge hands Claude Code the compacted conversation afterwards.
 */
import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux'
import {
  createAgentSession,
  createExtensionRuntime,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession as PiAgentSession,
  type ResourceLoader,
} from '@earendil-works/pi-coding-agent'
import { createClaudeCodeStream } from './bridge'
import { installCompactionCeiling } from '../compaction-ceiling'

const WINDOW = 1_000_000
const CEILING = 800_000
/** Where precompaction starts baking on a 1M window at the default ceiling and margin. */
const EARLY_THRESHOLD = 791_808
const tokens = (chars: number) => Math.ceil(chars / 4)

/** Claude Code's persisted transcripts: size in tokens by Claude Code session id. */
class ClaudeCodeSessions {
  readonly sizes = new Map<string, number>()
  readonly seeded: string[] = []
  /** Whether each process ran a compaction summary, and whether the bridge closed it. */
  readonly processes: { summary: boolean; closed: boolean }[] = []
  private count = 0
  private responses = 0

  /** One Claude Code process (one `query()`), resumed or fresh. */
  process(options: any, prompt: AsyncIterable<any>) {
    const sessionId: string = options.resume ?? `cc-${++this.count}`
    if (!options.resume) this.sizes.set(sessionId, tokens(String(options.systemPrompt ?? '').length))
    const queue: any[] = []
    let wake: (() => void) | undefined
    let closed = false
    const record = { summary: false, closed: false }
    this.processes.push(record)
    void (async () => {
      for await (const message of prompt) {
        const text = message.message.content.map((part: any) => (part.type === 'text' ? part.text : '')).join('\n')
        if (text.startsWith('<conversation>')) record.summary = true
        const size = this.sizes.get(sessionId)! + tokens(text.length)
        if (text.startsWith('This conversation continues from an earlier session')) this.seeded.push(sessionId)
        // A compaction summary is a separate one-off session; keep the summary small.
        const reply = text.startsWith('<conversation>') ? `## Goal\nsummary ${this.responses}` : 'ok'
        const event = (payload: any) => ({
          type: 'stream_event',
          event: payload,
          parent_tool_use_id: null,
          session_id: sessionId,
        })
        queue.push(
          event({
            type: 'message_start',
            message: {
              id: `msg_${++this.responses}`,
              model: 'claude-opus-5-5',
              usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: size - 10 },
            },
          }),
          event({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
          event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply } }),
          event({ type: 'content_block_stop', index: 0 }),
          event({
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { output_tokens: tokens(reply.length) },
          }),
          event({ type: 'message_stop' }),
          { type: 'result', subtype: 'success', result: reply, session_id: sessionId, is_error: false }
        )
        this.sizes.set(sessionId, size + tokens(reply.length))
        wake?.()
      }
    })()
    return {
      async interrupt() {},
      close() {
        closed = true
        record.closed = true
        wake?.()
      },
      async *[Symbol.asyncIterator]() {
        for (;;) {
          if (queue.length) {
            yield queue.shift()
            continue
          }
          if (closed) return
          await new Promise<void>((resolve) => (wake = resolve))
          wake = undefined
        }
      },
    }
  }
}

const dirs: string[] = []
const sessions: PiAgentSession[] = []
afterEach(() => {
  for (const session of sessions.splice(0)) session.dispose()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

test('a 1M Claude Code session compacted at the 800k ceiling continues well below the early threshold', async () => {
  const claudeCode = new ClaudeCodeSessions()
  const stateDir = tempDir('claude-code-compaction-')
  const stream = createClaudeCodeStream({
    executable: () => '/usr/local/bin/claude',
    stateDir: () => stateDir,
    query: ({ prompt, options }) => claudeCode.process(options, prompt) as any,
    schedule: () => () => {},
  })
  const faux = fauxProvider({
    provider: 'faux-claude-code',
    models: [{ id: 'claude-opus-5-5', contextWindow: WINDOW, maxTokens: 64_000 }],
  })
  const modelRuntime = await ModelRuntime.create({ allowModelNetwork: false })
  modelRuntime.registerNativeProvider({ ...faux.provider, stream, streamSimple: stream } as any)
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } })
  installCompactionCeiling(settingsManager, () => CEILING)
  const resourceLoader = {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => 'You are a Ficus manager.',
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    getPathMetadata: () => new Map(),
    extendResources: () => {},
    reload: async () => {},
  } as unknown as ResourceLoader
  const { session } = await createAgentSession({
    cwd: process.cwd(),
    agentDir: tempDir('claude-code-compaction-agent-'),
    modelRuntime,
    model: faux.getModel(),
    thinkingLevel: 'off',
    noTools: 'builtin',
    customTools: [],
    resourceLoader,
    sessionManager: SessionManager.inMemory(process.cwd()),
    settingsManager,
  })
  sessions.push(session)
  let compactions = 0
  const usage: number[] = []
  session.subscribe((event: any) => {
    if (event.type === 'compaction_end' && event.result) compactions++
    if (event.type === 'message_end' && event.message.role === 'assistant') usage.push(event.message.usage.totalTokens)
  })

  // About 50k tokens per turn: the 16th turn crosses the ceiling and pi compacts.
  const turn = (n: number) => session.prompt(`turn ${n} ${'x'.repeat(200_000)}`)
  let n = 0
  while (compactions === 0 && n < 20) await turn(++n)
  expect(compactions).toBe(1)
  expect(usage.at(-1)!).toBeGreaterThan(CEILING)

  // pi's summary call ran in its own Claude Code process, which is closed and never saved: only the
  // agent's session can be resumed.
  await Bun.sleep(0)
  const summaries = claudeCode.processes.filter((process) => process.summary)
  expect(summaries).toHaveLength(1)
  expect(summaries[0]!.closed).toBe(true)
  const savedKeys = () => Object.keys(JSON.parse(readFileSync(join(stateDir, 'sessions.json'), 'utf8')))
  expect(savedKeys()).toEqual([session.sessionId])

  // The next response comes from a Claude Code session seeded with pi's compacted conversation.
  await turn(++n)
  const afterCompaction = usage.at(-1)!
  expect(claudeCode.seeded).toHaveLength(1)
  expect(afterCompaction).toBeLessThan(EARLY_THRESHOLD / 4)
  expect(session.getContextUsage()?.tokens).toBe(afterCompaction)

  // And it is the new baseline: later turns continue it, with no more compactions or re-seeds.
  await turn(++n)
  await turn(n + 1)
  expect(compactions).toBe(1)
  expect(claudeCode.seeded).toHaveLength(1)
  expect(usage.at(-1)!).toBeLessThan(afterCompaction + 3 * 50_100)
  expect(savedKeys()).toEqual([session.sessionId])
}, 60_000)
