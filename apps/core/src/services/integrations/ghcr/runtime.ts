import { ghcrImportBudget } from '@ficus/shared'
import { and, eq, sql } from 'drizzle-orm'
import { db, withDedicatedDbTransaction } from '../../../db'
import { machines, sshTrustKeys, sshTrustTargets } from '../../../db/schema'
import { getMachineBox, tryLockSquadBoxPlacement, type Machine } from '../../machines/queries'
import { defaultSshRunner, type SshRunner } from '../../machines/ssh'
import { hasPermission } from '../../rbac'
import { isVmRuntime } from '../../sandbox/runtime'
import { machineTrustSpec } from '../../ssh-trust'
import { readGhcrPat, resolveGhcrGrant } from './accounts'
import { createGhcrPull, type GhcrPullDependencies } from './pull'
import { fetchGhcr } from './registry'
import {
  ghcrArchitectureForMachine,
  ghcrMachineArchitectureMatches,
  loadIntoVmSquad,
  resolveVmSquad,
  vmTargetForBox,
} from './vm-daemon'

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

type RuntimeGhcrDependencies = Pick<GhcrPullDependencies, 'resolveGrant' | 'readPat' | 'fetchRegistry'> & {
  runtime: () => 'vm' | undefined
  ssh: SshRunner
}

export function createRuntimeGhcrPull(deps: RuntimeGhcrDependencies) {
  return createGhcrPull({
    hasUsePermission: (identity, squadId) => hasPermission(identity, 'integrations:use', squadId),
    resolveGrant: deps.resolveGrant,
    async resolveTarget(squadId) {
      let machine = undefined as Machine | undefined
      const target = await resolveVmSquad(deps.runtime(), squadId, async (sandboxId) => {
        const box = await getMachineBox(sandboxId)
        // A removal commits a non-ready marker before touching the host.
        machine = box?.status === 'ready' ? await trustedReadyMachine(box.machineId, db) : undefined
        return machine ? box : null
      })
      const architecture = ghcrArchitectureForMachine(machine?.capabilities?.arch)
      return target && architecture ? { ...target, architecture } : target
    },
    readPat: deps.readPat,
    fetchRegistry: deps.fetchRegistry,
    async load(target, image, signal, stillAuthorized) {
      const { sshTimeoutMs } = ghcrImportBudget(image.archiveBytes)
      return withDedicatedDbTransaction(async (tx) => {
        // Keep the box assigned here through the bounded SSH call without holding
        // a row lock that would block activity, listening stamps or turn pickup.
        signal.throwIfAborted()
        if (!(await tryLockSquadBoxPlacement(tx, target.sandboxId, 'exclusive')))
          throw new Error('Squad placement is busy')
        const box = await getMachineBox(target.sandboxId, tx)
        const current = vmTargetForBox(target.sandboxId, box)
        if (!current || current.machineId !== target.machineId || current.unixUser !== target.unixUser)
          throw new Error('Squad Docker target changed')
        const machine = await trustedReadyMachine(target.machineId, tx)
        if (!machine) throw new Error('Squad machine is not ready')
        if (machine.capabilities.arch && !ghcrMachineArchitectureMatches(image.architecture, machine.capabilities.arch))
          throw new Error('Squad machine architecture does not match the verified image')
        // The lock must not time out while the bounded SSH call is still active.
        await tx.execute(
          sql`SELECT set_config('idle_in_transaction_session_timeout', ${String(sshTimeoutMs + 15_000)}, true)`
        )
        if (!(await stillAuthorized())) return false
        signal.throwIfAborted()
        await loadIntoVmSquad(current, image, (command, path) =>
          deps.ssh.run(machine, command, {
            stdinStream: Bun.file(path).stream(),
            timeoutMs: sshTimeoutMs,
          })
        )
        return true
      })
    },
  })
}

export const pullGhcrImage = createRuntimeGhcrPull({
  runtime: () => (isVmRuntime() ? 'vm' : undefined),
  resolveGrant: resolveGhcrGrant,
  readPat: readGhcrPat,
  fetchRegistry: fetchGhcr,
  ssh: defaultSshRunner,
})
