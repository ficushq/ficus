import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { existsSync, statSync, writeFileSync } from 'fs'
import { db, machines } from '../../db'
import { getSecretStore, resetSecretStore } from '../secrets'
import { SshKeyTypeUnsupportedError } from './ssh-key-types'
import {
  generateMachineKeypair,
  generateRemoteHostKeypair,
  generateSshKeypair,
  materializePrivateKey,
  mintSshKeypair,
} from './keys'
import { insertMachine, deleteMachine } from './queries'

const prefix = `ktest-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

describe('machine keys', () => {
  let priorKey: string | undefined
  // machine-ssh:* secrets minted by these tests, cleaned up so they don't leak
  // into the shared test DB.
  const createdSecretKeys: string[] = []

  beforeAll(async () => {
    priorKey = process.env.FICUS_ENCRYPTION_KEY
    process.env.FICUS_ENCRYPTION_KEY = priorKey ?? '0'.repeat(64) // 32-byte hex test key
    resetSecretStore()
    await getSecretStore().initialize()
  })

  afterEach(async () => {
    const all = await db.select({ id: machines.id, name: machines.name }).from(machines)
    for (const m of all) {
      if (m.name.startsWith(prefix)) await deleteMachine(m.id)
    }
  })

  afterAll(async () => {
    for (const key of createdSecretKeys) await getSecretStore().delete(key)
    if (priorKey === undefined) delete process.env.FICUS_ENCRYPTION_KEY
    else process.env.FICUS_ENCRYPTION_KEY = priorKey
    resetSecretStore()
  })

  it('generates a keypair, stores the private key, and returns a public key', async () => {
    const machineId = crypto.randomUUID()
    const { publicKey, secretKeyId } = await generateMachineKeypair(machineId)
    createdSecretKeys.push(secretKeyId)

    expect(publicKey.startsWith('ssh-ed25519 ')).toBe(true)
    expect(secretKeyId).toBe(`machine-ssh:${machineId}`)

    const storedPrivateKey = getSecretStore().get(secretKeyId)
    expect(storedPrivateKey).toBeString()
    expect(storedPrivateKey).toContain('PRIVATE KEY')
  })

  it('materializes the private key to a 0600 file, and cleanup removes it', async () => {
    const machineId = crypto.randomUUID()
    const { secretKeyId } = await generateMachineKeypair(machineId)
    createdSecretKeys.push(secretKeyId)

    const machine = await insertMachine({
      name: `${prefix}-a`,
      provider: 'ssh',
      sshHost: '10.0.0.1',
      sshUser: 'ficus',
      sshKeyId: secretKeyId,
      sshPublicKey: 'ssh-ed25519 AAAA test',
    })

    const { path, cleanup } = await materializePrivateKey(machine)

    expect(existsSync(path)).toBe(true)
    const mode = statSync(path).mode & 0o777
    expect(mode).toBe(0o600)

    cleanup()
    expect(existsSync(path)).toBe(false)
  })

  it('throws when the machine has no stored private key', async () => {
    const machine = await insertMachine({
      name: `${prefix}-b`,
      provider: 'ssh',
      sshHost: '10.0.0.1',
      sshUser: 'ficus',
      sshKeyId: 'machine-ssh:does-not-exist',
      sshPublicKey: 'ssh-ed25519 AAAA test',
    })

    await expect(materializePrivateKey(machine)).rejects.toThrow(/no private key stored/)
  })

  it('generates a remote-host keypair in the remote-host-ssh namespace, stores it, and materializes it', async () => {
    const hostId = crypto.randomUUID()
    const { publicKey, secretKeyId } = await generateRemoteHostKeypair(hostId)
    createdSecretKeys.push(secretKeyId)

    expect(publicKey.startsWith('ssh-ed25519 ')).toBe(true)
    expect(secretKeyId).toBe(`remote-host-ssh:${hostId}`)

    const storedPrivateKey = getSecretStore().get(secretKeyId)
    expect(storedPrivateKey).toBeString()
    expect(storedPrivateKey).toContain('PRIVATE KEY')

    const { path, cleanup } = await materializePrivateKey({ id: hostId, sshKeyId: secretKeyId })
    expect(existsSync(path)).toBe(true)
    const mode = statSync(path).mode & 0o777
    expect(mode).toBe(0o600)

    cleanup()
    expect(existsSync(path)).toBe(false)
  })

  describe('key types', () => {
    const HYBRID_PUBLIC = 'ssh-mldsa44-ed25519 AAAAhybrid-public ficus-test'
    const FAKE_PRIVATE = '-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----\n'

    /** A stand-in ssh-keygen: records its arguments and writes the files it was asked for. */
    function fakeKeygen(publicLine: string) {
      const calls: string[][] = []
      const spawn = ((args: string[]) => {
        calls.push(args)
        const keyPath = args[args.indexOf('-f') + 1]
        writeFileSync(keyPath, FAKE_PRIVATE)
        writeFileSync(`${keyPath}.pub`, `${publicLine}\n`)
        return { exited: Promise.resolve(0), stderr: new Response('').body }
      }) as unknown as typeof Bun.spawn
      return { calls, spawn }
    }

    it('mints ed25519 with the unchanged ssh-keygen arguments', async () => {
      const keygen = fakeKeygen('ssh-ed25519 AAAAed ficus-test')
      const minted = await mintSshKeypair('ficus-test', 'ed25519', { spawn: keygen.spawn })

      expect(minted.publicKey).toBe('ssh-ed25519 AAAAed ficus-test')
      expect(minted.privateKey).toBe(FAKE_PRIVATE)
      expect(keygen.calls).toHaveLength(1)
      const args = keygen.calls[0]
      expect(args.slice(0, 7)).toEqual(['ssh-keygen', '-t', 'ed25519', '-N', '', '-C', 'ficus-test'])
      expect(args[7]).toBe('-f')
    })

    it('mints the hybrid with -t mldsa44-ed25519 when this OpenSSH supports it', async () => {
      const keygen = fakeKeygen(HYBRID_PUBLIC)
      const minted = await mintSshKeypair('ficus-test', 'mldsa44-ed25519', {
        spawn: keygen.spawn,
        supportedKeyTypes: async () => ['ed25519', 'mldsa44-ed25519'],
      })
      expect(minted.publicKey).toBe(HYBRID_PUBLIC)
      expect(keygen.calls[0].slice(1, 3)).toEqual(['-t', 'mldsa44-ed25519'])
    })

    it('refuses the hybrid before running ssh-keygen when it is unsupported', async () => {
      const keygen = fakeKeygen(HYBRID_PUBLIC)
      const attempt = mintSshKeypair('ficus-test', 'mldsa44-ed25519', {
        spawn: keygen.spawn,
        supportedKeyTypes: async () => ['ed25519'],
      })
      await expect(attempt).rejects.toBeInstanceOf(SshKeyTypeUnsupportedError)
      expect(keygen.calls).toHaveLength(0)
    })

    it('generateSshKeypair stores the minted private key only after a successful mint', async () => {
      const secretKey = `machine-ssh:${crypto.randomUUID()}`
      createdSecretKeys.push(secretKey)

      const refusing = generateSshKeypair(secretKey, 'ficus-test', 'mldsa44-ed25519', {
        supportedKeyTypes: async () => ['ed25519'],
      })
      await expect(refusing).rejects.toBeInstanceOf(SshKeyTypeUnsupportedError)
      expect(getSecretStore().get(secretKey)).toBeFalsy()

      const keygen = fakeKeygen(HYBRID_PUBLIC)
      const { publicKey, secretKeyId } = await generateSshKeypair(secretKey, 'ficus-test', 'mldsa44-ed25519', {
        spawn: keygen.spawn,
        supportedKeyTypes: async () => ['ed25519', 'mldsa44-ed25519'],
      })
      expect(publicKey).toBe(HYBRID_PUBLIC)
      expect(secretKeyId).toBe(secretKey)
      expect(getSecretStore().get(secretKey)).toBe(FAKE_PRIVATE)
    })
  })
})
