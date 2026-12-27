import { afterEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'crypto'
import { eq, inArray, sql } from 'drizzle-orm'
import { tryAcquireDedicatedConnectionSlot } from '../../../db/connection'
import { db } from '../../../db'
import { eventEmitter } from '../../../lib/infra/event-emitter'
import { machineBoxes, machines, vmBoxProvisionAttempts, vmBoxSetupStates } from '../../../db/schema'
import {
  clearVmSetupPendingInvocation,
  computeVmSetupBackoffMs,
  ensureVmSetupFingerprint,
  isVmSetupDue,
  listDueVmSetups,
  listReadyBoxesMissingVmSetup,
  markVmSetupPending,
  projectVmSetupIncidents,
  projectVmSetupState,
  restoreVmSetupAfterRequiredAssets,
  withVmSetupLease,
  tryWithVmHostBunAdoption,
} from './setup-state'

describe('VM setup state policy', () => {
  test('uses deterministic exponential backoff capped at fifteen minutes', () => {
    const values = Array.from({ length: 8 }, (_, index) => computeVmSetupBackoffMs('squad_s1', index + 1))
    expect(values[0]).toBeGreaterThanOrEqual(30_000)
    expect(values[0]).toBeLessThanOrEqual(36_000)
    expect(values[1]).toBeGreaterThanOrEqual(60_000)
    expect(values[1]).toBeLessThanOrEqual(72_000)
    expect(values.at(-1)).toBeGreaterThanOrEqual(900_000)
    expect(values.at(-1)).toBeLessThanOrEqual(1_080_000)
    expect(computeVmSetupBackoffMs('squad_s1', 3)).toBe(computeVmSetupBackoffMs('squad_s1', 3))
  })

  test('reclaims a reconciliation abandoned beyond the streamed-command budget', () => {
    const base = {
      sandboxId: 'squad_s1',
      desiredFingerprint: 'f',
      readiness: 'reconciling' as const,
      reasons: [],
      attemptCount: 1,
      nextAttemptAt: null,
      pendingInvocationId: null,
      pendingInvocationKind: null,
      lastFailureClass: null,
      updatedAt: new Date(0),
    }
    expect(isVmSetupDue({ ...base, lastAttemptAt: new Date(1) }, new Date(12 * 60_000))).toBe(false)
    expect(isVmSetupDue({ ...base, lastAttemptAt: new Date(0) }, new Date(12 * 60_000))).toBe(true)
  })

  test('schedules degraded setup exactly at its retry boundary', () => {
    const degraded = {
      sandboxId: 'squad_s1',
      desiredFingerprint: 'f',
      readiness: 'ready_degraded' as const,
      reasons: ['devbox_unavailable' as const],
      attemptCount: 1,
      nextAttemptAt: new Date(1000),
      pendingInvocationId: null,
      pendingInvocationKind: null,
      lastFailureClass: null,
      lastAttemptAt: new Date(0),
      updatedAt: new Date(0),
    }
    expect(isVmSetupDue(degraded, new Date(999))).toBe(false)
    expect(isVmSetupDue(degraded, new Date(1000))).toBe(true)
    expect(isVmSetupDue({ ...degraded, readiness: 'ready' }, new Date(2000))).toBe(false)
    expect(isVmSetupDue({ ...degraded, readiness: 'pending', nextAttemptAt: null }, new Date(0))).toBe(true)
  })

  test('replays missed alert and recovery projections from durable state', () => {
    const degraded = {
      sandboxId: 'agent_degraded',
      desiredFingerprint: 'f',
      readiness: 'ready_degraded' as const,
      reasons: ['devbox_unavailable' as const],
      attemptCount: 3,
      nextAttemptAt: new Date(1000),
      pendingInvocationId: null,
      pendingInvocationKind: null,
      lastFailureClass: null,
      lastAttemptAt: new Date(0),
      updatedAt: new Date(0),
    }
    const ready = {
      ...degraded,
      sandboxId: 'agent_ready',
      readiness: 'ready' as const,
      reasons: [],
      attemptCount: 0,
      nextAttemptAt: null,
    }
    const unalertedReady = { ...ready, sandboxId: 'agent_unalerted' }
    expect(
      projectVmSetupIncidents([degraded, ready, unalertedReady], ['agent_ready', 'agent_deleted'], new Date(2000))
    ).toEqual([
      expect.objectContaining({ status: 'degraded', sandboxId: 'agent_degraded', attemptCount: 3 }),
      { status: 'ready', sandboxId: 'agent_ready', now: new Date(2000) },
      { status: 'ready', sandboxId: 'agent_deleted', now: new Date(2000) },
    ])
  })

  test('public projection bounds and deduplicates safe reasons and omits invocation identity', () => {
    expect(
      projectVmSetupState({
        sandboxId: 'squad_s1',
        desiredFingerprint: 'f',
        readiness: 'ready_degraded',
        reasons: [
          'devbox_unavailable',
          'devbox_unavailable',
          'bashrc_unavailable',
          'git_credentials_unavailable',
          'transport_recovery_failed',
          'callback_transport_degraded',
          'command_outcome_ambiguous',
        ],
        attemptCount: 2,
        nextAttemptAt: new Date('2026-01-01T00:00:00Z'),
        pendingInvocationId: 'secret-internal-id',
        pendingInvocationKind: 'devbox',
        lastFailureClass: 'raw failure',
        lastAttemptAt: null,
        updatedAt: new Date(),
      })
    ).toEqual({
      readiness: 'ready_degraded',
      reasons: [
        'devbox_unavailable',
        'bashrc_unavailable',
        'git_credentials_unavailable',
        'transport_recovery_failed',
        'callback_transport_degraded',
      ],
      attemptCount: 2,
      nextAttemptAt: '2026-01-01T00:00:00.000Z',
    })
  })
})

describe('VM setup invocation generation fencing', () => {
  const machineId = randomUUID()
  const sandboxId = `agent_${randomUUID()}`
  afterEach(async () => {
    await db.delete(machines).where(eq(machines.id, machineId))
  })

  test('rejects a stale-generation invocation clear', async () => {
    await db.insert(machines).values({
      id: machineId,
      name: `test-${machineId}`,
      provider: 'ssh',
      sshHost: '127.0.0.1',
      sshUser: 'ficus',
      sshKeyId: 'test',
      sshPublicKey: 'test',
    })
    await db.insert(machineBoxes).values({ sandboxId, machineId, unixUser: 'ficus', port: 45000 })
    await db.insert(vmBoxSetupStates).values({
      sandboxId,
      desiredFingerprint: 'generation-two',
      readiness: 'pending',
      pendingInvocationId: 'stable-id',
      pendingInvocationKind: 'git',
    })

    expect(await clearVmSetupPendingInvocation(sandboxId, 'generation-one', 'stable-id')).toBe(false)
    expect(
      (await db.select().from(vmBoxSetupStates).where(eq(vmBoxSetupStates.sandboxId, sandboxId)))[0].pendingInvocationId
    ).toBe('stable-id')
  })

  test('restores the exact pre-asset degraded backoff after a successful refresh', async () => {
    await db.delete(vmBoxSetupStates).where(eq(vmBoxSetupStates.sandboxId, sandboxId))
    await db.delete(machineBoxes).where(eq(machineBoxes.sandboxId, sandboxId))
    await db.delete(machines).where(eq(machines.id, machineId))
    await db.insert(machines).values({
      id: machineId,
      name: `test-${machineId}`,
      provider: 'ssh',
      sshHost: '127.0.0.1',
      sshUser: 'ficus',
      sshKeyId: 'test',
      sshPublicKey: 'test',
    })
    await db.insert(machineBoxes).values({ sandboxId, machineId, unixUser: 'ficus', port: 45000 })
    const prior = {
      sandboxId,
      desiredFingerprint: 'same',
      readiness: 'ready_degraded' as const,
      reasons: ['devbox_unavailable' as const],
      attemptCount: 2,
      nextAttemptAt: new Date(60_000),
      pendingInvocationId: null,
      pendingInvocationKind: null,
      lastFailureClass: 'socket_closed',
      lastAttemptAt: new Date(0),
      updatedAt: new Date(0),
    }
    await db.insert(vmBoxSetupStates).values(prior)
    expect(await markVmSetupPending(sandboxId, 'same')).toBe(true)
    expect(await restoreVmSetupAfterRequiredAssets(sandboxId, 'same', prior)).toBe(true)
    const restored = (await db.select().from(vmBoxSetupStates).where(eq(vmBoxSetupStates.sandboxId, sandboxId)))[0]
    expect(restored).toMatchObject({
      readiness: 'ready_degraded',
      reasons: ['devbox_unavailable'],
      attemptCount: 2,
      nextAttemptAt: new Date(60_000),
    })
  })

  test('does not emit status for an unchanged setup fingerprint', async () => {
    await db.delete(vmBoxSetupStates).where(eq(vmBoxSetupStates.sandboxId, sandboxId))
    await db.delete(machineBoxes).where(eq(machineBoxes.sandboxId, sandboxId))
    await db.delete(machines).where(eq(machines.id, machineId))
    await db.insert(machines).values({
      id: machineId,
      name: `test-${machineId}`,
      provider: 'ssh',
      sshHost: '127.0.0.1',
      sshUser: 'ficus',
      sshKeyId: 'test',
      sshPublicKey: 'test',
    })
    await db.insert(machineBoxes).values({ sandboxId, machineId, unixUser: 'ficus', port: 45000 })
    await ensureVmSetupFingerprint(sandboxId, 'unchanged')
    const events: string[] = []
    const unsubscribe = eventEmitter.on('sandbox.status', ({ sandboxId: changed }) => events.push(changed))
    try {
      await ensureVmSetupFingerprint(sandboxId, 'unchanged')
    } finally {
      unsubscribe()
    }
    expect(events).toEqual([])
  })

  test('serializes same-sandbox reconciliation leases', async () => {
    const events: string[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const first = withVmSetupLease('lease-test', async () => {
      events.push('first-enter')
      await gate
      events.push('first-exit')
    })
    while (!events.length) await Bun.sleep(1)
    const second = withVmSetupLease('lease-test', async () => {
      events.push('second-enter')
    })
    await Bun.sleep(10)
    expect(events).toEqual(['first-enter'])
    release()
    await Promise.all([first, second])
    expect(events).toEqual(['first-enter', 'first-exit', 'second-enter'])
  })
})

describe('host Bun admission on the existing setup session', () => {
  test('requires ownership, cannot reenter one host, and needs no second connection permit', async () => {
    await expect(tryWithVmHostBunAdoption(randomUUID(), async () => 'unsafe')).rejects.toThrow('owned VM setup lease')
    const host = randomUUID()
    await withVmSetupLease(`host-permit-${randomUUID()}`, async () => {
      const occupyOtherSlot = tryAcquireDedicatedConnectionSlot()
      expect(occupyOtherSlot).toBeDefined()
      try {
        expect(
          await tryWithVmHostBunAdoption(host, async () => {
            expect(await tryWithVmHostBunAdoption(host, async () => 'must-not-run')).toEqual({ acquired: false })
            return 'one-session'
          })
        ).toEqual({ acquired: true, value: 'one-session' })
        expect(await tryWithVmHostBunAdoption(host, async () => 'released')).toEqual({
          acquired: true,
          value: 'released',
        })
      } finally {
        occupyOtherSlot?.()
      }
    })
  })

  test('lost native session fences a late adoption result and permits the next owner', async () => {
    const host = randomUUID()
    const key = `vm-host-bun-adoption:${host}`
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let owned!: () => void
    const first = withVmSetupLease(`lost-host-${randomUUID()}`, async (guard) => {
      if (!guard) throw new Error('Native ownership guard missing')
      owned = guard
      return tryWithVmHostBunAdoption(host, async () => {
        entered.resolve()
        await release.promise
        return 'late-ready'
      })
    }).catch((error) => error)
    try {
      await entered.promise
      const rows = (await db.execute(sql`select pid from pg_locks where locktype = 'advisory' and granted
        and database = (select oid from pg_database where datname = current_database()) and objsubid = 1
        and classid = ((hashtextextended(${key}, 0) >> 32) & 4294967295)::oid
        and objid = (hashtextextended(${key}, 0) & 4294967295)::oid`)) as unknown as { pid: number }[]
      expect(rows).toHaveLength(1)
      await db.execute(sql`select pg_terminate_backend(${rows[0]!.pid})`)
      let lost = false
      const deadline = Date.now() + 2000
      while (Date.now() < deadline) {
        try {
          owned()
        } catch {
          lost = true
          break
        }
        await Bun.sleep(5)
      }
      expect(lost).toBe(true)
      release.resolve()
      expect(await first).toBeInstanceOf(Error)
      expect(String(await first)).toContain('ownership lost')
      expect(
        await withVmSetupLease(`next-host-${randomUUID()}`, () =>
          tryWithVmHostBunAdoption(host, async () => 'next-ready')
        )
      ).toEqual({ acquired: true, value: 'next-ready' })
    } finally {
      release.resolve()
      await first
    }
  })
})

test('due setups leave out a box in its cooldown and put boxes that failed more often last', async () => {
  const prefix = `due-order-${randomUUID()}`
  const id = (name: string) => `${prefix}-${name}`
  // Older than any other row, so that the limit cannot hide these.
  const due = new Date(0)
  const names = ['cooling', 'failed-often', 'degraded-once', 'new']
  const [machine] = await db
    .insert(machines)
    .values({
      name: prefix,
      provider: 'ssh',
      sshHost: '127.0.0.1',
      sshUser: 'test',
      sshKeyId: 'unused',
      sshPublicKey: 'unused',
      status: 'ready',
    })
    .returning()
  try {
    await db.insert(machineBoxes).values(
      names.map((name, index) => ({
        sandboxId: id(name),
        machineId: machine!.id,
        unixUser: `box_due_${index}`,
        port: 50100 + index,
        status: 'ready' as const,
      }))
    )
    await db.insert(vmBoxSetupStates).values(
      names.map((name) => ({
        sandboxId: id(name),
        desiredFingerprint: 'f',
        readiness: 'ready_degraded',
        attemptCount: name === 'degraded-once' ? 1 : 0,
        nextAttemptAt: due,
      }))
    )
    const failed = (name: string, failureCount: number, retryAt: Date) => ({
      sandboxId: id(name),
      status: 'failed',
      failureClass: 'provision',
      failureCount,
      retryAt,
    })
    await db
      .insert(vmBoxProvisionAttempts)
      .values([
        failed('cooling', 1, new Date(Date.now() + 60_000)),
        failed('failed-often', 5, due),
        failed('new', 7, due),
      ])
    // Only the latest generation counts.
    await db.insert(vmBoxProvisionAttempts).values({ sandboxId: id('new'), status: 'succeeded' })
    const listed = (await listDueVmSetups(new Date(), 32)).map((state) => state.sandboxId)
    expect(listed.filter((sandboxId) => sandboxId.startsWith(prefix))).toEqual(
      ['new', 'degraded-once', 'failed-often'].map(id)
    )
    // The same holds for ready boxes that have no setup row yet.
    await db.delete(vmBoxSetupStates).where(inArray(vmBoxSetupStates.sandboxId, names.map(id)))
    const missing = (await listReadyBoxesMissingVmSetup(32)).filter((sandboxId) => sandboxId.startsWith(prefix))
    expect(missing).not.toContain(id('cooling'))
    expect(missing).toHaveLength(3)
    expect(missing.at(-1)).toBe(id('failed-often'))
  } finally {
    await db.delete(vmBoxSetupStates).where(inArray(vmBoxSetupStates.sandboxId, names.map(id)))
    await db.delete(vmBoxProvisionAttempts).where(inArray(vmBoxProvisionAttempts.sandboxId, names.map(id)))
    await db.delete(machines).where(eq(machines.id, machine!.id))
  }
})
