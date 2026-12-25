import { describe, expect, test } from 'bun:test'
import { Pm2LogProvider, buildPm2LogsArgs } from './pm2-provider'

test('builds finite PM2 argv and reports actionable failure', async () => {
  expect(buildPm2LogsArgs('ficus-api', { tailLines: 25, follow: false })).toContain('--nostream')
  const errors: Error[] = []
  const provider = new Pm2LogProvider(
    { api: 'ficus-api', worker: 'ficus-worker' },
    { spawn: () => ({ stdout: null, stderr: null, exited: Promise.resolve(1), kill() {} }) }
  )
  provider.stream(
    ['api'],
    { tailLines: 1, follow: false },
    () => {},
    (error) => errors.push(error)
  )
  await Bun.sleep(0)
  await Bun.sleep(0)
  expect(errors[0].message).toContain('PM2 availability')
})

test('default provider reads CLI-labelled PM2 process names', async () => {
  const originalEnv = { ...process.env }
  try {
    delete process.env.FICUS_PM2_API
    delete process.env.FICUS_PM2_WORKER
    process.env.FICUS_PM2_API_NAME = 'ficus-demo-api'
    process.env.FICUS_PM2_WORKER_NAME = 'ficus-demo-worker'
    const calls: string[][] = []
    const provider = new Pm2LogProvider(undefined, {
      spawn: (argv) => {
        calls.push([...argv])
        return { stdout: null, stderr: null, exited: Promise.resolve(0), kill() {} }
      },
    })
    await new Promise<void>((resolve, reject) => {
      provider.stream(['api', 'worker'], { follow: false, tailLines: 1 }, () => {}, reject, resolve)
    })
    expect(calls.map((argv) => argv[2])).toEqual(['ficus-demo-api', 'ficus-demo-worker'])
  } finally {
    process.env = originalEnv
  }
})

describe('stdout and stderr', () => {
  const at = (second: number) => `2026-12-25T10:00:0${second}.000Z`
  /** What `pm2 logs --raw` prints for the newest lines: one file after the other, stderr on its own stderr. */
  const TAIL_OUT =
    '\x1b[1m\x1b[90m[TAILING] Tailing last 9 lines for [ficus-api] process (change the value with --lines option)\x1b[39m\x1b[22m\n' +
    '\x1b[90m/home/ficus/.pm2/logs/ficus-api-error.log last 9 lines:\x1b[39m\n\n' +
    '\x1b[90m/home/ficus/.pm2/logs/ficus-api-out.log last 9 lines:\x1b[39m\n' +
    `${at(1)} one\n${at(3)} three\n${at(5)} five\n\n`
  const TAIL_ERR = `    at cut off\n${at(2)} warn two\n    at two\n${at(4)} warn four\n`

  function start(tailLines: number, follow: boolean) {
    const pipe = () => {
      let controller!: ReadableStreamDefaultController<Uint8Array>
      const stream = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) })
      return { stream, write: (text: string) => controller.enqueue(Buffer.from(text)), end: () => controller.close() }
    }
    const [stdout, stderr] = [pipe(), pipe()]
    const exit = Promise.withResolvers<number>()
    const outcome = Promise.withResolvers<Error | null>()
    const chunks: string[] = []
    const diagnostics: unknown[] = []
    const provider = new Pm2LogProvider(
      { api: 'ficus-api', worker: 'ficus-worker' },
      {
        spawn: () => ({ stdout: stdout.stream, stderr: stderr.stream, exited: exit.promise, kill() {} }),
        reportDiagnostic: (_message, cause) => diagnostics.push(cause),
      }
    )
    provider.stream(
      ['api'],
      { tailLines, follow },
      (chunk) => chunks.push(chunk.toString()),
      outcome.resolve,
      () => outcome.resolve(null)
    )
    const finish = (code: number) => {
      stdout.end()
      stderr.end()
      exit.resolve(code)
      return outcome.promise
    }
    return { stdout, stderr, chunks, diagnostics, finish }
  }

  test('puts the newest lines of both in order and keeps the requested number', async () => {
    const run = start(5, false)
    run.stdout.write(TAIL_OUT)
    run.stderr.write(TAIL_ERR)
    expect(await run.finish(0)).toBeNull()
    expect(run.chunks.join('')).toBe(
      `${at(2)} warn two\n    at two\n${at(3)} three\n${at(4)} warn four\n${at(5)} five\n`
    )
  })

  test('shows the newest lines, then live lines of both, without waiting for the end', async () => {
    const run = start(9, true)
    run.stderr.write(TAIL_ERR)
    run.stdout.write(TAIL_OUT)
    while (run.chunks.length === 0) await Bun.sleep(5)
    expect(run.chunks[0]).toStartWith(`    at cut off\n${at(1)} one\n${at(2)} warn two\n`)
    run.stderr.write(`${at(6)} warn live\n`)
    while (run.chunks.length === 1) await Bun.sleep(5)
    run.stdout.write(`${at(6)} live\n`)
    while (run.chunks.length === 2) await Bun.sleep(5)
    expect(run.chunks.slice(1)).toEqual([`${at(6)} warn live\n`, `${at(6)} live\n`])
  })

  test("never shows PM2's own messages as log lines, also when it exits late", async () => {
    const run = start(9, true)
    run.stderr.write(`\x1b[31m[PM2][ERROR] \x1b[39mconnect EACCES\n${at(2)} warn two\n`)
    while (run.chunks.length === 0) await Bun.sleep(5)
    expect((await run.finish(1))!.message).toContain('Unable to read configured PM2 logs')
    expect(run.chunks).toEqual([`${at(2)} warn two\n`])
    expect(String(run.diagnostics[0])).toContain('connect EACCES')
  })

  test('reports what a failed command wrote as an error, not as log lines', async () => {
    const run = start(9, false)
    run.stderr.write('[PM2][ERROR] connect EACCES\n')
    expect((await run.finish(1))!.message).toContain('Unable to read configured PM2 logs')
    expect(run.chunks).toEqual([])
    expect(run.diagnostics).toEqual(['[PM2][ERROR] connect EACCES\n'])
  })
})
