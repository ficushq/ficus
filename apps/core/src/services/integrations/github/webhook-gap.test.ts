import { describe, expect, test } from 'bun:test'
import { GitHubWebhookGap, type GitHubWebhookGapStore } from './webhook-gap'

const start = Date.parse('2026-12-25T00:00:00Z')
const at = (minutes: number) => new Date(start + minutes * 60_000)

function fixture(mark: Date | null) {
  const clock = { now: at(0) }
  const store: GitHubWebhookGapStore & { mark: Date | null; down: boolean } = {
    mark,
    down: false,
    async load() {
      if (store.down) throw new Error('database unavailable')
      return store.mark
    },
    async save(value: Date) {
      if (store.down) throw new Error('database unavailable')
      store.mark = value
    },
  }
  return { clock, store, gap: () => new GitHubWebhookGap(store, () => clock.now) }
}

describe('GitHubWebhookGap', () => {
  test('a restart reads back everything since the last healthy moment, with a margin', async () => {
    const { store, gap } = fixture(at(-3))
    const restarted = gap()
    expect(await restarted.current()).toMatchObject({ since: at(-8).toISOString() })
    // The mark stays behind until the gap is read back, so a second restart starts from the same place.
    await restarted.tick()
    expect(store.mark).toEqual(at(-3))
    expect(await gap().current()).toMatchObject({ since: at(-8).toISOString() })
  })

  test('nothing to read back on an instance that never received a webhook', async () => {
    const { store, gap } = fixture(null)
    const first = gap()
    expect(await first.current()).toBeNull()
    await first.tick()
    expect(store.mark).toEqual(at(0))
  })

  test('closes once every resource was read, and moves the mark again', async () => {
    const { clock, store, gap } = fixture(at(-3))
    const current = gap()
    const { round } = (await current.current())!
    current.settle(round, 2)
    current.markDone('a', round)
    expect(current.isDone('a')).toBe(true)
    expect(current.isDone('b')).toBe(false)
    expect(await current.current()).not.toBeNull()
    current.settle(round, 0)
    expect(await current.current()).toBeNull()
    clock.now = at(1)
    await current.tick()
    expect(store.mark).toEqual(at(1))
  })

  test('a lost delivery opens a gap, and one lost while reading back makes earlier reads insufficient', async () => {
    const { clock, gap } = fixture(null)
    const current = gap()
    await current.tick()
    clock.now = at(2)
    current.reportLostDelivery()
    const first = (await current.current())!
    expect(first.since).toBe(at(-5).toISOString())
    current.markDone('a', first.round)
    current.reportLostDelivery()
    const second = (await current.current())!
    expect(second.since).toBe(first.since)
    expect(current.isDone('a')).toBe(false)
    // A poll that was listed before the second loss finishes after it.
    current.markDone('a', first.round)
    current.settle(first.round, 0)
    expect(current.isDone('a')).toBe(false)
    expect(await current.current()).not.toBeNull()
  })

  test('an outage without a single request is noticed because the mark could not move', async () => {
    const { clock, store, gap } = fixture(null)
    const current = gap()
    await current.tick()
    store.down = true
    for (clock.now = at(1); clock.now < at(6); clock.now = new Date(clock.now.getTime() + 60_000))
      await expect(current.tick()).rejects.toThrow('database unavailable')
    // Noticed even while the database is still away, and still open once it is back.
    clock.now = at(6)
    await current.tick()
    store.down = false
    await current.tick()
    expect(await current.current()).toMatchObject({ since: at(-5).toISOString() })
  })

  test('a failed first read of the mark is tried again', async () => {
    const { store, gap } = fixture(at(-3))
    const current = gap()
    store.down = true
    current.reportLostDelivery()
    await expect(current.current()).rejects.toThrow('database unavailable')
    store.down = false
    expect(await current.current()).toMatchObject({ since: at(-8).toISOString() })
  })

  test('a host suspended while reading back starts over', async () => {
    const { clock, gap } = fixture(at(-3))
    const current = gap()
    await current.tick()
    const { round } = (await current.current())!
    current.markDone('a', round)
    clock.now = at(60)
    await current.tick()
    expect(current.isDone('a')).toBe(false)
    current.settle(round, 0)
    expect(await current.current()).toMatchObject({ since: at(-8).toISOString() })
  })

  test('is bounded: at most seven days back, and it does not stay open for ever', async () => {
    const { clock, store, gap } = fixture(at(-60 * 24 * 30))
    const current = gap()
    expect(await current.current()).toMatchObject({ since: at(-60 * 24 * 7).toISOString() })
    clock.now = at(181)
    await current.tick()
    expect(await current.current()).toBeNull()
    expect(store.mark).toEqual(at(181))
  })
})
