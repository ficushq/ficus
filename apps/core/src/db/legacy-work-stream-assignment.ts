import { createHash } from 'node:crypto'
import {
  createBlankWorkflow,
  workflowCompletionSchema,
  workflowDefinitionSchema,
  type LegacyWorkflowAssignment,
  type WorkflowDefinition,
} from '@ficus/shared'

export const LEGACY_ASSIGNMENT_IMPORT_ACTOR = 'system:legacy-assignment-import'

export function legacyAssignmentOwnerWaitRef(workStreamId: string): string {
  const hash = createHash('sha256').update(`legacy-assignment-review:${workStreamId}`).digest('hex')
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`
}

interface LegacyAssignmentReceipt {
  id: string
  recipientId: string
  recipientType: string
  senderType: string
  subject: string | null
  createdAt: string
  readAt: string | null
  deliveredAt: string | null
  metadata: Record<string, unknown> | null
  idempotencyKey: string | null
  arrival: { workStreamId: string; recipientAgentId: string | null; kind: string; origin: string } | null
}

export interface LegacyAssignmentFacts {
  stream: {
    id: string
    squadId: string
    status: string
    assigneeAgentId: string | null
    createdAt: string
    updatedAt: string
    lastAdmittedAt: string | null
    completionMode: unknown
  }
  actor: { id: string; squadId: string | null; agentTypeId: string; available: boolean } | null
  existingFlow: 'absent' | 'prepared' | 'active'
  cycle: { generation: number; assigneeAgentId: string | null; cycleStartedAt: string } | null
  receipts: readonly LegacyAssignmentReceipt[]
  /** Only ids linked through a server inbox acceptance, not copied execution metadata. */
  acceptedReceiptIds: readonly string[]
  hasReviewWait: boolean
}

type ImportPlan =
  | { disposition: 'preserve' }
  | {
      disposition: 'owner-hold'
      reason: 'prepared-flow' | 'unavailable-worker' | 'unassigned' | 'legacy-review' | 'unknown-completion'
    }
  | { disposition: 'borrow'; assignment: LegacyWorkflowAssignment; definition: WorkflowDefinition }

/** Same receipt key as the legacy lifecycle writer. A claimed event name alone is never a receipt. */
export function legacyAssignmentReceiptKey(
  receipt: Pick<LegacyAssignmentReceipt, 'recipientId' | 'subject' | 'metadata'>
): string {
  return `work-stream:${createHash('sha256')
    .update(
      JSON.stringify({
        v: 1,
        recipientId: receipt.recipientId,
        subject: receipt.subject,
        workStreamId: receipt.metadata?.workStreamId,
        squadId: receipt.metadata?.squadId ?? null,
        event: receipt.metadata?.event,
        transitionAt: receipt.metadata?.transitionAt,
        waitId: receipt.metadata?.waitId ?? null,
        actionId: receipt.metadata?.actionId ?? null,
      })
    )
    .digest('hex')}`
}

function pickAssignment(input: LegacyAssignmentFacts): LegacyWorkflowAssignment {
  const { stream, cycle, receipts } = input
  if (
    stream.status === 'queued' &&
    !stream.lastAdmittedAt &&
    !cycle &&
    !receipts.length &&
    stream.createdAt === stream.updatedAt
  )
    return { disposition: 'admit' }

  // In the first recorded cycle, a single canonical assignment arrival after
  // the persisted cutoff still belongs to the recorded actor. Subsequent
  // resets can mean reassignment (including A → B → A); never infer origins
  // from the latest inbox timestamp or work stream updatedAt alone.
  const candidate = receipts[0]
  if (
    cycle?.generation !== 1 ||
    cycle.assigneeAgentId !== stream.assigneeAgentId ||
    receipts.length !== 1 ||
    !candidate ||
    candidate.recipientType !== 'agent' ||
    candidate.senderType !== 'system' ||
    candidate.recipientId !== stream.assigneeAgentId ||
    candidate.metadata?.workStreamId !== stream.id ||
    candidate.metadata.squadId !== stream.squadId ||
    candidate.metadata.event !== 'assigned' ||
    typeof candidate.metadata.transitionAt !== 'string' ||
    !candidate.subject ||
    candidate.idempotencyKey !== legacyAssignmentReceiptKey(candidate) ||
    candidate.arrival?.workStreamId !== stream.id ||
    candidate.arrival.recipientAgentId !== candidate.recipientId ||
    candidate.arrival.kind !== 'assignment' ||
    candidate.arrival.origin !== 'system' ||
    candidate.metadata.transitionAt !== stream.updatedAt ||
    !(Date.parse(cycle.cycleStartedAt) >= Date.parse(candidate.metadata.transitionAt)) ||
    !(Date.parse(candidate.createdAt) >= Date.parse(cycle.cycleStartedAt))
  )
    return { disposition: 'owner-hold' }

  if (input.acceptedReceiptIds.includes(candidate.id)) return { disposition: 'accepted', inboxId: candidate.id }
  if (candidate.deliveredAt || candidate.readAt) return { disposition: 'owner-hold' }
  return { disposition: 'pending', inboxId: candidate.id }
}

/** Classify only legacy obligations. Terminal history and prepared workflow receipts are not execution bindings. */
export function planLegacyWorkStreamAssignment(input: LegacyAssignmentFacts): ImportPlan {
  const { stream, actor, existingFlow } = input
  if (existingFlow === 'active' || stream.status === 'done' || stream.status === 'canceled')
    return { disposition: 'preserve' }
  if (existingFlow === 'prepared') return { disposition: 'owner-hold', reason: 'prepared-flow' }
  if (!stream.assigneeAgentId) return { disposition: 'owner-hold', reason: 'unassigned' }
  if (!actor?.available || actor.id !== stream.assigneeAgentId || actor.squadId !== stream.squadId)
    return { disposition: 'owner-hold', reason: 'unavailable-worker' }
  if (input.hasReviewWait) return { disposition: 'owner-hold', reason: 'legacy-review' }
  const completion = workflowCompletionSchema.safeParse({ mode: stream.completionMode })
  if (!completion.success) return { disposition: 'owner-hold', reason: 'unknown-completion' }
  const definition = createBlankWorkflow()
  definition.name = 'Imported work stream'
  definition.participants.worker = { agentTypeId: actor.agentTypeId, session: 'reuse-within-stream' }
  definition.completion = completion.data
  return {
    disposition: 'borrow',
    assignment: pickAssignment(input),
    definition: workflowDefinitionSchema.parse(definition),
  }
}
