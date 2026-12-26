/**
 * Drives the user's own signed-in Claude Code as a pi model backend.
 *
 * Claude Code runs with none of its built-in tools, except its tool search (`ToolSearch`) in
 * sessions whose plan holds tools back; Claude Code answers those searches itself and pi never sees
 * them. The agent's tools are offered to it through an in-process MCP server; when Claude calls one,
 * the pi turn ends with that tool call, Core runs it exactly as it runs any provider's tool calls
 * (sandbox routing, secret redaction, Ficus tools), and the next pi turn hands the result back to
 * the MCP call Claude Code is waiting on. One long-lived Claude Code query per pi session carries
 * the conversation, so Claude Code's own prompt caching applies. A worker restart or an idle close
 * resumes it by Claude Code session id; a history Claude Code never saw (compaction, an edit, a
 * restart mid-tool) starts a fresh session seeded with the transcript. A one-off call (a compaction
 * or branch summary, which pi sends with `cacheRetention: 'none'`) runs in its own session that is
 * closed and forgotten once it settles.
 * After a reply with no text and no tool call, Claude Code asks the model again by itself. Once an agent
 * tool call has succeeded in the user turn, that is off for the rest of it, later failed calls included
 * (`CLAUDE_CODE_TERMINAL_MCP_TOOLS`), so an agent may end silently; until then, the pi turn stays open
 * and the new response is part of it.
 * A compaction keeps the latest response, so it is recognised by the changed first message of pi's
 * conversation.
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  type Api,
  type AssistantMessageEventStream,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type Tool,
  type ToolResultMessage,
  type TranscriptContext,
} from '@earendil-works/pi-ai'
import { query as sdkQuery, type Options, type Query, type SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { createLogger } from '../../../lib/infra/logger'
import { getHomeDir } from '../../../lib/utils/home'
import { claudeChildEnv, claudeCodeExecutable } from './availability'
import { isSafetyStop } from '../provider-stop'
import { claudeCodeRefusal, describeClaudeCodeFailure } from './failures'
import { claudeCodeToolLabels, claudeCodeToolMeta, type ClaudeCodeToolLabels } from '../tool-search/claude-code'
import {
  CLAUDE_CODE_TOOL_SEARCH,
  CLAUDE_TOOL_PREFIX,
  TOOL_SERVER,
  TurnTranslator,
  claudeSystemPrompt,
  claudeUserMessage,
  mcpToolResult,
  renderHistoryPrompt,
  type StreamEvent,
} from './convert'

const log = createLogger('claude-code')

/** Claude Code stamps each MCP tools/call with the tool_use id it answers. */
const TOOL_USE_ID_META = 'claudecode/toolUseId'
/**
 * Close an idle Claude Code process. The next turn resumes its session when pi's conversation still
 * continues it, and seeds a fresh one from the transcript when it does not.
 */
const IDLE_CLOSE_MS = 10 * 60_000
/**
 * How long a turn that ended on an empty reply waits while Claude Code says nothing at all. Normally
 * its result or its next request follows within milliseconds, and API retries are announced.
 */
const HELD_SILENCE_MS = 5 * 60_000
/**
 * How long a tool result may lie here without Claude Code asking for it, while it says nothing at all.
 * It asks for every result before it calls the model, so this is not the model thinking.
 */
const UNCLAIMED_RESULT_MS = 3 * 60_000
/** The key of a one-off call's session; such a session is never continued or resumed. */
const ONE_OFF_PREFIX = 'unsessioned-'
/**
 * A resume point not saved for this long is dropped. Claude Code deletes its own session transcripts
 * after 30 days by default, so an older one could not be resumed anyway. This also clears the
 * summary sessions earlier versions saved, which are keyed like agent sessions.
 */
const RESUME_TTL_MS = 30 * 24 * 60 * 60_000
/** Agent tools (a long build, a human answer) can run far past Claude Code's MCP default. */
const MCP_TOOL_TIMEOUT_MS = String(24 * 60 * 60_000)

type QueryFn = (params: { prompt: AsyncIterable<any>; options: Options }) => Query

/** Runs `fn` after `ms`; returns a cancel. Injectable so tests own the clock. */
type Schedule = (fn: () => void, ms: number) => () => void

const scheduleTimeout: Schedule = (fn, ms) => {
  const timer = setTimeout(fn, ms)
  timer.unref?.()
  return () => clearTimeout(timer)
}

/**
 * Why a live turn ends when its Claude Code session closes under it. Nothing is lost that a new
 * session cannot rebuild (the next turn resumes or re-seeds one), so the wording matches pi's
 * transient-failure retry ("connection lost") and pi retries the turn instead of failing the run.
 */
export const CLAUDE_CODE_SESSION_CLOSED = 'Claude Code session closed mid-response (connection lost)'
/** The same for a Claude Code process that exits mid-turn (crashed or killed). */
export const CLAUDE_CODE_EXITED = 'Claude Code exited mid-response (connection lost)'
/**
 * The answer to a call that is not a turn. pi's cache warmer replays a session's last request (one
 * output token) to keep the provider's prompt cache from expiring, including while that request is
 * still streaming. Claude Code keeps its own cache. The warmer treats an error as best effort.
 */
export const CLAUDE_CODE_SIDE_REQUEST = 'Claude Code keeps its own prompt cache; nothing new to send'

/** Asks the model to carry on after `pause_turn`, which Claude Code itself ends the turn on. */
const CONTINUE_PAUSED = 'Continue.'

type CallToolResult = ReturnType<typeof mcpToolResult>

/** A pushable async iterable of Claude Code user messages (its streaming input). */
class InputQueue implements AsyncIterable<any> {
  private items: any[] = []
  private waiting: ((result: IteratorResult<any>) => void) | undefined
  private closed = false

  push(item: any) {
    if (this.closed) return
    if (this.waiting) {
      const resolve = this.waiting
      this.waiting = undefined
      resolve({ value: item, done: false })
    } else this.items.push(item)
  }

  close() {
    this.closed = true
    this.waiting?.({ value: undefined, done: true })
    this.waiting = undefined
  }

  [Symbol.asyncIterator](): AsyncIterator<any> {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift(), done: false })
        if (this.closed) return Promise.resolve({ value: undefined, done: true })
        return new Promise((resolve) => (this.waiting = resolve))
      },
    }
  }
}

/**
 * The last assistant message this bridge produced, how many later pi messages Claude Code has, and
 * the first message of the pi conversation it was produced in (see {@link headOf}). Anchors saved
 * before `head` existed have none, so they never match and their session is seeded once.
 */
type Anchor = { responseId: string; consumedAfter: number; head?: string }

/**
 * Identity of the first message of pi's conversation. A compaction keeps the latest assistant
 * message but replaces everything before the kept tail with a new summary message, so a changed
 * head means pi rewrote the history Claude Code holds. Role and timestamp only: persisted messages
 * keep their timestamps, and comparing content would re-seed sessions whose request-time view of
 * that message changes.
 */
function headOf(conversation: Message[]): string {
  const first = conversation[0]
  return first ? `${first.role}:${first.timestamp}` : ''
}

type Resumable = { claudeSessionId: string; anchor: Anchor }
/** A saved resume point; `savedAt` is missing on entries written before it existed. */
type SavedResumable = Resumable & { savedAt?: number }

class Bridge {
  readonly input = new InputQueue()
  readonly query: Query
  claudeSessionId: string | undefined
  anchor: Anchor | undefined
  turn: TurnTranslator | undefined
  /** Set when Claude Code and pi disagree about the conversation; the next turn starts over. */
  desynced = false
  /** {@link headOf} the pi conversation the turn in flight was started from. */
  head = ''
  /**
   * Claude Code turns that ended for pi but whose `result` has not arrived yet. pi can start the
   * next turn before it does, and that late `result` must not end the new turn.
   */
  private pendingResults = 0
  closed = false
  /** Closed for sitting idle between turns, with nothing in flight: its session can be resumed. */
  closedIdle = false
  /** The `claude` this session runs, named in failures the user must fix. */
  readonly executable: string | undefined
  private readonly waiting = new Map<string, (result: CallToolResult) => void>()
  private readonly ready = new Map<string, CallToolResult>()
  private cancelIdle: (() => void) | undefined
  private cancelHeld: (() => void) | undefined
  /** Results given to this turn that Claude Code has not asked for yet. */
  private readonly unclaimed = new Set<string>()
  private cancelUnclaimed: (() => void) | undefined

  constructor(
    readonly key: string,
    readonly signature: string,
    tools: Tool[],
    toolLabels: ClaudeCodeToolLabels,
    /** The Claude Code built-in tools this process runs with; it answers their calls itself. */
    private readonly builtinTools: ReadonlySet<string>,
    options: Options,
    runQuery: QueryFn,
    private readonly onSession: (bridge: Bridge) => void,
    private readonly schedule: Schedule = scheduleTimeout
  ) {
    this.executable = options.pathToClaudeCodeExecutable
    this.query = runQuery({
      prompt: this.input,
      options: { ...options, mcpServers: { [TOOL_SERVER]: this.toolServer(tools, toolLabels) } },
    })
    void this.pump()
  }

  private toolServer(tools: Tool[], toolLabels: ClaudeCodeToolLabels) {
    const server = new McpServer({ name: TOOL_SERVER, version: '1.0.0' }, { capabilities: { tools: {} } })
    // Registered as raw protocol handlers: the tools' parameters are already JSON Schema, which the
    // Zod-only registerTool path would degrade. pi validates and runs the calls itself.
    // Ficus's labels decide what Claude Code's tool search may hold back: direct tools are marked
    // always-load, so they are declared at full schema from the first turn.
    server.server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: objectSchema(tool.parameters),
        _meta: claudeCodeToolMeta(tool.name, toolLabels),
      })),
    }))
    server.server.setRequestHandler(CallToolRequestSchema, (request) => {
      const toolUseId = request.params._meta?.[TOOL_USE_ID_META]
      if (typeof toolUseId !== 'string') throw new Error(`${request.params.name}: missing tool_use id`)
      const ready = this.ready.get(toolUseId)
      if (ready) {
        this.ready.delete(toolUseId)
        this.unclaimed.delete(toolUseId)
        this.watchUnclaimed()
        return ready
      }
      return new Promise<CallToolResult>((resolve) => this.waiting.set(toolUseId, resolve))
    })
    return { type: 'sdk' as const, name: TOOL_SERVER, instance: server }
  }

  /** Hand pi's tool results to the MCP calls Claude Code is waiting on (or will make). */
  deliver(result: ToolResultMessage) {
    const payload = mcpToolResult(result)
    const waiting = this.waiting.get(result.toolCallId)
    if (waiting) {
      this.waiting.delete(result.toolCallId)
      waiting(payload)
    } else {
      this.ready.set(result.toolCallId, payload)
      this.unclaimed.add(result.toolCallId)
      this.watchUnclaimed()
    }
  }

  send(content: Parameters<typeof claudeUserMessage>[0]) {
    this.clearIdle()
    this.input.push(claudeUserMessage(content))
  }

  begin(turn: TurnTranslator) {
    this.clearIdle()
    turn.internalTools = this.builtinTools
    this.unclaimed.clear()
    this.turn = turn
  }

  /** Stop the current Claude Code turn; its `result` still follows and belongs to that turn. */
  abortTurn(turn: TurnTranslator) {
    if (turn.done) return
    turn.fail('aborted', 'Aborted')
    if (this.turn === turn) this.turn = undefined
    this.pendingResults++
    this.interrupt()
    // pi keeps the aborted message in its history, and Claude Code keeps the interrupted turn.
    this.anchor = { responseId: (turn.message.responseId ??= `cc-${randomUUID()}`), consumedAfter: 0, head: this.head }
    this.onSession(this)
  }

  interrupt() {
    void this.query.interrupt().catch(() => {})
    for (const resolve of this.waiting.values())
      resolve({ content: [{ type: 'text', text: 'Interrupted' }], isError: true })
    this.waiting.clear()
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.clearIdle()
    this.clearHeld()
    this.clearUnclaimed()
    this.turn?.fail('error', CLAUDE_CODE_SESSION_CLOSED)
    this.interrupt()
    this.input.close()
    try {
      this.query.close()
    } catch {
      // Already exited.
    }
  }

  private clearIdle() {
    this.cancelIdle?.()
    this.cancelIdle = undefined
  }

  private clearHeld() {
    this.cancelHeld?.()
    this.cancelHeld = undefined
  }

  /** While a turn is held on an empty reply, end it if Claude Code then stays silent. Restarted by every message. */
  private watchHeld() {
    this.clearHeld()
    const turn = this.turn
    if (!turn?.held || turn.done) return
    this.cancelHeld = this.schedule(() => {
      this.cancelHeld = undefined
      if (this.turn !== turn || !turn.held) return
      log.warn(`Claude Code session ${this.key} went silent after an empty reply; closing it`)
      turn.finishHeld()
      // Closed, so a late response cannot run without pi; the next turn is seeded again.
      this.turn = undefined
      this.desynced = true
      this.close()
    }, HELD_SILENCE_MS)
  }

  private clearUnclaimed() {
    this.cancelUnclaimed?.()
    this.cancelUnclaimed = undefined
  }

  /**
   * End a turn whose tool results Claude Code never asks for. The turn fails as a lost connection, so
   * pi asks again, and the fresh session is seeded with the results. No tool runs again.
   */
  private watchUnclaimed() {
    this.clearUnclaimed()
    if (this.unclaimed.size === 0 || !this.busy() || this.closed) return
    this.cancelUnclaimed = this.schedule(() => {
      this.cancelUnclaimed = undefined
      if (this.unclaimed.size === 0 || !this.busy()) return
      log.warn(`Claude Code session ${this.key} did not ask for ${this.unclaimed.size} tool result(s); closing it`)
      this.desynced = true
      this.close()
    }, UNCLAIMED_RESULT_MS)
  }

  /**
   * Close the process once it has sat idle. Never under a live turn: a previous turn's `result`
   * can arrive after pi has started the next one, and closing then would fail that turn.
   */
  private scheduleIdleClose() {
    this.clearIdle()
    if (this.busy()) return
    this.cancelIdle = this.schedule(() => {
      this.cancelIdle = undefined
      if (this.busy() || this.closed) return
      this.closedIdle = true
      this.close()
    }, IDLE_CLOSE_MS)
  }

  /** A turn is in flight: pi's loop starts no other, so any other call for this session is a side request. */
  busy(): boolean {
    return this.turn !== undefined && !this.turn.done
  }

  private async pump() {
    try {
      for await (const message of this.query) {
        this.handle(message)
        this.watchHeld()
        this.watchUnclaimed()
      }
      this.turn?.fail('error', CLAUDE_CODE_EXITED)
    } catch (error) {
      log.warn(`Claude Code session ${this.key} failed`, error)
      this.turn?.fail('error', `Claude Code failed: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      this.closed = true
      this.clearIdle()
      this.clearHeld()
      this.clearUnclaimed()
      this.input.close()
    }
  }

  private handle(message: SDKMessage) {
    if ('session_id' in message && typeof message.session_id === 'string' && message.session_id) {
      if (this.claudeSessionId !== message.session_id) {
        this.claudeSessionId = message.session_id
        this.onSession(this)
      }
    }
    if (message.type === 'stream_event') {
      if (message.parent_tool_use_id) return
      const turn = this.turn
      if (!turn || turn.done) {
        // Claude Code moved on without pi (for example it answered a tool call pi was shown
        // itself): the two histories no longer match. Its own tool search keeps the turn open
        // instead (see TurnTranslator), so it never lands here.
        this.desynced = true
        return
      }
      // The model is answering, so Claude Code has every result it is going to ask for.
      this.unclaimed.clear()
      const stop = turn.handle(message.event as StreamEvent)
      if (stop) this.completed(turn)
      return
    }
    // The `result` of a turn pi has already moved on from says nothing about the one in flight.
    const refusal = message.type === 'result' && this.pendingResults > 0 ? undefined : claudeCodeRefusal(message)
    if (refusal && this.turn && !this.turn.done) {
      const turn = this.turn
      turn.refuse(refusal.explanation)
      this.completed(turn)
      return
    }
    if (message.type === 'assistant' && !message.parent_tool_use_id && message.error && this.turn && !this.turn.done) {
      // An API error (rate limit, billing, auth) arrives as a synthetic assistant message.
      const text = message.message.content
        .map((part: any) => (part.type === 'text' ? part.text : ''))
        .join('')
        .trim()
      const turn = this.turn
      if (turn.held && message.error === 'max_output_tokens') {
        // Claude Code gave up asking after replies cut off before any text: still an empty reply.
        turn.finishHeld()
        this.completed(turn)
        return
      }
      turn.fail(
        'error',
        describeClaudeCodeFailure(text || `Claude Code error: ${message.error}`, message.error, this.executable)
      )
      this.completed(turn)
      return
    }
    if (message.type === 'result') {
      if (this.pendingResults > 0) {
        this.pendingResults--
        this.scheduleIdleClose()
        return
      }
      const turn = this.turn
      if (turn?.paused && message.subtype === 'success' && !message.is_error) {
        turn.paused = false
        this.send(CONTINUE_PAUSED)
        return
      }
      if (turn?.held && message.subtype === 'success' && !message.is_error) {
        turn.finishHeld()
        this.completed(turn, true)
      } else if (turn && !turn.done) {
        const aborted = message.subtype !== 'success' && message.terminal_reason?.startsWith('aborted')
        const detail =
          message.subtype === 'success'
            ? message.result
            : (message.errors?.join('\n') ?? `Claude Code stopped: ${message.subtype}`)
        turn.fail(
          aborted ? 'aborted' : 'error',
          describeClaudeCodeFailure(
            detail || 'Claude Code ended the turn without a response',
            undefined,
            this.executable
          )
        )
        this.completed(turn, true)
      }
      this.scheduleIdleClose()
    }
  }

  /** `resultArrived`: the turn ended on Claude Code's `result`, so no other one follows for it. */
  private completed(turn: TurnTranslator, resultArrived = false) {
    if (isSafetyStop(turn.message.errorMessage)) {
      // Nothing may follow a refusal in this process: a Claude Code that would ask again is stopped,
      // and the next turn is seeded from pi's conversation without the refused reply.
      this.turn = undefined
      this.desynced = true
      this.close()
      return
    }
    // A tool call leaves Claude Code's turn running; anything else ends it, and its result follows.
    if (turn.message.stopReason !== 'toolUse' && !resultArrived) this.pendingResults++
    this.anchor = {
      responseId: turn.message.responseId ?? (turn.message.responseId = `cc-${randomUUID()}`),
      consumedAfter: 0,
      head: this.head,
    }
    this.turn = undefined
    this.onSession(this)
  }
}

/** Claude Code's input schema must be an object schema; pi tools always declare one. */
function objectSchema(schema: unknown): Record<string, unknown> {
  const value = JSON.parse(JSON.stringify(schema ?? {})) as Record<string, unknown>
  return value.type === 'object' ? value : { type: 'object', properties: {} }
}

const EFFORT: Record<string, Options['effort']> = {
  minimal: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
}

export interface ClaudeCodeBridgeDeps {
  query?: QueryFn
  executable?: () => string | undefined
  stateDir?: () => string
  /** Schedules idle closes; tests pass their own clock. */
  schedule?: Schedule
  /** The clock resume points are dated by. */
  now?: () => number
}

/** The pi stream function for the `claude-code` provider. */
export function createClaudeCodeStream(deps: ClaudeCodeBridgeDeps = {}) {
  const runQuery = deps.query ?? (sdkQuery as unknown as QueryFn)
  const executable = deps.executable ?? (() => claudeCodeExecutable())
  const stateDir = deps.stateDir ?? (() => join(getHomeDir(), 'claude-code'))
  const bridges = new Map<string, Bridge>()
  const resumable = new ResumeStore(stateDir, deps.now)

  return function streamClaudeCode(
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions
  ): AssistantMessageEventStream {
    const stream = createAssistantMessageEventStream()
    const turn = new TurnTranslator(stream, model)
    try {
      const claude = executable()
      if (!claude) {
        turn.fail('error', 'Claude Code is not installed')
        return stream
      }
      // pi asks for no prompt caching only on its summary calls (compaction and branch summaries),
      // and gives each its own routing session id, a fresh uuid unless the caller passed one. A
      // one-off call gets its own key whatever that id is, so it can never touch an agent's session.
      const oneOff = !options?.sessionId || options.cacheRetention === 'none'
      const key = oneOff ? `${ONE_OFF_PREFIX}${randomUUID()}` : options!.sessionId!
      // Nothing can continue a one-off session (a compaction summary): its key is never reused, so
      // close its process and forget it once its single turn settles, however it ends.
      if (oneOff) void stream.result().then(() => forget(key))
      const conversation = context.messages.filter((message) => message.role !== 'system') as Message[]
      const tools = getCurrentTools(context.messages)
      // Hashed with the tool-name note: the prompt Claude Code actually runs with.
      const systemPrompt = claudeSystemPrompt(
        getCurrentSystemPrompt(context.messages),
        tools.map((tool) => tool.name)
      )
      const effort = options?.reasoning ? EFFORT[options.reasoning] : undefined
      // Fixed when the session starts, so the signature (and the Claude Code process) only changes
      // when the prompt, model or pi's tool set does.
      const toolLabels = claudeCodeToolLabels(options?.sessionId)
      // Claude Code's tool search is the only built-in tool, and only when the plan holds tools
      // back: without it Claude Code has nothing to search with and declares every tool up front.
      const builtinTools = toolLabels.enableToolSearch === 'true' ? [CLAUDE_CODE_TOOL_SEARCH] : []
      const signature = hash({
        builtinTools,
        model: model.id,
        effort,
        systemPrompt,
        tools: tools.map(toolSignature),
        deferred: tools.filter((tool) => toolLabels.deferred.has(tool.name)).map((tool) => tool.name),
        toolSearch: toolLabels.enableToolSearch,
      })

      let bridge = bridges.get(key)
      // A side request must never touch the live session. Taken as a turn the session could not
      // continue, it closed the session and failed the turn in flight (pi's cache warm, ~270s into a
      // long thinking turn). pi's cache warmer caps its replay at one token, which pi's agent loop
      // never does; and while a turn is in flight pi's loop is waiting on it, so any other call is
      // a side request too.
      if (options?.maxTokens === 1 || (bridge && !bridge.closed && bridge.busy())) {
        turn.fail('error', CLAUDE_CODE_SIDE_REQUEST)
        return stream
      }
      if (bridge?.closed && bridge.closedIdle && !bridge.desynced) {
        // Closed for sitting idle: Claude Code's session still ends at this bridge's last response.
        // The fresh process below resumes it when pi's conversation continues it (the same check as
        // a worker restart) and seeds a new session when it does not (a compaction, an edit).
        if (bridge.claudeSessionId && bridge.anchor)
          resumable.set(key, { claudeSessionId: bridge.claudeSessionId, anchor: bridge.anchor })
        bridges.delete(key)
        bridge = undefined
      }
      // A process that exited or was closed under a turn may hold half of that turn: seeded again.
      const tail = bridge && !bridge.closed && !bridge.desynced ? continuation(bridge.anchor, conversation) : undefined
      // A changed prompt, model, or tool set needs a new Claude Code process, resumed from this one.
      // Mid tool call the running process keeps going; the change applies from the next user turn.
      const changed = bridge?.signature !== signature && tail?.every((message) => message.role === 'user')
      if (bridge && (!tail || changed)) {
        // The live session cannot take this turn as is; carry its resume point over when it can.
        if (tail && bridge.claudeSessionId && bridge.anchor && !bridge.desynced)
          resumable.set(key, { claudeSessionId: bridge.claudeSessionId, anchor: bridge.anchor })
        else if (!tail) resumable.delete(key)
        bridge.close()
        bridges.delete(key)
        bridge = undefined
      }

      const baseOptions: Options = {
        model: model.id,
        ...(effort ? { effort, thinking: { type: 'adaptive', display: 'summarized' } } : {}),
        pathToClaudeCodeExecutable: claude,
        cwd: workDir(stateDir()),
        env: claudeChildEnv(process.env, {
          CLAUDE_AGENT_SDK_CLIENT_APP: 'ficus',
          // Ficus compacts the conversation itself; Claude Code compacting too would desync them.
          DISABLE_AUTO_COMPACT: '1',
          ENABLE_CLAUDEAI_MCP_SERVERS: '0',
          MCP_TOOL_TIMEOUT: MCP_TOOL_TIMEOUT_MS,
          // On only when the session's plan holds tools back; otherwise every tool is declared.
          ENABLE_TOOL_SEARCH: toolLabels.enableToolSearch,
          // Once a tool named here has succeeded, Claude Code does not ask for a visible reply in the
          // rest of that user turn, even after a later call fails: an agent may end silently once it
          // has acted, and Ficus decides whether it carries on.
          // Undocumented; a Claude Code that ignores it asks again, and the turn is held open for that.
          CLAUDE_CODE_TERMINAL_MCP_TOOLS: tools.map((tool) => `${CLAUDE_TOOL_PREFIX}${tool.name}`).join(','),
        }),
        systemPrompt,
        // No Claude Code built-in tools but its tool search, when offered. Those and the agent's own
        // tools are pre-approved by name; anything else is refused without prompting. Ficus applies
        // its own policy when it runs each agent tool call.
        tools: builtinTools,
        allowedTools: [...builtinTools, ...tools.map((tool) => `${CLAUDE_TOOL_PREFIX}${tool.name}`)],
        permissionMode: 'dontAsk',
        settingSources: [],
        strictMcpConfig: true,
        includePartialMessages: true,
        persistSession: true,
      }
      const onSession = (live: Bridge) => {
        if (live.claudeSessionId && live.anchor && !oneOff)
          resumable.set(live.key, { claudeSessionId: live.claudeSessionId, anchor: live.anchor })
      }

      if (!bridge) {
        const saved = resumable.get(key)
        const savedTail = saved ? continuation(saved.anchor, conversation) : undefined
        // Resuming is only sound when everything new is a user message: a pending tool result means
        // the old process died mid-call, and Claude Code's transcript has no answer for it.
        const canResume = saved && savedTail && savedTail.every((message) => message.role === 'user')
        bridge = new Bridge(
          key,
          signature,
          tools,
          toolLabels,
          new Set(builtinTools),
          canResume ? { ...baseOptions, resume: saved!.claudeSessionId } : baseOptions,
          runQuery,
          onSession,
          deps.schedule
        )
        bridges.set(key, bridge)
        bridge.head = headOf(conversation)
        bridge.begin(turn)
        if (canResume) {
          bridge.anchor = { ...saved!.anchor, consumedAfter: saved!.anchor.consumedAfter + savedTail!.length }
          for (const message of savedTail!) bridge.send((message as Extract<Message, { role: 'user' }>).content)
        } else seed(bridge, conversation)
      } else {
        bridge.head = headOf(conversation)
        bridge.begin(turn)
        bridge.anchor!.consumedAfter += tail!.length
        for (const message of tail!) if (message.role === 'toolResult') bridge.deliver(message)
        for (const message of tail!) if (message.role === 'user') bridge.send(message.content)
      }

      const live = bridge
      options?.signal?.addEventListener('abort', () => live.abortTurn(turn), { once: true })
    } catch (error) {
      turn.fail('error', error instanceof Error ? error.message : String(error))
    }
    return stream
  }

  function forget(key: string) {
    bridges.get(key)?.close()
    bridges.delete(key)
    resumable.delete(key)
  }
}

/** Starts a fresh Claude Code session from pi's conversation. */
function seed(bridge: Bridge, conversation: Message[]) {
  const last = conversation.at(-1)
  if (conversation.length === 1 && last?.role === 'user') {
    bridge.send(last.content)
    return
  }
  const history = last?.role === 'user' ? conversation.slice(0, -1) : conversation
  const prompt = renderHistoryPrompt(history)
  if (last?.role === 'user') {
    const latest = typeof last.content === 'string' ? [{ type: 'text' as const, text: last.content }] : last.content
    bridge.send([{ type: 'text', text: prompt }, ...latest])
  } else bridge.send(prompt)
}

/**
 * The pi messages after the bridge's last response that Claude Code has not been given, or
 * undefined when pi's conversation is not a continuation of what Claude Code holds.
 */
function continuation(anchor: Anchor | undefined, conversation: Message[]): Message[] | undefined {
  if (!anchor) return undefined
  let index = -1
  for (let i = conversation.length - 1; i >= 0; i--) {
    if (conversation[i]!.role === 'assistant') {
      index = i
      break
    }
  }
  if (index < 0) return undefined
  const assistant = conversation[index] as Extract<Message, { role: 'assistant' }>
  if (assistant.responseId !== anchor.responseId) return undefined
  // A compaction keeps the latest assistant message but replaces the history before it: Claude
  // Code's transcript is still the uncompacted one, so it must be seeded from pi's again.
  if (anchor.head !== headOf(conversation)) return undefined
  const tail = conversation.slice(index + 1 + anchor.consumedAfter)
  if (!tail.length || tail.some((message) => message.role !== 'user' && message.role !== 'toolResult')) return undefined
  return tail
}

function toolSignature(tool: Tool) {
  return { name: tool.name, description: tool.description, parameters: tool.parameters }
}

function hash(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function workDir(stateDir: string) {
  // An empty working directory: Claude Code's own tools are off (tool search reads no files), and
  // no project CLAUDE.md or settings should leak into an agent's session. All Ficus sessions group under this one project.
  const dir = join(stateDir, 'workdir')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

/** Where each pi session's Claude Code session can resume from, across worker restarts. */
class ResumeStore {
  private entries: Record<string, SavedResumable> | undefined
  constructor(
    private readonly stateDir: () => string,
    private readonly now: () => number = Date.now
  ) {}

  private file() {
    return join(this.stateDir(), 'sessions.json')
  }

  private load(): Record<string, SavedResumable> {
    if (this.entries) return this.entries
    try {
      this.entries = JSON.parse(readFileSync(this.file(), 'utf8')) as Record<string, SavedResumable>
    } catch {
      this.entries = {}
    }
    // Earlier versions saved every summary's one-off session too, under a fresh uuid that looks
    // like a pi session id, and saved no time. An undated entry is dated now, so it gets the full
    // grace period: a live agent session saves it again on its next turn, a summary's never does.
    const now = this.now()
    let changed = false
    for (const [key, entry] of Object.entries(this.entries!)) {
      if (entry.savedAt === undefined) {
        entry.savedAt = now
        changed = true
      } else if (now - entry.savedAt > RESUME_TTL_MS) {
        delete this.entries![key]
        changed = true
      }
    }
    if (changed) this.save()
    return this.entries!
  }

  get(key: string) {
    return this.load()[key]
  }

  set(key: string, value: Resumable) {
    this.load()[key] = { ...value, savedAt: this.now() }
    this.save()
  }

  delete(key: string) {
    if (!(key in this.load())) return
    delete this.load()[key]
    this.save()
  }

  private save() {
    try {
      mkdirSync(this.stateDir(), { recursive: true })
      writeFileSync(this.file(), JSON.stringify(this.entries), { mode: 0o600 })
    } catch (error) {
      log.warn('Could not save Claude Code resume points', error)
    }
  }
}
