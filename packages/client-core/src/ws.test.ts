import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import { createWsClient } from './ws'

class FakeWebSocket {
  static OPEN = 1
  static instances: FakeWebSocket[] = []
  readyState = 1
  onclose: ((event: { code: number; reason: string }) => void) | null = null
  constructor() {
    FakeWebSocket.instances.push(this)
  }
  send() {}
  close() {}
}

describe('createWsClient', () => {
  const realWebSocket = globalThis.WebSocket
  beforeEach(() => {
    FakeWebSocket.instances = []
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket
    jest.useFakeTimers()
  })
  afterEach(() => {
    jest.useRealTimers()
    globalThis.WebSocket = realWebSocket
  })

  test('reconnects after a drop or a restart, but not once the server ended the access', () => {
    const closes: Array<{ code: number; reason: string }> = []
    const client = createWsClient({ url: 'ws://x', onMessage: () => {}, onClose: (info) => closes.push(info) })
    const drop = (code: number, reason = '') => {
      FakeWebSocket.instances.at(-1)!.onclose!({ code, reason })
      jest.advanceTimersByTime(60_000)
    }
    drop(1006)
    expect(FakeWebSocket.instances).toHaveLength(2)
    drop(1012)
    expect(FakeWebSocket.instances).toHaveLength(3)
    drop(4401, 'Your session ended. Sign in again.')
    expect(FakeWebSocket.instances).toHaveLength(3)
    expect(closes.at(-1)).toEqual({ code: 4401, reason: 'Your session ended. Sign in again.' })
    client.close()
  })
})
