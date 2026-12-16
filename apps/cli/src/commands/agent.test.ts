import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { Command } from 'commander'
import { apiGet, apiPatch, apiPost } from '../client'
import { output, outputError, setOutputOptions } from '../output'
import { registerAgentCommands } from './agent'

describe('ficus agent model subcommand', () => {
  beforeEach(() => {
    ;(apiPatch as ReturnType<typeof mock>).mockClear()
    ;(apiPost as ReturnType<typeof mock>).mockClear()
    ;(outputError as ReturnType<typeof mock>).mockClear()
    ;(apiPatch as ReturnType<typeof mock>).mockResolvedValue({
      id: '33333333-3333-4333-8333-333333333333',
      modelOverride: null,
      configuredModel: 'anthropic:claude-sonnet-4-5',
    })
  })

  afterEach(() => {
    mock.restore()
  })

  async function run(args: string[]): Promise<void> {
    const program = new Command()
    program.exitOverride()
    program.option('--json')
    program.option('--quiet')
    program.hook('preAction', (command) => setOutputOptions(command.optsWithGlobals()))
    registerAgentCommands(program)
    await program.parseAsync(['--quiet', ...args], { from: 'user' })
  }

  it('patches modelOverride with the spec for `ficus agent model <id> <spec>`', async () => {
    await run(['agent', 'model', 'agent-123', 'zai:glm-5.2:high'])

    expect(apiPatch).toHaveBeenCalledWith('/api/agents/agent-123', {
      modelOverride: 'zai:glm-5.2:high',
    })
  })

  it('accepts a comma-separated fallback priority list', async () => {
    await run(['agent', 'model', 'agent-123', 'zai:glm-5.2:high,anthropic:claude-sonnet-4-5'])

    expect(apiPatch).toHaveBeenCalledWith('/api/agents/agent-123', {
      modelOverride: 'zai:glm-5.2:high,anthropic:claude-sonnet-4-5',
    })
  })

  it('clears both overrides with --clear', async () => {
    await run(['agent', 'model', 'agent-123', '--clear'])

    expect(apiPatch).toHaveBeenCalledWith('/api/agents/agent-123', { modelOverride: null, tierOverride: null })
  })

  it('supports the -c short flag for --clear', async () => {
    await run(['agent', 'model', 'agent-123', '-c'])

    expect(apiPatch).toHaveBeenCalledWith('/api/agents/agent-123', { modelOverride: null, tierOverride: null })
  })

  it('sets a tier override with --tier', async () => {
    await run(['agent', 'model', 'agent-123', '--tier', 'deep'])

    expect(apiPatch).toHaveBeenCalledWith('/api/agents/agent-123', { tierOverride: 'deep' })
    expect(apiPost).not.toHaveBeenCalled()
  })

  it('errors when both a spec and --tier are provided', async () => {
    await run(['agent', 'model', 'agent-123', 'zai:glm-5.2:high', '--tier', 'deep'])

    expect(outputError).toHaveBeenCalled()
    expect(apiPatch).not.toHaveBeenCalled()
  })

  it('errors when --clear is combined with --tier', async () => {
    await run(['agent', 'model', 'agent-123', '--tier', 'deep', '--clear'])

    expect(outputError).toHaveBeenCalled()
    expect(apiPatch).not.toHaveBeenCalled()
  })

  it('--now saves the change and then switches immediately', async () => {
    ;(apiPost as ReturnType<typeof mock>).mockResolvedValue({ code: 'switched', message: 'Switched to x.' })

    await run(['agent', 'model', 'agent-123', '--tier', 'deep', '--now'])

    expect(apiPatch).toHaveBeenCalledWith('/api/agents/agent-123', { tierOverride: 'deep' })
    expect(apiPost).toHaveBeenCalledWith('/api/agents/agent-123/model/apply', {})
  })

  it('--now alone switches to the configured model without changing it', async () => {
    ;(apiPost as ReturnType<typeof mock>).mockResolvedValue({ code: 'unchanged', message: 'Already on x.' })

    await run(['agent', 'model', 'agent-123', '--now'])

    expect(apiPatch).not.toHaveBeenCalled()
    expect(apiPost).toHaveBeenCalledWith('/api/agents/agent-123/model/apply', {})
  })

  it('errors when neither a spec nor --clear is provided', async () => {
    await run(['agent', 'model', 'agent-123'])

    expect(outputError).toHaveBeenCalled()
    expect(apiPatch).not.toHaveBeenCalled()
  })

  it('errors when both a spec and --clear are provided', async () => {
    await run(['agent', 'model', 'agent-123', 'zai:glm-5.2:high', '--clear'])

    expect(outputError).toHaveBeenCalled()
    expect(apiPatch).not.toHaveBeenCalled()
  })
})

describe('ficus agent active subcommand', () => {
  afterEach(() => mock.restore())

  it('prints the generic waiting-sandbox API response including sanitized recovery status', async () => {
    const response = {
      active: true,
      executionId: 'exec-1',
      status: 'waiting-sandbox',
      sandboxRecovery: {
        reason: 'capacity',
        nextAttemptAt: '2026-08-09T00:00:05.000Z',
        deadlineAt: '2026-08-09T00:15:00.000Z',
        attemptCount: 1,
        maxAttempts: 8,
      },
    }
    ;(apiGet as ReturnType<typeof mock>).mockResolvedValue(response)
    ;(output as ReturnType<typeof mock>).mockClear()
    const program = new Command()
    program.exitOverride()
    registerAgentCommands(program)

    await program.parseAsync(['agent', 'active', 'agent-1'], { from: 'user' })

    expect(apiGet).toHaveBeenCalledWith('/api/agents/agent-1/active')
    expect(output).toHaveBeenCalledWith(response)
  })
})

describe('ficus agent worker-log', () => {
  it('names each tool call by the toolName stored on the message block', async () => {
    const get = apiGet as ReturnType<typeof mock>
    get.mockReset().mockImplementation(async (path: string) =>
      path.startsWith('/api/agents/agent-1/messages')
        ? {
            messages: [
              {
                createdAt: '2026-09-29T04:53:35.000Z',
                content: '',
                metadata: {
                  content: [
                    {
                      type: 'tool_use',
                      toolCall: {
                        toolName: 'delegate_task',
                        args: '{"request":"audit"}',
                        result: '{"delivered":true}',
                      },
                    },
                  ],
                },
              },
            ],
            pagination: {},
          }
        : { metadata: { name: 'Assistant' }, agentTypeId: 'assistant' }
    )
    const lines: string[] = []
    const log = spyOn(console, 'log').mockImplementation((line?: unknown) => void lines.push(String(line ?? '')))
    try {
      const program = new Command().exitOverride()
      registerAgentCommands(program)
      await program.parseAsync(['agent', 'worker-log', 'agent-1'], { from: 'user' })
    } finally {
      log.mockRestore()
      get.mockReset().mockResolvedValue({})
    }
    expect(lines.some((line) => line.endsWith('🔧 delegate_task'))).toBe(true)
    expect(lines.some((line) => line.includes('undefined'))).toBe(false)
  })
})

describe('typed standalone recovery', () => {
  it('sends a versioned decision and rejects free-text input', async () => {
    ;(apiPost as ReturnType<typeof mock>).mockClear()
    ;(outputError as ReturnType<typeof mock>).mockClear()
    const run = async (args: string[]) => {
      const program = new Command().exitOverride()
      registerAgentCommands(program)
      await program.parseAsync(['agent', 'recovery', 'agent-1', 'record-1', ...args], { from: 'user' })
    }
    await run(['--content', JSON.stringify({ action: 'continue', expectedVersion: 7 })])
    expect(apiPost).toHaveBeenCalledWith('/api/agents/agent-1/recoveries/record-1/input', {
      action: 'continue',
      expectedVersion: 7,
    })
    ;(apiPost as ReturnType<typeof mock>).mockClear()
    await run(['--content', JSON.stringify({ message: 'please continue' })])
    expect(apiPost).not.toHaveBeenCalled()
    expect(outputError).toHaveBeenCalled()
  })

  it('names the stream wait command for a stream recovery and keeps not-found for a missing one', async () => {
    const { ApiRequestError } = await import('../client-errors')
    const post = apiPost as ReturnType<typeof mock>
    const failed = outputError as ReturnType<typeof mock>
    const run = async (recoveryId: string) => {
      const program = new Command().exitOverride()
      registerAgentCommands(program)
      await program.parseAsync(
        [
          'agent',
          'recovery',
          'agent-1',
          recoveryId,
          '--content',
          JSON.stringify({ action: 'stop', expectedVersion: 4 }),
        ],
        { from: 'user' }
      )
      return (failed.mock.calls.at(-1)![0] as Error).message
    }
    const streamRecovery = (waitId: string | null) =>
      new ApiRequestError(
        "This recovery belongs to a work stream; decide it through that stream's recovery wait",
        409,
        'stream_recovery',
        {
          error: "This recovery belongs to a work stream; decide it through that stream's recovery wait",
          code: 'stream_recovery',
          workStreamId: 'ws-1',
          waitId,
        }
      )
    try {
      post.mockRejectedValueOnce(streamRecovery('wait-1'))
      expect(await run('record-1')).toContain(
        `ficus workstream resolve-input ws-1 wait-1 --content '{"action":"stop","expectedVersion":4}'`
      )
      // A value with an apostrophe still pastes: the shell hands resolve-input the exact JSON.
      const decision = { action: 'provide', expectedVersion: 4, value: "it's ready" }
      post.mockRejectedValueOnce(streamRecovery('wait-1'))
      const program = new Command().exitOverride()
      registerAgentCommands(program)
      await program.parseAsync(['agent', 'recovery', 'agent-1', 'record-1', '--content', JSON.stringify(decision)], {
        from: 'user',
      })
      const hint = (failed.mock.calls.at(-1)![0] as Error).message
      const argument = hint.slice(hint.indexOf('--content ') + '--content '.length)
      const echoed = Bun.spawnSync(['sh', '-c', `printf %s ${argument}`]).stdout.toString()
      expect(JSON.parse(echoed)).toEqual(decision)
      // Not exposed yet: no wait id to name, so say where it will appear.
      post.mockRejectedValueOnce(streamRecovery(null))
      const pending = await run('record-1')
      expect(pending).toContain('No wait of work stream ws-1 carries it yet')
      expect(pending).not.toContain('resolve-input ws-1')
      // A missing or foreign record stays a plain not-found error.
      const missing = new ApiRequestError('Standalone recovery not found', 404, 'Standalone recovery not found', {
        error: 'Standalone recovery not found',
      })
      post.mockRejectedValueOnce(missing)
      await run('record-2')
      expect(failed.mock.calls.at(-1)![0]).toBe(missing)
    } finally {
      post.mockReset().mockResolvedValue({})
    }
  })
})

describe('ficus agent messages help', () => {
  it('says where a human message names its sender', () => {
    const program = new Command()
    registerAgentCommands(program)
    const messages = program.commands
      .find((command) => command.name() === 'agent')!
      .commands.find((command) => command.name() === 'messages')!
    const help = messages.helpInformation().replace(/\s+/g, ' ')
    expect(help).toContain('metadata.sender')
    expect(help).toContain('userId is the stable address, name is for display only')
  })
})
