import { expect, spyOn, test } from 'bun:test'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { manualSchedule } from '../../test-utils/manual-schedule'
import { TOOL_DEADLINE_MARGIN_MS, wrapToolsWithDeadline } from '../../tools/tool-deadline'
import { BashOutcomeUnknownError } from '../sandbox/client/http-client'
import { initialRecoveryState } from './policy'
import type { RecoveryRecord } from './store'
import { RECOVERY_ACCOUNTING_DEADLINE_MS, wrapToolWithRecovery, type RecoveryAccounting } from './runtime'

const never = () => new Promise<never>(() => {})
const origin = { agentId: 'agent-1', executionId: 'execution-1' }
const ok = { content: [{ type: 'text', text: 'pushed' }], details: undefined, structuredContent: { exit_code: 0 } }
type Execute = (id: string, params: unknown, signal?: AbortSignal) => Promise<any>

function wrapped(execute: Execute, stalled: Partial<RecoveryAccounting>) {
  const clock = manualSchedule()
  const tool = { name: 'squad_bash', execute } as unknown as ToolDefinition
  const recovered = wrapToolWithRecovery(tool, () => origin, {
    observeProgress: async () => {},
    retryDelay: async () => 0,
    recordFailure: async () => undefined as never,
    settle: async () => {},
    schedule: clock.schedule,
    ...stalled,
  })
  const [bounded] = wrapToolsWithDeadline([recovered as unknown as ToolDefinition], {}, clock.schedule)
  return { clock, execute: bounded!.execute as unknown as Execute }
}

const quiet = () => [spyOn(console, 'warn'), spyOn(console, 'error')].map((spy) => spy.mockImplementation(() => {}))

test('a finished command returns its result when the database never answers', async () => {
  const spies = quiet()
  try {
    let runs = 0
    const run = async () => {
      runs++
      return ok
    }
    // Before the command: the progress note and the hold check. After it: settling the outcome.
    const { clock, execute } = wrapped(run, { observeProgress: never, retryDelay: never, settle: never })
    const result = execute('call-1', { command: 'git push' })
    await clock.advance(3 * RECOVERY_ACCOUNTING_DEADLINE_MS)
    expect(await result).toMatchObject({ content: [{ text: 'pushed' }] })
    expect(runs).toBe(1)
  } finally {
    spies.forEach((spy) => spy.mockRestore())
  }
})

test('a slow check before the command leaves it its whole hour', async () => {
  const spies = quiet()
  try {
    const done = Promise.withResolvers<typeof ok>()
    const { clock, execute } = wrapped(() => done.promise, { observeProgress: never, retryDelay: never })
    const result = execute('call-1', { command: 'make', timeout: 3600 })
    const checks = 2 * RECOVERY_ACCOUNTING_DEADLINE_MS
    await clock.advance(checks + 3_600_000 + TOOL_DEADLINE_MARGIN_MS - 1)
    done.resolve(ok)
    expect(await result).toMatchObject({ content: [{ text: 'pushed' }] })
  } finally {
    spies.forEach((spy) => spy.mockRestore())
  }
})

test('a command under a hold is refused when the rest of the check never answers', async () => {
  let runs = 0
  const { clock, execute } = wrapped(
    async () => {
      runs++
      return ok
    },
    {
      retryDelay: (_origin, _operation, onHold) => {
        onHold?.({ id: 'hold-1' } as RecoveryRecord)
        return never()
      },
    }
  )
  const result = execute('call-1', { command: 'git push' }).catch((error: Error) => error)
  await clock.advance(RECOVERY_ACCOUNTING_DEADLINE_MS)
  expect(((await result) as Error).message).toContain('Recovery is held')
  expect(runs).toBe(0)
})

test('a lost command reaches the agent as unknown when its failure cannot be recorded', async () => {
  const spies = quiet()
  try {
    const lost = async () => {
      throw new BashOutcomeUnknownError('inv-1', 'deadline')
    }
    const { clock, execute } = wrapped(lost, { recordFailure: never })
    const result = execute('call-1', { command: 'git push' }).catch((error: Error) => error)
    await clock.advance(RECOVERY_ACCOUNTING_DEADLINE_MS)
    const error = (await result) as Error
    expect(error.message).toContain('outcome is unknown')
    expect(error.message).toContain('Do not repeat the operation until its affected state')
  } finally {
    spies.forEach((spy) => spy.mockRestore())
  }
})

test('a failure that opens a hold keeps its own error when nobody can read who decides it', async () => {
  const spies = quiet()
  try {
    const held = {
      id: 'hold-1',
      version: 3,
      state: { ...initialRecoveryState('make'), state: 'waiting-manager' },
    } as RecoveryRecord
    const failing = async () => {
      throw new Error('disk is full')
    }
    const { clock, execute } = wrapped(failing, { recordFailure: async () => held, describeDecision: never })
    const result = execute('call-1', { command: 'make', timeout: 3600 }).catch((error: Error) => error)
    await clock.advance(RECOVERY_ACCOUNTING_DEADLINE_MS)
    const error = (await result) as Error
    expect(error.message).toContain('disk is full')
    expect(error.message).toContain('Recovery hold-1 (expectedVersion 3)')
    expect(error.message).toContain('Who decides it could not be read just now')
    expect(clock.pending).toBe(0)
  } finally {
    spies.forEach((spy) => spy.mockRestore())
  }
})

test('a call Core gave up on does not block the same command for good', async () => {
  const spies = quiet()
  try {
    let runs = 0
    const first = Promise.withResolvers<typeof ok>()
    const { clock, execute } = wrapped(() => (++runs === 1 ? first.promise : Promise.resolve(ok)), {})
    const abandoned = execute('call-1', { command: 'make' }).catch((error: Error) => error)
    await clock.settle()
    await expect(execute('call-2', { command: 'make' })).rejects.toThrow('already running')
    await clock.advance(180_000 + TOOL_DEADLINE_MARGIN_MS)
    expect(((await abandoned) as Error).message).toContain('Its outcome is unknown')
    expect(runs).toBe(1)
    expect(await execute('call-3', { command: 'make' })).toMatchObject({ content: [{ text: 'pushed' }] })
    first.resolve(ok)
    await clock.settle()
    expect(runs).toBe(2)
  } finally {
    spies.forEach((spy) => spy.mockRestore())
  }
})
