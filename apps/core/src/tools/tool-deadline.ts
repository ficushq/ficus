/**
 * The last deadline of a sandbox tool call.
 *
 * The box enforces a command's own time limit, and Core ends a command whose box says nothing
 * (`createHttpBashOperations`). Around that sit steps that wait for the database or for a recovering
 * connection: recovery accounting, outage mapping, redaction audit, the firewall. Any of them could
 * lose its answer and leave the agent waiting for good. This wrapper is the outermost one, so the
 * agent always gets a result: the tool's own limit plus {@link TOOL_DEADLINE_MARGIN_MS}, counted from
 * the moment the tool itself starts, so waiting for the checks before it costs the command nothing.
 *
 * It never runs the call again. The result says that the outcome is unknown and what to check.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { normalizeBashTimeoutSeconds } from '../lib/bash-contract'
import { scheduleTimeout, type Schedule } from '../lib/infra/deadline'
import { createLogger } from '../lib/infra/logger'
import { toolReplay } from './metadata'

const log = createLogger('tool-deadline')

/**
 * Time on top of a tool's own limit, counted from the start of the tool. Longer than every bounded
 * step after that together (the box's reply margin, cleanup, the outage check, accounting), so those
 * report first and this one only fires when a step has no answer and no deadline.
 */
export const TOOL_DEADLINE_MARGIN_MS = 3 * 60_000

/** File tools take no timeout. Their requests are bounded (30s, three attempts); this bounds the whole call. */
export const FILE_TOOL_LIMIT_MS = 2 * 60_000

/** How long the call may take by its own rules, or undefined for a tool without a known limit. */
export function toolTimeLimitMs(toolName: string, params: unknown): number | undefined {
  if (toolName === 'bash' || toolName === 'squad_bash') {
    const timeout = (params as { timeout?: unknown } | null | undefined)?.timeout
    // A model may send the number as text. Pi converts it before the tool runs, but the saved call
    // that the stall check reads keeps what the model sent.
    const seconds = typeof timeout === 'string' && timeout.trim() ? Number(timeout) : timeout
    return normalizeBashTimeoutSeconds(typeof seconds === 'number' ? seconds : undefined) * 1000
  }
  if (toolName === 'read' || toolName === 'write' || toolName === 'edit') return FILE_TOOL_LIMIT_MS
  return undefined
}

/** The result of a call that had no answer in time; also the abort reason its unfinished steps see. */
export class ToolDeadlineError extends Error {
  readonly code = 'TOOL_DEADLINE'
  constructor(readonly toolName: string) {
    super(deadlineResultText(toolName))
    this.name = 'ToolDeadlineError'
  }
}

function deadlineResultText(toolName: string): string {
  const lead = `The ${toolName} call returned no result within its time limit, so Ficus stopped waiting for it. Its outcome is unknown.`
  const replay = toolReplay(toolName)
  if (replay === 'safe') return `${lead} ${toolName} only reads, so it is safe to run again.`
  if (toolName === 'bash' || toolName === 'squad_bash')
    return (
      `${lead} The command may have completed, may have partly run, or may still be running. Ficus did not and will not ` +
      'run it again. Check with `ps` and the state it affects (files, commits, pushes, services) before repeating anything, ' +
      'and never repeat an external side effect whose outcome is unknown.'
    )
  return `${lead} The file may or may not have been changed. Read it before repeating the call.`
}

const runningCall = new AsyncLocalStorage<{ started(): void }>()

/** The checks before a tool are done and it starts now: its full limit counts from here. */
export function toolStarted(): void {
  runningCall.getStore()?.started()
}

export function wrapToolsWithDeadline<T extends ToolDefinition>(
  tools: readonly T[],
  context: { agentId?: string } = {},
  schedule: Schedule = scheduleTimeout
): T[] {
  return tools.map((tool) => {
    if (toolTimeLimitMs(tool.name, undefined) === undefined) return tool
    const execute = tool.execute.bind(tool) as (...args: unknown[]) => Promise<unknown>
    return {
      ...tool,
      execute: async (...args: unknown[]) => {
        const [toolCallId, params, caller] = args
        const limitMs = toolTimeLimitMs(tool.name, params)! + TOOL_DEADLINE_MARGIN_MS
        const controller = new AbortController()
        const expired = Promise.withResolvers<never>()
        let ended = false
        const expire = () => {
          ended = true
          const error = new ToolDeadlineError(tool.name)
          log.error(
            `Tool call had no result within ${Math.round(limitMs / 1000)}s; ending it as unknown ` +
              JSON.stringify({ tool: tool.name, agentId: context.agentId ?? null, toolCallId })
          )
          expired.reject(error)
          controller.abort(error)
        }
        // Also armed before the start, for a tool whose checks never let it start.
        let cancel = schedule(expire, limitMs)
        let restarted = false
        const started = () => {
          if (ended || restarted) return
          restarted = true
          cancel()
          cancel = schedule(expire, limitMs)
        }
        args[2] = caller instanceof AbortSignal ? AbortSignal.any([caller, controller.signal]) : controller.signal
        try {
          return await Promise.race([runningCall.run({ started }, () => execute(...args)), expired.promise])
        } finally {
          ended = true
          cancel()
        }
      },
    } as unknown as T
  })
}
