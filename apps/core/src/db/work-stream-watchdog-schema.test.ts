import { expect, test } from 'bun:test'
import { workStreamWatchdogMode } from './work-stream-watchdog-schema'

const complete = {
  streams: true,
  targetLedger: true,
  importHolds: true,
  streamAssignee: false,
  continuationAssignee: false,
}
test('selects one watchdog only after the entire schema boundary is crossed', () => {
  expect(workStreamWatchdogMode(complete)).toBe('workflow-targets')
  expect(workStreamWatchdogMode({ ...complete, streamAssignee: true, continuationAssignee: true })).toBe('legacy')
  expect(() => workStreamWatchdogMode({ ...complete, streamAssignee: true })).toThrow(
    'incomplete work stream assignment schema'
  )
  expect(() => workStreamWatchdogMode({ ...complete, continuationAssignee: true })).toThrow(
    'incomplete work stream assignment schema'
  )
  expect(() => workStreamWatchdogMode({ ...complete, importHolds: false })).toThrow(
    'incomplete work stream assignment schema'
  )
  expect(() => workStreamWatchdogMode({ ...complete, streams: false })).toThrow(
    'incomplete work stream assignment schema'
  )
})
