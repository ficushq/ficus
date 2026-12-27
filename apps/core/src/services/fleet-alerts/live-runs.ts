/**
 * Which running executions are at work although they saved no step for a while.
 *
 * A saved step proves progress, but a command may print nothing for its whole hour and a model may think
 * for long, and neither saves anything meanwhile. One worker runs every execution and this check, so it
 * can ask the runs themselves (`listRunActivity`). A run that no session of the worker holds is not at
 * work, whatever its row says.
 */
import type { RunActivity } from '../../tools/tool-call-tracker'
import { TOOL_DEADLINE_MARGIN_MS } from '../../tools/tool-deadline'
import { unansweredCalls, type SavedStep, type StuckToolCall } from './overdue-tool-calls'
import { FOREGROUND_PROGRESS_WINDOW_MS } from './stalled-work'

/**
 * How long a call may go on after its box stopped answering. Core settles a lost command within this
 * time, and the run continues with the result, so a shorter silence is not worth a report.
 */
export const NO_ANSWER_GRACE_MS = TOOL_DEADLINE_MARGIN_MS

/** What each run of the worker is doing, by execution ID. */
export type LiveRuns = ReadonlyMap<string, RunActivity>

/**
 * A run is at work while its model sends something or a tool call began or returned within the foreground
 * window, or while a saved call without a result still runs within its own limit. The exception is a
 * command whose box no longer answers: `noAnswer` lists those calls.
 */
export function judgeLiveRuns(
  steps: readonly SavedStep[],
  runs: LiveRuns,
  now: Date
): { atWork: Set<string>; noAnswer: StuckToolCall[] } {
  const atWork = new Set<string>()
  const noAnswer: StuckToolCall[] = []
  const ageMs = (date: Date) => now.getTime() - date.getTime()
  for (const [executionId, run] of runs)
    if (ageMs(run.lastActivityAt) < FOREGROUND_PROGRESS_WINDOW_MS) atWork.add(executionId)
  for (const { executionId, agentId, squadId, status, since, content } of steps) {
    // A stop ends the tool within seconds, so the call's limit says nothing about a run that is stopping.
    if (atWork.has(executionId) || status !== 'running') continue
    const running = unansweredCalls(content).flatMap(({ toolCallId, toolName, overdueAfterMs }) => {
      const call = runs.get(executionId)?.runningCalls.get(toolCallId)
      if (!call || overdueAfterMs === undefined || ageMs(call.startedAt) > overdueAfterMs) return []
      return [{ toolCallId, toolName, lost: !!call.noAnswerSince && ageMs(call.noAnswerSince) > NO_ANSWER_GRACE_MS }]
    })
    if (running.some((call) => !call.lost)) atWork.add(executionId)
    else if (running[0]) {
      const { toolCallId, toolName } = running[0]
      noAnswer.push({ executionId, agentId, squadId, toolCallId, toolName, since, noAnswer: true })
    }
  }
  return { atWork, noAnswer }
}
