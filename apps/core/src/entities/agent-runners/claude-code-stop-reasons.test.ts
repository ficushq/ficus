import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux'
import {
  createAgentSession,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession as PiAgentSession,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent'
import type { MessageMetadata, SessionUsage } from '@ficus/shared'
import { eq } from 'drizzle-orm'
import { Type } from 'typebox'
import { db } from '../../db'
import { agents, agentTypes, executions, inbox, messages } from '../../db/schema'
import { createClaudeCodeStream } from '../../services/agent/claude-code/bridge'
import { FicusResourceLoader } from '../../services/agent/resource-loader'
import { isSessionHeldFor, removeSession } from '../../services/execution/session-state'
import { flushInferenceUsage, setInferenceUsageSinkForTest } from '../../services/inference-usage'
import { attachInferenceUsageRecorder } from '../../services/inference-usage/session-hook'
import type { InferenceUsageEvent } from '../../services/inference-usage/types'
import { Agent } from '../Agent'
import type { AgentSession } from '../AgentSession'
import { AgentType } from '../AgentType'
import type { Execution } from '../Execution'
import { AgentRunner } from './base'

/**
 * Synthetic Claude Code stream events, through the real bridge, a real pi session (its retry and
 * compaction on) and a real execution row. No model is called.
 */
const event = (payload: any) => ({ type: 'stream_event', event: payload, parent_tool_use_id: null, session_id: 'cc-1' })
let responses = 0
function response(block: any | undefined, delta: any) {
  return [
    event({ type: 'message_start', message: { id: `msg_${++responses}`, model: 'claude-opus-5-5', usage: {} } }),
    ...(block
      ? [
          event({ type: 'content_block_start', index: 0, content_block: block }),
          ...(block.type === 'text'
            ? [event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'synthetic reply' } })]
            : []),
          event({ type: 'content_block_stop', index: 0 }),
        ]
      : []),
    event({ type: 'message_delta', delta, usage: { output_tokens: 3 } }),
    event({ type: 'message_stop' }),
  ]
}
const thinking = { type: 'thinking', thinking: '' }
const text = { type: 'text', text: '' }
const toolCall = () => ({ type: 'tool_use', id: `toolu_${responses}`, name: 'mcp__ficus__note', input: {} })
const result = { type: 'result', subtype: 'success', is_error: false, result: '', session_id: 'cc-1' }
/** Words every other classifier would act on: retry, compaction, failover, "continue?" questions. */
const LOADED =
  'synthetic explanation: 429 rate limit, server error, credit balance, prompt is too long, provider exhausted'
const refusal = (explanation?: string) => ({ stop_reason: 'refusal', stop_details: { type: 'refusal', explanation } })

class StopReasonRunner extends AgentRunner {
  constructor(
    execution: Execution,
    agent: Agent,
    agentType: any,
    private readonly pi: PiAgentSession
  ) {
    super(execution, agent, agentType)
  }

  protected async createSession(): Promise<AgentSession> {
    const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    return {
      pi: this.pi,
      selectedSpec: 'anthropic:claude-opus-5-5',
      captureUsage: () => ({ stats: { tokens, cost: 0 } }),
      dispose: () => {},
    } as unknown as AgentSession
  }

  protected async onComplete(response: string, metadata: MessageMetadata | undefined, usage: SessionUsage) {
    await this.completeNormally(response, metadata, usage)
  }
}

describe('how a Claude Code reply ends, recorded on the execution', () => {
  let typeId: string
  let agent: Agent
  let root: string
  let pi: PiAgentSession | undefined
  let ledger: InferenceUsageEvent[]

  beforeEach(async () => {
    typeId = `stop-reasons-${crypto.randomUUID()}`
    await AgentType.create({
      id: typeId,
      model: 'anthropic:claude-opus-5-5,zai:glm-5.3',
      name: 'Stop reasons',
      systemPrompt: 'Test',
    })
    agent = await Agent.create({ agentTypeId: typeId })
    root = mkdtempSync(join(tmpdir(), 'stop-reasons-'))
    ledger = []
    setInferenceUsageSinkForTest((entry) => void ledger.push(entry))
  })

  afterEach(async () => {
    setInferenceUsageSinkForTest(undefined)
    removeSession(agent.id)
    pi?.dispose()
    pi = undefined
    await db.delete(inbox).where(eq(inbox.recipientId, agent.id))
    await db.delete(executions).where(eq(executions.agentId, agent.id))
    await db.delete(agents).where(eq(agents.id, agent.id))
    await db.delete(agentTypes).where(eq(agentTypes.id, typeId))
    rmSync(root, { recursive: true, force: true })
  })

  /** Runs one execution; each prompt or tool result Claude Code receives is answered by the next script entry. */
  async function run(...script: any[][]) {
    let processes = 0
    const prompts: any[] = []
    const stream = createClaudeCodeStream({
      executable: () => '/usr/local/bin/claude',
      stateDir: () => root,
      query: ({ prompt, options }) => {
        processes++
        let closed = false
        const output = (async function* () {
          for await (const message of prompt) {
            prompts.push(message)
            for (;;) {
              const next = script.shift() ?? response(text, { stop_reason: 'end_turn' })
              yield* next
              const call = next.find((item) => item.event?.content_block?.type === 'tool_use')?.event.content_block
              if (
                !call ||
                next.some(
                  (item) => item.event?.delta?.stop_reason !== undefined && item.event.delta.stop_reason !== 'tool_use'
                )
              )
                break
              const server = (options.mcpServers!.ficus as any).instance.server
              await server._requestHandlers.get('tools/call')(
                {
                  method: 'tools/call',
                  params: { name: 'note', arguments: {}, _meta: { 'claudecode/toolUseId': call.id } },
                },
                {}
              )
            }
            if (closed) return
            yield result
          }
        })()
        return Object.assign(output, {
          interrupt: async () => {},
          close: () => {
            closed = true
          },
        }) as any
      },
    })
    const faux = fauxProvider({ provider: 'anthropic', models: [{ id: 'claude-opus-5-5' }] })
    // Its own empty store: pi's default is the developer's real login, read for this provider id.
    const modelRuntime = await ModelRuntime.create({
      allowModelNetwork: false,
      authPath: join(root, 'auth.json'),
      modelsPath: null,
    })
    modelRuntime.registerNativeProvider({ ...faux.provider, stream, streamSimple: stream } as any)
    const note: ToolDefinition = {
      name: 'note',
      label: 'note',
      description: 'Take a note',
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: 'text', text: 'noted' }], details: undefined }),
    }
    ;({ session: pi } = await createAgentSession({
      cwd: root,
      agentDir: root,
      modelRuntime,
      model: faux.getModel(),
      thinkingLevel: 'off',
      noTools: 'builtin',
      customTools: [note],
      resourceLoader: await FicusResourceLoader.create('Test'),
      sessionManager: SessionManager.create(root, root),
      settingsManager: SettingsManager.inMemory({
        retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
        compaction: { enabled: true },
      }),
    }))
    attachInferenceUsageRecorder(pi, {
      feature: 'agent-turn',
      getAccountId: () => undefined,
      getModel: () => undefined,
    })
    const piEvents: string[] = []
    pi.subscribe((piEvent) => void piEvents.push(piEvent.type))
    const setModel = spyOn(pi, 'setModel')

    const execution = await agent.queueExecution({ message: 'Do the work.' })
    await execution.start()
    // Started here rather than by pickup, so there is no admission reservation for the runner to claim.
    execution.runnerClaimToken = null
    await new StopReasonRunner(execution, agent, await AgentType.mustFind(typeId), pi).run()
    // The statuses commit before a failure's note is written. The runner holds the execution until its
    // ending is fully handled, so once it lets go the notes are final, also when there are none.
    const held = () => isSessionHeldFor(agent.id, execution.id)
    for (let i = 0; i < 300; i++) {
      await execution.reload()
      await agent.reload()
      if (execution.status !== 'running' && agent.status !== 'active' && !held()) break
      await Bun.sleep(10)
    }
    expect(held()).toBe(false)
    await flushInferenceUsage()
    const rows = await db.select().from(messages).where(eq(messages.agentId, agent.id))
    const queued = await db.select().from(executions).where(eq(executions.agentId, agent.id))
    return {
      execution,
      processes,
      prompts,
      piEvents,
      setModel,
      executions: queued.length,
      notes: rows.filter((row) => row.content.startsWith('[System]')).map((row) => row.content),
      replies: rows.filter((row) => row.content.includes('synthetic reply')).map((row) => row.content),
      stops: ledger.map((entry) => entry.source),
      output: ledger.reduce((sum, entry) => sum + (entry.tokens?.output ?? 0), 0),
    }
  }

  const refused = async (outcome: Awaited<ReturnType<typeof run>>, explanation: string) => {
    const error = `Provider stopped the reply (refusal): ${explanation}`
    expect(outcome.execution).toMatchObject({
      status: 'failed',
      error,
      failureClass: 'provider_model',
      failureReason: 'provider_safety_stop',
    })
    expect(outcome.notes).toEqual([`[System] Execution failed: ${error}`])
    expect(outcome.stops.at(-1)).toMatchObject({ stopReason: 'error', rawStopReason: 'refusal' })
    // The ledger keeps the code, never the text.
    expect(JSON.stringify(outcome.stops)).not.toContain(explanation)
    // Idle, not waiting on a "Continue" question that provider recovery would answer by itself.
    expect(agent.status).toBe('idle')
    // No retry, compaction, failover, continuation prompt or second execution.
    expect(outcome.processes).toBe(1)
    expect(outcome.prompts).toHaveLength(1)
    expect(outcome.piEvents).not.toContain('auto_retry_start')
    expect(outcome.piEvents).not.toContain('compaction_start')
    expect(outcome.setModel).not.toHaveBeenCalled()
    expect(outcome.executions).toBe(1)
  }

  test('a refusal fails the execution with the provider explanation and is final', async () => {
    await refused(await run(response(thinking, refusal(LOADED))), LOADED)
  })

  test('a refusal without an explanation says so plainly', async () => {
    await refused(await run(response(undefined, refusal())), 'The model refused to complete the request')
  })

  test('a refusal after tool calls is not hidden by the work before it', async () => {
    const outcome = await run(response(toolCall(), { stop_reason: 'tool_use' }), response(thinking, refusal(LOADED)))
    await refused(outcome, LOADED)
    expect(outcome.stops).toHaveLength(2)
  })

  test('a thinking-only end_turn completes with a note that names the stop reason', async () => {
    const outcome = await run(
      response(toolCall(), { stop_reason: 'tool_use' }),
      response(thinking, { stop_reason: 'end_turn' })
    )
    expect(outcome.execution).toMatchObject({ status: 'completed', error: null })
    expect(outcome.notes).toEqual(['[System] The model ended its turn without a reply (stop reason: end_turn).'])
    expect(outcome.stops.at(-1)).toMatchObject({ stopReason: 'stop', rawStopReason: 'end_turn' })
  })

  test('the answer Claude Code gets by asking again after an empty reply is kept, and counted once', async () => {
    const empty = response(thinking, { stop_reason: 'end_turn' })
    const outcome = await run([...empty, ...response(text, { stop_reason: 'end_turn' })])
    expect(outcome.execution).toMatchObject({ status: 'completed', error: null })
    expect(outcome.replies).toEqual(['synthetic reply'])
    expect(outcome.notes).toEqual([])
    expect(outcome.stops).toHaveLength(1)
    expect(outcome.output).toBe(6)
    expect(outcome.processes).toBe(1)
  })

  test('an empty reply cut off at the token limit names that reason', async () => {
    const outcome = await run(response(thinking, { stop_reason: 'max_tokens' }))
    expect(outcome.execution.status).toBe('completed')
    expect(outcome.notes).toEqual(['[System] The model ended its turn without a reply (stop reason: max_tokens).'])
  })

  test('pause_turn is carried on within the same turn', async () => {
    const outcome = await run(
      response(text, { stop_reason: 'pause_turn' }),
      response(text, { stop_reason: 'end_turn' })
    )
    expect(outcome.execution.status).toBe('completed')
    expect(outcome.prompts.at(-1).message.content).toEqual([{ type: 'text', text: 'Continue.' }])
    expect(outcome.notes).toEqual([])
    expect(outcome.stops).toHaveLength(1)
  })

  test('a reply that never gets past pause_turn is not shown as finished', async () => {
    const outcome = await run(...Array.from({ length: 6 }, () => response(text, { stop_reason: 'pause_turn' })))
    expect(outcome.prompts).toHaveLength(4)
    expect(outcome.execution.status).toBe('completed')
    expect(outcome.notes).toEqual([
      '[System] The provider paused this reply before it was finished (stop reason: pause_turn).',
    ])
  })

  test('an unknown stop reason fails visibly, as it does on the API path', async () => {
    const outcome = await run(response(text, { stop_reason: 'brand_new_reason' }))
    expect(outcome.execution).toMatchObject({ status: 'failed', error: 'Unhandled stop reason: brand_new_reason' })
    expect(outcome.notes).toEqual(['[System] Execution failed: Unhandled stop reason: brand_new_reason'])
    expect(outcome.stops).toEqual([expect.objectContaining({ rawStopReason: 'brand_new_reason' })])
    expect(outcome.prompts).toHaveLength(1)
  })

  test('a normal end_turn completes with nothing added', async () => {
    const outcome = await run(response(text, { stop_reason: 'end_turn' }))
    expect(outcome.execution).toMatchObject({ status: 'completed', error: null })
    expect(outcome.notes).toEqual([])
  })
})
