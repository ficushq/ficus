import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { recordManagedSourceActivation } from './source-activation-owner'
import {
  stageIsolatedSourceCandidate,
  stageRegisteredSourceCandidate,
  stageSourceReleaseReceipt,
  verifySourceReleaseReceipt,
} from './source-release-receipt'

const operationId = '3d0136de-60a6-495f-ba6c-d1a907d37f72'
let dir: string
let home: string
let root: string
let commit: string
let prior: string

function git(...args: string[]) {
  const result = Bun.spawnSync(['git', ...args], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Fixture',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  return result.stdout.toString().trim()
}

function writeRun(overrides: Record<string, unknown> = {}) {
  writeFileSync(
    join(root, '.ficus/local-update-status.json'),
    JSON.stringify({
      id: operationId,
      status: 'running',
      mode: 'automatic',
      beforeSha: prior,
      afterSha: commit,
      flavor: { source: 'git-checkout', supervisor: 'systemd-user' },
      commands: [{ task: 'core', command: ['bun', 'run', 'build:core'], status: 'running' }],
      ...overrides,
    }),
    { mode: 0o600 }
  )
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'ficus-source-release-')))
  home = join(dir, 'home')
  root = join(dir, 'checkout')
  mkdirSync(join(home, '.ficus/cli'), { recursive: true, mode: 0o700 })
  mkdirSync(join(root, 'apps/core/drizzle/meta'), { recursive: true, mode: 0o700 })
  const registry = {
    version: 3,
    default: 'ficus',
    instances: {
      ficus: {
        root,
        port: 3000,
        supervisor: 'systemd-user',
        createdAt: '2026-12-12',
        updatedAt: '2026-12-12',
        identity: 2,
      },
    },
  }
  writeFileSync(join(home, '.ficus/cli/local-server.json'), JSON.stringify(registry), { mode: 0o600 })
  writeFileSync(join(root, '.gitignore'), '.ficus/\ndist/\n.env\n')
  writeFileSync(
    join(root, 'apps/core/drizzle/meta/_journal.json'),
    JSON.stringify({ entries: [{ tag: '0000_start', when: 1 }] }),
    { mode: 0o644 }
  )
  writeFileSync(join(root, 'apps/core/drizzle/0000_start.sql'), 'SELECT 1;\n', { mode: 0o644 })
  git('init', '--quiet', '--initial-branch=main')
  git('add', '.')
  git('commit', '-qm', 'Before')
  prior = git('rev-parse', 'HEAD')
  writeFileSync(join(root, 'README.md'), 'New source\n')
  git('add', '.')
  git('commit', '-qm', 'Candidate')
  commit = git('rev-parse', 'HEAD')
  mkdirSync(join(root, '.ficus'), { mode: 0o700 })
  mkdirSync(join(root, 'apps/core/dist'), { mode: 0o700 })
  for (const name of ['index.js', 'worker.js']) writeFileSync(join(root, 'apps/core/dist', name), name, { mode: 0o644 })
  writeFileSync(
    join(root, 'apps/core/dist/migrate.js'),
    `if (process.argv[2] !== '--schema-contract-build-info' || process.env.DATABASE_URL) process.exit(2);
console.log(JSON.stringify({ schemaContract: 'work-stream-assignees-v1' }));`,
    { mode: 0o644 }
  )
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('legacy source updater candidate receipt', () => {
  test('the existing build command runs the candidate hook only after a successful Core build', () => {
    const { scripts } = JSON.parse(readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ workspaces: ['apps/core'], scripts }))
    writeFileSync(
      join(root, 'apps/core/package.json'),
      JSON.stringify({ name: 'core', scripts: { build: 'bun fixture-build.ts' } })
    )
    writeFileSync(join(root, 'apps/core/fixture-build.ts'), `await Bun.write('dist/core-built', 'done');`)
    mkdirSync(join(root, 'apps/cli/src/local-server'), { recursive: true })
    writeFileSync(
      join(root, 'apps/cli/src/local-server/source-release-receipt.ts'),
      `if (!await Bun.file('apps/core/dist/core-built').exists()) process.exit(3);
await Bun.write('apps/core/dist/candidate-hook-ran', 'after build');`
    )
    const run = () => Bun.spawnSync([process.execPath, 'run', 'build:core'], { cwd: root })
    const hook = join(root, 'apps/core/dist/candidate-hook-ran')
    const success = run()
    expect(success.exitCode, success.stderr.toString()).toBe(0)
    expect(readFileSync(hook, 'utf8')).toBe('after build')
    rmSync(hook)
    writeFileSync(join(root, 'apps/core/fixture-build.ts'), 'process.exit(2);')
    expect(run().exitCode).not.toBe(0)
    expect(existsSync(hook)).toBe(false)
  })

  test('stages the exact forward checkout separately without overwriting any serving release or receipt', async () => {
    const scope = join(home, '.ficus/cli/schema-activation/ficus')
    const active = join(scope, 'operation.lock')
    const forward = join(scope, `forward-${operationId}.lock`)
    mkdirSync(join(active, 'release/apps/core/dist'), { recursive: true, mode: 0o700 })
    mkdirSync(forward, { mode: 0o700 })
    const currentBundle = join(active, 'release/apps/core/dist/index.js')
    const currentReceipt = join(scope, 'core-schema-contract.json')
    const currentDsn = join(active, 'runtime.dsn')
    writeFileSync(currentBundle, 'active-stage bytes')
    writeFileSync(currentReceipt, 'current active record bytes')
    writeFileSync(currentDsn, 'existing runtime-only credential')
    const checkout = join(forward, 'checkout')
    cpSync(root, checkout, { recursive: true })
    writeFileSync(join(checkout, 'apps/core/dist/index.js'), 'new candidate index')
    const input = { root, home, operationId, commit }
    await expect(stageIsolatedSourceCandidate({ ...input, commit: prior })).rejects.toThrow(
      'exact clean update checkout'
    )
    expect(existsSync(join(forward, 'release'))).toBe(false)
    const staged = await stageIsolatedSourceCandidate(input)
    expect(staged).toEqual({
      operationId,
      root,
      commit,
      release: join(forward, 'release'),
      digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
    })
    expect(readFileSync(join(staged.release, 'apps/core/dist/index.js'), 'utf8')).toBe('new candidate index')
    expect(readFileSync(join(root, 'apps/core/dist/index.js'), 'utf8')).toBe('index.js')
    expect(readFileSync(currentBundle, 'utf8')).toBe('active-stage bytes')
    expect(readFileSync(currentReceipt, 'utf8')).toBe('current active record bytes')
    expect(readFileSync(currentDsn, 'utf8')).toBe('existing runtime-only credential')
    await expect(stageIsolatedSourceCandidate(input)).rejects.toThrow('EEXIST')
    await expect(stageIsolatedSourceCandidate({ ...input, operationId: '../operation.lock' })).rejects.toThrow(
      'Invalid source update release or operation identity'
    )
  })

  test('refuses a symlink or a writable forward slot before inspecting the candidate', async () => {
    const scope = join(home, '.ficus/cli/schema-activation/ficus')
    mkdirSync(scope, { recursive: true, mode: 0o700 })
    const forward = join(scope, `forward-${operationId}.lock`)
    symlinkSync(root, forward)
    await expect(stageIsolatedSourceCandidate({ root, home, operationId, commit })).rejects.toThrow(
      'private owned directory'
    )
    expect(existsSync(join(root, 'release'))).toBe(false)
    rmSync(forward)
    mkdirSync(forward)
    chmodSync(forward, 0o770)
    await expect(stageIsolatedSourceCandidate({ root, home, operationId, commit })).rejects.toThrow(
      'private owned directory'
    )
    expect(existsSync(join(forward, 'release'))).toBe(false)
  })

  test('an explicit fresh setup can pin its registered candidate without fabricating a legacy updater run', async () => {
    expect(await stageSourceReleaseReceipt(root, home)).toBeNull()
    await expect(stageRegisteredSourceCandidate({ root, home, operationId, commit: prior })).rejects.toThrow(
      'exact clean update checkout'
    )
    const path = await stageRegisteredSourceCandidate({ root, home, operationId, commit })
    expect(path).not.toBeNull()
    expect(await verifySourceReleaseReceipt(root, home, operationId)).toMatchObject({ root, commit, operationId })
    expect(existsSync(join(root, '.ficus/local-update-status.json'))).toBe(false)
  })

  test('binds the exact installed checkout, Core bundles and SQL to the update operation', async () => {
    writeRun()
    const path = await stageSourceReleaseReceipt(root, home)
    expect(path).not.toBeNull()
    if (!path) return
    expect(lstatSync(path).mode & 0o777).toBe(0o600)
    const raw = JSON.parse(readFileSync(path, 'utf8'))
    expect(raw).toMatchObject({
      operationId,
      root,
      commit,
      label: 'ficus',
      supervisor: 'systemd-user',
      schemaContract: 'work-stream-assignees-v1',
    })
    expect(raw.digest).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(await verifySourceReleaseReceipt(root, home, operationId)).toEqual(raw)

    writeFileSync(join(root, 'apps/core/dist/worker.js'), 'a different built worker')
    await expect(verifySourceReleaseReceipt(root, home, operationId)).rejects.toThrow('does not match the receipt')
  })

  test('does not create a candidate receipt for a normal build or a stale or mismatched run', async () => {
    expect(await stageSourceReleaseReceipt(root, home)).toBeNull()
    writeRun({ status: 'succeeded' })
    expect(await stageSourceReleaseReceipt(root, home)).toBeNull()
    writeRun({ afterSha: prior })
    expect(await stageSourceReleaseReceipt(root, home)).toBeNull()
    writeRun({ flavor: { source: 'git-checkout', supervisor: 'systemd' } })
    expect(await stageSourceReleaseReceipt(root, home)).toBeNull()
    writeRun({ flavor: { source: 'git-checkout', supervisor: 'pm2' } })
    await expect(stageSourceReleaseReceipt(root, home)).rejects.toThrow('updater supervisor does not match')
    expect(existsSync(join(home, '.ficus/cli/schema-candidates'))).toBe(false)
  })

  test('leaves legacy and verified unmarked builds alone, but rejects a broken candidate inspection', async () => {
    writeRun()
    const migrate = join(root, 'apps/core/dist/migrate.js')
    writeFileSync(migrate, 'throw new Error("a legacy migration entry must not run during inspection");')
    expect(await stageSourceReleaseReceipt(root, home)).toBeNull()
    writeFileSync(migrate, `// --schema-contract-build-info\nconsole.log(JSON.stringify({ schemaContract: null }));`)
    expect(await stageSourceReleaseReceipt(root, home)).toBeNull()
    writeFileSync(
      migrate,
      `// --schema-contract-build-info\nconsole.log(JSON.stringify({ schemaContract: 'future-floor' }));`
    )
    await expect(stageSourceReleaseReceipt(root, home)).rejects.toThrow(
      'Could not verify the source candidate schema floor'
    )
    expect(existsSync(join(home, '.ficus/cli/schema-candidates'))).toBe(false)
  })

  test('does not place a receipt through a symlink or a writable directory', async () => {
    writeRun()
    const base = join(home, '.ficus/cli/schema-candidates')
    const outside = join(dir, 'outside')
    mkdirSync(outside)
    symlinkSync(outside, base)
    await expect(stageSourceReleaseReceipt(root, home)).rejects.toThrow('not a private owned directory')
    expect(existsSync(join(outside, `${operationId}.json`))).toBe(false)
    rmSync(base)
    mkdirSync(base)
    chmodSync(base, 0o777)
    await expect(stageSourceReleaseReceipt(root, home)).rejects.toThrow('not a private owned directory')
  })

  test('does not replace the first build identity associated with an operation', async () => {
    writeRun()
    const path = await stageSourceReleaseReceipt(root, home)
    expect(path).not.toBeNull()
    expect(await stageSourceReleaseReceipt(root, home)).toBe(path)
    if (!path) return
    const original = readFileSync(path, 'utf8')
    writeFileSync(join(root, 'apps/core/dist/worker.js'), 'new bytes during the same update')
    await expect(stageSourceReleaseReceipt(root, home)).rejects.toThrow('different build receipt')
    expect(readFileSync(path, 'utf8')).toBe(original)
  })
})

const target = {
  containerId: 'a'.repeat(64),
  imageId: `sha256:${'b'.repeat(64)}`,
  volume: 'ficus_postgres-data',
  database: 'ficus',
  oid: 16384,
  systemIdentifier: '7550827100506381801',
}
const managedUrl = 'postgres://postgres:postgres@localhost:5432/ficus'

async function stageManagedUpdate() {
  writeFileSync(join(root, '.env'), `DATABASE_URL=${managedUrl}\n`, { mode: 0o600 })
  writeRun()
  const receipt = await stageSourceReleaseReceipt(root, home)
  expect(receipt).not.toBeNull()
}

describe('source activation coordinator ownership', () => {
  test('one coordinator claims the instance before database access and binds protected copies to its parent identity', async () => {
    await stageManagedUpdate()
    const input = { root, home, operationId }
    let probes = 0
    const verifyDatabase = async (database: { label: string; root: string; databaseUrl: string }) => {
      probes++
      expect(database).toEqual({ label: 'ficus', root, databaseUrl: managedUrl })
      return target
    }
    const results = await Promise.allSettled([
      recordManagedSourceActivation(input, verifyDatabase),
      recordManagedSourceActivation(input, verifyDatabase),
    ])
    expect(probes).toBe(1)
    const [leader] = results.filter((result) => result.status === 'fulfilled')
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1)
    const claim = leader?.value
    expect(claim).toBeTruthy()
    if (!claim) return
    expect(lstatSync(claim.path).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(claim.path, 'utf8'))).toMatchObject({
      pid: process.pid,
      operationId,
      commit,
      target,
      schemaContract: 'work-stream-assignees-v1',
    })
    expect(readFileSync(claim.path, 'utf8')).not.toContain(managedUrl)
    expect(existsSync(claim.recordPath)).toBe(false)
    writeFileSync(join(root, 'apps/core/dist/migrate.js'), 'replaced working directory bundle')
    expect(readFileSync(join(claim.stage, 'apps/core/dist/migrate.js'), 'utf8')).toContain(
      '--schema-contract-build-info'
    )
  })

  test('never claims a stage for an external database or after the exact checkout bytes have changed', async () => {
    await stageManagedUpdate()
    const input = { root, home, operationId }
    let probes = 0
    const refuse = async () => {
      probes++
      throw new Error('Expected setup-managed PostgreSQL')
    }
    await expect(recordManagedSourceActivation(input, refuse)).rejects.toThrow('Expected setup-managed PostgreSQL')
    expect(existsSync(join(home, '.ficus/cli/schema-activation/ficus/operation.lock'))).toBe(false)
    writeFileSync(join(root, 'apps/core/dist/index.js'), 'tampered')
    await expect(recordManagedSourceActivation(input, refuse)).rejects.toThrow('does not match the receipt')
    expect(probes).toBe(1)
  })
})
