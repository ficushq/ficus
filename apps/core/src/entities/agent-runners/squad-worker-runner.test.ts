import { flowCompletionInstructions } from '../../services/workflows/completion-prompt'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import type { AgentType } from '@ficus/shared'
import { AgentSession } from '../AgentSession'
import { Squad } from '../Squad'
import { ArtifactBuilderRunner } from './artifact-builder-runner'
import { SquadWorkerRunner } from './squad-worker-runner'
import { ARTIFACT_BUILDER_AGENT_TYPE_ID } from './constants'
import * as tools from '../../tools'
import * as monitorTools from '../../tools/monitor'
import * as cliHelp from '../../lib/utils/cli-help'
import * as rbac from '../../services/rbac'
import * as memoryPaths from '../../services/memory/paths'
import * as prompts from '../../lib/prompts'
import * as ghcrHint from '../../services/integrations/ghcr/prompt-hint'
import { MANAGED_GHCR_PROMPT_HINT } from '../../lib/prompts/workspace-prompt'
import { createArtifactInAgentWorkspace } from '../../services/artifacts/artifactWorkspace'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { Subagent } from '../Subagent'
import { filterToolsByPolicy } from '../../lib/tools'
import * as workflowExecution from '../../services/workflows/execution'
import { SharedPrompt } from '../SharedPrompt'

const TEST_SQUAD_ID = '00000000-0000-4000-8000-000000000102'

let testArtifactWorkspacePath = ''
let workspaceSandboxCalls: unknown[] = []
let squadSandboxCalls: unknown[] = []
let lightSandboxCalls: unknown[] = []
let codingToolCalls: unknown[] = []
let squadBashCalls: unknown[] = []
let integrationTools: any[] = []
let automaticIntegrationTools: any[] = []

class TestableArtifactBuilderRunner extends ArtifactBuilderRunner {
  exposeCreateSession(): Promise<AgentSession> {
    return this.createSession()
  }

  protected override ensureWorkspaceSandbox(args: any) {
    workspaceSandboxCalls.push(args)
    return Promise.resolve(testArtifactWorkspacePath)
  }

  protected override getAgentWorkspaceStoragePath(): string {
    return testArtifactWorkspacePath
  }

  protected override createCodingTools(workspacePath: string, sandboxId: string) {
    codingToolCalls.push([workspacePath, sandboxId])
    return [{ name: 'bash' }] as any
  }
}

class TestableSquadWorkerRunner extends SquadWorkerRunner {
  exposeCreateSession(): Promise<AgentSession> {
    return this.createSession()
  }

  protected override ensureSquadSandbox(squad: Squad) {
    squadSandboxCalls.push(squad)
    return Promise.resolve('/tmp/squad-workspace')
  }

  protected ensureLightSandbox(args: any) {
    lightSandboxCalls.push(args)
    return Promise.resolve('/tmp/light-workspace')
  }

  protected override createCodingTools(
    workspacePath: string,
    sandboxId: string,
    ficusToken?: string,
    squadId?: string
  ) {
    codingToolCalls.push([workspacePath, sandboxId, ficusToken, squadId])
    return [{ name: 'bash' }] as any
  }

  protected createSquadBashTool(
    warmSandboxId: string,
    workspaceHostPath: string,
    squadId: string,
    ficusToken?: string
  ) {
    squadBashCalls.push([warmSandboxId, workspaceHostPath, squadId, ficusToken])
    return { name: 'squad_bash', key: 'squad_bash' } as any
  }

  protected override async resolveIntegrationTools() {
    return { available: integrationTools, automatic: automaticIntegrationTools }
  }
}

function makeAgentType(overrides: Partial<AgentType> = {}): AgentType {
  return {
    id: 'test-type',
    model: 'anthropic:claude-sonnet-4-5',
    name: 'Test Agent',
    description: null,
    systemPrompt: 'You are a test agent.',
    includes: [],
    skills: null,
    extensions: null,
    toolsAllow: null,
    toolsDeny: null,
    earlyMarginTokens: null,
    inFlightMarginTokens: null,
    yamlFieldOverrides: [],
    hasTemplate: false,
    disabled: false,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }
}

function makeTestAgent(overrides: { agentTypeId?: string; squadId?: string | null } = {}) {
  const agent = {
    id: crypto.randomUUID(),
    agentTypeId: 'worker',
    squadId: null,
    metadata: null,
    modelOverride: null,
    selectedModel: null,
    async getOrCreateToken(): Promise<string | undefined> {
      return undefined
    },
    async getSandboxId() {
      return `agent_${this.agentTypeId}_${this.id}`
    },
    async getSquad() {
      return Squad.find(this.squadId as string)
    },
    async getEffectiveModelSpec(model: string) {
      return model
    },
    get runnerType(): string {
      if (this.agentTypeId === ARTIFACT_BUILDER_AGENT_TYPE_ID) return 'artifact-builder'
      if (this.squadId) return this.agentTypeId === 'manager' ? 'squad-manager' : 'squad-worker'
      throw new Error(`Unexpected agent type: ${this.agentTypeId}`)
    },
    ...overrides,
  }
  return agent as any
}

function makeExecution(agentId: string) {
  return {
    id: 'execution-1',
    agentId,
    message: 'test',
    imageIds: null,
  } as any
}

function capturedToolNames(createSpy: any): string[] {
  const config = createSpy.mock.calls[0]?.[0]
  return [...(config.tools.core ?? []), ...(config.tools.available ?? [])].map((tool: any) => tool.name)
}

describe('SquadWorkerRunner artifact tool registration', () => {
  let agentSessionCreateSpy: any
  let getShortTermMemorySpy: any
  let getCliCommandIndexSpy: any
  let buildActiveSchedulesPromptSpy: any
  let readSquadMemoryFileSpy: any
  let squadFindSpy: any
  let artifactBuilderResolveSkillPathsSpy: any
  let artifactBuilderResolveExtensionPathsSpy: any
  let squadWorkerResolveSkillPathsSpy: any
  let squadWorkerResolveExtensionPathsSpy: any
  let artifactWorkspacePath: string

  beforeEach(async () => {
    artifactWorkspacePath = await mkdtemp(join(tmpdir(), 'ficus-artifact-runner-tools-'))
    testArtifactWorkspacePath = artifactWorkspacePath
    workspaceSandboxCalls = []
    squadSandboxCalls = []
    lightSandboxCalls = []
    codingToolCalls = []
    squadBashCalls = []
    integrationTools = []
    automaticIntegrationTools = []
    agentSessionCreateSpy = spyOn(AgentSession, 'create').mockResolvedValue({} as AgentSession)
    getShortTermMemorySpy = spyOn(tools, 'getShortTermMemory').mockResolvedValue('')
    getCliCommandIndexSpy = spyOn(cliHelp, 'getCliCommandIndex').mockResolvedValue('cli help')
    buildActiveSchedulesPromptSpy = spyOn(prompts, 'buildActiveSchedulesPrompt').mockResolvedValue('')
    readSquadMemoryFileSpy = spyOn(memoryPaths, 'readSquadMemoryFile').mockReturnValue('')
    squadFindSpy = spyOn(Squad, 'find').mockResolvedValue({
      id: TEST_SQUAD_ID,
      name: 'Test Squad',
      purpose: 'Test purpose',
      defaultAgents: [],
      context: '',
      sandboxId: `squad_${TEST_SQUAD_ID}`,
      managerAgentId: 'manager-1',
      isMemoryEnabled: false,
      getActiveAgents: async () => [],
      getTypeContext: () => null,
    } as any)
    artifactBuilderResolveSkillPathsSpy = spyOn(
      ArtifactBuilderRunner.prototype as any,
      'resolveSkillPaths'
    ).mockResolvedValue(undefined)
    artifactBuilderResolveExtensionPathsSpy = spyOn(
      ArtifactBuilderRunner.prototype as any,
      'resolveExtensionPaths'
    ).mockReturnValue(undefined)
    squadWorkerResolveSkillPathsSpy = spyOn(SquadWorkerRunner.prototype as any, 'resolveSkillPaths').mockResolvedValue(
      undefined
    )
    squadWorkerResolveExtensionPathsSpy = spyOn(
      SquadWorkerRunner.prototype as any,
      'resolveExtensionPaths'
    ).mockReturnValue(undefined)
  })

  afterEach(async () => {
    agentSessionCreateSpy?.mockRestore()
    getShortTermMemorySpy?.mockRestore()
    getCliCommandIndexSpy?.mockRestore()
    buildActiveSchedulesPromptSpy?.mockRestore()
    readSquadMemoryFileSpy?.mockRestore()
    squadFindSpy?.mockRestore()
    artifactBuilderResolveSkillPathsSpy?.mockRestore()
    artifactBuilderResolveExtensionPathsSpy?.mockRestore()
    squadWorkerResolveSkillPathsSpy?.mockRestore()
    squadWorkerResolveExtensionPathsSpy?.mockRestore()
    await rm(artifactWorkspacePath, { recursive: true, force: true })
  })

  it.each([
    { toolsAllow: null, toolsDeny: null, allowed: true },
    { toolsAllow: ['bash'], toolsDeny: null, allowed: false },
    { toolsAllow: ['squad_*'], toolsDeny: null, allowed: true },
    { toolsAllow: ['*'], toolsDeny: ['squad_*'], allowed: false },
  ])('monitor squad target follows effective Bash policy %j', async ({ allowed, ...policy }) => {
    const monitorSpy = spyOn(monitorTools, 'createMonitorTool')
    try {
      const agent = makeTestAgent({ agentTypeId: 'worker', squadId: TEST_SQUAD_ID })
      const runner = new TestableSquadWorkerRunner(
        makeExecution(agent.id),
        agent,
        makeAgentType({
          toolsAllow: policy.toolsAllow ? [...policy.toolsAllow] : null,
          toolsDeny: policy.toolsDeny ? [...policy.toolsDeny] : null,
        })
      )
      await runner.exposeCreateSession()
      expect(monitorSpy.mock.calls[0][0].squadSandboxId).toBe(allowed ? `squad_${TEST_SQUAD_ID}` : undefined)
      expect(monitorSpy.mock.calls[0][0].sandboxId).toBe(await agent.getSandboxId())
      expect(capturedToolNames(agentSessionCreateSpy).filter((name) => name === 'monitor')).toHaveLength(1)
    } finally {
      monitorSpy.mockRestore()
    }
  })

  it('does not classify artifact builders as squad workers', () => {
    const agent = makeTestAgent({ agentTypeId: 'artifact-builder-default', squadId: null })

    expect(agent.runnerType).toBe('artifact-builder')
  })

  it('composes an enabled shared prompt into the built system prompt, after the agent type prompt', async () => {
    const includeId = `test-include-${crypto.randomUUID()}`
    await SharedPrompt.upsert({ id: includeId, name: 'Test Include', content: 'INCLUDE-CONTENT-MARKER' })
    SharedPrompt.invalidateCache()
    try {
      const agent = makeTestAgent({ agentTypeId: 'worker', squadId: TEST_SQUAD_ID })
      const agentType = makeAgentType({
        id: 'worker',
        systemPrompt: 'You are a worker.',
        includes: [includeId],
      }) as AgentType
      const runner = new TestableSquadWorkerRunner(makeExecution(agent.id), agent, agentType)

      await runner.exposeCreateSession()

      const systemPrompt = agentSessionCreateSpy.mock.calls[0][0].systemPrompt
      const ownIndex = systemPrompt.indexOf('You are a worker.')
      const includeIndex = systemPrompt.indexOf('INCLUDE-CONTENT-MARKER')
      expect(ownIndex).toBeGreaterThanOrEqual(0)
      expect(includeIndex).toBeGreaterThan(ownIndex)
    } finally {
      await SharedPrompt.delete(includeId)
    }
  })

  it('places the generated slot pools section right after the squad context, once', async () => {
    const section = '## Slot Pools\n\n- `tests`: capacity 1, claim timeout 1h\n  Claim before tests.'
    const slotPoolsSpy = spyOn(prompts, 'buildSlotPoolsPrompt').mockResolvedValue(section)
    squadFindSpy.mockResolvedValue({ ...(await squadFindSpy()), context: 'SQUAD-CONTEXT-MARKER' })
    try {
      const agent = makeTestAgent({ agentTypeId: 'worker', squadId: TEST_SQUAD_ID })
      const agentType = makeAgentType({
        id: 'worker',
        systemPrompt: 'You are a worker.\n\n{{squad.context}}\n\n{{squad.slotPools}}\n\nAFTER',
      }) as AgentType
      const runner = new TestableSquadWorkerRunner(makeExecution(agent.id), agent, agentType)

      await runner.exposeCreateSession()

      const systemPrompt: string = agentSessionCreateSpy.mock.calls[0][0].systemPrompt
      expect(slotPoolsSpy).toHaveBeenCalledWith(TEST_SQUAD_ID)
      expect(systemPrompt).toContain(`SQUAD-CONTEXT-MARKER\n\n${section}\n\nAFTER`)
      expect(systemPrompt.split('## Slot Pools')).toHaveLength(2)
      expect(systemPrompt).not.toContain('{{squad.slotPools}}')
    } finally {
      slotPoolsSpy.mockRestore()
    }
  })

  it.each([true, false])('shows the managed GHCR hint only when the squad has pulls (%p)', async (available) => {
    const hintSpy = spyOn(ghcrHint, 'managedGhcrPullsForPrompt').mockResolvedValue(available)
    try {
      const agent = makeTestAgent({ agentTypeId: 'worker', squadId: TEST_SQUAD_ID })
      const agentType = makeAgentType({ id: 'worker', systemPrompt: 'You are a worker.' }) as AgentType
      const runner = new TestableSquadWorkerRunner(makeExecution(agent.id), agent, agentType)

      await runner.exposeCreateSession()

      const systemPrompt: string = agentSessionCreateSpy.mock.calls[0][0].systemPrompt
      expect(hintSpy).toHaveBeenCalledWith(TEST_SQUAD_ID)
      if (available) expect(systemPrompt.split(MANAGED_GHCR_PROMPT_HINT)).toHaveLength(2)
      else expect(systemPrompt.toLowerCase()).not.toContain('ghcr')
    } finally {
      hintSpy.mockRestore()
    }
  })

  it('still gives custom agent types without the token the slot pools section', async () => {
    const section = '## Slot Pools\n\n- `tests`: capacity 1, claim timeout 1h'
    const slotPoolsSpy = spyOn(prompts, 'buildSlotPoolsPrompt').mockResolvedValue(section)
    try {
      const agent = makeTestAgent({ agentTypeId: 'worker', squadId: TEST_SQUAD_ID })
      const agentType = makeAgentType({ id: 'worker', systemPrompt: 'Custom worker. {{squad.context}}' }) as AgentType
      const runner = new TestableSquadWorkerRunner(makeExecution(agent.id), agent, agentType)

      await runner.exposeCreateSession()

      const systemPrompt: string = agentSessionCreateSpy.mock.calls[0][0].systemPrompt
      expect(systemPrompt.split('## Slot Pools')).toHaveLength(2)
    } finally {
      slotPoolsSpy.mockRestore()
    }
  })

  it('places the resolved public voice at its token, once', async () => {
    const section = '### Voice\n\nVOICE-MARKER'
    const voiceSpy = spyOn(prompts, 'buildPublicVoicePrompt').mockResolvedValue(section)
    const enabledSpy = spyOn(prompts, 'publicTextIncludeEnabled').mockResolvedValue(true)
    try {
      const agent = makeTestAgent({ agentTypeId: 'worker', squadId: TEST_SQUAD_ID })
      const agentType = makeAgentType({
        id: 'worker',
        systemPrompt: 'You are a worker.\n\n## Public text\n\n{{squad.publicVoice}}\n\nAFTER',
      }) as AgentType
      const runner = new TestableSquadWorkerRunner(makeExecution(agent.id), agent, agentType)

      await runner.exposeCreateSession()

      const systemPrompt: string = agentSessionCreateSpy.mock.calls[0][0].systemPrompt
      expect(voiceSpy).toHaveBeenCalledTimes(1)
      expect(voiceSpy.mock.calls[0]![0]!.id).toBe(TEST_SQUAD_ID)
      expect(systemPrompt).toContain(`## Public text\n\n${section}\n\nAFTER`)
      expect(systemPrompt.split('VOICE-MARKER')).toHaveLength(2)
      expect(systemPrompt).not.toContain('{{squad.publicVoice}}')
    } finally {
      voiceSpy.mockRestore()
      enabledSpy.mockRestore()
    }
  })

  it('still gives custom agent types without the voice token the voice, once, unless public-text is off', async () => {
    const section = '### Voice\n\nVOICE-MARKER'
    const voiceSpy = spyOn(prompts, 'buildPublicVoicePrompt').mockResolvedValue(section)
    const enabledSpy = spyOn(prompts, 'publicTextIncludeEnabled').mockResolvedValue(true)
    try {
      const agent = makeTestAgent({ agentTypeId: 'worker', squadId: TEST_SQUAD_ID })
      const agentType = makeAgentType({ id: 'worker', systemPrompt: 'Custom worker. {{squad.context}}' }) as AgentType
      await new TestableSquadWorkerRunner(makeExecution(agent.id), agent, agentType).exposeCreateSession()
      expect((agentSessionCreateSpy.mock.calls[0][0].systemPrompt as string).split('VOICE-MARKER')).toHaveLength(2)

      enabledSpy.mockResolvedValue(false)
      await new TestableSquadWorkerRunner(makeExecution(agent.id), agent, agentType).exposeCreateSession()
      expect(agentSessionCreateSpy.mock.calls[1][0].systemPrompt as string).not.toContain('VOICE-MARKER')
    } finally {
      voiceSpy.mockRestore()
      enabledSpy.mockRestore()
    }
  })

  it('renders no slot pools section or leftover token when the squad has no active pools', async () => {
    const slotPoolsSpy = spyOn(prompts, 'buildSlotPoolsPrompt').mockResolvedValue('')
    try {
      const agent = makeTestAgent({ agentTypeId: 'worker', squadId: TEST_SQUAD_ID })
      const agentType = makeAgentType({
        id: 'worker',
        systemPrompt: 'You are a worker.\n\n{{squad.context}}\n\n{{squad.slotPools}}',
      }) as AgentType
      const runner = new TestableSquadWorkerRunner(makeExecution(agent.id), agent, agentType)

      await runner.exposeCreateSession()

      const systemPrompt: string = agentSessionCreateSpy.mock.calls[0][0].systemPrompt
      expect(systemPrompt).not.toContain('Slot Pools')
      expect(systemPrompt).not.toContain('{{squad.slotPools}}')
    } finally {
      slotPoolsSpy.mockRestore()
    }
  })

  it('registers artifact tools for artifact builders and passes squad id through', async () => {
    const agent = makeTestAgent({ agentTypeId: ARTIFACT_BUILDER_AGENT_TYPE_ID, squadId: TEST_SQUAD_ID })
    const agentType = makeAgentType({ id: ARTIFACT_BUILDER_AGENT_TYPE_ID }) as AgentType
    const runner = new TestableArtifactBuilderRunner(makeExecution(agent.id), agent, agentType)

    await runner.exposeCreateSession()

    const expectedSandboxId = `agent_${ARTIFACT_BUILDER_AGENT_TYPE_ID}_${agent.id}`
    expect(workspaceSandboxCalls).toContainEqual({
      sandboxId: expectedSandboxId,
      workspaceId: expectedSandboxId,
      setupProgress: expect.any(Function),
    })
    expect(codingToolCalls).toContainEqual([artifactWorkspacePath, expectedSandboxId])

    expect(capturedToolNames(agentSessionCreateSpy)).toEqual(expect.arrayContaining(['artifact_publish']))
    expect(capturedToolNames(agentSessionCreateSpy)).toEqual(expect.arrayContaining(['artifact_status']))
    expect(capturedToolNames(agentSessionCreateSpy)).toEqual(expect.arrayContaining(['artifact_question']))
    expect(capturedToolNames(agentSessionCreateSpy)).not.toContain('respond_to_voice')
    expect(capturedToolNames(agentSessionCreateSpy)).not.toContain('squad_bash')

    const created = await createArtifactInAgentWorkspace({
      agentWorkspacePath: artifactWorkspacePath,
      title: 'Runner report',
      brief: 'Create report',
    })
    await writeFile(join(created.artifactPath, 'report.md'), '# Report\n')

    const publishTool = agentSessionCreateSpy.mock.calls[0][0].tools.available.find(
      (tool: any) => tool.name === 'artifact_publish'
    )
    const events: Array<{ event: string; data: unknown }> = []
    const unsubscribe = eventEmitter.onAny((event, data) => events.push({ event, data }))
    try {
      await publishTool.execute(
        'tool-1',
        {
          artifactId: created.artifactId,
          entry: { type: 'markdown', path: 'report.md' },
          changeSummary: 'Published the report.',
        },
        undefined,
        undefined,
        {} as any
      )

      expect(events).toContainEqual({ event: 'agent.updated', data: { agentId: agent.id, squadId: TEST_SQUAD_ID } })

      events.length = 0
      const statusTool = agentSessionCreateSpy.mock.calls[0][0].tools.available.find(
        (tool: any) => tool.name === 'artifact_status'
      )
      await statusTool.execute(
        'tool-2',
        { artifactId: created.artifactId, status: 'ready', summary: 'Ready for review' },
        undefined,
        undefined,
        {} as any
      )

      expect(events).toContainEqual({ event: 'agent.updated', data: { agentId: agent.id, squadId: TEST_SQUAD_ID } })
    } finally {
      unsubscribe()
    }
  })

  it('uses distinct agent workspaces for artifact builders in the same squad', async () => {
    const agentType = makeAgentType({ id: ARTIFACT_BUILDER_AGENT_TYPE_ID }) as AgentType
    const firstAgent = makeTestAgent({ agentTypeId: ARTIFACT_BUILDER_AGENT_TYPE_ID, squadId: TEST_SQUAD_ID })
    const secondAgent = makeTestAgent({ agentTypeId: ARTIFACT_BUILDER_AGENT_TYPE_ID, squadId: TEST_SQUAD_ID })

    await new TestableArtifactBuilderRunner(makeExecution(firstAgent.id), firstAgent, agentType).exposeCreateSession()
    await new TestableArtifactBuilderRunner(makeExecution(secondAgent.id), secondAgent, agentType).exposeCreateSession()

    expect(workspaceSandboxCalls).toEqual([
      {
        sandboxId: `agent_${ARTIFACT_BUILDER_AGENT_TYPE_ID}_${firstAgent.id}`,
        workspaceId: `agent_${ARTIFACT_BUILDER_AGENT_TYPE_ID}_${firstAgent.id}`,
        setupProgress: expect.any(Function),
      },
      {
        sandboxId: `agent_${ARTIFACT_BUILDER_AGENT_TYPE_ID}_${secondAgent.id}`,
        workspaceId: `agent_${ARTIFACT_BUILDER_AGENT_TYPE_ID}_${secondAgent.id}`,
        setupProgress: expect.any(Function),
      },
    ])
  })

  it('does not register artifact tools for squad workers', async () => {
    const agent = makeTestAgent({ agentTypeId: 'worker', squadId: TEST_SQUAD_ID })
    const agentType = makeAgentType({ id: 'worker' }) as AgentType
    const runner = new TestableSquadWorkerRunner(makeExecution(agent.id), agent, agentType)

    await runner.exposeCreateSession()

    expect(capturedToolNames(agentSessionCreateSpy)).not.toContain('artifact_publish')
    expect(capturedToolNames(agentSessionCreateSpy)).not.toContain('artifact_status')
    expect(capturedToolNames(agentSessionCreateSpy)).not.toContain('artifact_question')
  })

  it('registers structured human questions with the worker execution origin', async () => {
    const agent = makeTestAgent({ agentTypeId: 'worker', squadId: TEST_SQUAD_ID })
    const execution = makeExecution(agent.id)
    const factory = spyOn(tools, 'createAsyncAskHumanTool')
    try {
      const runner = new TestableSquadWorkerRunner(execution, agent, makeAgentType({ id: 'worker' }))
      await runner.exposeCreateSession()
      expect(capturedToolNames(agentSessionCreateSpy)).toContain('ask_human')
      expect(factory).toHaveBeenCalledWith({
        agentId: agent.id,
        executionId: execution.id,
        flushPersistence: expect.any(Function),
      })
    } finally {
      factory.mockRestore()
    }
  })

  it('registers squad_bash bound to the warm squad box', async () => {
    const agent = makeTestAgent({ agentTypeId: 'worker', squadId: TEST_SQUAD_ID })
    const agentType = makeAgentType({ id: 'worker' }) as AgentType
    const runner = new TestableSquadWorkerRunner(makeExecution(agent.id), agent, agentType)

    await runner.exposeCreateSession()

    // warm box id is squad_<squadId>, NOT the agent's light id
    expect(squadBashCalls).toHaveLength(1)
    expect((squadBashCalls[0] as any[])[0]).toBe(`squad_${TEST_SQUAD_ID}`)
    expect((squadBashCalls[0] as any[])[2]).toBe(TEST_SQUAD_ID)
    expect(capturedToolNames(agentSessionCreateSpy)).toEqual(expect.arrayContaining(['squad_bash']))
  })

  it('captures the exact final policy-filtered environment including dynamic integration tools', async () => {
    integrationTools = [{ name: 'bigbrain_search_vault' }]
    const agent = makeTestAgent({ agentTypeId: 'worker', squadId: TEST_SQUAD_ID })
    const agentType = makeAgentType({
      id: 'worker',
      toolsAllow: ['bash', 'squad_bash', 'bigbrain_*'],
      toolsDeny: ['squad_bash'],
    }) as AgentType
    const dispatchSpy = spyOn(Subagent, 'dispatch').mockResolvedValue({ subagents: [] })
    try {
      const runner = new TestableSquadWorkerRunner(makeExecution(agent.id), agent, agentType)
      await runner.exposeCreateSession()
      const config = agentSessionCreateSpy.mock.calls[0][0]
      const dispatchTool = config.tools.core.find((tool: any) => tool.name === 'dispatch')
      await dispatchTool.execute('call-1', { subagents: [{ instructions: 'inspect' }] })

      const effectiveParentNames = filterToolsByPolicy(
        config.tools.available,
        config.tools.allow,
        config.tools.deny
      ).map((tool) => tool.name)
      expect(effectiveParentNames).toEqual(['bash', 'bigbrain_search_vault'])
      expect(dispatchSpy.mock.calls[0]?.[0].parentExecutionContext?.environmentToolNames).toEqual(effectiveParentNames)
    } finally {
      dispatchSpy.mockRestore()
    }
  })

  it('hands its tool-search labels to the subagents it dispatches', async () => {
    const agent = makeTestAgent({ agentTypeId: 'worker', squadId: TEST_SQUAD_ID })
    const agentType = makeAgentType({ id: 'worker', toolSearch: { search: 'on', deferred: ['webfetch'] } }) as AgentType
    const dispatchSpy = spyOn(Subagent, 'dispatch').mockResolvedValue({ subagents: [] })
    try {
      const runner = new TestableSquadWorkerRunner(makeExecution(agent.id), agent, agentType)
      await runner.exposeCreateSession()
      const config = agentSessionCreateSpy.mock.calls[0][0]
      expect(config.tools.toolSearch).toEqual({ search: 'on', deferred: ['webfetch'] })
      const dispatchTool = config.tools.core.find((tool: any) => tool.name === 'dispatch')
      await dispatchTool.execute('call-1', { subagents: [{ instructions: 'inspect' }] })
      expect(dispatchSpy.mock.calls[0]?.[0].parentExecutionContext?.toolSearch).toEqual({
        search: 'on',
        deferred: ['webfetch'],
      })
    } finally {
      dispatchSpy.mockRestore()
    }
  })

  it('offers automatic BigBrain tools as core tools that subagents do not inherit', async () => {
    automaticIntegrationTools = [{ name: 'bigbrain_shared_vaults' }, { name: 'bigbrain_shared_search_vault' }]
    const agent = makeTestAgent({ agentTypeId: 'worker', squadId: TEST_SQUAD_ID })
    const agentType = makeAgentType({ id: 'worker', toolsAllow: ['*'] }) as AgentType
    const dispatchSpy = spyOn(Subagent, 'dispatch').mockResolvedValue({ subagents: [] })
    try {
      const runner = new TestableSquadWorkerRunner(makeExecution(agent.id), agent, agentType)
      await runner.exposeCreateSession()
      const config = agentSessionCreateSpy.mock.calls[0][0]
      expect(config.tools.core.map((tool: any) => tool.name)).toEqual(
        expect.arrayContaining(['bigbrain_shared_vaults', 'bigbrain_shared_search_vault'])
      )
      expect(config.systemPrompt).toContain('BigBrain vault(s) attached')
      const dispatchTool = config.tools.core.find((tool: any) => tool.name === 'dispatch')
      await dispatchTool.execute('call-1', { subagents: [{ instructions: 'inspect' }] })
      const inherited = dispatchSpy.mock.calls[0]?.[0].parentExecutionContext?.environmentToolNames ?? []
      expect(inherited.some((name: string) => name.startsWith('bigbrain_'))).toBe(false)
    } finally {
      dispatchSpy.mockRestore()
    }
  })

  it('uses the per-agent light id (getSandboxId) for coding tools and session sandbox, not squad.sandboxId', async () => {
    const agent = makeTestAgent({ agentTypeId: 'worker', squadId: TEST_SQUAD_ID })
    const agentType = makeAgentType({ id: 'worker' }) as AgentType
    const runner = new TestableSquadWorkerRunner(makeExecution(agent.id), agent, agentType)

    await runner.exposeCreateSession()

    const lightId = `agent_worker_${agent.id}`

    // ensureSquadSandbox (warm box) must still be called
    expect(squadSandboxCalls).toHaveLength(1)

    // ensureLightSandbox must be called with the light id and squadId
    expect(lightSandboxCalls).toHaveLength(1)
    expect(lightSandboxCalls[0]).toMatchObject({ sandboxId: lightId, workspaceId: lightId, squadId: TEST_SQUAD_ID })

    // createCodingTools must receive the light id as sandboxId and the squad id as 4th arg
    expect(codingToolCalls).toContainEqual(['/tmp/light-workspace', lightId, undefined, TEST_SQUAD_ID])

    // resolveSkillPaths must be called with the light id (not squad.sandboxId)
    expect(squadWorkerResolveSkillPathsSpy.mock.calls[0]?.[0]).toBe(lightId)

    // AgentSession.create sandbox.sandboxId must be the light id
    const sessionConfig = agentSessionCreateSpy.mock.calls[0][0]
    expect(sessionConfig.sandbox.sandboxId).toBe(lightId)
  })
})

describe('SquadWorkerRunner sandbox_status tool gating on runtime', () => {
  let agentSessionCreateSpy: any
  let getShortTermMemorySpy: any
  let getCliCommandIndexSpy: any
  let buildActiveSchedulesPromptSpy: any
  let readSquadMemoryFileSpy: any
  let squadFindSpy: any
  let squadWorkerResolveSkillPathsSpy: any
  let squadWorkerResolveExtensionPathsSpy: any
  const prevRuntime = process.env.FICUS_SANDBOX_RUNTIME

  beforeEach(() => {
    squadSandboxCalls = []
    lightSandboxCalls = []
    codingToolCalls = []
    squadBashCalls = []
    integrationTools = []
    automaticIntegrationTools = []
    agentSessionCreateSpy = spyOn(AgentSession, 'create').mockResolvedValue({} as AgentSession)
    getShortTermMemorySpy = spyOn(tools, 'getShortTermMemory').mockResolvedValue('')
    getCliCommandIndexSpy = spyOn(cliHelp, 'getCliCommandIndex').mockResolvedValue('cli help')
    buildActiveSchedulesPromptSpy = spyOn(prompts, 'buildActiveSchedulesPrompt').mockResolvedValue('')
    readSquadMemoryFileSpy = spyOn(memoryPaths, 'readSquadMemoryFile').mockReturnValue('')
    squadFindSpy = spyOn(Squad, 'find').mockResolvedValue({
      id: TEST_SQUAD_ID,
      name: 'Test Squad',
      purpose: 'Test purpose',
      defaultAgents: [],
      context: '',
      sandboxId: `squad_${TEST_SQUAD_ID}`,
      managerAgentId: 'manager-1',
      isMemoryEnabled: false,
      getActiveAgents: async () => [],
      getTypeContext: () => null,
    } as any)
    squadWorkerResolveSkillPathsSpy = spyOn(SquadWorkerRunner.prototype as any, 'resolveSkillPaths').mockResolvedValue(
      undefined
    )
    squadWorkerResolveExtensionPathsSpy = spyOn(
      SquadWorkerRunner.prototype as any,
      'resolveExtensionPaths'
    ).mockReturnValue(undefined)
  })

  afterEach(() => {
    agentSessionCreateSpy?.mockRestore()
    getShortTermMemorySpy?.mockRestore()
    getCliCommandIndexSpy?.mockRestore()
    buildActiveSchedulesPromptSpy?.mockRestore()
    readSquadMemoryFileSpy?.mockRestore()
    squadFindSpy?.mockRestore()
    squadWorkerResolveSkillPathsSpy?.mockRestore()
    squadWorkerResolveExtensionPathsSpy?.mockRestore()
    if (prevRuntime === undefined) delete process.env.FICUS_SANDBOX_RUNTIME
    else process.env.FICUS_SANDBOX_RUNTIME = prevRuntime
  })

  it('does not include sandbox_status on the host runtime', async () => {
    process.env.FICUS_SANDBOX_RUNTIME = 'host'
    const agent = makeTestAgent({ agentTypeId: 'worker', squadId: TEST_SQUAD_ID })
    const agentType = makeAgentType({ id: 'worker' }) as AgentType
    const runner = new TestableSquadWorkerRunner(makeExecution(agent.id), agent, agentType)

    await runner.exposeCreateSession()

    expect(capturedToolNames(agentSessionCreateSpy)).not.toContain('sandbox_status')
  })

  it('includes sandbox_status on docker-socket', async () => {
    process.env.FICUS_SANDBOX_RUNTIME = 'docker-socket'
    const agent = makeTestAgent({ agentTypeId: 'worker', squadId: TEST_SQUAD_ID })
    const agentType = makeAgentType({ id: 'worker' }) as AgentType
    const runner = new TestableSquadWorkerRunner(makeExecution(agent.id), agent, agentType)

    await runner.exposeCreateSession()

    expect(capturedToolNames(agentSessionCreateSpy)).toContain('sandbox_status')
  })
})

describe('SquadWorkerRunner typeContext injection', () => {
  let agentSessionCreateSpy: any
  let getShortTermMemorySpy: any
  let getCliCommandIndexSpy: any
  let buildActiveSchedulesPromptSpy: any
  let readSquadMemoryFileSpy: any
  let squadFindSpy: any
  let squadWorkerResolveSkillPathsSpy: any
  let squadWorkerResolveExtensionPathsSpy: any
  let spies: Array<{ mockRestore: () => void }> = []

  beforeEach(() => {
    agentSessionCreateSpy = spyOn(AgentSession, 'create').mockResolvedValue({} as any)
    getShortTermMemorySpy = spyOn(tools, 'getShortTermMemory').mockResolvedValue('')
    getCliCommandIndexSpy = spyOn(cliHelp, 'getCliCommandIndex').mockResolvedValue('cli help')
    buildActiveSchedulesPromptSpy = spyOn(prompts, 'buildActiveSchedulesPrompt').mockResolvedValue('')
    readSquadMemoryFileSpy = spyOn(memoryPaths, 'readSquadMemoryFile').mockReturnValue('')
    squadWorkerResolveSkillPathsSpy = spyOn(SquadWorkerRunner.prototype as any, 'resolveSkillPaths').mockResolvedValue(
      undefined
    )
    squadWorkerResolveExtensionPathsSpy = spyOn(
      SquadWorkerRunner.prototype as any,
      'resolveExtensionPaths'
    ).mockReturnValue(undefined)
    spies = [
      agentSessionCreateSpy,
      getShortTermMemorySpy,
      getCliCommandIndexSpy,
      buildActiveSchedulesPromptSpy,
      readSquadMemoryFileSpy,
      squadWorkerResolveSkillPathsSpy,
      squadWorkerResolveExtensionPathsSpy,
    ]
  })

  afterEach(() => {
    spies.forEach((s) => s.mockRestore())
    spies = []
    squadFindSpy?.mockRestore()
  })

  it('narrows the CLI index to the groups and commands the agent permissions allow', async () => {
    squadFindSpy = spyOn(Squad, 'find').mockResolvedValue({
      id: TEST_SQUAD_ID,
      name: 'Custom squad',
      defaultAgents: [],
      purpose: 'Deliver useful work',
      context: '',
      sandboxId: 'sbx',
      managerAgentId: 'm1',
      isMemoryEnabled: false,
      getActiveAgents: async () => [],
      getTypeContext: () => null,
    } as any)
    getCliCommandIndexSpy.mockResolvedValue('CLI-INDEX-FOR-WORKSTREAMS-READ')
    const permissions = spyOn(rbac, 'resolvePermissions').mockResolvedValue(['workstreams:read'])
    const flowContext = spyOn(workflowExecution, 'flowWorkerContext').mockResolvedValue(null)
    spies.push(permissions, flowContext)
    const agent = makeTestAgent({ agentTypeId: 'worker', squadId: TEST_SQUAD_ID })
    const runner = new TestableSquadWorkerRunner(
      makeExecution(agent.id),
      agent,
      makeAgentType({ id: 'worker', systemPrompt: '## CLI Reference\n\n{{cliHelp}}' })
    )

    await runner.exposeCreateSession()

    const systemPrompt = agentSessionCreateSpy.mock.calls[0][0].systemPrompt
    expect(permissions).toHaveBeenCalledWith(
      { type: 'agent', agentId: agent.id, squadId: TEST_SQUAD_ID },
      TEST_SQUAD_ID
    )
    expect(getCliCommandIndexSpy).toHaveBeenCalledWith(['workstreams:read'], { omitHostGroups: true })
    expect(systemPrompt).toContain('CLI-INDEX-FOR-WORKSTREAMS-READ')
  })

  it('gives generalist flow workers delivery guidance only when ready, without legacy squad routing', async () => {
    squadFindSpy = spyOn(Squad, 'find').mockResolvedValue({
      id: TEST_SQUAD_ID,
      name: 'Custom squad',
      defaultAgents: [],
      purpose: 'Deliver useful work',
      context: '',
      sandboxId: 'sbx',
      managerAgentId: 'm1',
      isMemoryEnabled: false,
      getActiveAgents: async () => [],
      getTypeContext: () => null,
    } as any)
    const flowContext = spyOn(workflowExecution, 'flowWorkerContext')
    spies.push(flowContext)
    for (const mode of ['deliverable', 'review-approval', 'reviewed-merge', 'auto-merge', 'direct-merge'] as const) {
      for (const phase of ['running', 'completion-ready'] as const) {
        flowContext.mockResolvedValue({
          participantId: 'generalist',
          workStreamId: 'ws-example',
          state: { status: phase, definition: { completion: { mode } } },
          deliveryInstructions: phase === 'completion-ready' ? flowCompletionInstructions(mode) : undefined,
        } as any)
        agentSessionCreateSpy.mockClear()
        const agent = makeTestAgent({ agentTypeId: 'worker', squadId: TEST_SQUAD_ID })
        const runner = new TestableSquadWorkerRunner(
          makeExecution(agent.id),
          agent,
          makeAgentType({ id: 'worker', systemPrompt: 'Domain expertise.' })
        )
        await runner.exposeCreateSession()
        const systemPrompt = agentSessionCreateSpy.mock.calls[0][0].systemPrompt
        expect(systemPrompt).not.toContain('LEGACY:')
        if (phase === 'running') {
          expect(systemPrompt).not.toContain('Delivery policy:')
          expect(systemPrompt).toContain('evidence as a string')
          expect(systemPrompt).toContain('paused or blocked by an open wait')
          expect(systemPrompt).toContain('deliveryInstructions from the response')
          continue
        }
        expect(systemPrompt).toMatch(new RegExp(`Delivery policy: ${mode}[.,]`))
        expect(systemPrompt).toContain('The flow, not an agent role, assigns delivery')
        expect(systemPrompt).toContain('ficus workstream finish')
        expect(systemPrompt.includes('metadata.policies.allowAutoMerge')).toBe(mode === 'auto-merge')
        expect(systemPrompt.includes('metadata.policies.allowDirectMerge')).toBe(mode === 'direct-merge')
        if (mode === 'auto-merge' || mode === 'direct-merge') {
          expect(systemPrompt).toContain('a missing flag means permission is not granted')
          expect(systemPrompt).toContain('Do not enable that policy yourself')
        }
        if (mode === 'auto-merge') {
          expect(systemPrompt).toContain('leave the PR open for a human merge')
          expect(systemPrompt).toContain('by default, do not use --admin')
          expect(systemPrompt).toContain('explicit, direct human instruction in trusted chat')
        }
        if (mode === 'direct-merge') expect(systemPrompt).toContain('authorize a revision to reviewed-merge')
        if (mode === 'deliverable') expect(systemPrompt).toContain('No PR, repository mutation, or additional reviewer')
      }
    }
  })

  it('includes global + worker type-specific context in the system prompt', async () => {
    squadFindSpy = spyOn(Squad, 'find').mockResolvedValue({
      id: TEST_SQUAD_ID,
      name: 'S',
      purpose: 'p',
      defaultAgents: [],
      context: 'GLOBAL-CTX',
      typeContext: { worker: 'WORKER-CTX' },
      sandboxId: 'sbx',
      managerAgentId: 'm1',
      isMemoryEnabled: false,
      getActiveAgents: async () => [],
      getTypeContext: (id: string) => (id === 'worker' ? 'WORKER-CTX' : null),
    } as any)

    const agent = makeTestAgent({ agentTypeId: 'worker', squadId: TEST_SQUAD_ID })
    const agentType = makeAgentType({
      id: 'worker',
      systemPrompt: 'You are a worker. {{squad.context}} wsroot:{{workspaceRoot}}/x',
    }) as AgentType
    const runner = new TestableSquadWorkerRunner(makeExecution(agent.id), agent, agentType)

    await runner.exposeCreateSession()

    const systemPrompt = agentSessionCreateSpy.mock.calls[0][0].systemPrompt
    expect(systemPrompt).toContain('GLOBAL-CTX')
    expect(systemPrompt).toContain('WORKER-CTX')
    // Current Time is removed — it changed every turn and defeated prompt caching.
    expect(systemPrompt).not.toContain('Current Time')
    // Squad Manager Agent should be omitted when there is no stable manager entry.
    expect(systemPrompt).not.toContain('Squad Manager Agent')
    // Runtime block must reach the system prompt unconditionally.
    expect(systemPrompt).toContain('squad_bash')
    expect(systemPrompt).toContain('/private')
    // {{workspaceRoot}} resolves to the namespaced shared workspace — no literal leak.
    expect(systemPrompt).toContain(`wsroot:/workspace/${TEST_SQUAD_ID}/x`)
    expect(systemPrompt).not.toContain('{{workspaceRoot}}')
  })

  it('includes only the manager in Squad Manager Agent without volatile status', async () => {
    squadFindSpy = spyOn(Squad, 'find').mockResolvedValue({
      id: TEST_SQUAD_ID,
      name: 'S',
      purpose: 'p',
      defaultAgents: [],
      context: 'GLOBAL-CTX',
      typeContext: null,
      sandboxId: 'sbx',
      managerAgentId: '11111111-0000-4000-8000-000000000001',
      isMemoryEnabled: false,
      getActiveAgents: async () => [
        {
          id: '11111111-0000-4000-8000-000000000001',
          agentTypeId: 'manager',
          metadata: { name: 'Pearl' },
          status: 'active',
        },
        {
          id: '22222222-0000-4000-8000-000000000002',
          agentTypeId: 'engineer',
          metadata: { name: 'Kestrel' },
          status: 'idle',
        },
      ],
      getTypeContext: () => null,
    } as any)

    const agent = makeTestAgent({ agentTypeId: 'worker', squadId: TEST_SQUAD_ID })
    const agentType = makeAgentType({ id: 'worker', systemPrompt: 'You are a worker.\n{{teammates}}' }) as AgentType
    const runner = new TestableSquadWorkerRunner(makeExecution(agent.id), agent, agentType)

    await runner.exposeCreateSession()

    const systemPrompt = agentSessionCreateSpy.mock.calls[0][0].systemPrompt
    expect(systemPrompt).toContain('## Squad Manager Agent')
    expect(systemPrompt).not.toContain('## Squad Teammates')
    expect(systemPrompt).toContain('- Pearl (manager) [11111111] — Manager')
    expect(systemPrompt).not.toContain('Kestrel')
    expect(systemPrompt).not.toContain('Worker')
    expect(systemPrompt).not.toContain('active')
    // The runtime contract may discuss idle exit; only teammate status is omitted.
    expect(systemPrompt).not.toContain('Kestrel (engineer)')
  })

  it('does not add Type-Specific Context section when absent', async () => {
    squadFindSpy = spyOn(Squad, 'find').mockResolvedValue({
      id: TEST_SQUAD_ID,
      name: 'S',
      purpose: 'p',
      defaultAgents: [],
      context: 'GLOBAL-CTX',
      typeContext: null,
      sandboxId: 'sbx',
      managerAgentId: 'm1',
      isMemoryEnabled: false,
      getActiveAgents: async () => [],
      getTypeContext: () => null,
    } as any)

    const agent = makeTestAgent({ agentTypeId: 'worker', squadId: TEST_SQUAD_ID })
    const agentType = makeAgentType({ id: 'worker', systemPrompt: 'You are a worker.' }) as AgentType
    const runner = new TestableSquadWorkerRunner(makeExecution(agent.id), agent, agentType)

    await runner.exposeCreateSession()

    const systemPrompt = agentSessionCreateSpy.mock.calls[0][0].systemPrompt
    expect(systemPrompt).not.toContain('Type-Specific Context')
  })
})
