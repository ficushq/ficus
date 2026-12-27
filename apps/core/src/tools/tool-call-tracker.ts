/**
 * What one run's tool calls are doing, from the model's message until the model has their results.
 *
 * A tool ends by itself (`tool-deadline.ts`), but its result still passes several steps before the
 * next model request: pi's event listeners and `tool_result` hooks, the saves of all results of the
 * message together, steering, compaction, context hooks. None of them has a deadline of its own. When
 * one never answers, no tool is running and the model has been asked nothing, so the run would stay
 * active for good. {@link ToolCallTracker} notices exactly that state and reports it once.
 *
 * It never judges a running tool or a model that is thinking: while a tool runs, during a compaction,
 * and from the moment a request that carries the results goes out, nothing is being watched.
 *
 * The squad stall check asks it what the run is doing right now ({@link RunActivity}).
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { AgentSession, AgentSessionEvent, SessionManager, ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { ToolResultMessage } from '@earendil-works/pi-ai'
import { scheduleTimeout, type Schedule } from '../lib/infra/deadline'
import { createLogger } from '../lib/infra/logger'

const log = createLogger('tool-call-tracker')

/** How long finished tool calls may wait, with nothing else happening, before their results count as lost. */
export const LOST_RESULTS_SILENCE_MS = 3 * 60_000
/** A person who aborts the tool gets there sooner: normal handling after a tool takes well under this. */
export const LOST_RESULTS_ON_ABORT_MS = 30_000
/** How long an aborted tool may take to stop and report before the call is ended without it. */
export const TOOL_ABORT_SETTLE_MS = 45_000

type ToolResult = Awaited<ReturnType<ToolDefinition['execute']>>

/** A result a tool returned, as the session file stores it. */
export interface ReturnedToolCall {
  toolCallId: string
  toolName: string
  content: ToolResult['content']
  details: ToolResultMessage['details']
  isError: boolean
}

export type ToolAbortOutcome =
  /** These calls were told to stop; each still gets a result. */
  | { code: 'aborting'; tools: string[] }
  /** No tool was running and the results were stuck: the run is being continued with them. */
  | { code: 'results_lost' }
  | { code: 'no_tool_running' }

/** What a run is doing, as the worker that runs it sees it. */
export interface RunActivity {
  /** When the model last sent something, or a tool call last began or returned. */
  lastActivityAt: Date
  /** The tool calls that have not returned, by ID. */
  runningCalls: ReadonlyMap<string, RunningCallState>
}

export interface RunningCallState {
  startedAt: Date
  /**
   * Since when no box answers for the call's command: its connection was lost, it was given up or has
   * ended, or the box never sent a byte. Absent while the box answers, and for a call without one.
   */
  noAnswerSince?: Date
}

interface RunningCall {
  toolName: string
  startedAt: number
  noAnswerSince?: () => number | undefined
  abort(): void
}

const currentCall = new AsyncLocalStorage<RunningCall>()

/** The tool call that runs now waits for a command in a box; `noAnswerSince` tells since when none answers. */
export function followCommand(noAnswerSince: () => number | undefined): void {
  const call = currentCall.getStore()
  if (call) call.noAnswerSince = noAnswerSince
}

export class ToolCallTracker {
  /** Calls of the last assistant message whose results the model has not been sent: ID to tool name. */
  private batch: Map<string, string> | undefined
  private readonly running = new Map<string, RunningCall>()
  private readonly returned = new Map<string, ReturnedToolCall>()
  /** Calls whose result is in the session file. */
  private readonly saved = new Set<string>()
  private compacting = false
  /** The session was given up: its results were lost, or it did not answer to a stop. */
  private lost = false
  private lastActivityAt: number
  /** Unlike `lastActivityAt`, moved only by the model and by calls that begin or return, not by a tool's output. */
  private lastProgressAt: number
  private cancelTimer = () => {}

  constructor(
    private readonly onLost: () => void,
    private readonly schedule: Schedule = scheduleTimeout,
    private readonly now: () => number = () => Date.now()
  ) {
    this.lastActivityAt = this.lastProgressAt = now()
  }

  activity(): RunActivity {
    return {
      lastActivityAt: new Date(this.lastProgressAt),
      runningCalls: new Map(
        [...this.running].map(([toolCallId, call]) => {
          const noAnswerSince = call.noAnswerSince?.()
          return [
            toolCallId,
            {
              startedAt: new Date(call.startedAt),
              ...(noAnswerSince === undefined ? {} : { noAnswerSince: new Date(noAnswerSince) }),
            },
          ]
        })
      ),
    }
  }

  /** True once the results were reported lost: nothing of this run may reach a model or the session file. */
  get resultsLost(): boolean {
    return this.lost
  }

  /** Follow the calls of `tool`. Must be the outermost wrapper, so a returned result is the final one. */
  wrap<T extends ToolDefinition>(tool: T): T {
    const execute = tool.execute.bind(tool) as (...args: unknown[]) => Promise<ToolResult>
    return {
      ...tool,
      execute: async (...args: unknown[]) => {
        const toolCallId = args[0] as string
        const caller = args[2]
        const controller = new AbortController()
        const unanswered = Promise.withResolvers<never>()
        let cancelAbortTimer = () => {}
        const call: RunningCall = {
          toolName: tool.name,
          startedAt: this.now(),
          abort: () => {
            if (controller.signal.aborted) return
            controller.abort(new Error('Command aborted'))
            cancelAbortTimer = this.schedule(
              () =>
                unanswered.reject(
                  new Error(
                    `The ${tool.name} call was aborted, but it did not confirm that it stopped. Its outcome is unknown: check the current state before repeating it.`
                  )
                ),
              TOOL_ABORT_SETTLE_MS
            )
          },
        }
        args[2] = caller instanceof AbortSignal ? AbortSignal.any([caller, controller.signal]) : controller.signal
        this.running.set(toolCallId, call)
        this.lastProgressAt = call.startedAt
        this.active()
        const finished = (content: ToolResult['content'], details: ReturnedToolCall['details'], isError: boolean) =>
          this.returned.set(toolCallId, { toolCallId, toolName: tool.name, content, details, isError })
        try {
          const result = await Promise.race([currentCall.run(call, () => execute(...args)), unanswered.promise])
          finished(
            result?.content ?? [],
            result?.details as ReturnedToolCall['details'],
            (result as { isError?: boolean } | undefined)?.isError === true
          )
          return result
        } catch (error) {
          finished([{ type: 'text', text: error instanceof Error ? error.message : String(error) }], {}, true)
          throw error
        } finally {
          cancelAbortTimer()
          this.running.delete(toolCallId)
          this.lastProgressAt = this.now()
          this.active()
        }
      },
    } as unknown as T
  }

  observe(event: AgentSessionEvent): void {
    // Text, thinking and the arguments of a tool call all arrive as updates. A failed request sends none,
    // so retries alone never look like progress.
    if (event.type === 'message_update') this.lastProgressAt = this.now()
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      const calls = event.message.content.flatMap((part) => (part.type === 'toolCall' ? [part] : []))
      const { stopReason } = event.message
      this.batch =
        calls.length > 0 && stopReason !== 'error' && stopReason !== 'aborted'
          ? new Map(calls.map((call) => [call.id, call.name]))
          : undefined
      this.returned.clear()
      this.saved.clear()
    } else if (event.type === 'session_message_persisted' && event.message.role === 'toolResult') {
      this.saved.add(event.message.toolCallId)
    } else if (event.type === 'compaction_start') this.compacting = true
    else if (event.type === 'compaction_end') this.compacting = false
    else if (event.type === 'agent_end' || event.type === 'agent_settled') this.batch = undefined
    this.active()
  }

  /**
   * A model request goes out. Only one that carries this batch's results ends the wait for them: cache
   * warming and background compaction use the same stream function while tools still run.
   */
  requested(messages: readonly { role: string; toolCallId?: string }[]): void {
    if (this.lost) throw new Error('This run was already continued without its lost tool results')
    if (!this.batch || !messages.some((m) => m.role === 'toolResult' && this.batch!.has(m.toolCallId!))) return
    this.batch = undefined
    this.active()
  }

  /** Results the tools returned that never reached the session file, in the order of the calls. */
  unsavedResults(): ReturnedToolCall[] {
    return [...(this.batch?.keys() ?? [])].flatMap((id) => {
      const result = this.returned.get(id)
      return result && !this.saved.has(id) ? [result] : []
    })
  }

  /** Stop the running tools, or say truthfully that there are none. */
  abortRunning(): ToolAbortOutcome {
    if (this.running.size > 0) {
      const calls = [...this.running.values()]
      for (const call of calls) call.abort()
      return { code: 'aborting', tools: calls.map((call) => call.toolName) }
    }
    if (this.lost) return { code: 'results_lost' }
    if (this.waiting() && this.now() - this.lastActivityAt >= LOST_RESULTS_ON_ABORT_MS) {
      this.reportLost()
      return { code: 'results_lost' }
    }
    return { code: 'no_tool_running' }
  }

  /** The session is given up for another reason. What its tools returned stays available. */
  giveUp(): void {
    this.lost = true
    this.cancelTimer()
  }

  /** The run ended or moved on by another way: watch nothing more. */
  stop(): void {
    if (!this.lost) this.batch = undefined
    this.cancelTimer()
  }

  private waiting(): boolean {
    return this.batch !== undefined && this.running.size === 0 && !this.compacting && !this.lost
  }

  private active(): void {
    this.lastActivityAt = this.now()
    this.cancelTimer()
    this.cancelTimer = this.waiting() ? this.schedule(() => this.reportLost(), LOST_RESULTS_SILENCE_MS) : () => {}
  }

  private reportLost(): void {
    if (!this.waiting()) return
    this.lost = true
    this.cancelTimer()
    this.onLost()
  }
}

/** Tell the tracker about every model request, so it knows when the model has the tools' results. */
export function trackModelRequests(session: Pick<AgentSession, 'agent'>, toolCalls: ToolCallTracker): void {
  const stream = session.agent.streamFunction
  session.agent.streamFunction = (model, context, options) => {
    toolCalls.requested(context.messages)
    return stream(model, context, options)
  }
}

/**
 * Put results that pi never stored into the session file, then close it to this session: it may still
 * come back to life while the continued run writes to the same file.
 */
export function saveReturnedToolCalls(manager: SessionManager, results: readonly ReturnedToolCall[]): void {
  try {
    for (const { toolCallId, toolName, content, details, isError } of results) {
      manager.appendMessage({
        role: 'toolResult',
        toolCallId,
        toolName,
        // Images were not yet fitted to the model's limits, which is one of the steps after the tool.
        content: content.map((part) =>
          part.type === 'image' ? { type: 'text', text: '[Image not kept. Read it again if you need it.]' } : part
        ),
        details,
        isError,
        timestamp: Date.now(),
      })
    }
  } finally {
    // pi has no public way to close a session file; every append goes through this one method.
    const internals = manager as unknown as { _appendEntry?: () => void }
    if (typeof internals._appendEntry !== 'function')
      log.error('pi no longer appends through _appendEntry, so a session that was given up can still write its file')
    internals._appendEntry = () => {
      throw new Error('This session was given up; the run continues in a new one')
    }
  }
}
