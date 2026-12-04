import { expect, test } from 'bun:test'
import {
  canonicalCompletionMode,
  formerCompletionModeName,
  isMergeCompletionMode,
  MERGE_COMPLETION_MODES,
} from './completion-modes'

test('former mode names map to the current ones and every other value is unchanged', () => {
  expect(canonicalCompletionMode('pr-merge')).toBe('reviewed-merge')
  expect(canonicalCompletionMode('pr-auto-merge')).toBe('auto-merge')
  expect(canonicalCompletionMode('local-merge')).toBe('auto-merge')
  for (const value of ['reviewed-merge', 'auto-merge', 'direct-merge', 'pr-review', 'toString', ''])
    expect(canonicalCompletionMode(value)).toBe(value)
  const object = { mode: 'pr-merge' }
  for (const value of [undefined, null, 3, object]) expect(canonicalCompletionMode(value)).toBe(value)
})

test('formerCompletionModeName is the inverse for the merge modes only', () => {
  for (const mode of MERGE_COMPLETION_MODES) expect(canonicalCompletionMode(formerCompletionModeName(mode))).toBe(mode)
  expect(formerCompletionModeName('reviewed-merge')).toBe('pr-merge')
  expect(formerCompletionModeName('auto-merge')).toBe('pr-auto-merge')
  expect(formerCompletionModeName('local-merge')).toBe('local-merge')
  expect(formerCompletionModeName('direct-merge')).toBe('direct-merge')
})

test('both spellings of the merge modes are merge modes; the local merge procedure and direct-merge are not', () => {
  for (const mode of ['reviewed-merge', 'auto-merge', 'pr-merge', 'pr-auto-merge'])
    expect(isMergeCompletionMode(mode)).toBe(true)
  for (const mode of ['local-merge', 'direct-merge', 'deliverable', undefined])
    expect(isMergeCompletionMode(mode)).toBe(false)
})
