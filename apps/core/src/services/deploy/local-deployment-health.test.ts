import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq, like, sql } from 'drizzle-orm'
import net from 'node:net'
import http from 'node:http'
import type { LocalDeployment, LocalDeploymentLastStop, LocalDeploymentMemoryGroup } from '@ficus/shared'
import {
  db,
  squads,
  localDeployments,
  machineBoxes,
  setDatabaseQueryObserverForTest,
  withDedicatedDbTransaction,
} from '../../db'
import { Squad } from '../../entities/Squad'
import {
  archiveLocalDeploymentRecord,
  createLocalDeployment,
  getLocalDeployment,
  updateLocalDeploymentRecord,
} from './local-deployment-service'
import {
  probeLocalDeploymentHttp,
  CRASH_STATE_READ_TIMEOUT_MS,
  configureLocalDeploymentHealthDependencies,
  refreshLocalDeploymentHealth,
  restartManagedLocalDeployment,
  startManagedLocalDeployment,
  stopManagedLocalDeployment,
  stopLocalDeploymentReadinessChecks,
  restartManagedLocalDeploymentsForSandbox,
  stopLocalDeploymentsForSandbox,
} from './local-deployment-health'
import { drainLocalDeploymentHealthObservations } from './local-deployment-observation'
import {
  LocalDeploymentLaunchFailedError,
  ownedLocalDeploymentSessionName,
} from './local-deployment-process-supervisor'
import { TmuxServerUnreachableError } from '../sandbox/tmux'
import { clearBoxMigrating, deleteMachine, fenceBoxForMigration, insertMachine } from '../machines/queries'

function runFixture(localDeploymentId: string) {
  const runId = crypto.randomUUID()
  return { managedRunId: runId, processId: ownedLocalDeploymentSessionName({ localDeploymentId, runId }) }
}

class FakeSupervisor {
  sessions = new Map<string, boolean>()
  starts: Array<{
    localDeploymentId: string
    sandboxId: string
    command: string
    cwd?: string | null
    port: number
    runId?: string
    runtimeIdentity?: string | null
  }> = []
  runtimeIdentity: string | null = 'c'.repeat(64)

  async readRuntimeIdentity(): Promise<string | null> {
    return this.runtimeIdentity
  }

  async hasSession(_sandboxId: string, processId: string): Promise<boolean> {
    return this.sessions.get(processId) ?? false
  }

  failStartsFor = new Set<string>()

  stops: string[] = []
  stopRequests: Array<string | undefined> = []

  async stopLocalDeployment(
    _sandboxId: string,
    processId: string,
    _options?: { localDeploymentId?: string; request?: string; signal?: AbortSignal }
  ): Promise<LocalDeploymentLastStop | null> {
    this.stops.push(processId)
    this.stopRequests.push(_options?.request)
    return this.previousStop
  }

  async startManagedLocalDeployment(args: {
    localDeploymentId: string
    sandboxId: string
    command: string
    cwd?: string | null
    port: number
    runId?: string
    stopRequest?: string
  }): Promise<{
    processId: string
    memoryGroup: LocalDeploymentMemoryGroup | null
    previousStop: LocalDeploymentLastStop | null
  }> {
    this.starts.push(args)
    if (this.failStartsFor.has(args.localDeploymentId)) throw new LocalDeploymentLaunchFailedError()
    return {
      processId: ownedLocalDeploymentSessionName({ localDeploymentId: args.localDeploymentId, runId: args.runId! }),
      memoryGroup: this.memoryGroup,
      previousStop: this.previousStop,
    }
  }

  memoryGroup: LocalDeploymentMemoryGroup | null = null
  previousStop: LocalDeploymentLastStop | null = null
  /** What the box's launcher recorded; `undefined` makes the read fail. */
  boxState: { lastStop: LocalDeploymentLastStop | null; memoryGroup: LocalDeploymentMemoryGroup | null } | undefined = {
    lastStop: null,
    memoryGroup: null,
  }

  stateReads: Array<AbortSignal | undefined> = []
  /** Never answers until aborted, like a command on a stalled box. */
  stallStateRead = false

  async readLocalDeploymentState(_sandboxId: string, _id: string, signal?: AbortSignal) {
    this.stateReads.push(signal)
    if (this.stallStateRead)
      return new Promise<never>((_resolve, reject) =>
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      )
    if (!this.boxState) throw new Error('box unreachable')
    return this.boxState
  }
}

describe('localDeployment health', () => {
  let testPrefix: string
  let supervisor: FakeSupervisor
  let connectResult: boolean
  const connectCalls: Array<{ host: string; port: number }> = []

  beforeEach(() => {
    testPrefix = `local-deployment-health-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    supervisor = new FakeSupervisor()
    connectResult = false
    connectCalls.length = 0
    configureLocalDeploymentHealthDependencies({
      probeLocalDeploymentHttp: async (host, port) => {
        connectCalls.push({ host, port })
        return connectResult
      },
      ensureSquadSandbox: async () => '/workspace',
      resolveLocalDeploymentTarget: async () => ({ host: 'localhost', port: 45173 }),
      supervisor: supervisor as any,
    })
  })

  afterEach(async () => {
    await stopLocalDeploymentReadinessChecks()
    configureLocalDeploymentHealthDependencies()
    await db.delete(squads).where(like(squads.name, `${testPrefix}%`))
  })

  async function createTestSquad(name: string): Promise<Squad> {
    const [row] = await db
      .insert(squads)
      .values({ name: `${testPrefix}-${name}`, purpose: 'LocalDeployment health test squad' })
      .returning()
    return new Squad(row)
  }

  it('marks a healthy attached localDeployment running when HTTP readiness succeeds', async () => {
    connectResult = true
    const squad = await createTestSquad('attached')
    const localDeployment = await createLocalDeployment(squad, { name: 'web', port: 5173, mode: 'attached' })

    const refreshed = await refreshLocalDeploymentHealth(localDeployment.id)

    expect(refreshed.status).toBe('running')
    expect(refreshed.keepSandboxAlive).toBe(true)
    expect(connectCalls).toEqual([{ host: 'localhost', port: 45173 }])
  })

  it('does not resurrect a stopped row from an older health snapshot', async () => {
    connectResult = true
    const squad = await createTestSquad('prefetched')
    const localDeployment = await createLocalDeployment(squad, { name: 'web', port: 5173, mode: 'attached' })

    // A poller snapshot can race an explicit stop. A late probe must not undo it.
    await updateLocalDeploymentRecord(localDeployment.id, { status: 'stopped' })

    const refreshed = await refreshLocalDeploymentHealth(localDeployment)

    expect(connectCalls).toEqual([{ host: 'localhost', port: 45173 }])
    expect(refreshed.status).toBe('stopped')
  })

  it('marks a managed localDeployment crashed when tmux session is gone and health fails', async () => {
    connectResult = false
    const squad = await createTestSquad('crashed')
    const localDeployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })
    await updateLocalDeploymentRecord(localDeployment.id, {
      status: 'running',
      processId: 'tau-local-deployment-deadbeef',
    })
    supervisor.sessions.set('tau-local-deployment-deadbeef', false)

    const refreshed = await refreshLocalDeploymentHealth(localDeployment.id)

    expect(refreshed.status).toBe('crashed')
    expect(refreshed.keepSandboxAlive).toBe(false)
  })

  it('records the kill its launcher wrote down when a crashed app is found', async () => {
    const squad = await createTestSquad('oom')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })
    await updateLocalDeploymentRecord(deployment.id, {
      ...runFixture(deployment.id),
      status: 'running',
      processId: 'gone',
    })
    supervisor.boxState = {
      lastStop: {
        reason: 'oom_kernel',
        detail: 'Killed by the kernel OOM killer: the box reached its memory limit.',
        exitCode: 137,
        at: '2026-11-30T02:32:46.000Z',
      },
      memoryGroup: { state: 'isolated', detail: null },
    }
    const refreshed = await refreshLocalDeploymentHealth(deployment.id)
    expect(refreshed.status).toBe('crashed')
    expect(refreshed.lastStop).toEqual(supervisor.boxState.lastStop)
    expect(refreshed.memoryGroup).toEqual({ state: 'isolated', detail: null })
    // It is stored, so every view of the app shows it.
    expect((await getLocalDeployment(deployment.id))?.lastStop?.reason).toBe('oom_kernel')
  })

  it('says the launcher died with the app when a crashed app left no record', async () => {
    const squad = await createTestSquad('lost')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })
    await updateLocalDeploymentRecord(deployment.id, {
      ...runFixture(deployment.id),
      status: 'running',
      processId: 'gone',
    })
    const refreshed = await refreshLocalDeploymentHealth(deployment.id)
    expect(refreshed.status).toBe('crashed')
    expect(refreshed.lastStop).toMatchObject({ reason: 'session_lost', exitCode: null })
  })

  it('reads how a crashed app ended once, and never restamps or replaces it on later ticks', async () => {
    const squad = await createTestSquad('read-once')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })
    await updateLocalDeploymentRecord(deployment.id, {
      ...runFixture(deployment.id),
      status: 'running',
      processId: 'gone',
    })
    const first = await refreshLocalDeploymentHealth(deployment.id)
    expect(first.lastStop?.reason).toBe('session_lost')
    expect(supervisor.stateReads).toHaveLength(1)
    await new Promise((resolve) => setTimeout(resolve, 5))
    const second = await refreshLocalDeploymentHealth(deployment.id)
    expect(second.status).toBe('crashed')
    expect(supervisor.stateReads).toHaveLength(1)
    expect(second.lastStop).toEqual(first.lastStop)
  })

  it('bounds the read of a crashed app on a stalled box and still records the crash', async () => {
    const squad = await createTestSquad('stalled')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })
    await updateLocalDeploymentRecord(deployment.id, {
      ...runFixture(deployment.id),
      status: 'running',
      processId: 'gone',
    })
    supervisor.stallStateRead = true
    const startedAt = Date.now()
    const refreshed = await refreshLocalDeploymentHealth(deployment.id)
    expect(Date.now() - startedAt).toBeLessThan(CRASH_STATE_READ_TIMEOUT_MS + 2_000)
    expect(supervisor.stateReads[0]?.aborted).toBe(true)
    expect(refreshed.status).toBe('crashed')
    expect(refreshed.lastStop).toBeNull()
  })

  it('still marks the app crashed when its record cannot be read', async () => {
    const squad = await createTestSquad('unreadable')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })
    await updateLocalDeploymentRecord(deployment.id, {
      ...runFixture(deployment.id),
      status: 'running',
      processId: 'gone',
    })
    supervisor.boxState = undefined
    const refreshed = await refreshLocalDeploymentHealth(deployment.id)
    expect(refreshed.status).toBe('crashed')
    expect(refreshed.lastStop).toBeNull()
  })

  it('does not treat an accepting forward with no upstream as app readiness', async () => {
    // Models SSH -L: the local accept happens before opening the remote channel.
    const sockets = new Set<net.Socket>()
    const forward = net.createServer((socket) => {
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
      socket.end()
    })
    await new Promise<void>((resolve) => forward.listen(0, '127.0.0.1', resolve))
    try {
      const port = (forward.address() as net.AddressInfo).port
      expect(await probeLocalDeploymentHttp('127.0.0.1', port)).toBe(false)
    } finally {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => forward.close(() => resolve()))
    }
  })

  it('requires an HTTP response, accepts auth/route responses, and rejects server failures', async () => {
    let status = 200
    const app = http.createServer((_req, res) => {
      res.writeHead(status)
      res.end('fixture')
    })
    await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve))
    try {
      const port = (app.address() as net.AddressInfo).port
      for (const code of [200, 401, 404]) {
        status = code
        expect(await probeLocalDeploymentHttp('127.0.0.1', port)).toBe(true)
      }
      status = 503
      expect(await probeLocalDeploymentHttp('127.0.0.1', port)).toBe(false)
    } finally {
      app.closeAllConnections()
      await new Promise<void>((resolve) => app.close(() => resolve()))
    }
  })

  it('detects process loss even when a tunnel or unrelated app accepts the port', async () => {
    connectResult = true
    const squad = await createTestSquad('false-ready')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })
    await updateLocalDeploymentRecord(deployment.id, {
      ...runFixture(deployment.id),
      status: 'running',
      processId: 'gone',
    })
    const refreshed = await refreshLocalDeploymentHealth(deployment.id)
    expect(refreshed.status).toBe('crashed')
    expect(connectCalls).toHaveLength(0)
  })

  it('corrects stale running on box transport loss without claiming the app crashed', async () => {
    const squad = await createTestSquad('box-lost')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })
    await updateLocalDeploymentRecord(deployment.id, {
      ...runFixture(deployment.id),
      status: 'running',
      processId: 'old-session',
    })
    configureLocalDeploymentHealthDependencies({
      ensureSquadSandbox: async () => {
        throw new Error('secret transport diagnostic')
      },
    })
    await expect(refreshLocalDeploymentHealth(deployment.id)).rejects.toThrow('Sandbox unavailable')
    expect((await getLocalDeployment(deployment.id))?.status).toBe('unhealthy')
    expect(supervisor.starts).toHaveLength(0)
  })

  it('does not restart a stopped app after a stale poller decision', async () => {
    const squad = await createTestSquad('stopped')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })
    await updateLocalDeploymentRecord(deployment.id, { status: 'stopped', keepSandboxAlive: false })
    expect((await restartManagedLocalDeployment(deployment.id)).status).toBe('stopped')
    expect(supervisor.starts).toHaveLength(0)
  })

  it('rechecks stop intent after awaiting sandbox recovery', async () => {
    const squad = await createTestSquad('stop-during-ensure')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })
    configureLocalDeploymentHealthDependencies({
      supervisor: supervisor as any,
      ensureSquadSandbox: async () => {
        await updateLocalDeploymentRecord(deployment.id, { status: 'stopped', keepSandboxAlive: false })
        return '/workspace'
      },
    })
    expect((await restartManagedLocalDeployment(deployment.id)).status).toBe('stopped')
    expect(supervisor.starts).toHaveLength(0)
  })

  it('cleans up a newly launched session if a stop wins during launch', async () => {
    const squad = await createTestSquad('stop-during-start')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })
    const start = supervisor.startManagedLocalDeployment.bind(supervisor)
    supervisor.startManagedLocalDeployment = async (args) => {
      const result = await start(args)
      await updateLocalDeploymentRecord(deployment.id, { status: 'stopped', keepSandboxAlive: false })
      return result
    }
    expect((await restartManagedLocalDeployment(deployment.id)).status).toBe('stopped')
    expect(supervisor.stops).toHaveLength(1)
  })

  // An operator restart relaunches whatever the status and restart policy;
  // restartPolicy only governs automatic recovery (regression: policy never
  // returned the old crashed/stopped record without launching anything).
  for (const restartPolicy of ['always', 'never'] as const) {
    for (const status of ['running', 'unhealthy', 'crashed', 'stopped'] as const) {
      it(`explicit restart of a ${status} app with restartPolicy ${restartPolicy} relaunches it`, async () => {
        const squad = await createTestSquad(`explicit-${restartPolicy}-${status}`)
        const deployment = await createLocalDeployment(squad, {
          name: 'web',
          port: 5173,
          command: './run.sh up',
          restartPolicy,
        })
        const previous = runFixture(deployment.id)
        await updateLocalDeploymentRecord(deployment.id, { status, ...previous })

        const restarted = await restartManagedLocalDeployment(deployment.id, { explicit: true })

        expect(supervisor.starts).toEqual([
          expect.objectContaining({
            localDeploymentId: deployment.id,
            command: './run.sh up',
            runId: restarted.managedRunId,
          }),
        ])
        expect(restarted).toMatchObject({ status: 'restarting', restartCount: 1, keepSandboxAlive: true })
        expect(supervisor.stops).toEqual([previous.processId])
        expect(restarted.processId).not.toBe(previous.processId)
        expect((await getLocalDeployment(deployment.id))?.status).toBe('restarting')
      })
    }
  }

  it('reserves a replacement after same-generation health changes during the verified stop', async () => {
    const squad = await createTestSquad('restart-after-health-write')
    const deployment = await createLocalDeployment(squad, {
      name: 'web',
      port: 5173,
      command: 'fixture',
      restartPolicy: 'never',
    })
    const previous = runFixture(deployment.id)
    await updateLocalDeploymentRecord(deployment.id, { status: 'running', ...previous })
    await db
      .update(localDeployments)
      .set({ updatedAt: new Date(1) })
      .where(eq(localDeployments.id, deployment.id))
    supervisor.sessions.set(previous.processId, true)
    connectResult = true
    const entered = Promise.withResolvers<void>()
    const finishStop = Promise.withResolvers<void>()
    supervisor.stopLocalDeployment = async (_sandboxId, processId) => {
      supervisor.stops.push(processId)
      entered.resolve()
      await finishStop.promise
      supervisor.sessions.delete(processId)
      return null
    }
    const restart = restartManagedLocalDeployment(deployment.id, { explicit: true })
    try {
      await entered.promise
      const observed = await refreshLocalDeploymentHealth(deployment.id)
      expect(observed).toMatchObject({ status: 'running', managedRunId: previous.managedRunId })
      expect(observed.updatedAt).not.toBe(new Date(1).toISOString())
      finishStop.resolve()
      expect(await restart).toMatchObject({ status: 'restarting', restartCount: 1 })
      expect(supervisor.stops).toEqual([previous.processId])
      expect(supervisor.starts).toHaveLength(1)
    } finally {
      finishStop.resolve()
      await restart
    }
  })

  it('reserves the initial never-policy launch despite a concurrent starting heartbeat', async () => {
    const squad = await createTestSquad('first-launch-heartbeat')
    const deployment = await createLocalDeployment(squad, {
      name: 'web',
      port: 5173,
      command: 'fixture',
      restartPolicy: 'never',
    })
    const writeQueued = Promise.withResolvers<void>()
    let start: Promise<LocalDeployment> | undefined
    try {
      await withDedicatedDbTransaction(async (tx) => {
        // Hold the same write a starting observation makes: only updatedAt
        // changes. Reservation reads the last committed row, then queues on it.
        await tx
          .update(localDeployments)
          .set({ updatedAt: new Date(1) })
          .where(eq(localDeployments.id, deployment.id))
        setDatabaseQueryObserverForTest((query) => {
          if (query.startsWith('update "local_deployments"')) writeQueued.resolve()
        })
        start = startManagedLocalDeployment(deployment.id, { ensureSquadSandbox: async () => '/workspace', supervisor })
        await Promise.race([writeQueued.promise, start])
      })
    } finally {
      setDatabaseQueryObserverForTest(undefined)
    }
    expect(await start).toMatchObject({ status: 'starting', restartPolicy: 'never', restartCount: 0 })
    expect(supervisor.starts).toHaveLength(1)
    expect((await getLocalDeployment(deployment.id))?.processId).toBeString()
  })

  for (const conflict of ['stop', 'archive', 'new-generation'] as const) {
    it(`does not reserve after ${conflict} wins during the old generation stop`, async () => {
      const squad = await createTestSquad(`restart-loses-${conflict}`)
      const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'fixture' })
      const previous = runFixture(deployment.id)
      await updateLocalDeploymentRecord(deployment.id, { status: 'running', ...previous })
      const entered = Promise.withResolvers<void>()
      const finishStop = Promise.withResolvers<void>()
      supervisor.stopLocalDeployment = async (_sandboxId, processId) => {
        supervisor.stops.push(processId)
        entered.resolve()
        await finishStop.promise
        return null
      }
      const restart = restartManagedLocalDeployment(deployment.id, { explicit: true }).catch((error) => error)
      try {
        await entered.promise
        const newer = runFixture(deployment.id)
        if (conflict === 'new-generation') {
          await updateLocalDeploymentRecord(deployment.id, { ...newer, status: 'running' })
        } else {
          await expect(
            stopManagedLocalDeployment(deployment.id, conflict === 'stop' ? 'manual-stop' : 'archive', {
              ensureSquadSandbox: async () => '/workspace',
              supervisor,
            })
          ).rejects.toThrow('cleanup unverified')
        }
        finishStop.resolve()
        expect(await restart).toBeInstanceOf(Error)
        expect(supervisor.starts).toHaveLength(0)
        expect(supervisor.stops).toEqual([previous.processId])
        expect(await getLocalDeployment(deployment.id)).toMatchObject(
          conflict === 'new-generation'
            ? { status: 'running', managedRunId: newer.managedRunId }
            : { status: 'stopped', managedRunId: previous.managedRunId, lastStop: { reason: 'cleanup_unverified' } }
        )
      } finally {
        finishStop.resolve()
        await restart
      }
    })
  }

  it('keeps observing and recovering a legacy app by its recorded session, then moves it onto a generation', async () => {
    const squad = await createTestSquad('legacy-recovery')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'fixture' })
    await updateLocalDeploymentRecord(deployment.id, {
      managedRunId: null,
      processId: 'tau-local-deployment-legacy',
      status: 'running',
    })
    // Missing legacy session: crashed, as before generations existed.
    expect((await refreshLocalDeploymentHealth(deployment.id)).status).toBe('crashed')
    const restarted = await restartManagedLocalDeployment(deployment.id)
    expect(supervisor.stops).toEqual(['tau-local-deployment-legacy'])
    expect(supervisor.starts).toEqual([
      expect.objectContaining({ runId: restarted.managedRunId, runtimeIdentity: 'c'.repeat(64) }),
    ])
    expect(restarted).toMatchObject({ status: 'restarting', managedRunRuntime: 'c'.repeat(64) })
    expect(restarted.managedRunId).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('restarts an app left cleanup-unverified only after its retained run is confirmed gone', async () => {
    const squad = await createTestSquad('unverified-restart')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'fixture' })
    const previous = runFixture(deployment.id)
    await updateLocalDeploymentRecord(deployment.id, {
      ...previous,
      status: 'crashed',
      lastStop: { reason: 'cleanup_unverified', detail: 'unverified', exitCode: null, at: new Date().toISOString() },
    })
    const stop = supervisor.stopLocalDeployment.bind(supervisor)
    let reachable = false
    supervisor.stopLocalDeployment = async (sandboxId, processId, options) => {
      if (!reachable) throw new Error('fixture box unreachable')
      return stop(sandboxId, processId, options)
    }
    await expect(restartManagedLocalDeployment(deployment.id, { explicit: true })).rejects.toThrow()
    expect(supervisor.starts).toHaveLength(0)
    expect(await getLocalDeployment(deployment.id)).toMatchObject({
      managedRunId: previous.managedRunId,
      lastStop: { reason: 'cleanup_unverified' },
    })
    // For example the box was rebooted, so the stop of that run is now confirmed.
    reachable = true
    const restarted = await restartManagedLocalDeployment(deployment.id, { explicit: true })
    expect(restarted.status).toBe('restarting')
    expect(restarted.managedRunId).not.toBe(previous.managedRunId)
    expect(restarted.lastStop?.reason).toBe('restart')
    expect(supervisor.stops).toEqual([previous.processId])
    expect(supervisor.starts).toHaveLength(1)
  })

  it('automatic recovery still leaves a restartPolicy never app alone', async () => {
    const squad = await createTestSquad('auto-never')
    const deployment = await createLocalDeployment(squad, {
      name: 'web',
      port: 5173,
      command: 'bun run dev',
      restartPolicy: 'never',
    })
    await updateLocalDeploymentRecord(deployment.id, { status: 'crashed' })
    expect((await restartManagedLocalDeployment(deployment.id)).status).toBe('crashed')
    expect((await restartManagedLocalDeployment(deployment.id, { onlyIfNeeded: true })).status).toBe('crashed')
    expect(supervisor.starts).toHaveLength(0)
  })

  it('explicit restart after a stop relaunches and the new run reflects the readiness result', async () => {
    connectResult = true
    const squad = await createTestSquad('stop-then-restart')
    const deployment = await createLocalDeployment(squad, {
      name: 'web',
      port: 5173,
      command: './run.sh up',
      restartPolicy: 'never',
    })
    await updateLocalDeploymentRecord(deployment.id, { status: 'running', ...runFixture(deployment.id) })
    await updateLocalDeploymentRecord(deployment.id, { status: 'stopped', keepSandboxAlive: false })

    const restarted = await restartManagedLocalDeployment(deployment.id, { explicit: true })
    expect(restarted.status).toBe('restarting')
    expect(supervisor.starts).toHaveLength(1)

    supervisor.sessions.set(restarted.processId!, true)
    expect((await refreshLocalDeploymentHealth(deployment.id)).status).toBe('running')
  })

  it('an explicit restart queues behind automatic recovery instead of adopting its no-op result', async () => {
    const squad = await createTestSquad('explicit-after-auto')
    const deployment = await createLocalDeployment(squad, {
      name: 'web',
      port: 5173,
      command: 'bun run dev',
      restartPolicy: 'never',
    })
    await updateLocalDeploymentRecord(deployment.id, { status: 'crashed' })

    const [automatic, explicit, secondExplicit, laterAutomatic] = await Promise.all([
      restartManagedLocalDeployment(deployment.id),
      restartManagedLocalDeployment(deployment.id, { explicit: true }),
      restartManagedLocalDeployment(deployment.id, { explicit: true }),
      restartManagedLocalDeployment(deployment.id),
    ])

    expect(automatic.status).toBe('crashed')
    expect(explicit.status).toBe('restarting')
    // Later callers join the queued operator restart rather than launching again.
    expect(secondExplicit).toBe(explicit)
    expect(laterAutomatic).toBe(explicit)
    expect(supervisor.starts).toHaveLength(1)
  })

  it('concurrent explicit restarts share one relaunch', async () => {
    const squad = await createTestSquad('explicit-twice')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })
    const [first, second] = await Promise.all([
      restartManagedLocalDeployment(deployment.id, { explicit: true }),
      restartManagedLocalDeployment(deployment.id, { explicit: true }),
    ])
    expect(second).toBe(first)
    expect(supervisor.starts).toHaveLength(1)
  })

  it('an explicit restart reports why it could not relaunch instead of returning the old record', async () => {
    const squad = await createTestSquad('explicit-rejected')
    const archived = await createLocalDeployment(squad, { name: 'archived', port: 5173, command: 'bun run dev' })
    await archiveLocalDeploymentRecord(archived.id)
    await expect(restartManagedLocalDeployment(archived.id, { explicit: true })).rejects.toThrow(
      'Archived local apps cannot be restarted'
    )

    const attached = await createLocalDeployment(squad, { name: 'attached', port: 5174, mode: 'attached' })
    await expect(restartManagedLocalDeployment(attached.id, { explicit: true })).rejects.toThrow(
      'Only managed local apps can be restarted'
    )

    const locked = await createLocalDeployment(squad, { name: 'locked', port: 5175, command: 'bun run dev' })
    await withDedicatedDbTransaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`local-deployment-restart:${locked.id}`}, 0))`
      )
      await expect(restartManagedLocalDeployment(locked.id, { explicit: true })).rejects.toThrow(
        'Another launch of this app is in progress'
      )
    })

    const failing = await createLocalDeployment(squad, { name: 'failing', port: 5176, command: 'bun run dev' })
    await updateLocalDeploymentRecord(failing.id, { status: 'stopped' })
    supervisor.failStartsFor.add(failing.id)
    await expect(restartManagedLocalDeployment(failing.id, { explicit: true })).rejects.toThrow(
      'Managed app launch failed'
    )
    expect(supervisor.starts.map((start) => start.localDeploymentId)).toEqual([failing.id])
  })

  it('records a failed launch rather than leaving a stale running row', async () => {
    const squad = await createTestSquad('failed-launch')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })
    await updateLocalDeploymentRecord(deployment.id, { status: 'running' })
    supervisor.failStartsFor.add(deployment.id)
    await expect(restartManagedLocalDeployment(deployment.id)).rejects.toThrow('Managed app launch failed')
    expect(await getLocalDeployment(deployment.id)).toMatchObject({ status: 'crashed', restartCount: 0 })
  })

  it('does not write an older probe over a newer restart generation', async () => {
    const squad = await createTestSquad('stale-probe')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, mode: 'attached' })
    configureLocalDeploymentHealthDependencies({
      ensureSquadSandbox: async () => '/workspace',
      resolveLocalDeploymentTarget: async () => ({ host: 'localhost', port: 45173 }),
      probeLocalDeploymentHttp: async () => {
        await updateLocalDeploymentRecord(deployment.id, { status: 'restarting', processId: 'new-session' })
        return true
      },
    })
    expect((await refreshLocalDeploymentHealth(deployment)).status).toBe('restarting')
  })

  it('does not classify an executor transport error as a missing session', async () => {
    const squad = await createTestSquad('session-transport-error')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })
    await updateLocalDeploymentRecord(deployment.id, {
      ...runFixture(deployment.id),
      status: 'running',
      processId: 'old-session',
    })
    supervisor.hasSession = async () => {
      throw new Error('transport credentials must not escape')
    }
    await expect(refreshLocalDeploymentHealth(deployment.id)).rejects.toThrow('Sandbox unavailable')
    expect((await getLocalDeployment(deployment.id))?.status).toBe('unhealthy')
  })

  it('reports an unreachable tmux server as unhealthy with the specific error, never crashed', async () => {
    const squad = await createTestSquad('tmux-unreachable')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })
    await updateLocalDeploymentRecord(deployment.id, {
      ...runFixture(deployment.id),
      status: 'running',
      processId: 'old-session',
    })
    supervisor.hasSession = async () => {
      throw new TmuxServerUnreachableError('/usr/bin/tmux: server exited unexpectedly')
    }
    const refresh = refreshLocalDeploymentHealth(deployment.id)
    await expect(refresh).rejects.toBeInstanceOf(TmuxServerUnreachableError)
    await expect(refresh).rejects.toThrow('server exited unexpectedly')
    expect((await getLocalDeployment(deployment.id))?.status).toBe('unhealthy')
    expect(connectCalls).toHaveLength(0)
  })

  it('does not relaunch over a session it cannot see when its box reappears', async () => {
    const squad = await createTestSquad('tmux-unreachable-box')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })
    await updateLocalDeploymentRecord(deployment.id, {
      ...runFixture(deployment.id),
      status: 'running',
      processId: 'old-session',
    })
    supervisor.hasSession = async () => {
      throw new TmuxServerUnreachableError()
    }
    await expect(restartManagedLocalDeploymentsForSandbox(deployment.sandboxId)).rejects.toBeInstanceOf(
      TmuxServerUnreachableError
    )
    expect(supervisor.starts).toHaveLength(0)
    expect(supervisor.stops).toHaveLength(0)
  })

  it('reports a launch blocked by an unreachable tmux server specifically, as unhealthy rather than crashed', async () => {
    const squad = await createTestSquad('tmux-unreachable-launch')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })
    supervisor.startManagedLocalDeployment = async () => {
      throw new TmuxServerUnreachableError('/usr/bin/tmux: server exited unexpectedly')
    }
    await expect(restartManagedLocalDeployment(deployment.id, { explicit: true })).rejects.toThrow(
      'likely a tmux client/server version mismatch'
    )
    expect((await getLocalDeployment(deployment.id))?.status).toBe('unhealthy')
  })

  it('does not launch while another Core process owns the deployment restart lock', async () => {
    const squad = await createTestSquad('cross-process-lock')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })
    await withDedicatedDbTransaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`local-deployment-restart:${deployment.id}`}, 0))`
      )
      await restartManagedLocalDeployment(deployment.id)
      expect(supervisor.starts).toHaveLength(0)
    })
    await restartManagedLocalDeployment(deployment.id)
    expect(supervisor.starts).toHaveLength(1)
  })

  it('preserves unknown launch transport outcomes as unverified, not crashed', async () => {
    const squad = await createTestSquad('launch-transport')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'fixture' })
    supervisor.startManagedLocalDeployment = async () => {
      throw Object.assign(new Error('outcome unknown'), { code: 'BASH_OUTCOME_UNKNOWN' })
    }
    await expect(restartManagedLocalDeployment(deployment.id)).rejects.toThrow()
    expect((await getLocalDeployment(deployment.id))?.status).toBe('unhealthy')
  })

  it('adopts a ready owned session after a lost launch result without dispatching again', async () => {
    const squad = await createTestSquad('adopt-run')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'fixture' })
    const start = supervisor.startManagedLocalDeployment.bind(supervisor)
    supervisor.startManagedLocalDeployment = async (args) => {
      const { processId } = await start(args)
      supervisor.sessions.set(processId, true)
      throw new Error('fixture dropped the result')
    }
    await expect(restartManagedLocalDeployment(deployment.id)).rejects.toThrow('launch outcome is unverified')
    expect(await getLocalDeployment(deployment.id)).toMatchObject({ processId: null, restartCount: 0 })
    expect(await refreshLocalDeploymentHealth(deployment.id)).toMatchObject({ status: 'unhealthy', restartCount: 0 })
    connectResult = true
    await restartManagedLocalDeploymentsForSandbox(deployment.sandboxId)
    expect(await refreshLocalDeploymentHealth(deployment.id)).toMatchObject({ status: 'running', restartCount: 1 })
    expect((await refreshLocalDeploymentHealth(deployment.id)).restartCount).toBe(1)
    expect(supervisor.starts).toHaveLength(1)
    expect(supervisor.stops).toHaveLength(0)
  })

  it('counts a successful restart exactly once if readiness precedes acknowledgement', async () => {
    const squad = await createTestSquad('ready-before-restart-ack')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'fixture' })
    const start = supervisor.startManagedLocalDeployment.bind(supervisor)
    const counts: number[] = []
    supervisor.startManagedLocalDeployment = async (args) => {
      counts.push((await getLocalDeployment(deployment.id))!.restartCount)
      const result = await start(args)
      supervisor.sessions.set(result.processId, true)
      counts.push((await refreshLocalDeploymentHealth(deployment.id)).restartCount)
      return result
    }
    connectResult = true
    expect(await restartManagedLocalDeployment(deployment.id)).toMatchObject({ status: 'running', restartCount: 1 })
    expect(counts).toEqual([0, 1])
    expect((await refreshLocalDeploymentHealth(deployment.id)).restartCount).toBe(1)
  })

  it('bounds a hung session observation and rejects expired late results', async () => {
    const squad = await createTestSquad('observation-deadline')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'fixture' })
    await updateLocalDeploymentRecord(deployment.id, {
      ...runFixture(deployment.id),
      status: 'running',
      processId: 'fixture-session',
    })
    const entered = Promise.withResolvers<void>()
    const session = Promise.withResolvers<boolean>()
    let signal: AbortSignal | undefined
    const timeouts: Array<{ callback: () => void; ms: number }> = []
    configureLocalDeploymentHealthDependencies({
      ensureSquadSandbox: async () => '/workspace',
      supervisor: {
        ...supervisor,
        hasSession: async (_sandboxId: string, _processId: string, observedSignal?: AbortSignal) => {
          signal = observedSignal
          entered.resolve()
          return session.promise
        },
      } as any,
      probeLocalDeploymentHttp: async () => true,
      resolveLocalDeploymentTarget: async () => ({ host: 'localhost', port: 5173 }),
      scheduleObservationTimeout: (callback: () => void, ms: number) => {
        timeouts.push({ callback, ms })
        return () => {}
      },
    } as any)
    const observation = refreshLocalDeploymentHealth(deployment.id).catch((error) => error)
    try {
      await entered.promise
      expect(timeouts).toHaveLength(1)
      expect(timeouts[0].ms).toBe(5000)
      timeouts[0].callback()
      expect(signal?.aborted).toBe(true)
      expect(await observation).toBeInstanceOf(Error)
      expect((await getLocalDeployment(deployment.id))?.status).toBe('unhealthy')
      // A second tick cannot open another pending read while cancellation settles.
      await expect(refreshLocalDeploymentHealth(deployment.id)).rejects.toThrow()
      session.resolve(true)
      await drainLocalDeploymentHealthObservations()
      expect((await getLocalDeployment(deployment.id))?.status).toBe('unhealthy')
      expect((await refreshLocalDeploymentHealth(deployment.id)).status).toBe('running')
    } finally {
      session.resolve(true)
      await observation
    }
  })

  it('cancels owned startup readiness timers before fixture disposal', async () => {
    const squad = await createTestSquad('owned-readiness')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'fixture' })
    const sleeper = Promise.withResolvers<void>()
    let timerSignal: AbortSignal | undefined
    configureLocalDeploymentHealthDependencies({
      ensureSquadSandbox: async () => '/workspace',
      supervisor: supervisor as any,
      waitForReadinessInterval: (signal: AbortSignal, ms: number) => {
        expect(ms).toBe(500)
        timerSignal = signal
        signal.addEventListener('abort', () => sleeper.reject(new DOMException('cancelled', 'AbortError')), {
          once: true,
        })
        return sleeper.promise
      },
    } as any)
    await restartManagedLocalDeployment(deployment.id)
    const stop = stopLocalDeploymentReadinessChecks()
    try {
      expect(timerSignal?.aborted).toBe(true)
      await stop
    } finally {
      sleeper.resolve()
      await stop
    }
  })

  it('gives an initial live session a finite readiness grace, not repeated launch churn', async () => {
    const squad = await createTestSquad('initial-readiness-grace')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'fixture' })
    const booting = runFixture(deployment.id)
    await updateLocalDeploymentRecord(deployment.id, booting)
    supervisor.sessions.set(booting.processId, true)
    expect((await refreshLocalDeploymentHealth(deployment.id)).status).toBe('starting')
    // Expire this fixture's initial grace without sleeping or replacing clocks.
    await db
      .update(localDeployments)
      .set({ createdAt: new Date(Date.now() - 11_000) })
      .where(eq(localDeployments.id, deployment.id))
    expect((await refreshLocalDeploymentHealth(deployment.id)).status).toBe('unhealthy')
  })

  it('does not keep a pre-launch crash observation after an unknown launch outcome', async () => {
    const squad = await createTestSquad('unknown-launch-stale-crash')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'fixture' })
    await updateLocalDeploymentRecord(deployment.id, {
      ...runFixture(deployment.id),
      status: 'running',
      processId: 'old-session',
    })
    supervisor.startManagedLocalDeployment = async () => {
      // Another Core observed the missing old session before the new launch's
      // transport outcome became unknown. That does not prove the NEW launch died.
      await updateLocalDeploymentRecord(deployment.id, { status: 'crashed' })
      throw Object.assign(new Error('unknown outcome'), { code: 'BASH_OUTCOME_UNKNOWN' })
    }
    await expect(restartManagedLocalDeployment(deployment.id)).rejects.toThrow('unverified')
    expect((await getLocalDeployment(deployment.id))?.status).toBe('unhealthy')
  })

  for (const oldHealthy of [false, true]) {
    it(`does not share ${oldHealthy ? 'healthy' : 'missing-session'} evidence across restart generations`, async () => {
      const squad = await createTestSquad(`generation-sharing-${oldHealthy}`)
      const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'fixture' })
      const oldRow = await updateLocalDeploymentRecord(deployment.id, {
        ...runFixture(deployment.id),
        status: 'running',
        processId: 'old-session',
      })
      const entered = Promise.withResolvers<void>()
      const oldRead = Promise.withResolvers<boolean>()
      let sessionCalls = 0
      let httpCalls = 0
      configureLocalDeploymentHealthDependencies({
        ensureSquadSandbox: async () => '/workspace',
        supervisor: {
          hasSession: async () => {
            sessionCalls++
            if (!oldHealthy && sessionCalls === 1) {
              entered.resolve()
              return oldRead.promise
            }
            return true
          },
          startManagedLocalDeployment: (args) => supervisor.startManagedLocalDeployment(args),
          stopLocalDeployment: (...args) => supervisor.stopLocalDeployment(...args),
        },
        probeLocalDeploymentHttp: async () => {
          httpCalls++
          if (oldHealthy && httpCalls === 1) {
            entered.resolve()
            return oldRead.promise
          }
          return false // the NEW app is alive but not HTTP-ready
        },
        resolveLocalDeploymentTarget: async () => ({ host: 'localhost', port: 5173 }),
        waitForReadinessInterval: (signal) =>
          new Promise<void>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true })
          }),
      })
      const first = refreshLocalDeploymentHealth(oldRow).catch((error) => error)
      let second: Promise<LocalDeployment | Error> | undefined
      try {
        await entered.promise
        const restarted = await restartManagedLocalDeployment(deployment.id)
        expect(restarted.restartCount).toBe(1)
        expect(restarted.status).toBe('restarting')
        second = refreshLocalDeploymentHealth(restarted).catch((error) => error)
        // Resolving the old read must not publish its evidence as generation 1.
        oldRead.resolve(oldHealthy)
        await Promise.all([first, second])
        const current = (await getLocalDeployment(deployment.id))!
        expect(current.restartCount).toBe(1)
        expect(current.status).not.toBe(oldHealthy ? 'running' : 'crashed')
        expect(current.status).toBe('unhealthy') // new evidence is not yet verified
        expect(sessionCalls).toBe(1) // no parallel read of the new generation
        expect(httpCalls).toBe(oldHealthy ? 1 : 0)
        await drainLocalDeploymentHealthObservations()
        const fresh = await refreshLocalDeploymentHealth(current)
        expect(fresh.status).toBe('unhealthy')
        expect(fresh.restartCount).toBe(1)
        expect(sessionCalls).toBe(2) // fresh read is allowed ONLY after old cleanup
      } finally {
        oldRead.resolve(oldHealthy)
        await Promise.all([first, second])
        await stopLocalDeploymentReadinessChecks()
        await drainLocalDeploymentHealthObservations()
      }
    })
  }

  it('does not cancel a newer generation read when a stale snapshot arrives', async () => {
    const squad = await createTestSquad('stale-snapshot-new-read')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'fixture' })
    const stale = await updateLocalDeploymentRecord(deployment.id, {
      ...runFixture(deployment.id),
      status: 'running',
      processId: 'old-session',
    })
    const entered = Promise.withResolvers<void>()
    const readiness = Promise.withResolvers<boolean>()
    let readSignal: AbortSignal | undefined
    let sessionCalls = 0
    configureLocalDeploymentHealthDependencies({
      ensureSquadSandbox: async () => '/workspace',
      supervisor: {
        hasSession: async () => {
          sessionCalls++
          return true
        },
        startManagedLocalDeployment: (args) => supervisor.startManagedLocalDeployment(args),
        stopLocalDeployment: (...args) => supervisor.stopLocalDeployment(...args),
      },
      resolveLocalDeploymentTarget: async () => ({ host: 'localhost', port: 5173 }),
      probeLocalDeploymentHttp: async (_host, _port, _timeout, signal) => {
        readSignal = signal
        entered.resolve()
        return readiness.promise
      },
      waitForReadinessInterval: (signal) =>
        new Promise<void>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true })
        }),
    })
    const restarted = await restartManagedLocalDeployment(deployment.id)
    const fresh = refreshLocalDeploymentHealth(restarted).catch((error) => error)
    try {
      await entered.promise
      await expect(refreshLocalDeploymentHealth(stale)).rejects.toThrow('unverified')
      expect(readSignal?.aborted).toBe(false)
      expect(sessionCalls).toBe(1)
      expect((await getLocalDeployment(deployment.id))?.status).toBe('restarting')
      readiness.resolve(true)
      const verified = await fresh
      expect(verified.status).toBe('running')
      expect(verified.restartCount).toBe(1)
    } finally {
      readiness.resolve(true)
      await fresh
      await stopLocalDeploymentReadinessChecks()
      await drainLocalDeploymentHealthObservations()
    }
  })

  it('captures the lifecycle snapshot before I/O even when its caller mutates the row', async () => {
    const squad = await createTestSquad('caller-mutated-snapshot')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'fixture' })
    const supplied = await updateLocalDeploymentRecord(deployment.id, {
      ...runFixture(deployment.id),
      status: 'running',
      processId: 'old-session',
    })
    const entered = Promise.withResolvers<void>()
    const session = Promise.withResolvers<boolean>()
    supervisor.hasSession = async () => {
      entered.resolve()
      return session.promise
    }
    configureLocalDeploymentHealthDependencies({
      ensureSquadSandbox: async () => '/workspace',
      supervisor,
      waitForReadinessInterval: (signal) =>
        new Promise<void>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true })
        }),
    })
    const observation = refreshLocalDeploymentHealth(supplied).catch((error) => error)
    try {
      await entered.promise
      const restarted = await restartManagedLocalDeployment(deployment.id)
      Object.assign(supplied, restarted)
      session.resolve(false)
      const result = await observation
      expect(result.status).toBe('restarting')
      expect((await getLocalDeployment(deployment.id))?.status).toBe('restarting')
      expect(result.restartCount).toBe(1)
    } finally {
      session.resolve(false)
      await observation
      await stopLocalDeploymentReadinessChecks()
      await drainLocalDeploymentHealthObservations()
    }
  })

  it('restarts managed localDeployments with restartPolicy always', async () => {
    const squad = await createTestSquad('restart')
    const localDeployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })

    const restarted = await restartManagedLocalDeployment(localDeployment.id)

    expect(restarted.status).toBe('restarting')
    expect(restarted.processId).toBe(
      ownedLocalDeploymentSessionName({ localDeploymentId: localDeployment.id, runId: restarted.managedRunId! })
    )
    expect(restarted.restartCount).toBe(1)
    expect(supervisor.starts).toHaveLength(1)
    expect(supervisor.starts[0]).toMatchObject({
      localDeploymentId: localDeployment.id,
      sandboxId: squad.sandboxId,
      command: 'bun run dev',
    })
  })

  it('restarts an unhealthy app as a health-check restart and records how it ended and its memory group', async () => {
    const squad = await createTestSquad('health-restart')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })
    await updateLocalDeploymentRecord(deployment.id, { status: 'unhealthy', ...runFixture(deployment.id) })
    supervisor.previousStop = {
      reason: 'health_check_restart',
      detail: 'Restarted by Ficus because it stopped answering its health check. It exited after SIGTERM.',
      exitCode: 0,
      at: '2026-11-30T02:14:09.000Z',
    }
    supervisor.memoryGroup = { state: 'unavailable', detail: 'could not create the memory group /sys/fs/cgroup/x' }
    const restarted = await restartManagedLocalDeployment(deployment.id)
    expect(supervisor.stopRequests).toEqual(['health-check-restart'])
    expect(restarted.lastStop).toEqual(supervisor.previousStop)
    expect(restarted.memoryGroup).toEqual(supervisor.memoryGroup)
  })

  it('asks for an operator restart when the restart is explicit, and keeps the last stop when nothing ended', async () => {
    const squad = await createTestSquad('explicit-restart')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })
    await updateLocalDeploymentRecord(deployment.id, {
      ...runFixture(deployment.id),
      status: 'crashed',
      lastStop: {
        reason: 'oom_systemd',
        detail: 'Killed by systemd-oomd.',
        exitCode: 137,
        at: '2026-11-30T02:32:46.000Z',
      },
    })
    const restarted = await restartManagedLocalDeployment(deployment.id, { explicit: true })
    expect(supervisor.stopRequests).toEqual(['restart'])
    expect(restarted.lastStop?.reason).toBe('oom_systemd')
  })

  it('takes off an overload deferral note when a relaunch finds no session to stop', async () => {
    const squad = await createTestSquad('deferral-note-relaunch')
    const oom = {
      reason: 'oom_systemd' as const,
      detail: 'Killed by systemd-oomd.',
      exitCode: 137,
      at: '2026-11-30T02:32:46.000Z',
    }
    const noted = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })
    await updateLocalDeploymentRecord(noted.id, {
      status: 'crashed',
      lastStop: {
        ...oom,
        detail: `Restart deferred: box overloaded (deferral 2 of 4); next try in about 60 seconds. ${oom.detail}`,
      },
    })
    expect((await restartManagedLocalDeployment(noted.id, { explicit: true })).lastStop).toEqual(oom)

    // A note that stood alone is cleared.
    const alone = await createLocalDeployment(squad, { name: 'api', port: 5174, command: 'bun run api' })
    await updateLocalDeploymentRecord(alone.id, {
      status: 'crashed',
      lastStop: {
        reason: 'restart_deferred',
        detail: 'Restart deferred: box overloaded (deferral 1 of 4); next try in about 30 seconds.',
        exitCode: null,
        at: '2026-12-01T08:00:00.000Z',
      },
    })
    expect((await restartManagedLocalDeployment(alone.id, { explicit: true })).lastStop).toBeNull()
  })

  it("clears the previous launch's memory group when the new launch did not report one", async () => {
    const squad = await createTestSquad('memory-group-cleared')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })
    await updateLocalDeploymentRecord(deployment.id, {
      status: 'crashed',
      memoryGroup: { state: 'isolated', detail: null },
    })
    supervisor.memoryGroup = null
    const restarted = await restartManagedLocalDeployment(deployment.id, { explicit: true })
    expect(restarted.memoryGroup).toBeNull()
  })

  it('stops only the previous generation and never reuses its stale handle', async () => {
    const squad = await createTestSquad('persisted-session')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })
    const previous = runFixture(deployment.id)
    await updateLocalDeploymentRecord(deployment.id, { ...previous, processId: 'stale-handle', status: 'unhealthy' })
    const restarted = await restartManagedLocalDeployment(deployment.id)
    expect(supervisor.stops).toEqual([previous.processId])
    expect(restarted.managedRunId).not.toBe(previous.managedRunId)
    expect(restarted.processId).not.toBe(previous.processId)
  })

  it('joins a restart already in flight instead of starting the deployment twice', async () => {
    const squad = await createTestSquad('single-flight')
    const localDeployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })

    const [first, second] = await Promise.all([
      restartManagedLocalDeployment(localDeployment.id),
      restartManagedLocalDeployment(localDeployment.id),
    ])

    expect(supervisor.starts).toHaveLength(1)
    expect(second).toBe(first)
    expect(first.restartCount).toBe(1)

    await restartManagedLocalDeployment(localDeployment.id)
    expect(supervisor.starts).toHaveLength(2)
  })

  it('leaves a deployment whose tmux session is still alive when its box reappears', async () => {
    const squad = await createTestSquad('alive-on-reensure')
    const alive = await createLocalDeployment(squad, { name: 'alive', port: 5173, command: 'bun run dev' })
    const gone = await createLocalDeployment(squad, { name: 'gone', port: 5174, command: 'bun run dev' })
    const liveRun = runFixture(alive.id)
    await updateLocalDeploymentRecord(alive.id, { status: 'running', ...liveRun })
    await updateLocalDeploymentRecord(gone.id, { status: 'running', ...runFixture(gone.id) })
    supervisor.sessions.set(liveRun.processId, true)

    await restartManagedLocalDeploymentsForSandbox(squad.sandboxId)

    expect(supervisor.starts.map((start) => start.localDeploymentId)).toEqual([gone.id])
    const untouched = (await getLocalDeployment(alive.id)) as LocalDeployment
    expect(untouched.status).toBe('running')
    expect(untouched.restartCount).toBe(0)
  })

  it('restarts the remaining deployments when one fails, then reports the failure', async () => {
    let readinessChecks = 0
    configureLocalDeploymentHealthDependencies({
      ensureSquadSandbox: async () => '/workspace',
      supervisor,
      // This test asserts the launch result, before readiness reconciliation.
      // A real 500ms tick can mark the fake's absent session crashed on a busy runner.
      // afterEach aborts and drains this owned wait before resetting dependencies.
      waitForReadinessInterval: (signal) => {
        readinessChecks++
        return new Promise<void>((_resolve, reject) => {
          signal.throwIfAborted()
          signal.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true })
        })
      },
    })
    const squad = await createTestSquad('one-fails')
    const failing = await createLocalDeployment(squad, { name: 'failing', port: 5173, command: 'bun run dev' })
    const healthy = await createLocalDeployment(squad, { name: 'healthy', port: 5174, command: 'bun run dev' })
    // These are recovery candidates, not fresh initial launches in grace.
    await updateLocalDeploymentRecord(failing.id, { status: 'crashed' })
    await updateLocalDeploymentRecord(healthy.id, { status: 'crashed' })
    supervisor.failStartsFor.add(failing.id)

    await expect(restartManagedLocalDeploymentsForSandbox(squad.sandboxId)).rejects.toThrow('Managed app launch failed')

    expect(supervisor.starts.map((start) => start.localDeploymentId).sort()).toEqual([failing.id, healthy.id].sort())
    const restarted = (await getLocalDeployment(healthy.id)) as LocalDeployment
    expect(restarted.status).toBe('restarting')
    expect(restarted.restartCount).toBe(1)
    expect(readinessChecks).toBe(1)
  })

  it('does not restart attached localDeployments', async () => {
    const squad = await createTestSquad('no-attached-restart')
    const attached = await createLocalDeployment(squad, { name: 'web', port: 5173, mode: 'attached' })
    await restartManagedLocalDeploymentsForSandbox(squad.sandboxId)

    const unchanged = (await getLocalDeployment(attached.id)) as LocalDeployment
    expect(unchanged.status).toBe('starting')
    expect(supervisor.starts).toHaveLength(0)
  })

  it('fails a migration whose app stops do not finish by the deadline, instead of hanging it', async () => {
    const squad = await createTestSquad('migration-deadline')
    const deployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })
    await updateLocalDeploymentRecord(deployment.id, {
      ...runFixture(deployment.id),
      status: 'running',
      processId: 'fixture-session',
    })
    const deadline = process.env.LOCAL_APP_SANDBOX_STOP_DEADLINE_MS
    process.env.LOCAL_APP_SANDBOX_STOP_DEADLINE_MS = '100'
    let aborted = false
    // A wedged box: the stop command never returns until it is cancelled.
    supervisor.stopLocalDeployment = (_sandboxId, _processId, options) =>
      new Promise<LocalDeploymentLastStop | null>(() =>
        options?.signal?.addEventListener('abort', () => (aborted = true))
      )
    try {
      await expect(stopLocalDeploymentsForSandbox(squad.sandboxId)).rejects.toThrow('did not finish stopping')
      // The stop command is cancelled, and the app is left as it was: the migration did not happen.
      expect(aborted).toBe(true)
      expect((await getLocalDeployment(deployment.id))?.status).toBe('running')
    } finally {
      if (deadline === undefined) delete process.env.LOCAL_APP_SANDBOX_STOP_DEADLINE_MS
      else process.env.LOCAL_APP_SANDBOX_STOP_DEADLINE_MS = deadline
    }
  })
})

// ---------------------------------------------------------------------------
// restart migration-fence guard (real `machine_boxes.migrating`, no fakes)
//
// A box migration's quiesce marks a managed-always deployment `crashed` (not
// `stopped`) SO IT STAYS RESTARTABLE — but `crashed` is exactly the status the
// health poller and ensureSquadSandbox restart on. Without a guard, either one
// resurrects the process on the OLD box while its ~/workspace is being tar'd,
// racing live writes against the archive. The guard reuses the SAME
// `machine_boxes.migrating` fence box-migrate.ts sets — no second flag.
// ---------------------------------------------------------------------------

describe('restartManagedLocalDeployment — migration fence guard (DB)', () => {
  const prefix = `ld-health-mig-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const createdMachineIds: string[] = []
  let supervisor: FakeSupervisor

  beforeEach(() => {
    supervisor = new FakeSupervisor()
    configureLocalDeploymentHealthDependencies({
      ensureSquadSandbox: async () => '/workspace',
      supervisor: supervisor as any,
    })
  })

  afterEach(async () => {
    await stopLocalDeploymentReadinessChecks()
    configureLocalDeploymentHealthDependencies()
    await db.delete(squads).where(like(squads.name, `${prefix}%`))
    for (const id of createdMachineIds.splice(0)) {
      await deleteMachine(id)
    }
  })

  async function createFencedSquad(name: string): Promise<{ squad: Squad; sandboxId: string }> {
    const [row] = await db
      .insert(squads)
      .values({ name: `${prefix}-${name}`, purpose: 'migration-fence guard test squad' })
      .returning()
    const squad = new Squad(row)
    const machine = await insertMachine({
      name: `${prefix}-${name}-machine`,
      provider: 'ssh',
      sshHost: '10.0.0.1',
      sshUser: 'ficus',
      sshKeyId: 'secret-key-1',
      sshPublicKey: 'ssh-ed25519 AAAA test',
    })
    createdMachineIds.push(machine.id)
    await db.insert(machineBoxes).values({
      sandboxId: squad.sandboxId,
      machineId: machine.id,
      unixUser: 'box_deadbeef0000',
      port: 50100,
    })
    return { squad, sandboxId: squad.sandboxId }
  }

  /** Claim the REAL migration fence on the box row (mirrors fenceBoxForMigration
   *  as box-migrate.ts's own fence step calls it — no active execution). */
  async function fence(sandboxId: string): Promise<void> {
    const won = await fenceBoxForMigration(sandboxId, async () => false)
    expect(won).toBe(true)
  }

  it('default: does NOT restart a crashed managed deployment while the box is migrating', async () => {
    const { squad, sandboxId } = await createFencedSquad('default-skip')
    const localDeployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })
    await updateLocalDeploymentRecord(localDeployment.id, { status: 'crashed' })
    await fence(sandboxId)

    const result = await restartManagedLocalDeployment(localDeployment.id)

    // No process was started, and the DB row is untouched (still `crashed`) —
    // the poller's self-heal is a no-op while the fence is up.
    expect(supervisor.starts).toHaveLength(0)
    expect(result.status).toBe('crashed')
  })

  it('an explicit restart during a migration reports the migration instead of a stale status', async () => {
    const { squad, sandboxId } = await createFencedSquad('explicit-fenced')
    const localDeployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })
    await updateLocalDeploymentRecord(localDeployment.id, { status: 'crashed' })
    await fence(sandboxId)

    await expect(restartManagedLocalDeployment(localDeployment.id, { explicit: true })).rejects.toThrow(
      'being migrated'
    )
    expect(supervisor.starts).toHaveLength(0)
  })

  it('restarts again once the fence drops (the benign self-heal, once the migration finishes or aborts)', async () => {
    const { squad, sandboxId } = await createFencedSquad('unfenced')
    const localDeployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })
    await updateLocalDeploymentRecord(localDeployment.id, { status: 'crashed' })
    await fence(sandboxId)
    await clearBoxMigrating(sandboxId)

    const result = await restartManagedLocalDeployment(localDeployment.id)

    expect(supervisor.starts).toHaveLength(1)
    expect(result.status).toBe('restarting')
  })

  it('skipIfMigrating: false forces the restart through the fence — box-migrate.ts’s own post-move call', async () => {
    const { squad, sandboxId } = await createFencedSquad('force-through')
    const localDeployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })
    await updateLocalDeploymentRecord(localDeployment.id, { status: 'crashed' })
    await fence(sandboxId)

    const result = await restartManagedLocalDeployment(localDeployment.id, { skipIfMigrating: false })

    expect(supervisor.starts).toHaveLength(1)
    expect(result.status).toBe('restarting')
  })

  it('restartManagedLocalDeploymentsForSandbox forwards the guard by default (ensure-triggered restart path)', async () => {
    const { squad, sandboxId } = await createFencedSquad('plural-default')
    const localDeployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })
    await updateLocalDeploymentRecord(localDeployment.id, { status: 'crashed' })
    await fence(sandboxId)

    await restartManagedLocalDeploymentsForSandbox(sandboxId)

    expect(supervisor.starts).toHaveLength(0)
    const unchanged = (await getLocalDeployment(localDeployment.id)) as LocalDeployment
    expect(unchanged.status).toBe('crashed')
  })

  it('restartManagedLocalDeploymentsForSandbox forwards skipIfMigrating: false (box-migrate.ts post-move restart)', async () => {
    const { squad, sandboxId } = await createFencedSquad('plural-forced')
    const localDeployment = await createLocalDeployment(squad, { name: 'web', port: 5173, command: 'bun run dev' })
    await updateLocalDeploymentRecord(localDeployment.id, { status: 'crashed' })
    await fence(sandboxId)

    await restartManagedLocalDeploymentsForSandbox(sandboxId, { skipIfMigrating: false })

    expect(supervisor.starts).toHaveLength(1)
    const restarted = (await getLocalDeployment(localDeployment.id)) as LocalDeployment
    expect(restarted.status).toBe('restarting')
  })
})
