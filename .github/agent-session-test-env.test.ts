import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { emittedFileOrder } from '../apps/web/scripts/run-dom-order-gate'
import { BUN_AGENT_REPORTER_VARIABLES, bunTestChildEnv } from '../packages/shared/src/testChildEnv'

// Bun's quiet agent reporter drops file headings and (pass)/(skip) lines when
// any of these is set. CI sets none of them, so every check here sets them on
// purpose: the tests and scripts that parse per-test output must still pass
// when someone runs them from an agent session.
const root = resolve(import.meta.dir, '..')
const agentSession = { CLAUDECODE: '1', AGENT: '1', REPL_ID: 'agent-session-check' }

const scratch: string[] = []
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function tempDir() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-session-env-')))
  scratch.push(dir)
  return dir
}

async function run(command: string[], cwd: string, env: Record<string, string | undefined>) {
  const child = Bun.spawn(command, { cwd, env, stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { code, output: `${stdout}\n${stderr}` }
}

test('the child env drops only the agent reporter variables and leaves its input alone', () => {
  const input = { ...agentSession, PATH: '/bin', HOME: '/home/fixture', EMPTY: undefined }
  expect(bunTestChildEnv(input)).toEqual({ PATH: '/bin', HOME: '/home/fixture', EMPTY: undefined })
  expect(input).toEqual({ ...agentSession, PATH: '/bin', HOME: '/home/fixture', EMPTY: undefined })
  expect(BUN_AGENT_REPORTER_VARIABLES).toEqual(['CLAUDECODE', 'AGENT', 'REPL_ID'])
})

// Each named test spawns bun test and parses its (pass) lines. Run it the way
// an agent would, and check the outer run really used the quiet reporter so a
// Bun change to its agent detection cannot make this pass vacuously.
for (const target of [
  {
    file: 'src/test/domOwnership.test.ts',
    cwd: join(root, 'apps/web'),
    name: 'end to end: the preload fails the leaking test, cleans up its DOM owner, and later DOM tests still run',
  },
  {
    file: './lazy-test-db.test.ts',
    cwd: import.meta.dir,
    name: 'mixed tests defer startup until DB use, and partial startup failure cleans only the owned project',
  },
]) {
  test(`${target.file} passes from an agent session`, async () => {
    const result = await run([process.execPath, 'test', target.file, '--test-name-pattern', target.name], target.cwd, {
      ...process.env,
      ...agentSession,
    })
    expect(result.output).not.toContain('(pass)')
    expect(result.output).toMatch(/^\s*1 pass$/m)
    expect(result.output).toMatch(/^\s*0 fail$/m)
    expect(result.code).toBe(0)
  }, 90_000)
}

test('the DOM order gate still sees file headings and (pass) lines from an agent session', async () => {
  const dir = tempDir()
  await Bun.write(join(dir, 'a.test.ts'), 'import { test } from "bun:test"; test("first", () => {})')
  await Bun.write(join(dir, 'b.test.ts'), 'import { test } from "bun:test"; test("second", () => {})')
  // A separate process started with the agent variables, as a real session is:
  // Bun.spawn without an env option inherits the startup environment, so
  // setting process.env in this test would not reproduce the failure.
  const entry = join(dir, 'gate-spawn.ts')
  await Bun.write(
    entry,
    `import { defaults } from ${JSON.stringify(join(root, 'apps/web/scripts/run-dom-order-gate.ts'))}
const child = defaults.spawn(['bun', 'test', './a.test.ts', './b.test.ts'], ${JSON.stringify(dir)})
const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
process.stdout.write(stdout + '\\n' + stderr)
process.exit(code)`
  )
  const result = await run([process.execPath, entry], dir, { ...process.env, ...agentSession })
  expect(result.code).toBe(0)
  // Parse headings the way the gate does (plain locally, ::group:: on Actions).
  expect(emittedFileOrder(result.output, ['a.test.ts', 'b.test.ts'])).toEqual(['a.test.ts', 'b.test.ts'])
  expect(result.output).toContain('(pass) first')
  expect(result.output).toContain('(pass) second')
}, 30_000)

test('the Core test runner still reports skipped tests from an agent session', async () => {
  const dir = tempDir()
  await Bun.write(join(dir, 'bunfig.toml'), '[test]\ntimeout = 5000\n')
  await Bun.write(
    join(dir, 'src/a.test.ts'),
    'import { test } from "bun:test"; test("runs", () => {}); test.skip("skipped on this platform", () => {})'
  )
  const entry = join(dir, 'run.ts')
  await Bun.write(
    entry,
    `import { runTests } from ${JSON.stringify(join(root, 'scripts/test-runner.ts'))}
await runTests({ cwd: ${JSON.stringify(dir)}, roots: ['src'] })`
  )
  const result = await run([process.execPath, entry], dir, { ...process.env, ...agentSession })
  expect(result.code).toBe(0)
  expect(result.output).toContain('(skip) skipped on this platform')
}, 30_000)
