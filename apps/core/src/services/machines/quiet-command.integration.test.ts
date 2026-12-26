import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { describeProcessOutcome, runCapturedProcess } from '../../test-utils/captured-process'

/**
 * A command that prints nothing, over the whole path an agent's command takes on
 * a machine: Core's bash tool and client, the SSH tunnel, the box's socket proxy,
 * and the real box server on its Unix socket. Everything runs on 127.0.0.1 with
 * throwaway keys.
 *
 * The limit that used to cut such commands is Bun's, 300 seconds without a byte
 * from fetch. Here it is 4 seconds (Bun ends the response after 4 to 8), and the
 * command is quiet for 12.
 */
const SSHD = ['/usr/sbin/sshd', '/usr/local/sbin/sshd'].find((path) => existsSync(path))
const PROXYD = '/usr/lib/systemd/systemd-socket-proxyd'
const available =
  !!SSHD &&
  existsSync(PROXYD) &&
  ['ssh', 'ssh-keygen', 'ssh-keyscan', 'systemd-socket-activate'].every((name) => !!Bun.which(name))

const FETCH_IDLE_SECONDS = 4
const QUIET_SECONDS = 12
const HEARTBEAT_MS = 250
const TOKEN = 'quiet-command-token'

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
  })
}

async function until(what: string, ready: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 20_000
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error(`${what} was not ready in time`)
    await Bun.sleep(50)
  }
}

describe.skipIf(!available)('a quiet command over the real tunnel and box server', () => {
  const children: Array<ReturnType<typeof Bun.spawn>> = []
  let dir: string
  let results: Record<string, { exitCode?: number; error?: string; failureClass?: string; ms: number }>

  const spawn = (argv: string[], env: Record<string, string | undefined> = process.env) => {
    const child = Bun.spawn(argv, { env, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
    children.push(child)
    return child
  }

  async function startSshd(): Promise<number> {
    for (const name of ['host', 'client']) {
      expect(Bun.spawnSync(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', join(dir, name)]).exitCode).toBe(0)
    }
    const port = await freePort()
    writeFileSync(
      join(dir, 'sshd_config'),
      [
        `Port ${port}`,
        'ListenAddress 127.0.0.1',
        `HostKey ${join(dir, 'host')}`,
        `AuthorizedKeysFile ${join(dir, 'client.pub')}`,
        'PidFile none',
        'StrictModes no',
        'UsePAM no',
        'PasswordAuthentication no',
        'KbdInteractiveAuthentication no',
        'AllowTcpForwarding yes',
        '',
      ].join('\n')
    )
    spawn([SSHD!, '-D', '-e', '-f', join(dir, 'sshd_config')])
    await until('sshd', () =>
      Bun.spawnSync(['ssh-keyscan', '-T', '1', '-p', String(port), '127.0.0.1'])
        .stdout.toString()
        .includes('ssh-ed25519')
    )
    return port
  }

  /** The box server on its Unix socket, behind the same proxy the box's units run. */
  async function startBox(name: string, heartbeatMs: number): Promise<{ port: number; pid: number }> {
    const root = join(dir, name)
    mkdirSync(root)
    const socket = join(root, 's.sock')
    const server = spawn(
      [process.execPath, new URL('../../../../../packages/sandbox-server/src/server.ts', import.meta.url).pathname],
      {
        ...process.env,
        HOME: root,
        WORKSPACE_PATH: root,
        FICUS_BOX_HOME: root,
        FICUS_SANDBOX_ROLE: 'agent',
        XDG_RUNTIME_DIR: root,
        EXECUTOR_SOCKET: socket,
        EXECUTOR_AUTH_TOKEN: TOKEN,
        EXECUTOR_BIND: '',
        FICUS_BOX_PORT: '',
        EXECUTOR_DOCKER_RUNTIME: '',
        EXECUTOR_IDLE_EXIT_MS: '0',
        EXECUTOR_SERVICE_CGROUP: '',
        EXECUTOR_BASH_HEARTBEAT_MS: String(heartbeatMs),
      }
    )
    await until(`box ${name}`, () => existsSync(socket))
    const port = await freePort()
    spawn(['systemd-socket-activate', '-l', `127.0.0.1:${port}`, PROXYD, socket])
    await until(`proxy of ${name}`, () =>
      fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2_000) }).then(
        (response) => response.ok,
        () => false
      )
    )
    return { port, pid: server.pid }
  }

  beforeAll(async () => {
    // Short: the tunnel's control socket has to fit in a Unix socket path.
    dir = mkdtempSync(join(tmpdir(), 'fq-'))
    const sshPort = await startSshd()
    const [keyType, publicKey] = readFileSync(join(dir, 'host.pub'), 'utf8').split(/\s+/)
    const knownHostsPath = join(dir, 'known_hosts')
    writeFileSync(knownHostsPath, `quiet-box ${keyType} ${publicKey}\n`)

    const box = await startBox('new', HEARTBEAT_MS)
    const oldBox = await startBox('old', 0)
    const frozenBox = await startBox('frozen', HEARTBEAT_MS)
    const outcome = await runCapturedProcess(
      [
        process.execPath,
        new URL('./fixtures/quiet-command-process.ts', import.meta.url).pathname,
        JSON.stringify({
          ssh: { port: sshPort, user: userInfo().username, keyPath: join(dir, 'client'), knownHostsPath },
          controlDir: join(dir, 'c'),
          boxPort: box.port,
          oldBoxPort: oldBox.port,
          frozenBox,
          token: TOKEN,
          quietSeconds: QUIET_SECONDS,
        }),
      ],
      {
        env: { ...process.env, HOME_DIR: dir, BUN_CONFIG_HTTP_IDLE_TIMEOUT: String(FETCH_IDLE_SECONDS) },
        timeoutMs: 60_000,
      }
    )
    const report = outcome.stdout.split('\n').find((line) => line.startsWith('{'))
    if (!report) throw new Error(describeProcessOutcome(outcome))
    results = JSON.parse(report)
  }, 120_000)

  afterAll(async () => {
    // The SSH master runs in the background, so it outlives a Core process that was killed.
    const controlDir = join(dir, 'c')
    for (const name of existsSync(controlDir) ? readdirSync(controlDir) : []) {
      if (!/^[0-9a-f]+\.sock$/.test(name)) continue
      Bun.spawnSync(['ssh', '-S', join(controlDir, name), '-O', 'exit', 'quiet-box'], { stderr: 'ignore' })
    }
    // SIGKILL also ends the box server the test froze.
    for (const child of children) child.kill('SIGKILL')
    await Promise.all(children.map((child) => child.exited))
    rmSync(dir, { recursive: true, force: true })
  })

  test('control: the shortened fetch limit cuts the command without this protection', () => {
    expect(results.oldCoreOldBox).toMatchObject({ error: 'TimeoutError' })
    expect(results.oldCoreOldBox!.ms).toBeLessThan(QUIET_SECONDS * 1000)
  })

  test('the bash tool gets the exit code', () => {
    expect(results.tool).toMatchObject({ exitCode: 7 })
    expect(results.tool!.ms).toBeGreaterThanOrEqual(QUIET_SECONDS * 1000)
  })

  test('so does a new Core with a box server that sends no heartbeat', () => {
    expect(results.toolOldBox).toMatchObject({ exitCode: 7 })
  })

  test('and an old Core with a new box server', () => {
    expect(results.oldCore).toMatchObject({ exitCode: 7 })
  })

  test('a command without a time limit, like the log stream of a monitor, stays connected', () => {
    expect(results.unlimited).toMatchObject({ exitCode: 7 })
  })

  test('a box server that freezes is noticed within the missed heartbeats, long before the command limit', () => {
    expect(results.frozen).toMatchObject({ error: 'BashOutcomeUnknownError', failureClass: 'timeout' })
    expect(results.frozen!.ms).toBeGreaterThanOrEqual(12 * HEARTBEAT_MS)
    expect(results.frozen!.ms).toBeLessThan(QUIET_SECONDS * 1000)
  })
})
