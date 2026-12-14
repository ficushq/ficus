import { expect, test } from 'bun:test'
import { createHash, randomUUID } from 'node:crypto'
import { eq, inArray } from 'drizzle-orm'
import { db } from '../../../db'
import {
  agentExtraScopes,
  agents,
  machineBoxes,
  machines,
  squads,
  sshTrustKeys,
  sshTrustTargets,
} from '../../../db/schema'
import { boxUnixUser } from '../../machines/box-paths'
import { machineTrustSpec } from '../../ssh-trust'
import { createRuntimeGhcrPull } from './runtime'

const manifestType = 'application/vnd.oci.image.manifest.v1+json'
const configType = 'application/vnd.oci.image.config.v1+json'
const sha256 = (data: string) => `sha256:${createHash('sha256').update(data).digest('hex')}`

async function seedRuntime() {
  return db.transaction(async (tx) => {
    const [squad] = await tx
      .insert(squads)
      .values({ name: `ghcr-fixture-${randomUUID()}`, purpose: 'GHCR tests' })
      .returning()
    const [agent] = await tx
      .insert(agents)
      .values({ agentTypeId: 'synthetic-ghcr-test', squadId: squad.id })
      .returning()
    await tx.insert(agentExtraScopes).values({ agentId: agent.id, permission: 'integrations:use' })
    const [machine] = await tx
      .insert(machines)
      .values({
        name: `ghcr-host-${randomUUID()}`,
        provider: 'ssh',
        sshHost: 'squad-vm.example.invalid',
        sshPort: 2222,
        sshUser: 'test',
        sshKeyId: 'unused',
        sshPublicKey: 'unused',
        status: 'ready',
      })
      .returning()
    const sandboxId = `squad_${squad.id}`
    const unixUser = boxUnixUser(sandboxId)
    await tx.insert(machineBoxes).values({ sandboxId, machineId: machine.id, unixUser, port: 24_021, status: 'ready' })
    const trustSpec = machineTrustSpec(machine)
    const [target, decoy] = await tx
      .insert(sshTrustTargets)
      .values([trustSpec, { ...trustSpec, scope: `machine:${randomUUID()}` }])
      .returning()
    const keyMaterial = {
      keyType: 'ssh-ed25519',
      publicKey: 'synthetic-only',
      fingerprint: 'SHA256:synthetic',
      origin: 'scan',
    }
    await tx.insert(sshTrustKeys).values([
      { ...keyMaterial, targetId: target.id, status: 'pending' },
      { ...keyMaterial, targetId: decoy.id, status: 'trusted' },
    ])
    return { squad, agent, machine, sandboxId, unixUser, target, decoy }
  })
}

test('only a ready squad VM with a matching trusted machine endpoint reaches the locked import', async () => {
  const { squad, agent, machine, sandboxId, unixUser, target, decoy } = await seedRuntime()
  try {
    const config = JSON.stringify({ os: 'linux', architecture: 'amd64', rootfs: { type: 'layers', diff_ids: [] } })
    const configDigest = sha256(config)
    const manifest = JSON.stringify({
      schemaVersion: 2,
      mediaType: manifestType,
      config: { mediaType: configType, digest: configDigest, size: Buffer.byteLength(config) },
      layers: [],
    })
    const digest = sha256(manifest)
    const repository = 'example-org/example-image'
    const image = `ghcr.io/${repository}@${digest}`
    const localImage = `ghcr.io/${repository}:ficus-sha256-${digest.slice(7)}`
    const identity = { type: 'agent' as const, agentId: agent.id, squadId: squad.id }
    const secretReads: string[] = []
    const registryRequests: string[] = []
    const imports: { endpoint: string; command: string; includesManifest: boolean; lockCode?: string }[] = []
    let revokeOnConfigRead = false
    const trustKey = (status: 'trusted' | 'pending' | 'rejected') =>
      db.update(sshTrustKeys).set({ status }).where(eq(sshTrustKeys.targetId, target.id))
    const pull = createRuntimeGhcrPull({
      runtime: () => 'vm',
      readAssignments: async () => ({ [squad.id]: { username: 'example-reader', images: [image] } }),
      readPat: async (squadId) => {
        secretReads.push(squadId)
        return `ghp_${'SYNTHETIC'.repeat(4)}`
      },
      fetchRegistry: async (url) => {
        const path = new URL(url).pathname
        registryRequests.push(path)
        if (path === '/token') return Response.json({ token: 'synthetic-bearer' })
        if (path === `/v2/${repository}/manifests/${digest}`)
          return new Response(manifest, { headers: { 'Content-Type': manifestType } })
        if (path === `/v2/${repository}/blobs/${configDigest}`) {
          if (revokeOnConfigRead) await trustKey('rejected')
          return new Response(config)
        }
        throw new Error('Unexpected fixture registry request')
      },
      ssh: {
        async run(destination, command, opts) {
          if (!(opts?.stdinStream instanceof ReadableStream)) throw new Error('Expected archive on stdin')
          let lockCode: string | undefined
          try {
            // The production import uses a dedicated connection; the main pool
            // cannot acquire an exclusive lock on the same placement yet.
            await db
              .select()
              .from(machineBoxes)
              .where(eq(machineBoxes.sandboxId, sandboxId))
              .for('update', { noWait: true })
          } catch (error) {
            const dbError = error as { code?: string; cause?: { code?: string } }
            lockCode = dbError.cause?.code ?? dbError.code
          }
          const stdin = Buffer.from(await new Response(opts.stdinStream).arrayBuffer())
          imports.push({
            endpoint: `${destination.id}:${destination.sshHost}:${destination.sshPort}`,
            command,
            includesManifest: stdin.includes(manifest),
            lockCode,
          })
          return { exitCode: 0, stdout: '', stderr: '' }
        },
      },
    })
    const request = () => pull(identity, { image }, new AbortController().signal)
    const deniedBeforeSecret = async () => {
      expect(await request()).toMatchObject({ status: 403 })
      expect(secretReads).toEqual([])
      expect(registryRequests).toEqual([])
      expect(imports).toEqual([])
    }

    // A trusted key for a different machine scope does not make this key trusted.
    await deniedBeforeSecret()
    await trustKey('trusted')
    await db
      .update(sshTrustTargets)
      .set({ sshHost: 'other-vm.example.invalid' })
      .where(eq(sshTrustTargets.id, target.id))
    await deniedBeforeSecret()
    await db
      .update(sshTrustTargets)
      .set({ sshHost: machine.sshHost, sshPort: machine.sshPort + 1 })
      .where(eq(sshTrustTargets.id, target.id))
    await deniedBeforeSecret()
    await db.update(sshTrustTargets).set({ sshPort: machine.sshPort }).where(eq(sshTrustTargets.id, target.id))
    await db.update(machines).set({ status: 'unreachable' }).where(eq(machines.id, machine.id))
    await deniedBeforeSecret()
    await db.update(machines).set({ status: 'ready' }).where(eq(machines.id, machine.id))

    revokeOnConfigRead = true
    expect(await request()).toMatchObject({ status: 403 })
    expect(secretReads).toEqual([squad.id])
    expect(registryRequests).toHaveLength(3)
    expect(imports).toEqual([])

    revokeOnConfigRead = false
    await trustKey('trusted')
    expect(await request()).toEqual({ status: 200, localImage, configDigest })
    expect(secretReads).toEqual([squad.id, squad.id])
    expect(imports).toHaveLength(1)
    expect(imports[0]).toMatchObject({
      endpoint: `${machine.id}:${machine.sshHost}:${machine.sshPort}`,
      command: expect.stringContaining(unixUser),
      includesManifest: true,
      lockCode: '55P03',
    })
  } finally {
    await db.transaction(async (tx) => {
      await tx.delete(sshTrustTargets).where(inArray(sshTrustTargets.id, [target.id, decoy.id]))
      await tx.delete(machines).where(eq(machines.id, machine.id))
      await tx.delete(agents).where(eq(agents.id, agent.id))
      await tx.delete(squads).where(eq(squads.id, squad.id))
    })
  }
})
