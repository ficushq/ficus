import { expect, test } from 'bun:test'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expectCleanExit, expectFailedExit, runCapturedProcess } from '../../../test-utils/captured-process'
import { sha512Base64 } from '../../../test-utils/fake-npm-setup-sandbox'

function copyBuildInputs(source: string) {
  const integrations = join(source, 'apps/core/src/services/integrations')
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
  // Resolve from the Core importer, then copy only the two package inputs. The
  // workspace package contributes source and its exports map, not its node_modules.
  const modules = join(source, 'apps/core/node_modules')
  const parser = dirname(Bun.resolveSync('jsonc-parser/package.json', import.meta.dir))
  const sharedRegistry = Bun.resolveSync('@ficus/shared/oauth-providers', import.meta.dir)
  const shared = join(dirname(sharedRegistry), '../..')
  const parserTarget = join(modules, 'jsonc-parser')
  const sharedTarget = join(modules, '@ficus/shared')
  mkdirSync(sharedTarget, { recursive: true })
  cpSync(realpathSync(parser), parserTarget, { recursive: true, dereference: true })
  cpSync(join(shared, 'package.json'), join(sharedTarget, 'package.json'))
  cpSync(join(shared, 'src'), join(sharedTarget, 'src'), { recursive: true, dereference: true })
  const physicalModules = join(realpathSync(source), 'apps/core/node_modules')
  expect(realpathSync(parserTarget)).toBe(join(physicalModules, 'jsonc-parser'))
  expect(realpathSync(sharedTarget)).toBe(join(physicalModules, '@ficus/shared'))
}

// The build inputs can be deleted before launching the bundles from a separate directory.
function bundleFixture() {
  const root = mkdtempSync(join(tmpdir(), 'ficus-notion-bundle-'))
  const source = join(root, 'source')
  const runtime = join(root, 'runtime')
  const home = join(root, 'home')
  const cache = join(home, 'cache')
  const lockfile = join(source, 'bun.lock')
  const dispose = () => rmSync(root, { recursive: true, force: true })
  try {
    mkdirSync(runtime)
    mkdirSync(cache, { recursive: true })
    copyBuildInputs(source)
    writeFileSync(
      join(source, 'entry.ts'),
      `import { notionPlugin } from './apps/core/src/services/integrations/notion/plugin'
console.log(JSON.stringify(notionPlugin.sandbox))`
    )
  } catch (error) {
    dispose()
    throw error
  }

  const bun = (args: string[], cwd: string) =>
    runCapturedProcess([process.execPath, '--no-install', '--no-env-file', ...args], {
      cwd,
      env: { HOME: home, BUN_INSTALL_CACHE_DIR: cache },
      timeoutMs: 3000,
    })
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
    build: (name: string) => bun(['build', 'entry.ts', '--target=bun', '--outfile', join(runtime, name)], source),
    run: (name: string) => bun([name], runtime),
    removeSource() {
      rmSync(source, { recursive: true })
      expect(existsSync(lockfile)).toBe(false)
    },
    expectOnlyOutputs(names: string[]) {
      expect(readdirSync(runtime).sort()).toEqual([...names].sort())
      expect(readdirSync(cache)).toEqual([])
    },
    dispose,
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
    fixture.expectOnlyOutputs(builds.map(({ name }) => name))
  } finally {
    fixture.dispose()
  }
}, 15_000) // Two clean builds and two isolated runtime subprocesses.

test('the build rejects missing, ambiguous and malformed ntn resolutions', async () => {
  const fixture = bundleFixture()
  const entry = resolution('0.99.1', sha512Base64('first tarball'))
  // Each malformed tuple breaks exactly one field of a valid entry, so its case fails
  // only on the check that guards that field.
  const fields = JSON.parse(entry) as unknown[]
  const malformed = (index: number, value: unknown) => JSON.stringify(fields.with(index, value))
  const notExactDefault = 'expected an exact default-registry ntn version'
  try {
    for (const [packages, failure] of [
      ['', 'no ntn resolution'],
      [`"ntn": ${malformed(0, 'ntn@latest')},`, notExactDefault],
      [`"ntn": ${malformed(1, 'https://registry.example.com/')},`, notExactDefault],
      [`"ntn": ${JSON.stringify([...fields, ''])},`, notExactDefault],
      [`"ntn": ${JSON.stringify(fields.slice(0, 3))},`, notExactDefault],
      [`"ntn": ${entry}, "ntn": ${entry},`, 'duplicate "ntn"'],
      [`"ntn": ${entry}, "core/ntn": ${entry},`, 'ambiguous ntn resolution'],
      [`"ntn": ${malformed(3, 'sha512-invalid')},`, 'invalid SHA-512 integrity'],
    ] as const) {
      fixture.writeLock(packages)
      const bundled = await fixture.build('invalid.js')
      expectFailedExit(bundled)
      expect(bundled.stderr).toContain(failure)
    }
    fixture.expectOnlyOutputs([])
  } finally {
    fixture.dispose()
  }
}, 20_000) // Each invalid lockfile is checked by a new build subprocess.
