import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCapturedProcess, type ProcessOutcome } from './captured-process'

/**
 * A throwaway directory tree for running an integration setup script with a
 * fake `curl` and `npm`, so integrity checks can be exercised without the network.
 *
 * `curl` copies the fixture tarball to the requested path; `npm install` checks
 * that it was handed those bytes, records its arguments and replaces the installed binary. A
 * pre-existing binary is planted first, so a test can prove a rejected archive
 * left it untouched.
 *
 * Like the npm bundled with the pinned Node.js, `npm install` fails with
 * ENOTEMPTY while the global modules directory holds a package copy that an
 * interrupted install left behind (see `plantInterruptedInstall`).
 */
export interface FakeNpmSetupSandbox {
  /** Run `script` with bash, as the toolchain adapters run setup.sh. */
  run(script: string): Promise<ProcessOutcome>
  /** URL of every download, one line each. */
  downloads(): string[]
  /** Arguments of every `npm install` call, one line each. */
  installs(): string[]
  /** Content of `$DEVBOX_PROJECT_ROOT/npm/bin/<binary>`. */
  installedBinary(): string
  /** Leave what an install killed midway leaves: the previous copy, renamed and never deleted. */
  plantInterruptedInstall(packageName: string): void
  /** Entries of `$DEVBOX_PROJECT_ROOT/npm/lib/node_modules`, hidden ones included. */
  globalModules(): string[]
  /** Entries left in TMPDIR and in the working directory after the run. */
  leftovers(): { temp: string[]; work: string[] }
  /** Absolute path of a file in the sandbox root, for marker files written by a script. */
  path(name: string): string
  exists(name: string): boolean
  dispose(): void
}

export const ORIGINAL_BINARY = 'original-cli'
export const INSTALLED_BINARY = 'installed-cli'

export function sha512Base64(content: string): string {
  return createHash('sha512').update(content).digest('base64')
}

export function createFakeNpmSetupSandbox(binary: string, tarball: string): FakeNpmSetupSandbox {
  const root = mkdtempSync(join(tmpdir(), 'integration-setup-'))
  const bin = join(root, 'bin')
  const temp = join(root, 'tmp')
  const work = join(root, 'work')
  const project = join(root, 'project')
  const installLog = join(root, 'npm-install.log')
  const downloadLog = join(root, 'curl.log')
  for (const path of [bin, temp, work, join(project, 'npm/bin')]) mkdirSync(path, { recursive: true })
  writeFileSync(join(project, 'npm/bin', binary), ORIGINAL_BINARY)
  writeFileSync(join(root, 'tarball'), tarball)
  writeFileSync(
    join(bin, 'curl'),
    [
      '#!/bin/sh',
      'set -eu',
      'while [ "$1" != --output ]; do shift; done',
      'test "$#" -eq 3',
      `printf '%s\\n' "$3" >> '${downloadLog}'`,
      `cp '${join(root, 'tarball')}' "$2"`,
    ].join('\n') + '\n',
    { mode: 0o755 }
  )
  writeFileSync(join(bin, 'node'), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 })
  writeFileSync(
    join(bin, 'npm'),
    [
      '#!/bin/sh',
      'case "$1" in',
      '  install)',
      `    printf '%s\\n' "$*" >> '${installLog}'`,
      '    for archive do :; done',
      `    cmp -s '${join(root, 'tarball')}' "$archive" || exit 98`,
      '    for retired in "$DEVBOX_PROJECT_ROOT/npm/lib/node_modules"/.*-????????; do',
      '      if [ -d "$retired" ]; then echo "npm error code ENOTEMPTY" >&2; exit 217; fi',
      '    done',
      `    printf '${INSTALLED_BINARY}' > "$DEVBOX_PROJECT_ROOT/npm/bin/${binary}" ;;`,
      '  *) exit 99 ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 }
  )

  return {
    run: (script) =>
      runCapturedProcess(['bash', '-c', script], {
        cwd: work,
        env: { HOME: root, TMPDIR: temp, PATH: `${bin}:/usr/bin:/bin`, DEVBOX_PROJECT_ROOT: project },
        timeoutMs: 10_000,
      }),
    downloads: () => readLog(downloadLog),
    installs: () => readLog(installLog),
    installedBinary: () => readFileSync(join(project, 'npm/bin', binary), 'utf8'),
    plantInterruptedInstall: (packageName) => {
      const modules = join(project, 'npm/lib/node_modules')
      for (const directory of [packageName, `.${packageName}-YlvI7LY8`]) {
        mkdirSync(join(modules, directory, 'dist'), { recursive: true })
        writeFileSync(join(modules, directory, 'dist/cli.js'), 'previous copy')
      }
    },
    globalModules: () => readdirSync(join(project, 'npm/lib/node_modules')).sort(),
    leftovers: () => ({ temp: readdirSync(temp), work: readdirSync(work) }),
    path: (name) => join(root, name),
    exists: (name) => existsSync(join(root, name)),
    dispose: () => rmSync(root, { recursive: true, force: true }),
  }
}

function readLog(path: string): string[] {
  return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n') : []
}
