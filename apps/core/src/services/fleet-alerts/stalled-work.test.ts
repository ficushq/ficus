import { describe, expect, test } from 'bun:test'
import type { ContentBlock } from '@ficus/shared'
import { TOOL_DEADLINE_MARGIN_MS } from '../../tools/tool-deadline'
import { OVERDUE_TOOL_CALL_GRACE_MS, overdueCall } from './overdue-tool-calls'
import { MAX_NAMED_STALLED_WORK, parseStalledWork, stalledWorkBefore, stalledWorkDetails } from './stalled-work'

const call = (toolName: string, args: unknown, result = ''): ContentBlock => ({
  type: 'tool_use',
  id: toolName,
  toolCall: { toolCallId: `${toolName}-id`, toolName, args: JSON.stringify(args), result, isError: false },
})
const margin = TOOL_DEADLINE_MARGIN_MS + OVERDUE_TOOL_CALL_GRACE_MS

describe('overdue tool calls', () => {
  test("a call is overdue only well past its own limit, so an hour's command is not", () => {
    expect(overdueCall([call('squad_bash', { command: 'x' })], 180_000 + margin)).toBeUndefined()
    expect(overdueCall([call('squad_bash', { command: 'x' })], 180_000 + margin + 1)?.toolName).toBe('squad_bash')
    expect(overdueCall([call('bash', { command: 'x', timeout: 3600 })], 3_600_000 + margin)).toBeUndefined()
  })

  test('a timeout the model sent as text counts, as it does when the command runs', () => {
    const calls = [call('squad_bash', { command: 'make', timeout: '3600' })]
    expect(overdueCall(calls, 3_600_000 + margin)).toBeUndefined()
    expect(overdueCall(calls, 3_600_000 + margin + 1)).toBeDefined()
    expect(overdueCall([call('squad_bash', { command: 'make', timeout: 'soon' })], 180_000 + margin + 1)).toBeDefined()
  })

  test('answered calls, and messages with a call that has no known limit, are never overdue', () => {
    const day = 24 * 60 * 60_000
    expect(overdueCall([call('bash', {}, 'done')], day)).toBeUndefined()
    expect(overdueCall([call('ask_human', {}), call('bash', {})], day)).toBeUndefined()
    expect(overdueCall(null, day)).toBeUndefined()
  })

  test('calls of one message may run one after another, so their limits add up', () => {
    const calls = [call('bash', { timeout: 600 }, 'done'), call('bash', { timeout: 600 })]
    const allowed = 1_200_000 + 2 * TOOL_DEADLINE_MARGIN_MS + OVERDUE_TOOL_CALL_GRACE_MS
    expect(overdueCall(calls, allowed)).toBeUndefined()
    expect(overdueCall(calls, allowed + 1)).toBeDefined()
  })
})

describe('stalled work', () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 25, 5, minute))
  const [agentA, agentB, streamA] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]

  test('lists each stuck agent once, longest first, and leaves recent waiting out', () => {
    expect(
      stalledWorkBefore(at(30), [
        { agentId: agentB, since: at(20) },
        { agentId: agentA, workStreamId: streamA, since: at(10) },
        { agentId: agentA, since: at(5) },
        { agentId: agentA, since: at(10), toolName: 'squad_bash' },
        { agentId: crypto.randomUUID(), since: at(31) },
      ])
    ).toEqual([
      { agentId: agentA, workStreamId: streamA, since: at(10), toolName: 'squad_bash', items: 3 },
      { agentId: agentB, since: at(20) },
    ])
  })

  test('a stream that only just became ready does not hide its agent being stuck for longer', () => {
    expect(
      stalledWorkBefore(at(30), [
        { agentId: agentA, workStreamId: streamA, since: at(40) },
        { agentId: agentA, since: at(1), toolName: 'squad_bash' },
      ])
    ).toEqual([{ agentId: agentA, since: at(1), toolName: 'squad_bash' }])
  })

  test('stores a few entries with the full count, and reads back only well-formed ones', () => {
    const many = Array.from({ length: 8 }, (_, index) => ({ agentId: crypto.randomUUID(), since: at(index) }))
    expect(parseStalledWork(stalledWorkDetails(many))).toEqual({
      items: many.slice(0, MAX_NAMED_STALLED_WORK),
      count: 8,
      unlisted: { recent: 0, schedules: 0 },
    })
    const known = [{ agentId: agentA, since: at(1), items: 2 }]
    expect(parseStalledWork(stalledWorkDetails(known, { recent: 3 }))).toEqual({
      items: known,
      count: 1,
      unlisted: { recent: 3, schedules: 0 },
    })
    expect(stalledWorkDetails([])).toEqual({})
    expect(parseStalledWork({ stalled: [{ agentId: 'nope', since: at(1).toISOString() }, null, 'x'] })).toEqual({
      items: [],
      count: 0,
      unlisted: { recent: 0, schedules: 0 },
    })
  })
})
