import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { LocalDeployment, SandboxPressure } from '@ficus/shared'
import type { LocalDeploymentRestartDeferral } from './local-deployment-stop-reason'
import { LocalDeploymentHealthUnavailableError } from './local-deployment-health'
import {
  configureLocalDeploymentOverloadBackoff,
  drainLocalDeploymentRecoveries,
  onLocalDeploymentRecoveryDecision,
  reconcileLocalDeploymentHealth,
  stopLocalDeploymentHealthPoller,
  type LocalDeploymentRecoveryDecision,
} from './local-deployment-health-poller'

const calm: SandboxPressure = { cpus: 8, load: [2, 2, 2], memTotalMb: 32_000, memAvailableMb: 16_000 }
const overloaded: SandboxPressure = { ...calm, load: [27, 22, 14] }
const policy = { maxDeferrals: 2, maxDeferralWindowMs: 10 * 60_000, baseDelayMs: 60_000, maxDelayMs: 120_000 }

function deployment(status: LocalDeployment['status']): LocalDeployment {
  return {
    id: 'app-1',
    squadId: 'squad-1',
    sandboxId: 'squad_squad-1',
    name: 'web',
    port: 5173,
    targetHost: '127.0.0.1',
    urlPathOrHost: '/apps/app-1',
    visibility: 'private',
    mode: 'managed',
    status,
    keepSandboxAlive: true,
    command: 'bun run dev',
    restartPolicy: 'always',
    restartCount: 0,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  } as LocalDeployment
}

describe('local deployment health poller overload backoff', () => {
  let now: number
  let decisions: LocalDeploymentRecoveryDecision[]
  let unsubscribe: () => void

  beforeEach(() => {
    now = 1_000_000
    decisions = []
    configureLocalDeploymentOverloadBackoff({ policy, now: () => now })
    unsubscribe = onLocalDeploymentRecoveryDecision((_id, decision) => decisions.push(decision))
  })

  afterEach(async () => {
    unsubscribe()
    await stopLocalDeploymentHealthPoller()
    configureLocalDeploymentOverloadBackoff()
  })

  function harness(
    statuses: () => LocalDeployment['status'],
    pressure: () => SandboxPressure | undefined,
    options: {
      readMs?: number
      healthUnavailable?: boolean
      shape?: (app: LocalDeployment) => LocalDeployment
    } = {}
  ) {
    const restarts: string[] = []
    const pressureReads: string[] = []
    /** What the poller showed on the app: a deferral, or null when it removed the note. */
    const notes: Array<LocalDeploymentRestartDeferral | null> = []
    const tick = async () => {
      const restartsBefore = restarts.length
      const current = (options.shape ?? ((app) => app))(deployment(statuses()))
      await reconcileLocalDeploymentHealth({
        listLiveLocalDeployments: async () => [current],
        refreshLocalDeploymentHealth: async () => {
          if (options.healthUnavailable) throw new LocalDeploymentHealthUnavailableError()
          return current
        },
        restartManagedLocalDeployment: async (id) => {
          restarts.push(id)
          return current
        },
        readSandboxPressure: async (sandboxId) => {
          pressureReads.push(sandboxId)
          // A real read takes time; the deferral must still land on the tick it is due.
          now += options.readMs ?? 0
          return pressure()
        },
        recordRestartDeferral: async (app, deferral) => {
          expect(app.id).toBe('app-1')
          // A note is always removed before the restart it was holding off.
          if (deferral === null) expect(restarts.length).toBe(restartsBefore)
          notes.push(deferral)
        },
      })
      await drainLocalDeploymentRecoveries()
    }
    return { restarts, pressureReads, notes, tick }
  }

  it('restarts an unhealthy app right away on a box that is not overloaded', async () => {
    const h = harness(
      () => 'unhealthy',
      () => calm
    )
    await h.tick()
    expect(h.restarts).toEqual(['app-1'])
    expect(decisions).toEqual([{ kind: 'restart' }])
  })

  it('restarts as before when the box has no pressure reading', async () => {
    const h = harness(
      () => 'unhealthy',
      () => undefined
    )
    await h.tick()
    expect(h.restarts).toEqual(['app-1'])
  })

  it('defers restarts with growing delays while overloaded, then restarts once the budget runs out', async () => {
    const h = harness(
      () => 'unhealthy',
      () => overloaded
    )
    await h.tick()
    expect(h.restarts).toEqual([])
    expect(decisions).toEqual([{ kind: 'overload_backoff', deferral: 1, maxDeferrals: 2, retryAfterMs: 60_000 }])
    expect(h.notes).toEqual([{ deferral: 1, maxDeferrals: 2, retryAfterMs: 60_000 }])

    // Inside the deferral delay the poller does not even probe the box again.
    now += 30_000
    await h.tick()
    expect(h.pressureReads).toHaveLength(1)

    now += 30_000
    await h.tick()
    expect(h.restarts).toEqual([])
    expect(decisions.at(-1)).toEqual({ kind: 'overload_backoff', deferral: 2, maxDeferrals: 2, retryAfterMs: 120_000 })
    expect(h.notes.at(-1)).toEqual({ deferral: 2, maxDeferrals: 2, retryAfterMs: 120_000 })

    // A tick before the 120s deferral is due does not probe again.
    now += 90_000
    await h.tick()
    expect(h.pressureReads).toHaveLength(2)

    // Still overloaded, but the bounded budget is spent: a dead app is recovered anyway.
    now += 30_000
    await h.tick()
    expect(h.restarts).toEqual(['app-1'])
    expect(decisions.at(-1)).toEqual({ kind: 'restart', afterOverloadDeferrals: 2 })
    // The exhausted budget ends the episode: the note comes off before the restart.
    expect(h.notes).toEqual([
      { deferral: 1, maxDeferrals: 2, retryAfterMs: 60_000 },
      { deferral: 2, maxDeferrals: 2, retryAfterMs: 120_000 },
      null,
    ])
  })

  it('restarts once the overload clears, and a healthy app ends the episode', async () => {
    let pressure = overloaded
    let status: LocalDeployment['status'] = 'unhealthy'
    const h = harness(
      () => status,
      () => pressure
    )
    await h.tick()
    expect(decisions.at(-1)?.kind).toBe('overload_backoff')

    pressure = calm
    now += 60_000
    await h.tick()
    expect(h.restarts).toEqual(['app-1'])
    expect(decisions.at(-1)).toEqual({ kind: 'restart' })
    expect(h.notes).toEqual([{ deferral: 1, maxDeferrals: 2, retryAfterMs: 60_000 }, null])

    // The app came back; a later overload starts a fresh, full budget.
    status = 'running'
    now += 60_000
    await h.tick()
    status = 'unhealthy'
    pressure = overloaded
    now += 60_000
    await h.tick()
    expect(decisions.at(-1)).toEqual({ kind: 'overload_backoff', deferral: 1, maxDeferrals: 2, retryAfterMs: 60_000 })
  })

  it('a slow but working app that recovers during the backoff is never restarted', async () => {
    let status: LocalDeployment['status'] = 'unhealthy'
    const h = harness(
      () => status,
      () => overloaded
    )
    await h.tick()
    status = 'running'
    now += 60_000
    await h.tick()
    now += 60_000
    await h.tick()
    expect(h.restarts).toEqual([])
    expect(decisions).toEqual([{ kind: 'overload_backoff', deferral: 1, maxDeferrals: 2, retryAfterMs: 60_000 }])
    // Healthy again: the note is removed once, and healthy ticks after that write nothing.
    expect(h.notes).toEqual([{ deferral: 1, maxDeferrals: 2, retryAfterMs: 60_000 }, null])
  })

  it('with the production policy and 30s ticks, retries on the due ticks and restarts 7.5 minutes after the first deferral', async () => {
    configureLocalDeploymentOverloadBackoff({ now: () => now })
    const h = harness(
      () => 'unhealthy',
      () => overloaded,
      { readMs: 100 }
    )
    const start = now
    const attempts: number[] = []
    for (let elapsed = 0; elapsed <= 600_000 && h.restarts.length === 0; elapsed += 30_000) {
      // Ticks drift a little either way: the poll interval is not exact.
      now = start + elapsed + (elapsed % 60_000 === 0 ? 400 : -400)
      const reads = h.pressureReads.length
      await h.tick()
      if (h.pressureReads.length > reads) attempts.push(Math.round(elapsed / 1000))
    }
    expect(attempts).toEqual([0, 30, 90, 210, 450])
    expect(decisions.at(-1)).toEqual({ kind: 'restart', afterOverloadDeferrals: 4 })
  })

  it('defers a crashed app the same way as an unhealthy one', async () => {
    const h = harness(
      () => 'crashed',
      () => overloaded
    )
    await h.tick()
    expect(h.restarts).toEqual([])
    expect(decisions).toEqual([{ kind: 'overload_backoff', deferral: 1, maxDeferrals: 2, retryAfterMs: 60_000 }])
  })

  it('defers when the health observation itself is unavailable on an overloaded box', async () => {
    const h = harness(
      () => 'running',
      () => overloaded,
      { healthUnavailable: true }
    )
    await h.tick()
    expect(h.restarts).toEqual([])
    expect(decisions.at(-1)?.kind).toBe('overload_backoff')
  })

  it('ends the episode when the app leaves automatic recovery, so a later overload gets a full budget', async () => {
    let policy: LocalDeployment['restartPolicy'] = 'always'
    const h = harness(
      () => 'unhealthy',
      () => overloaded,
      { shape: (app) => ({ ...app, restartPolicy: policy }) }
    )
    await h.tick()
    now += 60_000
    await h.tick()
    expect(decisions.at(-1)).toMatchObject({ kind: 'overload_backoff', deferral: 2 })
    policy = 'never'
    now += 120_000
    await h.tick()
    policy = 'always'
    now += 30_000
    await h.tick()
    expect(decisions.at(-1)).toEqual({ kind: 'overload_backoff', deferral: 1, maxDeferrals: 2, retryAfterMs: 60_000 })
  })

  it('removes a deferral note left by an earlier Core process once the app is healthy', async () => {
    const noted = {
      reason: 'oom_kernel' as const,
      detail:
        'Restart deferred: box overloaded (deferral 2 of 4); next try in about 60 seconds. ' +
        'Killed by the kernel OOM killer: the box reached its memory limit.',
      exitCode: 137,
      at: new Date(0).toISOString(),
    }
    let lastStop: LocalDeployment['lastStop'] = noted
    const h = harness(
      () => 'running',
      () => calm,
      { shape: (app) => ({ ...app, lastStop }) }
    )
    await h.tick()
    expect(h.notes).toEqual([null])

    // A healthy app whose stop carries no note costs no write.
    lastStop = { ...noted, detail: 'Killed by the kernel OOM killer: the box reached its memory limit.' }
    await h.tick()
    expect(h.notes).toEqual([null])
  })
})
