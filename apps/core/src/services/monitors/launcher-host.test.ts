/**
 * The monitor launcher, executed FOR REAL on the host runtime.
 *
 * Every other monitor test drives MonitorSupervisor through a FakeSandbox
 * whose `exec` only records argv — so LAUNCHER_SCRIPT itself was never once
 * run by the suite, and a GNU-only `date -Is` in it (fatal under `set -e` on
 * BSD/macOS) killed every monitor on its fourth line while 100% of the monitor
 * tests stayed green. These tests run the exact command the supervisor builds
 * through a real HostSandboxManager and assert the observable contract the
 * supervisor depends on: log lines stream, and `exitCode` lands.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { HostSandboxManager } from '../sandbox/host/manager'
import { recordLaunchPathCommand } from '../sandbox/launch-path'
import { clearHostWorkspaceOverrides } from '../sandbox/host/workspace-overrides'
import {
  LAUNCHER_SCRIPT,
  MONITOR_KILL_GRACE_SECONDS,
  MONITOR_TIMED_OUT_FILE,
  MONITOR_TIMEOUT_EXIT_CODE,
  monitorDir,
  monitorWorkRoot,
  shellQuote,
} from './launcher'

const SQUAD = '77777777-2222-4333-8444-555555555555'
const LAUNCHER_PID_MARKER = '__LAUNCHER_PID__='
const SANDBOX = `agent_${'a'.repeat(8)}`

async function waitFor(predicate: () => boolean, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (predicate()) return
    await Bun.sleep(50)
  }
}

describe('monitor launcher on the host runtime', () => {
  let home: string
  let prevHome: string | undefined
  let prevRuntime: string | undefined
  let manager: HostSandboxManager
  /** The test's end of the clock `launchOnTestClock` hands the launcher. */
  let clockFd: number | undefined

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'ficus-monitor-host-'))
    prevHome = process.env.HOME_DIR
    prevRuntime = process.env.FICUS_SANDBOX_RUNTIME
    process.env.HOME_DIR = home
    process.env.FICUS_SANDBOX_RUNTIME = 'host'
    clearHostWorkspaceOverrides()
    manager = new HostSandboxManager({ baseEnv: () => ({ PATH: process.env.PATH!, HOME: home }) })
    await manager.ensureSandbox(SANDBOX, { workspacePath: '', squadId: SQUAD })
  })

  afterEach(async () => {
    await manager.cleanup()
    // A failed test must not leave its launcher, watchdog or command running.
    // Each is in a process group with a member that names this test's own home.
    await waitFor(() => {
      const groups = processGroupsNaming(home)
      groups.forEach(killGroup)
      return groups.length === 0
    }, 4000)
    const survivors = processGroupsNaming(home)
    if (clockFd !== undefined) closeSync(clockFd)
    clockFd = undefined
    clearHostWorkspaceOverrides()
    if (prevHome === undefined) delete process.env.HOME_DIR
    else process.env.HOME_DIR = prevHome
    if (prevRuntime === undefined) delete process.env.FICUS_SANDBOX_RUNTIME
    else process.env.FICUS_SANDBOX_RUNTIME = prevRuntime
    rmSync(home, { recursive: true, force: true })
    expect(survivors).toEqual([])
  })

  /**
   * Byte-for-byte the launch command MonitorSupervisor.launch() builds, minus
   * tmux. `toolDir` goes on the caller's PATH only, and the launcher then runs
   * with a bare environment — what a tmux server started without it hands a
   * new session. `clockDir` goes on the launcher's own PATH (see
   * `launchOnTestClock`).
   */
  function launchCommand(
    monitorId: string,
    command: string,
    opts: { toolDir?: string; clockDir?: string; timeoutSeconds?: number } = {}
  ): { command: string; dir: string } {
    const workRoot = monitorWorkRoot({ squadId: SQUAD, sandboxId: SANDBOX })
    const dir = monitorDir(workRoot, monitorId)
    const script = `${dir}/run.sh`
    const envPrefix = [
      `FICUS_MONITOR_ID=${shellQuote(monitorId)}`,
      `FICUS_MONITOR_CWD=${shellQuote(workRoot)}`,
      `FICUS_MONITOR_DIR=${shellQuote(dir)}`,
      `FICUS_MONITOR_COMMAND=${shellQuote(command)}`,
      `FICUS_MONITOR_TIMEOUT_SECONDS=${opts.timeoutSeconds ?? 3600}`,
      ...(opts.clockDir ? [`PATH=${shellQuote(opts.clockDir)}:"$PATH"`] : []),
      `bash ${shellQuote(script)}`,
    ].join(' ')
    const launcherEnv = opts.toolDir ? `env -i PATH=/usr/bin:/bin HOME=${shellQuote(home)} ` : ''
    return {
      dir,
      command: [
        'set -e',
        ...(opts.toolDir ? [`export PATH=${shellQuote(opts.toolDir)}:"$PATH"`] : []),
        `mkdir -p ${shellQuote(`${dir}/logs`)}`,
        `cat > ${shellQuote(script)} <<'EOF'\n${LAUNCHER_SCRIPT}EOF`,
        `chmod +x ${shellQuote(script)}`,
        recordLaunchPathCommand(dir),
        // The supervisor backgrounds this under tmux; `&` keeps the test free
        // of a tmux dependency while running the identical launcher.
        `${launcherEnv}${envPrefix} </dev/null >/dev/null 2>&1 &`,
        `echo "${LAUNCHER_PID_MARKER}$!"`,
      ].join('\n'),
    }
  }

  test('the launcher runs the monitored command, streams its output, and records exitCode', async () => {
    const monitorId = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'
    const { command, dir } = launchCommand(monitorId, 'echo watched-line; exit 7')

    // The supervisor's own openStream command, verbatim. It reads from the first
    // byte, so it does not matter whether tail or the launcher starts first.
    const logFile = `${dir}/logs/current.log`
    const streamCommand = `mkdir -p ${shellQuote(`${dir}/logs`)} && touch ${shellQuote(logFile)} && exec tail -c +1 -F ${shellQuote(logFile)}`
    const lines: string[] = []
    const stderr: string[] = []
    const sub = manager.streamExec!(
      SANDBOX,
      ['bash', '-lc', streamCommand],
      (chunk) => lines.push(...chunk.toString().split('\n').filter(Boolean)),
      (chunk) => stderr.push(chunk.toString())
    )

    try {
      await manager.exec(SANDBOX, ['bash', '-lc', command])
      await waitFor(() => lines.includes('watched-line'))
      expect(lines).toContain('watched-line')

      // The supervisor's pollExit probe, verbatim — it is the only signal that
      // ends a monitor, so a launcher that dies early hangs it in 'running'.
      let probe = ''
      const deadline = Date.now() + 8000
      while (Date.now() < deadline) {
        probe = (
          await manager.exec(SANDBOX, [
            'bash',
            '-lc',
            `if [ ! -d ${shellQuote(dir)} ]; then echo __MONITOR_DIR_GONE__; ` +
              `elif [ -f ${shellQuote(`${dir}/exitCode`)} ]; then cat ${shellQuote(`${dir}/exitCode`)}; fi`,
          ])
        )
          .toString()
          .trim()
        if (probe !== '') break
        await Bun.sleep(100)
      }
      expect(probe).toBe('7')
    } finally {
      sub.cancel()
    }
  }, 20000)

  test('the launcher writes a non-empty startedAt timestamp on this platform', async () => {
    const monitorId = 'bbbbbbbb-cccc-4ddd-8eee-fffffffffff1'
    const { command, dir } = launchCommand(monitorId, 'true')
    await manager.exec(SANDBOX, ['bash', '-lc', command])
    await waitFor(() => Bun.file(`${dir}/exitCode`).size > 0)
    // `date -Is` is GNU-only: on BSD it exits 1, leaving this file created but
    // EMPTY by the redirection — and, under `set -e`, killing the run.
    const startedAt = (await Bun.file(`${dir}/startedAt`).text()).trim()
    expect(startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
  }, 20000)

  test('the monitored command finds tools on the PATH the start command ran with', async () => {
    const toolDir = join(home, 'toolchain-bin')
    mkdirSync(toolDir)
    // A name no host login profile can put on PATH.
    writeFileSync(join(toolDir, 'ficus-test-watch'), '#!/bin/sh\necho "toolchain watch $*"\n')
    chmodSync(join(toolDir, 'ficus-test-watch'), 0o755)
    const monitorId = 'bbbbbbbb-cccc-4ddd-8eee-fffffffffff2'
    const { command, dir } = launchCommand(monitorId, 'ficus-test-watch logs', { toolDir })

    await manager.exec(SANDBOX, ['bash', '-lc', command])
    await waitFor(() => Bun.file(`${dir}/exitCode`).size > 0)

    expect(await Bun.file(`${dir}/logs/current.log`).text()).toContain('toolchain watch logs')
    expect((await Bun.file(`${dir}/exitCode`).text()).trim()).toBe('0')
  }, 20000)

  describe('in-sandbox deadline watchdog (no Core involved)', () => {
    const CLOCK_START = 1000

    /** Start the launcher; returns its pid and the monitor dir. Nothing supervises it afterwards. */
    async function launch(monitorId: string, command: string, timeoutSeconds: number) {
      const { command: start, dir } = launchCommand(monitorId, command, { timeoutSeconds })
      return { dir, launcherPid: await runLauncher(start) }
    }

    async function runLauncher(start: string): Promise<number> {
      const out = (await manager.exec(SANDBOX, ['bash', '-lc', start])).toString()
      const pid = Number(out.split(LAUNCHER_PID_MARKER)[1])
      expect(pid).toBeGreaterThan(0)
      return pid
    }

    /**
     * `launch`, with the launcher's `date +%s` answered by the test, so that the
     * deadline passes when the test says so and never because the command was
     * slow to start. Each read takes the next `tick`, and waits while there is
     * none. The launcher (fixing the deadline) and the watchdog's first check
     * both get CLOCK_START; the watchdog then sleeps as usual and waits here.
     */
    async function launchOnTestClock(monitorId: string, command: string, timeoutSeconds: number) {
      const clockDir = join(home, 'clock')
      const ticks = join(clockDir, 'ticks')
      const reads = join(clockDir, 'reads')
      mkdirSync(clockDir)
      expect(Bun.spawnSync(['mkfifo', ticks]).exitCode).toBe(0)
      writeFileSync(
        join(clockDir, 'date'),
        [
          '#!/bin/sh',
          `[ "$*" = +%s ] || exec ${shellQuote(Bun.which('date')!)} "$@"`,
          `echo read >> ${shellQuote(reads)}`,
          `read -r now < ${shellQuote(ticks)}`,
          'echo "$now"',
          '',
        ].join('\n')
      )
      chmodSync(join(clockDir, 'date'), 0o755)
      // Open for reading too: opening or writing then never waits for a reader.
      clockFd = openSync(ticks, 'r+')
      const tick = (now: number) => void writeSync(clockFd!, `${now}\n`)
      tick(CLOCK_START)
      tick(CLOCK_START)
      const { command: start, dir } = launchCommand(monitorId, command, { timeoutSeconds, clockDir })
      const launcherPid = await runLauncher(start)
      /** Wait until the launcher and its watchdog have asked for the time `count` times in total. */
      const clockReads = async (count: number) => {
        await waitFor(() => lineCount(reads) >= count)
        expect(lineCount(reads)).toBeGreaterThanOrEqual(count)
      }
      return { dir, launcherPid, tick, clockReads }
    }

    /** Pids the monitored command recorded (one per line) in `<dir>/pids`. */
    async function recordedPids(dir: string, count: number): Promise<number[]> {
      await waitFor(() => lineCount(`${dir}/pids`) >= count)
      return readFileSync(`${dir}/pids`, 'utf8').trim().split('\n').map(Number)
    }

    // A pipeline that never ends on its own, plus a background child: the
    // whole process group must go, not just the launcher's direct child.
    // (`sh -c 'echo $$; exec ...'` records each stage's pid portably.)
    const PIPELINE =
      'sleep 300 & echo $! >> "$FICUS_MONITOR_DIR/pids"; touch "$FICUS_MONITOR_DIR/watched"; ' +
      `sh -c 'echo $$ >> "$FICUS_MONITOR_DIR/pids"; exec tail -F "$FICUS_MONITOR_DIR/watched"' | ` +
      `sh -c 'echo $$ >> "$FICUS_MONITOR_DIR/pids"; exec grep --line-buffered NEVER-MATCHES'`

    test('kills the whole process group at the deadline and records a timed-out exit', async () => {
      const { dir, tick } = await launchOnTestClock('cccccccc-cccc-4ddd-8eee-000000000001', PIPELINE, 1)
      const pids = await recordedPids(dir, 3)
      expect(pids.every(isAlive)).toBe(true)

      tick(CLOCK_START + 1)
      await waitFor(() => existsSync(`${dir}/exitCode`))
      expect(readFileSync(`${dir}/exitCode`, 'utf8').trim()).toBe(String(MONITOR_TIMEOUT_EXIT_CODE))
      expect(existsSync(`${dir}/${MONITOR_TIMED_OUT_FILE}`)).toBe(true)
      await waitFor(() => !pids.some(isAlive))
      expect(pids.filter(isAlive)).toEqual([])
    }, 20000)

    test('SIGKILLs a command that ignores SIGTERM after the grace period', async () => {
      // The monitor directory is an argument only so that afterEach can find the
      // command if nothing stopped it.
      const { dir, tick } = await launchOnTestClock(
        'cccccccc-cccc-4ddd-8eee-000000000002',
        `exec sh -c 'trap "" TERM; echo $$ >> "$1/pids"; while :; do sleep 1; done' ignores-term "$FICUS_MONITOR_DIR"`,
        1
      )
      const [pid] = await recordedPids(dir, 1)
      expect(isAlive(pid)).toBe(true)

      tick(CLOCK_START + 1)
      await waitFor(() => existsSync(`${dir}/exitCode`), (MONITOR_KILL_GRACE_SECONDS + 6) * 1000)
      expect(readFileSync(`${dir}/exitCode`, 'utf8').trim()).toBe(String(MONITOR_TIMEOUT_EXIT_CODE))
      expect(isAlive(pid)).toBe(false)
    }, 30000)

    test('still enforces the deadline when the launcher itself is killed', async () => {
      const { dir, launcherPid, tick, clockReads } = await launchOnTestClock(
        'cccccccc-cccc-4ddd-8eee-000000000003',
        PIPELINE,
        1
      )
      const pids = await recordedPids(dir, 3)
      // The watchdog is past its first check that the launcher is alive, and now
      // waits for the time: the next thing it learns is that the deadline passed.
      await clockReads(3)
      process.kill(launcherPid, 'SIGKILL')
      await waitFor(() => !isAlive(launcherPid))
      expect(pids.every(isAlive)).toBe(true)

      tick(CLOCK_START + 1)
      await waitFor(() => existsSync(`${dir}/${MONITOR_TIMED_OUT_FILE}`))
      expect(existsSync(`${dir}/${MONITOR_TIMED_OUT_FILE}`)).toBe(true)
      await waitFor(() => !pids.some(isAlive))
      expect(pids.filter(isAlive)).toEqual([])
    }, 20000)

    test('stops the command (as a loss, no marker) when the launcher is killed before the deadline', async () => {
      const { dir, launcherPid, tick, clockReads } = await launchOnTestClock(
        'cccccccc-cccc-4ddd-8eee-000000000006',
        PIPELINE,
        3600
      )
      const pids = await recordedPids(dir, 3)
      // The command can be up before the launcher has started its watchdog.
      await clockReads(2)
      tick(CLOCK_START + 1)
      process.kill(launcherPid, 'SIGKILL')
      // The watchdog rechecks at least every 10s.
      await waitFor(() => !pids.some(isAlive), 15000)
      expect(pids.filter(isAlive)).toEqual([])
      expect(existsSync(`${dir}/${MONITOR_TIMED_OUT_FILE}`)).toBe(false)
      expect(existsSync(`${dir}/exitCode`)).toBe(false)
    }, 30000)

    test('a session kill (SIGHUP) stops the command group without recording an exit', async () => {
      const { dir, launcherPid, clockReads } = await launchOnTestClock(
        'cccccccc-cccc-4ddd-8eee-000000000004',
        PIPELINE,
        3600
      )
      const pids = await recordedPids(dir, 3)
      // The watchdog starts after the launcher has noted which group to stop.
      await clockReads(2)
      process.kill(launcherPid, 'SIGHUP')
      await waitFor(() => !pids.some(isAlive) && !isAlive(launcherPid))
      expect(pids.filter(isAlive)).toEqual([])
      // No exitCode and no timeout marker: Core's cancel/timeout owns the outcome.
      expect(existsSync(`${dir}/exitCode`)).toBe(false)
      expect(existsSync(`${dir}/${MONITOR_TIMED_OUT_FILE}`)).toBe(false)
    }, 20000)

    test('a command that finishes in time records its own exit and leaves nothing running', async () => {
      const { dir, launcherPid } = await launch(
        'cccccccc-cccc-4ddd-8eee-000000000005',
        'echo $$ >> "$FICUS_MONITOR_DIR/pids"; echo done; exit 3',
        3600
      )
      await waitFor(() => existsSync(`${dir}/exitCode`))
      expect(readFileSync(`${dir}/exitCode`, 'utf8').trim()).toBe('3')
      expect(existsSync(`${dir}/${MONITOR_TIMED_OUT_FILE}`)).toBe(false)
      // The watchdog (a forked copy of the launcher, so its argv names run.sh) went with it.
      await waitFor(() => !isAlive(launcherPid) && processesRunning(`${dir}/run.sh`).length === 0)
      expect(isAlive(launcherPid)).toBe(false)
      expect(processesRunning(`${dir}/run.sh`)).toEqual([])
    }, 20000)
  })
})

/** Complete lines in a file: 0 before it exists, and while its first line is still being written. */
function lineCount(path: string): number {
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').length - 1 : 0
}

/** Live processes whose command line mentions `needle`. */
function processesRunning(needle: string): string[] {
  const out = Bun.spawnSync(['ps', '-eo', 'pid=,args=']).stdout.toString()
  return out.split('\n').filter((line) => line.includes(needle))
}

/** Process groups with a live member whose command line mentions `needle`. */
function processGroupsNaming(needle: string): number[] {
  const out = Bun.spawnSync(['ps', '-eo', 'pgid=,args=']).stdout.toString()
  const lines = out.split('\n').filter((line) => line.includes(needle))
  return [...new Set(lines.map((line) => parseInt(line, 10)))]
}

function killGroup(pgid: number): void {
  try {
    process.kill(-pgid, 'SIGKILL')
  } catch {
    // Already gone.
  }
}

/** Running (a zombie awaiting its reaper counts as gone: it has already exited). */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  const stat = Bun.spawnSync(['ps', '-o', 'stat=', '-p', String(pid)])
    .stdout.toString()
    .trim()
  return stat !== '' && !stat.startsWith('Z')
}
