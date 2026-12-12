import { describe, expect, test } from 'bun:test'
import { RuntimeReadiness } from '../../lib/infra/readiness'
import { confirmSourceActivationIfReady } from './source-activation-readiness'

const operationId = 'de48b5d3-f5af-4fc9-a6b5-803ac2d4b8b5'

function listen(readiness: RuntimeReadiness) {
  return Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname !== '/ready') return new Response(null, { status: 404 })
      return readiness.response()
    },
  })
}

describe('source activation readiness', () => {
  test('requires the real API-ready state and the replacement worker readiness identity', async () => {
    const legacy = new RuntimeReadiness('worker', undefined)
    const replacement = new RuntimeReadiness('worker', operationId)
    const old = listen(legacy)
    const current = listen(replacement)
    legacy.markReady()
    let apiReady = true
    const transitions: string[] = []
    const verify = (workerUrl: string) =>
      confirmSourceActivationIfReady({
        operationId,
        workerUrl,
        apiIsReady: () => apiReady,
        activate: async () => {
          transitions.push(operationId)
        },
      })
    try {
      expect(await verify(old.url.origin)).toBe(false)
      expect(await verify(current.url.origin)).toBe(false)
      replacement.markReady()
      apiReady = false
      expect(await verify(current.url.origin)).toBe(false)
      expect(transitions).toEqual([])
      apiReady = true
      expect(await verify(current.url.origin)).toBe(true)
      expect(transitions).toEqual([operationId])
    } finally {
      await Promise.all([old.stop(true), current.stop(true)])
    }
  })

  test('will not confirm after shutdown, against the wrong service, or by probing a nonlocal endpoint', async () => {
    const wrong = new RuntimeReadiness('api', operationId)
    wrong.markReady()
    const server = listen(wrong)
    let activations = 0
    const activate = async () => {
      activations++
    }
    const ready = () => true
    try {
      expect(
        await confirmSourceActivationIfReady({
          operationId,
          workerUrl: server.url.origin,
          apiIsReady: ready,
          activate,
        })
      ).toBe(false)
      const controller = new AbortController()
      controller.abort()
      expect(
        await confirmSourceActivationIfReady({
          operationId,
          workerUrl: server.url.origin,
          apiIsReady: ready,
          activate,
          signal: controller.signal,
        })
      ).toBe(false)
      expect(
        await confirmSourceActivationIfReady({
          operationId,
          workerUrl: 'https://not-local.example',
          apiIsReady: ready,
          activate,
        })
      ).toBe(false)
      expect(activations).toBe(0)
    } finally {
      await server.stop(true)
    }
  })
})
