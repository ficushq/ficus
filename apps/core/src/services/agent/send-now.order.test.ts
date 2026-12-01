import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { and, eq } from 'drizzle-orm'
import { messageSortAt, type Message } from '@ficus/shared'
import { db } from '../../db'
import { agents, agentTypes, messages, chatSendReceipts } from '../../db/schema'
import { Agent } from '../../entities/Agent'
import { AgentType } from '../../entities/AgentType'
import { mapMessage } from '../../entities/message-mapper'
import { handleControlSignal } from '../execution/control-signals'
import { registerSession, removeSession } from '../execution/session-state'
import type { SessionDeliveryOwner } from './pending-delivery'

const INTERRUPTED = '[System] Agent was interrupted.'

/**
 * The parts of a Pi session a stop touches. Pi (pi-agent-core 1.6.1) ends an aborted tool call
 * with an error result, then drains the steering queue and appends every queued steer to the
 * session before the aborted model call returns. The runner acknowledges each appended entry,
 * which stamps the row consumed. abort() reproduces that.
 */
class AbortingPiSession {
  readonly steering: string[] = []
  readonly calls: string[] = []
  readonly isBashRunning = false

  constructor(
    private readonly agent: Agent,
    private readonly owner: SessionDeliveryOwner
  ) {}

  abortBash() {}

  async updateQueuedMessage(deliveryId: string, operation: string, commit: () => Promise<void>) {
    const index = this.steering.indexOf(deliveryId)
    if (index < 0) return false
    await commit()
    this.calls.push(`${operation}:${deliveryId}`)
    if (operation === 'cancel') this.steering.splice(index, 1)
    return true
  }

  async abort() {
    this.calls.push('abort')
    for (const deliveryId of this.steering.splice(0)) {
      const entryId = crypto.randomUUID()
      await this.agent.confirmSessionDelivery(deliveryId, this.owner, entryId, {
        executionId: this.owner.executionId,
        streamGroupId: `${this.owner.executionId}:session:${entryId}:0`,
      })
    }
  }
}

describe('Send now delivery order', () => {
  let typeId: string
  let agent: Agent
  let owner: SessionDeliveryOwner
  let pi: AbortingPiSession

  beforeEach(async () => {
    typeId = `send-now-order-${crypto.randomUUID()}`
    await AgentType.create({ id: typeId, name: 'Send now order', model: 'test:model', systemPrompt: 'test' })
    agent = await Agent.create({ agentTypeId: typeId })
    owner = { generation: crypto.randomUUID(), executionId: crypto.randomUUID() }
    pi = new AbortingPiSession(agent, owner)
    registerSession(agent.id, { executionId: owner.executionId, session: { pi } } as any)
  })

  afterEach(async () => {
    removeSession(agent.id)
    await db.delete(chatSendReceipts).where(eq(chatSendReceipts.agentId, agent.id))
    await db.delete(messages).where(eq(messages.agentId, agent.id))
    await db.delete(agents).where(eq(agents.agentTypeId, typeId))
    await db.delete(agentTypes).where(eq(agentTypes.id, typeId))
  })

  const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

  /** Queue a message while the turn runs: the live drain claims it into the session's steering queue. */
  async function queueWhileRunning(content: string, deliveryMode: 'steer' | 'follow-up' = 'steer') {
    const row = await agent.recordMessage({ role: 'human', content, pending: true, metadata: { deliveryMode } })
    const claimed = await agent.claimPendingInterventionForSessionDelivery(row.id, owner)
    if (deliveryMode === 'steer') pi.steering.push(claimed!.metadata!.sessionDelivery!.id)
    await tick()
    return claimed!
  }

  /** What the stopped runner does once Pi settles (handleStop). */
  async function settleStoppedTurn() {
    await agent.reconcileSessionDeliveries([], owner.generation)
    await tick()
    await agent.recordMessage({ role: 'assistant', content: INTERRUPTED })
    await tick()
  }

  /** The turn Send now starts: its opening prompt claims and delivers the queued interrupts. */
  async function runNextTurn() {
    const next: SessionDeliveryOwner = { generation: crypto.randomUUID(), executionId: crypto.randomUUID() }
    await agent.reconcileSessionDeliveries([])
    const claimed = await agent.claimInitialPendingMessagesForSessionDelivery(next)
    const deliveryId = claimed[0]?.metadata?.sessionDelivery?.id
    if (deliveryId) {
      await agent.confirmSessionDelivery(deliveryId, next, 'next-entry', {
        executionId: next.executionId,
        streamGroupId: `${next.executionId}:session:next-entry:0`,
      })
    }
    await tick()
    await agent.recordMessage({ role: 'assistant', content: 'answer' })
    return claimed
  }

  /** Persisted chat order, as the shared client ordering (messageSortAt, then id) renders it. */
  async function transcript(): Promise<string[]> {
    const rows = await db
      .select()
      .from(messages)
      .where(and(eq(messages.agentId, agent.id), eq(messages.pending, false)))
    return rows
      .map(mapMessage)
      .sort((a: Message, b: Message) => messageSortAt(a) - messageSortAt(b) || a.id.localeCompare(b.id))
      .map((message) => message.content)
  }

  it('shows the interrupt notice before the queued messages it delivers', async () => {
    await agent.recordMessage({ role: 'human', content: 'start' })
    await tick()
    await agent.recordMessage({ role: 'assistant', content: 'working' })
    await tick()
    await queueWhileRunning('first')
    await queueWhileRunning('second')

    await handleControlSignal({
      action: 'stop',
      agentId: agent.id,
      executionId: owner.executionId,
      releaseQueuedInterrupts: true,
    })
    await settleStoppedTurn()
    const opening = await runNextTurn()

    expect(await transcript()).toEqual(['start', 'working', INTERRUPTED, 'first', 'second', 'answer'])
    expect(opening.map((message) => message.content)).toEqual(['first', 'second'])
  })

  it('withdraws only queued interrupts and leaves follow-ups for after the next turn', async () => {
    const steer = await queueWhileRunning('now')
    const followUp = await queueWhileRunning('later', 'follow-up')

    await handleControlSignal({
      action: 'stop',
      agentId: agent.id,
      executionId: owner.executionId,
      releaseQueuedInterrupts: true,
    })

    expect(pi.calls).toEqual([`cancel:${steer.metadata!.sessionDelivery!.id}`, 'abort'])
    await settleStoppedTurn()
    expect((await runNextTurn()).map((message) => message.id)).toEqual([steer.id])
    expect((await agent.listPendingHumanMessages()).map((message) => message.id)).toEqual([followUp.id])
  })

  it('leaves an ordinary stop delivering what the session already queued', async () => {
    await queueWhileRunning('steered')

    await handleControlSignal({ action: 'stop', agentId: agent.id, executionId: owner.executionId })

    expect(pi.calls).toEqual(['abort'])
    await settleStoppedTurn()
    expect(await transcript()).toEqual(['steered', INTERRUPTED])
  })
})
