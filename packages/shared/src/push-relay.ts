import { z } from 'zod'

export const PUSH_RELAY_PROTOCOL = 1 as const
export const PUSH_RELAY_BASE_URL = 'https://ficus.sh'
export const relayInstanceTokenPattern =
  /^ficus_pri_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_[A-Za-z0-9_-]{43}$/
export const relayBindingTokenSchema = z.string().regex(/^ficus_prd_[A-Za-z0-9_-]{43}$/)
export const apnsTokenSchema = z.string().regex(/^(?:[0-9a-f]{2}){16,256}$/i)
export const fcmTokenSchema = z
  .string()
  .min(32)
  .max(4096)
  .regex(/^[A-Za-z0-9_:.-]+$/)
export type PushTransport = 'apns' | 'fcm'
function validatePushDestination(
  value: { deviceToken: string; transport?: PushTransport; environment: string },
  ctx: z.RefinementCtx
) {
  const schema = value.transport === 'fcm' ? fcmTokenSchema : apnsTokenSchema
  if (!schema.safeParse(value.deviceToken).success || (value.transport === 'fcm' && value.environment !== 'production'))
    ctx.addIssue({ code: 'custom', message: 'Invalid push destination', path: ['deviceToken'] })
}
export const relayPairingSchema = z
  .strictObject({
    instanceId: z.uuid(),
    deviceToken: z.string().max(4096),
    transport: z.enum(['apns', 'fcm']).optional(),
    environment: z.enum(['production', 'sandbox']),
  })
  .superRefine(validatePushDestination)
/**
 * Typed Assistant destination (version 1). A push for a saved Assistant task update names the
 * conversation, optionally the task, and (through the routing's own `messageId`) the update, so a
 * native client can open that thread instead of the generic inbox route `messageId` implies.
 * The IDs are hints: clients authorize and refetch after switching to the instance. These fields
 * never carry question or report text; that reaches an alert only through an allowed preview.
 */
export const ASSISTANT_PUSH_DESTINATION = 'assistant' as const
export const ASSISTANT_PUSH_DESTINATION_VERSION = 1 as const
export interface AssistantPushDestination {
  destination: typeof ASSISTANT_PUSH_DESTINATION
  destinationVersion: typeof ASSISTANT_PUSH_DESTINATION_VERSION
  assistantConversationId: string
  assistantTaskId?: string
}
export function assistantPushDestination(conversationId: string, taskId?: string | null): AssistantPushDestination {
  return {
    destination: ASSISTANT_PUSH_DESTINATION,
    destinationVersion: ASSISTANT_PUSH_DESTINATION_VERSION,
    assistantConversationId: conversationId,
    ...(taskId ? { assistantTaskId: taskId } : {}),
  }
}
/**
 * Routing keys added with the Assistant destination. A relay built before them rejects a whole
 * send that carries any of them (the schema is strict), so senders strip them for legacy receivers.
 */
export const ASSISTANT_DESTINATION_ROUTING_KEYS = [
  'destination',
  'destinationVersion',
  'assistantConversationId',
  'assistantTaskId',
] as const

// No arbitrary aps keys or caller-chosen origin/URL. Content previews are opt-in;
// otherwise only event type and a numeric work reference describe the update.
// Grouping (threadKey), replacement (collapseKey), and urgency (interruptionLevel) are
// structure rather than content, so they travel outside the preview.
export const relayRoutingSchema = z.strictObject({
  eventType: z.enum(['question', 'review', 'blocked', 'done', 'canceled', 'created', 'message', 'update']).optional(),
  workStreamNumber: z.int().positive().max(2147483647).optional(),
  preview: z
    .strictObject({ title: z.string().max(200), body: z.string().max(500), subtitle: z.string().max(80).optional() })
    .optional(),
  collapseKey: z.string().min(1).max(64).optional(),
  threadKey: z.string().min(1).max(64).optional(),
  interruptionLevel: z.enum(['passive', 'active', 'time-sensitive']).optional(),
  squadId: z.uuid().optional(),
  agentId: z.uuid().optional(),
  workStreamId: z.uuid().optional(),
  waitId: z.uuid().optional(),
  questionId: z.uuid().optional(),
  messageId: z.uuid().optional(),
  // Assistant destination (see ASSISTANT_PUSH_DESTINATION). Identifiers only.
  destination: z.enum([ASSISTANT_PUSH_DESTINATION]).optional(),
  destinationVersion: z.literal(ASSISTANT_PUSH_DESTINATION_VERSION).optional(),
  assistantConversationId: z.uuid().optional(),
  assistantTaskId: z.uuid().optional(),
  // The Action Center item's id, which is composite (`agent-question:<id>`,
  // `workstream-blocked:<workStreamId>:<waitId>`), never a bare UUID. Kept to an
  // identifier's characters so it can carry no content into the push payload.
  actionId: z
    .string()
    .min(1)
    .max(200)
    .regex(/^[A-Za-z0-9_-]+(?::[A-Za-z0-9_-]+)*$/)
    .optional(),
})
export const relaySendSchema = z.strictObject({
  version: z.literal(PUSH_RELAY_PROTOCOL),
  bindingToken: relayBindingTokenSchema,
  eventId: z.uuid(),
  routing: relayRoutingSchema,
})
export type RelayRouting = z.infer<typeof relayRoutingSchema>
export type RelaySend = z.infer<typeof relaySendSchema>

/**
 * Device-authored policy. Previews are on by default, matching the account
 * preference's default; either the device or the account can turn them off,
 * and both must allow them before preview text is delivered.
 */
export const nativeNotificationPolicySchema = z.strictObject({
  enabled: z.boolean(),
  showPreviews: z.boolean(),
  mutedSquadIds: z.array(z.uuid()).max(200),
  onlySquadIds: z.array(z.uuid()).max(200).optional(),
  eventTypes: z
    .array(z.enum(['question', 'review', 'blocked', 'done', 'canceled', 'created', 'message', 'update']))
    .max(8)
    .optional(),
  quietHours: z
    .strictObject({
      startMinute: z.int().min(0).max(1439),
      endMinute: z.int().min(0).max(1439),
      timeZone: z
        .string()
        .max(100)
        .refine((zone) => {
          try {
            new Intl.DateTimeFormat('en', { timeZone: zone })
            return true
          } catch {
            return false
          }
        }, 'Use an IANA time zone'),
    })
    .refine((hours) => hours.startMinute !== hours.endMinute, 'Quiet hours must have a duration')
    .optional(),
})
export type NativeNotificationPolicy = z.infer<typeof nativeNotificationPolicySchema>
export const defaultNativeNotificationPolicy: NativeNotificationPolicy = {
  enabled: true,
  showPreviews: true,
  mutedSquadIds: [],
}
/** Use the named zone at the event instant: repeated DST hours are both quiet. */
export function nativeNotificationDecision(
  policy: NativeNotificationPolicy,
  routing: RelayRouting,
  pro: boolean,
  at = new Date()
): { deliver: boolean; routing: RelayRouting } {
  const sanitized = { ...routing }
  if (!policy.showPreviews) delete sanitized.preview
  if (!policy.enabled || (routing.squadId && policy.mutedSquadIds.includes(routing.squadId)))
    return { deliver: false, routing: sanitized }
  if (pro) {
    if (policy.onlySquadIds && (!routing.squadId || !policy.onlySquadIds.includes(routing.squadId)))
      return { deliver: false, routing: sanitized }
    if (policy.eventTypes && !policy.eventTypes.includes(routing.eventType ?? 'update'))
      return { deliver: false, routing: sanitized }
    if (policy.quietHours) {
      const { startMinute, endMinute, timeZone } = policy.quietHours
      const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone,
        hourCycle: 'h23',
        hour: '2-digit',
        minute: '2-digit',
      }).formatToParts(at)
      const minute =
        Number(parts.find((p) => p.type === 'hour')?.value) * 60 + Number(parts.find((p) => p.type === 'minute')?.value)
      const quiet =
        startMinute < endMinute
          ? minute >= startMinute && minute < endMinute
          : minute >= startMinute || minute < endMinute
      if (quiet) return { deliver: false, routing: sanitized }
    }
  }
  return { deliver: true, routing: sanitized }
}

export const installationKeySchema = z.string().regex(/^[0-9a-f]{64}$/)
export const instanceEnrollmentSchema = z.strictObject({
  publicKey: installationKeySchema,
  label: z.string().trim().min(1).max(60),
})
export const activationActionSchema = z
  .discriminatedUnion('action', [
    z.strictObject({ action: z.literal('refresh'), activationId: z.uuid() }),
    z.strictObject({
      action: z.literal('bind'),
      activationId: z.uuid(),
      deviceToken: z.string().max(4096),
      transport: z.enum(['apns', 'fcm']).optional(),
      environment: z.enum(['sandbox', 'production']),
      bindingToken: relayBindingTokenSchema,
      notificationPolicy: nativeNotificationPolicySchema.optional(),
    }),
  ])
  .superRefine((value, ctx) => {
    if (value.action === 'bind') validatePushDestination(value, ctx)
  })
export const activationProofSchema = z.strictObject({
  challengeId: z.uuid(),
  signature: z.string().regex(/^[0-9a-f]{128}$/),
})
export type ActivationOperation = { action: 'activate'; label: string } | ActivationAction
export function activationOperationPayload(operation: ActivationOperation): string {
  return JSON.stringify(
    operation.action === 'activate'
      ? [operation.action, operation.label]
      : operation.action === 'refresh'
        ? [operation.action, operation.activationId]
        : [
            operation.action,
            operation.activationId,
            operation.deviceToken,
            operation.environment,
            operation.bindingToken,
            ...(operation.notificationPolicy ? [operation.notificationPolicy] : []),
            ...(operation.transport ? [operation.transport] : []),
          ]
  )
}
export interface ActivationChallenge {
  operationDigest: string
  id: string
  instanceId: string
  origin: string
  nonce: string
  expiresAt: string
}
export interface InstanceProLease {
  activationId: string
  instanceId: string
  origin: string
  pro: true
  expiresAt: string
}
export function activationProofMessage(challenge: ActivationChallenge): string {
  return JSON.stringify([
    'tau-instance-pro-v1',
    challenge.id,
    challenge.instanceId,
    challenge.origin,
    challenge.nonce,
    challenge.expiresAt,
  ])
}
export type ActivationAction = z.infer<typeof activationActionSchema>

/** Closed vocabulary: an instance cannot supply arbitrary text unless previews were requested. */
export function pushEventType(
  type: string = ''
): 'question' | 'review' | 'blocked' | 'done' | 'canceled' | 'created' | 'message' | 'update' {
  if (type === 'agent-question.created') return 'question'
  if (type === 'inbox.messageReceived') return 'message'
  if (type.startsWith('workStream.')) {
    const event = type.slice('workStream.'.length)
    if (event === 'review' || event === 'blocked' || event === 'done' || event === 'canceled' || event === 'created')
      return event
  }
  return 'update'
}
export function pushAlertText(input: Pick<RelayRouting, 'eventType' | 'workStreamNumber' | 'preview'>) {
  if (input.preview) return input.preview
  const work = input.workStreamNumber ? `Work #${input.workStreamNumber}` : 'Ficus'
  const text: Record<NonNullable<RelayRouting['eventType']>, string> = {
    question: 'needs your answer',
    review: 'is ready for review',
    blocked: 'is blocked',
    done: 'completed',
    canceled: 'was canceled',
    created: 'was created',
    message: 'has a new message',
    update: 'has an update',
  }
  return {
    title: input.workStreamNumber
      ? `${work} ${text[input.eventType ?? 'update']}`
      : {
          question: 'Question needs your answer',
          review: 'Work is ready for review',
          blocked: 'Work is blocked',
          done: 'Work completed',
          canceled: 'Work canceled',
          created: 'Work created',
          message: 'New inbox message',
          update: 'Ficus update',
        }[input.eventType ?? 'update'],
    body: 'Open Ficus to see details.',
  }
}
