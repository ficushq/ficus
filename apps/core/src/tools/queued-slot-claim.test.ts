import { expect, test } from 'bun:test'
import { SLOT_QUEUED_HEADLINE } from '@ficus/shared'
import { settleQueuedSlotClaim } from './queued-slot-claim'

const failed = (text: string, exitCode: number, output?: string) => ({
  content: [{ type: 'text', text }],
  details: {},
  isError: true,
  structuredContent: { exit_code: exitCode, ...(output === undefined ? {} : { output }) },
})

test('a queued slot claim is not a failed tool call, and keeps its exit code', () => {
  for (const result of [failed('', 75, SLOT_QUEUED_HEADLINE), failed(SLOT_QUEUED_HEADLINE, 75)])
    expect(settleQueuedSlotClaim({ command: 'ficus slot claim heavy-work && bun run build' }, result)).toEqual({
      ...result,
      isError: false,
    })
})

test('every other failure is returned untouched', () => {
  const claim = { command: 'ficus slot claim heavy-work && bun run build' }
  const build = failed('build failed', 1, 'build failed')
  expect(settleQueuedSlotClaim(claim, build)).toBe(build)
  const own = failed('', 75, 'temporary failure')
  expect(settleQueuedSlotClaim({ command: 'ficus slot run heavy-work -- ./sync' }, own)).toBe(own)
  const read = failed(SLOT_QUEUED_HEADLINE, 75)
  expect(settleQueuedSlotClaim({ path: '/x' }, read)).toBe(read)
})
