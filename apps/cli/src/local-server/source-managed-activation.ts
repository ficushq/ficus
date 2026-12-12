import { recordManagedSourceActivation } from './source-activation-owner'
import { reopenManagedSourceContract, verifyInitialSourceContractCli } from './source-contract-protocol'
import { prepareManagedSourceRoles } from './source-managed-roles'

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
}
