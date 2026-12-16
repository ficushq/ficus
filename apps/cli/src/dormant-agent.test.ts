import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { Command } from 'commander'
import { apiDelete, apiGet, apiPost } from './client'
import { ApiRequestError } from './client-errors'
import { outputError } from './output'
import { registerAgentCommands } from './commands/agent'
import { registerInboxCommands } from './commands/inbox'
import { registerSquadCommands } from './commands/squad'
import { explainDeleteDormant, explainDormantRecipient, explainUnspawnDormant } from './dormant-agent'

const AGENT_ID = '1da91e9c-0000-4000-8000-000000000001'
const post = apiPost as ReturnType<typeof mock>
const get = apiGet as ReturnType<typeof mock>
const fail = outputError as ReturnType<typeof mock>

const dormantError = () =>
  new ApiRequestError(`Agent ${AGENT_ID.slice(0, 8)} is dormant. Re-send with wake: true`, 409, 'AGENT_DORMANT')

async function run(args: string[]): Promise<void> {
  const program = new Command()
  program.exitOverride()
  registerAgentCommands(program)
  registerInboxCommands(program)
  registerSquadCommands(program)
  await program.parseAsync(args, { from: 'user' })
}

const commands: Array<{ name: string; args: string[]; path: string }> = [
  { name: 'inbox send', args: ['inbox', 'send', AGENT_ID, 'PR merged'], path: '/api/inbox' },
  { name: 'agent message', args: ['agent', 'message', AGENT_ID, 'hello'], path: `/api/agents/${AGENT_ID}/message` },
  { name: 'agent steer', args: ['agent', 'steer', AGENT_ID, 'hello'], path: `/api/agents/${AGENT_ID}/steer` },
  {
    name: 'agent follow-up',
    args: ['agent', 'follow-up', AGENT_ID, 'hello'],
    path: `/api/agents/${AGENT_ID}/follow-up`,
  },
]

describe('sending to a dormant agent', () => {
  beforeEach(() => {
    post.mockReset()
    get.mockReset()
    fail.mockClear()
  })

  afterEach(() => {
    // Restore the preload defaults for later files.
    post.mockReset().mockImplementation(() => Promise.resolve({}))
    get.mockReset().mockImplementation(() => Promise.resolve({}))
  })

  for (const { name, args, path } of commands) {
    it(`${name} explains the refusal and points at --wake`, async () => {
      post.mockRejectedValue(dormantError())
      get.mockResolvedValue({ id: AGENT_ID, metadata: { name: 'Engineer 3' } })

      await run(args)

      expect(post.mock.calls[0]?.[0]).toBe(path)
      expect(post.mock.calls[0]?.[1]).not.toHaveProperty('wake')
      expect(get).toHaveBeenCalledWith(`/api/agents/${AGENT_ID}`)
      expect(fail).toHaveBeenCalledTimes(1)
      expect((fail.mock.calls[0]?.[0] as Error).message).toBe(
        'Agent 1da91e9c (Engineer 3) is dormant. Its work is finished; sending will wake it and restart its sandbox. ' +
          'Re-run with --wake to send anyway.'
      )
    })

    it(`${name} --wake asks the server to wake the agent`, async () => {
      post.mockResolvedValue({ id: 'message-12345678', success: true })

      await run([...args, '--wake'])

      expect(post.mock.calls[0]?.[0]).toBe(path)
      expect(post.mock.calls[0]?.[1]).toMatchObject({ wake: true })
      expect(fail).not.toHaveBeenCalled()
    })

    it(`${name} documents --wake in its help`, () => {
      const program = new Command()
      registerAgentCommands(program)
      registerInboxCommands(program)
      const [group, sub] = args
      const command = program.commands.find((c) => c.name() === group)?.commands.find((c) => c.name() === sub)
      expect(command?.options.find((option) => option.long === '--wake')?.description).toContain('dormant')
      expect(command?.description()).toContain('--wake')
    })
  }
})

describe('explainDormantRecipient', () => {
  beforeEach(() => get.mockReset())
  afterEach(() => get.mockReset().mockImplementation(() => Promise.resolve({})))

  it('falls back to the id when the caller cannot read the agent', async () => {
    get.mockRejectedValue(new ApiRequestError('Forbidden', 403))
    const explained = (await explainDormantRecipient(dormantError(), AGENT_ID)) as Error
    expect(explained.message).toStartWith('Agent 1da91e9c is dormant.')
    expect(explained.message).toContain('--wake')
  })

  it('passes other errors through unchanged', async () => {
    const terminated = new ApiRequestError('Agent is terminated', 409, 'AGENT_TERMINATED')
    const plain = new Error('network down')
    expect(await explainDormantRecipient(terminated, AGENT_ID)).toBe(terminated)
    expect(await explainDormantRecipient(plain, AGENT_ID)).toBe(plain)
    expect(get).not.toHaveBeenCalled()
  })
})

describe('delete and unspawn of a dormant agent point at remove-dormant', () => {
  const del = apiDelete as ReturnType<typeof mock>
  const hint = `ficus agent remove-dormant ${AGENT_ID} --dry-run`

  beforeEach(() => {
    get.mockReset()
    del.mockReset()
    fail.mockClear()
  })

  afterEach(() => {
    get.mockReset().mockImplementation(() => Promise.resolve({}))
    del.mockReset().mockImplementation(() => Promise.resolve({}))
  })

  it('agent delete adds the step when the refused squad agent is dormant', async () => {
    del.mockRejectedValue(new ApiRequestError('Agent is assigned to a squad', 400))
    get.mockResolvedValue({ id: AGENT_ID, status: 'dormant' })

    await run(['agent', 'delete', AGENT_ID.slice(0, 8)])

    expect(get).toHaveBeenCalledWith(`/api/agents/${AGENT_ID.slice(0, 8)}`)
    const message = (fail.mock.calls[0]?.[0] as Error).message
    expect(message).toStartWith('Agent is assigned to a squad. Agent 1da91e9c is dormant.')
    expect(message).toContain(hint)
    expect(message).toContain('system:cleanup')
  })

  it('agent delete keeps the server error for an agent that is not dormant', async () => {
    const refused = new ApiRequestError('Agent is assigned to a squad', 400)
    del.mockRejectedValue(refused)
    get.mockResolvedValue({ id: AGENT_ID, status: 'idle' })

    await run(['agent', 'delete', AGENT_ID])

    expect(fail.mock.calls[0]?.[0]).toBe(refused)
  })

  it('squad unspawn explains AGENT_ALREADY_DORMANT and points at remove-dormant', async () => {
    get.mockResolvedValue({ id: AGENT_ID, squadId: 'squad-1', status: 'dormant' })
    del.mockRejectedValue(new ApiRequestError('Agent is already dormant', 409, 'AGENT_ALREADY_DORMANT'))
    const exited = new Error('CLI exited')
    const exit = spyOn(process, 'exit').mockImplementation(() => {
      throw exited
    })
    try {
      await expect(run(['squad', 'unspawn', AGENT_ID])).rejects.toBe(exited)
    } finally {
      exit.mockRestore()
    }

    expect(del).toHaveBeenCalledWith(`/api/squads/squad-1/agents/${AGENT_ID}`)
    const message = (fail.mock.calls[0]?.[0] as Error).message
    expect(message).toStartWith('Agent 1da91e9c is already dormant:')
    expect(message).toContain(hint)
  })

  it('passes other errors through unchanged', async () => {
    const terminated = new ApiRequestError('Agent is terminated', 409, 'AGENT_TERMINATED')
    const notFound = new ApiRequestError('Agent not found', 404)
    expect(explainUnspawnDormant(terminated, AGENT_ID)).toBe(terminated)
    expect(await explainDeleteDormant(notFound, AGENT_ID)).toBe(notFound)
    expect(get).not.toHaveBeenCalled()
  })

  it('agent delete keeps the server error when the agent cannot be read', async () => {
    const refused = new ApiRequestError('Agent is assigned to a squad', 400)
    get.mockRejectedValue(new ApiRequestError('Forbidden', 403))
    expect(await explainDeleteDormant(refused, AGENT_ID)).toBe(refused)
  })
})
