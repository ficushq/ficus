import { expect, test } from 'bun:test'
import { DockerLogProvider, buildDockerLogsArgs, buildDockerSearchArgs } from './docker-provider'

const SHARED_PIPE = ['sh', '-c', 'exec "$@" 2>&1', 'sh']

test('builds fixed Docker argv', () => {
  expect(buildDockerLogsArgs('tau-api', { tailLines: 100, follow: true })).toEqual([
    ...SHARED_PIPE,
    'docker',
    'logs',
    '--timestamps',
    '--tail',
    '100',
    '--follow',
    'tau-api',
  ])
})

test('omits follow for finite Docker streams', () => {
  expect(buildDockerLogsArgs('tau-worker', { tailLines: 100, follow: false })).toEqual([
    ...SHARED_PIPE,
    'docker',
    'logs',
    '--timestamps',
    '--tail',
    '100',
    'tau-worker',
  ])
})

test('reports actionable sanitized Docker failure', async () => {
  const errors: Error[] = []
  const provider = new DockerLogProvider(
    { api: 'tau-api', worker: 'tau-worker' },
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
  expect(errors[0].message).toContain('daemon access')
})

test('builds a time-range read without a line limit', () => {
  const range = { sinceMs: Date.parse('2026-12-24T18:00:00.250Z'), untilMs: Date.parse('2026-12-25T18:00:00Z') }
  expect(buildDockerSearchArgs('ficus-api', range)).toEqual([
    'docker',
    'logs',
    '--since',
    '2026-12-24T18:00:00.250Z',
    '--until',
    '2026-12-25T18:00:00.000Z',
    'ficus-api',
  ])
})

/** Runs a tail against a stand-in for `docker logs` that splits its output into the given chunks. */
async function tail(chunks: Array<string | Buffer>, exitCode = 0) {
  const errors: Error[] = []
  const diagnostics: unknown[] = []
  let output = ''
  const provider = new DockerLogProvider(
    { api: 'ficus-api', worker: 'ficus-worker' },
    {
      spawn: () => ({
        stdout: new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(Buffer.from(chunk))
            controller.close()
          },
        }),
        stderr: null,
        exited: Promise.resolve(exitCode),
        kill() {},
      }),
      reportDiagnostic: (_message, cause) => diagnostics.push(cause),
    }
  )
  await new Promise<void>((resolve) =>
    provider.stream(
      ['api'],
      { tailLines: 10, follow: false },
      (chunk) => (output += chunk.toString()),
      (error) => {
        errors.push(error)
        resolve()
      },
      resolve
    )
  )
  return { output, errors, diagnostics }
}

const STAMP = '2026-12-25T10:00:00.123456789Z '

test("takes Docker's timestamps off, wherever the output is split", async () => {
  const log = `${STAMP}2026-12-25T10:00:00.100Z one\n${STAMP}\n${STAMP}    at café (x.ts:1)\n`
  const expected = '2026-12-25T10:00:00.100Z one\n\n    at café (x.ts:1)\n'
  expect((await tail([log])).output).toBe(expected)
  expect((await tail(Array.from(Buffer.from(log), (byte) => Buffer.from([byte])))).output).toBe(expected)
})

test('joins the parts in which Docker stores a long line', async () => {
  const part = 'x'.repeat(16 * 1024)
  const log = `${STAMP}${part}`.repeat(6) + `${STAMP}end ${STAMP}\n${STAMP}next\n`
  const { output } = await tail([log.slice(0, 40_000), log.slice(40_000)])
  expect(output).toBe(`${part.repeat(6)}end ${STAMP}\nnext\n`)

  // Cut inside a later timestamp, and right before one.
  for (const offset of [10, 0]) {
    const cut = 4 * (STAMP.length + part.length) + offset
    expect((await tail([log.slice(0, cut), log.slice(cut)])).output).toBe(`${part.repeat(6)}end ${STAMP}\nnext\n`)
  }
})

test('shows a last line that has not ended', async () => {
  expect((await tail([`${STAMP}one\n${STAMP}two`])).output).toBe('one\ntwo')
})

test("reports Docker's own messages as an error, never as log lines", async () => {
  const { output, errors, diagnostics } = await tail(
    [`${STAMP}one\n`, 'Error response from daemon: No such container: ficus-api\n'],
    1
  )
  expect(output).toBe('one\n')
  expect(errors).toHaveLength(1)
  expect(errors[0]!.message).not.toContain('No such container')
  expect(diagnostics).toEqual(['Error response from daemon: No such container: ficus-api\n'])
})

test('shares one pipe without interpreting the command', async () => {
  const script = 'echo out; echo err >&2; echo "$1"'
  const child = Bun.spawn([...SHARED_PIPE, 'sh', '-c', script, 'sh', '$(id); `id`'], { stdout: 'pipe', stderr: 'pipe' })
  expect(await new Response(child.stdout).text()).toBe('out\nerr\n$(id); `id`\n')
  expect(await new Response(child.stderr).text()).toBe('')
})
