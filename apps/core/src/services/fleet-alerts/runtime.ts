import { eq } from 'drizzle-orm'
import type { ProviderRoute } from '@ficus/shared/provider-health'
import { createLogger } from '../../lib/infra/logger'
import { db } from '../../db'
import { agentTypes, modelTiers, type FleetIncidentKind } from '../../db/schema'
import { tryGetModelRuntime } from '../agent'
import { readAccountStore } from '../agent/account-store'
import { providerHealth } from '../provider-health/registry'
import { buildProviderChains } from './provider-chains'
export { buildProviderChains } from './provider-chains'
import { listRunActivity } from '../execution/session-state'
import { getSquadDemandSnapshots } from './demand'
import { reconcileDeadFleet } from './dead-fleet'
import { FleetIncidentNotifier } from './notifier'
import { reconcileProviderHealthRecords } from './provider-health-reconciler'
import { reconcileSandboxOverload } from './sandbox-overload'
import { reconcileSlotCapacityWaits } from './slot-capacity'
import { SnapshotTimeLimitError } from './snapshot-time-limit'
import type { ProviderHealthRecord } from '@ficus/shared/provider-health'

const log = createLogger('fleet-alert-runtime')
const DEFAULT_INTERVAL_MS = 60_000

type IntervalHandle = ReturnType<typeof setInterval> | number

interface FleetAlertRuntimeDeps {
  intervalMs?: number
  now?: () => Date
  getEnabledChains?: () => Promise<readonly (readonly ProviderRoute[])[]>
  getHealth?: () => { records: readonly ProviderHealthRecord[] }
  getDemand?: typeof getSquadDemandSnapshots
  reconcileProvider?: typeof reconcileProviderHealthRecords
  reconcileDeadFleet?: typeof reconcileDeadFleet
  reconcileSandboxOverload?: (input: { now: Date }) => Promise<void>
  reconcileSlotCapacity?: (input: { now: Date }) => Promise<void>
  drainNotifications?: (input: { now: Date; holdAlertsOf?: FleetIncidentKind }) => Promise<void>
  setIntervalFn?: (callback: () => void, intervalMs: number) => IntervalHandle
  clearIntervalFn?: (handle: IntervalHandle) => void
}

async function getEnabledProviderChains(): Promise<ProviderRoute[][]> {
  const rows = await db
    .select({ model: agentTypes.model, tier: agentTypes.tier, tierChain: modelTiers.chain })
    .from(agentTypes)
    .leftJoin(modelTiers, eq(agentTypes.tier, modelTiers.slug))
    .where(eq(agentTypes.disabled, false))
  const chainSpecs = rows
    .map((row) => row.model.trim() || row.tierChain?.trim() || process.env.DEFAULT_MODEL?.trim() || '')
    .filter(Boolean)
  const runtime = tryGetModelRuntime()
  return buildProviderChains(
    chainSpecs,
    readAccountStore(),
    (provider) => runtime?.hasConfiguredAuth(provider) ?? false
  )
}

export class FleetAlertRuntime {
  private readonly intervalMs: number
  private readonly now: () => Date
  private readonly getEnabledChains: () => Promise<readonly (readonly ProviderRoute[])[]>
  private readonly getHealth: () => { records: readonly ProviderHealthRecord[] }
  private readonly getDemand: typeof getSquadDemandSnapshots
  private readonly reconcileProvider: typeof reconcileProviderHealthRecords
  private readonly reconcileDeadFleetFn: typeof reconcileDeadFleet
  private readonly reconcileSandboxOverloadFn: (input: { now: Date }) => Promise<void>
  private readonly reconcileSlotCapacityFn: (input: { now: Date }) => Promise<void>
  private readonly drainNotifications: (input: { now: Date; holdAlertsOf?: FleetIncidentKind }) => Promise<void>
  private readonly setIntervalFn: (callback: () => void, intervalMs: number) => IntervalHandle
  private readonly clearIntervalFn: (handle: IntervalHandle) => void
  private readonly startedAt: Date
  private timer?: IntervalHandle
  private running?: Promise<void>

  constructor(deps: FleetAlertRuntimeDeps = {}) {
    this.intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS
    this.now = deps.now ?? (() => new Date())
    this.getEnabledChains = deps.getEnabledChains ?? getEnabledProviderChains
    this.getHealth = deps.getHealth ?? (() => ({ records: providerHealth.snapshotRecords() }))
    this.getDemand = deps.getDemand ?? ((input) => getSquadDemandSnapshots({ ...input, runs: listRunActivity() }))
    this.reconcileProvider = deps.reconcileProvider ?? reconcileProviderHealthRecords
    this.reconcileDeadFleetFn = deps.reconcileDeadFleet ?? reconcileDeadFleet
    this.reconcileSandboxOverloadFn = deps.reconcileSandboxOverload ?? ((input) => reconcileSandboxOverload(input))
    this.reconcileSlotCapacityFn = deps.reconcileSlotCapacity ?? ((input) => reconcileSlotCapacityWaits(input))
    this.drainNotifications = deps.drainNotifications ?? ((input) => new FleetIncidentNotifier().drain(input))
    this.setIntervalFn = deps.setIntervalFn ?? setInterval
    this.clearIntervalFn = deps.clearIntervalFn ?? clearInterval
    this.startedAt = this.now()
  }

  start(): void {
    if (this.timer !== undefined) return
    void this.tick()
    this.timer = this.setIntervalFn(() => void this.tick(), this.intervalMs)
  }

  async stop(): Promise<void> {
    if (this.timer !== undefined) this.clearIntervalFn(this.timer)
    this.timer = undefined
    await this.running
  }

  private tick(): Promise<void> {
    if (this.running) return this.running
    this.running = this.runOnce()
      .catch((error) => log.error('Fleet alert reconciliation failed:', error))
      .finally(() => {
        this.running = undefined
      })
    return this.running
  }

  private async runOnce(): Promise<void> {
    const now = this.now()
    const [enabledChains, demand] = await Promise.all([this.getEnabledChains(), this.readDemand(now)])
    const health = this.getHealth()
    await Promise.all([
      this.reconcileProvider({ ...health, enabledChains, now }),
      demand && this.reconcileDeadFleetFn({ demand, records: health.records, now, coldStartAt: this.startedAt }),
      // Box probes must never hold back provider/dead-fleet alerts or delivery.
      this.reconcileSandboxOverloadFn({ now }).catch((error) =>
        log.warn('Sandbox overload reconciliation failed:', error)
      ),
      this.reconcileSlotCapacityFn({ now }).catch((error) => log.warn('Slot capacity reconciliation failed:', error)),
    ])
    // Without a snapshot nobody knows whether an open stall is over, so its alerts wait for the next one.
    await this.drainNotifications(demand ? { now } : { now, holdAlertsOf: 'squad_dead_fleet' })
  }

  /** Undefined when the snapshot hit its time limit: this round then skips the stall check only. */
  private async readDemand(now: Date) {
    try {
      return await this.getDemand({ now })
    } catch (error) {
      if (!(error instanceof SnapshotTimeLimitError)) throw error
      log.warn(`Squad stall check skipped this round: ${error.message}`)
      return undefined
    }
  }
}

export const fleetAlertRuntime = new FleetAlertRuntime()
