import { describe, expect, test } from 'bun:test'
import type { AssistantActivityUpdate } from '@ficus/shared'
import { routineUpdateSlots, timelineAnchors } from './assistantRoutineUpdates'

const at = (minute: number) => new Date(Date.UTC(2026, 9, 15, 9, minute)).toISOString()

const update = (
  messageId: string,
  sequence: number,
  minute: number,
  extra: Partial<AssistantActivityUpdate> = {}
): AssistantActivityUpdate => ({
  messageId,
  taskId: 'task-a',
  requestId: 'request-a',
  sequence,
  reportedStatus: 'working',
  content: messageId,
  subject: null,
  senderName: 'Riley',
  processedAt: at(minute),
  summarized: false,
  seenAt: null,
  createdAt: at(minute),
  ...extra,
})

const persisted = (id: string, role: string, minutes: number[], metadata: object = {}) =>
  ({
    kind: 'persisted',
    id,
    message: { id, role, createdAt: at(minutes[0]!), metadata },
    mergedFrom: minutes.length > 1 ? minutes.map((minute) => ({ id, createdAt: at(minute) })) : undefined,
    blocks: [],
  }) as never

const live = (id: string, status: 'streaming' | 'flushed' | 'interrupted' = 'streaming') =>
  ({ kind: 'streaming', id, agentId: 'brain', blocks: [], status }) as never

describe('timelineAnchors', () => {
  test('keeps shown persisted rows, timed by their earliest merged row', () => {
    const anchors = timelineAnchors([
      persisted('human', 'human', [0]),
      persisted('inbox', 'human', [3], { source: 'inbox' }),
      persisted('reply', 'assistant', [7, 5]),
      { kind: 'pending', id: 'sending' } as never,
      { kind: 'working', id: 'working' } as never,
    ])
    expect(anchors).toEqual([
      { id: 'human', at: Date.parse(at(0)) },
      { id: 'reply', at: Date.parse(at(5)) },
    ])
  })

  test('a live reply takes the time of the row shown before it; with none before it, it anchors nothing', () => {
    expect(
      timelineAnchors([
        persisted('human', 'human', [0]),
        persisted('ask', 'human', [5]),
        persisted('inbox', 'human', [6], { source: 'inbox' }),
        live('sg-1'),
        { kind: 'working', id: 'working' } as never,
      ])
    ).toEqual([
      { id: 'human', at: Date.parse(at(0)) },
      { id: 'ask', at: Date.parse(at(5)) },
      { id: 'sg-1', at: Date.parse(at(5)) },
    ])
    expect(timelineAnchors([live('sg-1')])).toEqual([])
  })
})

describe('routine progress while a reply is live', () => {
  // Older progress stays under the reply it followed; progress since the prompt belongs to the live reply.
  const reported = [
    update('old', 1, 1, { taskId: 'task-0' }),
    update('w1', 2, 6, { taskId: 'task-1' }),
    update('w2', 3, 7, { taskId: 'task-2' }),
  ]
  const placed = (items: unknown[]) =>
    [...routineUpdateSlots(timelineAnchors(items as never), reported)].map(([id, groups]) => [
      id,
      groups.map((group) => group.updates.map((u) => u.messageId)),
    ])

  test('sits under the live reply, not between the prompt and the reply', () => {
    for (const status of ['streaming', 'flushed', 'interrupted'] as const)
      expect(
        placed([
          persisted('m0', 'assistant', [0]),
          persisted('ask', 'human', [5]),
          live('sg-1', status),
          { kind: 'working', id: 'working' },
        ])
      ).toEqual([
        ['m0', [['old']]],
        ['sg-1', [['w1'], ['w2']]],
      ])
  })

  test('stays after the reply once it swaps to its saved rows', () => {
    expect(
      placed([persisted('m0', 'assistant', [0]), persisted('ask', 'human', [5]), persisted('sg-1', 'assistant', [5])])
    ).toEqual([
      ['m0', [['old']]],
      ['sg-1', [['w1'], ['w2']]],
    ])
  })
})

describe('routineUpdateSlots', () => {
  test('rows with the same time keep the order they are shown in, so the later one wins', () => {
    const slots = routineUpdateSlots(
      [
        { id: 'later', at: Date.parse(at(9)) },
        { id: 'ask', at: Date.parse(at(5)) },
        { id: 'reply', at: Date.parse(at(5)) },
      ],
      [update('w', 1, 6)]
    )
    expect([...slots.keys()]).toEqual(['reply'])
  })

  const anchors = [
    { id: 'request', at: Date.parse(at(0)) },
    { id: 'reply', at: Date.parse(at(10)) },
  ]

  test('places each routine update under the last row shown at or before it', () => {
    const slots = routineUpdateSlots(anchors, [update('early', 1, 2), update('late', 2, 12)])
    expect(slots.get('request')?.map((group) => group.updates.map((u) => u.messageId))).toEqual([['early']])
    expect(slots.get('reply')?.map((group) => group.updates.map((u) => u.messageId))).toEqual([['late']])
  })

  test('coalesces a task’s updates in one slot, oldest first, and keeps tasks apart', () => {
    const slots = routineUpdateSlots(anchors, [
      update('a2', 3, 4, { reportedStatus: 'waiting' }),
      update('b1', 2, 3, { taskId: 'task-b' }),
      update('a1', 1, 2),
    ])
    const groups = slots.get('request')!
    // Each task's chip sits where its latest update would: task-b (seq 2) before task-a (seq 3).
    expect(groups.map((group) => group.taskId)).toEqual(['task-b', 'task-a'])
    expect(groups[1]!.updates.map((u) => u.messageId)).toEqual(['a1', 'a2'])
  })

  test('leaves out summarized, untracked, status-less, and summary-worthy updates', () => {
    const slots = routineUpdateSlots(anchors, [
      update('summarized', 1, 2, { summarized: true }),
      update('untracked', 2, 2, { taskId: null }),
      update('status-less', 3, 2, { reportedStatus: null }),
      update('needs-input', 4, 2, { reportedStatus: 'needs-input' }),
      update('completed', 5, 2, { reportedStatus: 'completed' }),
    ])
    expect(slots.size).toBe(0)
  })

  test('drops updates older than every loaded row', () => {
    const slots = routineUpdateSlots([{ id: 'reply', at: Date.parse(at(10)) }], [update('older', 1, 2)])
    expect(slots.size).toBe(0)
  })
})
