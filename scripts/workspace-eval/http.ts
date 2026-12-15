import { record } from './bundle'

export const securityHeaders = {
  'cache-control': 'private, no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'content-security-policy':
    "default-src 'none'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'x-frame-options': 'DENY',
  'cross-origin-resource-policy': 'same-origin',
}

export async function readJson(message: Request | Response, cap: number): Promise<unknown> {
  if (!message.body) throw new Error('Missing body')
  const reader = message.body.getReader()
  const bytes = new Uint8Array(cap)
  let length = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (length + value.byteLength > cap) throw new Error('Body limit')
      bytes.set(value, length)
      length += value.byteLength
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)))
  } finally {
    bytes.fill(0)
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

// Walk parsed data, including property names, to catch JSON-escaped key reflection as well.
export function contains(data: unknown, value: string): boolean {
  if (typeof data === 'string') return data.includes(value)
  if (Array.isArray(data)) return data.some((item) => contains(item, value))
  return record(data) && Object.entries(data).some(([key, item]) => key.includes(value) || contains(item, value))
}
