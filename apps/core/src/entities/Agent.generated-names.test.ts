import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'
import type { AgentStatus } from '@ficus/shared'
import { db } from '../db'
import { agents, agentTypes, squads } from '../db/schema'
import { AGENT_NAME_POOL_SIZE, generateAgentName } from '../lib/utils/agent-names'
import { Agent } from './Agent'
import { AgentType } from './AgentType'
import { Squad } from './Squad'

/** Every pool name, collected by draining the generator against a running taken list. */
function drainPool(): string[] {
  const taken: string[] = []
  for (let i = 0; i < AGENT_NAME_POOL_SIZE; i++) taken.push(generateAgentName(taken))
  return taken
}

describe('generated agent names in a squad', () => {
  let agentTypeId: string
  let squadId: string

  beforeEach(async () => {
    agentTypeId = `generated-names-${crypto.randomUUID()}`
    await AgentType.create({
      id: agentTypeId,
      model: 'anthropic:claude-sonnet-4-6',
      name: 'Generated Names',
      systemPrompt: 'You are a test agent.',
    })
    squadId = (await Squad.create({ name: `generated-names-${crypto.randomUUID()}`, purpose: 'test' })).id
    // Squad.create seeds a manager with a generated name; start from an empty roster instead.
    await db.delete(agents).where(eq(agents.squadId, squadId))
  })

  afterEach(async () => {
    await db.delete(agents).where(eq(agents.squadId, squadId))
    await db.delete(squads).where(eq(squads.id, squadId))
    await db.delete(agentTypes).where(eq(agentTypes.id, agentTypeId))
  })

  async function seed(holders: { name: string; status: AgentStatus }[]): Promise<void> {
    if (holders.length === 0) return
    const now = new Date()
    await db.insert(agents).values(
      holders.map(({ name, status }) => ({
        agentTypeId,
        squadId,
        status,
        metadata: { name },
        dormantAt: status === 'dormant' ? now : null,
        terminatedAt: status === 'terminated' ? now : null,
      }))
    )
  }

  it('counts every status except terminated as holding a name', async () => {
    await seed([
      { name: 'Idle', status: 'idle' },
      { name: 'Active', status: 'active' },
      { name: 'Waiting', status: 'waiting-input' },
      { name: 'Compacting', status: 'compacting' },
      { name: 'Resetting', status: 'resetting' },
      { name: 'Dormant', status: 'dormant' },
      { name: 'Terminated', status: 'terminated' },
    ])

    expect((await Agent.takenNamesInSquad(squadId)).sort()).toEqual(
      ['Active', 'Compacting', 'Dormant', 'Idle', 'Resetting', 'Waiting'].sort()
    )
  })

  it('reuses a terminated agent name and never a live or dormant one', async () => {
    const pool = drainPool()
    const dormantName = pool[pool.length - 2]
    const terminatedName = pool[pool.length - 1]
    await seed([
      ...pool.slice(0, -2).map((name) => ({ name, status: 'idle' as const })),
      { name: dormantName, status: 'dormant' },
      { name: terminatedName, status: 'terminated' },
    ])

    const agent = await Agent.create({ agentTypeId, squadId })

    expect(agent.metadata?.name).toBe(terminatedName)
  })

  it('shares the least-held name, deterministically, once live agents hold the whole pool', async () => {
    const pool = drainPool()
    // Every name held once by a live agent, and all but the last held a second time.
    const leastHeld = pool[pool.length - 1]
    await seed([...pool, ...pool.slice(0, -1)].map((name) => ({ name, status: 'idle' as const })))

    const agent = await Agent.create({ agentTypeId, squadId })
    expect(agent.metadata?.name).toBe(leastHeld)

    // Now every name has two holders, so the tie breaks by pool order and repeats.
    const tieBreak = generateAgentName(pool)
    expect((await Agent.create({ agentTypeId, squadId })).metadata?.name).toBe(tieBreak)
  })
})
