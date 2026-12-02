import { describe, expect, it } from 'bun:test'
import { getServerInfo } from './server-info'

describe('getServerInfo', () => {
  // Clients only show message editing when this is advertised: older servers have no edit endpoint.
  it('advertises editing the latest message', async () => {
    const info = await getServerInfo()
    expect(info.capabilities['agents.message-edit']).toBe(1)
  })
})
