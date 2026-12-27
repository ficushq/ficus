import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { bashHeartbeatFrame } from '@ficus/shared/bash-heartbeat'
import { BashOutcomeUnknownError, SandboxClient, type SandboxFetch } from '../services/sandbox/client/http-client'
import { drainCommands, hasRunningBoxCommands, resetCommandDrainForTests } from '../services/sandbox/command-drain'
import { manualSchedule } from '../test-utils/manual-schedule'
import { ToolCallTracker } from './tool-call-tracker'
import {
  BASH_CLEANUP_DEADLINE_MS,
  BASH_REPLY_MARGIN_MS,
  BASH_STREAM_END_GRACE_MS,
  OUTAGE_MAPPING_DEADLINE_MS,
  createHttpBashOperations,
  type SandboxToolsManager,
} from './sandbox-tools'

const frame = (data: unknown) => new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`)
const never = () => new Promise<never>(() => {})

/** A box whose `/bash` answer the test scripts. A real client talks to it, so the wire handling is covered too. */
function box(options: {
  bash: () => Promise<Response>
  cancel?: () => Promise<Response>
  status?: () => Promise<any>
}) {
  const requests: string[] = []
  const connections: AbortSignal[] = []
  const fetch: SandboxFetch = async (input, init) => {
    const path = new URL(String(input)).pathname
    requests.push(path)
    if (path === '/bash/cancel') return (options.cancel ?? (async () => Response.json({ remainingPids: [] })))()
    connections.push(init!.signal!)
    return options.bash()
  }
  const client = new SandboxClient('box:1', undefined, { fetch })
  const manager: SandboxToolsManager = {
    getClientForSandbox: () => client,
    getSandboxStatus: options.status ?? (async () => ({ status: 'running' })),
    resolveToolApiUrl: () => 'http://core',
  }
  const clock = manualSchedule()
  const run = (timeout?: number, signal?: AbortSignal) => {
    const output: string[] = []
    const state: { outcome?: { exitCode: number | null } | Error } = {}
    const done = createHttpBashOperations(manager, 'squad_test', undefined, {
      invocationId: 'inv-1',
      schedule: clock.schedule,
    })
      .exec('git push', '/workspace', { onData: (data) => output.push(data.toString()), timeout, signal })
      .then(
        (result) => (state.outcome = result),
        (error: Error) => (state.outcome = error)
      )
    return { state, output, done }
  }
  return { client, clock, connections, requests, run }
}

/** An SSE response the test writes to; it stays open until closed. */
function openStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start: (value) => void (controller = value) })
  return {
    response: new Response(body),
    send: (data: unknown) => controller.enqueue(frame(data)),
    heartbeat: () => controller.enqueue(new TextEncoder().encode(bashHeartbeatFrame(15_000))),
    lose: () => controller.error(new Error('ECONNRESET')),
    close: () => controller.close(),
  }
}

// Core tracks running commands for the whole process: one left over would still be drained at a restart.
afterEach(() => expect(hasRunningBoxCommands('squad_test')).toBe(false))

describe('a command whose box says nothing', () => {
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  afterEach(() => warn.mockClear())

  for (const [stalled, bash] of [
    ['the request never reaches the box', never],
    ['the stream stays open without data', async () => openStream().response],
    [
      'the command started and then nothing followed',
      async () => {
        const stream = openStream()
        stream.send({ invocation: { id: 'inv-1' } })
        return stream.response
      },
    ],
  ] as const) {
    test(`${stalled}: ends as unknown after the limit and margin, without a second run`, async () => {
      const { clock, requests, run } = box({ bash })
      const { state } = run()
      await clock.advance(180_000 + BASH_REPLY_MARGIN_MS - 1)
      expect(state.outcome).toBeUndefined()
      await clock.advance(1)
      const error = state.outcome as Error
      expect(error).toBeInstanceOf(Error)
      expect(error.message).toContain('stopped waiting (invocation inv-1). Its outcome is unknown')
      expect(error.message).toContain('check the state it affects')
      expect(error.cause).toBeInstanceOf(BashOutcomeUnknownError)
      expect((error.cause as BashOutcomeUnknownError).failureClass).toBe('deadline')
      expect(requests.filter((path) => path === '/bash')).toHaveLength(1)
      expect(requests.filter((path) => path === '/bash/cancel')).toHaveLength(1)
      expect(clock.pending).toBe(0)
    })
  }

  test('a cleanup and a status check that never answer are bounded too', async () => {
    const { clock, client, run } = box({ bash: never, status: never })
    client.cancelBashInvocation = never
    const { state } = run(10)
    await clock.advance(10_000 + BASH_REPLY_MARGIN_MS + BASH_CLEANUP_DEADLINE_MS + OUTAGE_MAPPING_DEADLINE_MS - 1)
    expect(state.outcome).toBeUndefined()
    await clock.advance(1)
    expect((state.outcome as Error).message).toContain('may still be running on the box')
  })

  test('an exit code counts even when the stream never ends', async () => {
    const stream = openStream()
    const { clock, connections, requests, run } = box({ bash: async () => stream.response })
    const caller = new AbortController()
    const removed = spyOn(caller.signal, 'removeEventListener')
    const { state, output } = run(undefined, caller.signal)
    await clock.settle()
    stream.send({ stdout: Buffer.from('pushed').toString('base64') })
    stream.send({ exitCode: 0 })
    await clock.advance(BASH_STREAM_END_GRACE_MS)
    expect(state.outcome).toEqual({ exitCode: 0 })
    expect(output).toEqual(['pushed'])
    // The connection is closed and nothing keeps listening, without asking the box to stop anything.
    expect(connections[0]!.aborted).toBe(true)
    expect(removed).toHaveBeenCalledWith('abort', expect.any(Function))
    caller.abort()
    await clock.settle()
    expect(requests).toEqual(['/bash'])
    expect(clock.pending).toBe(0)
  })

  test('a command that prints nothing for its whole hour still returns its exit code', async () => {
    const stream = openStream()
    const { clock, requests, run } = box({ bash: async () => stream.response })
    const { state } = run(3600)
    // The box itself answers a command that reached its limit; Core must not get there first.
    await clock.advance(3_600_000 + 30_000)
    expect(state.outcome).toBeUndefined()
    stream.send({ exitCode: 0 })
    stream.close()
    await clock.settle()
    expect(state.outcome).toEqual({ exitCode: 0 })
    expect(requests).toEqual(['/bash'])
    expect(clock.pending).toBe(0)
  })
})

describe('whether a box answers for a running command', () => {
  /** The command as a tool call of a run, and since when its box gives no answer. */
  function call(bash: () => Promise<Response>, cancel?: () => Promise<Response>, signal?: AbortSignal) {
    const { clock, run } = box({ bash, cancel })
    const tracker = new ToolCallTracker(() => {}, clock.schedule)
    const tool = tracker.wrap({
      name: 'squad_bash',
      execute: async () => void (await run(3500, signal).done),
    } as never) as any
    void tool.execute('call-1', {})
    const running = () => tracker.activity().runningCalls
    return { clock, running, noAnswerSince: () => running().get('call-1')!.noAnswerSince }
  }

  test('a quiet command whose box sends heartbeats is answered for', async () => {
    const stream = openStream()
    const { clock, running, noAnswerSince } = call(async () => stream.response)
    await clock.settle()
    // Nothing came yet, not even the heartbeat that opens the stream.
    expect(noAnswerSince()).toBeInstanceOf(Date)
    stream.heartbeat()
    await clock.settle()
    expect(noAnswerSince()).toBeUndefined()
    stream.send({ exitCode: 0 })
    stream.close()
    await clock.settle()
    expect(running().size).toBe(0)
  })

  test('a lost connection counts from its loss, also while Core still waits for the cleanup', async () => {
    const stream = openStream()
    const { clock, running, noAnswerSince } = call(async () => stream.response, never)
    stream.heartbeat()
    await clock.settle()
    expect(noAnswerSince()).toBeUndefined()
    stream.lose()
    await clock.settle()
    expect(noAnswerSince()).toBeInstanceOf(Date)
    await clock.advance(BASH_CLEANUP_DEADLINE_MS)
    expect(running().size).toBe(0)
  })

  test('an abort or a restart ends the call even when the box never confirms the stop', async () => {
    try {
      for (const stop of [(caller: AbortController) => caller.abort(), () => void drainCommands(0)]) {
        const caller = new AbortController()
        const stream = openStream()
        const { clock, running, noAnswerSince } = call(async () => stream.response, never, caller.signal)
        stream.heartbeat()
        await clock.settle()
        stop(caller)
        while (!noAnswerSince()) await clock.settle()
        expect(running().size).toBe(1)
        await clock.advance(BASH_CLEANUP_DEADLINE_MS)
        expect(running().size).toBe(0)
        expect(hasRunningBoxCommands('squad_test')).toBe(false)
      }
    } finally {
      resetCommandDrainForTests()
    }
  })
})
