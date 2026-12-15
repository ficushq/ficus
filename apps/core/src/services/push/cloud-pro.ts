import { z } from 'zod'
import { relayRoutingSchema, pushAlertText, type RelayRouting } from '@ficus/shared/push-relay'
import { sanitizeRelayRouting, type RelayReceiver } from './routing'
import { platformRequest } from '../platform/instance-client'
import { isPlatformManaged } from '../secrets/managed'
import { sendApnsDismiss, sendApnsNotification, type ApnsEnvironment } from './apns'
import { randomUUID } from 'node:crypto'
import { relayDismissSendSchema } from '@ficus/shared/push-dismiss'

const activationChallengeSchema = z.object({
  operationDigest: z.string().regex(/^[a-f0-9]{64}$/),
  id: z.uuid(),
  instanceId: z.uuid(),
  origin: z.url(),
  nonce: z.string().min(32).max(128),
  expiresAt: z.iso.datetime(),
})
const configSchema = z.union([
  z.object({ enabled: z.literal(false) }),
  z.object({
    enabled: z.literal(true),
    instanceId: z.uuid(),
    delivery: z.literal('direct'),
    liveActivities: z.boolean().optional(),
  }),
])
export async function managedCloudProConfig(request = platformRequest) {
  if (!isPlatformManaged()) return { enabled: false as const }
  const config = await request({
    path: '/api/cloud-mobile-pro/config',
    body: {},
    schema: configSchema,
    timeoutMs: 20000,
  })
  return config.enabled
    ? {
        ...config,
        liveActivities: config.liveActivities === true && process.env.FICUS_LIVE_ACTIVITY_RELAY_ENABLED === 'true',
      }
    : config
}
export async function enrollManagedCloudPro(input: { publicKey: string; label: string }) {
  if (!isPlatformManaged()) throw new Error('Managed Cloud coverage unavailable')
  return platformRequest({
    path: '/api/cloud-mobile-pro/enroll',
    body: input,
    schema: activationChallengeSchema,
    timeoutMs: 20000,
  })
}
const notificationSchema = relayRoutingSchema.extend({ type: z.literal('open'), origin: z.url() })
const admissionSchema = z.object({
  accepted: z.boolean(),
  suppressed: z.boolean().optional(),
  duplicate: z.boolean().optional(),
  reason: z.string().optional(),
  notification: notificationSchema.optional(),
})
const dismissAdmissionSchema = z.object({ accepted: z.boolean(), reason: z.string().optional() })

/**
 * Silent dismiss through managed Cloud, on the same endpoints as an alert with the dismiss kind.
 * Android: Cloud sends it over FCM. iOS: Cloud admits it and this server sends the background push
 * itself, as it does for alerts. A Cloud that predates the dismiss kind rejects the request; any
 * failure resolves to `{ ok: false }` and never throws, retries or prunes the device.
 *
 * `origin` (this server's web origin) goes only into the iOS push this server sends: Cloud's
 * request schema takes no caller-chosen origin, and on Android Cloud adds the origin it stored.
 */
export async function sendManagedCloudDismiss(
  input: {
    bindingToken: string
    deviceToken: string
    environment: ApnsEnvironment
    platform?: 'ios' | 'android'
    keys: string[]
    origin?: string
  },
  deps = { request: platformRequest, send: sendApnsDismiss }
): Promise<{ ok: boolean; reason?: string }> {
  const body = relayDismissSendSchema.safeParse({
    version: 1,
    kind: 'dismiss',
    bindingToken: input.bindingToken,
    eventId: randomUUID(),
    keys: input.keys,
  })
  if (!body.success) return { ok: false, reason: 'invalid_request' }
  try {
    const admitted = await deps.request({
      path:
        input.platform === 'android'
          ? '/api/cloud-mobile-pro/notifications/send'
          : '/api/cloud-mobile-pro/notifications/admit',
      body: body.data,
      schema: dismissAdmissionSchema,
    })
    if (!admitted.accepted) return { ok: false, reason: admitted.reason ?? 'unsupported' }
    if (input.platform === 'android') return { ok: true }
    const sent = await deps.send(input.deviceToken, body.data.keys, input.environment, input.origin)
    return sent.ok ? { ok: true } : { ok: false, reason: sent.reason }
  } catch {
    return { ok: false, reason: 'unsupported' }
  }
}

/** New policy-bound Cloud devices keep direct APNs transport. Denial never falls back to an unfiltered send. */
export async function sendManagedCloudAlert(
  input: {
    bindingToken: string
    deviceToken: string
    environment: ApnsEnvironment
    platform?: 'ios' | 'android'
    routing: RelayRouting
    /** Schema the managed relay validates with; defaults to the legacy shape. */
    receiver?: RelayReceiver
  },
  deps = { request: platformRequest, send: sendApnsNotification }
) {
  const admitted = await deps.request({
    path:
      input.platform === 'android'
        ? '/api/cloud-mobile-pro/notifications/send'
        : '/api/cloud-mobile-pro/notifications/admit',
    body: {
      version: 1,
      bindingToken: input.bindingToken,
      eventId: randomUUID(),
      // Field by field, like the relay path: one rejected field must not drop the whole alert.
      routing: sanitizeRelayRouting(input.routing, input.receiver),
    },
    schema: admissionSchema,
  })
  if (input.platform === 'android')
    return {
      ok: admitted.accepted,
      status: admitted.reason === 'device_unregistered' ? 410 : 0,
      reason: admitted.reason,
    }
  if (!admitted.accepted || !admitted.notification) return { ok: admitted.accepted, status: 0, reason: admitted.reason }
  const data = admitted.notification
  const alert = pushAlertText(data)
  return deps.send(
    input.deviceToken,
    {
      ...alert,
      ...(data.preview?.subtitle ? { subtitle: data.preview.subtitle } : {}),
      ...(data.threadKey ? { threadId: data.threadKey } : {}),
      ...(data.collapseKey ? { collapseId: data.collapseKey } : {}),
      ...(data.interruptionLevel ? { interruptionLevel: data.interruptionLevel } : {}),
      data: { ...data, workStreamId: data.workStreamNumber ? String(data.workStreamNumber) : data.workStreamId },
    },
    input.environment
  )
}
