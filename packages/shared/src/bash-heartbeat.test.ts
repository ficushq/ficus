import { expect, test } from 'bun:test'
import { BASH_HEARTBEAT_INTERVAL_MS, bashHeartbeatFrame, parseBashHeartbeat } from './bash-heartbeat'

test('a heartbeat is a complete SSE comment block that names its interval', () => {
  const frame = bashHeartbeatFrame(BASH_HEARTBEAT_INTERVAL_MS)
  expect(frame).toBe(': heartbeat 15000\n\n')
  expect(parseBashHeartbeat(frame.split('\n')[0]!)).toBe(15_000)
})

test.each([
  '',
  ': heartbeat',
  ': heartbeat ',
  ': heartbeat 0',
  ': heartbeat -5',
  ': heartbeat 1e9',
  ': heartbeat x',
  'data: {}',
])('%p announces nothing', (line) => expect(parseBashHeartbeat(line)).toBeUndefined())
