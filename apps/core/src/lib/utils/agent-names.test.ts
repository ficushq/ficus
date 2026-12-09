import { describe, expect, test } from 'bun:test'
import { AGENT_NAME_POOL_SIZE, generateAgentName } from './agent-names'

/** Every pool name, collected by draining the generator against a running taken list. */
function drainPool(): string[] {
  const taken: string[] = []
  for (let i = 0; i < AGENT_NAME_POOL_SIZE; i++) taken.push(generateAgentName(taken))
  return taken
}

describe('generateAgentName', () => {
  test('returns a name from the pool', () => {
    expect(typeof generateAgentName()).toBe('string')
    expect(generateAgentName().length).toBeGreaterThan(0)
  })

  test('never returns a held name while any pool name is free', () => {
    const taken: string[] = []
    for (let i = 0; i < AGENT_NAME_POOL_SIZE; i++) {
      const name = generateAgentName(taken)
      expect(taken).not.toContain(name)
      taken.push(name)
    }
    expect(new Set(taken).size).toBe(AGENT_NAME_POOL_SIZE)
  })

  test('returns the only free name when all others are held', () => {
    const pool = drainPool()
    for (let i = 0; i < 20; i++) expect(generateAgentName(pool.slice(1))).toBe(pool[0])
  })

  test('ignores names outside the pool', () => {
    const pool = drainPool()
    expect(generateAgentName([...pool.slice(1), 'Not A Pool Name'])).toBe(pool[0])
  })

  test('shares the least-held name, deterministically, once every name is held', () => {
    const pool = drainPool()
    // Every name held once, then every name but one held a second time.
    const lastHeldOnce = pool[pool.length - 1]
    const taken = [...pool, ...pool.slice(0, -1)]
    for (let i = 0; i < 20; i++) expect(generateAgentName(taken)).toBe(lastHeldOnce)
  })

  test('breaks ties on a fully held pool by pool order', () => {
    const pool = drainPool()
    const first = generateAgentName(pool)
    for (let i = 0; i < 20; i++) expect(generateAgentName([...pool].reverse())).toBe(first)
    // With the first name held twice, the next pool name wins.
    const second = generateAgentName([...pool, first])
    expect(second).not.toBe(first)
    expect(pool).toContain(second)
  })
})
