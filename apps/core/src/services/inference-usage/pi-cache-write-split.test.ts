import { expect, test } from 'bun:test'
import { normalizeContext } from '@earendil-works/pi-ai'
import { stream } from '@earendil-works/pi-ai/api/anthropic-messages'

// Pins the pi-ai patch that leaves an unreported cache-write split undefined. Unpatched, pi reports 0, and
// the ledger could not tell a provider that does not report the split from one that wrote nothing for an hour.
async function usageFor(cacheCreation: unknown) {
  const events = [
    {
      type: 'message_start',
      message: {
        id: 'msg_1',
        model: 'claude-test',
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          cache_creation_input_tokens: 100,
          ...(cacheCreation === undefined ? {} : { cache_creation: cacheCreation }),
        },
      },
    },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
    { type: 'message_stop' },
  ]
  const body = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
  using server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
  })
  const model = {
    id: 'claude-test',
    name: 'Test',
    api: 'anthropic-messages' as const,
    provider: 'anthropic',
    baseUrl: `http://127.0.0.1:${server.port}`,
    reasoning: false,
    input: ['text' as const],
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    contextWindow: 200_000,
    maxTokens: 100,
  }
  const message = await stream(model, normalizeContext({ messages: [{ role: 'user', content: 'hi', timestamp: 0 }] }), {
    apiKey: 'test',
    maxRetries: 0,
  }).result()
  expect(message.errorMessage).toBeUndefined()
  expect(message.usage.cacheWrite).toBe(100)
  return message.usage.cacheWrite1h
}

test('pi reports the one-hour cache writes, a known zero, and nothing when the provider reports no split', async () => {
  expect(await usageFor({ ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 70 })).toBe(70)
  expect(await usageFor({ ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 0 })).toBe(0)
  expect(await usageFor(undefined)).toBeUndefined()
  expect(await usageFor(null)).toBeUndefined()
})
