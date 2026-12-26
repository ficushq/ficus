import { describe, expect, it, spyOn } from 'bun:test'
import * as connections from './connection'
import { withVmSetupLease } from '../services/sandbox/vm/setup-state'
import { withProvisionLease } from '../services/sandbox/toolchain/state'
import { ConnectionAuthorizationLease } from '../services/integrations/authorization/connection-lease'

describe('runtime dedicated connection budget', () => {
  it('queues VM, toolchain, and integration leases before opening connections when the shared budget is full', async () => {
    const release = Promise.withResolvers<void>()
    const holders = [0, 1].map(() => connections.withDedicatedConnectionSlot(() => release.promise))
    const create = connections.createPostgresConnection
    const factory = spyOn(connections, 'createPostgresConnection').mockImplementation(create)
    const key = crypto.randomUUID()
    const operations = [
      withVmSetupLease(key, async () => 'vm'),
      withProvisionLease(key, async () => 'toolchain'),
      new ConnectionAuthorizationLease().runExclusive(key, async () => 'integration'),
    ]
    try {
      // Each API synchronously reaches the slot gate before its first await.
      // The old implementations already created three extra pools here.
      expect(factory).not.toHaveBeenCalled()
      release.resolve()
      expect(await Promise.all(operations)).toEqual(['vm', 'toolchain', 'integration'])
      // One for the integration; the box setup and its toolchain share the other,
      // or use it one after the other.
      expect([2, 3]).toContain(factory.mock.calls.length)
    } finally {
      release.resolve()
      await Promise.allSettled([...holders, ...operations])
      factory.mockRestore()
    }
  })

  it('box setups and toolchain installations share one connection and one permit, however many run', async () => {
    const create = connections.createPostgresConnection
    const factory = spyOn(connections, 'createPostgresConnection').mockImplementation(create)
    const release = Promise.withResolvers<void>()
    let entered = 0
    const all = Promise.withResolvers<void>()
    const hold = async () => {
      if (++entered === 6) all.resolve()
      await release.promise
    }
    const operations = Array.from({ length: 3 }, () => crypto.randomUUID()).flatMap((key) => [
      withVmSetupLease(key, hold),
      withProvisionLease(key, hold),
    ])
    try {
      await all.promise
      expect(factory).toHaveBeenCalledTimes(1)
      const spare = connections.tryAcquireDedicatedConnectionSlot()
      expect(spare).not.toBeNull()
      expect(connections.tryAcquireDedicatedConnectionSlot()).toBeNull()
      spare?.()
      release.resolve()
      await Promise.all(operations)
      const permits = [connections.tryAcquireDedicatedConnectionSlot(), connections.tryAcquireDedicatedConnectionSlot()]
      expect(permits.every(Boolean)).toBe(true)
      permits.forEach((permit) => permit?.())
    } finally {
      release.resolve()
      await Promise.allSettled(operations)
      factory.mockRestore()
    }
  })
})
