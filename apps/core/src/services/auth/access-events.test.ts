import { describe, expect, mock, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { listen } from '../../lib/infra/local-events'
import {
  ACCESS_CHANGED_CHANNEL,
  announceEnded,
  onLocalAccessChange,
  onPeerAccessChange,
  parsePeerAccessChange,
  type AccessChange,
} from './access-events'

describe('access events', () => {
  test('local handlers run before announcing returns, and one that throws does not stop the rest', async () => {
    const seen: AccessChange[] = []
    const offs = [
      onLocalAccessChange(() => {
        throw new Error('broken')
      }),
      onLocalAccessChange((change) => seen.push(change)),
    ]
    const id = randomUUID()
    const announced = announceEnded('session', [id])
    expect(seen).toEqual([{ kind: 'ended', subject: 'session', ids: [id] }])
    await announced
    await announceEnded('session', [])
    expect(seen).toHaveLength(1)
    for (const off of offs) off()
  })

  test('the wire carries the change to the other process, and the sender ignores its own', async () => {
    const payloads: string[] = []
    const own = mock(() => {})
    const stops = [
      await listen(ACCESS_CHANGED_CHANNEL, (payload) => payloads.push(payload)),
      await onPeerAccessChange(own),
    ]
    const id = randomUUID()
    await announceEnded('user', [id])
    expect(parsePeerAccessChange(payloads[0]!, 'another process')).toEqual({
      kind: 'ended',
      subject: 'user',
      ids: [id],
    })
    expect(own).not.toHaveBeenCalled()
    for (const stop of stops) await stop()
  })

  test('ignores payloads that are malformed or carry anything but row ids', () => {
    for (const payload of [
      'not json',
      '{}',
      JSON.stringify({ source: 'a', change: { kind: 'ended', subject: 'session', ids: ['ficus_dev_secret'] } }),
      JSON.stringify({ source: 'a', change: { kind: 'ended', subject: 'other', ids: [] } }),
    ])
      expect(parsePeerAccessChange(payload)).toBeNull()
  })
})
