import { expect, test } from 'bun:test'
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expectCleanExit, expectFailedExit, runCapturedProcess } from '../../../test-utils/captured-process'
import { sha512Base64 } from '../../../test-utils/fake-npm-setup-sandbox'

const repoRoot = join(import.meta.dir, '../../../../../..')

// Build from a disposable copy of the production plugin and its source dependencies,
// so the test can change the lock and then delete the entire build input tree.
function bundleFixture() {
  const root = mkdtempSync(join(tmpdir(), 'ficus-notion-bundle-'))
  const source = join(root, 'source')
  const runtime = join(root, 'runtime')
  const integrations = join(source, 'apps/core/src/services/integrations')
  const lockfile = join(source, 'bun.lock')
  mkdirSync(integrations, { recursive: true })
  mkdirSync(runtime)
  for (const file of [
    'notion/plugin.ts',
    'notion/built-cli-release.ts',
    'npm-global-install.ts',
    'authorization/credential-bundle.ts',
  ]) {
    const target = join(integrations, file)
    mkdirSync(dirname(target), { recursive: true })
    cpSync(join(import.meta.dir, '..', file), target)
  }
  symlinkSync(join(repoRoot, 'node_modules'), join(source, 'node_modules'))
  writeFileSync(
    join(source, 'entry.ts'),
    `import { notionPlugin } from './apps/core/src/services/integrations/notion/plugin'
console.log(JSON.stringify(notionPlugin.sandbox))`
  )

  return {
    writeLock(packages: string) {
      writeFileSync(
        lockfile,
        `{
        "lockfileVersion": 1,
        "workspaces": { "apps/core": { "name": "core", "devDependencies": { "ntn": "^0.99.0", }, }, },
        "packages": { ${packages} },
      }`
      )
    },
    build: (name: string) =>
      runCapturedProcess([process.execPath, 'build', 'entry.ts', '--target=bun', '--outfile', join(runtime, name)], {
        cwd: source,
        timeoutMs: 3000,
      }),
    run: (name: string) => runCapturedProcess([process.execPath, name], { cwd: runtime, timeoutMs: 3000 }),
    removeSource() {
      rmSync(source, { recursive: true })
      expect(existsSync(lockfile)).toBe(false)
    },
    dispose: () => rmSync(root, { recursive: true, force: true }),
  }
}

const resolution = (version: string, digest: string) => `["ntn@${version}", "", {}, "sha512-${digest}"]`

test('a lockfile-only ntn bump changes the shipped setup and readiness without a runtime checkout', async () => {
  const fixture = bundleFixture()
  const builds = [
    { name: 'first.js', version: '0.99.1', digest: sha512Base64('first tarball') },
    { name: 'next.js', version: '0.99.2', digest: sha512Base64('next tarball') },
  ]
  try {
    for (const { name, version, digest } of builds) {
      fixture.writeLock(`"ntn": ${resolution(version, digest)},`)
      expectCleanExit(await fixture.build(name))
    }
    fixture.removeSource()
    for (const { name, version, digest } of builds) {
      const bundled = await fixture.run(name)
      expectCleanExit(bundled)
      const { setupSteps, readiness } = JSON.parse(bundled.stdout)
      expect(setupSteps[0].id).toBe(`notion-cli@${version}`)
      expect(setupSteps[0].script).toContain(`https://registry.npmjs.org/ntn/-/ntn-${version}.tgz`)
      expect(setupSteps[0].script).toContain(`test "$actual" = "${digest}"`)
      expect(readiness).toEqual([{ id: 'notion-cli', command: 'ntn --version', expectedSubstring: version }])
    }
  } finally {
    fixture.dispose()
  }
}, 15_000) // Two clean builds and two isolated runtime subprocesses.

test('the build rejects missing, ambiguous and malformed ntn resolutions', async () => {
  const fixture = bundleFixture()
  const entry = resolution('0.99.1', sha512Base64('first tarball'))
  try {
    for (const [packages, failure] of [
      ['', 'no ntn resolution'],
      ['"ntn": ["ntn@latest", "", {}, "wrong"],', 'expected an exact default-registry ntn version'],
      [`"ntn": ${entry}, "ntn": ${entry},`, 'duplicate "ntn"'],
      [`"ntn": ${entry}, "core/ntn": ${entry},`, 'ambiguous ntn resolution'],
      [`"ntn": ${resolution('0.99.1', 'invalid')},`, 'invalid SHA-512 integrity'],
    ] as const) {
      fixture.writeLock(packages)
      const bundled = await fixture.build('invalid.js')
      expectFailedExit(bundled)
      expect(bundled.stderr).toContain(failure)
    }
  } finally {
    fixture.dispose()
  }
}, 20_000) // Each invalid lockfile is checked by a new build subprocess.
