import { afterEach, describe, expect, it } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Machine } from './queries'
import {
  boxSetAsideWarnings,
  MACHINE_LAYOUT_PREFLIGHT_PROGRAM,
  machineLayoutPreflightCommand,
  requiresMachineLayoutMigration,
} from './machine-layout-preflight'

const bootstrapScript = join(import.meta.dir, '../../../../../scripts/machine', 'bootstrap.sh')
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'ficus-layout-preflight-'))
  roots.push(root)
  const bin = join(root, 'bin')
  mkdirSync(bin)
  const put = (path: string, content = '') => {
    const target = join(root, path)
    mkdirSync(join(target, '..'), { recursive: true })
    writeFileSync(target, content)
  }
  put('bin/sudo', '#!/bin/sh\n[ "$1" = -n ] || exit 90\nshift\nexec "$@"\n')
  put(
    'bin/getent',
    '#!/bin/sh\n[ -z "${PROBE_GETENT_FAIL:-}" ] || exit "$PROBE_GETENT_FAIL"\ngrep -E "^$1:$2(:|$)" "$PROBE_ACCOUNTS" | sed "s/^[a-z]*://" | grep . && exit 0\nexit 2\n'
  )
  chmodSync(join(bin, 'sudo'), 0o755)
  chmodSync(join(bin, 'getent'), 0o755)
  put('accounts')
  return {
    root,
    put,
    async run(extra: Record<string, string> = {}) {
      const proc = Bun.spawn(['bash', '-c', machineLayoutPreflightCommand(root)], {
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, PROBE_ACCOUNTS: join(root, 'accounts'), ...extra },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      return { stdout, stderr, exitCode }
    },
    /** The guard as bootstrap.sh's main() runs it. */
    async bootstrapGuard() {
      const proc = Bun.spawn(
        ['bash', '-c', 'source "$0"; SUDO=(sudo -n); require_machine_layout_ready', bootstrapScript],
        {
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            PROBE_ACCOUNTS: join(root, 'accounts'),
            FICUS_HOST_ROOT: root,
          },
          stdout: 'pipe',
          stderr: 'pipe',
        }
      )
      const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited])
      return { stderr, exitCode }
    },
  }
}

const ready = 'FICUS_MACHINE_LAYOUT=ready\n'
const required = 'FICUS_MACHINE_LAYOUT=operator-required\n'
const aside = (...names: string[]) => names.map((name) => `FICUS_MACHINE_BOX_SET_ASIDE=${name}\n`).join('') + ready

describe('machine layout automatic-bootstrap preflight', () => {
  it('keeps the machine-level guard in bootstrap.sh byte-identical to the executed Core probe', () => {
    const script = readFileSync(bootstrapScript, 'utf8')
    const embedded = script.split("<<'FICUS_LAYOUT_PREFLIGHT'\n")[1]?.split('\nFICUS_LAYOUT_PREFLIGHT')[0]
    expect(embedded).toBe(MACHINE_LAYOUT_PREFLIGHT_PROGRAM)
  })

  // The guard is machine-level only. A per-box copy in box-provision.sh scanned
  // every sibling box home on each provision and refused healthy boxes whenever
  // a neighbor was momentarily half-built or half-removed (2026-10-30).
  it('box-provision.sh carries no copy of the machine-wide guard', () => {
    const script = readFileSync(join(import.meta.dir, '../../../../../scripts/machine', 'box-provision.sh'), 'utf8')
    expect(script).not.toContain('FICUS_LAYOUT_PREFLIGHT')
  })

  it('allows a fresh host without creating any machine paths', async () => {
    const f = fixture()
    expect(await f.run()).toEqual({ exitCode: 0, stdout: ready, stderr: '' })
  })

  it('allows canonical machine/box layouts and settled journals', async () => {
    const f = fixture()
    f.put('opt/ficus/prebaked')
    f.put('home/box_fixture/.ficus/server.env')
    f.put('etc/systemd/system/ficus-box-box_fixture.service')
    for (const done of ['DONE', 'REVERSED']) {
      f.put(`var/backups/ficus-host-migrate/machine-${done}/STEPS`, 'S3\n')
      f.put(`var/backups/ficus-host-migrate/machine-${done}/${done}`)
    }
    expect((await f.run()).stdout).toBe(ready)
  })
  it('refuses a real pre-rename machine root even when no box has been registered', async () => {
    const f = fixture()
    f.put('opt/tau/server/server.js')
    expect(await f.run()).toEqual({ exitCode: 0, stdout: required, stderr: '' })
  })
  it('refuses real pre-rename browser and box units beside canonical services', async () => {
    for (const oldPath of [
      'etc/systemd/system/tau-browser.service',
      'etc/systemd/system/tau-box-box_fixture.service',
      'etc/systemd/system/tau-box-box_fixture.slice.d/50-tau-box.conf',
      'etc/systemd/system/user-1001.slice.d/50-tau-box.conf',
    ]) {
      const f = fixture()
      f.put('opt/ficus/prebaked')
      f.put('home/box_fixture/.ficus/server.env')
      f.put('etc/systemd/system/ficus-box-box_fixture.service')
      f.put('accounts', 'passwd:box_fixture:x:1001:1001::/home/box_fixture:/bin/bash\n')
      f.put(oldPath)
      expect((await f.run()).stdout).toBe(required)
    }
  })
  it('sets a box with an unexpected home aside by itself, and changes nothing in it', async () => {
    for (const path of [
      '.tau/server.env',
      '.config/systemd/user/tau-sandbox-server.service',
      '.config/systemd/user/tau-sandbox-server.socket',
      '.config/systemd/user/tau-sandbox-server-proxy.service',
    ]) {
      const f = fixture()
      f.put('opt/ficus/prebaked')
      f.put('home/box_aaa/.ficus/server.env')
      f.put('etc/systemd/system/ficus-box-box_aaa.service')
      f.put('home/box_fixture/.ficus/server.env')
      f.put('etc/systemd/system/ficus-box-box_fixture.service')
      f.put(`home/box_fixture/${path}`, 'kept')
      expect(await f.run()).toEqual({ exitCode: 0, stdout: aside('box_fixture'), stderr: '' })
      expect(readFileSync(join(f.root, 'home/box_fixture', path), 'utf8')).toBe('kept')
    }
    const f = fixture()
    f.put('opt/ficus/prebaked')
    // No .ficus and no unit; a linked .ficus; and .ficus without a unit.
    f.put('home/box_empty/unknown')
    f.put('home/box_linked/elsewhere/server.env')
    f.put('etc/systemd/system/ficus-box-box_linked.service')
    symlinkSync('elsewhere', join(f.root, 'home/box_linked/.ficus'))
    f.put('home/box_no_unit/.ficus/server.env')
    f.put('home/box_user/.ficus/server.env')
    f.put('home/box_user/.config/systemd/user/ficus-sandbox-server.service')
    expect((await f.run()).stdout).toBe(aside('box_empty', 'box_linked', 'box_no_unit'))
  })
  it('refuses the machine, not only the box, for a box that was never provisioned since the rename', async () => {
    // The home alone does not tell: the account's root-owned limits file does.
    const f = fixture()
    f.put('opt/ficus/prebaked')
    f.put('home/box_fixture/.tau/server.env')
    f.put('accounts', 'passwd:box_fixture:x:1001:1001::/home/box_fixture:/bin/bash\n')
    f.put('etc/systemd/system/user-1002.slice.d/50-tau-box.conf')
    expect((await f.run()).stdout).toBe(aside('box_fixture'))
    f.put('etc/systemd/system/user-1001.slice.d/50-tau-box.conf')
    expect((await f.run()).stdout).toBe(required)
    expect(await f.bootstrapGuard()).toMatchObject({ exitCode: 3 })
  })
  it('bootstrap.sh continues past a box set aside and names it, and still refuses an old machine', async () => {
    const f = fixture()
    f.put('opt/ficus/prebaked')
    expect(await f.bootstrapGuard()).toEqual({ exitCode: 0, stderr: '' })
    f.put('home/box_fixture/.tau/server.env')
    f.put('home/box_other/unknown')
    const { exitCode, stderr } = await f.bootstrapGuard()
    expect(exitCode).toBe(0)
    const warnings = boxSetAsideWarnings(stderr)
    expect(warnings).toHaveLength(2)
    expect(warnings[0]).toContain('box box_fixture set aside')
    expect(warnings[0]).toContain('provision the box again')
    expect(warnings[1]).toContain('box box_other set aside')
    f.put('opt/tau/server/server.js')
    const refused = await f.bootstrapGuard()
    expect(refused.exitCode).toBe(3)
    expect(refused.stderr).toContain('predates the finalized Ficus layout')
  })
  it('takes root record of the current layout over anything a box keeps in its home', async () => {
    const proof = 'var/lib/ficus/box-tmp/box_fixture/layout'
    for (const home of [
      'home/box_fixture/.tau/server.env',
      'home/box_fixture/.config/systemd/user/tau-sandbox-server.service',
      'home/box_fixture/no-dot-ficus-and-no-unit',
    ]) {
      const f = fixture()
      f.put('opt/ficus/prebaked')
      f.put(home)
      expect((await f.run()).stdout).toBe(aside('box_fixture'))
      f.put(proof, 'ficus\n')
      expect(await f.run()).toEqual({ exitCode: 0, stdout: ready, stderr: '' })
    }
  })
  it('still refuses a machine that was not migrated, whatever some boxes have a record of', async () => {
    for (const oldPath of [
      'opt/tau/server/server.js',
      'etc/systemd/system/tau-browser.service',
      'etc/systemd/system/tau-box-box_fixture.service',
      'var/backups/ficus-host-migrate/machine-pending/STEPS',
      // Another box, without a record.
      'etc/systemd/system/user-1002.slice.d/50-tau-box.conf',
    ]) {
      const f = fixture()
      f.put('opt/ficus/prebaked')
      f.put('home/box_fixture/.ficus/server.env')
      f.put('var/lib/ficus/box-tmp/box_fixture/layout', 'ficus\n')
      f.put('home/box_other/.tau/server.env')
      f.put('accounts', 'passwd:box_other:x:1002:1002::/home/box_other:/bin/bash\n')
      f.put(oldPath)
      expect((await f.run()).stdout).toBe(required)
    }
  })
  it('does not take a link for the record', async () => {
    const f = fixture()
    f.put('opt/ficus/prebaked')
    f.put('home/box_fixture/.tau/server.env')
    f.put('var/lib/ficus/box-tmp/box_fixture/other', 'ficus\n')
    symlinkSync('other', join(f.root, 'var/lib/ficus/box-tmp/box_fixture/layout'))
    expect((await f.run()).stdout).toBe(aside('box_fixture'))
  })
  it('allows old-name compatibility symlinks while canonical files remain real', async () => {
    const f = fixture()
    f.put('opt/ficus/prebaked')
    f.put('home/box_fixture/.ficus/server.env')
    f.put('etc/systemd/system/ficus-box-box_fixture.service')
    symlinkSync('ficus', join(f.root, 'opt/tau'))
    symlinkSync('ficus-box-box_fixture.service', join(f.root, 'etc/systemd/system/tau-box-box_fixture.service'))
    symlinkSync('.ficus', join(f.root, 'home/box_fixture/.tau'))
    expect((await f.run()).stdout).toBe(ready)
  })
  it('refuses a stranded old browser account and fails closed on account lookup errors', async () => {
    const f = fixture()
    f.put('accounts', 'passwd:tau-browser\n')
    expect((await f.run()).stdout).toBe(required)
    const failed = await f.run({ PROBE_GETENT_FAIL: '1' })
    expect(failed.exitCode).not.toBe(0)
    expect(failed.stdout).not.toContain(ready)
  })
  it('refuses pending journals and existing boxes on a machine without the current root', async () => {
    for (const path of ['var/backups/ficus-host-migrate/machine-pending/STEPS', 'home/box_fixture/unknown']) {
      const f = fixture()
      f.put(path)
      expect((await f.run()).stdout).toBe(required)
    }
  })
  it('refuses a home that is not a directory', async () => {
    const f = fixture()
    f.put('opt/ficus/prebaked')
    f.put('home/elsewhere/.ficus/server.env')
    symlinkSync('elsewhere', join(f.root, 'home/box_fixture'))
    expect((await f.run()).stdout).toBe(required)
  })
  it('refuses symlinked canonical roots and settings', async () => {
    const f = fixture()
    f.put('target/file')
    f.put('opt/placeholder')
    symlinkSync('../target', join(f.root, 'opt/ficus'))
    expect((await f.run()).stdout).toBe(required)
  })

  it('interprets only explicit successful probe results; SSH and malformed results fail closed', async () => {
    const machine = { id: 'fixture' } as Machine
    for (const [stdout, expected] of [
      [ready, false],
      [aside('box_a', 'box_b'), false],
      [required, true],
    ] as const) {
      expect(
        await requiresMachineLayoutMigration(machine, {
          run: async (_machine, command, opts) => {
            expect(command).toStartWith('sudo -n bash -c ')
            expect(opts?.timeoutMs).toBe(30_000)
            return { exitCode: 0, stdout, stderr: '' }
          },
        })
      ).toBe(expected)
    }
    for (const result of [
      { exitCode: 255, stdout: ready, stderr: 'SSH failed' },
      { exitCode: 0, stdout: '', stderr: '' },
      { exitCode: 0, stdout: `${required}${ready}`, stderr: '' },
      { exitCode: 0, stdout: aside('box_a').replace(ready, ''), stderr: '' },
    ]) {
      await expect(requiresMachineLayoutMigration(machine, { run: async () => result })).rejects.toThrow('preflight')
    }
    await expect(
      requiresMachineLayoutMigration(machine, {
        run: async () => {
          throw new Error('timeout')
        },
      })
    ).rejects.toThrow('timeout')
  })
})
