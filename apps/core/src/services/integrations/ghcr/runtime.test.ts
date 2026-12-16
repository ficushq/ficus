import { ghcrImportBudget } from '@ficus/shared'
import { expect, test } from 'bun:test'
import { createHash, randomUUID } from 'node:crypto'
import { eq, inArray } from 'drizzle-orm'
import { db } from '../../../db'
import {
  agentExtraScopes,
  agents,
  integrationAuditEvents,
  machineBoxes,
  machines,
  settings,
  squads,
  sshTrustKeys,
  sshTrustTargets,
} from '../../../db/schema'
import { boxStatus, removeBox } from '../../machines/box-manager'
import { boxUnixUser } from '../../machines/box-paths'
import {
  bindMachineBox,
  clearBoxMigrating,
  deleteMachineBox,
  fenceBoxForMigration,
  getMachineBox,
  upsertMachineBox,
} from '../../machines/queries'
import { withVmSetupLease } from '../../sandbox/vm/setup-state'
import { machineTrustSpec } from '../../ssh-trust'
import { createTestGitHubConnection } from '../../../test-utils/github-connection'
import { INTEGRATION_ENABLED_PREFIX } from '../provider-state'
import { readGhcrPat, resolveGhcrGrant, updateGitHubGhcrSettings } from './accounts'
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
        capabilities: { arch: 'x86_64' },
      })
      .returning()
    const [oldMachine] = await tx
      .insert(machines)
      .values({
        name: `ghcr-previous-host-${randomUUID()}`,
        provider: 'ssh',
        sshHost: 'previous-vm.example.invalid',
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
    return { squad, agent, machine, oldMachine, sandboxId, unixUser, target, decoy }
  })
}

test('only a ready squad VM with a matching trusted machine endpoint reaches the locked import', async () => {
  const { squad, agent, machine, oldMachine, sandboxId, unixUser, target, decoy } = await seedRuntime()
  const providerKey = INTEGRATION_ENABLED_PREFIX + 'github'
  const [previousEnabled] = await db.select().from(settings).where(eq(settings.key, providerKey))
  await db
    .insert(settings)
    .values({ key: providerKey, value: 'true' })
    .onConflictDoUpdate({ target: settings.key, set: { value: 'true' } })
  const account = await createTestGitHubConnection({ squadId: squad.id, login: 'example-github-bot' })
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
    const credential = { pat: `ghp_${'SYNTHETIC'.repeat(4)}`, expiresAt: '2099-01-01T00:00:00Z' }
    let duringDownload: (() => Promise<unknown>) | undefined
    const identity = { type: 'agent' as const, agentId: agent.id, squadId: squad.id }
    const secretReads: string[] = []
    const registryRequests: string[] = []
    const imports: {
      endpoint: string
      command: string
      includesManifest: boolean
      archiveBytes: number
      sshTimeoutMs?: number
      activityUpdated: boolean
      migrationFenced?: boolean
      bindBlocked?: boolean
      deleteBlocked?: boolean
      staleStampBlocked: boolean
      staleTokenBlocked: boolean
      removalBlocked: boolean
    }[] = []
    let revokeOnConfigRead = false
    const removalEffects: string[] = []
    const statusesBeforeForwardRemoval: (string | undefined)[] = []
    let loseRemovalResponse = false
    const removalProbe: { run?: () => Promise<void> } = {}
    const remove = () =>
      removeBox(
        sandboxId,
        {},
        {
          runner: {
            async run(_, command) {
              if (!command.includes('--remove')) throw new Error('Unexpected fixture host operation')
              removalEffects.push('host removal')
              await removalProbe.run?.()
              if (loseRemovalResponse) throw new Error('Synthetic SSH disconnect after removal')
              return { exitCode: 0, stdout: '', stderr: '' }
            },
          },
          tunnels: {
            async removeForward() {
              statusesBeforeForwardRemoval.push((await getMachineBox(sandboxId))?.status)
              removalEffects.push('remove forward')
            },
            async addForward() {
              throw new Error('Unexpected fixture forward')
            },
            async ensureMaster() {
              throw new Error('Unexpected fixture tunnel')
            },
            endpointFor: () => null,
            checkHealth: async () => false,
          },
        }
      )
    const trustKey = (status: 'trusted' | 'pending' | 'rejected') =>
      db.update(sshTrustKeys).set({ status }).where(eq(sshTrustKeys.targetId, target.id))
    const pull = createRuntimeGhcrPull({
      runtime: () => 'vm',
      resolveGrant: resolveGhcrGrant,
      readPat: async (...args) => {
        secretReads.push(args[0])
        return readGhcrPat(...args)
      },
      fetchRegistry: async (url) => {
        const path = new URL(url).pathname
        registryRequests.push(path)
        if (path === '/token') return Response.json({ token: 'synthetic-bearer' })
        if (path === `/v2/${repository}/manifests/${digest}` || path === `/v2/${repository}/manifests/latest`)
          return new Response(manifest, { headers: { 'Content-Type': manifestType } })
        if (path === `/v2/${repository}/blobs/${configDigest}`) {
          await duringDownload?.()
          if (revokeOnConfigRead) await trustKey('rejected')
          return new Response(config)
        }
        throw new Error('Unexpected fixture registry request')
      },
      ssh: {
        async run(destination, command, opts) {
          if (!(opts?.stdinStream instanceof ReadableStream)) throw new Error('Expected archive on stdin')
          let activityUpdated = false
          try {
            // NOWAIT makes the old long-held row lock fail immediately rather than hang the fixture.
            await db.transaction(async (tx) => {
              await tx
                .select()
                .from(machineBoxes)
                .where(eq(machineBoxes.sandboxId, sandboxId))
                .for('no key update', { noWait: true })
              await tx
                .update(machineBoxes)
                .set({ lastActivityAt: new Date(), lastListeningAt: new Date() })
                .where(eq(machineBoxes.sandboxId, sandboxId))
            })
            activityUpdated = true
          } catch {
            // Report the blocked activity in the assertion below.
          }
          const migrationFenced = activityUpdated ? await fenceBoxForMigration(sandboxId, async () => false) : undefined
          let bindBlocked: boolean | undefined
          let deleteBlocked: boolean | undefined
          if (activityUpdated && migrationFenced === false) {
            bindBlocked = await bindMachineBox({ sandboxId, unixUser, machineId: machine.id }).then(
              () => false,
              () => true
            )
            deleteBlocked = await deleteMachineBox(sandboxId).then(
              () => false,
              () => true
            )
          }
          const beforeStamp = (await getMachineBox(sandboxId))!
          const staleStampBlocked = await upsertMachineBox({
            ...beforeStamp,
            machineId: oldMachine.id,
            unixUser: boxUnixUser(`${sandboxId}-previous`),
            port: beforeStamp.port + 1,
            status: 'stopped',
          }).then(
            () => false,
            () => true
          )
          const staleTokenBlocked = await upsertMachineBox({
            ...beforeStamp,
            authToken: 'old-fixture-token',
            status: 'stopped',
          }).then(
            () => false,
            () => true
          )
          const removalBlocked = await remove().then(
            () => false,
            () => true
          )
          const stdin = Buffer.from(await new Response(opts.stdinStream).arrayBuffer())
          imports.push({
            endpoint: `${destination.id}:${destination.sshHost}:${destination.sshPort}`,
            command,
            includesManifest: stdin.includes(manifest),
            archiveBytes: stdin.length,
            sshTimeoutMs: opts.timeoutMs,
            activityUpdated,
            migrationFenced,
            bindBlocked,
            deleteBlocked,
            staleStampBlocked,
            staleTokenBlocked,
            removalBlocked,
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

    await deniedBeforeSecret() // The GitHub assignment alone is not an opt-in.
    await updateGitHubGhcrSettings(
      account.id,
      { enabled: true, username: 'example-reader', images: [image], credential },
      'fixture'
    )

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
    await db
      .update(machines)
      .set({ capabilities: { arch: 'aarch64' } })
      .where(eq(machines.id, machine.id))
    expect(await request()).toMatchObject({ status: 502 })
    expect(imports).toEqual([])
    await db
      .update(machines)
      .set({ capabilities: { arch: 'x86_64' } })
      .where(eq(machines.id, machine.id))
    duringDownload = () =>
      updateGitHubGhcrSettings(
        account.id,
        { credential: { ...credential, pat: `ghp_${'ROTATED'.repeat(5)}` } },
        'fixture'
      )
    expect(await request()).toMatchObject({ status: 403 })
    expect(imports).toEqual([])
    duringDownload = undefined
    expect(await request()).toEqual({ status: 200, localImage, digest, manifestDigest: digest, configDigest })
    expect(secretReads).toEqual([squad.id, squad.id, squad.id, squad.id])
    expect(imports).toHaveLength(1)
    const { dockerSeconds, sshTimeoutMs } = ghcrImportBudget(imports[0]!.archiveBytes)
    expect(imports[0]!.command).toContain(`/usr/bin/timeout -k 5 ${dockerSeconds} `)
    expect(imports[0]!.sshTimeoutMs).toBe(sshTimeoutMs)
    expect(imports[0]).toMatchObject({
      endpoint: `${machine.id}:${machine.sshHost}:${machine.sshPort}`,
      command: expect.stringContaining(unixUser),
      includesManifest: true,
      activityUpdated: true,
      migrationFenced: false,
      bindBlocked: true,
      deleteBlocked: true,
      staleStampBlocked: true,
      staleTokenBlocked: true,
      removalBlocked: true,
    })
    expect(removalEffects).toEqual([])
    const current = (await getMachineBox(sandboxId))!
    expect(current).toMatchObject({ machineId: machine.id, unixUser, port: 24_021, status: 'ready' })
    expect(await fenceBoxForMigration(sandboxId, async () => false)).toBe(true)
    await clearBoxMigrating(sandboxId)

    // Through the real grant, an account with no approved images serves a tag; a list restricts it again.
    const tagged = { image: `ghcr.io/${repository}:latest` }
    await updateGitHubGhcrSettings(account.id, { images: [] }, 'fixture')
    expect(await pull(identity, tagged, new AbortController().signal)).toEqual({
      status: 200,
      localImage,
      digest,
      manifestDigest: digest,
      configDigest,
    })
    expect(imports).toHaveLength(2)
    expect(imports[1]!.command).toContain(localImage)
    await updateGitHubGhcrSettings(account.id, { images: [image] }, 'fixture')
    expect(await pull(identity, tagged, new AbortController().signal)).toMatchObject({ status: 403 })
    expect(imports).toHaveLength(2)

    let statusDuringRemoval: number | undefined
    const requestsBeforeRemoval = registryRequests.length
    removalProbe.run = async () => {
      statusDuringRemoval = (await request()).status
    }
    loseRemovalResponse = true
    await expect(remove()).rejects.toThrow('Synthetic SSH disconnect after removal')
    expect((await getMachineBox(sandboxId))?.status).toBe('removing')
    expect(await boxStatus(sandboxId)).toBe('failed')
    await expect(upsertMachineBox({ ...current, status: 'ready' })).rejects.toThrow()
    await expect(bindMachineBox({ sandboxId, unixUser, machineId: machine.id })).rejects.toThrow()
    expect(await fenceBoxForMigration(sandboxId, async () => false)).toBe(false)
    expect((await request()).status).toBe(403)

    loseRemovalResponse = false
    // Production VM removal may already own the setup lease. The retry must
    // reuse it, with no reentrant lease wait or second dedicated connection.
    await withVmSetupLease(sandboxId, () => remove(), { ifAvailable: true })
    expect(statusDuringRemoval).toBe(403)
    expect(imports).toHaveLength(2)
    expect(secretReads).toHaveLength(5)
    expect(registryRequests).toHaveLength(requestsBeforeRemoval)
    expect(removalEffects).toEqual(['remove forward', 'host removal', 'remove forward', 'host removal'])
    expect(statusesBeforeForwardRemoval).toEqual(['removing', 'removing'])
    expect(await getMachineBox(sandboxId)).toBeNull()
    await expect(upsertMachineBox({ ...current, status: 'ready' })).rejects.toThrow()
    expect(await getMachineBox(sandboxId)).toBeNull()
  } finally {
    await db.delete(integrationAuditEvents).where(eq(integrationAuditEvents.connectionId, account.id))
    await account.dispose()
    await db.delete(settings).where(eq(settings.key, providerKey))
    if (previousEnabled) await db.insert(settings).values(previousEnabled)
    await db.transaction(async (tx) => {
      await tx.delete(sshTrustTargets).where(inArray(sshTrustTargets.id, [target.id, decoy.id]))
      await tx.delete(machines).where(inArray(machines.id, [machine.id, oldMachine.id]))
      await tx.delete(agents).where(eq(agents.id, agent.id))
      await tx.delete(squads).where(eq(squads.id, squad.id))
    })
  }
})
