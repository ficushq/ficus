import { expect, test } from 'bun:test'
import { SLOT_NOT_HELD_EXIT_CODE } from '@ficus/shared'
import {
  catchSignals,
  runCommandWithClaim,
  STOP_GRACE_MS,
  type ProcessEntry,
  type SlotRunDependencies,
} from './slot-run'

const NOW = Date.parse('2026-12-26T00:00:00Z')
const at = (ms: number) => new Date(NOW + ms).toISOString()
const MINUTE = 60_000

/** Let every already-resolved promise chain run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve))

/**
 * A command, a clock and an API under the test's control. `advance` moves the clock and runs what
 * falls due, so nothing here waits for real time.
 */
function harness(
  options: {
    renew?: () => unknown
    release?: () => unknown
    processes?: ProcessEntry[]
    interactive?: boolean
    spawnError?: Error
  } = {}
) {
  let now = NOW
  const timers = new Set<{ due: number; callback: () => void }>()
  const handlers = new Map<string, () => void>()
  const requests: string[] = []
  const notes: string[] = []
  const kills: string[] = []
  const processes = options.processes ?? [{ pid: 100, ppid: 1, started: 'a' }]
  const exited = Promise.withResolvers<number>()
  let spawned: string[] | undefined
  const deps: SlotRunDependencies = {
    apiPost: (async (path: string) => {
      requests.push(`POST ${path}`)
      return options.renew ? options.renew() : { outcome: 'renewed', expiresAt: new Date(now + 45 * MINUTE) }
    }) as SlotRunDependencies['apiPost'],
    apiDelete: (async (path: string) => {
      requests.push(`DELETE ${path}`)
      return options.release ? options.release() : { outcome: 'released' }
    }) as SlotRunDependencies['apiDelete'],
    spawn: (command) => {
      if (options.spawnError) throw options.spawnError
      spawned = command
      return { pid: 100, exited: exited.promise }
    },
    listProcesses: () => [...processes],
    kill: (pid, signal) => void kills.push(`${signal} ${pid}`),
    schedule: (callback, ms) => {
      const timer = { due: now + ms, callback }
      timers.add(timer)
      return () => timers.delete(timer)
    },
    now: () => now,
    onSignal: (signal, handler) => {
      handlers.set(signal, handler)
      return () => handlers.delete(signal)
    },
    interactive: () => options.interactive ?? false,
    note: (line) => void notes.push(line),
  }
  const signals = catchSignals(deps)
  return {
    requests,
    notes,
    kills,
    processes,
    signals,
    spawned: () => spawned,
    pendingTimers: () => timers.size,
    signal: (name: string) => handlers.get(name)!(),
    exit: (code: number) => {
      const root = processes.findIndex((entry) => entry.pid === 100)
      if (root >= 0) processes.splice(root, 1)
      exited.resolve(code)
    },
    start: (claim: { id: string; expiresAt: string } | null = { id: 'c1', expiresAt: at(45 * MINUTE) }) =>
      runCommandWithClaim(
        { key: 'tests', command: ['build', '--fast'], claimPath: (id) => `/${id}` },
        claim ?? undefined,
        signals,
        deps
      ),
    advance: async (ms: number) => {
      const end = now + ms
      for (;;) {
        await settle()
        const next = [...timers].filter((timer) => timer.due <= end).sort((a, b) => a.due - b.due)[0]
        if (!next) break
        timers.delete(next)
        now = next.due
        next.callback()
      }
      now = end
      await settle()
    },
  }
}

test('renews the claim while the command runs, then releases it and passes on the exit code', async () => {
  const run = harness()
  const result = run.start()
  await run.advance(3 * MINUTE)
  expect(run.spawned()).toEqual(['build', '--fast'])
  // One renewal before the start (the claim may be old), then one a minute.
  expect(run.requests).toEqual(Array(4).fill('POST /c1/renew'))
  run.exit(7)
  expect(await result).toBe(7)
  expect(run.requests.slice(4)).toEqual(['DELETE /c1'])
  expect(run.pendingTimers()).toBe(0)
  expect(run.kills).toEqual([])
})

test('renews a short claim before the expiry warning is due', async () => {
  // A 60 s pool warns 45 s before the expiry, so each renewal must come within 15 s.
  const times: number[] = []
  const run: ReturnType<typeof harness> = harness({
    renew: () => {
      times.push(run.requests.length)
      return { outcome: 'renewed', expiresAt: at(elapsed + MINUTE) }
    },
  })
  let elapsed = 0
  const result = run.start({ id: 'c1', expiresAt: at(MINUTE) })
  for (; elapsed < MINUTE; elapsed += 1_000) await run.advance(1_000)
  expect(times.length).toBeGreaterThanOrEqual(5)
  run.exit(0)
  expect(await result).toBe(0)
})

test('losing the claim stops the command and everything it started, and says so', async () => {
  let renewals = 0
  const run = harness({
    renew: () =>
      ++renewals < 3
        ? { outcome: 'renewed', expiresAt: at(45 * MINUTE) }
        : { outcome: 'expired', message: 'The slot claim has expired.' },
    processes: [
      { pid: 1, ppid: 0, started: 'x' },
      { pid: 100, ppid: 1, started: 'a' },
      { pid: 101, ppid: 100, started: 'b' },
      { pid: 102, ppid: 101, started: 'c' },
      { pid: 200, ppid: 1, started: 'd' },
    ],
  })
  const result = run.start()
  await run.advance(2 * MINUTE)
  expect(run.kills.sort()).toEqual(['SIGTERM 100', 'SIGTERM 101', 'SIGTERM 102'])
  expect(run.notes.join('\n')).toContain('CLAIM LOST on "tests": The slot claim has expired.')

  // The shell obeys; a grandchild ignores SIGTERM and is reparented. It must not outlive the claim.
  run.kills.length = 0
  run.exit(143)
  run.processes.find((entry) => entry.pid === 101)!.ppid = 1
  run.processes.splice(
    run.processes.findIndex((entry) => entry.pid === 102),
    1
  )
  await run.advance(STOP_GRACE_MS + 1_000)
  expect(run.kills).toContain('SIGKILL 101')
  expect(run.kills.some((kill) => kill.endsWith(' 200') || kill.endsWith(' 1'))).toBe(false)
  expect(await result).toBe(SLOT_NOT_HELD_EXIT_CODE)
  expect(run.notes.at(-1)).toContain('ended with exit code 143')
  // There is nothing left to release.
  expect(run.requests.some((request) => request.startsWith('DELETE'))).toBe(false)
})

test('a server that does not answer is not a lost claim', async () => {
  let down = false
  const run = harness({
    renew: () => {
      if (down) throw new Error('Unable to connect')
      return { outcome: 'renewed', expiresAt: at(120 * MINUTE) }
    },
  })
  const result = run.start()
  await run.advance(MINUTE)
  down = true
  await run.advance(60 * MINUTE)
  expect(run.kills).toEqual([])
  expect(run.notes.filter((line) => line.includes('Could not renew'))).toHaveLength(1)
  down = false
  await run.advance(MINUTE)
  expect(run.notes.at(-1)).toContain('renewed again')
  run.exit(0)
  expect(await result).toBe(0)
  expect(run.requests.at(-1)).toBe('DELETE /c1')
})

test('a claim that ended before the start runs nothing', async () => {
  const run = harness({ renew: () => ({ outcome: 'already_released', message: 'Already released.' }) })
  expect(await run.start()).toBe(SLOT_NOT_HELD_EXIT_CODE)
  expect(run.spawned()).toBeUndefined()
  expect(run.notes.join('\n')).toContain('The command was not run')
})

test.each([
  ['SIGTERM', 143],
  ['SIGHUP', 129],
  ['SIGINT', 130],
])('%s reaches the whole command, and the claim is released once it has ended', async (signal, code) => {
  const run = harness({
    processes: [
      { pid: 100, ppid: 1, started: 'a' },
      { pid: 101, ppid: 100, started: 'b' },
    ],
  })
  const result = run.start()
  await run.advance(0)
  run.signal(signal)
  expect(run.kills.sort()).toEqual([`${signal} 100`, `${signal} 101`])
  await run.advance(1_000)
  expect(run.requests).not.toContain('DELETE /c1')
  run.processes.length = 1
  run.processes[0] = { pid: 1, ppid: 0, started: 'x' }
  run.exit(code)
  expect(await result).toBe(code)
  expect(run.requests.at(-1)).toBe('DELETE /c1')
})

test('Ctrl-C in a terminal is not sent twice', async () => {
  const run = harness({ interactive: true })
  const result = run.start()
  await run.advance(0)
  run.signal('SIGINT')
  expect(run.kills).toEqual([])
  run.exit(130)
  await run.advance(1_000)
  expect(await result).toBe(130)
})

test('a signal that arrives while the slot is being claimed releases it without starting the command', async () => {
  const run = harness()
  run.signal('SIGTERM')
  expect(await run.start()).toBe(143)
  expect(run.spawned()).toBeUndefined()
  expect(run.requests).toEqual(['DELETE /c1'])
})

test('a command that cannot start still releases the claim', async () => {
  for (const [code, exitCode] of [
    ['ENOENT', 127],
    ['EACCES', 126],
  ] as const) {
    const run = harness({ spawnError: Object.assign(new Error('no'), { code }) })
    expect(await run.start()).toBe(exitCode)
    expect(run.requests.at(-1)).toBe('DELETE /c1')
  }
})

test('retries the release, then says how to release by hand and keeps the exit code', async () => {
  const run = harness({
    release: () => {
      throw new Error('Unable to connect')
    },
  })
  const result = run.start()
  await run.advance(0)
  run.exit(3)
  await run.advance(10_000)
  expect(await result).toBe(3)
  expect(run.requests.filter((request) => request === 'DELETE /c1')).toHaveLength(3)
  expect(run.notes.at(-1)).toContain('ficus slot release c1')
})

test('without a claim (disabled pool) the command runs and nothing is renewed or released', async () => {
  const run = harness()
  const result = run.start(null)
  await run.advance(5 * MINUTE)
  run.exit(4)
  expect(await result).toBe(4)
  expect(run.requests).toEqual([])
})
