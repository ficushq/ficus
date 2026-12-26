import { endedQueuedForSlot } from '@ficus/shared'

type ShellResult = {
  content?: Array<{ type: string; text?: string }>
  structuredContent?: { output?: unknown; exit_code?: unknown }
  isError?: boolean
}

/**
 * A queued `ficus slot claim` exits nonzero so that the shell stops there, but nothing failed: the
 * agent waits for its turn. Its result is therefore not an error, which keeps it out of everything
 * that counts failed tool calls (recovery, the operations analyst, robot moods, the chat). The exit
 * code stays in the result. Any other result is returned as it is.
 */
export function settleQueuedSlotClaim<R>(params: unknown, result: R): R {
  const shell = result as ShellResult | undefined
  const exitCode = shell?.structuredContent?.exit_code
  const command = (params as { command?: unknown } | null | undefined)?.command
  if (!shell?.isError || typeof exitCode !== 'number' || typeof command !== 'string') return result
  const output =
    typeof shell.structuredContent?.output === 'string'
      ? shell.structuredContent.output
      : (shell.content ?? []).map((part) => part.text ?? '').join('\n')
  return endedQueuedForSlot(command, exitCode, output) ? { ...result, isError: false } : result
}
