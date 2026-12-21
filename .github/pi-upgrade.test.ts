import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { alignBuildLockWithNpm, piRuntimeGuards, upgradePi, upstreamEnvAllowlist } from '../scripts/upgrade-pi'

const scope = '@earendil-works/'
const packages = ['pi-ai', 'pi-agent-core', 'pi-coding-agent', 'pi-tui']
const patched = packages.slice(0, 3)
const from = '1.8.0'
const to = '1.9.0'
const sourcePath = 'packages/agent/src/agent.ts'
const retryGuard = 'src/entities/AgentSession.retry-patch.test.ts'
const extensionGuard = 'src/services/machines/artifact-extension-smoke.test.ts'
const overlay = (version: string) => `patches/pi-coding-agent-${version}-source`
const patchPath = (name: string, version: string) => `patches/@earendil-works%2F${name}@${version}.patch`
const base = 'identity: upstream\nline 2\nline 3\nline 4\nline 5\nline 6\n'
const ficus = base.replace('identity: upstream', 'identity: Ficus')
const patch = `diff --git a/dist/index.js b/dist/index.js
--- a/dist/index.js
+++ b/dist/index.js
@@ -1,4 +1,4 @@
-identity: upstream
+identity: Ficus
 line 2
 line 3
 line 4
`

function write(root: string, path: string, content: string | object) {
  const file = join(root, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n')
}

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(
    [
      'git',
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'core.hooksPath=/dev/null',
      ...args,
    ],
    {
      cwd,
    }
  )
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  return result.stdout.toString().trim()
}

function commit(cwd: string) {
  git(cwd, 'add', '.')
  git(cwd, 'commit', '-qm', 'fixture')
  return git(cwd, 'rev-parse', 'HEAD')
}

type FixtureKind =
  | 'clean'
  | 'conflict'
  | 'absorbed'
  | 'ai-conflict'
  | 'skew'
  | 'guard'
  | 'missing-guard'
  | 'early-exit-guard'
  | 'extension-guard'

async function fixture(kind: FixtureKind) {
  const root = mkdtempSync(join(tmpdir(), 'pi-upgrade-test-'))
  const upstream = join(root, 'upstream')
  const repo = join(root, 'ficus')
  mkdirSync(upstream)
  mkdirSync(repo)
  git(upstream, 'init', '-q')
  write(upstream, sourcePath, base)
  write(upstream, 'package.json', { name: 'fixture-upstream' })
  write(upstream, 'package-lock.json', {
    name: 'fixture-upstream',
    lockfileVersion: 3,
    packages: { '': { name: 'fixture-upstream' } },
  })
  const oldRef = commit(upstream)
  git(upstream, 'tag', `v${from}`)
  const next =
    kind === 'conflict'
      ? base.replace('identity: upstream', 'identity: conflicting upstream')
      : kind === 'absorbed'
        ? ficus
        : `${base}upstream safeguard\n`
  write(upstream, sourcePath, next)
  const ref = commit(upstream)
  git(upstream, 'tag', `v${to}`)

  const tarballs = new Map<string, { bytes: Buffer; shasum: string; integrity: string }>()
  for (const name of packages) {
    for (const version of [from, to]) {
      const stage = join(root, `${name}-${version}`)
      const dependencies =
        kind === 'skew' && name === 'pi-coding-agent' && version === to ? { [`${scope}pi-ai`]: from } : {}
      write(stage, 'package/package.json', { name: scope + name, version, dependencies })
      write(
        stage,
        'package/dist/index.js',
        kind === 'ai-conflict' && name === 'pi-ai' && version === to ? 'changed API\n' : base
      )
      const tar = Bun.spawnSync(['tar', '-czf', '-', 'package'], { cwd: stage })
      if (tar.exitCode !== 0) throw new Error(tar.stderr.toString())
      tarballs.set(`${name}-${version}`, {
        bytes: tar.stdout,
        shasum: createHash('sha1').update(tar.stdout).digest('hex'),
        integrity: `sha512-${createHash('sha512').update(tar.stdout).digest('base64')}`,
      })
    }
  }

  const registry = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request): Response {
      const path = decodeURIComponent(new URL(request.url).pathname)
      for (const name of packages) {
        const versions = Object.fromEntries(
          [from, to].map((version) => {
            const { shasum, integrity } = tarballs.get(`${name}-${version}`)!
            const dependencies =
              kind === 'skew' && name === 'pi-coding-agent' && version === to ? { [`${scope}pi-ai`]: from } : {}
            return [
              version,
              {
                name: scope + name,
                version,
                dependencies,
                dist: { shasum, integrity, tarball: `${registry.url}${scope}${name}/-/${name}-${version}.tgz` },
              },
            ]
          })
        )
        if (path === `/${scope}${name}`)
          return Response.json({ name: scope + name, versions, 'dist-tags': { latest: to } })
        for (const version of [from, to]) {
          if (path === `/${scope}${name}/${version}`) return Response.json(versions[version])
          if (path === `/${scope}${name}/-/${name}-${version}.tgz`)
            return new Response(Uint8Array.from(tarballs.get(`${name}-${version}`)!.bytes))
        }
      }
      return new Response('not found', { status: 404 })
    },
  })
  const regeneratorEnv = join(root, 'regenerator-env')
  const cleanup = async () => {
    await registry.stop(true)
    rmSync(root, { recursive: true, force: true })
  }
  try {
    git(repo, 'init', '-q')
    write(repo, '.gitignore', 'node_modules/\n')
    write(repo, '.bun-version', `${Bun.version}\n`)
    write(repo, 'node_modules/typescript/package.json', { name: 'typescript' })
    write(repo, 'package.json', {
      name: 'fixture',
      workspaces: ['apps/*'],
      patchedDependencies: Object.fromEntries(
        patched.map((name) => [`${scope}${name}@${from}`, patchPath(name, from)])
      ),
    })
    write(repo, 'apps/core/package.json', {
      name: 'core',
      scripts: {
        test: 'bun ../../scripts/run-core-tests.ts',
        'test:db:down': 'bun ./cleanup-fixture.ts',
      },
      dependencies: Object.fromEntries(packages.map((name) => [scope + name, from])),
    })
    const peers = { [`${scope}pi-tui`]: from, [`${scope}pi-coding-agent`]: from }
    write(repo, 'config/agent/extensions/code-ast/package.json', { peerDependencies: peers })
    write(repo, 'config/agent/extensions/code-ast/package-lock.json', { packages: { '': { peerDependencies: peers } } })
    write(repo, 'patches/pi-release.json', {
      version: from,
      ref: oldRef,
      tarballSha1: Object.fromEntries(patched.map((name) => [name, tarballs.get(`${name}-${from}`)!.shasum])),
    })
    write(repo, `${overlay(from)}/${sourcePath}`, ficus)
    write(repo, `${overlay(from)}/README.md`, 'Historical port evidence.\n')
    write(repo, `${overlay(from)}/bun.lock`, '{"configVersion": 0}\n')
    for (const name of patched) write(repo, patchPath(name, from), patch)
    // Stub the published-output build here. Git porting,
    // npm lock migration, the staged checkout, Bun lock resolution and fresh patched install are real.
    write(
      repo,
      'scripts/regenerate-pi-coding-agent-patch.sh',
      `set -eu
      env > ${JSON.stringify(regeneratorEnv)}
      test "$1" = --write
      test "$(git -C "$PI_MONO_DIR" rev-parse HEAD)" = '${ref}'
      grep -qx 'upstream safeguard' '${overlay(to)}/${sourcePath}'
      for name in pi-agent-core pi-coding-agent; do
        printf '%s' '${patch}' > "patches/@earendil-works%2F\${name}@${to}.patch"
      done
    `
    )
    write(
      repo,
      '.github/ci-pi-patch-gate.test.ts',
      `
      import { test, expect } from 'bun:test'
      import { existsSync, readFileSync } from 'node:fs'
      test('frozen install applied the patch', () => {
        for (const name of ${JSON.stringify(patched)}) {
          const path = 'node_modules/@earendil-works/' + name + '/dist/index.js'
          const corePath = '../apps/core/' + path
          const pkg = readFileSync(existsSync(corePath) ? corePath : '../' + path, 'utf8')
          expect(pkg).toContain(${JSON.stringify(kind === 'guard' ? 'unmet expectation' : 'identity: Ficus')})
        }
      })
    `
    )
    // Use the real test entrypoints and completion logic with a small Core inventory.
    for (const path of [
      'scripts/run-core-tests.ts',
      'scripts/test-runner.ts',
      'scripts/subprocess-shard-seconds.ts',
      'scripts/subprocess-weight-drift.ts',
      'packages/shared/src/testDbCapacity.ts',
      'packages/shared/src/testDbLifecycle.ts',
      'packages/shared/src/testDbLock.ts',
      'packages/shared/src/testDbPort.ts',
      'packages/shared/src/testChildEnv.ts',
    ]) {
      write(repo, path, readFileSync(join(import.meta.dir, '..', path), 'utf8'))
    }
    write(
      repo,
      '.github/workflows/ci.yml',
      `jobs:
      subprocess-shards:
        steps:
          - name: Run real-subprocess tests
            run: bun run test ${extensionGuard}
    `
    )
    const cleanupMarker = join(root, 'core-cleanup-completed')
    write(repo, 'apps/core/cleanup-fixture.ts', `await Bun.write(${JSON.stringify(cleanupMarker)}, 'done')\n`)
    for (const path of new Set([...piRuntimeGuards, extensionGuard])) {
      if (path === retryGuard) {
        if (kind === 'missing-guard') continue
        if (kind === 'early-exit-guard') {
          write(repo, `apps/core/${path}`, 'process.exit(0)\n')
          continue
        }
      }
      const fails = kind === 'extension-guard' && path === extensionGuard
      write(
        repo,
        `apps/core/${path}`,
        `import { test, expect } from 'bun:test'
        test('fixture runtime guard', () => expect(${JSON.stringify(fails ? 'missing extension' : 'code-ast loaded')}).toBe('code-ast loaded'))
      `
      )
    }
    const child = Bun.spawn(
      [process.execPath, 'install', '--lockfile-only', '--ignore-scripts', '--registry', registry.url.href],
      {
        cwd: repo,
        env: { ...process.env, BUN_INSTALL_CACHE_DIR: join(root, 'initial-cache') },
        stdout: 'ignore',
        stderr: 'pipe',
      }
    )
    const stderr = await new Response(child.stderr).text()
    if ((await child.exited) !== 0) throw new Error(stderr)
    commit(repo)
    return { repo, ref, cleanup, cleanupMarker, regeneratorEnv, options: { upstream, registry: registry.url.href } }
  } catch (error) {
    await cleanup()
    throw error
  }
}

test('ports all four packages deterministically and verifies a fresh patched frozen install', async () => {
  const { repo, ref, cleanup, cleanupMarker, regeneratorEnv, options } = await fixture('clean')
  const secret = 'FICUS_PI_UPGRADE_FIXTURE_TOKEN'
  process.env[secret] = 'must not reach upstream builds'
  try {
    const head = git(repo, 'rev-parse', 'HEAD')
    // An ignored file keeps its directory in the old overlay; every other emptied directory goes.
    const ignored = join(repo, overlay(from), 'packages/coding-agent/node_modules/.cache/keep')
    write(repo, ignored.slice(repo.length + 1), 'ignored\n')
    expect(git(repo, 'status', '--porcelain', '--untracked-files=all')).toBe('')
    await upgradePi(repo, to, options)
    expect(readFileSync(cleanupMarker, 'utf8')).toBe('done')
    expect(readFileSync(ignored, 'utf8')).toBe('ignored\n')
    expect(existsSync(join(repo, overlay(from), 'packages/agent'))).toBe(false)
    expect(existsSync(join(repo, overlay(from), 'README.md'))).toBe(false)

    // The regenerator (and the upstream builds it runs) sees only the allowlist plus its own inputs.
    const names = [...readFileSync(regeneratorEnv, 'utf8').matchAll(/^([A-Za-z_][A-Za-z0-9_]*)=/gm)].map(
      ([, name]) => name!
    )
    expect(names).toContain('PATH')
    expect(names).toContain('PI_MONO_DIR')
    expect(names).toContain('BUN_INSTALL_CACHE_DIR')
    expect(names).not.toContain(secret)
    const shell = ['PWD', 'OLDPWD', 'SHLVL', '_']
    const allowed = new Set<string>([...upstreamEnvAllowlist, 'PI_MONO_DIR', 'BUN_INSTALL_CACHE_DIR', ...shell])
    expect(names.filter((name) => !allowed.has(name))).toEqual([])
    git(repo, 'add', '.')
    const first = git(repo, 'diff', '--cached', '--no-ext-diff')
    expect(first).toContain('upstream safeguard')
    expect(first).toContain('Historical port evidence.')
    expect(first).not.toContain('diff --git a/.github/ci-pi-patch-gate.test.ts')
    expect(first).not.toContain('diff --git a/scripts/regenerate-pi-coding-agent-patch.sh')
    const manifest = JSON.parse(readFileSync(join(repo, 'apps/core/package.json'), 'utf8'))
    expect(Object.values(manifest.dependencies)).toEqual(packages.map(() => to))
    expect(JSON.parse(readFileSync(join(repo, 'patches/pi-release.json'), 'utf8')).ref).toBe(ref)
    for (const name of patched) {
      expect(existsSync(join(repo, patchPath(name, from)))).toBe(false)
      expect(readFileSync(join(repo, patchPath(name, to)), 'utf8')).toContain('+identity: Ficus')
    }
    // The documented recovery for a partial copy-back: restore tracked files, then drop new patch files.
    git(repo, 'reset', '-q')
    git(repo, 'restore', '.')
    git(repo, 'clean', '-fdq', 'patches')
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(head)
    expect(git(repo, 'status', '--porcelain', '--untracked-files=all')).toBe('')
    rmSync(cleanupMarker)
    rmSync(join(repo, overlay(from), 'packages/coding-agent'), { recursive: true })
    await upgradePi(repo, to, options)
    expect(readFileSync(cleanupMarker, 'utf8')).toBe('done')
    // With nothing ignored left inside it, the old overlay disappears entirely.
    expect(existsSync(join(repo, overlay(from)))).toBe(false)
    git(repo, 'add', '.')
    expect(git(repo, 'diff', '--cached', '--no-ext-diff')).toEqual(first)
  } finally {
    delete process.env[secret]
    await cleanup()
  }
}, 20_000)

test.each([
  ['conflict', /overlay conflict.*packages\/agent\/src\/agent\.ts/i],
  ['absorbed', /overlay delta changed.*packages\/agent\/src\/agent\.ts/i],
  ['ai-conflict', /pi-ai patch conflict/i],
  ['skew', /package skew.*pi-ai/i],
  ['guard', /guard regression.*ci-pi-patch-gate/i],
  [
    'missing-guard',
    /guard regression[\s\S]*No such file or directory: src\/entities\/AgentSession.retry-patch.test.ts/i,
  ],
  ['early-exit-guard', /guard regression[\s\S]*without exactly one final summary/i],
  ['extension-guard', /guard regression[\s\S]*artifact-extension-smoke.test.ts[\s\S]*missing extension/i],
] as const)(
  'leaves the checkout untouched on %s',
  async (kind, diagnostic) => {
    const { repo, cleanup, cleanupMarker, options } = await fixture(kind)
    try {
      await expect(upgradePi(repo, to, options)).rejects.toThrow(diagnostic)
      expect(git(repo, 'status', '--porcelain', '--untracked-files=all')).toBe('')
      if (kind.endsWith('-guard')) expect(readFileSync(cleanupMarker, 'utf8')).toBe('done')
    } finally {
      await cleanup()
    }
  },
  15_000
)

describe('alignBuildLockWithNpm', () => {
  const entry = (key: string, spec: string) => `    "${key}": ["${spec}", "", {}, "sha512-${spec}"],`
  const lock = (...entries: string[]) => ['{', '  "packages": {', ...entries, '  }', '}'].join('\n')
  const npm = {
    packages: {
      'apps/p4': { name: '@earendil-works/p4' },
      'packages/tui': { name: '@earendil-works/pi-tui' },
      'node_modules/marked': { version: '18.0.11' },
      'apps/p4/node_modules/marked': { version: '18.3.0' },
      'node_modules/retry': { version: '0.13.1' },
      'node_modules/proper-lockfile/node_modules/retry': { version: '0.12.0' },
    },
  }

  test('puts back the root version when Bun hoists an app-only version', () => {
    const { text, corrections } = alignBuildLockWithNpm(
      lock(
        entry('marked', 'marked@18.3.0'),
        '',
        entry('zod', 'zod@4.6.7'),
        '',
        entry('@earendil-works/pi-coding-agent/marked', 'marked@18.0.11'),
        '',
        entry('@earendil-works/pi-tui/marked', 'marked@18.0.11'),
        '',
        entry('p2/marked', 'marked@18.0.14')
      ),
      npm
    )
    expect(text).toBe(
      lock(
        entry('marked', 'marked@18.0.11'),
        '',
        entry('zod', 'zod@4.6.7'),
        '',
        entry('p2/marked', 'marked@18.0.14'),
        '',
        entry('p4/marked', 'marked@18.3.0')
      )
    )
    expect(corrections).toEqual(['marked: root 18.3.0 -> 18.0.11, nested p4/marked'])
  })

  test('leaves other hoisting differences alone', () => {
    const original = lock(entry('retry', 'retry@0.12.0'), entry('p-retry/retry', 'retry@0.13.1'))
    expect(alignBuildLockWithNpm(original, npm)).toEqual({ text: original, corrections: [] })
  })

  test('stops when no copy of the root version exists', () => {
    expect(() => alignBuildLockWithNpm(lock(entry('marked', 'marked@18.3.0')), npm)).toThrow(
      /app-only marked@18\.3\.0 but has no copy of marked@18\.0\.11/
    )
  })
})
