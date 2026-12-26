import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Runs the real CLI in a real shell against a fake server: what matters here is what the shell
// does next, which mocked commands cannot show. No live pool is touched.
const entrypoint = join(import.meta.dir, 'index.ts')
const CLAIM = '11111111-1111-4111-8111-111111111111'
const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const pool = { key: 'tests', capacity: 1, activeCount: 1, availableCount: 0, queuedCount: 1 }
const ANSWERS = {
  granted: {
    outcome: 'granted',
    message: 'Slot claim granted for "tests".',
    pool,
    claim: { id: CLAIM, expiresAt: '2099-01-01T00:00:00Z' },
  },
  // What a host-shared pool with room of its own answers when other squads fill the machine.
  queued: {
    outcome: 'queued',
    message: `The machine host's shared slot budget is full (2 of 2 in use across squads); you are queued for "tests".`,
    pool: { ...pool, activeCount: 0 },
    waiter: { id: '22222222-2222-4222-8222-222222222222' },
  },
  disabled: { outcome: 'disabled', message: 'Slot pool "tests" is disabled.', pool },
}

function box(answer: keyof typeof ANSWERS | 'error') {
  const dir = mkdtempSync(join(tmpdir(), 'ficus-slot-exit-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const state = { answer, requests: [] as string[] }
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request) => {
      const { pathname } = new URL(request.url)
      state.requests.push(`${request.method} ${pathname}`)
      if (pathname === '/api/squads/squad/slots/tests/claims') {
        if (state.answer === 'error') return Response.json({ error: 'Pool not found' }, { status: 404 })
        return Response.json(ANSWERS[state.answer])
      }
      if (pathname.endsWith('/renew'))
        return Response.json({ outcome: 'renewed', message: '', claimId: CLAIM, expiresAt: '2099-01-01T00:00:00Z' })
      return Response.json({ outcome: 'released', message: '', claimId: CLAIM })
    },
  })
  cleanups.push(() => server.stop(true))
  // `ficus` on PATH, as in a box, so the scripts below read like an agent's commands.
  const wrapper = join(dir, 'ficus')
  writeFileSync(wrapper, `#!/bin/sh\nexec '${process.execPath}' '${entrypoint}' "$@"\n`, { mode: 0o755 })
  const start = (script: string) => {
    const child = Bun.spawn(['bash', '-c', script], {
      cwd: dir,
      env: {
        HOME: dir,
        PATH: `${dir}:${process.env.PATH}`,
        FICUS_AGENT_CONTEXT: '1',
        FICUS_API_URL: `http://127.0.0.1:${server.port}`,
        FICUS_TOKEN: 'synthetic-only',
        FICUS_SQUAD_ID: 'squad',
        FICUS_AUTH_STORE: join(dir, 'auth.json'),
      },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    cleanups.push(async () => {
      child.kill('SIGKILL')
      await child.exited
    })
    const result = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    return { child, result: result.then(([stdout, stderr, code]) => ({ stdout, stderr, code })) }
  }
  return {
    state,
    start,
    shell: (script: string) => start(script).result,
    path: (name: string) => join(dir, name),
    ran: (name = 'ran') => existsSync(join(dir, name)),
  }
}

const RELEASED = [
  'POST /api/squads/squad/slots/tests/claims',
  `POST /api/slots/claims/${CLAIM}/renew`,
  `DELETE /api/slots/claims/${CLAIM}`,
]

test('a command chained behind a queued claim does not run', async () => {
  const squad = box('queued')
  const result = await squad.shell('ficus slot claim tests && touch ran')
  expect({ code: result.code, ran: squad.ran() }).toEqual({ code: 75, ran: false })
  expect(result.stdout).toContain('QUEUED, NOT GRANTED. This is not an error.')
  expect(result.stderr).toBe('')
}, 20_000)

test('queued --json keeps the server fields', async () => {
  const result = await box('queued').shell('ficus --json slot claim tests')
  expect(result.code).toBe(75)
  expect(JSON.parse(result.stdout)).toEqual(ANSWERS.queued)
}, 20_000)

test('a command chained behind a granted claim or a disabled pool runs; an error exits 1', async () => {
  for (const [answer, code, ran] of [
    ['granted', 0, true],
    ['disabled', 0, true],
    ['error', 1, false],
  ] as const) {
    const squad = box(answer)
    const result = await squad.shell('ficus slot claim tests && touch ran')
    expect({ answer, code: result.code, ran: squad.ran() }).toEqual({ answer, code, ran })
  }
}, 30_000)

test('slot run: queued starts nothing, and the same command runs on the claim the wake granted', async () => {
  const squad = box('queued')
  // The command's own flags, some of which `ficus` also has, reach it untouched.
  const script = `ficus slot run tests -- sh -c 'printf "%s\\n" "$@" > ran; echo out; exit 9' sh --json --squad other`
  const queued = await squad.shell(script)
  expect({ code: queued.code, ran: squad.ran() }).toEqual({ code: 75, ran: false })
  expect(queued.stdout).toContain('The command was not started.')
  expect(queued.stdout).toContain('Then run this same command again')
  expect(squad.state.requests).toEqual(RELEASED.slice(0, 1))

  squad.state.requests.length = 0
  squad.state.answer = 'granted'
  const granted = await squad.shell(script)
  expect({ code: granted.code, stdout: granted.stdout }).toEqual({ code: 9, stdout: 'out\n' })
  expect(readFileSync(squad.path('ran'), 'utf8')).toBe('--json\n--squad\nother\n')
  expect(squad.state.requests).toEqual(RELEASED)
}, 30_000)

test('slot run: a disabled pool runs the command without a claim, an error does not run it', async () => {
  const disabled = box('disabled')
  const result = await disabled.shell('ficus slot run tests -- touch ran')
  expect({ code: result.code, ran: disabled.ran() }).toEqual({ code: 0, ran: true })
  expect(disabled.state.requests).toEqual(RELEASED.slice(0, 1))

  const failed = box('error')
  const error = await failed.shell('ficus slot run tests -- touch ran')
  expect({ code: error.code, ran: failed.ran() }).toEqual({ code: 1, ran: false })
  expect(error.stderr).toContain('The command was not started.')
}, 30_000)

test('slot run: SIGTERM ends the command with its children and releases the claim', async () => {
  const squad = box('granted')
  // A shell with a child of its own: killing only the shell would leave the child running.
  const { child, result } = squad.start(
    `exec ficus slot run tests -- sh -c 'sleep 60 & echo $! > pid.tmp; mv pid.tmp pid; wait; echo after'`
  )
  while (!squad.ran('pid')) await Bun.sleep(20)
  const grandchild = Number(readFileSync(squad.path('pid'), 'utf8'))
  child.kill('SIGTERM')
  expect((await result).code).toBe(143)
  expect(squad.state.requests).toEqual(RELEASED)
  // The command ends only once its children are gone, so this needs no grace period.
  const stat = Bun.spawnSync(['ps', '-o', 'stat=', '-p', String(grandchild)])
    .stdout.toString()
    .trim()
  expect(stat === '' || stat.startsWith('Z')).toBe(true)
}, 20_000)
