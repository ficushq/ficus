import { expect, test } from 'bun:test'
import { endedQueuedForSlot, SLOT_QUEUED_HEADLINE } from './slot-exit-codes'

test('recognizes a shell command that a queued slot claim ended', () => {
  const text = `No capacity is available.\n${SLOT_QUEUED_HEADLINE} This is not an error.`
  for (const command of [
    'ficus slot claim heavy-work',
    'cd apps/core && ficus slot claim heavy-work --squad x && bun run build',
    'ficus --backend prod slot subscribe heavy-work',
    'ficus slot run heavy-work -- bun run build',
  ])
    expect({ command, queued: endedQueuedForSlot(command, 75, text) }).toEqual({ command, queued: true })
  expect(endedQueuedForSlot('ficus --json slot claim heavy-work', 75, '{\n  "outcome": "queued"\n}')).toBe(true)
})

test('any other failure stays a failure', () => {
  const queued = `${SLOT_QUEUED_HEADLINE} This is not an error.`
  expect(endedQueuedForSlot('ficus slot claim heavy-work', 1, queued)).toBe(false)
  expect(endedQueuedForSlot('ficus slot claim heavy-work', 76, queued)).toBe(false)
  // The command under `slot run` exited 75 by itself.
  expect(endedQueuedForSlot('ficus slot run heavy-work -- ./sync', 75, 'temporary failure')).toBe(false)
  expect(endedQueuedForSlot('sendmail x', 75, queued)).toBe(false)
  expect(endedQueuedForSlot('ficus slot list; sendmail claim', 75, queued)).toBe(false)
})
