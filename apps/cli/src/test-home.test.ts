import { describe, expect, it } from 'bun:test'
import { homedir, tmpdir, userInfo } from 'node:os'
import { realpathSync } from 'node:fs'
import { getAuthStorePath } from './auth-store'
import { getStatePath } from './local-server/state'

// A test that forgets to pass its own path must land in a scratch home, never the
// real ~/.ficus: an Oct 2026 draft test left a `lab` server in a developer's registry.
describe('CLI tests run in a scratch home', () => {
  const real = userInfo().homedir
  const scratch = realpathSync(tmpdir())

  it('points HOME at a temporary directory', () => {
    expect(homedir()).not.toBe(real)
    expect(realpathSync(homedir()).startsWith(scratch)).toBe(true)
  })

  it('keeps the local server registry and the auth store out of the real home', () => {
    for (const path of [getStatePath(), getAuthStorePath()]) {
      expect(path.startsWith(real + '/')).toBe(false)
      expect(path.startsWith(homedir() + '/')).toBe(true)
    }
  })
})

// An agent's bash tool call exports FICUS_TOOL_CALL_KEY, and the CLI then adds an idempotency key
// to `ficus inbox send`: a request-body assertion passed in CI and failed in every agent shell
// (Dec 2026). CI sets the key for the CLI suite, so this fails there if the preload stops clearing it.
describe('CLI tests run outside an agent tool call', () => {
  it('drops an inherited tool call key', () => {
    expect(process.env.FICUS_TOOL_CALL_KEY).toBeUndefined()
  })
})
