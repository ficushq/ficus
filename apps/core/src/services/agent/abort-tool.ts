import type { EventMap } from '@ficus/shared'
import type { Execution } from '../../entities/Execution'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { scheduleTimeout, type Schedule } from '../../lib/infra/deadline'

/** How long the API waits for the worker that runs the agent to say what it did. */
export const ABORT_TOOL_ACK_TIMEOUT_MS = 10_000

export interface AbortToolResult {
  /** True only when the abort changed something: a tool was told to stop, or a stuck run continues. */
  success: boolean
  code: EventMap['agent.tool-abort-answered']['code'] | 'not_confirmed'
  tools: string[]
  message: string
}

/** Abort the running tool calls of `execution` and report what really happened; undefined if it is not running. */
export async function abortTool(
  execution: Execution,
  schedule: Schedule = scheduleTimeout
): Promise<AbortToolResult | undefined> {
  const requestId = crypto.randomUUID()
  const answer = Promise.withResolvers<AbortToolResult>()
  const unsubscribe = eventEmitter.on('agent.tool-abort-answered', (data) => {
    if (data.requestId !== requestId || data.executionId !== execution.id) return
    answer.resolve(describe(execution.agentId, data.code, data.tools))
  })
  const cancel = schedule(
    () => answer.resolve(describe(execution.agentId, 'not_confirmed', [])),
    ABORT_TOOL_ACK_TIMEOUT_MS
  )
  try {
    const expiresAt = Date.now() + ABORT_TOOL_ACK_TIMEOUT_MS
    if (!(await execution.abortToolWithSignal({ requestId, expiresAt }))) return undefined
    return await answer.promise
  } finally {
    unsubscribe()
    cancel()
  }
}

function describe(agentId: string, code: AbortToolResult['code'], tools: string[]): AbortToolResult {
  const stop = `To end the whole turn, use: ficus agent stop ${agentId}`
  const message = {
    aborting: `Told ${tools.join(', ')} to stop. The agent gets the result of each call within a minute and carries on.`,
    results_lost:
      'No tool was running, but the results of the last calls had not reached the agent. Ficus continues the run with the results it kept.',
    no_tool_running: `No tool is running, so nothing was aborted. ${stop}`,
    not_confirmed: `The worker did not confirm the abort, so it may not have happened. ${stop}`,
  }[code]
  return { success: code === 'aborting' || code === 'results_lost', code, tools, message }
}
