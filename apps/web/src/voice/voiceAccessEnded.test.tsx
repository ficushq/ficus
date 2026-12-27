import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { acquireDomHarness } from '../test/domHarness'
import type { RealtimeSessionConfig } from './realtimeTransport'
import { useRealtimeVoiceAssistant, type UseRealtimeVoiceAssistantReturn } from './useRealtimeVoiceAssistant'

/** The real hook and transport over a fake peer connection: a call that Core hangs up, then what it answers. */

const config: RealtimeSessionConfig = {
  model: 'test',
  instructions: '',
  tools: [],
  output_modalities: ['text'],
  tool_choice: 'auto',
  audio: { input: { turn_detection: null } },
}

// The DOM harness installs its own Event; these fakes are native event targets.
const NativeEvent = Event

class FakeDataChannel extends EventTarget {
  readyState = 'open'
  send() {}
  close() {
    this.readyState = 'closed'
  }
}

class FakePeerConnection extends EventTarget {
  static channels: FakeDataChannel[] = []
  connectionState = 'connected'
  localDescription = { sdp: 'v=0' }
  createDataChannel() {
    const channel = new FakeDataChannel()
    FakePeerConnection.channels.push(channel)
    return channel
  }
  addTransceiver() {
    return { sender: { replaceTrack: async () => {} } }
  }
  async createOffer() {
    return {}
  }
  async setLocalDescription() {}
  async setRemoteDescription() {}
  async getStats() {
    return new Map()
  }
  close() {
    this.connectionState = 'closed'
  }
}

describe('a voice call that Core hangs up', () => {
  let dom: Awaited<ReturnType<typeof acquireDomHarness>>
  const realFetch = globalThis.fetch
  const realPeerConnection = globalThis.RTCPeerConnection
  let requests = 0
  /** Reconnects the hook has scheduled; they run only when a test runs them. */
  let scheduled = new Map<number, () => void>()
  let lastTimer = 0
  const reconnectClock = {
    setTimeout: ((task: () => void) => {
      scheduled.set(++lastTimer, task)
      return lastTimer
    }) as unknown as typeof setTimeout,
    clearTimeout: ((timer: number) => void scheduled.delete(timer)) as unknown as typeof clearTimeout,
  }
  let latest!: UseRealtimeVoiceAssistantReturn<null>
  const controller = {
    id: 'access-ended-test',
    initialState: null,
    useEnvironment: () => null,
    prepareSession: async () => ({ sessionConfig: config }),
    executeTool: async () => ({ result: null, followUp: false as const }),
  }
  function Probe() {
    // No maxReconnectAttempts, as on the voice page: nothing but the answer may stop it.
    latest = useRealtimeVoiceAssistant(controller, { autoReconnect: true, reconnectClock, textOnly: true })
    return null
  }

  beforeEach(async () => {
    dom = await acquireDomHarness({ url: 'http://localhost/' })
    requests = 0
    scheduled = new Map()
    FakePeerConnection.channels = []
    globalThis.RTCPeerConnection = FakePeerConnection as unknown as typeof RTCPeerConnection
  })
  afterEach(async () => {
    globalThis.fetch = realFetch
    globalThis.RTCPeerConnection = realPeerConnection
    await dom.cleanup()
  })

  /** Lets React and the transport settle until `ready`; a condition that never comes fails by timeout. */
  async function until(ready: () => boolean) {
    while (!ready()) await dom.act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)))
  }

  /** Runs the one scheduled reconnect and waits for its answer to show. */
  async function reconnect() {
    await until(() => scheduled.size > 0)
    expect(scheduled.size).toBe(1)
    const [[timer, task]] = [...scheduled]
    scheduled.delete(timer!)
    const expected = requests + 1
    await dom.act(async () => task!())
    await until(() => requests === expected && latest.status === 'error')
  }

  /** Starts a call, hangs it up, and answers the reconnect (and any later one) with `status`. */
  async function hangUpThenAnswer(status: number) {
    globalThis.fetch = (async () => {
      requests++
      return requests === 1
        ? new Response('v=0')
        : new Response(JSON.stringify({ error: 'refused' }), {
            status,
            headers: { 'Content-Type': 'application/json' },
          })
    }) as unknown as typeof fetch
    const { root } = dom.createRoot()
    await dom.act(async () => root.render(<Probe />))
    await dom.act(async () => latest.connect())
    expect(latest.status).toBe('listening')
    const [channel] = FakePeerConnection.channels
    // connect() first clears any earlier call and ignores closes until a zero timer it set has run.
    // This one is set later, so it runs after that.
    await dom.act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)))
    await dom.act(async () => {
      channel!.close()
      channel!.dispatchEvent(new NativeEvent('close'))
    })
    await reconnect()
  }

  for (const [status, reason] of [
    [403, 'You no longer have access to voice.'],
    [401, 'Your session ended. Sign in again to use voice.'],
  ] as const)
    test(`stops after one more attempt and says why on ${status}`, async () => {
      await hangUpThenAnswer(status)
      expect(requests).toBe(2)
      expect(latest.status).toBe('error')
      expect(latest.error).toBe(reason)
      expect(latest.isReconnecting).toBe(false)
      expect(scheduled.size).toBe(0)
    })

  test('keeps trying while Core is restarting', async () => {
    await hangUpThenAnswer(503)
    await reconnect()
    await reconnect()
    expect(requests).toBe(4)
    expect(latest.isReconnecting).toBe(true)
    await until(() => scheduled.size === 1)
    await dom.act(async () => latest.disconnect())
  })
})
