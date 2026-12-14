import { join } from 'node:path'
import { and, eq } from 'drizzle-orm'
import { db, withDedicatedDbTransaction } from '../../../db'
import { machineBoxes, machines, sshTrustKeys, sshTrustTargets } from '../../../db/schema'
import { getHomeDir } from '../../../lib/utils/home'
import { getMachineBox, type Machine } from '../../machines/queries'
import { defaultSshRunner, type SshRunner } from '../../machines/ssh'
import { hasPermission } from '../../rbac'
import { isVmRuntime } from '../../sandbox/runtime'
import { getSecretStore } from '../../secrets'
import { machineTrustSpec } from '../../ssh-trust'
import { GHCR_ASSIGNMENTS_FILE, readGhcrAssignments } from './assignments'
import { createGhcrPull, type GhcrPullDependencies } from './pull'
import { fetchGhcr } from './registry'
import { loadIntoVmSquad, resolveVmSquad, vmTargetForBox } from './vm-daemon'

// Check existing trust rather than starting host-key discovery on a pull request.
async function trustedReadyMachine(
  machineId: string,
  executor: Pick<typeof db, 'select'>
): Promise<Machine | undefined> {
  const [machine] = await executor
    .select()
    .from(machines)
    .where(and(eq(machines.id, machineId), eq(machines.status, 'ready')))
  if (!machine) return undefined
  const { scope, sshHost, sshPort } = machineTrustSpec(machine)
  const [trusted] = await executor
    .select({ id: sshTrustKeys.id })
    .from(sshTrustTargets)
    .innerJoin(sshTrustKeys, eq(sshTrustKeys.targetId, sshTrustTargets.id))
    .where(
      and(
        eq(sshTrustTargets.scope, scope),
        eq(sshTrustTargets.sshHost, sshHost),
        eq(sshTrustTargets.sshPort, sshPort),
        eq(sshTrustKeys.status, 'trusted')
      )
    )
    .limit(1)
  return trusted ? machine : undefined
}

type RuntimeGhcrDependencies = Pick<GhcrPullDependencies, 'readAssignments' | 'readPat' | 'fetchRegistry'> & {
  runtime: () => 'vm' | undefined
  ssh: SshRunner
}

export function createRuntimeGhcrPull(deps: RuntimeGhcrDependencies) {
  return createGhcrPull({
    hasUsePermission: (identity, squadId) => hasPermission(identity, 'integrations:use', squadId),
    readAssignments: deps.readAssignments,
    resolveTarget: (squadId) =>
      resolveVmSquad(deps.runtime(), squadId, async (sandboxId) => {
        const box = await getMachineBox(sandboxId)
        if (!box || !(await trustedReadyMachine(box.machineId, db))) return null
        return box
      }),
    readPat: deps.readPat,
    fetchRegistry: deps.fetchRegistry,
    async load(target, image) {
      // Hold the authoritative placement through the one bounded import, so a VM
      // migration cannot repoint the box between the placement check and SSH load.
      await withDedicatedDbTransaction(async (tx) => {
        const [box] = await tx
          .select()
          .from(machineBoxes)
          .where(eq(machineBoxes.sandboxId, target.sandboxId))
          .for('share', { noWait: true })
        const current = vmTargetForBox(target.sandboxId, box ?? null)
        if (!current || current.machineId !== target.machineId || current.unixUser !== target.unixUser)
          throw new Error('Squad Docker target changed')
        const machine = await trustedReadyMachine(target.machineId, tx)
        if (!machine) throw new Error('Squad machine is not ready')
        await loadIntoVmSquad(current, image, (command, path) =>
          deps.ssh.run(machine, command, {
            stdinStream: Bun.file(path).stream(),
            timeoutMs: 110_000,
          })
        )
      })
    },
  })
}

export const pullGhcrImage = createRuntimeGhcrPull({
  runtime: () => (isVmRuntime() ? 'vm' : undefined),
  readAssignments: () => readGhcrAssignments(join(getHomeDir(), GHCR_ASSIGNMENTS_FILE)),
  readPat: (squadId) => getSecretStore().readStoredValue(`__integration-credential:ghcr-pull:${squadId}`),
  fetchRegistry: fetchGhcr,
  ssh: defaultSshRunner,
})
