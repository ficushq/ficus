import { randomUUID } from 'crypto'
import { unlinkSync } from 'fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { getHomeDir } from '../../lib/utils/home'
import { getSecretStore } from '../secrets'
import { SshKeyTypeUnsupportedError, supportedSshKeyTypes, type SshKeyType } from './ssh-key-types'

/**
 * SSH keypair generation and materialization, shared by machines and remote
 * hosts.
 *
 * Private keys are never written to disk at rest — they live only in the
 * secret store (namespaced `machine-ssh:<machineId>` / `remote-host-ssh:<hostId>`),
 * encrypted like any other secret. `materializePrivateKey` writes a scratch
 * copy to disk (0600, under a 0700 directory) only for the duration an SSH
 * client needs a key file, and callers must invoke the returned `cleanup()`
 * when done.
 */

function machineSecretKey(machineId: string): string {
  return `machine-ssh:${machineId}`
}

function remoteHostSecretKey(hostId: string): string {
  return `remote-host-ssh:${hostId}`
}

function keysScratchDir(): string {
  return join(getHomeDir(), 'machines', 'keys')
}

/** Seams for tests: the spawner and the OpenSSH support check. */
type KeygenDeps = {
  spawn?: typeof Bun.spawn
  supportedKeyTypes?: () => Promise<SshKeyType[]>
}

/**
 * The body of the 400 a route returns when a requested key type is not
 * supported by this server's OpenSSH. The `code` is a contract: provisioning
 * clients retry without `sshKeyType` when they see it.
 */
export function sshKeyTypeUnsupportedBody(err: SshKeyTypeUnsupportedError): { error: string; code: string } {
  return {
    error: `This Ficus server's OpenSSH cannot create ${err.keyType} keys (it needs OpenSSH 10.6 or later). Use ed25519.`,
    code: err.code,
  }
}

/**
 * Mint a fresh keypair of `keyType` via `ssh-keygen` and return both halves.
 * Stores nothing. Throws `SshKeyTypeUnsupportedError`, before running
 * ssh-keygen, when this OpenSSH cannot create the requested type (ed25519 is
 * always available).
 */
export async function mintSshKeypair(
  comment: string,
  keyType: SshKeyType,
  deps: KeygenDeps = {}
): Promise<{ publicKey: string; privateKey: string }> {
  if (keyType !== 'ed25519') {
    const supported = await (deps.supportedKeyTypes ?? supportedSshKeyTypes)()
    if (!supported.includes(keyType)) throw new SshKeyTypeUnsupportedError(keyType)
  }

  const spawn = deps.spawn ?? Bun.spawn
  const dir = await mkdtemp(join(tmpdir(), 'ficus-machine-keygen-'))
  const keyPath = join(dir, `id_${keyType}`)

  try {
    const proc = spawn(['ssh-keygen', '-t', keyType, '-N', '', '-C', comment, '-f', keyPath], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const exitCode = await proc.exited
    if (exitCode !== 0) {
      const stderr = await new Response(proc.stderr).text()
      throw new Error(`ssh-keygen failed (exit ${exitCode}): ${stderr.trim()}`)
    }

    const [privateKey, publicKey] = await Promise.all([readFile(keyPath, 'utf-8'), readFile(`${keyPath}.pub`, 'utf-8')])
    return { publicKey: publicKey.trim(), privateKey }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/**
 * Generate a fresh keypair (ed25519 unless `keyType` says otherwise) via
 * `ssh-keygen`, store the private key in the secret store under `secretKey`,
 * and return the public key plus the secret store key it was stored under (to
 * persist on the owning row as `sshKeyId`). Nothing is stored when the type
 * is unsupported.
 */
export async function generateSshKeypair(
  secretKey: string,
  comment: string,
  keyType: SshKeyType = 'ed25519',
  deps: KeygenDeps = {}
): Promise<{ publicKey: string; secretKeyId: string }> {
  const { publicKey, privateKey } = await mintSshKeypair(comment, keyType, deps)
  await getSecretStore().set(secretKey, privateKey, 'system')
  return { publicKey, secretKeyId: secretKey }
}

/**
 * Generate a fresh keypair for a machine, store the private key in the secret
 * store, and return the public key plus the secret store key it was stored
 * under (to persist on the `machines` row as `sshKeyId`).
 */
export async function generateMachineKeypair(
  machineId: string,
  keyType: SshKeyType = 'ed25519'
): Promise<{ publicKey: string; secretKeyId: string }> {
  return generateSshKeypair(machineSecretKey(machineId), `ficus-machine-${machineId}`, keyType)
}

/**
 * Generate a fresh keypair for a remote host, store the private key in the
 * secret store, and return the public key plus the secret store key it was
 * stored under (to persist on the `remote_hosts` row as `sshKeyId`).
 */
export async function generateRemoteHostKeypair(
  hostId: string,
  keyType: SshKeyType = 'ed25519'
): Promise<{ publicKey: string; secretKeyId: string }> {
  return generateSshKeypair(remoteHostSecretKey(hostId), `ficus-remote-host-${hostId}`, keyType)
}

/**
 * Write a machine's or remote host's private key to a scratch file on disk
 * so an SSH client (e.g. Task 3's `sshExec`) can use it as an identity file.
 * Returns the path and a synchronous `cleanup()` that removes the scratch
 * file — callers must always call it (e.g. in a `finally`).
 */
export async function materializePrivateKey(owner: {
  id: string
  sshKeyId: string
}): Promise<{ path: string; cleanup: () => void }> {
  const privateKey = getSecretStore().get(owner.sshKeyId)
  if (!privateKey) {
    // `owner.sshKeyId` (not `owner.id`) disambiguates — this helper is shared by
    // machines (`machine-ssh:<id>`) and remote hosts (`remote-host-ssh:<id>`), so
    // "machine" alone would mislabel a remote-host caller. Callers that expose
    // this message externally (e.g. routes/remote-hosts.ts's probeHost) must map
    // it to a generic message rather than leak the secret-store handle.
    throw new Error(`no private key stored (secret '${owner.sshKeyId}')`)
  }

  const dir = keysScratchDir()
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o700)

  const path = join(dir, `${owner.id}-${randomUUID()}`)
  await writeFile(path, privateKey, { mode: 0o600 })
  await chmod(path, 0o600)

  return {
    path,
    cleanup: () => {
      try {
        unlinkSync(path)
      } catch {
        // Best-effort — scratch file, not load-bearing if removal fails.
      }
    },
  }
}
