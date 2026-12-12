import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { recordManagedSourceActivation } from './source-activation-owner'
import { reopenManagedSourceContract, verifyInitialSourceContractCli } from './source-contract-protocol'
import { prepareManagedSourceRoles } from './source-managed-roles'
import { inspectMarkedSourceBuild, stageRegisteredSourceCandidate } from './source-release-receipt'

/**
 * The managed-source first activation, called by an authorized setup or
 * update entry point. Do not use this for post-contract adoption. The native
 * serving pair consumes the verified reopened phase but separately confirms
 * active only after both processes are ready for the same operation.
 */
export async function activateManagedSourceCandidate(input: Parameters<typeof recordManagedSourceActivation>[0]) {
  const activation = await recordManagedSourceActivation(input)
  const { owner, stage } = activation
  await verifyInitialSourceContractCli({
    stage,
    label: owner.label,
    operationId: owner.operationId,
    commit: owner.commit,
    digest: owner.digest,
    database: { name: owner.target.database, oid: owner.target.oid },
  })
  const { input: contract, admission } = await prepareManagedSourceRoles(activation)
  await reopenManagedSourceContract(contract, admission)
  // Leave the operation, stage and private runtime credential intact through
  // service restart. The controller does not publish credentials to .env.
  return {
    recordPath: activation.recordPath,
    operationId: owner.operationId,
    commit: owner.commit,
    digest: owner.digest,
    database: { name: owner.target.database, oid: owner.target.oid },
  }
}

type ReopenedActivation = Awaited<ReturnType<typeof activateManagedSourceCandidate>>

async function waitForManagedSourceActive(pin: ReopenedActivation) {
  const deadline = Date.now() + 125_000
  while (Date.now() < deadline) {
    const file = await open(pin.recordPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    let record: {
      schemaVersion?: number
      contract?: string
      phase?: string
      operationId?: string
      artifact?: { sha?: string; digest?: string }
      database?: { name?: string; oid?: number }
    } | null
    try {
      const mode = await file.stat()
      if (
        !mode.isFile() ||
        mode.uid !== process.getuid?.() ||
        (mode.mode & 0o077) !== 0 ||
        mode.nlink !== 1 ||
        mode.size > 16_384
      )
        throw new Error('The managed source activation phase is not protected')
      record = JSON.parse(await file.readFile('utf8'))
    } finally {
      await file.close()
    }
    if (
      record?.schemaVersion !== 1 ||
      record.contract !== 'work-stream-assignees-v1' ||
      record.operationId !== pin.operationId ||
      record.artifact?.sha !== pin.commit ||
      record.artifact?.digest !== pin.digest ||
      record.database?.name !== pin.database.name ||
      record.database?.oid !== pin.database.oid
    )
      throw new Error('The managed source activation changed before startup verification')
    if (record.phase === 'active') return
    if (record.phase !== 'reopened') throw new Error('The managed source activation is not ready to serve')
    await Bun.sleep(250)
  }
  throw new Error('The guarded source API and worker did not confirm readiness — see `ficus server logs`')
}

/** The ordinary checkout installer runs independently of both supervised services. */
export const guardedManagedSourceSetup = {
  inspect: inspectMarkedSourceBuild,
  async activate(input: { root: string; commit: string; statePath: string }) {
    const home = await realpath(userInfo().homedir)
    if (resolve(input.statePath) !== join(home, '.ficus/cli/local-server.json'))
      throw new Error('Guarded source setup requires the canonical local server registration')
    const operationId = randomUUID()
    if (!(await stageRegisteredSourceCandidate({ root: input.root, home, operationId, commit: input.commit })))
      throw new Error('The guarded source candidate changed during setup')
    const pin = await activateManagedSourceCandidate({ root: input.root, home, operationId })
    return () => waitForManagedSourceActive(pin)
  },
}
