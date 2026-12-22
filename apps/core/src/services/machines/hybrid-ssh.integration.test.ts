import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

/**
 * The post-quantum hybrid SSH key type against a real OpenSSH 10.6 sshd and
 * client. No CI machine or developer Mac ships 10.6, so everything else tests
 * this path with fakes. `scripts/ci/hybrid-ssh-interop.sh` runs this file in a
 * container that has it and sets FICUS_TEST_HYBRID_SSH; anywhere else the whole
 * file is skipped (the script fails if it was).
 *
 * Core modules are imported at the top level only when the test is enabled, so
 * a skipped run never loads them: they pull in the database client, which this
 * test never queries. (An awaited top-level import is also what the test-database
 * import-graph gate accepts; an import inside the test body is not.)
 */
const HYBRID_WIRE_TYPE = 'ssh-mldsa44-ed25519'
const PORT = 2222

const enabled = Boolean(process.env.FICUS_TEST_HYBRID_SSH)
const keyTypes = enabled ? await import('./ssh-key-types') : undefined
const keys = enabled ? await import('./keys') : undefined
const hostKeys = enabled ? await import('../remote-hosts/host-keys') : undefined

type Run = { exitCode: number; stdout: string; stderr: string }

async function run(cmd: string[], timeoutMs = 30_000): Promise<Run> {
  const proc = Bun.spawn(cmd, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: timeoutMs })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { exitCode, stdout, stderr }
}

describe.skipIf(!enabled)('hybrid SSH keys against real OpenSSH', () => {
  let dir: string
  let sshd: ReturnType<typeof Bun.spawn> | undefined
  const sshdLog = () => join(dir, 'sshd.log')

  /** Wait until sshd accepts TCP connections; fail with its own log if it exits or never listens. */
  async function waitForSshd(): Promise<void> {
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      if (sshd!.exitCode !== null) break
      try {
        const socket = await Bun.connect({ hostname: '127.0.0.1', port: PORT, socket: { data() {} } })
        socket.end()
        return
      } catch {
        await Bun.sleep(100)
      }
    }
    const log = await readFile(sshdLog(), 'utf-8').catch(() => '(no sshd log)')
    const state = sshd!.exitCode === null ? 'never listened within 10s' : `exited with ${sshd!.exitCode}`
    throw new Error(`sshd ${state}:\n${log}`)
  }

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ficus-hybrid-ssh-'))
    const hybridHostKey = join(dir, 'host_hybrid')
    const ed25519HostKey = join(dir, 'host_ed25519')
    for (const [type, path] of [
      ['mldsa44-ed25519', hybridHostKey],
      ['ed25519', ed25519HostKey],
    ]) {
      const gen = await run(['ssh-keygen', '-q', '-t', type!, '-N', '', '-f', path!])
      if (gen.exitCode !== 0) throw new Error(`ssh-keygen -t ${type} failed: ${gen.stderr.trim()}`)
    }
    await writeFile(
      join(dir, 'sshd_config'),
      [
        `Port ${PORT}`,
        'ListenAddress 127.0.0.1',
        `HostKey ${hybridHostKey}`,
        `HostKey ${ed25519HostKey}`,
        `PidFile ${join(dir, 'sshd.pid')}`,
        `AuthorizedKeysFile ${join(dir, 'authorized_keys')}`,
        'PubkeyAuthentication yes',
        'PasswordAuthentication no',
        'KbdInteractiveAuthentication no',
        'UsePAM no',
        'StrictModes no',
        'LogLevel VERBOSE',
        '',
      ].join('\n')
    )
    // -D keeps it in the foreground (so afterAll can stop it), -e sends its log to our file.
    sshd = Bun.spawn(['/usr/sbin/sshd', '-D', '-e', '-f', join(dir, 'sshd_config'), '-E', sshdLog()], {
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
    })
    await waitForSshd()
  }, 30_000) // sshd wait (10s) plus key generation, so a slow start reports sshd's log, not a timeout

  afterAll(async () => {
    sshd?.kill()
    await sshd?.exited
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  it('creates, scans and authenticates with the hybrid type', async () => {
    expect(await keyTypes!.supportedSshKeyTypes()).toEqual(['ed25519', 'mldsa44-ed25519'])

    const { publicKey, privateKey } = await keys!.mintSshKeypair('ficus-hybrid-interop', 'mldsa44-ed25519')
    expect(publicKey.startsWith(`${HYBRID_WIRE_TYPE} `)).toBe(true)

    const scanned = await hostKeys!.createHostKeyScanner()({ sshHost: '127.0.0.1', sshPort: PORT })
    const hostKey = scanned.find((k) => k.keyType === HYBRID_WIRE_TYPE)
    expect(hostKey).toBeDefined()

    // Only the scanned hybrid host key is pinned, and only the minted key is offered.
    const keyFile = join(dir, 'id_hybrid')
    await writeFile(keyFile, privateKey, { mode: 0o600 })
    await writeFile(join(dir, 'authorized_keys'), `${publicKey}\n`)
    const knownHosts = join(dir, 'known_hosts')
    await writeFile(knownHosts, `[127.0.0.1]:${PORT} ${HYBRID_WIRE_TYPE} ${hostKey!.publicKey}\n`)

    const ssh = await run([
      'ssh',
      '-v',
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      `UserKnownHostsFile=${knownHosts}`,
      '-o',
      'GlobalKnownHostsFile=/dev/null',
      '-o',
      `HostKeyAlgorithms=${HYBRID_WIRE_TYPE}`,
      '-o',
      'IdentitiesOnly=yes',
      '-o',
      'IdentityAgent=none',
      '-i',
      keyFile,
      '-p',
      String(PORT),
      '127.0.0.1',
      'echo ok',
    ])
    // Never echo the client's stderr into a failure unless it is needed: it holds no key material.
    expect(ssh.exitCode, ssh.stderr).toBe(0)
    expect(ssh.stdout.trim()).toBe('ok')

    // The hybrid key, not some other method, is what let the client in.
    expect(ssh.stderr).toContain(`Server host key: ${HYBRID_WIRE_TYPE}`)
    expect(ssh.stderr).toContain('Authenticated to 127.0.0.1')
    expect(ssh.stderr).toContain('using "publickey"')
    const log = await readFile(sshdLog(), 'utf-8')
    // sshd names the algorithm in upper case here, without the `ssh-` prefix.
    expect(log).toMatch(/Accepted publickey for \S+ from 127\.0\.0\.1 .*: MLDSA44-ED25519 SHA256:/)
  }, 90_000) // mint, scan (15s) and login (30s) limits, so a slow runner reports what stalled
})
