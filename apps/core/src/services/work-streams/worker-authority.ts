import { db, type workStreams } from '../../db'
import { currentRoutingFor } from '../workflows/current-routing-store'
import type { DbHandle } from './waits'

type Binding = Pick<typeof workStreams.$inferSelect, 'id' | 'ownerAgentId' | 'agentIds' | 'assigneeAgentId'>

/** Membership for an agent with respond permission, not authority to run or advance an attempt. */
export async function isBoundWorkStreamWorker(
  stream: Binding,
  agentId: string,
  store: DbHandle = db
): Promise<boolean> {
  if (stream.ownerAgentId === agentId || stream.agentIds?.includes(agentId)) return true
  const routing = await currentRoutingFor(stream.id, store)
  if (!routing) return stream.assigneeAgentId === agentId // Unconverted, pre-contract rows only.
  return routing.attempts.some((attempt) => attempt.agentId === agentId) || routing.delivery?.agentId === agentId
}
