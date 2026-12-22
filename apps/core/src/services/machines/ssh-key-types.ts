/**
 * The SSH key types Core can generate and pin. ed25519 is the default and is
 * always available; the post-quantum hybrid needs an OpenSSH that lists it, so
 * support is asked of this machine's own ssh (`ssh -Q key`) and never inferred
 * from a version number.
 */
export const SSH_KEY_TYPES = ['ed25519', 'mldsa44-ed25519'] as const
export type SshKeyType = (typeof SSH_KEY_TYPES)[number]

/** The hybrid's name on the wire. The `@openssh.com` experimental form is a different type and is not supported. */
const HYBRID_WIRE_TYPE = 'ssh-mldsa44-ed25519'

/** The key types this OpenSSH supports. Always includes ed25519; never throws. */
export async function supportedSshKeyTypes(deps: { spawn?: typeof Bun.spawn } = {}): Promise<SshKeyType[]> {
  const spawn = deps.spawn ?? Bun.spawn
  try {
    const proc = spawn(['ssh', '-Q', 'key'], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' })
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    if (exitCode === 0 && stdout.split('\n').some((line) => line.trim() === HYBRID_WIRE_TYPE)) {
      return ['ed25519', 'mldsa44-ed25519']
    }
  } catch {
    // An ssh that cannot be run or queried supports only the default.
  }
  return ['ed25519']
}

/** The type of an OpenSSH public key line: the hybrid by its type field, anything else ed25519. */
export function sshKeyTypeOf(publicKey: string): SshKeyType {
  return publicKey.trim().split(/\s+/)[0] === HYBRID_WIRE_TYPE ? 'mldsa44-ed25519' : 'ed25519'
}

/** Raised when a key type is requested that this OpenSSH cannot produce or use. */
export class SshKeyTypeUnsupportedError extends Error {
  readonly code = 'ssh_key_type_unsupported'
  constructor(readonly keyType: SshKeyType) {
    super(`This OpenSSH does not support ${keyType} keys`)
  }
}
