import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { Command } from 'commander'
import { apiGet, apiPost } from '../client'
import { ApiRequestError } from '../client-errors'
import { output, outputError, setOutputOptions } from '../output'
import { registerAgentCommands } from './agent'
import {
  confirmRemovalOnTerminal,
  describeRemoval,
  formatRemovalPreview,
  parseAgentIds,
  runRemoveDormant,
  type DormantRemovalTarget,
} from './agent-remove-dormant'

const NOW = Date.parse('2026-12-16T12:00:00.000Z')
const DORMANT_AT = '2026-12-13T12:00:00.000Z'
const DORMANT_MS = Date.parse(DORMANT_AT)
const SQUAD = 'aaaaaaaa-0000-4000-8000-000000000001'
const REMOVE_PATH = '/api/system/storage/dormant-agents/remove'

/** Synthetic agent with a predictable id: 1 -> 10000001-0000-4000-8000-000000000001. */
function agentId(n: number): string {
  return `1${String(n).padStart(7, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`
}

function agent(n: number, overrides: Record<string, unknown> = {}) {
  return {
    id: agentId(n),
    agentTypeId: 'engineer',
    squadId: SQUAD,
    parentAgentId: null,
    status: 'dormant',
    dormantAt: DORMANT_AT,
    metadata: { name: `Engineer ${n}` },
    context: null,
    ...overrides,
  }
}

const channelConsultant = (n: number, metadata: Record<string, unknown> = {}) =>
  agent(n, {
    agentTypeId: 'consultant',
    context: { channelInstance: { id: 'channel-1' } },
    metadata: { name: `Consultant ${n}`, ...metadata },
  })

const apiGetMock = apiGet as ReturnType<typeof mock>
const apiPostMock = apiPost as ReturnType<typeof mock>
const outputMock = output as ReturnType<typeof mock>
const outputErrorMock = outputError as ReturnType<typeof mock>

/** Serve GET /api/agents/:id from a fixed set; anything else is a 404. */
function serveAgents(...agents: Array<ReturnType<typeof agent>>) {
  apiGetMock.mockImplementation(async (path: string) => {
    const wanted = decodeURIComponent(path.replace('/api/agents/', ''))
    const found = agents.find((candidate) => candidate.id.startsWith(wanted))
    if (!found) throw new ApiRequestError('Agent not found', 404)
    return found
  })
}

/** Echo the server: every requested id is accepted. */
function acceptAll() {
  apiPostMock.mockImplementation(async (_path: string, body: { agentIds: string[] }) => ({
    accepted: body.agentIds,
    skipped: [],
  }))
}

async function run(args: string[]): Promise<void> {
  const program = new Command()
  program.exitOverride()
  program.option('--json')
  program.hook('preAction', (command) => setOutputOptions(command.optsWithGlobals()))
  registerAgentCommands(program)
  await program.parseAsync(args, { from: 'user' })
}

describe('agent remove-dormant CLI', () => {
  let stderr: ReturnType<typeof spyOn>

  beforeEach(() => {
    apiGetMock.mockReset()
    apiPostMock.mockReset()
    outputMock.mockClear()
    outputErrorMock.mockClear()
    stderr = spyOn(process.stderr, 'write').mockImplementation(() => true)
  })

  afterEach(() => {
    stderr.mockRestore()
    process.exitCode = 0
    // Restore the preload defaults for later files.
    apiGetMock.mockReset().mockImplementation(() => Promise.resolve({}))
    apiPostMock.mockReset().mockImplementation(() => Promise.resolve({}))
  })

  it('--dry-run shows the agent, its box and the .private archive, and never sends a removal', async () => {
    serveAgents(agent(1))
    await run(['agent', 'remove-dormant', agentId(1), '--dry-run'])
    expect(apiGetMock).toHaveBeenCalledWith(`/api/agents/${agentId(1)}`)
    expect(apiPostMock).not.toHaveBeenCalled()
    const [data, text] = outputMock.mock.calls[0]!
    expect(data).toMatchObject({
      dryRun: true,
      agents: [{ id: agentId(1), eligible: true, removal: 'remove', box: `agent_${agentId(1)}` }],
    })
    expect(text).toContain('Would remove 1 dormant agent:')
    expect(text).toContain('10000001  Engineer 1 (engineer, squad aaaaaaaa, dormant')
    expect(text).toContain('The agent is terminated: it can no longer be woken.')
    expect(text).toContain(`Its personal box agent_${agentId(1)} is removed`)
    expect(text).toContain('private folder (.private) is archived')
    expect(text).toContain('Dry run; nothing was changed.')
    expect(process.exitCode ?? 0).toBe(0)
  })

  it('--dry-run reports ineligible agents with the reason and exits non-zero', async () => {
    serveAgents(agent(1, { status: 'idle', dormantAt: null }), agent(2))
    await run(['agent', 'remove-dormant', agentId(1), agentId(2), '--dry-run'])
    expect(apiPostMock).not.toHaveBeenCalled()
    const text = outputMock.mock.calls[0]![1] as string
    expect(text).toContain('Not eligible, so nothing is sent for it:')
    expect(text).toContain('Only dormant agents can be removed now; this one is idle.')
    expect(process.exitCode).toBe(1)
  })

  it('removes after --yes, resolving a prefix to the full id the endpoint needs', async () => {
    serveAgents(agent(1))
    acceptAll()
    await run(['agent', 'remove-dormant', agentId(1).slice(0, 8), '--yes'])
    expect(apiPostMock).toHaveBeenCalledWith(REMOVE_PATH, { agentIds: [agentId(1)] })
    const [data, text] = outputMock.mock.calls[0]!
    expect(data).toMatchObject({ dryRun: false, accepted: [agentId(1)], skipped: [] })
    expect(text).toContain(`Queued 1 dormant agent for removal: ${agentId(1)}`)
    expect(process.exitCode ?? 0).toBe(0)
  })

  it('sends only eligible agents and reports the rest as skipped with a non-zero exit', async () => {
    serveAgents(agent(1), agent(2, { agentTypeId: 'manager' }))
    acceptAll()
    await run(['agent', 'remove-dormant', agentId(1), agentId(2), agentId(9), '--yes'])
    expect(apiPostMock).toHaveBeenCalledWith(REMOVE_PATH, { agentIds: [agentId(1)] })
    const data = outputMock.mock.calls[0]![0] as { skipped: Array<{ id: string; reason: string }> }
    expect(data.skipped).toEqual([
      { id: agentId(2), reason: 'manager agents are not removed from here.' },
      { id: agentId(9), reason: 'Agent not found.' },
    ])
    expect(process.exitCode).toBe(1)
  })

  it("passes the server's own skips through (it re-checks every agent)", async () => {
    serveAgents(agent(1))
    apiPostMock.mockResolvedValue({
      accepted: [],
      skipped: [{ id: agentId(1), reason: 'Only dormant agents can be removed now.' }],
    })
    await run(['agent', 'remove-dormant', agentId(1), '--yes'])
    const text = outputMock.mock.calls[0]![1] as string
    expect(text).toContain(`${agentId(1)}: Only dormant agents can be removed now.`)
    expect(text).not.toContain('Queued')
    expect(process.exitCode).toBe(1)
  })

  it('refuses with a clear error and sends nothing when no agent is eligible', async () => {
    serveAgents(agent(1, { status: 'running', dormantAt: null }))
    await run(['agent', 'remove-dormant', agentId(1), '--yes'])
    expect(apiPostMock).not.toHaveBeenCalled()
    const message = (outputErrorMock.mock.calls[0]![0] as Error).message
    expect(message).toStartWith('Nothing to remove; no agent was changed.')
    expect(message).toContain('this one is running')
  })

  it('asks for confirmation and changes nothing when declined', async () => {
    serveAgents(agent(1))
    const confirm = mock(() => false)
    const code = await runRemoveDormant([agentId(1)], {}, { confirm })
    expect(confirm).toHaveBeenCalledWith('Remove 1 dormant agent? This cannot be undone.')
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('Would remove 1 dormant agent:'))
    expect(apiPostMock).not.toHaveBeenCalled()
    expect(outputMock.mock.calls[0]![0]).toMatchObject({ dryRun: false, aborted: true })
    expect(code).toBe(0)
  })

  it('removes after a yes at the prompt', async () => {
    serveAgents(agent(1), agent(2))
    acceptAll()
    const code = await runRemoveDormant([agentId(1), agentId(2)], {}, { confirm: () => true })
    expect(apiPostMock).toHaveBeenCalledWith(REMOVE_PATH, { agentIds: [agentId(1), agentId(2)] })
    expect(code).toBe(0)
  })

  it('refuses to remove without a terminal unless --yes is passed', async () => {
    serveAgents(agent(1))
    await expect(
      runRemoveDormant([agentId(1)], {}, { confirm: (q) => confirmRemovalOnTerminal(q, false) })
    ).rejects.toThrow('Refusing to remove dormant agents without confirmation: pass --yes')
    expect(apiPostMock).not.toHaveBeenCalled()
  })

  it('names the missing system:cleanup permission on 403', async () => {
    serveAgents(agent(1))
    apiPostMock.mockRejectedValue(new ApiRequestError('Forbidden', 403))
    await run(['agent', 'remove-dormant', agentId(1), '--yes'])
    expect((outputErrorMock.mock.calls[0]![0] as Error).message).toBe(
      'Forbidden: removing dormant agents needs the instance-wide system:cleanup permission'
    )
  })

  it('rejects short ids and --yes with --dry-run before calling the API', async () => {
    await run(['agent', 'remove-dormant', '1000000', '--dry-run'])
    await run(['agent', 'remove-dormant', agentId(1), '--dry-run', '--yes'])
    expect(apiGetMock).not.toHaveBeenCalled()
    expect(outputErrorMock.mock.calls.map((call) => (call[0] as Error).message)).toEqual([
      '1000000: use a full agent id or an id prefix of at least 8 characters',
      '--yes does not apply to --dry-run, which never removes anything',
    ])
  })

  it('does not send an agent the caller cannot read', async () => {
    apiGetMock.mockRejectedValue(new ApiRequestError('Forbidden', 403))
    await run(['agent', 'remove-dormant', agentId(1), '--dry-run'])
    expect(apiPostMock).not.toHaveBeenCalled()
    expect(outputMock.mock.calls[0]![0]).toMatchObject({
      agents: [{ id: agentId(1), eligible: false, reason: 'You cannot read this agent, so it was not checked.' }],
    })
    expect(process.exitCode).toBe(1)
  })

  it('counts two prefixes of the same agent once', async () => {
    serveAgents(agent(1))
    acceptAll()
    await run(['agent', 'remove-dormant', agentId(1), agentId(1).slice(0, 10), '--yes'])
    expect(apiPostMock).toHaveBeenCalledWith(REMOVE_PATH, { agentIds: [agentId(1)] })
  })

  it('lists the command with system:cleanup in its help', () => {
    const program = new Command()
    registerAgentCommands(program)
    const command = program.commands
      .find((c) => c.name() === 'agent')
      ?.commands.find((c) => c.name() === 'remove-dormant')
    expect(command?.description()).toContain('system:cleanup')
    expect(command?.options.map((option) => option.long)).toEqual(['--dry-run', '--yes'])
  })
})

describe('describeRemoval', () => {
  it('mirrors the server eligibility rules', () => {
    const reasons = [
      agent(1, { agentTypeId: 'assistant' }),
      agent(2, { status: 'terminated' }),
      agent(3, { dormantAt: null }),
      channelConsultant(4, { dormantStorageReclaimedAt: DORMANT_MS }),
    ].map((candidate) => describeRemoval(candidate).reason)
    expect(reasons).toEqual([
      'assistant agents are not removed from here.',
      'Only dormant agents can be removed now; this one is terminated.',
      'It has no recorded dormancy start, so it cannot be removed now.',
      'Its storage is already freed; channel agents stay dormant so a new message can wake them.',
    ])
  })

  it('frees a channel consultant’s storage instead of removing it', () => {
    const target = describeRemoval(channelConsultant(1))
    expect(target).toMatchObject({ eligible: true, removal: 'free-storage', box: `agent_${agentId(1)}` })
    expect(formatRemovalPreview([target], NOW)).toContain(
      'Channel agent: only its storage is freed. It stays dormant, and a new channel message wakes it.'
    )
  })

  it('a reclaim stamp from an earlier dormancy does not block a new one', () => {
    const target = describeRemoval(channelConsultant(1, { dormantStorageReclaimedAt: DORMANT_MS - 86_400_000 }))
    expect(target.eligible).toBe(true)
  })

  it('a subagent has no personal box to remove', () => {
    const target = describeRemoval(agent(1, { agentTypeId: 'subagent', parentAgentId: agentId(2) }))
    expect(target.box).toBeNull()
    expect(formatRemovalPreview([target], NOW)).toContain('It has no personal box of its own')
  })

  it('notes a removal that was already requested for this dormancy', () => {
    const target = describeRemoval(agent(1, { metadata: { removeNowDormantAt: DORMANT_MS } }))
    expect(target.alreadyQueued).toBe(true)
    expect(formatRemovalPreview([target], NOW)).toContain('Removal was already requested')
  })
})

describe('parseAgentIds', () => {
  it('trims, drops duplicates and caps the count at the endpoint limit', () => {
    expect(parseAgentIds([` ${agentId(1)} `, agentId(1)])).toEqual([agentId(1)])
    expect(() => parseAgentIds(['  '])).toThrow('Pass at least one agent id')
    expect(() => parseAgentIds(Array.from({ length: 501 }, (_, n) => agentId(n)))).toThrow(
      'At most 500 agents can be removed at once'
    )
  })
})

describe('formatRemovalPreview', () => {
  it('shows an agent that could not be read by its id only', () => {
    const unreadable: DormantRemovalTarget = {
      id: '12345678',
      name: null,
      agentTypeId: null,
      squadId: null,
      status: null,
      dormantAt: null,
      eligible: false,
      reason: 'You cannot read this agent, so it was not checked.',
      box: null,
    }
    expect(formatRemovalPreview([unreadable], NOW)).toBe(
      'Not eligible, so nothing is sent for it:\n  12345678: You cannot read this agent, so it was not checked.'
    )
  })
})
