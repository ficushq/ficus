import { describe, expect, it } from 'bun:test'
import type { SandboxPressure } from '@ficus/shared'
import { isOverloaded, OverloadBackoff, readPressureWithTimeout } from './overload-backoff'

const calm: SandboxPressure = { cpus: 8, load: [2, 2, 2], memTotalMb: 32_000, memAvailableMb: 16_000 }
const cpuOverloaded: SandboxPressure = { ...calm, load: [27, 20, 12] }
const memoryOverloaded: SandboxPressure = { ...calm, memAvailableMb: 900 }
const boxReclaim: SandboxPressure = {
  ...calm,
  box: {
    cpuPercent: 10,
    sampleMs: 1000,
    cpuPressureSome: null,
    memoryPressureSome: { avg10: 35, avg60: 20, avg300: 5 },
  },
}

const policy = { maxDeferrals: 3, maxDeferralWindowMs: 60_000, baseDelayMs: 10_000, maxDelayMs: 25_000 }

describe('isOverloaded', () => {
  it('flags host CPU load, low host memory and box memory reclaim', () => {
    expect(isOverloaded(cpuOverloaded)).toBe(true)
    expect(isOverloaded(memoryOverloaded)).toBe(true)
    expect(isOverloaded(boxReclaim)).toBe(true)
  })

  it('never treats a calm box or a missing reading as overload', () => {
    expect(isOverloaded(calm)).toBe(false)
    expect(isOverloaded(undefined)).toBe(false)
    expect(isOverloaded(null)).toBe(false)
  })
})

describe('OverloadBackoff', () => {
  it('does not defer when the box is not overloaded', () => {
    const backoff = new OverloadBackoff(policy, () => 0)
    expect(backoff.decide('app', calm)).toEqual({ defer: false, reason: 'not_overloaded' })
    expect(backoff.decide('app', undefined)).toEqual({ defer: false, reason: 'not_overloaded' })
    expect(backoff.deferrals('app')).toBe(0)
  })

  it('defers with doubling, capped delays and then stops at the deferral limit', () => {
    const backoff = new OverloadBackoff(policy, () => 0)
    expect(backoff.decide('app', cpuOverloaded)).toEqual({ defer: true, deferral: 1, maxDeferrals: 3, delayMs: 10_000 })
    expect(backoff.decide('app', cpuOverloaded)).toEqual({ defer: true, deferral: 2, maxDeferrals: 3, delayMs: 20_000 })
    expect(backoff.decide('app', cpuOverloaded)).toEqual({ defer: true, deferral: 3, maxDeferrals: 3, delayMs: 25_000 })
    expect(backoff.decide('app', cpuOverloaded)).toEqual({ defer: false, reason: 'budget_exhausted', deferrals: 3 })
    // Still exhausted while the overload persists: no unbounded retries.
    expect(backoff.decide('app', cpuOverloaded)).toEqual({ defer: false, reason: 'budget_exhausted', deferrals: 3 })
  })

  it('stops deferring once the episode window has passed, even under the count limit', () => {
    let now = 0
    const backoff = new OverloadBackoff(policy, () => now)
    expect(backoff.decide('app', cpuOverloaded).defer).toBe(true)
    now = 60_000
    expect(backoff.decide('app', cpuOverloaded)).toEqual({ defer: false, reason: 'budget_exhausted', deferrals: 1 })
  })

  it('refuses a deferral whose retry would land outside the window, and reports the time left', () => {
    let now = 0
    const backoff = new OverloadBackoff({ ...policy, maxDeferralWindowMs: 25_000 }, () => now)
    expect(backoff.remainingWindowMs('app')).toBe(25_000)
    expect(backoff.decide('app', cpuOverloaded)).toMatchObject({ defer: true, delayMs: 10_000 })
    now = 10_000
    expect(backoff.remainingWindowMs('app')).toBe(15_000)
    // The next delay is 20s: its retry would start at 30s, past the 25s window.
    expect(backoff.decide('app', cpuOverloaded)).toEqual({ defer: false, reason: 'budget_exhausted', deferrals: 1 })
  })

  it('starts a fresh episode after reset, and keys are independent', () => {
    const backoff = new OverloadBackoff({ ...policy, maxDeferrals: 1 }, () => 0)
    expect(backoff.decide('a', cpuOverloaded).defer).toBe(true)
    expect(backoff.decide('b', cpuOverloaded).defer).toBe(true)
    expect(backoff.decide('a', cpuOverloaded).defer).toBe(false)
    backoff.reset('a')
    expect(backoff.decide('a', cpuOverloaded).defer).toBe(true)
    backoff.retain(new Set(['a']))
    expect(backoff.deferrals('b')).toBe(0)
  })
})

describe('readPressureWithTimeout', () => {
  it('returns the reading, or undefined on rejection or timeout', async () => {
    expect(await readPressureWithTimeout(async () => calm)).toEqual(calm)
    expect(await readPressureWithTimeout(async () => Promise.reject(new Error('down')))).toBeUndefined()
    expect(await readPressureWithTimeout(() => new Promise(() => {}), 5)).toBeUndefined()
  })
})
