import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { eq, inArray, like } from 'drizzle-orm'
import {
  agents,
  db,
  fleetIncidentNotifications,
  fleetIncidents,
  inbox,
  machineBoxes,
  machines,
  slotClaims,
  slotNotifications,
  slotPools,
  slotWaiters,
  squads,
} from '../../db'
import { Squad } from '../../entities/Squad'
import { createTestRole } from '../../test-utils/rbac'
import { claimSlot, registerPool, releaseSlot, renewSlot, setSlotPromptDrainEnabledForTest } from '../slots/store'
import { renderFleetIncidentMessage } from './message'
import { FleetIncidentNotifier } from './notifier'
import { readSlotQueues, reconcileSlotCapacityWaits, slotWaitLimitMs } from './slot-capacity'
import { slotLineLimitMs } from './slot-line'
import { describeSlotCapacityWait, type FleetIncidentNotificationClaim } from './store'

const POOL = 'heavy-work'
const TIMEOUT_MS = 45 * 60_000
/** 50 minutes: the claim timeout plus the margin. */
const LINE_LIMIT_MIN = slotLineLimitMs(TIMEOUT_MS) / 60_000
const squadIds: string[] = []
const machineIds: string[] = []
let port = 44_000

async function machine(): Promise<string> {
  const [row] = await db
    .insert(machines)
    .values({
      name: `slot-capacity-host-${crypto.randomUUID()}`,
      provider: 'ssh',
      sshHost: '127.0.0.1',
      sshUser: 'ficus',
      sshKeyId: 'slot-capacity-test',
      sshPublicKey: '',
      status: 'ready',
      // About 10 GB: two units of host budget.
      capabilities: { memMb: 10_000, cpus: 4 },
    })
    .returning()
  machineIds.push(row!.id)
  return row!.id
}

async function squad(machineId: string | null, withManager = true): Promise<string> {
  const id = (await Squad.create({ name: `slot-capacity-${crypto.randomUUID()}`, purpose: 'test' })).id
  squadIds.push(id)
  // Squad.create gives the squad its manager.
  if (!withManager) await db.update(squads).set({ managerAgentId: null }).where(eq(squads.id, id))
  if (machineId) {
    port += 1
    await db.insert(machineBoxes).values({ sandboxId: `squad_${id}`, machineId, unixUser: 'ficus', port })
  }
  await registerPool({
    squadId: id,
    key: POOL,
    capacity: 2,
    claimTimeoutMs: TIMEOUT_MS,
    hostShared: machineId !== null,
    createdBy: 'test',
  })
  return id
}

async function agent(squadId: string): Promise<string> {
  const [row] = await db.insert(agents).values({ squadId, agentTypeId: 'engineer', status: 'idle' }).returning()
  return row!.id
}

async function hold(squadId: string) {
  const agentId = await agent(squadId)
  const result = await claimSlot(squadId, POOL, agentId)
  if (result.outcome !== 'granted') throw new Error(`expected a grant, got ${result.outcome}`)
  return { squadId, agentId, claimId: result.claim.id }
}

/** Move a claim's grant back, as if it had been granted `minutesAgo` minutes before `now` and renewed since. */
async function grantedAgo(claimId: string, now: Date, minutesAgo: number) {
  await db
    .update(slotClaims)
    .set({ claimedAt: new Date(now.getTime() - minutesAgo * 60_000) })
    .where(eq(slotClaims.id, claimId))
}

/** Queue an agent, as if it had queued `minutesAgo` minutes before `now`. */
async function queue(squadId: string, now: Date, minutesAgo: number) {
  const agentId = await agent(squadId)
  const result = await claimSlot(squadId, POOL, agentId)
  if (result.outcome !== 'queued') throw new Error(`expected to queue, got ${result.outcome}`)
  await db
    .update(slotWaiters)
    .set({ queuedAt: new Date(now.getTime() - minutesAgo * 60_000) })
    .where(eq(slotWaiters.id, result.waiter.id))
  return { agentId, waiterId: result.waiter.id }
}

async function incidentsOf(squadId: string) {
  const incidents = await db.select().from(fleetIncidents).where(eq(fleetIncidents.squadId, squadId))
  const notices = incidents.length
    ? await db
        .select()
        .from(fleetIncidentNotifications)
        .where(
          inArray(
            fleetIncidentNotifications.incidentId,
            incidents.map((row) => row.id)
          )
        )
    : []
  return { incidents, notices }
}

function claimFor(
  incident: typeof fleetIncidents.$inferSelect,
  phase: 'alert' | 'recovery'
): FleetIncidentNotificationClaim {
  return {
    notificationId: crypto.randomUUID(),
    incidentId: incident.id,
    audience: 'human',
    recipientId: 'system',
    idempotencyKey: null,
    phase,
    claimToken: crypto.randomUUID(),
    attempts: 0,
    incidentResolvedAt: incident.resolvedAt,
    incidentStartedAt: incident.startedAt,
    incidentKind: incident.kind,
    squadId: incident.squadId ?? undefined,
    scopeKey: incident.scopeKey,
    causeCode: incident.causeCode,
    causeSummary: incident.causeSummary,
    remediation: incident.remediation ?? undefined,
    details: incident.details,
  }
}

beforeEach(() => setSlotPromptDrainEnabledForTest(false))

afterEach(async () => {
  setSlotPromptDrainEnabledForTest(true)
  if (squadIds.length) {
    const incidents = await db
      .select({ id: fleetIncidents.id })
      .from(fleetIncidents)
      .where(inArray(fleetIncidents.squadId, squadIds))
    if (incidents.length) {
      const ids = incidents.map((row) => row.id)
      for (const id of ids) await db.delete(inbox).where(like(inbox.idempotencyKey, `fleet-incident:${id}:%`))
      await db.delete(fleetIncidentNotifications).where(inArray(fleetIncidentNotifications.incidentId, ids))
      await db.delete(fleetIncidents).where(inArray(fleetIncidents.id, ids))
    }
    const pools = await db.select({ id: slotPools.id }).from(slotPools).where(inArray(slotPools.squadId, squadIds))
    const poolIds = pools.map((pool) => pool.id)
    if (poolIds.length) {
      await db.delete(slotNotifications).where(inArray(slotNotifications.poolId, poolIds))
      await db.delete(slotWaiters).where(inArray(slotWaiters.poolId, poolIds))
      await db.delete(slotClaims).where(inArray(slotClaims.poolId, poolIds))
      await db.delete(slotPools).where(inArray(slotPools.id, poolIds))
    }
    await db.delete(agents).where(inArray(agents.squadId, squadIds))
    await db.delete(machineBoxes).where(
      inArray(
        machineBoxes.sandboxId,
        squadIds.map((id) => `squad_${id}`)
      )
    )
    await db.delete(squads).where(inArray(squads.id, squadIds))
  }
  if (machineIds.length) await db.delete(machines).where(inArray(machines.id, machineIds))
  squadIds.length = 0
  machineIds.length = 0
})

describe('slot lines that do not move', () => {
  test('the limits: the claim timeout plus 5 minutes, or full aging plus one timeout per round of the line', () => {
    expect(slotLineLimitMs(TIMEOUT_MS)).toBe(50 * 60_000)
    const limit = (place: number) => slotWaitLimitMs({ place, capacity: 2, claimTimeoutMs: TIMEOUT_MS }) / 60_000
    expect([1, 2, 3, 5].map(limit)).toEqual([140, 140, 185, 230])
  })

  test('a line without a grant raises nothing within the limit', async () => {
    const host = await machine()
    const mine = await squad(host)
    const other = await squad(host)
    await hold(other)
    await hold(other)
    const now = new Date()
    await queue(mine, now, LINE_LIMIT_MIN - 1)
    await reconcileSlotCapacityWaits({ now })
    expect((await incidentsOf(mine)).incidents).toEqual([])
  })

  test('a host budget held by other squads alerts with counts only, manager first', async () => {
    const host = await machine()
    const mine = await squad(host)
    const other = await squad(host)
    const holders = [await hold(other), await hold(other)]
    const now = new Date()
    await queue(mine, now, 70)
    await queue(mine, now, 20)
    await reconcileSlotCapacityWaits({ now })

    const { incidents, notices } = await incidentsOf(mine)
    expect(incidents).toHaveLength(1)
    const incident = incidents[0]!
    expect(incident).toMatchObject({
      kind: 'slot_capacity_wait',
      causeCode: 'slot-host-held-elsewhere',
      resolvedAt: null,
    })
    expect(incident.details).toEqual({
      poolKey: POOL,
      queuedCount: 2,
      oldestQueuedAt: new Date(now.getTime() - 70 * 60_000).toISOString(),
      stillSince: new Date(now.getTime() - 70 * 60_000).toISOString(),
      claimTimeoutMs: TIMEOUT_MS,
      capacity: 2,
      activeCount: 0,
      hostShared: true,
      hostCapacity: 2,
      hostActiveCount: 2,
      hostHeldByOtherSquads: 2,
      holderCount: 0,
      holders: [],
    })
    // Never the other squad's name, agents or streams.
    for (const secret of [other, ...holders.flatMap((holder) => [holder.agentId, holder.claimId])])
      expect(JSON.stringify(incident)).not.toContain(secret)
    expect(incident.remediation).not.toContain('sandbox')
    expect(
      notices
        .filter((row) => row.kind === 'alert')
        .map((row) => row.audience)
        .sort()
    ).toEqual(['human', 'manager'])
    const human = notices.find((row) => row.audience === 'human')!
    expect(human.nextAttemptAt.getTime()).toBeGreaterThan(now.getTime())

    const message = renderFleetIncidentMessage(claimFor(incident, 'alert'), { squadName: 'Ficus' }, now)
    expect(message.subject).toBe('Squad Ficus: no heavy-work slot granted for 1h 10m')
    expect(message.content).toContain(
      "2 agents in squad Ficus are queued for the heavy-work slot, and none was granted one for 1h 10m, longer than the pool's 45m claim timeout. Their work is waiting for capacity, not stalled."
    )
    expect(message.content).toContain('Host budget: 2 of 2 units in use, 2 held by other squads')
    expect(message.content).toContain('Fix: Nothing needs restarting')
    expect(message.content).not.toContain('Held by this squad')
    expect(message.content).not.toContain('sandbox-status')
    expect(message.content).not.toContain('worker pickup')

    // A second sweep refreshes the same episode instead of opening another.
    await reconcileSlotCapacityWaits({ now: new Date(now.getTime() + 60_000) })
    expect((await incidentsOf(mine)).incidents).toHaveLength(1)
  })

  test('tells the manager who holds the slots, since when and how often renewed', async () => {
    await createTestRole({
      slug: 'default-manager',
      name: 'Squad Manager',
      permissions: ['agents:read', 'slots:write'],
      isSystem: true,
    })
    const host = await machine()
    const mine = await squad(host)
    await registerPool({
      squadId: mine,
      key: 'browser',
      capacity: 1,
      claimTimeoutMs: TIMEOUT_MS,
      hostShared: true,
      createdBy: 'test',
    })
    const renewed = await hold(mine)
    for (let i = 0; i < 3; i++) await renewSlot(mine, POOL, renewed.agentId, renewed.claimId)
    const elsewhere = await agent(mine)
    const browser = await claimSlot(mine, 'browser', elsewhere)
    if (browser.outcome !== 'granted') throw new Error(`expected a grant, got ${browser.outcome}`)
    const now = new Date()
    await grantedAgo(renewed.claimId, now, 130)
    await grantedAgo(browser.claim.id, now, 40)
    await queue(mine, now, 61)
    await reconcileSlotCapacityWaits({ now })

    const [incident] = (await incidentsOf(mine)).incidents
    expect(incident).toMatchObject({ causeCode: 'slot-held-by-squad' })
    await new FleetIncidentNotifier().drain({ now, incidentIds: [incident!.id] })
    const [sent] = await db
      .select()
      .from(inbox)
      .where(like(inbox.idempotencyKey, `fleet-incident:${incident!.id}:alert:manager:%`))
    const since = (minutes: number) =>
      `${new Date(now.getTime() - minutes * 60_000).toISOString().slice(0, 16).replace('T', ' ')} UTC`
    const link = (id: string) => `[engineer ${id.slice(0, 8)}](ficus:agent:${id})`
    expect(sent!.content).toContain(
      'Held by this squad:\n' +
        `- ${link(renewed.agentId)}: since ${since(130)} (2h 10m), renewed 3 times\n` +
        `- ${link(elsewhere)}: since ${since(40)} (40m), in \`browser\`\n\n`
    )
  })

  test("a pool held by the squad's own agents points at its holders", async () => {
    const mine = await squad(null)
    const now = new Date()
    for (const holder of [await hold(mine), await hold(mine)]) await grantedAgo(holder.claimId, now, 90)
    await queue(mine, now, 61)
    await reconcileSlotCapacityWaits({ now })
    const [incident] = (await incidentsOf(mine)).incidents
    expect(incident).toMatchObject({ causeCode: 'slot-held-by-squad' })
    expect(incident!.remediation).toContain('ficus slot list')
    expect(incident!.details).not.toHaveProperty('hostCapacity')
    expect(incident!.details).toMatchObject({ holderCount: 2 })
  })

  test('without a valid manager humans hear at once', async () => {
    const mine = await squad(null, false)
    const now = new Date()
    for (const holder of [await hold(mine), await hold(mine)]) await grantedAgo(holder.claimId, now, 90)
    await queue(mine, now, 61)
    await reconcileSlotCapacityWaits({ now })
    const { notices } = await incidentsOf(mine)
    expect(notices.find((row) => row.audience === 'manager')!.status).toBe('skipped')
    expect(notices.find((row) => row.audience === 'human')!.nextAttemptAt.getTime()).toBeLessThanOrEqual(now.getTime())
  })

  test('one agent passed over far longer than its place explains is reported although the line moves', async () => {
    const mine = await squad(null)
    const first = await hold(mine)
    await hold(mine)
    const now = new Date()
    // Joined first in line, so 1h 30m of aging and one 45m round explain its wait. The last grant is recent.
    const passedOver = await queue(mine, now, 139)
    await queue(mine, now, 30)
    await grantedAgo(first.claimId, now, 10)
    await reconcileSlotCapacityWaits({ now })
    expect((await incidentsOf(mine)).incidents).toEqual([])

    const later = new Date(now.getTime() + 60_000)
    await reconcileSlotCapacityWaits({ now: later })
    const [incident] = (await incidentsOf(mine)).incidents
    expect(incident!.details.overlongWait).toEqual({
      agentId: passedOver.agentId,
      queuedAt: new Date(now.getTime() - 139 * 60_000).toISOString(),
      place: 1,
      limitMs: 140 * 60_000,
    })
    const message = renderFleetIncidentMessage(
      claimFor(incident!, 'alert'),
      { squadName: 'Ficus', slotAgents: new Map([[passedOver.agentId, 'Alder']]) },
      later
    )
    expect(message.subject).toBe('Squad Ficus: one agent waiting 2h 20m for heavy-work slot')
    expect(message.content).toContain(
      'The line for the heavy-work slot in squad Ficus moves, but one agent has waited 2h 20m. Its place when it joined (1) and the priority of other work explain at most 2h 20m.'
    )
    expect(message.content).toContain(`Waiting: [Alder ${passedOver.agentId.slice(0, 8)}]`)
  })
})

/** A day on which agents join the line and get their slot at given times, read once a minute like in production. */
const at = (time: string) => new Date(`2026-12-27T${time}:00Z`)
const clock = (date: Date) => date.toISOString().slice(11, 16)

async function playLine(input: {
  from: string
  to: string
  waits: { joined: string; granted?: string }[]
  onReading?: (now: Date, oldestQueuedAt: Date | undefined) => void
}): Promise<string[]> {
  const mine = await squad(null)
  const [pool] = await db.select().from(slotPools).where(eq(slotPools.squadId, mine))
  const line = await Promise.all(input.waits.map(async (wait) => ({ ...wait, agentId: await agent(mine) })))
  const active: string[] = []
  for (let now = at(input.from); now <= at(input.to); now = new Date(now.getTime() + 60_000)) {
    const minute = clock(now)
    for (const wait of line.filter((wait) => wait.joined === minute))
      await db.insert(slotWaiters).values({ poolId: pool!.id, ownerAgentId: wait.agentId, queuedAt: now })
    for (const wait of line.filter((wait) => wait.granted === minute)) {
      // Two units: the holder that got its slot first gives it back.
      if (active.length === 2)
        await db
          .update(slotClaims)
          .set({ status: 'released', endedAt: now, terminalReason: 'released' })
          .where(eq(slotClaims.id, active.shift()!))
      const [claim] = await db
        .insert(slotClaims)
        .values({
          poolId: pool!.id,
          ownerAgentId: wait.agentId,
          claimedAt: now,
          expiresAt: new Date(now.getTime() + 24 * 60 * 60_000),
        })
        .returning()
      active.push(claim!.id)
      await db
        .update(slotWaiters)
        .set({ status: 'granted', resultingClaimId: claim!.id, endedAt: now, terminalReason: 'granted' })
        .where(eq(slotWaiters.ownerAgentId, wait.agentId))
    }
    if (input.onReading) {
      const reading = (await readSlotQueues(now)).find((row) => row.poolId === pool!.id)
      input.onReading(now, reading && new Date(reading.details.oldestQueuedAt))
    }
    await reconcileSlotCapacityWaits({ now })
    const ids = (await incidentsOf(mine)).incidents.map((row) => row.id)
    if (ids.length) await new FleetIncidentNotifier().drain({ now, incidentIds: ids })
  }
  const { notices } = await incidentsOf(mine)
  return notices
    .filter((row) => row.status === 'delivered')
    .sort((a, b) => a.deliveredAt!.getTime() - b.deliveredAt!.getTime() || (a.audience < b.audience ? 1 : -1))
    .map((row) => `${clock(row.deliveredAt!)} ${row.kind} ${row.audience}`)
}

describe('notices of a line over time', () => {
  test('the night of December 27, 2026: ten notices under the old rule, none now', async () => {
    // Under the old rule a line was "waiting" while its oldest waiter had waited an hour. That gives when the
    // reported waiters joined and got their slot. Two grants before the first of them are assumed: slots were
    // granted all the time, but the notices do not show those.
    const waits = [
      { joined: '00:50', granted: '01:15' },
      { joined: '00:54', granted: '02:20' },
      { joined: '01:20', granted: '01:50' },
      { joined: '01:25', granted: '02:42' },
      { joined: '01:44', granted: '02:46' },
      { joined: '01:59', granted: '03:23' },
      { joined: '02:26', granted: '03:32' },
      { joined: '02:50' },
    ]
    const old: string[] = []
    const left = await playLine({
      from: '00:50',
      to: '03:45',
      waits,
      onReading: (now, oldest) => {
        const waiting = oldest !== undefined && now.getTime() - oldest.getTime() >= 60 * 60_000
        if (waiting !== (old.length % 2 === 1)) old.push(`${waiting ? 'waiting' : 'moving'} ${clock(now)}`)
      },
    })
    expect(old).toEqual([
      'waiting 01:54',
      'moving 02:20',
      'waiting 02:25',
      'moving 02:42',
      'waiting 02:44',
      'moving 02:46',
      'waiting 02:59',
      'moving 03:23',
      'waiting 03:26',
      'moving 03:32',
    ])
    expect(left).toEqual([])
  }, 60_000)

  test('a line that stands still is one notice and one end, whatever short grant comes between', async () => {
    const left = await playLine({
      from: '01:00',
      to: '06:30',
      waits: [
        { joined: '01:00', granted: '02:46' },
        { joined: '01:55', granted: '03:50' },
        { joined: '02:10', granted: '05:00' },
        { joined: '02:20', granted: '05:20' },
        { joined: '04:30', granted: '05:40' },
        { joined: '05:10', granted: '06:00' },
        { joined: '05:50', granted: '06:20' },
      ],
    })
    // Still from 01:00, reported 50 minutes later, and people hear 15 minutes after the manager. The grants at
    // 02:46 and 03:50 change nothing. The line moves from 05:00 on, which has lasted 50 minutes at 05:50.
    expect(left).toEqual(['01:50 alert manager', '02:05 alert human', '05:50 recovery manager', '05:50 recovery human'])
  }, 60_000)

  test('people hear of it only once the line stands still again, not while it moves', async () => {
    const left = await playLine({
      from: '01:00',
      to: '03:30',
      waits: [
        { joined: '01:00', granted: '01:55' },
        // Joins right after the grant, when nobody is left: still the same period.
        { joined: '01:57', granted: '03:10' },
      ],
    })
    expect(left).toEqual(['01:50 alert manager', '03:01 alert human'])
  }, 60_000)

  test('the end says when the line began to move and how long the wait was', async () => {
    const mine = await squad(null)
    const holders = [await hold(mine), await hold(mine)]
    const now = new Date()
    for (const holder of holders) await grantedAgo(holder.claimId, now, 90)
    await queue(mine, now, 61)
    await reconcileSlotCapacityWaits({ now })
    await releaseSlot(mine, POOL, holders[0]!.agentId, holders[0]!.claimId)
    const moved = new Date(now.getTime() + 2 * 60_000)
    await reconcileSlotCapacityWaits({ now: moved })
    expect((await incidentsOf(mine)).incidents[0]!.resolvedAt).toBeNull()
    const end = new Date(moved.getTime() + LINE_LIMIT_MIN * 60_000)
    await reconcileSlotCapacityWaits({ now: end })
    const [resolved] = (await incidentsOf(mine)).incidents
    expect(resolved!.resolvedAt).toEqual(end)
    const recovery = renderFleetIncidentMessage(claimFor(resolved!, 'recovery'), { squadName: 'Ficus' }, end)
    expect(recovery.subject).toBe('Squad Ficus: heavy-work slot line is moving again')
    expect(recovery.content).toStartWith(
      `The line for the heavy-work slot in squad Ficus has been moving again since ${moved.toISOString().slice(0, 16).replace('T', ' ')} UTC, after a wait of 1h 3m.`
    )
  })
})

describe('describeSlotCapacityWait', () => {
  const base = {
    poolKey: POOL,
    queuedCount: 3,
    oldestQueuedAt: new Date().toISOString(),
    stillSince: new Date().toISOString(),
    claimTimeoutMs: TIMEOUT_MS,
    capacity: 2,
    hostShared: true,
    holderCount: 0,
    holders: [],
  }

  test('names the reason from counts alone', () => {
    expect(
      describeSlotCapacityWait({
        ...base,
        activeCount: 0,
        hostCapacity: 2,
        hostActiveCount: 2,
        hostHeldByOtherSquads: 2,
      }).summary
    ).toBe("The machine host's budget for host-shared pools is full: other squads hold 2 of its 2 units.")
    expect(
      describeSlotCapacityWait({
        ...base,
        activeCount: 2,
        hostCapacity: 2,
        hostActiveCount: 2,
        hostHeldByOtherSquads: 0,
      }).code
    ).toBe('slot-held-by-squad')
    // Free capacity with a standing queue is the one case that needs an operator.
    const stuck = describeSlotCapacityWait({ ...base, activeCount: 0, hostCapacity: 2, hostActiveCount: 0 })
    expect(stuck.code).toBe('slot-queue-not-granted')
    expect(stuck.remediation).toContain('operator')
  })
})
