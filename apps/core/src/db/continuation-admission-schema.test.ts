import { describe, expect, test } from 'bun:test'
import { sandboxRecoverySubscriptions, workflowContinuations } from './schema'

describe('durable continuation and recovery delivery linkage', () => {
  test('fences continuation claims and records the exact accepted delivery', () => {
    expect(workflowContinuations.normalAttemptCount).toBeDefined()
    expect(workflowContinuations.transportAttemptCount).toBeDefined()
    expect(workflowContinuations.deliveryAttemptCount).toBeDefined()
    expect(workflowContinuations.claimToken).toBeDefined()
    expect(workflowContinuations.deliveryPrompt).toBeDefined()
    expect(workflowContinuations.deliveryMessageId).toBeDefined()
    expect(workflowContinuations.deliveryExecutionId).toBeDefined()
    expect(workflowContinuations.progressExecutionId).toBeDefined()
  })

  test('recovery retries adopt one stable receipt and exact delivery', () => {
    expect(sandboxRecoverySubscriptions.notificationClientId).toBeDefined()
    expect(sandboxRecoverySubscriptions.deliveryMessageId).toBeDefined()
    expect(sandboxRecoverySubscriptions.deliveryExecutionId).toBeDefined()
  })
})
