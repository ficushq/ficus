import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { setFarmServedByCore } from '../lib/farm-web'
import { getServerInfo } from './server-info'

describe('getServerInfo', () => {
  // Clients only show message editing when this is advertised: older servers have no edit endpoint.
  it('advertises editing the latest message', async () => {
    const info = await getServerInfo()
    expect(info.capabilities['agents.message-edit']).toBe(1)
  })

  // Ficus Mobile shows its Farm tab only when this is advertised: it opens `<server>/farm/`,
  // which is a bare 404 on a server that doesn't serve the farm.
  describe('farm.web', () => {
    const origAdvertise = process.env.FICUS_ADVERTISE_FARM

    beforeEach(() => {
      delete process.env.FICUS_ADVERTISE_FARM
      setFarmServedByCore(false)
    })

    afterEach(() => {
      if (origAdvertise === undefined) delete process.env.FICUS_ADVERTISE_FARM
      else process.env.FICUS_ADVERTISE_FARM = origAdvertise
      setFarmServedByCore(false)
    })

    it('is advertised when Core serves the farm at /farm/', async () => {
      setFarmServedByCore(true)
      const info = await getServerInfo()
      expect(info.capabilities['farm.web']).toBe(1)
    })

    it('is missing when Core does not serve the farm', async () => {
      const info = await getServerInfo()
      expect('farm.web' in info.capabilities).toBe(false)
    })

    it('is advertised when FICUS_ADVERTISE_FARM says a proxy serves the farm', async () => {
      for (const value of ['1', 'true', 'YES']) {
        process.env.FICUS_ADVERTISE_FARM = value
        expect((await getServerInfo()).capabilities['farm.web']).toBe(1)
      }
    })

    it('is missing when FICUS_ADVERTISE_FARM turns it off, even if Core serves the farm', async () => {
      setFarmServedByCore(true)
      for (const value of ['0', 'false', 'no']) {
        process.env.FICUS_ADVERTISE_FARM = value
        expect('farm.web' in (await getServerInfo()).capabilities).toBe(false)
      }
    })

    it('follows Core when FICUS_ADVERTISE_FARM is empty or unrecognized', async () => {
      for (const value of ['', 'maybe']) {
        process.env.FICUS_ADVERTISE_FARM = value
        setFarmServedByCore(false)
        expect('farm.web' in (await getServerInfo()).capabilities).toBe(false)
        setFarmServedByCore(true)
        expect((await getServerInfo()).capabilities['farm.web']).toBe(1)
      }
    })
  })
})
