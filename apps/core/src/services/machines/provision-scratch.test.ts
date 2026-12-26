import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { buildScratchFileCommand, PROVISION_SCRATCH_PROGRAM, PROVISION_SCRATCH_ROOT } from './provision-scratch'

const repoRoot = resolve(import.meta.dir, '../../../../..')

describe('provisioning scratch directory', () => {
  it('is the same program and place in the scripts that run without Core', () => {
    expect(PROVISION_SCRATCH_PROGRAM).not.toContain("'")
    for (const [file, root] of [
      ['scripts/machine/bootstrap.sh', `"\${FICUS_HOST_ROOT}${PROVISION_SCRATCH_ROOT}"`],
      ['scripts/setup/lib.sh', `"\${FICUS_PROVISION_SCRATCH_ROOT:-${PROVISION_SCRATCH_ROOT}}"`],
    ]) {
      const script = readFileSync(join(repoRoot, file), 'utf8')
      expect(script).toContain(`PROVISION_SCRATCH_PROGRAM='${PROVISION_SCRATCH_PROGRAM}'\n`)
      expect(script).toContain(`PROVISION_SCRATCH_ROOT=${root}\n`)
    }
    expect(readFileSync(join(repoRoot, 'scripts/setup/ficus-backup.sh.tmpl'), 'utf8')).toContain(
      `SCRATCH_ROOT=\${FICUS_PROVISION_SCRATCH_ROOT:-${PROVISION_SCRATCH_ROOT}}\n`
    )
  })

  it('refuses a file name that is not a plain name', () => {
    expect(() => buildScratchFileCommand({ fileName: '../x', content: '', run: 'true' })).toThrow(
      /invalid scratch file/
    )
  })
})

// The real command under a real shell. Only ownership is stubbed: an
// unprivileged test cannot give files to root.
describe.skipIf(!Bun.which('sha256sum'))('buildScratchFileCommand (real shell)', () => {
  let base: string
  let root: string
  let bin: string
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'ficus-scratch-test-'))
    root = join(base, 'var/lib/ficus/provision')
    bin = join(base, 'bin')
    mkdirSync(bin)
    mkdirSync(join(base, 'var/lib'), { recursive: true })
    const stub = (name: string, body: string) =>
      writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 })
    stub('sudo', 'exec "$@"')
    stub('chown', `echo "$*" >> '${base}/chown.log'`)
    stub(
      'install',
      `echo "$*" >> '${base}/install.log'; args=(); while [ $# -gt 0 ]; do case "$1" in -o | -g) shift ;; ` +
        `*) args+=("$1") ;; esac; shift; done; exec '${Bun.which('install')}' "\${args[@]}"`
    )
  })
  afterEach(() => rmSync(base, { recursive: true, force: true }))

  async function run(content: string, script: string, stdin = content) {
    const proc = Bun.spawn(['sh', '-c', buildScratchFileCommand({ fileName: 'f.sh', content, run: script, root })], {
      env: { PATH: `${bin}:${process.env.PATH}` },
      stdin: new Blob([stdin]),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    return { stdout, stderr, exitCode }
  }

  it('runs the exact content from a private directory in a closed root-owned one, then removes it', async () => {
    const content = 'echo "ran $1"; stat -c %a "$(dirname "$0")" "$0" 2>/dev/null || stat -f %Lp "$(dirname "$0")"\n'
    const result = await run(content, 'bash "$file" now </dev/null')
    expect(result).toMatchObject({ exitCode: 0, stderr: '' })
    expect(result.stdout).toStartWith('ran now\n700\n')
    expect(statSync(root).mode & 0o777).toBe(0o710)
    expect(readFileSync(join(base, 'install.log'), 'utf8')).toContain(`-m 0710 -o root -g ${process.getgid!()} ${root}`)
    expect(readFileSync(join(base, 'chown.log'), 'utf8')).toStartWith(
      `${process.getuid!()}:${process.getgid!()} ${root}/run.`
    )
    expect(readdirSync(root)).toEqual([])
  })

  it('keeps the exit status and still removes the directory when the command fails', async () => {
    expect(await run('exit 7\n', 'bash "$file"')).toMatchObject({ exitCode: 7 })
    expect(readdirSync(root)).toEqual([])
  })

  it('does not use a transfer that ended early', async () => {
    const result = await run('echo one\necho two\n', `touch '${base}/used'`, 'echo one\n')
    expect(result.exitCode).toBe(74)
    expect(result.stderr).toContain('incomplete')
    expect(existsSync(join(base, 'used'))).toBe(false)
    expect(readdirSync(root)).toEqual([])
  })

  it('gives concurrent runs separate directories', async () => {
    const results = await Promise.all([1, 2, 3].map((n) => run(`echo ${n}\n`, 'echo "$dir"; cat "$file"')))
    expect(new Set(results.map((r) => r.stdout.split('\n')[0])).size).toBe(3)
    expect(results.map((r) => r.stdout.split('\n')[1])).toEqual(['echo 1', 'echo 2', 'echo 3'])
  })

  it('removes what a killed run left behind after a day, and nothing newer', async () => {
    for (const name of ['run.old', 'run.new']) mkdirSync(join(root, name), { recursive: true })
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000)
    utimesSync(join(root, 'run.old'), old, old)
    expect((await run('true\n', 'true')).exitCode).toBe(0)
    expect(readdirSync(root)).toEqual(['run.new'])
  })

  it('refuses a linked directory instead of following it', async () => {
    mkdirSync(join(base, 'elsewhere'))
    mkdirSync(join(base, 'var/lib/ficus'))
    symlinkSync(join(base, 'elsewhere'), root)
    const result = await run('true\n', `touch '${base}/used'`)
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('refusing linked provisioning directory')
    expect(existsSync(join(base, 'used'))).toBe(false)
    expect(readdirSync(join(base, 'elsewhere'))).toEqual([])
  })
})
