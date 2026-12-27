import { expect, test } from 'bun:test'
import { isSameInstallation } from './credential-use'

test('installations match on every ID, and an unknown ID never matches', () => {
  expect(isSameInstallation({ team: 'T1', bot: 'U1' }, { team: 'T1', bot: 'U1' })).toBe(true)
  expect(isSameInstallation({ team: 'T1', bot: 'U1' }, { team: 'T1', bot: 'U2' })).toBe(false)
  expect(isSameInstallation({ team: 'T1' }, { team: 'T1', bot: 'U1' })).toBe(false)
  expect(isSameInstallation(null, null)).toBe(false)
  expect(isSameInstallation({}, {})).toBe(false)
  const missing = { bot: undefined } as unknown as Record<string, string>
  expect(isSameInstallation(missing, missing)).toBe(false)
})
