import { foreignUnits, FOREIGN_BOX_UNIT_PREFIX, FOREIGN_USER_UNIT_PREFIX } from './foreign-unit.fixture'
import { afterEach, describe, expect, it } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  captureRuntimeCommand,
  readReprovisionEnvCommand,
  restoreRuntimeCommand,
  verifyInstalledCommand,
} from './box-reprovision-runtime'
import type { MachineBox } from './queries'
import {
  BOX_DOT_DIR,
  BOX_USER_SYSTEMCTL_SCRIPT,
  boxDotDir,
  boxUnitControl,
  boxUnixUser,
  boxUserSystemctl,
} from './box-paths'

describe('box unit names', () => {
  it('puts an agent_* box on ficus-box-<user> system units', () => {
    const unixUser = boxUnixUser('agent_x')
    const ctl = boxUnitControl({ sandboxId: 'agent_x', unixUser })
    expect(ctl.mode).toBe('system')
    expect(ctl.unit).toBe(`ficus-box-${unixUser}.service`)
    expect(ctl.socket).toBe(`ficus-box-${unixUser}.socket`)
    expect(ctl.proxy).toBe(`ficus-box-${unixUser}-proxy.service`)
    expect(ctl.allUnits).toBe(`${ctl.socket} ${ctl.proxy} ${ctl.unit}`)
    expect(foreignUnits(ctl).unit).toBe(`${FOREIGN_BOX_UNIT_PREFIX}-${unixUser}.service`)
    expect(foreignUnits(ctl).allUnits).toBe(
      `${FOREIGN_BOX_UNIT_PREFIX}-${unixUser}.socket ${FOREIGN_BOX_UNIT_PREFIX}-${unixUser}-proxy.service ${FOREIGN_BOX_UNIT_PREFIX}-${unixUser}.service`
    )
  })

  it('puts squad and unknown boxes on ficus-sandbox-server user units', () => {
    for (const sandboxId of ['squad_s1', 'system_manager_u1', 'sb-legacy']) {
      const ctl = boxUnitControl({ sandboxId, unixUser: boxUnixUser(sandboxId) })
      expect(ctl.mode).toBe('user')
      expect(ctl.unit).toBe('ficus-sandbox-server.service')
      expect(ctl.socket).toBe('ficus-sandbox-server.socket')
      expect(ctl.proxy).toBe('ficus-sandbox-server-proxy.service')
      expect(foreignUnits(ctl).unit).toBe(`${FOREIGN_USER_UNIT_PREFIX}.service`)
    }
  })

  it('reads only the canonical journal after finalization', () => {
    const unixUser = boxUnixUser('agent_x')
    const ctl = boxUnitControl({ sandboxId: 'agent_x', unixUser })
    expect(ctl.journalctl).toBe(`sudo journalctl -u ${ctl.unit}`)
  })

  it('has no runtime fallback probe for old system or user units', () => {
    const ctl = boxUnitControl({ sandboxId: 'agent_x', unixUser: boxUnixUser('agent_x') })
    expect('legacyIsActiveCommand' in ctl).toBe(false)
  })

  it('the box HOME dot dir is .ficus', () => {
    expect(BOX_DOT_DIR).toBe('.ficus')
    expect(boxDotDir('/home/box_0123456789ab')).toBe('/home/box_0123456789ab/.ficus')
  })
})

/**
 * `onHost` and the legacy probe are REMOTE SHELL PROGRAMS: run them through
 * real bash with systemctl stubbed, so a program that picks the wrong unit set
 * fails here rather than on a live box.
 */
describe('box unit commands on the host (executed)', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  /** `systemctl show -p LoadState --value <unit>` answers `loaded` for every
   *  unit in $LOADED (space-separated); every other verb echoes its argv.
   *  Every systemctl call is also logged to $CALLS as
   *  `<user>|<runtime dir>|<session bus>|<argv>`. Each way of opening a logind
   *  session for the box user (the --machine transport, sudo -i, runuser -l,
   *  su, systemd-run, machinectl) is logged to $SESSIONS and fails. */
  function stubs(): string {
    const dir = mkdtempSync(join(tmpdir(), 'box-paths-stub-'))
    dirs.push(dir)
    const opensSession = 'echo "$(basename "$0") $*" >>"${SESSIONS:-/dev/null}"; exit 97'
    const files: Record<string, string[]> = {
      sudo: [
        `case " $* " in *" -i "*|*" --login "*) ${opensSession} ;; esac`,
        'if [ "$1" = "-u" ]; then STUB_AS_USER=$2; export STUB_AS_USER; shift 2; fi',
        'exec "$@"',
      ],
      runuser: [
        `[ "$1" = -u ] && [ "$3" = -- ] || { ${opensSession}; }`,
        'STUB_AS_USER=$2; export STUB_AS_USER; shift 3',
        'exec "$@"',
      ],
      su: [opensSession],
      'systemd-run': [opensSession],
      machinectl: [opensSession],
      id: ['[ "$1" = -u ] && [ "$2" = -- ] && [ -n "$3" ] || exit 1', 'echo 1001'],
      systemctl: [
        `for a in "$@"; do case "$a" in --machine*|-M) ${opensSession} ;; esac; done`,
        'printf "%s|%s|%s|%s\\n" "${STUB_AS_USER:-root}" "${XDG_RUNTIME_DIR:-}" "${DBUS_SESSION_BUS_ADDRESS:-}" "$*" >>"${CALLS:-/dev/null}"',
        'last=""; for a in "$@"; do last="$a"; done',
        'case " $* " in',
        '  " start user@"*) ;;',
        '  *" show "*) case " $LOADED " in *" $last "*) echo loaded ;; *) echo not-found ;; esac ;;',
        '  *" is-active "*) for a in "$@"; do case " $ACTIVE " in *" $a "*) echo active ;; esac; done; echo inactive ;;',
        '  *) echo "RAN $*" ;;',
        'esac',
      ],
    }
    for (const [name, lines] of Object.entries(files)) {
      writeFileSync(join(dir, name), ['#!/bin/sh', ...lines, ''].join('\n'))
      chmodSync(join(dir, name), 0o755)
    }
    return dir
  }

  async function run(command: string, env: Record<string, string>): Promise<string> {
    const proc = Bun.spawn(['bash', '-c', command], {
      env: { PATH: `${stubs()}:/usr/bin:/bin`, uid: '1000', ...env },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const out = await new Response(proc.stdout).text()
    await proc.exited
    return out.trim()
  }

  for (const sandboxId of ['agent_x', 'squad_s1']) {
    const ctl = boxUnitControl({ sandboxId, unixUser: boxUnixUser(sandboxId) })
    const stop = ctl.onHost((names) => `${ctl.systemctl} stop ${names.allUnits}`)
    // What the stub prints for a non-probe verb: its own argv.
    const ran = (units: string) => `RAN ${ctl.mode === 'user' ? '--user ' : ''}stop ${units}`

    it(`${ctl.mode} mode: drives the Ficus units when they are loaded`, async () => {
      expect(await run(stop, { LOADED: `${ctl.unit} ${foreignUnits(ctl).unit}` })).toBe(ran(ctl.allUnits))
    })

    it(`${ctl.mode} mode: does not adopt a legacy-only unit set`, async () => {
      expect(await run(stop, { LOADED: foreignUnits(ctl).unit })).toBe(ran(ctl.allUnits))
    })

    it(`${ctl.mode} mode: defaults to the Ficus units when neither is loaded`, async () => {
      expect(await run(stop, { LOADED: '' })).toBe(ran(ctl.allUnits))
    })
  }

  it('the generated maintenance scripts parse for both managers without executing host operations', async () => {
    const dir = stubs()
    writeFileSync(
      join(dir, 'sudo'),
      '#!/bin/sh\n[ "$1" = -n ] || exit 91\nshift\n[ "$1" = bash ] || exit 92\nshift\n[ "$3" != box-lock ] || bash -n -c "$4" || exit 93\nexec bash -n "$@"\n'
    )
    const state = {
      server: false,
      socket: false,
      proxy: false,
      docker: false,
      manager: false,
      linger: false,
      serverEnabled: false,
      socketEnabled: false,
      dockerEnabled: false,
    }
    for (const sandboxId of ['agent_fixture', 'squad_fixture']) {
      const box = { sandboxId, unixUser: boxUnixUser(sandboxId) } as MachineBox
      for (const command of [
        readReprovisionEnvCommand(box),
        captureRuntimeCommand(box),
        restoreRuntimeCommand(box, state),
        verifyInstalledCommand(box),
      ]) {
        const child = Bun.spawn(['bash', '-c', command], {
          env: { PATH: `${dir}:/usr/bin:/bin` },
          stdout: 'pipe',
          stderr: 'pipe',
        })
        const [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ])
        expect({ stdout, stderr, code }).toEqual({ stdout: '', stderr: '', code: 0 })
      }
    }
  })

  it('user mode reaches the box manager as the box user, after starting it, with no logind session', async () => {
    const unixUser = boxUnixUser('squad_s1')
    const ctl = boxUnitControl({ sandboxId: 'squad_s1', unixUser })
    const dir = mkdtempSync(join(tmpdir(), 'box-paths-calls-'))
    dirs.push(dir)
    const calls = join(dir, 'calls')
    const sessions = join(dir, 'sessions')
    writeFileSync(calls, '')
    writeFileSync(sessions, '')
    // Composed the ways callers compose it: captured, chained, stderr redirected.
    const command =
      `state=$(${ctl.systemctl} show -p ActiveState --value ${ctl.socket}) && echo "got:$state" && ` +
      `${ctl.systemctl} restart ${ctl.unit} 2>/dev/null`
    const out = await run(command, {
      CALLS: calls,
      SESSIONS: sessions,
      LOADED: ctl.socket,
      // A caller's session bus must never leak into the box user's systemctl.
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/0/bus',
    })
    expect(out).toBe(`got:loaded\nRAN --user restart ${ctl.unit}`)
    expect((await Bun.file(calls).text()).trim().split('\n')).toEqual([
      'root||unix:path=/run/user/0/bus|start user@1001.service',
      `${unixUser}|/run/user/1001||--user show -p ActiveState --value ${ctl.socket}`,
      'root||unix:path=/run/user/0/bus|start user@1001.service',
      `${unixUser}|/run/user/1001||--user restart ${ctl.unit}`,
    ])
    expect(await Bun.file(sessions).text()).toBe('')
  })

  it('user mode passes the box user to the host as data, never as shell code', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'box-paths-quote-'))
    dirs.push(dir)
    const calls = join(dir, 'calls')
    const unixUser = `box_x'; touch ${dir}/pwned; '`
    const ctl = boxUnitControl({ sandboxId: 'squad_s1', unixUser })
    expect(ctl.systemctl).toBe(boxUserSystemctl(unixUser))
    expect(ctl.systemctl).toContain(BOX_USER_SYSTEMCTL_SCRIPT.replace(/'/g, `'\\''`))
    await run(`${ctl.systemctl} stop ${ctl.unit}`, { CALLS: calls })
    expect(await Bun.file(join(dir, 'pwned')).exists()).toBe(false)
    expect((await Bun.file(calls).text()).trim().split('\n').at(-1)).toBe(
      `${unixUser}|/run/user/1001||--user stop ${ctl.unit}`
    )
  })

  /** The user manager's systemctl misbehaves as `behave` says; `n` counts its calls.
   *  `show` answers its queries, which are not counted; by default it knows nothing. */
  async function runMisbehaving(behave: string, prefix = '', show = 'exit 0') {
    const ctl = boxUnitControl({ sandboxId: 'squad_s1', unixUser: 'box_x' })
    const dir = stubs()
    writeFileSync(
      join(dir, 'systemctl'),
      `#!/bin/sh\n[ "$1" = --user ] || exit 0\nif [ "$2" = show ]; then ${show}; fi\necho x >>"${dir}/n"\nn=$(wc -l <"${dir}/n")\n${behave}\n`
    )
    const proc = Bun.spawn(['bash', '-c', `${prefix}${ctl.systemctl} restart ${ctl.unit}`], {
      env: { PATH: `${dir}:/usr/bin:/bin` },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    const calls = (await Bun.file(join(dir, 'n')).text()).trim().split('\n').length
    return { exitCode: await proc.exited, stdout, stderr, calls }
  }

  it('user mode repeats an interrupted call once, and only an interrupted one', async () => {
    expect(await runMisbehaving('[ "$n" -gt 1 ] || kill -KILL $$; echo done')).toEqual({
      exitCode: 0,
      stdout: 'done\n',
      stderr: expect.any(String),
      calls: 2,
    })
    const interrupted = await runMisbehaving('kill -TERM $$')
    expect([interrupted.exitCode, interrupted.calls]).toEqual([124, 2])
    expect(interrupted.stderr).toContain(
      'box box_x: systemctl --user restart ficus-sandbox-server.service was interrupted (exit 143)'
    )
    const refused = await runMisbehaving('echo "Unit is masked." >&2; exit 1')
    expect(refused).toEqual({ exitCode: 1, stdout: '', stderr: 'Unit is masked.\n', calls: 1 })
  })

  it('user mode repeats a restart as a start once systemd took up the first one', async () => {
    // As systemd prints it with --timestamp=us+utc.
    const at = (offsetMs: number) =>
      new Date(Date.now() + offsetMs).toISOString().replace('T', ' ').replace('Z', '456 UTC')
    for (const [job, startedAt, verb] of [
      ['77', '', 'start'], // still running
      ['0', at(60_000), 'start'], // finished since
      ['', at(-60_000), 'restart'], // never arrived
      ['', '', 'restart'], // and the unit never ran
    ] as const) {
      const result = await runMisbehaving(
        '[ "$n" -gt 1 ] || kill -KILL $$; echo "$2 $3"',
        '',
        `case "$*" in *" Job "*) echo ${job} ;; *) echo '${startedAt}' ;; esac; exit 0`
      )
      expect([result.exitCode, result.stdout]).toEqual([0, `${verb} ficus-sandbox-server.service\n`])
    }
    const unknown = await runMisbehaving('[ "$n" -gt 1 ] || kill -KILL $$; echo "$2"', '', 'exit 1')
    expect([unknown.exitCode, unknown.stdout]).toEqual([124, ''])
  })

  it('user mode shares the time limit of the locked command between a call and its repeat', async () => {
    const started = Date.now()
    const slow = await runMisbehaving('exec sleep 60 >/dev/null 2>&1', 'box_call_deadline=4; ')
    expect([slow.exitCode, slow.calls]).toEqual([124, 2])
    expect(slow.stderr).toContain(
      'box box_x: systemctl --user restart ficus-sandbox-server.service did not answer within 4s'
    )
    expect(Date.now() - started).toBeLessThan(10_000)
    const late = await runMisbehaving(
      'exit 0',
      `echo x >"$(dirname "$(command -v systemctl)")/n"; box_call_deadline=0; `
    )
    expect([late.exitCode, late.calls]).toEqual([124, 1])
    expect(late.stderr).toContain('restart ficus-sandbox-server.service: no time was left for this call')
  }, 15_000)

  it('no box unit command opens a logind session for the box user', () => {
    for (const sandboxId of ['agent_x', 'squad_x', 'system_manager_x', 'sb-legacy']) {
      const ctl = boxUnitControl({ sandboxId, unixUser: boxUnixUser(sandboxId) })
      for (const command of [
        ctl.systemctl,
        ctl.journalctl,
        ctl.isActiveCommand(),
        ctl.socketIsActiveCommand(),
        ctl.isActiveCommandOf(ctl.proxy),
      ]) {
        expect(command).not.toMatch(/--machine|@\.host|machinectl|systemd-run|\bsu\b|sudo -i|runuser -l|--login/)
      }
    }
  })

  it('commands never probe or invoke legacy names even if those units are active', () => {
    for (const sandboxId of ['agent_x', 'squad_x']) {
      const ctl = boxUnitControl({ sandboxId, unixUser: boxUnixUser(sandboxId) })
      const command = ctl.onHost((u) => `${ctl.systemctl} restart ${u.unit}`)
      expect(command).not.toContain(foreignUnits(ctl).unit)
      expect(command).not.toContain('LoadState')
    }
  })
})
