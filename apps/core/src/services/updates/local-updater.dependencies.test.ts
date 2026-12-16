import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { LocalUpdateManager } from './local-updater'
import type { PlannedCommand } from './types'

/**
 * An update across a dependency change must install the NEW lockfile before it
 * builds the new source.
 *
 * The shape is the Hono 5 migration: one commit moved `upgradeWebSocket` from
 * `hono/bun` to the separate `@hono/bun` package, changing apps/core/package.json,
 * bun.lock and apps/core/src/index.ts together. Building that source against the
 * previous release's node_modules fails with Could not resolve "@hono/bun", and
 * building the old source against the new node_modules fails with Could not
 * resolve "hono/bun" (what the local-setup CI job hit when it rewound the source
 * without reinstalling). The updater avoids both by planning `bun install` from the
 * diff and running it after the fast-forward and before any build.
 *
 * Real git in an isolated graph, as in local-updater.ancestry.test.ts; only the
 * fetch URL is redirected and the command runner records instead of running.
 */

const FLAVOR = { source: 'git-checkout', supervisor: 'pm2', sandboxRuntime: 'host' } as const

const HONO_4 = {
  'apps/core/package.json': JSON.stringify({ name: 'core', dependencies: { hono: '^4.12.0' } }),
  'bun.lock': '{ "packages": { "hono": ["hono@4.12.0"] } }',
  'apps/core/src/index.ts': "import { upgradeWebSocket } from 'hono/bun'\n",
}
const HONO_5 = {
  'apps/core/package.json': JSON.stringify({ name: 'core', dependencies: { hono: '^5.0.0', '@hono/bun': '^1.0.0' } }),
  'bun.lock': '{ "packages": { "hono": ["hono@5.0.0"], "@hono/bun": ["@hono/bun@1.0.0"] } }',
  'apps/core/src/index.ts': "import { upgradeWebSocket } from '@hono/bun'\n",
}

let scratch: string
let remote: string
let checkout: string

async function git(cwd: string, args: string[]): Promise<string> {
  const proc = Bun.spawn(['git', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.invalid',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.invalid',
    },
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (code !== 0) throw new Error(`git ${args.join(' ')} failed (${code}): ${stderr}`)
  return stdout
}

async function commitFiles(cwd: string, files: Record<string, string>, message: string): Promise<string> {
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true })
    writeFileSync(join(cwd, path), body)
  }
  await git(cwd, ['add', '.'])
  await git(cwd, ['commit', '-m', message])
  return (await git(cwd, ['rev-parse', 'HEAD'])).trim()
}

beforeEach(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'updater-dependencies-'))
  remote = join(scratch, 'remote')
  checkout = join(scratch, 'checkout')
  await git(scratch, ['init', '-b', 'main', 'remote'])
  await commitFiles(remote, HONO_4, 'hono 4')
  await git(scratch, ['clone', remote, 'checkout'])
  // The updater's run state lives in .ficus/, which the real repo gitignores.
  writeFileSync(join(checkout, '.git', 'info', 'exclude'), '.ficus/\n.tau/\n')
})

afterEach(() => rmSync(scratch, { recursive: true, force: true }))

type Observed = { command: string; head: string; lockfile: string; source: string }

/** A manager whose command runner records each command with the checkout state it would run against. */
function manager(observed: Observed[]): LocalUpdateManager {
  return new LocalUpdateManager({
    repoRoot: checkout,
    flavor: () => FLAVOR,
    settings: { githubOwner: 'ficus', githubRepo: 'ficus' },
    git: async (args: string[]) =>
      git(
        checkout,
        args.map((a) => (a.startsWith('https://github.com/') ? remote : a))
      ),
    gh: async (args: string[]) => (args.join(' ') === 'auth token' ? 'test-token' : ''),
    commandRunner: {
      runAll: async (commands: PlannedCommand[]) => {
        for (const planned of commands) {
          observed.push({
            command: planned.command.join(' '),
            head: (await git(checkout, ['rev-parse', 'HEAD'])).trim(),
            lockfile: readFileSync(join(checkout, 'bun.lock'), 'utf8'),
            source: readFileSync(join(checkout, 'apps/core/src/index.ts'), 'utf8'),
          })
        }
      },
    },
    sandboxRuntimePreflight: () => {},
    runLock: async () => ({ release: async () => {} }),
  } as any)
}

describe('update apply across a dependency change', () => {
  it('installs the new lockfile after the fast-forward and before building the new source', async () => {
    const hono5 = await commitFiles(remote, HONO_5, 'hono 5')
    const observed: Observed[] = []

    const run = await manager(observed).apply()

    expect(run.status).toBe('succeeded')
    expect(run.afterSha).toBe(hono5)
    expect(run.changedFiles).toEqual(expect.arrayContaining(['bun.lock', 'apps/core/package.json']))
    expect(run.selectedTasks).toContain('install')

    const commands = observed.map((o) => o.command)
    const install = commands.indexOf('bun install --frozen-lockfile')
    const buildCore = commands.indexOf('bun run build:core')
    expect(install).toBeGreaterThan(-1)
    expect(buildCore).toBeGreaterThan(install)
    // Every build, not only core's, comes after the install.
    for (const [i, command] of commands.entries()) {
      if (command.startsWith('bun run build:')) expect(i).toBeGreaterThan(install)
    }

    // The install runs on the updated checkout, so it installs the NEW lockfile, and
    // the build that follows sees the source that needs it.
    expect(observed[install]).toMatchObject({ head: hono5, lockfile: HONO_5['bun.lock'] })
    expect(observed[buildCore].source).toBe(HONO_5['apps/core/src/index.ts'])
  })

  it('plans no install when the update leaves the dependencies alone', async () => {
    // The other half of the contract: without a dependency change the apply trusts
    // that node_modules already matches the checkout. Anything that moves the source
    // without reinstalling (as the local-setup CI rewind once did) must install itself.
    await commitFiles(remote, { 'apps/core/src/other.ts': 'export {}\n' }, 'source only')
    const observed: Observed[] = []

    const run = await manager(observed).apply()

    expect(run.status).toBe('succeeded')
    expect(run.selectedTasks).not.toContain('install')
    expect(observed.map((o) => o.command)).toContain('bun run build:core')
    expect(observed.map((o) => o.command)).not.toContain('bun install --frozen-lockfile')
  })
})
