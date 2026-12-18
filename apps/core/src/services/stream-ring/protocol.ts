import { createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'

export const paperView = z
  .strictObject({
    session: z.uuid(),
    screen: z.enum(['home', 'stream', 'item', 'thread', 'reply']),
    streamId: z.uuid().optional(),
    waitId: z.uuid().optional(),
    item: z.string().min(1).max(256).optional(),
    // Older firmware can send a long task title. Keep a bounded, valid Unicode label.
    viewing: z
      .string()
      .transform((value) => value.slice(0, 600).replace(/[\uD800-\uDBFF]$/, ''))
      .optional(),
    armed: z.boolean().default(false),
  })
  .refine((v) => (!v.armed || (v.screen === 'item' && !!v.item)) && (!v.waitId || !!v.streamId))
export type PaperView = z.infer<typeof paperView>
export const interaction = z.object({ interaction_id: z.string().trim().min(1).max(200), text: z.string().max(16000) })
export function addressed(text: string) {
  // Only the user's explicit address counts. A model's "Sent to Ficus" is never authorization.
  return /^\s*(?:hey\s+)?ficus(?:[\s,.:;!?–—-]+)([\s\S]+)$/i.exec(text)?.[1]?.trim() || null
}
export function signed(body: Uint8Array, header: string, key: string, now = Date.now()) {
  const m = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/i.exec(header)
  if (!m || Math.abs(now / 1000 - Number(m[1])) > 300) return false
  const mac = createHmac('sha256', key)
    .update(m[1] + '.')
    .update(body)
    .digest()
  return timingSafeEqual(mac, Buffer.from(m[2], 'hex'))
}
