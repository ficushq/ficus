import { describe, expect, test } from 'bun:test'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { manualSchedule } from '../test-utils/manual-schedule'
import {
  FILE_TOOL_LIMIT_MS,
  TOOL_DEADLINE_MARGIN_MS,
  toolStarted,
  toolTimeLimitMs,
  wrapToolsWithDeadline,
} from './tool-deadline'

type Execute = (...args: any[]) => Promise<any>
const definition = (name: string, execute: Execute) => ({ name, execute }) as unknown as ToolDefinition
const wrap = (name: string, execute: Execute, clock: ReturnType<typeof manualSchedule>) =>
  wrapToolsWithDeadline([definition(name, execute)], {}, clock.schedule)[0]!.execute as unknown as Execute
const never = () => new Promise<never>(() => {})
const caught = (promise: Promise<unknown>) => promise.then(() => undefined).catch((error: Error) => error)

describe('tool deadline', () => {
  test('uses the command limit agents are told about, and a fixed one for file tools', () => {
    expect(toolTimeLimitMs('squad_bash', { command: 'x' })).toBe(180_000)
    expect(toolTimeLimitMs('bash', { command: 'x', timeout: 3600 })).toBe(3_600_000)
    expect(toolTimeLimitMs('bash', { command: 'x', timeout: 99_999 })).toBe(3_600_000)
    for (const name of ['read', 'write', 'edit']) expect(toolTimeLimitMs(name, {})).toBe(FILE_TOOL_LIMIT_MS)
    expect(toolTimeLimitMs('ask_human', {})).toBeUndefined()
  })

  test('a call that never answers ends as unknown right after its limit and margin, once', async () => {
    for (const name of ['bash', 'squad_bash', 'write', 'edit', 'read']) {
      const clock = manualSchedule()
      let runs = 0
      let signal: AbortSignal | undefined
      const result = caught(
        wrap(
          name,
          (_id, _params, given) => {
            runs++
            signal = given
            return never()
          },
          clock
        )('call-1', {}, undefined)
      )
      let settled = false
      void result.then(() => (settled = true))

      await clock.advance(toolTimeLimitMs(name, {})! + TOOL_DEADLINE_MARGIN_MS - 1)
      expect(settled).toBe(false)
      await clock.advance(1)
      const error = await result
      expect(error?.message).toContain('Its outcome is unknown')
      if (name === 'read') expect(error?.message).toContain('safe to run again')
      else expect(error?.message).toContain('before repeating')
      expect(signal?.reason).toBe(error)
      expect(runs).toBe(1)
    }
  })

  test('a quiet hour-long command keeps its result, and no timer stays behind', async () => {
    const clock = manualSchedule()
    const done = Promise.withResolvers<string>()
    const result = wrap('squad_bash', () => done.promise, clock)('call-1', { command: 'x', timeout: 3600 }, undefined)
    await clock.advance(3_600_000)
    done.resolve('finished')
    expect(await result).toBe('finished')
    expect(clock.pending).toBe(0)
  })

  test('time spent before the command starts does not shorten it, and only the first start counts', async () => {
    const clock = manualSchedule()
    const before = 2 * 60_000
    let settled = false
    const result = caught(
      wrap(
        'squad_bash',
        async () => {
          await new Promise<void>((resolve) => clock.schedule(resolve, before))
          toolStarted()
          clock.schedule(toolStarted, 60_000)
          return never()
        },
        clock
      )('call-1', { timeout: 3600 }, undefined)
    ).finally(() => (settled = true))
    await clock.advance(before + 3_600_000 + TOOL_DEADLINE_MARGIN_MS - 1)
    expect(settled).toBe(false)
    await clock.advance(1)
    expect((await result)?.message).toContain('Its outcome is unknown')
    expect(clock.pending).toBe(0)
  })

  test("the caller's abort still reaches the tool, and tools without a limit are left alone", async () => {
    const clock = manualSchedule()
    const caller = new AbortController()
    const result = wrap(
      'bash',
      (_id, _params, signal: AbortSignal) =>
        new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
      clock
    )('call-1', {}, caller.signal)
    const reason = new Error('stopped by a person')
    caller.abort(reason)
    expect(await caught(result)).toBe(reason)
    const ask = definition('ask_human', never)
    expect(wrapToolsWithDeadline([ask])[0]).toBe(ask)
  })
})
