import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { BashOutcomeUnknownError, SandboxClient, type SandboxFetch } from '../services/sandbox/client/http-client'
import { manualSchedule } from '../test-utils/manual-schedule'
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
    void createHttpBashOperations(manager, 'squad_test', undefined, { invocationId: 'inv-1', schedule: clock.schedule })
      .exec('git push', '/workspace', { onData: (data) => output.push(data.toString()), timeout, signal })
      .then(
        (result) => (state.outcome = result),
        (error: Error) => (state.outcome = error)
      )
    return { state, output }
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
    close: () => controller.close(),
  }
}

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
