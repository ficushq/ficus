import type { WorkStream } from './types'

/** Client display only. The old server's primary is not an execution or wake target. */
export function workStreamCurrentAgentIds(
  stream: Pick<WorkStream, 'routing' | 'assigneeAgentId'>,
  options: { actionableOnly?: boolean } = {}
): string[] {
  if (stream.routing === undefined) return stream.assigneeAgentId ? [stream.assigneeAgentId] : []
  const ids = new Set<string>()
  for (const attempt of stream.routing?.attempts ?? []) {
    if (attempt.agentId && (!options.actionableOnly || attempt.state === 'actionable')) ids.add(attempt.agentId)
  }
  const delivery = stream.routing?.delivery
  if (delivery && (!options.actionableOnly || delivery.state === 'actionable')) ids.add(delivery.agentId)
  return [...ids]
}
