import { describe, expect, it } from 'bun:test'
import { collectWorkStreamAgentIds } from './agent-ids'

describe('collectWorkStreamAgentIds', () => {
  it('returns stable crew in order without duplicates', () => {
    expect(
      collectWorkStreamAgentIds({
        agentIds: ['member', 'peer', 'member'],
      })
    ).toEqual(['member', 'peer'])
  })
})
