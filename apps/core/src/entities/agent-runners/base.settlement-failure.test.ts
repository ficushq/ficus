import { describe, it, expect, spyOn } from 'bun:test'
import { eq } from 'drizzle-orm'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { MockAgentSession, TestAgentRunner as TestRunner } from '../../services/execution/test-helpers'
import { Agent } from '../Agent'
import { AgentType } from '../AgentType'
import { Execution } from '../Execution'
import { db } from '../../db'
import { agents, agentTypes as agentTypeRows, executions, messages } from '../../db/schema'

// ---------------------------------------------------------------------------
// When a finished turn's terminal write fails, the failure is recorded on the
// execution and shown in the chat. A Drizzle query error's own message is its
// SQL and parameters ("Failed query: update "agents" ... params: idle, ..."),
// and the log boundary reduces it to "Database query failed" without the
// driver error, so neither said why it failed. Both now carry the SQLSTATE.
// ---------------------------------------------------------------------------
describe('AgentRunner settlement failure text', () => {
  it('records and shows the driver error behind a failed terminal write, without its SQL or parameters', async () => {
    const agentTypeId = `settlement-failure-${crypto.randomUUID()}`
    await AgentType.create({
      id: agentTypeId,
      model: 'anthropic:claude-sonnet-4-6',
      name: 'Settlement Failure Test Agent',
      systemPrompt: 'You are a test agent.',
    })
    const agent = await Agent.create({ agentTypeId })
    const execution = await agent.queueExecution({ message: 'trigger' })
    await execution.start()
    execution.runnerClaimToken = null
    execution.runnerClaimGeneration = null
    const mockSession = new MockAgentSession()
    const runner = new TestRunner(execution, agent, await AgentType.mustFind(agentTypeId), mockSession)

    const driverError = Object.assign(new Error('could not obtain lock PRIVATE_SERVER_TEXT'), { code: '55P03' })
    const completeSpy = spyOn(Execution.prototype, 'complete').mockImplementationOnce(async () => {
      throw new DrizzleQueryError(
        'update "agents" set "status" = $1 PRIVATE_SQL',
        ['idle', 'PRIVATE_PARAM'],
        driverError
      )
    })

    try {
      await runner.run()
      mockSession.pi.simulateNormalEnd('done')
      await runner.waitForError()

      const expected = 'Database query failed (SQLSTATE 55P03 lock_not_available)'
      let after = await Execution.mustFind(execution.id)
      for (let i = 0; i < 100 && after.status !== 'failed'; i++) {
        await Bun.sleep(20)
        after = await Execution.mustFind(execution.id)
      }
      expect(after.status).toBe('failed')
      expect(after.error).toBe(expected)
      expect((await Agent.mustFind(agent.id)).status).toBe('idle')

      const chat = await db.select({ content: messages.content }).from(messages).where(eq(messages.agentId, agent.id))
      const notice = chat.map((row) => row.content).find((content) => content.startsWith('[System] Execution failed'))
      expect(notice).toBe(`[System] Execution failed: ${expected}`)
      expect(JSON.stringify(chat)).not.toContain('PRIVATE')
    } finally {
      completeSpy.mockRestore()
      await db.delete(executions).where(eq(executions.agentId, agent.id))
      await db.delete(agents).where(eq(agents.id, agent.id))
      await db.delete(agentTypeRows).where(eq(agentTypeRows.id, agentTypeId))
    }
  })
})
