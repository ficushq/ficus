import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { Command } from 'commander'
import type { SquadMessageSearchResult } from '@ficus/shared'
import { apiGet } from '../client'
import { isJsonMode, output, outputError } from '../output'
import { registerSquadSearchCommand } from './squad-search'

const get = apiGet as ReturnType<typeof mock>

const hit = (id: string, agentName: string | null): SquadMessageSearchResult => ({
  id,
  createdAt: '2026-11-27T07:00:00.000Z',
  role: 'assistant',
  sender: null,
  source: null,
  isSystem: false,
  match: { field: 'tool_result', toolName: 'bash', toolCallId: 'c1' },
  snippet: { text: 'exit code 1', truncatedStart: true, truncatedEnd: false, highlights: [] },
  newerCount: 0,
  agent: { id: '12345678-0000-4000-8000-000000000000', name: agentName, agentTypeId: 'engineer' },
})

async function run(args: string[]): Promise<string[]> {
  const lines: string[] = []
  const log = spyOn(console, 'log').mockImplementation((line?: unknown) => void lines.push(String(line ?? '')))
  try {
    const program = new Command().exitOverride()
    registerSquadSearchCommand(program)
    await program.parseAsync(args, { from: 'user' })
  } finally {
    log.mockRestore()
  }
  return lines
}

beforeEach(() => {
  get.mockReset()
  ;(output as ReturnType<typeof mock>).mockClear()
  ;(outputError as ReturnType<typeof mock>).mockClear()
  ;(isJsonMode as ReturnType<typeof mock>).mockReturnValue(false)
})

afterEach(() => {
  get.mockReset().mockResolvedValue({})
})

describe('ficus squad search-messages', () => {
  it('searches text and tool calls by default and names the agent of each hit', async () => {
    get.mockResolvedValue({ results: [hit('m2', 'Juniper'), hit('m1', null)], nextCursor: 'next-1' })
    expect(await run(['search-messages', 'squad-1', 'exit', 'code'])).toEqual([
      'm2 2026-11-27T07:00:00.000Z Juniper [12345678] assistant bash result: …exit code 1',
      'm1 2026-11-27T07:00:00.000Z engineer [12345678] assistant bash result: …exit code 1',
      '\nMore matches: add --cursor next-1',
    ])
    expect(get).toHaveBeenCalledWith('/api/squads/squad-1/messages/search?q=exit+code&in=all')
  })

  it('passes every filter through', async () => {
    get.mockResolvedValue({ results: [], nextCursor: null })
    const filters = { in: 'text', role: 'human', before: '2026-11-27', after: '2026-11-01', limit: '5', cursor: 'abc' }
    const args = Object.entries(filters).flatMap(([name, value]) => [`--${name}`, value])
    expect(await run(['grep', 'squad-1', 'x', ...args])).toEqual(['No more matches'])
    const params = new URL(get.mock.calls[0][0] as string, 'http://x').searchParams
    expect(Object.fromEntries(params)).toEqual({ q: 'x', ...filters })
  })

  it('does not report "no matches" for a search that ran out of time', async () => {
    get.mockResolvedValue({ results: [], nextCursor: 'c2', searchedBackTo: '2026-11-01T00:00:00.000000Z' })
    const [line, ...rest] = await run(['search-messages', 'squad-1', 'x'])
    expect(rest).toEqual([])
    expect(line).toBe(
      'No matches yet. Searched back to 2026-11-01T00:00:00.000000Z. Keep searching older messages: add --cursor c2'
    )
  })

  it('prints the whole response with --raw', async () => {
    const response = { results: [hit('m1', 'Juniper')], nextCursor: null }
    get.mockResolvedValue(response)
    expect(await run(['search-messages', 'squad-1', 'x', '--raw'])).toEqual([])
    expect(output).toHaveBeenCalledWith(response)
  })

  it('rejects a bad filter before calling the API', async () => {
    await run(['search-messages', 'squad-1', 'x', '--in', 'thinking'])
    await run(['search-messages', 'squad-1', 'x', '--limit', '51'])
    expect(outputError).toHaveBeenCalledTimes(2)
    expect(get).not.toHaveBeenCalled()
  })
})
