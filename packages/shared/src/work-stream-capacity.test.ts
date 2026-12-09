import { describe, expect, test } from 'bun:test'
import {
  awaitingCapacityLine,
  workStreamArrivalKindLabel,
  workStreamCapacityLabel,
  type AgentAwaitingCapacity,
  type WorkStreamCapacity,
} from './work-stream-capacity'
import { canonicalWorkStreamSortKey } from './work-stream-order'

const capacity = (patch: Partial<WorkStreamCapacity>): WorkStreamCapacity => ({
  state: 'waiting_for_capacity',
  since: null,
  pendingCount: 0,
  started: true,
  ...patch,
})

describe('workStreamCapacityLabel', () => {
  test('a stream waiting for capacity says its place in line and how many updates wait', () => {
    expect(workStreamCapacityLabel(capacity({ position: 2, queueLength: 5, pendingCount: 3 }))).toBe(
      'Waiting for capacity (2 of 5), 3 updates waiting'
    )
    expect(workStreamCapacityLabel(capacity({ position: 1, queueLength: 1, pendingCount: 1 }))).toBe(
      'Waiting for capacity (1 of 1), 1 update waiting'
    )
    expect(workStreamCapacityLabel(capacity({}))).toBe('Waiting for capacity')
  })

  test('a stream waiting on someone keeps its wait label and is marked as holding no capacity', () => {
    expect(workStreamCapacityLabel(capacity({ state: 'waiting_on_someone' }))).toBe('Holds no capacity')
  })

  test('streams that hold capacity, and older payloads without the field, add nothing', () => {
    expect(workStreamCapacityLabel(capacity({ state: 'working' }))).toBeNull()
    expect(workStreamCapacityLabel(capacity({ state: 'resting' }))).toBeNull()
    expect(workStreamCapacityLabel(undefined)).toBeNull()
  })
})

describe('awaitingCapacityLine', () => {
  const held = (count: number, patch: Partial<WorkStreamCapacity> = {}): AgentAwaitingCapacity => ({
    workStreamId: 'ws',
    capacity: capacity({ position: 2, queueLength: 5, ...patch }),
    items: Array.from({ length: count }, (_, index) => ({
      id: `a${index}`,
      kind: 'code-host-event' as const,
      origin: 'external' as const,
      arrivedAt: '2026-12-09T00:00:00.000Z',
      senderDisplay: 'GitHub',
      subject: 'CI failed',
      preview: '',
    })),
  })

  test('counts the held messages and names the place in line', () => {
    expect(awaitingCapacityLine(held(3))).toBe('3 messages held until this work stream has capacity (2 of 5)')
    expect(awaitingCapacityLine(held(1))).toBe('1 message held until this work stream has capacity (2 of 5)')
  })

  test('a stream waiting on someone holds messages until it can continue', () => {
    expect(awaitingCapacityLine(held(2, { state: 'waiting_on_someone', position: undefined }))).toBe(
      '2 messages held until this work stream can continue'
    )
  })

  test('nothing held shows no line', () => {
    expect(awaitingCapacityLine(held(0))).toBeNull()
    expect(awaitingCapacityLine(null)).toBeNull()
  })
})

test('every arrival kind has a label a person can read', () => {
  expect(workStreamArrivalKindLabel('answer')).toBe('Answer')
  expect(workStreamArrivalKindLabel('code-host-event')).toBe('GitHub event')
  expect(workStreamArrivalKindLabel('wait-resolved')).toBe('Unblock')
})

describe('queue ordering follows the capacity field', () => {
  const base = { id: 'a', status: 'queued' as const, createdAt: '2026-12-01T00:00:00Z', queuePosition: 1 }

  test('a stream waiting for capacity keeps its queue position even with an open wait on one branch', () => {
    const key = canonicalWorkStreamSortKey({
      ...base,
      openWaits: [{ type: 'question', closedAt: null, flowAttemptId: 3 }],
      capacity: capacity({ position: 1 }),
    })
    expect(key.group).toBe(1)
  })

  test('a stream waiting on someone is not positioned', () => {
    const key = canonicalWorkStreamSortKey({ ...base, capacity: capacity({ state: 'waiting_on_someone' }) })
    expect(key.group).toBe(2)
  })
})
