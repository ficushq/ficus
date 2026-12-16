import { afterEach, expect, test } from 'bun:test'
import {
  sendManagedCloudAlert,
  sendManagedCloudDismiss,
  managedCloudProConfig,
  enrollManagedCloudPro,
} from './cloud-pro'
import { z } from 'zod'
const oldManaged = process.env.FICUS_MANAGED
const oldActivities = process.env.FICUS_LIVE_ACTIVITY_RELAY_ENABLED
afterEach(() => {
  if (oldActivities === undefined) delete process.env.FICUS_LIVE_ACTIVITY_RELAY_ENABLED
  else process.env.FICUS_LIVE_ACTIVITY_RELAY_ENABLED = oldActivities
  if (oldManaged === undefined) delete process.env.FICUS_MANAGED
  else process.env.FICUS_MANAGED = oldManaged
})
const input = {
  bindingToken: 'fixture',
  deviceToken: 'a'.repeat(64),
  environment: 'sandbox' as const,
  routing: { eventType: 'message' as const, preview: { title: 'Sensitive', body: 'Text' } },
}
function fixture(result: unknown) {
  const calls: unknown[][] = [],
    requests: unknown[] = []
  return {
    calls,
    requests,
    deps: {
      request: async <T>(request: { path: string; body: unknown; schema: z.ZodType<T> }): Promise<T> => {
        requests.push(request.body)
        return request.schema.parse(result)
      },
      send: async (...args: Parameters<typeof import('./apns').sendApnsNotification>) => {
        calls.push(args)
        return { ok: true, status: 200 }
      },
    },
  }
}
test('self-hosted servers do not discover or enroll managed Cloud coverage', async () => {
  delete process.env.FICUS_MANAGED
  expect(await managedCloudProConfig()).toEqual({ enabled: false })
  await expect(enrollManagedCloudPro({ publicKey: 'a'.repeat(64), label: 'Phone' })).rejects.toThrow('unavailable')
})
test('direct Cloud delivery uses only Platform-sanitized notification content and local APNs destination', async () => {
  const f = fixture({
    accepted: true,
    notification: { type: 'open', origin: 'https://cloud.ficus.sh', eventType: 'message', workStreamNumber: 5 },
  })
  expect(await sendManagedCloudAlert(input, f.deps)).toEqual({ ok: true, status: 200 })
  expect(f.calls).toHaveLength(1)
  expect(f.calls[0][0]).toBe(input.deviceToken)
  expect(f.calls[0][2]).toBe('sandbox')
  expect(JSON.stringify(f.calls)).not.toContain('Sensitive')
  expect(f.calls[0][1]).toMatchObject({ data: { origin: 'https://cloud.ficus.sh', workStreamId: '5' } })
  expect(f.requests[0]).toMatchObject({ version: 1, bindingToken: input.bindingToken, routing: input.routing })
})
test('denied, suppressed, duplicate or malformed admissions never fall back to direct push', async () => {
  for (const result of [
    { accepted: false, reason: 'pro_required' },
    { accepted: true, suppressed: true },
    { accepted: true, duplicate: true },
  ]) {
    const f = fixture(result)
    await sendManagedCloudAlert(input, f.deps)
    expect(f.calls).toHaveLength(0)
  }
  const f = fixture({ accepted: true, notification: { type: 'open', origin: 'invalid' } })
  await expect(sendManagedCloudAlert(input, f.deps)).rejects.toThrow()
  expect(f.calls).toHaveLength(0)
  await expect(
    sendManagedCloudAlert(input, {
      ...f.deps,
      request: async () => {
        throw new Error('unavailable')
      },
    })
  ).rejects.toThrow('unavailable')
  expect(f.calls).toHaveLength(0)
})
test('approved previews preserve subtitle, urgency and grouping', async () => {
  const notification = {
    type: 'open',
    origin: 'https://cloud.ficus.sh',
    eventType: 'message',
    preview: { title: 'Allowed title', body: 'Allowed body', subtitle: 'Growth' },
    threadKey: 'squad:growth',
    collapseKey: 'work:5',
    interruptionLevel: 'passive',
  }
  const f = fixture({ accepted: true, notification })
  await sendManagedCloudAlert(input, f.deps)
  expect(f.calls[0][1]).toMatchObject({
    title: 'Allowed title',
    body: 'Allowed body',
    subtitle: 'Growth',
    threadId: 'squad:growth',
    collapseId: 'work:5',
    interruptionLevel: 'passive',
  })
})

test('managed discovery advertises aggregate activity transport only with both capability gates', async () => {
  process.env.FICUS_MANAGED = '1'
  const instanceId = crypto.randomUUID()
  for (const enabled of [false, true]) {
    for (const local of [false, true]) {
      process.env.FICUS_LIVE_ACTIVITY_RELAY_ENABLED = String(local)
      const config = await managedCloudProConfig(async <T>(request: { schema: z.ZodType<T> }) =>
        request.schema.parse({ enabled: true, instanceId, delivery: 'direct', liveActivities: enabled })
      )
      expect(config).toEqual({ enabled: true, instanceId, delivery: 'direct', liveActivities: enabled && local })
    }
  }
})

test('Android Cloud push uses authenticated relay delivery and never direct APNs', async () => {
  let path = ''
  const result = await sendManagedCloudAlert(
    { ...input, platform: 'android' },
    {
      request: async <T>(value: { path: string; schema: z.ZodType<T> }) => {
        path = value.path
        return value.schema.parse({ accepted: true })
      },
      send: async () => {
        throw new Error('FCM token must not reach APNs')
      },
    }
  )
  expect(path).toBe('/api/cloud-mobile-pro/notifications/send')
  expect(result.ok).toBe(true)
})
test('the Action Center id travels with a question alert', async () => {
  const questionId = '724713e4-4324-4336-a761-5ec650ae8b5e'
  const actionId = `agent-question:${questionId}`
  const f = fixture({
    accepted: true,
    notification: { type: 'open', origin: 'https://cloud.ficus.sh', eventType: 'question', questionId, actionId },
  })
  const result = await sendManagedCloudAlert(
    { ...input, routing: { eventType: 'question', questionId, actionId } },
    f.deps
  )
  expect(result).toEqual({ ok: true, status: 200 })
  expect(f.requests[0]).toMatchObject({ routing: { eventType: 'question', questionId, actionId } })
  expect(f.calls[0][1]).toMatchObject({ data: { questionId, actionId } })
})

test('a routing field the relay schema rejects is dropped, not fatal: the alert still goes out with the rest', async () => {
  const questionId = '724713e4-4324-4336-a761-5ec650ae8b5e'
  const f = fixture({
    accepted: true,
    notification: { type: 'open', origin: 'https://cloud.ficus.sh', eventType: 'question' },
  })
  const result = await sendManagedCloudAlert(
    {
      ...input,
      routing: { eventType: 'question', questionId, actionId: 'agent-question: approve the refund?' } as never,
    },
    f.deps
  )
  expect(result).toEqual({ ok: true, status: 200 })
  expect(f.requests[0]).toMatchObject({ routing: { eventType: 'question', questionId } })
  expect(JSON.stringify(f.requests[0])).not.toContain('refund')
  expect(f.calls).toHaveLength(1)
})

test('Android admission drops a rejected routing field the same way', async () => {
  const f = fixture({ accepted: true })
  const result = await sendManagedCloudAlert(
    {
      ...input,
      platform: 'android',
      routing: { eventType: 'blocked', waitId: 'not-a-uuid' } as never,
    },
    f.deps
  )
  expect(result).toEqual({ ok: true, status: 0, reason: undefined })
  expect(f.requests[0]).toMatchObject({ routing: { eventType: 'blocked' } })
  expect(JSON.stringify(f.requests[0])).not.toContain('not-a-uuid')
})

test('managed admission keeps the legacy routing shape unless the receiver is explicitly updated', async () => {
  const destination = {
    destination: 'assistant' as const,
    destinationVersion: 1 as const,
    assistantConversationId: '507a9ac0-164e-4f49-9441-e57522bdc52b',
    assistantTaskId: '6f3b8a1e-1c2d-4e5f-8a9b-0c1d2e3f4a5b',
  }
  const routing = { eventType: 'message' as const, messageId: '0f8fad5b-d9cb-469f-a165-70867728950e', ...destination }
  for (const platform of ['ios', 'android'] as const) {
    const f = fixture({ accepted: true, notification: { type: 'open', origin: 'https://cloud.ficus.sh' } })
    await sendManagedCloudAlert({ ...input, platform, routing }, f.deps)
    await sendManagedCloudAlert({ ...input, platform, routing, receiver: 'assistant-destination-v1' }, f.deps)
    const [legacy, updated] = f.requests as Array<{ routing: Record<string, unknown> }>
    expect(legacy.routing).toEqual({ eventType: 'message', messageId: routing.messageId })
    expect(updated.routing).toEqual(routing)
  }
})

function dismissFixture(admission: unknown | Error) {
  const requests: { path: string; body: unknown }[] = []
  const sends: unknown[][] = []
  return {
    requests,
    sends,
    deps: {
      request: async <T>(request: { path: string; body: unknown; schema: z.ZodType<T> }): Promise<T> => {
        requests.push({ path: request.path, body: request.body })
        if (admission instanceof Error) throw admission
        return request.schema.parse(admission)
      },
      send: async (...args: Parameters<typeof import('./apns').sendApnsDismiss>) => {
        sends.push(args)
        return { ok: true, status: 200 }
      },
    },
  }
}
const dismissInput = {
  bindingToken: `ficus_prd_${'b'.repeat(43)}`,
  deviceToken: 'a'.repeat(64),
  environment: 'sandbox' as const,
  keys: ['inbox:one', 'ws:two'],
}

test('managed iOS dismiss is admitted by Cloud, then sent here as a background push', async () => {
  const f = dismissFixture({ accepted: true })
  expect(await sendManagedCloudDismiss({ ...dismissInput, platform: 'ios' }, f.deps)).toEqual({ ok: true })
  expect(f.requests[0]!.path).toBe('/api/cloud-mobile-pro/notifications/admit')
  expect(f.requests[0]!.body).toMatchObject({ version: 1, kind: 'dismiss', keys: dismissInput.keys })
  expect(f.sends).toEqual([['a'.repeat(64), dismissInput.keys, 'sandbox', undefined]])
})

test('managed iOS dismiss puts this server origin in the push it sends, never in the Cloud request', async () => {
  const f = dismissFixture({ accepted: true })
  const origin = 'https://ficus.example.com'
  expect(await sendManagedCloudDismiss({ ...dismissInput, platform: 'ios', origin }, f.deps)).toEqual({ ok: true })
  expect(f.requests[0]!.body).not.toHaveProperty('origin')
  expect(f.sends).toEqual([['a'.repeat(64), dismissInput.keys, 'sandbox', origin]])
  // Android: Cloud builds the push and adds the origin it stored for this instance.
  const android = dismissFixture({ accepted: true })
  await sendManagedCloudDismiss({ ...dismissInput, platform: 'android', origin }, android.deps)
  expect(android.requests[0]!.body).not.toHaveProperty('origin')
})

test('managed Android dismiss is sent by Cloud over FCM', async () => {
  const f = dismissFixture({ accepted: true })
  expect(await sendManagedCloudDismiss({ ...dismissInput, platform: 'android' }, f.deps)).toEqual({ ok: true })
  expect(f.requests[0]!.path).toBe('/api/cloud-mobile-pro/notifications/send')
  expect(f.sends).toEqual([])
})

test('a Cloud that rejects or predates the dismiss kind is a quiet no-op', async () => {
  const denied = dismissFixture({ accepted: false })
  expect(await sendManagedCloudDismiss(dismissInput, denied.deps)).toEqual({ ok: false, reason: 'unsupported' })
  expect(denied.sends).toEqual([])
  const old = dismissFixture(new Error('invalid_request'))
  expect(await sendManagedCloudDismiss(dismissInput, old.deps)).toEqual({ ok: false, reason: 'unsupported' })
  expect(old.sends).toEqual([])
})
