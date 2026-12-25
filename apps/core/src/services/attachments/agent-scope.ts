import type { DbTx } from '../../db'
import { Agent } from '../../entities/Agent'
import {
  ATTACHMENTS_TOO_LARGE_CODE,
  formatImageAttachmentMegabytes,
  MAX_IMAGE_ATTACHMENTS_TOTAL_BYTES,
} from '@ficus/shared'

export class InvalidAttachmentError extends Error {
  constructor(message = 'INVALID_ATTACHMENT') {
    super(message)
    this.name = 'InvalidAttachmentError'
  }
}

/**
 * A send refused only because its images are too large together. It is raised after every image
 * passed the ownership checks, so naming the size reveals nothing about images the sender may not use.
 * It extends InvalidAttachmentError so callers that refuse any attachment failure still refuse it.
 */
export class AttachmentsTooLargeError extends InvalidAttachmentError {
  readonly code = ATTACHMENTS_TOO_LARGE_CODE
  constructor(totalBytes: number) {
    super(
      `The attachments are too large: images can be up to ${formatImageAttachmentMegabytes(MAX_IMAGE_ATTACHMENTS_TOTAL_BYTES)} per message, and these add up to ${formatImageAttachmentMegabytes(totalBytes)}. Remove some or send smaller images.`
    )
    this.name = 'AttachmentsTooLargeError'
  }
}

/**
 * The response body for a refused attachment. A size refusal says so and names the limit; every other
 * refusal stays the generic "Invalid attachment", so it never says which ownership or scope check failed.
 */
export function invalidAttachmentResponse(error: InvalidAttachmentError): { error: string; code?: string } {
  return error instanceof AttachmentsTooLargeError
    ? { error: error.message, code: error.code }
    : { error: 'Invalid attachment' }
}

export interface AttachmentScope {
  sandboxId: string
  ownerAgentIds: string[]
}

/** Inside a transaction pass it as `tx`: this reads the agent and every parent. */
export async function resolveAttachmentScope(target: Agent, tx?: DbTx): Promise<AttachmentScope> {
  try {
    const sandboxId = await target.getSandboxId(tx)
    const ownerAgentIds: string[] = []
    const seen = new Set<string>()
    let current: Agent | null = target

    while (current && !seen.has(current.id)) {
      seen.add(current.id)
      if ((await current.getSandboxId(tx)) !== sandboxId) break
      ownerAgentIds.push(current.id)
      if (!current.parentAgentId) break
      current = await Agent.find(current.parentAgentId, { tx })
      if (!current) throw new InvalidAttachmentError()
    }
    return { sandboxId, ownerAgentIds }
  } catch (error) {
    if (error instanceof InvalidAttachmentError) throw error
    throw new InvalidAttachmentError()
  }
}

export function assertAttachmentInScope(record: { agentId: string; sandboxId: string }, scope: AttachmentScope): void {
  if (record.sandboxId !== scope.sandboxId || !scope.ownerAgentIds.includes(record.agentId)) {
    throw new InvalidAttachmentError()
  }
}
