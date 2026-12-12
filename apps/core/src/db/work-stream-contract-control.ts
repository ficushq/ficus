import {
  acknowledgeContractFence,
  advanceWorkStreamContract,
  readWorkStreamContract,
  WORK_STREAM_CONTRACT_RECORD_PATH,
} from './work-stream-contract-phase'
import { assertForwardReleaseEligible, forwardContractPath, readForwardContract } from './work-stream-contract-forward'

/** No database access or implicit migration is possible from this command path. */
export async function runWorkStreamContractControl(args: string[], controller?: { recordPath: string }) {
  const recordPath = controller?.recordPath ?? WORK_STREAM_CONTRACT_RECORD_PATH
  const [directive, operationId, nonce, stage] = args
  if (
    directive === '--schema-contract-ack' &&
    (args.length !== 4 || !operationId || !nonce || (stage !== 'fenced' && stage !== 'reopened'))
  )
    throw new Error('Expected --schema-contract-ack OPERATION_ID NONCE fenced|reopened')
  if (!controller && process.getuid?.() !== 0) throw new Error('Schema contract control is root-only')
  if (directive === '--schema-contract-forward-status' && args.length === 1) {
    console.log(JSON.stringify(await readForwardContract(recordPath)))
    return
  }
  if (
    directive === '--schema-contract-forward-ack' &&
    args.length === 4 &&
    operationId &&
    nonce &&
    stage === 'fenced'
  ) {
    await readForwardContract(recordPath)
    await acknowledgeContractFence(forwardContractPath(recordPath), { operationId, nonce, phase: 'fenced' })
    return
  }
  if (directive === '--schema-contract-status' && args.length === 1) {
    console.log(JSON.stringify(await readWorkStreamContract(recordPath)))
    return
  }
  if (directive === '--schema-contract-ack' && operationId && nonce && (stage === 'fenced' || stage === 'reopened')) {
    await acknowledgeContractFence(recordPath, { operationId, nonce, phase: stage })
    return
  }
  if (directive === '--schema-contract-confirm-active' && operationId && args.length === 2) {
    const current = await readWorkStreamContract(recordPath)
    if (
      !current ||
      current.operationId !== operationId ||
      current.artifact.sha !== process.env.FICUS_EXPECTED_ARTIFACT_SHA ||
      current.artifact.digest !== process.env.FICUS_EXPECTED_ARTIFACT_DIGEST ||
      !['reopened', 'active'].includes(current.phase)
    )
      throw new Error('The serving release does not match the reopened schema contract')
    await assertForwardReleaseEligible(recordPath, current)
    if (current.phase === 'reopened') await advanceWorkStreamContract(recordPath, current, { phase: 'active' })
    return
  }
  throw new Error('Invalid schema contract control arguments')
}
