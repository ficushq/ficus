import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { setTimeout as delay } from 'node:timers/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { serveLauncherCounts } from '../../../../../packages/sandbox-server/src/services/launcher-counts'
import { WorkloadCgroups } from '../../../../../packages/sandbox-server/src/services/workload-cgroup'
import { fakeCgroupBackend } from '../../../../../packages/sandbox-server/src/test-fixtures/fake-cgroup'
import { LAUNCHER_SCRIPT as MONITOR_SCRIPT } from '../monitors/launcher'
import { LAUNCHER_SCRIPT as APP_LAUNCHER_SCRIPT } from '../deploy/local-deployment-process-supervisor'
import { setTmuxCandidatesForTesting, tmuxShellFunctions } from './tmux'
import { TMUX_SERVER_WORKLOAD_LEAF, WORKLOAD_LEAF_SHELL_FUNCTIONS } from './workload-leaf'

// A box whose sandbox server runs this command in workload/inv-1 of its
// delegated unit, with the cgroup2 mount faked under a temporary directory.
const UNIT = '/user.slice/user-1001.slice/user@1001.service/app.slice/ficus-sandbox-server.service'
let root: string
let fs: string
let selfCgroup: string
let workload: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ficus-workload-leaf-'))
  fs = join(root, 'cgroup')
  workload = join(fs, UNIT, 'workload')
  mkdirSync(join(workload, 'inv-1'), { recursive: true })
  // The sandbox server enables memory and pids below workload/.
  writeFileSync(join(workload, 'cgroup.subtree_control'), 'memory pids\n')
  selfCgroup = join(root, 'self-cgroup')
  writeFileSync(selfCgroup, `0::${UNIT}/workload/inv-1\n`)
})
afterEach(() => {
  setTmuxCandidatesForTesting(null)
  rmSync(root, { recursive: true, force: true })
})

function bash(script: string, env: Record<string, string> = {}) {
  const result = Bun.spawnSync(['/bin/bash', '-c', `${WORKLOAD_LEAF_SHELL_FUNCTIONS}\n${script}`], {
    env: {
      PATH: '/usr/bin:/bin',
      FICUS_WORKLOAD_SELF_CGROUP: selfCgroup,
      FICUS_WORKLOAD_CGROUP_FS: fs,
      ...env,
    },
  })
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
}

describe('workload leaf shell helpers', () => {
  it('moves the calling subshell into its own leaf next to the caller', () => {
    // bash 3.2 (macOS) has no $BASHPID. As in the helper, the command substitution's
    // child execs sh, whose parent is the subshell.
    const r = bash('( ficus_workload_leaf app-x; pid=$(exec sh -c \'echo $PPID\'); echo "$pid" )')
    expect(r.code).toBe(0)
    expect(readFileSync(join(workload, 'app-x', 'cgroup.procs'), 'utf8').trim()).toBe(r.stdout.trim())
  })

  it('moves an explicit pid', () => {
    expect(bash('ficus_workload_leaf tmux-server 4242').code).toBe(0)
    expect(readFileSync(join(workload, 'tmux-server', 'cgroup.procs'), 'utf8').trim()).toBe('4242')
  })

  it('does nothing outside workload cgroups (old units, k8s, Docker, host runtime)', () => {
    writeFileSync(selfCgroup, `0::${UNIT}\n`)
    const r = bash('ficus_workload_leaf app-x; ficus_workload_leaf_dir app-x || echo none')
    expect(r).toMatchObject({ code: 0, stdout: 'none\n' })
    expect(existsSync(join(fs, UNIT, 'workload', 'app-x'))).toBe(false)
  })

  it('names a kernel OOM kill from memory.events', () => {
    mkdirSync(join(workload, 'app-x'))
    writeFileSync(join(workload, 'app-x', 'memory.events'), 'low 0\nhigh 4\nmax 2\noom 1\noom_kill 1\n')
    expect(bash('ficus_workload_kill_reason app-x').stdout).toBe(
      '[ficus] Killed by the kernel OOM killer: this box reached its memory limit.\n'
    )
  })

  it('names a systemd-oomd kill from the leaf memory pressure, and stays quiet on a calm leaf', () => {
    mkdirSync(join(workload, 'app-x'))
    writeFileSync(join(workload, 'app-x', 'memory.events'), 'oom_kill 0\n')
    writeFileSync(
      join(workload, 'app-x', 'memory.pressure'),
      'some avg10=80.00 avg60=0 avg300=0 total=1\nfull avg10=62.50 avg60=0 avg300=0 total=1\n'
    )
    expect(bash('ficus_workload_kill_reason app-x').stdout).toStartWith('[ficus] Possible systemd-oomd kill:')
    writeFileSync(
      join(workload, 'app-x', 'memory.pressure'),
      'some avg10=1.00 avg60=0 avg300=0 total=1\nfull avg10=0.50 avg60=0 avg300=0 total=1\n'
    )
    expect(bash('ficus_workload_kill_reason app-x').stdout).toBe('')
  })
})

describe('workload leaf placement', () => {
  // What tmux does on a squad box: the pane lands in a systemd scope of the box
  // user's manager, outside the sandbox server's workload subtree.
  const TMUX_SCOPE = '/user.slice/user-1001.slice/user@1001.service/app.slice/tmux-spawn-0f3b0fd8.scope'

  it('uses the workload directory handed to the session when its own cgroup is a tmux scope', () => {
    writeFileSync(selfCgroup, `0::${TMUX_SCOPE}\n`)
    const r = bash('( ficus_workload_place app-x && pid=$(exec sh -c \'echo $PPID\') && echo "$pid" )', {
      FICUS_WORKLOAD_DIR: workload,
    })
    expect(r.code).toBe(0)
    const pid = r.stdout.trim()
    expect(pid).toMatch(/^[0-9]+$/)
    expect(readFileSync(join(workload, 'app-x', 'cgroup.procs'), 'utf8').trim()).toBe(pid)
  })

  it('says why there is no memory group outside workload cgroups, instead of failing silently', () => {
    writeFileSync(selfCgroup, `0::${TMUX_SCOPE}\n`)
    const r = bash('ficus_workload_place app-x || echo "unavailable: $ficus_workload_error"')
    expect(r.stdout).toStartWith('unavailable: this sandbox does not run commands in workload memory groups')
    expect(existsSync(join(workload, 'app-x'))).toBe(false)
  })

  it('places the process but reports it when the memory controller is not enabled', () => {
    writeFileSync(join(workload, 'cgroup.subtree_control'), 'pids\n')
    const r = bash('( ficus_workload_place app-x || echo "unavailable: $ficus_workload_error" )')
    expect(r.stdout).toStartWith('unavailable: the memory controller is not enabled for workload memory groups')
    expect(readFileSync(join(workload, 'app-x', 'cgroup.procs'), 'utf8').trim()).not.toBe('')
  })

  it('needs no $BASHPID, so bash 3.2 (macOS) can place the calling subshell', () => {
    // bash 3.2 has no BASHPID; under set -u reading it would end the launcher.
    const r = bash('set -u; unset BASHPID; ( ficus_workload_place app-x && echo placed ) ; echo after')
    expect(r).toMatchObject({ code: 0, stdout: 'placed\nafter\n' })
    expect(readFileSync(join(workload, 'app-x', 'cgroup.procs'), 'utf8').trim()).toMatch(/^[0-9]+$/)
  })

  it('needs no $BASHPID where there are no workload memory groups either', () => {
    writeFileSync(selfCgroup, `0::${UNIT}\n`)
    const r = bash('set -u; unset BASHPID; ficus_workload_place app-x || echo "unavailable"; echo after')
    expect(r).toMatchObject({ code: 0, stdout: 'unavailable\nafter\n' })
  })

  it('says so when the memory group cannot be created', () => {
    chmodSync(workload, 0o555)
    try {
      const r = bash('ficus_workload_place app-x || echo "unavailable: $ficus_workload_error"')
      expect(r.stdout).toBe(`unavailable: could not create the memory group ${join(workload, 'app-x')}\n`)
    } finally {
      chmodSync(workload, 0o755)
    }
  })

  it('names only kills since the baseline, and blames systemd-oomd only for a SIGKILL', () => {
    mkdirSync(join(workload, 'app-x'))
    writeFileSync(join(workload, 'app-x', 'memory.events'), 'oom 2\noom_kill 2\n')
    expect(bash('ficus_workload_oom_kills app-x').stdout).toBe('2\n')
    expect(bash('ficus_workload_kill_kind app-x 2 137').stdout).toBe('')
    expect(bash('ficus_workload_kill_kind app-x 1 137').stdout).toBe('oom-kernel\n')
    writeFileSync(join(workload, 'app-x', 'memory.pressure'), 'full avg10=62.50 avg60=0 avg300=0 total=1\n')
    expect(bash('ficus_workload_kill_kind app-x 2 137').stdout).toBe('oom-systemd-inferred\n')
    expect(bash('ficus_workload_kill_kind app-x 2 0').stdout).toBe('')
  })
})

describe('tmux server isolation', () => {
  it('moves the tmux server into its own leaf after creating a session', () => {
    const tmux = join(root, 'tmux')
    writeFileSync(tmux, '#!/bin/bash\ncase " $* " in *" display-message "*) echo 4242 ;; esac\nexit 0\n')
    chmodSync(tmux, 0o755)
    setTmuxCandidatesForTesting([tmux])
    const r = bash(`${tmuxShellFunctions()}\nficus_tmux_new app 'sleep 1'`)
    expect(r.code).toBe(0)
    expect(readFileSync(join(workload, TMUX_SERVER_WORKLOAD_LEAF, 'cgroup.procs'), 'utf8').trim()).toBe('4242')
  })

  it('never moves the calling command when tmux does not report a server pid', () => {
    const tmux = join(root, 'tmux')
    writeFileSync(tmux, '#!/bin/bash\nexit 0\n')
    chmodSync(tmux, 0o755)
    setTmuxCandidatesForTesting([tmux])
    expect(bash(`${tmuxShellFunctions()}\nficus_tmux_new app 'sleep 1'`).code).toBe(0)
    expect(existsSync(join(workload, TMUX_SERVER_WORKLOAD_LEAF))).toBe(false)
  })

  it("hands the session the workload directory and moves its launcher out of tmux's systemd scope", () => {
    const tmux = join(root, 'tmux')
    writeFileSync(
      tmux,
      [
        '#!/bin/bash',
        `printf '%s\\n' "$*" >> ${join(root, 'tmux-calls')}`,
        'case " $* " in',
        '  *" display-message "*\'#{pane_pid}\'*) echo 5151 ;;',
        '  *" display-message "*) echo 4242 ;;',
        'esac',
        'exit 0',
        '',
      ].join('\n')
    )
    chmodSync(tmux, 0o755)
    setTmuxCandidatesForTesting([tmux])
    const r = bash(`${tmuxShellFunctions()}\nficus_tmux_new app 'sleep 1'`)
    expect(r.code).toBe(0)
    const calls = readFileSync(join(root, 'tmux-calls'), 'utf8')
    expect(calls).toContain(`new-session -d -e FICUS_WORKLOAD_DIR=${workload} -s app sleep 1`)
    // The server was moved first, then the session's launcher (the fixture keeps the last write).
    expect(calls.indexOf('display-message -p #{pid}')).toBeLessThan(calls.indexOf('#{pane_pid}'))
    expect(readFileSync(join(workload, TMUX_SERVER_WORKLOAD_LEAF, 'cgroup.procs'), 'utf8').trim()).toBe('5151')
  })

  it('hands no workload directory on a box without workload cgroups', () => {
    writeFileSync(selfCgroup, `0::${UNIT}\n`)
    const tmux = join(root, 'tmux')
    writeFileSync(tmux, `#!/bin/bash\nprintf '%s\\n' "$*" >> ${join(root, 'tmux-calls')}\nexit 0\n`)
    chmodSync(tmux, 0o755)
    setTmuxCandidatesForTesting([tmux])
    expect(bash(`${tmuxShellFunctions()}\nficus_tmux_new app 'sleep 1'`).code).toBe(0)
    expect(readFileSync(join(root, 'tmux-calls'), 'utf8')).toContain('new-session -d -s app sleep 1\n')
  })
})

describe('managed app launcher', () => {
  // The launcher is the pane's command. On a squad box tmux has moved it into a
  // systemd scope, so it finds the workload directory only through the session
  // environment that ficus_tmux_new set.
  const TMUX_SCOPE = '/user.slice/user-1001.slice/user@1001.service/app.slice/tmux-spawn-0f3b0fd8.scope'
  const ID = 'abcdef12'
  let dir: string

  beforeEach(() => {
    dir = join(root, 'deployment')
    mkdirSync(dir)
    writeFileSync(join(dir, 'run.sh'), APP_LAUNCHER_SCRIPT)
    writeFileSync(selfCgroup, `0::${TMUX_SCOPE}\n`)
  })

  function launcherEnv(command: string, env: Record<string, string> = {}) {
    return {
      PATH: '/usr/bin:/bin',
      HOME: root,
      FICUS_WORKLOAD_SELF_CGROUP: selfCgroup,
      FICUS_WORKLOAD_CGROUP_FS: fs,
      FICUS_WORKLOAD_DIR: workload,
      FICUS_LOCAL_DEPLOYMENT_ID: ID,
      FICUS_LOCAL_DEPLOYMENT_PORT: '5173',
      FICUS_LOCAL_DEPLOYMENT_CWD: root,
      FICUS_LOCAL_DEPLOYMENT_DIR: dir,
      FICUS_LOCAL_DEPLOYMENT_COMMAND: command,
      ...env,
    }
  }
  const runLauncher = (command: string, env: Record<string, string> = {}) =>
    Bun.spawnSync(['/bin/bash', join(dir, 'run.sh')], { env: launcherEnv(command, env) })
  const read = (file: string) => readFileSync(join(dir, file), 'utf8')
  const record = () =>
    Object.fromEntries(
      read('stopRecord')
        .trim()
        .split('\n')
        .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
    )

  async function waitFor(check: () => boolean, what: string, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
      await delay(25)
    }
  }

  it('creates the app memory group, keeps itself out of it, and records an inferred kill without a counter', () => {
    // What systemd-oomd leaves behind: the leaf under heavy pressure, the app SIGKILLed.
    mkdirSync(join(workload, `app-${ID}`))
    writeFileSync(
      join(workload, `app-${ID}`, 'memory.pressure'),
      'some avg10=90.00 avg60=0 avg300=0 total=1\nfull avg10=71.00 avg60=0 avg300=0 total=1\n'
    )
    const result = runLauncher('echo serving; kill -KILL $$')
    expect(result.exitCode).toBe(137)
    expect(read('exitCode').trim()).toBe('137')
    expect(read('memoryGroup')).toBe('isolated\n')
    expect(record()).toMatchObject({ reason: 'oom-systemd-inferred', exitCode: '137', request: '', forced: '0' })
    const log = read('logs/current.log')
    expect(log).toContain('serving\n')
    expect(log).toContain('[ficus] Possible systemd-oomd kill: inferred from memory pressure')
    // The launcher sits in the tmux server's leaf (never an oomd candidate), the app in its own.
    expect(readFileSync(join(workload, TMUX_SERVER_WORKLOAD_LEAF, 'cgroup.procs'), 'utf8').trim()).toBe(
      String(result.pid)
    )
    const moved = readFileSync(join(workload, `app-${ID}`, 'cgroup.procs'), 'utf8').trim()
    expect(moved).not.toBe('')
    expect(moved).not.toBe(String(result.pid))
  })

  for (const kind of ['app', 'monitor']) {
    for (const increment of [false, true]) {
      it(`${kind}: ${increment ? 'records a confirmed kill' : 'does not blame oomd under pressure'} from the counter delta`, async () => {
        const backend = fakeCgroupBackend(fs, `${UNIT}/supervisor`)
        const groups = (await WorkloadCgroups.initialize({ backend, platform: 'linux', log: () => {} }))!
        // A Unix socket path is limited to 104 bytes on macOS, and its temp directory
        // alone is about 50, so the box home holding the socket lives under /tmp.
        const boxHome = mkdtempSync('/tmp/fwl-')
        const server = await serveLauncherCounts(boxHome, groups)
        try {
          const leaf = join(workload, `${kind}-${ID}`)
          mkdirSync(leaf)
          const counter = join(leaf, 'xattr.user.oomd_ooms')
          writeFileSync(counter, '3') // a previous run used this leaf
          if (!increment) writeFileSync(join(leaf, 'memory.pressure'), 'full avg10=71.00')
          const cmd = `echo ${increment ? 4 : 3} > "${counter}"; kill -KILL $$`
          if (kind === 'monitor') writeFileSync(join(dir, 'run.sh'), MONITOR_SCRIPT)
          const proc = Bun.spawn(['/bin/bash', join(dir, 'run.sh')], {
            env: launcherEnv(cmd, {
              FICUS_MONITOR_ID: ID,
              FICUS_MONITOR_DIR: dir,
              FICUS_MONITOR_CWD: root,
              FICUS_MONITOR_COMMAND: cmd,
              FICUS_BOX_HOME: boxHome,
            }),
          })
          expect(await proc.exited).toBe(137)
          expect(read('memoryBaseline')).toBe('0:3')
          if (kind === 'app') expect(record().reason).toBe(increment ? 'oom-systemd-confirmed' : 'signal')
          if (increment)
            expect(read('logs/current.log')).toContain('Killed by systemd-oomd: the memory group recorded a kill.')
          else expect(read('logs/current.log')).not.toContain('systemd-oomd')
        } finally {
          await server.stop(true)
          rmSync(boxHome, { recursive: true, force: true })
        }
      })
    }
  }

  it('records a kernel OOM kill of the app, counted from its own launch', () => {
    // The kernel counts kills in the leaf; this app's run takes one.
    const result = runLauncher(
      `printf 'oom 1\\noom_kill 1\\n' > "${join(workload, `app-${ID}`, 'memory.events')}"; kill -KILL $$`
    )
    expect(result.exitCode).toBe(137)
    expect(read('memoryBaseline').trim()).toBe('0:')
    expect(record()).toMatchObject({ reason: 'oom-kernel', exitCode: '137' })
    expect(read('logs/current.log')).toContain('[ficus] Killed by the kernel OOM killer')
  })

  it('reports an unavailable memory group in its status file and log, and still runs the app', () => {
    const result = runLauncher('echo serving; exit 3', { FICUS_WORKLOAD_DIR: '' })
    expect(result.exitCode).toBe(3)
    expect(read('memoryGroup')).toStartWith('unavailable\tthis sandbox does not run commands in workload memory groups')
    const log = read('logs/current.log')
    expect(log).toContain('[ficus] This app has no memory group of its own: this sandbox does not run commands')
    expect(log).toContain('serving\n')
    expect(log).toContain('[ficus] The app exited with status 3.')
    expect(record()).toMatchObject({ reason: 'exited', exitCode: '3' })
  })

  it('records a kill from outside Ficus that left no memory evidence as a signal', () => {
    expect(runLauncher('kill -KILL $$').exitCode).toBe(137)
    expect(record()).toMatchObject({ reason: 'signal', exitCode: '137' })
  })

  it('stops the app gracefully on SIGTERM and records the stop Ficus asked for', async () => {
    const launcher = Bun.spawn(['/bin/bash', join(dir, 'run.sh')], {
      env: launcherEnv(`trap 'echo got-term; exit 0' TERM; echo ready; while :; do sleep 0.1; done`, {
        FICUS_LOCAL_DEPLOYMENT_STOP_GRACE_SECONDS: '10',
      }),
    })
    await waitFor(
      () => existsSync(join(dir, 'logs/current.log')) && read('logs/current.log').includes('ready'),
      'ready'
    )
    writeFileSync(join(dir, 'stopRequest'), 'manual-stop\n')
    const stoppedAt = Date.now()
    launcher.kill('SIGTERM')
    expect(await launcher.exited).toBe(0)
    expect(Date.now() - stoppedAt).toBeLessThan(5_000)
    expect(record()).toMatchObject({ reason: 'stopped', request: 'manual-stop', forced: '0', exitCode: '0' })
    const log = read('logs/current.log')
    expect(log).toContain('got-term')
    expect(log).toContain('[ficus] Stopped (manual-stop): the app exited after SIGTERM.')
  })

  it('force-kills an app that ignores SIGTERM once the grace period is over', async () => {
    const launcher = Bun.spawn(['/bin/bash', join(dir, 'run.sh')], {
      env: launcherEnv(`trap '' TERM; echo ready; while :; do sleep 0.1; done`, {
        FICUS_LOCAL_DEPLOYMENT_STOP_GRACE_SECONDS: '1',
      }),
    })
    await waitFor(
      () => existsSync(join(dir, 'logs/current.log')) && read('logs/current.log').includes('ready'),
      'ready'
    )
    writeFileSync(join(dir, 'stopRequest'), 'health-check-restart\n')
    const stoppedAt = Date.now()
    launcher.kill('SIGTERM')
    expect(await launcher.exited).toBe(137)
    expect(Date.now() - stoppedAt).toBeGreaterThanOrEqual(1_000)
    expect(record()).toMatchObject({ reason: 'stopped', request: 'health-check-restart', forced: '1' })
    expect(read('logs/current.log')).toContain('did not exit within 1 seconds of SIGTERM, so it was force-killed.')
  })

  it('stops gracefully on a SIGHUP Ficus did not send, and records it as not requested', async () => {
    const launcher = Bun.spawn(['/bin/bash', join(dir, 'run.sh')], {
      env: launcherEnv(`trap 'echo got-term; exit 0' TERM; echo ready; while :; do sleep 0.1; done`),
    })
    await waitFor(
      () => existsSync(join(dir, 'logs/current.log')) && read('logs/current.log').includes('ready'),
      'ready'
    )
    launcher.kill('SIGHUP')
    expect(await launcher.exited).toBe(0)
    expect(read('logs/current.log')).toContain('got-term')
    expect(record()).toMatchObject({ reason: 'stopped-unrequested', request: '', signal: 'HUP', forced: '0' })
    expect(read('logs/current.log')).toContain(
      '[ficus] Stopped by SIGHUP, which Ficus did not send: the app exited after SIGTERM.'
    )
  })
})
