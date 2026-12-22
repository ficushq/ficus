import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { SshKeyTypeUnsupportedError, sshKeyTypeOf, supportedSshKeyTypes } from './ssh-key-types'

function fakeSpawn(stdout: string, exitCode = 0) {
  const calls: string[][] = []
  const spawn = ((args: string[]) => {
    calls.push(args)
    return { stdout: new Response(stdout).body, stderr: new Response('').body, exited: Promise.resolve(exitCode) }
  }) as unknown as typeof Bun.spawn
  return { spawn, calls }
}

describe('supportedSshKeyTypes', () => {
  it('includes the hybrid type when ssh lists it, asking ssh itself', async () => {
    const { spawn, calls } = fakeSpawn('ssh-ed25519\nssh-mldsa44-ed25519\nssh-rsa\n')
    expect(await supportedSshKeyTypes({ spawn })).toEqual(['ed25519', 'mldsa44-ed25519'])
    expect(calls).toEqual([['ssh', '-Q', 'key']])
  })

  it('does not count the certificate or experimental forms', async () => {
    const { spawn } = fakeSpawn(
      'ssh-ed25519\nssh-mldsa44-ed25519-cert-v01@openssh.com\nssh-mldsa44-ed25519@openssh.com\n'
    )
    expect(await supportedSshKeyTypes({ spawn })).toEqual(['ed25519'])
  })

  it('falls back to ed25519 when ssh fails to run or exits non-zero', async () => {
    const throwing = (() => {
      throw new Error('spawn ssh ENOENT')
    }) as unknown as typeof Bun.spawn
    expect(await supportedSshKeyTypes({ spawn: throwing })).toEqual(['ed25519'])
    expect(await supportedSshKeyTypes({ spawn: fakeSpawn('ssh-mldsa44-ed25519\n', 1).spawn })).toEqual(['ed25519'])
  })
})

describe('supportedSshKeyTypes with a stalled ssh', () => {
  it('gives up within the bound, kills ssh and falls back to ed25519, even if stdout never closes', async () => {
    const kills: unknown[] = []
    const spawn = (() => ({
      stdout: new ReadableStream(),
      stderr: new ReadableStream(),
      exited: new Promise<number>(() => {}),
      kill: (signal: unknown) => kills.push(signal),
    })) as unknown as typeof Bun.spawn
    const started = Date.now()
    expect(await supportedSshKeyTypes({ spawn, timeoutMs: 50 })).toEqual(['ed25519'])
    expect(Date.now() - started).toBeLessThan(1000)
    expect(kills).toEqual(['SIGKILL'])
  })

  it('does not kill ssh after a normal answer, and leaves no timer behind', async () => {
    const kills: unknown[] = []
    const spawn = (() => ({
      stdout: new Response('ssh-mldsa44-ed25519\n').body,
      stderr: new Response('').body,
      exited: Promise.resolve(0),
      kill: (signal: unknown) => kills.push(signal),
    })) as unknown as typeof Bun.spawn
    expect(await supportedSshKeyTypes({ spawn, timeoutMs: 50 })).toEqual(['ed25519', 'mldsa44-ed25519'])
    await Bun.sleep(100)
    expect(kills).toEqual([])
  })
})

describe('sshKeyTypeOf', () => {
  it('names a hybrid key by its type field and everything else ed25519', () => {
    const hybrid = readFileSync(join(import.meta.dir, '../remote-hosts/fixtures/hybrid.pub'), 'utf8')
    expect(sshKeyTypeOf(hybrid)).toBe('mldsa44-ed25519')
    expect(sshKeyTypeOf('ssh-ed25519 AAAAC3 comment')).toBe('ed25519')
    expect(sshKeyTypeOf('')).toBe('ed25519')
  })
})

describe('SshKeyTypeUnsupportedError', () => {
  it('carries a stable code', () => {
    const err = new SshKeyTypeUnsupportedError('mldsa44-ed25519')
    expect(err).toBeInstanceOf(Error)
    expect(err.code).toBe('ssh_key_type_unsupported')
    expect(err.message).toContain('mldsa44-ed25519')
  })
})
