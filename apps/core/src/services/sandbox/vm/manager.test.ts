import { RuntimeClaimCleanupError } from '../../machines/bun-runtime-adoption'
import {
  runBash,
  boxFilesCurrent as realBoxFilesCurrent,
  syncBoxFiles as realSyncBoxFiles,
  type SyncBoxFilesDeps,
} from './file-sync'
import { describe, test, expect, afterEach } from 'bun:test'
import type { HealthResponse } from '../client/http-client'
import { createHash } from 'crypto'
import { EventEmitter } from 'events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { eventEmitter } from '../../../lib/infra/event-emitter'
import {
  VmSandboxManager,
  computeVmSetupFingerprint,
  defaultBoxProvisionVersion,
  type VmSandboxManagerDeps,
} from './manager'
import {
  boxUnixUser,
  BunRuntimeMismatchError,
  classifyProvisioningMarkerDrift,
  computeProvisioningMarker,
  ensureBox as realEnsureBox,
  type BoxChainHealth,
  type BoxEnv,
  type EnsureBoxOpts,
} from '../../machines/box-manager'
import type { BoxStepTimings } from '../../machines/box-timing'
import { MachineUnavailableError, type PlacementRequest } from '../../machines/placement'
import { startupRetryCode } from '../../execution/startup-retry'
import { MachineNotReadyError } from '../../machines/queries'
import type { SandboxOptions, SandboxRuntime } from '../types'
import { withVmSetupLease, type VmSetupState } from './setup-state'
import { observeSandboxSetupProgress, type SandboxSetupProgressEvent } from '../setup-progress'

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

/** A fake bash stream that emits the scripted output then ends on next tick. */
function makeBashStream(script: { stdout?: string; stderr?: string; exitCode?: number; error?: string }) {
  const stream = new EventEmitter() as any
  stream.cancel = () => {}
  queueMicrotask(() => {
    stream.emit('data', {
      stdout: script.stdout !== undefined ? Buffer.from(script.stdout).toString('base64') : undefined,
      stderr: script.stderr !== undefined ? Buffer.from(script.stderr).toString('base64') : undefined,
      exitCode: script.exitCode,
      error: script.error,
    })
    stream.emit('end')
  })
  return stream
}

/** A fake duplex shell stream sufficient for HttpPtyWrapper's constructor. */
function makeShellStream() {
  const stream = new EventEmitter() as any
  stream.write = () => true
  stream.end = () => {}
  stream.cancel = () => {}
  return stream
}

interface FakeClient {
  endpoint: string
  bashCalls: Array<{ command: string; cwd?: string; invocationId?: string; env?: Record<string, string> }>
  writeCalls: Array<{ path: string; mode?: string }>
  shellCalls: number
  devboxReadyCalls: number
  toolchainReadyCalls: boolean[]
  /** Every `health()` — a real one is a TCP connect that WAKES an idle box. */
  healthCalls: number
  /** When set, `devboxReady()` rejects with this — models an unreachable box. */
  devboxReadyError?: Error
  healthError?: Error
  uptimeSeconds: number
  closed: number
  bash: (req: any) => any
  write: (req: any) => Promise<void>
  shell: () => any
  devboxReady: () => Promise<void>
  toolchainReady: (active?: boolean) => Promise<void>
  health: () => Promise<HealthResponse>
  close: () => void
}

function makeFakeClient(endpoint: string, bashScript = { stdout: 'ok', exitCode: 0 }): FakeClient {
  const client: FakeClient = {
    endpoint,
    bashCalls: [],
    writeCalls: [],
    shellCalls: 0,
    devboxReadyCalls: 0,
    toolchainReadyCalls: [],
    healthCalls: 0,
    closed: 0,
    uptimeSeconds: 1,
    bash(req: any) {
      client.bashCalls.push({ command: req.command, cwd: req.cwd, invocationId: req.invocationId, env: req.env })
      return makeBashStream(bashScript)
    },
    async write(req: any) {
      client.writeCalls.push({ path: req.path, mode: req.mode })
    },
    shell() {
      client.shellCalls++
      return makeShellStream()
    },
    async devboxReady() {
      client.devboxReadyCalls++
      if (client.devboxReadyError) throw client.devboxReadyError
    },
    async toolchainReady(active = true) {
      client.toolchainReadyCalls.push(active)
    },
    async health() {
      client.healthCalls++
      if (client.healthError) throw client.healthError
      return { healthy: true, devboxReady: true, version: 'test', uptimeSeconds: client.uptimeSeconds }
    },
    close() {
      client.closed++
    },
  }
  return client
}

// These implementations are always supplied by makeHarness; callers may invoke
// them without treating the rest of the optional manager overrides as required.
type HarnessDeps = Partial<VmSandboxManagerDeps> &
  Pick<VmSandboxManagerDeps, 'getSetupState' | 'ensureBox' | 'markSetupRepairNeeded'>

/** Records every effect the manager drives so tests can assert order/args. */
interface Harness {
  deps: HarnessDeps
  log: string[]
  ensureCalls: EnsureBoxOpts[]
  removeCalls: Array<{ sandboxId: string; archivePrivate?: boolean; timeoutMs?: number }>
  stopCalls: string[]
  releasedMachines: string[]
  clients: Map<string, FakeClient>
  createdEndpoints: string[]
  /** authToken passed to createClient, in creation order (undefined = none). */
  createdClientTokens: Array<string | undefined>
  resolveMachineCalls: PlacementRequest[]
  resolveBoxApiUrlCalls: string[]
  syncCalls: string[]
  seedCalls: Array<{ sandboxId: string; role: EnsureBoxOpts['role'] }>
  setNow: (n: number) => void
  setProvisionVersion: (v: string) => void
  setBunVersion: (v: string) => void
  /** Simulate a relocated box: the next ensure hands back a NEW forward. */
  rotateBoxEndpoint: (sandboxId: string) => void
  setBoxStatus: (s: 'ready' | 'stopped' | 'starting' | 'failed' | 'absent') => void
  /** Override the chain the fake boxChainHealth returns (null = derive from the status). */
  setBoxChain: (chain: BoxChainHealth | null) => void
  setAppUrl: (u: string | undefined) => void
  setGithubToken: (t: string) => void
  setSyncBoxFiles: (
    fn: (
      client: any,
      sandboxId: string,
      opts: SandboxOptions,
      box?: unknown,
      fence?: any,
      trackSetupWork?: <T>(operation: () => Promise<T>) => Promise<T>
    ) => Promise<void>
  ) => void
  setSeedBoxDevbox: (
    fn: (client: any, sandboxId: string, role: EnsureBoxOpts['role']) => Promise<BoxStepTimings>
  ) => void
  // Attach-on-miss (getOrAttachClient) fakes: a settable machine_boxes row +
  // machine row, with the tunnel effects recorded.
  setMachineBoxRow: (
    row: {
      machineId: string
      port: number
      status: string
      reconcilableSpecHash?: string | null
      bunRuntimeFailureSpecHash?: string | null
      bunRuntimeAdoptingSpecHash?: string | null
    } | null
  ) => void
  setMachineStatus: (status: string) => void
  ensureMasterCalls: string[]
  addForwardCalls: Array<{ machineId: string; remotePort: number }>
  removeForwardCalls: Array<{ machineId: string; remotePort: number }>
  persistCalls: Array<{ sandboxId: string; atMs: number }>
  setSetupState: (state: VmSetupState | null) => void
}

/**
 * Canonical {@link BoxChainHealth} for each coarse boxStatus value, mirroring
 * box-manager.ts's real boxChainHealth mapping (see its describe block in
 * box-manager.test.ts) so this harness's `setBoxStatus` fake stays a faithful
 * stand-in for the real dependency.
 */
function chainForBoxStatus(status: 'ready' | 'stopped' | 'starting' | 'failed' | 'absent'): BoxChainHealth {
  switch (status) {
    case 'ready':
      return { boxProvisioned: true, machine: 'reachable', boxServer: 'up' }
    case 'starting':
      return { boxProvisioned: true, machine: 'unknown', boxServer: 'unknown' }
    case 'failed':
      return { boxProvisioned: true, machine: 'unreachable', boxServer: 'unknown' }
    case 'stopped':
      return { boxProvisioned: true, machine: 'unknown', boxServer: 'down' }
    case 'absent':
      return { boxProvisioned: false, machine: 'unknown', boxServer: 'unknown' }
  }
}

function makeHarness(opts?: { machineForSandbox?: (id: string) => string; bashScript?: any }): Harness {
  const log: string[] = []
  const ensureCalls: EnsureBoxOpts[] = []
  const removeCalls: Array<{ sandboxId: string; archivePrivate?: boolean; timeoutMs?: number }> = []
  const stopCalls: string[] = []
  const releasedMachines: string[] = []
  const clients = new Map<string, FakeClient>()
  const createdEndpoints: string[] = []
  const createdClientTokens: Array<string | undefined> = []
  const resolveMachineCalls: PlacementRequest[] = []
  const resolveBoxApiUrlCalls: string[] = []
  const syncCalls: string[] = []
  let nowValue = 1000
  let provisionVersion = 'prov-1'
  let bunVersion = '1.2.23'
  let boxStatusValue: 'ready' | 'stopped' | 'starting' | 'failed' | 'absent' = 'ready'
  let boxChainOverride: BoxChainHealth | null = null
  let appUrl: string | undefined = 'https://app.example.com'
  let githubToken = 'ghtok'
  const machineForSandbox = opts?.machineForSandbox ?? (() => 'm1')
  const seedCalls: Array<{ sandboxId: string; role: EnsureBoxOpts['role'] }> = []
  let syncBoxFiles: (
    client: any,
    sandboxId: string,
    opts: SandboxOptions,
    box?: unknown,
    fence?: any,
    trackSetupWork?: <T>(operation: () => Promise<T>) => Promise<T>
  ) => Promise<void> = async (client, sandboxId) => {
    log.push(`sync:${sandboxId}`)
    syncCalls.push(sandboxId)
    // Mirror production's first artifact so the fake client records a write.
    await client.write({ path: `/home/${boxUnixUser(sandboxId)}/bin/ficus`, mode: '0755' })
  }
  // Default seed is a recording no-op so existing tests don't pay for the real
  // seeder (which would call client.read/bash the fake client doesn't script).
  let seedBoxDevbox = async (_client: any, sandboxId: string, role: EnsureBoxOpts['role']) => {
    log.push(`seed:${sandboxId}`)
    seedCalls.push({ sandboxId, role })
    return {}
  }

  // Attach-on-miss state: no row by default (getOrAttachClient resolves null).
  let machineBoxRow: {
    machineId: string
    port: number
    status: string
    reconcilableSpecHash?: string | null
    bunRuntimeFailureSpecHash?: string | null
    bunRuntimeAdoptingSpecHash?: string | null
  } | null = null
  let machineStatus = 'ready'
  let setupState: VmSetupState | null = null
  const ensureMasterCalls: string[] = []
  const addForwardCalls: Array<{ machineId: string; remotePort: number }> = []
  const removeForwardCalls: Array<{ machineId: string; remotePort: number }> = []
  const persistCalls: Array<{ sandboxId: string; atMs: number }> = []
  let attachLocalPort = 61000

  let port = 40000
  const boxPorts = new Map<string, number>()
  const deps: HarnessDeps = {
    async withHostBunAdoption<T>(_machineId: string, operation: () => Promise<T>) {
      return { acquired: true as const, value: await operation() }
    },
    recoverRuntimeAdoption: async () => true,
    runtimeAdoptionIdle: async () => true,
    hasActiveExecution: async () => false,
    hasActiveDeployment: async () => false,
    cleanupExposure: async () => {},
    // The manager resolves the machine ONCE (via a resolvePlacement-shaped request)
    // and hands its id to ensureBox; the reverse-tunnel callback (resolveBoxApiUrl)
    // uses that same machine. The full request is recorded so tests can assert its
    // shape (role/squadId/dedicated) and that placement happens exactly once.
    async resolveMachine(req: PlacementRequest) {
      resolveMachineCalls.push(req)
      const id = req.explicitMachineId ?? machineForSandbox(req.sandboxId)
      return { id, name: id, capabilities: { bunVersion: '1.4.2' } } as any
    },
    async resolveBoxApiUrl(machine: any) {
      resolveBoxApiUrlCalls.push(machine.id)
      return `http://127.0.0.1:59999`
    },
    boxFilesCurrent: async () => true,
    syncBoxFiles: (client: any, sandboxId: string, o: SandboxOptions, box: unknown, fence: any, trackSetupWork: any) =>
      syncBoxFiles(client, sandboxId, o, box, fence, trackSetupWork),
    seedBoxDevbox: (client: any, sandboxId: string, role: EnsureBoxOpts['role']) =>
      seedBoxDevbox(client, sandboxId, role),
    reserveHostCapacity: async () => {},
    async ensureBox(o: EnsureBoxOpts) {
      ensureCalls.push(o)
      log.push(`ensureBox:${o.sandboxId}`)
      // The manager now always passes a concrete machineId (the resolved machine).
      const machineId = o.machineId ?? machineForSandbox(o.sandboxId)
      // A re-ensure over a still-healthy box returns the SAME forward, exactly as
      // production does: box-manager's healthy fast path hands back the existing
      // port. Handing out a fresh port per call made every re-ensure look like a
      // moved box, which is why no test could observe the client being swapped out
      // from under an in-flight command. Tests that want a genuinely relocated box
      // call rotateBoxEndpoint().
      let boxPort = boxPorts.get(o.sandboxId)
      if (boxPort === undefined) {
        boxPort = ++port
        boxPorts.set(o.sandboxId, boxPort)
      }
      return {
        machine: { id: machineId, name: machineId } as any,
        box: {
          sandboxId: o.sandboxId,
          machineId,
          unixUser: boxUnixUser(o.sandboxId),
          port: boxPort,
          status: 'ready',
          authToken: `tok-${o.sandboxId}`,
        } as any,
        endpoint: `http://127.0.0.1:${5000 + boxPort}`,
      }
    },
    async stopBox(sandboxId: string) {
      stopCalls.push(sandboxId)
      log.push(`stopBox:${sandboxId}`)
      return { kind: 'verified' as const }
    },
    async removeBox(sandboxId: string, o: { archivePrivate?: boolean; timeoutMs?: number }) {
      removeCalls.push({ sandboxId, archivePrivate: o.archivePrivate, timeoutMs: o.timeoutMs })
      log.push(`removeBox:${sandboxId}:${o.archivePrivate}`)
    },
    async boxChainHealth() {
      return { status: boxStatusValue, chain: boxChainOverride ?? chainForBoxStatus(boxStatusValue) }
    },
    async releaseMachineForwards(machineId: string) {
      releasedMachines.push(machineId)
      log.push(`releaseMachineForwards:${machineId}`)
    },
    async getMachineBox(sandboxId: string) {
      if (!machineBoxRow) return null
      return {
        sandboxId,
        machineId: machineBoxRow.machineId,
        unixUser: boxUnixUser(sandboxId),
        port: machineBoxRow.port,
        status: machineBoxRow.status,
        authToken: ensureCalls.some((call) => call.sandboxId === sandboxId)
          ? `tok-${sandboxId}`
          : `row-tok-${sandboxId}`,
        provisionedSpecHash:
          machineBoxRow.reconcilableSpecHash?.includes(':bun:') &&
          ensureCalls.some((call) => call.sandboxId === sandboxId)
            ? computeProvisioningMarker(machineBoxRow.reconcilableSpecHash, {
                ...ensureCalls.find((call) => call.sandboxId === sandboxId)!.env,
                FICUS_BOX_SPEC_HASH: machineBoxRow.reconcilableSpecHash,
              })
            : null,
        reconcilableSpecHash: machineBoxRow.reconcilableSpecHash ?? null,
        bunRuntimeFailureSpecHash: machineBoxRow.bunRuntimeFailureSpecHash ?? null,
        bunRuntimeAdoptingSpecHash: machineBoxRow.bunRuntimeAdoptingSpecHash ?? null,
        updatedAt: new Date(),
      } as any
    },
    async getMachine(machineId: string) {
      return { id: machineId, name: machineId, status: machineStatus, capabilities: { bunVersion: '1.4.2' } } as any
    },
    async ensureMaster(machine: any) {
      ensureMasterCalls.push(machine.id)
    },
    async addForward(machine: any, remotePort: number) {
      addForwardCalls.push({ machineId: machine.id, remotePort })
      return ++attachLocalPort
    },
    async refreshForward(machine: any, remotePort: number) {
      addForwardCalls.push({ machineId: machine.id, remotePort })
      return ++attachLocalPort
    },
    async removeForward(machineId: string, remotePort: number) {
      removeForwardCalls.push({ machineId, remotePort })
    },
    async persistBoxActivity(sandboxId: string, atMs: number) {
      persistCalls.push({ sandboxId, atMs })
    },
    createClient(endpoint: string, authToken?: string) {
      createdEndpoints.push(endpoint)
      createdClientTokens.push(authToken)
      const c = makeFakeClient(endpoint, opts?.bashScript)
      clients.set(endpoint, c)
      return c as any
    },
    async resolveGitIdentity() {
      return { githubToken, gitUserName: 'Bot', gitUserEmail: 'bot@example.com' }
    },
    getSecret(key: string) {
      return key === 'SANDBOX_CALLBACK_SECRET' ? 'cbsecret' : undefined
    },
    async getBundleVersion() {
      return 'bundle-1'
    },
    getBoxProvisionVersion() {
      return provisionVersion
    },
    getHostBunVersion: () => bunVersion,
    getAppUrl() {
      return appUrl
    },
    async getSetupState() {
      return setupState
    },
    async deleteSetupState() {
      setupState = null
    },
    async withProvision<T>(
      _sandboxId: string,
      run: () => Promise<T>,
      _join: () => Promise<T>,
      options?: { withLease?: (fn: () => Promise<T>) => Promise<T> }
    ) {
      return options?.withLease ? options.withLease(run) : run()
    },
    async withSetupLease<T>(_sandboxId: string, fn: () => Promise<T>) {
      return fn()
    },
    async ensureSetupFingerprint(sandboxId: string, fingerprint: string) {
      if (!setupState || setupState.desiredFingerprint !== fingerprint) {
        setupState = {
          sandboxId,
          desiredFingerprint: fingerprint,
          readiness: 'pending',
          reasons: [],
          attemptCount: 0,
          nextAttemptAt: null,
          pendingInvocationId: null,
          pendingInvocationKind: null,
          lastFailureClass: null,
          lastAttemptAt: null,
          updatedAt: new Date(),
        }
      }
      return setupState
    },
    async setSetupPendingInvocation(_sandboxId: string, _fingerprint: string, invocationId: string, kind: string) {
      log.push(`pending:${kind}`)
      if (!setupState || (setupState.pendingInvocationId && setupState.pendingInvocationId !== invocationId))
        return false
      setupState = { ...setupState, pendingInvocationId: invocationId, pendingInvocationKind: kind }
      return true
    },
    async clearSetupPendingInvocation(_sandboxId: string, _fingerprint: string, invocationId: string) {
      if (!setupState || setupState.pendingInvocationId !== invocationId) return false
      setupState = { ...setupState, pendingInvocationId: null, pendingInvocationKind: null }
      return true
    },
    async markSetupPending(_sandboxId: string, fingerprint: string, now: Date) {
      if (!setupState || setupState.desiredFingerprint !== fingerprint) return false
      setupState = { ...setupState, readiness: 'pending', reasons: [], nextAttemptAt: null, updatedAt: now }
      return true
    },
    async restoreSetupAfterAssets(_sandboxId: string, fingerprint: string, prior: VmSetupState, now: Date) {
      if (!setupState || setupState.desiredFingerprint !== fingerprint || setupState.pendingInvocationId) return false
      setupState = {
        ...prior,
        pendingInvocationId: setupState.pendingInvocationId,
        pendingInvocationKind: setupState.pendingInvocationKind,
        updatedAt: now,
      }
      return true
    },
    async markSetupReconciling(_sandboxId: string, _fingerprint: string, now: Date) {
      if (setupState) setupState = { ...setupState, readiness: 'reconciling', lastAttemptAt: now, updatedAt: now }
      return Boolean(setupState)
    },
    async markSetupRepairNeeded(_sandboxId: string, fingerprint: string, reason: any, now: Date) {
      if (!setupState || setupState.desiredFingerprint !== fingerprint) return null
      if (setupState.readiness === 'ready')
        setupState = {
          ...setupState,
          readiness: 'ready_degraded',
          reasons: [reason],
          attemptCount: 0,
          nextAttemptAt: now,
          lastFailureClass: null,
          updatedAt: now,
        }
      return setupState
    },
    async mergeSetupObservedReasons(_sandboxId: string, fingerprint: string, reasons: any[], now: Date) {
      if (!setupState || setupState.desiredFingerprint !== fingerprint) return null
      setupState = { ...setupState, reasons: [...new Set([...setupState.reasons, ...reasons])], updatedAt: now }
      return setupState
    },
    async markSetupDegraded(input: any) {
      if (!setupState) return null
      setupState = {
        ...setupState,
        readiness: 'ready_degraded',
        reasons: input.reasons,
        attemptCount: setupState.attemptCount + 1,
        nextAttemptAt: new Date((input.now ?? new Date()).getTime() + 30_000),
        updatedAt: input.now ?? new Date(),
      }
      return setupState
    },
    async markSetupReady(_sandboxId: string, _fingerprint: string, now: Date) {
      if (setupState)
        setupState = {
          ...setupState,
          readiness: 'ready',
          reasons: [],
          attemptCount: 0,
          nextAttemptAt: null,
          updatedAt: now,
        }
      return Boolean(setupState)
    },
    now() {
      return nowValue
    },
  }

  return {
    deps,
    log,
    ensureCalls,
    removeCalls,
    stopCalls,
    releasedMachines,
    clients,
    createdEndpoints,
    createdClientTokens,
    resolveMachineCalls,
    resolveBoxApiUrlCalls,
    syncCalls,
    seedCalls,
    setNow: (n) => (nowValue = n),
    setProvisionVersion: (v) => (provisionVersion = v),
    setBunVersion: (v) => (bunVersion = v),
    rotateBoxEndpoint: (sandboxId: string) => boxPorts.delete(sandboxId),
    setBoxStatus: (s) => (boxStatusValue = s),
    setBoxChain: (chain) => (boxChainOverride = chain),
    setAppUrl: (u) => (appUrl = u),
    setGithubToken: (t) => (githubToken = t),
    setSyncBoxFiles: (fn) => (syncBoxFiles = fn),
    setSeedBoxDevbox: (fn) => (seedBoxDevbox = fn),
    setMachineBoxRow: (row) => (machineBoxRow = row),
    setMachineStatus: (status) => (machineStatus = status),
    ensureMasterCalls,
    addForwardCalls,
    removeForwardCalls,
    persistCalls,
    setSetupState: (state) => (setupState = state),
  }
}

const squadOpts: SandboxOptions = { workspacePath: '/core/host/ws', squadId: 's1', k8s: { sandboxType: 'squad' } }
const agentOpts: SandboxOptions = { workspacePath: '/core/host/private', k8s: { sandboxType: 'agent' } }

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('VmSandboxManager', () => {
  test('a joined cross-process provision builds only a local forward, never provisions again', async () => {
    const h = makeHarness()
    const id = 'agent_joined'
    h.setMachineBoxRow({ machineId: 'm1', port: 51234, status: 'ready' })
    // The successful generation now includes post-provision setup.
    const owner = new VmSandboxManager(h.deps)
    await owner.ensureSandbox(id, agentOpts)
    await owner.cleanup()
    h.ensureCalls.length = 0
    h.syncCalls.length = 0
    h.createdEndpoints.length = 0
    h.createdClientTokens.length = 0
    // Deliberately select the persisted-success branch, not the physical callback.
    h.deps.withProvision = async (_id, _run, join) => join()
    const mgr = new VmSandboxManager(h.deps)
    try {
      await mgr.ensureSandbox(id, agentOpts)
      expect(h.ensureCalls).toHaveLength(0)
      expect(h.ensureMasterCalls).toEqual(['m1'])
      expect(h.addForwardCalls).toEqual([{ machineId: 'm1', remotePort: 51234 }])
      expect(h.createdEndpoints).toEqual(['127.0.0.1:61001'])
      expect(h.createdClientTokens).toEqual([`row-tok-${id}`])
      expect(h.syncCalls).toEqual([])
    } finally {
      await mgr.cleanup()
    }
  })

  test('first-contact exposure repair uses the established client and durably acknowledges without another ensure', async () => {
    const h = makeHarness()
    const id = `agent_${crypto.randomUUID()}`
    const { cleanupExposureOnContact } = await import('../exposure-cleanup')
    const { db, sandboxExposureCleanup } = await import('../../../db')
    const { eq } = await import('drizzle-orm')
    let contacts = 0
    h.deps.cleanupExposure = async (sandboxId, client) => {
      contacts++
      // Reentrant first contact must return this client, not recurse into ensure
      // or try to reacquire the physical/setup lifecycle lease.
      expect(await mgr.getOrAttachClient(sandboxId)).toBe(client)
      await cleanupExposureOnContact(sandboxId, client)
    }
    const mgr = new VmSandboxManager(h.deps)
    try {
      await mgr.ensureSandbox(id, agentOpts)
      expect(h.ensureCalls).toHaveLength(1)
      expect(contacts).toBe(1)
      const [ack] = await db
        .select()
        .from(sandboxExposureCleanup)
        .where(eq(sandboxExposureCleanup.targetId, `vm:${id}`))
      expect(ack!.status).toBe('done')
    } finally {
      await mgr.cleanup()
      await db.delete(sandboxExposureCleanup).where(eq(sandboxExposureCleanup.targetId, `vm:${id}`))
    }
  })

  test('no-create attachment delegates to durable existing-box discovery', async () => {
    const found = { getOrAttachClient: async () => ({}) }
    await expect(
      VmSandboxManager.prototype.attachExistingSandbox.call(found as any, 's', { workspacePath: '/workspace' })
    ).resolves.toBe(true)
    const absent = { getOrAttachClient: async () => null }
    await expect(
      VmSandboxManager.prototype.attachExistingSandbox.call(absent as any, 's', { workspacePath: '/workspace' })
    ).resolves.toBe(false)
  })

  test('uses the durable VM box generation to fence stale stops across manager instances', async () => {
    const h = makeHarness()
    let leaseTail = Promise.resolve()
    h.deps.withSetupLease = async <T>(_sandboxId: string, operation: () => Promise<T>) => {
      const previous = leaseTail
      const release = Promise.withResolvers<void>()
      leaseTail = previous.then(() => release.promise)
      await previous
      try {
        return await operation()
      } finally {
        release.resolve()
      }
    }
    const newerEnsureReady = Promise.withResolvers<void>()
    const releaseNewerEnsure = Promise.withResolvers<void>()
    let blockNewerEnsure = false
    const ensureBox = h.deps.ensureBox!
    h.deps.ensureBox = async (options) => {
      const result = await ensureBox(options)
      if (blockNewerEnsure) {
        blockNewerEnsure = false
        newerEnsureReady.resolve()
        await releaseNewerEnsure.promise
      }
      h.setMachineBoxRow({
        machineId: result.box.machineId,
        port: result.box.port,
        status: 'ready',
        reconcilableSpecHash: options.env.FICUS_BOX_SPEC_HASH,
      })
      return result
    }
    const staleManager = new VmSandboxManager(h.deps)
    const currentManager = new VmSandboxManager(h.deps)
    const sandboxId = 'agent_generation_fence'

    await staleManager.ensureSandbox(sandboxId, { ...agentOpts, lifecycleGeneration: 'generation-a' })
    blockNewerEnsure = true
    const newerEnsure = currentManager.ensureSandbox(sandboxId, {
      ...agentOpts,
      lifecycleGeneration: 'generation-b',
    })
    await newerEnsureReady.promise
    h.stopCalls.length = 0
    const staleStop = staleManager.stopSandbox(sandboxId, { lifecycleGeneration: 'generation-a' })
    await Bun.sleep(10)
    expect(h.stopCalls).toEqual([])

    releaseNewerEnsure.resolve()
    await Promise.all([newerEnsure, staleStop])
    expect(h.stopCalls).toEqual([])
    await currentManager.stopSandbox(sandboxId, { lifecycleGeneration: 'generation-b' })
    expect(h.stopCalls).toEqual([sandboxId])
  })

  test('an absent authoritative row settles a fenced stop without caller-generation fallback', async () => {
    const h = makeHarness()
    const manager = new VmSandboxManager(h.deps)
    const sandboxId = 'agent_absent_generation_fence'
    await manager.ensureSandbox(sandboxId, { ...agentOpts, lifecycleGeneration: 'generation-a' })
    const client = (manager as any).sandboxes.get(sandboxId).client as FakeClient
    h.stopCalls.length = 0
    h.deps.getMachineBox = async () => null

    await expect(manager.stopSandbox(sandboxId, { lifecycleGeneration: 'generation-a' })).resolves.toEqual({
      kind: 'not-found',
    })
    expect(h.stopCalls).toEqual([])
    expect(client.closed).toBe(1)
    expect((manager as any).sandboxes.has(sandboxId)).toBe(false)
  })

  test('setup retirement keeps durable state after an unverified physical stop', async () => {
    const h = makeHarness()
    const ensureBox = h.deps.ensureBox!
    h.deps.ensureBox = async (options) => {
      const result = await ensureBox(options)
      h.setMachineBoxRow({
        machineId: result.box.machineId,
        port: result.box.port,
        status: 'ready',
        reconcilableSpecHash: options.env.FICUS_BOX_SPEC_HASH,
      })
      return result
    }
    let setupDeletes = 0
    let unverified = false
    const stopBox = h.deps.stopBox!
    h.deps.deleteSetupState = async () => void setupDeletes++
    h.deps.stopBox = async (sandboxId) => (unverified ? { kind: 'unverified' } : stopBox(sandboxId))
    const manager = new VmSandboxManager(h.deps)
    const sandboxId = 'agent_setup_unverified'
    await manager.ensureSandbox(sandboxId, { ...agentOpts, lifecycleGeneration: 'generation-a' })
    unverified = true

    await expect(manager.retireSetupRecovery(sandboxId, 'generation-a')).resolves.toEqual({ kind: 'unverified' })
    expect(setupDeletes).toBe(0)
  })

  test('setup retirement preserves a newly woken generation and deletes state only for an exact winner', async () => {
    const h = makeHarness()
    const ensureBox = h.deps.ensureBox!
    h.deps.ensureBox = async (options) => {
      const result = await ensureBox(options)
      h.setMachineBoxRow({
        machineId: result.box.machineId,
        port: result.box.port,
        status: 'ready',
        reconcilableSpecHash: options.env.FICUS_BOX_SPEC_HASH,
      })
      return result
    }
    let setupDeletes = 0
    h.deps.deleteSetupState = async () => {
      setupDeletes++
    }
    const staleManager = new VmSandboxManager(h.deps)
    const currentManager = new VmSandboxManager(h.deps)
    const sandboxId = 'agent_setup_retirement_fence'

    await staleManager.ensureSandbox(sandboxId, { ...agentOpts, lifecycleGeneration: 'generation-a' })
    await currentManager.ensureSandbox(sandboxId, { ...agentOpts, lifecycleGeneration: 'generation-b' })
    h.stopCalls.length = 0

    await expect(staleManager.retireSetupRecovery(sandboxId, 'generation-a')).resolves.toEqual({
      kind: 'generation-mismatch',
      actualLifecycleGeneration: 'generation-b',
    })

    expect(h.stopCalls).toEqual([])
    expect(setupDeletes).toBe(0)
    await expect(currentManager.exec(sandboxId, ['echo', 'still-live'])).resolves.toEqual(Buffer.from('ok'))

    await expect(currentManager.retireSetupRecovery(sandboxId, 'generation-b')).resolves.toEqual({ kind: 'retired' })
    expect(h.stopCalls).toEqual([sandboxId])
    expect(setupDeletes).toBe(1)
  })

  test('rejects a stale legacy-resource stop before touching current same-manager generation state', async () => {
    const h = makeHarness()
    const ensureBox = h.deps.ensureBox!
    h.deps.ensureBox = async (options) => {
      const result = await ensureBox(options)
      h.setMachineBoxRow({
        machineId: result.box.machineId,
        port: result.box.port,
        status: 'ready',
        reconcilableSpecHash: options.env.FICUS_BOX_SPEC_HASH,
      })
      return result
    }
    const manager = new VmSandboxManager(h.deps)
    const sandboxId = 'agent_same_manager_generation_fence'
    await manager.ensureSandbox(sandboxId, agentOpts)
    await manager.ensureSandbox(sandboxId, { ...agentOpts, lifecycleGeneration: 'generation-b' })
    const currentState = (manager as any).sandboxes.get(sandboxId)
    const currentClient = currentState.client as FakeClient
    ;(manager as any).healthObservations.set(sandboxId, { observedAt: 1, status: 'running' })
    h.stopCalls.length = 0

    await manager.stopSandbox(sandboxId, { lifecycleGeneration: null })

    expect(h.stopCalls).toEqual([])
    expect(currentClient.closed).toBe(0)
    expect((manager as any).sandboxes.get(sandboxId)).toBe(currentState)
    expect((manager as any).healthObservations.has(sandboxId)).toBe(true)
    await expect(manager.exec(sandboxId, ['echo', 'still-live'])).resolves.toEqual(Buffer.from('ok'))

    await manager.stopSandbox(sandboxId)
    expect(h.stopCalls).toEqual([sandboxId])
    expect(currentClient.closed).toBe(1)
  })

  test('module exports VmSandboxManager', () => {
    expect(VmSandboxManager).toBeDefined()
  })

  test('concurrent stale-client recovery publishes one authenticated replacement', async () => {
    const h = makeHarness()
    h.setMachineBoxRow({ machineId: 'm1', port: 50100, status: 'ready' })
    const mgr = new VmSandboxManager(h.deps)
    const stale = (await mgr.getOrAttachClient('squad_s1')) as any as FakeClient
    stale.healthError = Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } })

    const recovered = await Promise.all(
      Array.from({ length: 10 }, () => mgr.recoverClient('squad_s1', stale as any, stale.healthError!))
    )

    expect(new Set(recovered).size).toBe(1)
    expect(recovered[0]).not.toBe(stale as any)
    expect(h.addForwardCalls).toHaveLength(2) // initial attach + one exact refresh
    expect(h.createdEndpoints).toHaveLength(2)
    expect(mgr.getClientForSandbox('squad_s1')).toBeNull()
    expect(await mgr.getOrAttachClient('squad_s1')).toBe(recovered[0])
  })

  test('serializes stop behind a gated ensure so teardown cannot be resurrected', async () => {
    const h = makeHarness()
    const originalEnsure = h.deps.ensureBox!
    let entered!: () => void
    const enteredEnsure = new Promise<void>((resolve) => {
      entered = resolve
    })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    h.deps.ensureBox = async (opts) => {
      entered()
      await gate
      return originalEnsure(opts)
    }
    const mgr = new VmSandboxManager(h.deps)
    const ensuring = mgr.ensureSandbox('squad_s1', squadOpts)
    await enteredEnsure
    const stopping = mgr.stopSandbox('squad_s1')
    expect(h.stopCalls).toHaveLength(0)
    release()
    await expect(ensuring).rejects.toThrow('Sandbox not found')
    await stopping
    expect(mgr.getClientForSandbox('squad_s1')).toBeNull()
    expect(h.stopCalls).toEqual(['squad_s1'])
  })

  test('serializes remove behind gated recovery so a candidate cannot survive teardown', async () => {
    const h = makeHarness()
    const originalRefresh = h.deps.refreshForward!
    let entered!: () => void
    const enteredRefresh = new Promise<void>((resolve) => {
      entered = resolve
    })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    h.deps.refreshForward = async (machine, port) => {
      entered()
      await gate
      return originalRefresh(machine, port)
    }
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)
    h.setMachineBoxRow({ machineId: 'm1', port: 50100, status: 'ready' })
    const failed = mgr.getClientForSandbox('squad_s1') as any as FakeClient
    failed.healthError = new Error('socket closed')
    const recovering = mgr.recoverClient('squad_s1', failed as any, failed.healthError)
    await enteredRefresh
    const removing = mgr.removeSandbox('squad_s1')
    expect(h.removeCalls).toHaveLength(0)
    release()
    await recovering
    await removing
    expect(mgr.getClientForSandbox('squad_s1')).toBeNull()
    expect(h.removeCalls).toEqual([{ sandboxId: 'squad_s1', archivePrivate: false, timeoutMs: 5 * 60_000 }])
  })

  test('serializes a full ensure publication behind exact-forward recovery', async () => {
    const h = makeHarness()
    const originalRefresh = h.deps.refreshForward!
    let entered!: () => void
    const enteredRefresh = new Promise<void>((resolve) => {
      entered = resolve
    })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    h.deps.refreshForward = async (machine, port) => {
      entered()
      await gate
      return originalRefresh(machine, port)
    }
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)
    h.setMachineBoxRow({ machineId: 'm1', port: 50100, status: 'ready' })
    const failed = mgr.getClientForSandbox('squad_s1') as any as FakeClient
    failed.healthError = Object.assign(new Error('reset'), { code: 'ECONNRESET' })
    const recovering = mgr.recoverClient('squad_s1', failed as any, failed.healthError)
    await enteredRefresh
    const ensuring = mgr.ensureSandbox('squad_s1', squadOpts)
    await Promise.resolve()
    expect(h.ensureCalls).toHaveLength(1)
    release()
    const recovered = await recovering
    await ensuring
    expect(h.ensureCalls).toHaveLength(2)
    expect(mgr.getClientForSandbox('squad_s1')).not.toBe(recovered)
  })

  test('serializes same-machine token rotation so stale recovery cleans only its generation', async () => {
    const h = makeHarness()
    let token = 'old-token'
    const originalEnsure = h.deps.ensureBox!
    h.deps.ensureBox = async (opts) => {
      const placed = await originalEnsure(opts)
      placed.box.authToken = token
      return placed
    }
    h.deps.getMachineBox = async (sandboxId) =>
      ({
        sandboxId,
        machineId: 'm1',
        unixUser: 'ficus',
        port: 50100,
        status: 'ready',
        authToken: token,
        updatedAt: new Date(),
      }) as any
    const originalRefresh = h.deps.refreshForward!
    let entered!: () => void
    const enteredRefresh = new Promise<void>((resolve) => {
      entered = resolve
    })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    h.deps.refreshForward = async (machine, port) => {
      entered()
      await gate
      return originalRefresh(machine, port)
    }
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)
    const failed = mgr.getClientForSandbox('squad_s1') as any as FakeClient
    failed.healthError = Object.assign(new Error('reset'), { code: 'ECONNRESET' })
    const recovering = mgr.recoverClient('squad_s1', failed as any, failed.healthError)
    await enteredRefresh
    token = 'new-token'
    const ensuring = mgr.ensureSandbox('squad_s1', squadOpts)
    release()
    await expect(recovering).rejects.toThrow('changed while its connection was recovering')
    await ensuring
    expect(mgr.getClientForSandbox('squad_s1')).not.toBe(failed)
    expect(h.ensureCalls).toHaveLength(2)
  })

  test('classifies an authenticated uptime regression as a box-server restart', async () => {
    const h = makeHarness()
    h.setMachineBoxRow({ machineId: 'm1', port: 50100, status: 'ready' })
    const mgr = new VmSandboxManager(h.deps)
    const failed = (await mgr.getOrAttachClient('squad_s1')) as any as FakeClient
    failed.uptimeSeconds = 120
    await mgr.getSandboxStatus('squad_s1')
    failed.healthError = Object.assign(new Error('reset'), { code: 'ECONNRESET' })
    const priorLog = console.log
    const lines: string[] = []
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '))
    }
    try {
      await mgr.recoverClient('squad_s1', failed as any, failed.healthError)
    } finally {
      console.log = priorLog
    }
    expect(lines.find((line) => line.includes('VM transport recovery complete'))).toContain('"box":"restart_observed"')
  })

  test('projects ControlMaster loss with reverse rebound using bounded diagnostics', async () => {
    const h = makeHarness()
    h.setMachineBoxRow({ machineId: 'm1', port: 50100, status: 'ready' })
    h.deps.refreshForwardDetailed = async () => ({
      localPort: 61001,
      master: 'restarted',
      forward: 'rebound',
      reverses: 'invalidated',
    })
    h.deps.resolveBoxApiTransport = async () => ({
      url: 'http://127.0.0.1:49000',
      reverse: 'bound',
      allocation: 'pinned',
    })
    const mgr = new VmSandboxManager(h.deps)
    const failed = (await mgr.getOrAttachClient('squad_s1')) as any as FakeClient
    failed.healthError = new Error('socket closed')
    const priorLog = console.log
    const lines: string[] = []
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '))
    }
    try {
      await mgr.recoverClient('squad_s1', failed as any, failed.healthError)
    } finally {
      console.log = priorLog
    }
    const complete = lines.find((line) => line.includes('VM transport recovery complete'))
    expect(complete).toContain('"master":"restarted"')
    expect(complete).toContain('"reverse":"rebound"')
  })

  test('projects reverse-tunnel loss without exposing the direct callback URL', async () => {
    const h = makeHarness()
    h.setMachineBoxRow({ machineId: 'm1', port: 50100, status: 'ready' })
    h.deps.refreshForwardDetailed = async () => ({
      localPort: 61001,
      master: 'preserved',
      forward: 'rebound',
      reverses: 'preserved',
    })
    h.deps.resolveBoxApiTransport = async () => ({
      url: 'https://user:secret@example.com/?token=hidden',
      reverse: 'lost',
      allocation: 'direct_fallback',
    })
    const mgr = new VmSandboxManager(h.deps)
    const failed = (await mgr.getOrAttachClient('squad_s1')) as any as FakeClient
    failed.healthError = new Error('socket closed')
    const priorLog = console.log
    const lines: string[] = []
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '))
    }
    try {
      await mgr.recoverClient('squad_s1', failed as any, failed.healthError)
    } finally {
      console.log = priorLog
    }
    const complete = lines.find((line) => line.includes('VM transport recovery complete')) ?? ''
    expect(complete).toContain('"reverse":"lost"')
    expect(complete).not.toContain('secret')
    expect(complete).not.toContain('example.com')
  })

  test('a delayed old exec failure repairs against the client that launched it', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)
    h.setMachineBoxRow({ machineId: 'm1', port: 50100, status: 'ready' })
    const stale = [...h.clients.values()][0]
    const delayed = new EventEmitter() as any
    delayed.invocationId = 'old-invocation'
    delayed.cancelAndWait = async () => {
      throw new Error('old transport gone')
    }
    stale.bash = () => delayed

    const failedClients: unknown[] = []
    const originalRecover = mgr.recoverClient.bind(mgr)
    ;(mgr as any).recoverClient = async (id: string, failed: unknown, cause: Error) => {
      failedClients.push(failed)
      return originalRecover(id, failed as any, cause)
    }
    const exec = mgr.exec('squad_s1', ['echo', 'once']).catch(() => undefined)
    stale.healthError = new Error('socket closed')
    await originalRecover('squad_s1', stale as any, stale.healthError)
    delayed.emit('error', new Error('late generation-one failure'))
    await exec

    expect(failedClients.at(-1)).toBe(stale as any)
  })

  test('does not claim a legacy physically-ready box is setup-ready without durable state', async () => {
    const h = makeHarness()
    h.setBoxStatus('ready')
    h.setSetupState(null)
    const mgr = new VmSandboxManager(h.deps)
    expect(await mgr.getSandboxStatus('squad_legacy')).toMatchObject({
      status: 'starting',
      reason: 'sandbox setup has not been reconciled',
      devboxReady: false,
    })
  })

  describe('live startup health projection', () => {
    for (const readiness of ['missing', 'pending', 'reconciling'] as const) {
      for (const condition of ['overloaded', 'Docker unresponsive', 'normal startup'] as const) {
        test(`${readiness} setup preserves ${condition} diagnostics without changing setup`, async () => {
          const h = makeHarness()
          h.setBoxStatus('ready')
          h.setMachineBoxRow({ machineId: 'm1', port: 50100, status: 'ready' })
          const setup: VmSetupState | null =
            readiness === 'missing'
              ? null
              : {
                  sandboxId: 'squad_s1',
                  desiredFingerprint: 'startup-fingerprint',
                  readiness,
                  reasons: [],
                  attemptCount: 0,
                  nextAttemptAt: null,
                  pendingInvocationId: null,
                  pendingInvocationKind: null,
                  lastFailureClass: null,
                  lastAttemptAt: null,
                  updatedAt: new Date('2026-10-28T00:00:00Z'),
                }
          const priorSetup = structuredClone(setup)
          h.setSetupState(setup)
          let repairCalls = 0
          const repair = h.deps.markSetupRepairNeeded
          h.deps.markSetupRepairNeeded = async (...args) => {
            repairCalls++
            return repair(...args)
          }
          const mgr = new VmSandboxManager(h.deps)
          // Attach a live client, not a successful setup/ensure or an idle box.
          expect(await mgr.getOrAttachClient('squad_s1')).not.toBeNull()
          const client = [...h.clients.values()][0]
          const pressure: NonNullable<HealthResponse['pressure']> = {
            cpus: 8,
            load: condition === 'overloaded' ? [28, 24, 20] : [1, 1, 1],
            memTotalMb: 16_384,
            memAvailableMb: 8_192,
          }
          const runtimeHealth: NonNullable<HealthResponse['runtimeHealth']> =
            condition === 'Docker unresponsive'
              ? { status: 'degraded', reason: 'Docker did not answer within 15s' }
              : { status: 'ready' }
          client.health = async () => {
            client.healthCalls++
            return { healthy: true, devboxReady: false, version: 'test', uptimeSeconds: 1, pressure, runtimeHealth }
          }

          const status = await mgr.getSandboxStatus('squad_s1')
          expect(client.healthCalls).toBe(1)
          expect(status).toMatchObject({ status: 'starting', chain: { boxServer: 'up' }, pressure, runtimeHealth })
          expect(status.reason).toBe(
            condition === 'Docker unresponsive'
              ? 'Docker did not answer within 15s'
              : readiness === 'missing'
                ? 'sandbox setup has not been reconciled'
                : 'required sandbox assets are not ready'
          )
          expect(status.degradation).toBeUndefined()
          // Pending readiness is now an explicit API fact, not a promotion to
          // execution-ready or a mutation of the durable setup generation.
          expect(status.readiness).toBe(readiness === 'missing' ? undefined : readiness)
          expect(status.devboxReady).toBe(false)
          expect(status.assetsRefreshPending).toBeUndefined()
          expect(repairCalls).toBe(0)
          expect(await h.deps.getSetupState('squad_s1')).toEqual(priorSetup)
          expect(h.ensureCalls).toHaveLength(0)
          expect(h.stopCalls).toHaveLength(0)
          expect(h.removeCalls).toHaveLength(0)
        })
      }
    }
  })

  test('projects runtime degradation without marking assets broken and clears it after recovery', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)
    const client = [...h.clients.values()][0]
    let degraded = true
    client.health = async () => ({
      healthy: true,
      devboxReady: true,
      version: 'test',
      uptimeSeconds: 1,
      runtimeHealth: degraded
        ? { status: 'degraded', reason: 'Docker did not answer within 15s' }
        : { status: 'ready' },
    })
    expect(await mgr.getSandboxStatus('squad_s1')).toMatchObject({
      status: 'running',
      readiness: 'ready_degraded',
      devboxReady: true,
      reason: 'Docker did not answer within 15s',
      runtimeHealth: { status: 'degraded', reason: 'Docker did not answer within 15s' },
    })
    expect((await h.deps.getSetupState('squad_s1'))?.readiness).toBe('ready')
    await expect(mgr.exec('squad_s1', ['echo', 'diagnostic'])).resolves.toEqual(Buffer.from('ok'))
    expect(client.bashCalls.at(-1)?.command).toBe("'echo' 'diagnostic'")
    degraded = false
    const recovered = await mgr.getSandboxStatus('squad_s1')
    expect(recovered).toMatchObject({ status: 'running', readiness: 'ready', runtimeHealth: { status: 'ready' } })
    expect(recovered.reason).toBeUndefined()
  })

  test('persists live Devbox cache loss so lifecycle repair becomes due', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)
    const client = [...h.clients.values()][0]
    client.health = async () => ({
      healthy: true,
      devboxReady: client.devboxReadyCalls >= 2,
      version: 'test',
      uptimeSeconds: 1,
    })

    expect(await mgr.getSandboxStatus('squad_s1')).toMatchObject({
      status: 'running',
      readiness: 'ready_degraded',
      degradation: { reasons: ['devbox_unavailable'], attemptCount: 0 },
    })
    await mgr.ensureSandbox('squad_s1', squadOpts)
    expect([...h.clients.values()].reduce((sum, value) => sum + value.devboxReadyCalls, 0)).toBe(2)
    expect(await mgr.getSandboxStatus('squad_s1')).toMatchObject({ status: 'running', readiness: 'ready' })
  })

  test('status discovery distinguishes failed typed transport recovery from healthy Devbox cache loss', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)
    const client = [...h.clients.values()][0]
    client.healthError = Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } })

    expect(await mgr.getSandboxStatus('squad_s1')).toMatchObject({
      status: 'running',
      readiness: 'ready_degraded',
      devboxReady: false,
      degradation: { reasons: ['transport_recovery_failed'], attemptCount: 0 },
    })
  })

  test('reports a live box as running with durable degraded setup readiness', async () => {
    const h = makeHarness()
    h.setBoxStatus('ready')
    h.setSetupState({
      sandboxId: 'squad_s1',
      desiredFingerprint: 'f',
      readiness: 'ready_degraded',
      reasons: ['devbox_unavailable'],
      attemptCount: 2,
      nextAttemptAt: new Date('2026-01-01T00:02:00Z'),
      pendingInvocationId: null,
      pendingInvocationKind: null,
      lastFailureClass: null,
      lastAttemptAt: new Date(),
      updatedAt: new Date(),
    })
    const mgr = new VmSandboxManager(h.deps)

    expect(await mgr.getSandboxStatus('squad_s1')).toMatchObject({
      status: 'running',
      readiness: 'ready_degraded',
      devboxReady: false,
      degradation: { reasons: ['devbox_unavailable'], attemptCount: 2, nextAttemptAt: '2026-01-01T00:02:00.000Z' },
    })
  })

  test('managed toolchain clear uses the isolated box-home directory', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('agent_a1', agentOpts)
    const client = [...h.clients.values()].at(-1)!

    const progress: SandboxSetupProgressEvent[] = []
    observeSandboxSetupProgress(mgr, 'agent_a1', (event) => progress.push(event))
    expect(
      await mgr.reconcileToolchain('agent_a1', agentOpts, {
        reportStage: async () => {},
      })
    ).toBe('cleared')
    expect(client.bashCalls.at(-1)?.command).toContain('/home/box_')
    expect(client.bashCalls.at(-1)?.command).toContain('/.ficus/toolchain/.ready')
    expect(client.bashCalls.at(-1)?.command).not.toContain('/.ficus/devbox')
    expect(client.toolchainReadyCalls).toEqual([false])
    expect(progress[0]).toMatchObject({ type: 'started', reason: 'toolchain_reconcile' })
    expect(progress.at(-1)).toMatchObject({ type: 'finished', outcome: 'ready' })
  })

  test('managed toolchain current marker emits no progress and mutation failure is reported', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('agent_a1', agentOpts)
    const client = [...h.clients.values()].at(-1)!
    const progress: SandboxSetupProgressEvent[] = []
    observeSandboxSetupProgress(mgr, 'agent_a1', (event) => progress.push(event))
    ;(client as any).read = async () => ({ content: Buffer.from('fingerprint').toString('base64') })

    await expect(
      mgr.reconcileToolchain('agent_a1', agentOpts, {
        config: { packages: ['a'] },
        fingerprint: 'fingerprint',
        devboxJson: '{}',
        reportStage: async () => {},
      })
    ).resolves.toBe('unchanged')
    expect(progress).toEqual([])
    ;(client as any).read = async () => ({ content: Buffer.from('stale').toString('base64') })
    client.toolchainReady = async () => {
      throw new Error('activation failed')
    }
    await expect(
      mgr.reconcileToolchain('agent_a1', agentOpts, {
        config: { packages: ['a'] },
        fingerprint: 'fingerprint',
        devboxJson: '{}',
        reportStage: async () => {},
      })
    ).rejects.toMatchObject({ code: 'activation_failed' })
    expect(progress[0]).toMatchObject({ type: 'started', reason: 'toolchain_reconcile' })
    expect(progress.at(-1)).toMatchObject({ type: 'finished', outcome: 'failed' })
  })

  test('ensureSandbox derives BoxEnv, creates a client on the stripped endpoint, tracks the box', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)

    const result = await mgr.ensureSandbox('squad_s1', squadOpts)

    expect(result).toBe('squad_s1')
    expect(h.ensureCalls).toHaveLength(1)
    const call = h.ensureCalls[0]
    expect(call.sandboxId).toBe('squad_s1')
    expect(call.role).toBe('squad')

    // Env parity: identity + secrets + spec hash are all rendered.
    expect(call.env.FICUS_SANDBOX_ID).toBe('squad_s1')
    expect(call.env.FICUS_SQUAD_ID).toBe('s1')
    expect(call.env.FICUS_SANDBOX_UMASK).toBe('0002')
    expect(call.env.GITHUB_TOKEN).toBeUndefined()
    expect(call.env.GH_TOKEN).toBeUndefined()
    expect(call.env.GIT_USER_NAME).toBe('Bot')
    expect(call.env.GIT_USER_EMAIL).toBe('bot@example.com')
    expect(call.env.SANDBOX_CALLBACK_SECRET).toBe('cbsecret')
    expect(call.env.APP_URL).toBe('https://app.example.com')
    // The callback URL is the reverse tunnel (resolveBoxApiUrl), NEVER the
    // public-looking APP_URL — the tunnel is the default box→core path.
    expect(call.env.FICUS_API_URL).toBe('http://127.0.0.1:59999')
    expect(call.env.FICUS_BOX_SPEC_HASH).toBe(mgr.computeSpecHash(squadOpts))
    // EnsureBoxOpts.specHash is NOT just computeSpecHash(opts) — it folds in a
    // hash of the caller env too (computeProvisioningMarker), so box-manager's
    // resume fast path also busts on a rotated secret, not only a bundle/role/
    // provision-script change. Reconstructed here from the same env the
    // assertions above just verified, matching computeProvisioningMarker's
    // canonicalization exactly.
    expect(call.specHash).toBe(computeProvisioningMarker(mgr.computeSpecHash(squadOpts), call.env))
    expect(call.specHash).not.toBe(mgr.computeSpecHash(squadOpts))
    // FICUS_SANDBOX_ROLE mirrors pod-spec: a squad box is 'squad'.
    expect(call.env.FICUS_SANDBOX_ROLE).toBe('squad')

    // Client created against host:port (no scheme), carrying the box row's
    // executor auth token so every request passes the server's auth gate.
    expect(h.createdEndpoints).toHaveLength(1)
    expect(h.createdEndpoints[0]).toMatch(/^127\.0\.0\.1:\d+$/)
    expect(h.createdClientTokens).toEqual(['tok-squad_s1'])

    expect(mgr.hasSandbox('squad_s1')).toBe(true)
    expect(mgr.getClient('squad_s1')).not.toBeNull()
    // 'vm' isn't in the SandboxRuntime union until Task 5 adds it.
    expect(mgr.getSandboxRuntime('squad_s1')).toBe('vm' as SandboxRuntime)
  })

  test('ensureSandbox is idempotent / deduplicated per sandbox', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    const [a, b] = await Promise.all([
      mgr.ensureSandbox('squad_s1', squadOpts),
      mgr.ensureSandbox('squad_s1', squadOpts),
    ])
    expect(a).toBe('squad_s1')
    expect(b).toBe('squad_s1')
    // Concurrent identical calls share the in-flight run.
    expect(h.ensureCalls).toHaveLength(1)
  })

  test('replays physical setup progress to an in-flight ensure joiner', async () => {
    const h = makeHarness()
    const originalEnsureBox = h.deps.ensureBox!
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    let started!: () => void
    const setupStarted = new Promise<void>((resolve) => (started = resolve))
    let physicalCalls = 0
    h.deps.ensureBox = async (opts) => {
      physicalCalls++
      const finish = opts.beginPhysicalWork?.('runtime_start')
      started()
      await gate
      try {
        return await originalEnsureBox(opts)
      } finally {
        finish?.('ready')
      }
    }
    const mgr = new VmSandboxManager(h.deps)
    const firstEvents: SandboxSetupProgressEvent[] = []
    const joinedEvents: SandboxSetupProgressEvent[] = []
    observeSandboxSetupProgress(mgr, 'squad_s1', (event) => firstEvents.push(event))

    const first = mgr.ensureSandbox('squad_s1', squadOpts)
    await setupStarted
    observeSandboxSetupProgress(mgr, 'squad_s1', (event) => joinedEvents.push(event))
    const joined = mgr.ensureSandbox('squad_s1', squadOpts)

    expect(joinedEvents[0]).toMatchObject({ type: 'started', reason: 'runtime_start' })
    expect(joinedEvents[0]?.operationId).toBe(firstEvents[0]?.operationId)
    release()
    await Promise.all([first, joined])
    expect(joinedEvents.at(-1)).toMatchObject({ type: 'finished', outcome: 'ready' })
    expect(physicalCalls).toBe(1)
  })

  test('placement-once: resolves the machine a single time and hands its id to ensureBox', async () => {
    const h = makeHarness()
    // resolveBoxApiUrl (the reverse-tunnel callback — always consulted now)
    // must reuse the SAME resolved machine rather than placing a second time.
    const mgr = new VmSandboxManager(h.deps)

    await mgr.ensureSandbox('squad_s1', squadOpts)

    // Machine resolved exactly once for the whole ensure.
    expect(h.resolveMachineCalls).toEqual([
      {
        sandboxId: 'squad_s1',
        role: 'squad',
        squadId: 's1',
        explicitMachineId: null,
        dedicated: false,
        allowReadyReconnect: true,
      },
    ])
    // ensureBox received the resolved machine's id (no undefined pin, no re-placement).
    expect(h.ensureCalls).toHaveLength(1)
    expect(h.ensureCalls[0].machineId).toBe('m1')
    // The reverse-tunnel callback targeted that same machine.
    expect(h.resolveBoxApiUrlCalls).toEqual(['m1'])
  })

  test('callback URL always delegates to resolveBoxApiUrl — a public APP_URL no longer short-circuits', async () => {
    const h = makeHarness()
    // APP_URL defaults to the public-LOOKING 'https://app.example.com'. The old
    // heuristic would have baked it as FICUS_API_URL directly, returning BEFORE
    // resolveBoxApiUrl was ever consulted — a footgun when the URL is gated or
    // unreachable from the box. The reverse tunnel is the default now.
    const mgr = new VmSandboxManager(h.deps)

    await mgr.ensureSandbox('squad_s1', squadOpts)

    const call = h.ensureCalls[0]
    // Callback URL is resolveBoxApiUrl's result, NOT the public APP_URL.
    expect(call.env.FICUS_API_URL).toBe('http://127.0.0.1:59999')
    expect(h.resolveBoxApiUrlCalls).toEqual(['m1'])
    // APP_URL env still carries the public app url (distinct from the callback URL).
    expect(call.env.APP_URL).toBe('https://app.example.com')
  })

  test('placement-once: an explicit machineId pin is honored and threaded to ensureBox', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    const pinned: SandboxOptions = { ...squadOpts, machineId: 'm-pinned' }

    await mgr.ensureSandbox('squad_s1', pinned)

    expect(h.resolveMachineCalls).toEqual([
      {
        sandboxId: 'squad_s1',
        role: 'squad',
        squadId: 's1',
        explicitMachineId: 'm-pinned',
        dedicated: false,
        allowReadyReconnect: true,
      },
    ])
    expect(h.ensureCalls[0].machineId).toBe('m-pinned')
  })

  test('a bind rejected by a reaper-claimed machine re-places once (env rebuilt against the new machine)', async () => {
    // The empty-machine reaper can CLAIM the resolved machine (status flip to
    // 'reaping') between placement and ensureBox's bind; the bind then throws
    // MachineNotReadyError. The manager must treat that as re-placeable: re-run
    // placement AND rebuild the (machine-specific) env, then succeed — never
    // surface it as an agent-visible failure.
    let placement = 0
    const h = makeHarness({ machineForSandbox: () => (placement++ === 0 ? 'm-reaped' : 'm-fresh') })
    // The callback URL is per-machine (reverse tunnel) by default, so a re-place
    // must rebuild the env against the fresh machine.
    const realEnsure = h.deps.ensureBox!
    let ensureAttempts = 0
    h.deps.ensureBox = async (o: EnsureBoxOpts) => {
      ensureAttempts++
      const finish = o.beginPhysicalWork?.('runtime_start')
      if (ensureAttempts === 1) {
        finish?.('failed')
        throw new MachineNotReadyError(`machine ${o.machineId} is not ready (status reaping); refusing to bind`)
      }
      const result = await realEnsure(o)
      finish?.('ready')
      return result
    }
    const mgr = new VmSandboxManager(h.deps)
    const progress: SandboxSetupProgressEvent[] = []
    observeSandboxSetupProgress(mgr, 'squad_s1', (event) => progress.push(event))

    const result = await mgr.ensureSandbox('squad_s1', squadOpts)

    expect(result).toBe('squad_s1')
    expect(ensureAttempts).toBe(2)
    // Placement ran again (fresh machine), and the reverse-tunnel callback env
    // was rebuilt against the NEW machine — not reused from the doomed one.
    expect(h.resolveMachineCalls).toHaveLength(2)
    expect(h.resolveBoxApiUrlCalls).toEqual(['m-reaped', 'm-fresh'])
    expect(mgr.hasSandbox('squad_s1')).toBe(true)
    const physicalStarts = progress.filter((event) => event.type === 'started' && event.reason === 'runtime_start')
    expect(physicalStarts).toHaveLength(1)
    expect(progress.filter((event) => event.operationId === physicalStarts[0]!.operationId)).toEqual([
      physicalStarts[0],
      expect.objectContaining({ type: 'finished', outcome: 'ready' }),
    ])
  })

  test('a second consecutive bind rejection propagates (the re-place is bounded)', async () => {
    const h = makeHarness()
    h.deps.ensureBox = async (o: EnsureBoxOpts) => {
      throw new MachineNotReadyError(`machine ${o.machineId} is not ready (status reaping); refusing to bind`)
    }
    const mgr = new VmSandboxManager(h.deps)

    await expect(mgr.ensureSandbox('squad_s1', squadOpts)).rejects.toBeInstanceOf(MachineNotReadyError)
    expect(h.resolveMachineCalls).toHaveLength(2) // exactly one re-place, then surface
  })

  test('an agent box scoped to a squad reaches placement with role=agent + that squadId (squad-per-VM engages)', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    // A collaborating agent box carries the squad it works in (slice-6 setter);
    // placement must see role=agent + that squadId so squad-per-VM keys on it.
    const squadAgentOpts: SandboxOptions = {
      workspacePath: '/core/host/private',
      squadId: 's1',
      k8s: { sandboxType: 'agent' },
    }

    await mgr.ensureSandbox('agent_a1', squadAgentOpts)

    expect(h.resolveMachineCalls).toEqual([
      {
        sandboxId: 'agent_a1',
        role: 'agent',
        squadId: 's1',
        explicitMachineId: null,
        dedicated: false,
        allowReadyReconnect: true,
      },
    ])
  })

  test('a solo agent reaches placement with no squadId (commons request)', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)

    // agentOpts carries no squadId, and getSquadIdFromSandbox('agent_a1') is null,
    // so placement sees a solo agent → the commons path (no squadId).
    await mgr.ensureSandbox('agent_a1', agentOpts)

    expect(h.resolveMachineCalls).toHaveLength(1)
    const req = h.resolveMachineCalls[0]
    expect(req.sandboxId).toBe('agent_a1')
    expect(req.role).toBe('agent')
    expect(req.squadId).toBeUndefined()
    expect(req.explicitMachineId).toBeNull()
    expect(req.dedicated).toBe(false)
  })

  test('a system-manager box reaches placement as role=system-manager with no squadId', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    const smOpts: SandboxOptions = { workspacePath: '/core/host/private', k8s: { sandboxType: 'system-manager' } }

    await mgr.ensureSandbox('system_manager_x', smOpts)

    const req = h.resolveMachineCalls[0]
    expect(req.role).toBe('system-manager')
    expect(req.squadId).toBeUndefined()
  })

  test('the dedicated flag is threaded from opts into the placement request', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    const dedicatedOpts: SandboxOptions = { ...agentOpts, dedicated: true }

    await mgr.ensureSandbox('agent_a1', dedicatedOpts)

    expect(h.resolveMachineCalls[0].dedicated).toBe(true)
  })

  test('the resolved machine is the exact one ensureBox is pinned to', async () => {
    const h = makeHarness({ machineForSandbox: () => 'm-resolved' })
    const mgr = new VmSandboxManager(h.deps)

    await mgr.ensureSandbox('squad_s1', squadOpts)

    // resolvePlacement ran once and its machine id is what ensureBox is pinned to.
    expect(h.resolveMachineCalls).toHaveLength(1)
    expect(h.ensureCalls[0].machineId).toBe('m-resolved')
  })

  test('syncBoxFiles runs after ensureBox and before ensure returns, with a live client', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)

    await mgr.ensureSandbox('squad_s1', squadOpts)

    // Order: the box is ensured, THEN files are synced.
    const ensureIdx = h.log.indexOf('ensureBox:squad_s1')
    const syncIdx = h.log.indexOf('sync:squad_s1')
    expect(ensureIdx).toBeGreaterThanOrEqual(0)
    expect(syncIdx).toBeGreaterThan(ensureIdx)
    // Sync used the tracked client (the fake sync writes the CLI through it).
    const client = [...h.clients.values()][0]
    expect(client.writeCalls.map((w) => w.path)).toContain(`/home/${boxUnixUser('squad_s1')}/bin/ficus`)
  })

  test('bridges selected asset mutation progress through the manager hub', async () => {
    const h = makeHarness()
    h.setSyncBoxFiles(async (_client, _sandboxId, _opts, _box, _fence, trackSetupWork) => {
      await trackSetupWork!(async () => undefined)
    })
    const mgr = new VmSandboxManager(h.deps)
    const progress: SandboxSetupProgressEvent[] = []
    observeSandboxSetupProgress(mgr, 'squad_s1', (event) => progress.push(event))

    await mgr.ensureSandbox('squad_s1', squadOpts)

    const assetStart = progress.find((event) => event.type === 'started' && event.reason === 'asset_reconcile')!
    expect(assetStart).toBeDefined()
    expect(progress.filter((event) => event.operationId === assetStart.operationId).at(-1)).toMatchObject({
      type: 'finished',
      outcome: 'ready',
    })
  })

  test('bridges failed asset mutation progress without swallowing the error', async () => {
    const h = makeHarness()
    const error = new Error('asset mutation failed')
    h.setSyncBoxFiles(async (_client, _sandboxId, _opts, _box, _fence, trackSetupWork) => {
      await trackSetupWork!(async () => Promise.reject(error))
    })
    const mgr = new VmSandboxManager(h.deps)
    const progress: SandboxSetupProgressEvent[] = []
    observeSandboxSetupProgress(mgr, 'squad_s1', (event) => progress.push(event))

    await expect(mgr.ensureSandbox('squad_s1', squadOpts)).rejects.toMatchObject({
      name: 'VmPostProvisionSetupError',
      cause: error,
      message: error.message,
    })

    expect(progress.find((event) => event.type === 'finished' && event.outcome === 'failed')).toBeDefined()
  })

  test('a syncBoxFiles failure is fatal for the ensure', async () => {
    const h = makeHarness()
    h.setSyncBoxFiles(async () => {
      throw new Error('sync exploded')
    })
    const mgr = new VmSandboxManager(h.deps)
    await expect(mgr.ensureSandbox('squad_s1', squadOpts)).rejects.toThrow('sync exploded')
    expect(await mgr.getSandboxStatus('squad_s1')).toMatchObject({
      status: 'starting',
      reason: 'required sandbox assets are not ready',
    })
  })

  test('publishes the file-sync fence before admitting every required-asset Bash effect', async () => {
    const h = makeHarness()
    let observedId: string | undefined
    h.setSyncBoxFiles(async (client, sandboxId, _opts, _box, fence) => {
      const id = 'stable-file-sync-id'
      await fence.before(id, 'file_sync')
      observedId = id
      h.log.push(`sync:${sandboxId}`)
      client.bash({ command: 'mkdir required', invocationId: id })
      await fence.after(id)
    })
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)

    expect(h.log.indexOf('pending:file_sync')).toBeLessThan(h.log.indexOf('sync:squad_s1'))
    expect(observedId).toBe('stable-file-sync-id')
  })

  test('a successful same-fingerprint asset refresh preserves ready without rerunning comfort setup', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)
    const seedCalls = h.seedCalls.length
    const gitCalls = [...h.clients.values()].reduce(
      (sum, client) => sum + client.bashCalls.filter((call) => call.command.startsWith('git config')).length,
      0
    )

    await mgr.ensureSandbox('squad_s1', squadOpts)
    expect(h.seedCalls).toHaveLength(seedCalls)
    expect(
      [...h.clients.values()].reduce(
        (sum, client) => sum + client.bashCalls.filter((call) => call.command.startsWith('git config')).length,
        0
      )
    ).toBe(gitCalls)
  })

  test('a non-due degraded generation refreshes assets without retrying comfort setup', async () => {
    const h = makeHarness()
    h.setSeedBoxDevbox(async () => {
      h.seedCalls.push({ sandboxId: 'squad_s1', role: 'squad' })
      throw new Error('seed unavailable')
    })
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)
    const before = await mgr.getSandboxStatus('squad_s1')
    await mgr.ensureSandbox('squad_s1', squadOpts)
    const after = await mgr.getSandboxStatus('squad_s1')

    expect(h.seedCalls).toHaveLength(1)
    expect(after).toMatchObject({
      status: 'running',
      readiness: 'ready_degraded',
      degradation: (before as any).degradation,
    })
  })

  test('reports a due degraded comfort repair as setup reconciliation', async () => {
    const h = makeHarness()
    let attempts = 0
    h.setSeedBoxDevbox(async () => {
      attempts++
      h.seedCalls.push({ sandboxId: 'squad_s1', role: 'squad' })
      if (attempts === 1) throw new Error('seed unavailable')
      return {}
    })
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)
    const degraded = await mgr.getSandboxStatus('squad_s1')
    h.setNow(new Date((degraded as any).degradation.nextAttemptAt).getTime())
    const progress: SandboxSetupProgressEvent[] = []
    observeSandboxSetupProgress(mgr, 'squad_s1', (event) => progress.push(event))

    await mgr.ensureSandbox('squad_s1', squadOpts)

    const setupStart = progress.find((event) => event.type === 'started' && event.reason === 'setup_reconcile')!
    expect(setupStart).toBeDefined()
    expect(progress.filter((event) => event.operationId === setupStart.operationId).at(-1)).toMatchObject({
      type: 'finished',
      outcome: 'ready',
    })
  })

  test('uses one attempt timestamp at the degraded repair boundary', async () => {
    const h = makeHarness()
    h.setSeedBoxDevbox(async () => {
      h.seedCalls.push({ sandboxId: 'squad_s1', role: 'squad' })
      throw new Error('seed unavailable')
    })
    const originalRestore = h.deps.restoreSetupAfterAssets!
    const originalSync = h.deps.syncBoxFiles!
    let armBoundary = false
    let nextAttemptAt = 0
    let boundaryPending = false
    let boundaryActive = false
    let boundaryReads = 0
    let restoreCalls = 0
    h.deps.now = () => {
      if (boundaryPending) {
        // The asset timer's closing read — still before the boundary.
        boundaryPending = false
        boundaryActive = true
        return 1000
      }
      if (!boundaryActive) return 1000
      return boundaryReads++ === 0 ? nextAttemptAt - 1 : nextAttemptAt
    }
    h.deps.restoreSetupAfterAssets = async (...args) => {
      restoreCalls++
      return originalRestore(...args)
    }
    // The boundary is "required assets synced, setup attempt about to start".
    // A box that already holds a (degraded) ready generation is not demoted and
    // restored around the sync, so arm on sync completion, not on restore.
    h.deps.syncBoxFiles = async (...args) => {
      await originalSync(...args)
      if (armBoundary) boundaryPending = true
    }
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)
    const degraded = await mgr.getSandboxStatus('squad_s1')
    nextAttemptAt = new Date((degraded as any).degradation.nextAttemptAt).getTime()
    armBoundary = true
    const progress: SandboxSetupProgressEvent[] = []
    observeSandboxSetupProgress(mgr, 'squad_s1', (event) => progress.push(event))

    await mgr.ensureSandbox('squad_s1', squadOpts)

    // Only the never-ready first ensure publishes pending + restores; the
    // degraded re-ensure keeps its generation through the sync.
    expect(restoreCalls).toBe(1)
    expect(h.seedCalls).toHaveLength(1)
    expect(progress.some((event) => event.type === 'started' && event.reason === 'setup_reconcile')).toBe(false)
  })

  test('a same-fingerprint required asset refresh failure revokes prior ready state', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)
    expect(await mgr.getSandboxStatus('squad_s1')).toMatchObject({ status: 'running', readiness: 'ready' })

    h.setSyncBoxFiles(async () => {
      throw new Error('refresh failed')
    })
    await expect(mgr.ensureSandbox('squad_s1', squadOpts)).rejects.toThrow('refresh failed')
    expect(await mgr.getSandboxStatus('squad_s1')).toMatchObject({
      status: 'starting',
      reason: 'required sandbox assets are not ready',
    })
  })

  test('a same-fingerprint required asset re-sync keeps a ready box running while it runs', async () => {
    // The keep-warm sweep re-ensures every live box each minute. A slow
    // re-sync must not demote an already-ready box to `starting` for its
    // duration — that was the Running/Starting status flap under host load.
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)
    expect(await mgr.getSandboxStatus('squad_s1')).toMatchObject({ status: 'running', readiness: 'ready' })

    let syncStarted!: () => void
    const started = new Promise<void>((resolve) => (syncStarted = resolve))
    let releaseSync!: () => void
    const gate = new Promise<void>((resolve) => (releaseSync = resolve))
    h.setSyncBoxFiles(async () => {
      syncStarted()
      await gate
    })

    const reEnsure = mgr.ensureSandbox('squad_s1', squadOpts)
    await started
    const duringSync = await mgr.getSandboxStatus('squad_s1')
    releaseSync()
    await reEnsure

    expect(duringSync).toMatchObject({ status: 'running', readiness: 'ready' })
    expect(await mgr.getSandboxStatus('squad_s1')).toMatchObject({ status: 'running', readiness: 'ready' })
  })

  test('devbox seeding runs AFTER file-sync, with the box role', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)

    await mgr.ensureSandbox('squad_s1', squadOpts)

    // Order: files synced, THEN the comfort set seeded (a broken sync would abort
    // the ensure before we ever seed).
    const syncIdx = h.log.indexOf('sync:squad_s1')
    const seedIdx = h.log.indexOf('seed:squad_s1')
    expect(syncIdx).toBeGreaterThanOrEqual(0)
    expect(seedIdx).toBeGreaterThan(syncIdx)
    // Seeded with the resolved box role.
    expect(h.seedCalls).toEqual([{ sandboxId: 'squad_s1', role: 'squad' }])
  })

  test('a devbox seeding failure is NON-fatal — the ensure still succeeds', async () => {
    const h = makeHarness()
    h.setSeedBoxDevbox(async () => {
      throw new Error('devbox install exploded')
    })
    const mgr = new VmSandboxManager(h.deps)

    // Contrast with syncBoxFiles (fatal): seeding failure must NOT reject the ensure.
    await expect(mgr.ensureSandbox('squad_s1', squadOpts)).resolves.toBe('squad_s1')
    expect(mgr.hasSandbox('squad_s1')).toBe(true)
  })

  test('POSTs /devbox-ready after a successful seed so the box caches its shellenv', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)

    await mgr.ensureSandbox('squad_s1', squadOpts)

    const client = [...h.clients.values()][0]
    expect(client.devboxReadyCalls).toBe(1)
  })

  test('does NOT POST /devbox-ready when seeding throws (nothing realized to cache)', async () => {
    const h = makeHarness()
    h.setSeedBoxDevbox(async () => {
      throw new Error('devbox install exploded')
    })
    const mgr = new VmSandboxManager(h.deps)

    await mgr.ensureSandbox('squad_s1', squadOpts)

    const client = [...h.clients.values()][0]
    expect(client.devboxReadyCalls).toBe(0)
  })

  test('a /devbox-ready POST failure is NON-fatal — the ensure still succeeds', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    // Make the client's devboxReady reject once the box is created.
    const origCreate = h.deps.createClient!
    h.deps.createClient = (endpoint: string) => {
      const c = origCreate(endpoint) as any
      c.devboxReadyError = new Error('box unreachable')
      return c
    }

    await expect(mgr.ensureSandbox('squad_s1', squadOpts)).resolves.toBe('squad_s1')
    expect(mgr.hasSandbox('squad_s1')).toBe(true)
    const client = [...h.clients.values()][0]
    expect(client.devboxReadyCalls).toBe(1)
  })

  test('writes the box interactive .ficus/.bashrc at the box work root (box-user owned via /write)', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)

    await mgr.ensureSandbox('squad_s1', squadOpts)

    const client = [...h.clients.values()][0]
    const workRoot = `/home/${boxUnixUser('squad_s1')}/workspace`
    expect(client.writeCalls.map((w) => w.path)).toContain(`${workRoot}/.ficus/.bashrc`)
  })

  describe('git credential helper (docker parity)', () => {
    const helperCalls = (client: FakeClient) =>
      client.bashCalls.filter((c) => c.command.includes('credential.https://github.com.helper'))

    test('never installs a process-token helper even when legacy identity material is returned', async () => {
      const h = makeHarness()
      const mgr = new VmSandboxManager(h.deps)
      await mgr.ensureSandbox('squad_s1', squadOpts)
      expect(helperCalls([...h.clients.values()][0])).toHaveLength(0)
      expect(h.ensureCalls[0].env.GITHUB_TOKEN).toBeUndefined()
    })

    test('applies nothing when the identity has no token', async () => {
      const h = makeHarness()
      h.setGithubToken('')
      const mgr = new VmSandboxManager(h.deps)

      await mgr.ensureSandbox('squad_s1', squadOpts)

      const client = [...h.clients.values()][0]
      expect(helperCalls(client)).toHaveLength(0)
    })

    test('provisioning does not depend on a legacy git-config command', async () => {
      const h = makeHarness({ bashScript: { stderr: 'git: not found', exitCode: 127 } })
      const mgr = new VmSandboxManager(h.deps)

      await expect(mgr.ensureSandbox('squad_s1', squadOpts)).resolves.toBe('squad_s1')
      expect(mgr.hasSandbox('squad_s1')).toBe(true)
      const client = [...h.clients.values()][0]
      expect(helperCalls(client)).toHaveLength(0)
    })
  })

  test('a "Box ready" summary-line formatting failure is NON-fatal — the ensure still succeeds', async () => {
    const h = makeHarness()
    // formatBoxReadyLine is pure measurement (see box-timing.ts's module doc):
    // an injected throw here must never fail an otherwise-fully-live box.
    const mgr = new VmSandboxManager({
      ...h.deps,
      formatBoxReadyLine: () => {
        throw new Error('formatter exploded')
      },
    })

    await expect(mgr.ensureSandbox('squad_s1', squadOpts)).resolves.toBe('squad_s1')
    expect(mgr.hasSandbox('squad_s1')).toBe(true)
  })

  test('exec runs the command via the client at the box work root and bumps lastActivityAt', async () => {
    const h = makeHarness({ bashScript: { stdout: 'hello', exitCode: 0 } })
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)
    expect(mgr.getLastActivityAt('squad_s1')).toBe(1000)
    // The ensure itself runs post-ensure setup over /bash (git credential
    // helper); only count the exec's own call.
    const client = [...h.clients.values()][0]
    const ensureBashCalls = client.bashCalls.length

    h.setNow(2000)
    const out = await mgr.exec('squad_s1', ['echo', 'hi'])
    expect(out.toString()).toBe('hello')

    const execCalls = client.bashCalls.slice(ensureBashCalls)
    expect(execCalls).toHaveLength(1)
    expect(execCalls[0].command).toBe("'echo' 'hi'")
    const expectedRoot = `/home/${boxUnixUser('squad_s1')}/workspace`
    expect(execCalls[0].cwd).toBe(expectedRoot)
    expect(execCalls[0].env).toBeUndefined()
    expect(mgr.getLastActivityAt('squad_s1')).toBe(2000)
  })

  test('exec passes per-command env in the request body, never in the command', async () => {
    const h = makeHarness({ bashScript: { stdout: 'ok', exitCode: 0 } })
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)
    const client = [...h.clients.values()][0]
    const before = client.bashCalls.length
    await mgr.exec('squad_s1', ['git', 'fetch'], { env: { FIXTURE_SECRET: 'fixture-value' } })
    const [call] = client.bashCalls.slice(before)
    expect(call.command).toBe("'git' 'fetch'")
    expect(call.env).toEqual({ FIXTURE_SECRET: 'fixture-value' })
  })

  test('exec and execStatus fail closed when the stream ends without a terminal exit code', async () => {
    const h = makeHarness({ bashScript: { stdout: 'partial' } })
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)
    await expect(mgr.exec('squad_s1', ['unknown'])).rejects.toThrow('ended without a terminal exit code')
    await expect(mgr.execStatus('squad_s1', ['unknown'])).rejects.toThrow('ended without a terminal exit code')
  })

  test('an aborted exec cancels the command in the box and rejects with the abort reason', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)
    const client = [...h.clients.values()][0]
    const hung = new EventEmitter() as any
    hung.invocationId = 'hung-probe'
    const cancels: string[] = []
    hung.cancelAndWait = async (reason: string) => {
      cancels.push(reason)
      hung.emit('end')
    }
    client.bash = () => hung

    const controller = new AbortController()
    const run = mgr.exec('squad_s1', ['sh', '-c', 'pwd'], { signal: controller.signal })
    controller.abort(new Error('probe abandoned'))
    await expect(run).rejects.toThrow('probe abandoned')
    expect(cancels).toEqual(['tool-abort'])

    const before = client.bashCalls.length
    client.bash = (req: any) => {
      client.bashCalls.push({ command: req.command })
      return hung
    }
    await expect(mgr.exec('squad_s1', ['true'], { signal: controller.signal })).rejects.toThrow('probe abandoned')
    expect(client.bashCalls.length).toBe(before)
  })

  test('an abort after the command exits changes nothing', async () => {
    const h = makeHarness({ bashScript: { stdout: 'done', exitCode: 0 } })
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)
    const controller = new AbortController()
    expect((await mgr.exec('squad_s1', ['true'], { signal: controller.signal })).toString()).toBe('done')
    controller.abort(new Error('late'))
  })

  test('exec throws on non-zero exit code', async () => {
    const h = makeHarness({ bashScript: { stdout: 'boom', exitCode: 3 } })
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)
    await expect(mgr.exec('squad_s1', ['false'])).rejects.toThrow('exit code 3')
  })

  test('exec on an unknown sandbox throws', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    await expect(mgr.exec('squad_missing', ['ls'])).rejects.toThrow('not found')
  })

  test('execStatus returns the exit code without throwing', async () => {
    const h = makeHarness({ bashScript: { exitCode: 7 } })
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)
    expect(await mgr.execStatus('squad_s1', ['whatever'])).toBe(7)
  })

  test('spawnShell opens a shell and bumps lastActivityAt', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)
    h.setNow(3000)
    const pty = mgr.spawnShell('squad_s1', 80, 24)
    expect(pty).not.toBeNull()
    const client = [...h.clients.values()][0]
    expect(client.shellCalls).toBe(1)
    expect(mgr.getLastActivityAt('squad_s1')).toBe(3000)
  })

  test('spawnShell starts in the requested cwd, defaulting to the work root', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)
    const client = [...h.clients.values()][0] as any
    const spawns: any[] = []
    client.shell = () => {
      const stream = makeShellStream()
      stream.write = (message: any) => spawns.push(message.spawn) > 0
      return stream
    }
    mgr.spawnShell('squad_s1', 80, 24, undefined, '/home/box_agent/.private')
    mgr.spawnShell('squad_s1', 80, 24)
    expect(spawns[0].cwd).toBe('/home/box_agent/.private')
    expect(spawns[1].cwd).not.toBe('/home/box_agent/.private')
    expect(spawns[1].cwd).toBeTruthy()
  })

  test('spawnShell on an unknown sandbox returns null', () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    expect(mgr.spawnShell('nope', 80, 24)).toBeNull()
  })

  test('getSpawnHook returns null', () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    expect(mgr.getSpawnHook('squad_s1', '/x')).toBeNull()
  })

  test('streamLogs is NOT implemented, so the logs WS closes as unsupported instead of streaming silence', () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    // services/ws/logs.ts gates on `!manager.streamLogs`. A defined no-op used
    // to pass that gate and hand the user a permanently EMPTY stream; absence
    // makes the WS close with 'Log streaming is not supported for this runtime'.
    expect((mgr as { streamLogs?: unknown }).streamLogs).toBeUndefined()
  })

  test('getSandboxStatus maps box status to the k8s-shaped discriminant', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)

    h.setBoxStatus('ready')
    expect(await mgr.getSandboxStatus('squad_s1')).toEqual({
      status: 'running',
      readiness: 'ready',
      devboxReady: true,
      chain: { boxProvisioned: true, machine: 'reachable', boxServer: 'up' },
    })

    // A mid-provision / transient box is a NON-terminal 'starting' — routes/agents.ts
    // keeps the session alive (it's in its running/starting/pending allow-list) and
    // outage.ts does not treat it as a crash. It must never collapse to 'failed'.
    h.setBoxStatus('starting')
    const starting = await mgr.getSandboxStatus('squad_s1')
    expect(starting.status).toBe('starting')
    expect(starting.reason).toBeDefined()
    expect(starting.chain).toEqual({ boxProvisioned: true, machine: 'unknown', boxServer: 'unknown' })

    // A terminal box failure (its machine gone/terminated) is 'failed' — outage.ts
    // treats this as a crash and registers a recovery watch.
    h.setBoxStatus('failed')
    const failed = await mgr.getSandboxStatus('squad_s1')
    expect(failed.status).toBe('failed')
    expect(failed.reason).toBeDefined()
    // The chain-health UI's "Machine unreachable" case.
    expect(failed.chain).toEqual({ boxProvisioned: true, machine: 'unreachable', boxServer: 'unknown' })

    h.setBoxStatus('stopped')
    const stopped = await mgr.getSandboxStatus('squad_s1')
    expect(stopped.status).toBe('not_found')
    // The chain-health UI's "Box server down — starts on next use" case.
    expect(stopped.chain).toEqual({ boxProvisioned: true, machine: 'unknown', boxServer: 'down' })

    h.setBoxStatus('absent')
    const absent = await mgr.getSandboxStatus('squad_s1')
    expect(absent.status).toBe('not_found')
    expect(absent.chain).toEqual({ boxProvisioned: false, machine: 'unknown', boxServer: 'unknown' })
  })

  test('getSandboxStatus never probes an idle box — the poll itself would wake it', async () => {
    // The UI polls this endpoint every few seconds while a squad/agent page is
    // open. Under socket activation `client.health()` is a TCP connect that
    // re-activates the server, so an open tab would make an idle box impossible.
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)
    const client = [...h.clients.values()][0]
    const before = client.healthCalls

    h.setBoxChain({ boxProvisioned: true, machine: 'reachable', boxServer: 'idle' })
    expect(await mgr.getSandboxStatus('squad_s1')).toEqual({
      status: 'running',
      readiness: 'ready',
      devboxReady: true,
      chain: { boxProvisioned: true, machine: 'reachable', boxServer: 'idle' },
    })
    expect(client.healthCalls).toBe(before)
  })

  test('an idle box reports deferred assets without claiming active startup or execution readiness', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)
    const client = [...h.clients.values()][0]
    const before = client.healthCalls

    h.setBoxChain({ boxProvisioned: true, machine: 'reachable', boxServer: 'idle' })
    h.setSetupState({
      sandboxId: 'squad_s1',
      desiredFingerprint: 'f',
      readiness: 'pending',
      reasons: [],
      attemptCount: 0,
      nextAttemptAt: null,
      pendingInvocationId: null,
      pendingInvocationKind: null,
      lastFailureClass: null,
      lastAttemptAt: null,
      updatedAt: new Date(),
    })
    const ensuresBefore = h.ensureCalls.length
    const status = await mgr.getSandboxStatus('squad_s1')
    expect(h.ensureCalls).toHaveLength(ensuresBefore)
    expect(h.stopCalls).toEqual([])
    expect(h.removeCalls).toEqual([])
    // Coarse status remains non-ready for execution/recovery consumers.
    expect(status).toMatchObject({
      status: 'starting',
      readiness: 'pending',
      devboxReady: false,
      assetsRefreshPending: true,
      reason: 'required sandbox assets are not ready',
    })
    expect(client.healthCalls).toBe(before)

    // Durable in-progress work must not be described as lazy refresh, even if
    // the last physical chain observation was idle.
    h.setSetupState({ ...(await h.deps.getSetupState('squad_s1'))!, pendingInvocationId: 'sync-1' })
    expect(await mgr.getSandboxStatus('squad_s1')).not.toHaveProperty('assetsRefreshPending')
    h.setSetupState({
      ...(await h.deps.getSetupState('squad_s1'))!,
      readiness: 'reconciling',
      pendingInvocationId: null,
    })
    expect(await mgr.getSandboxStatus('squad_s1')).not.toHaveProperty('assetsRefreshPending')

    // Nor does an actually starting box or an awake box waiting for assets.
    h.setSetupState({ ...(await h.deps.getSetupState('squad_s1'))!, readiness: 'pending' })
    h.setBoxChain({ boxProvisioned: true, machine: 'reachable', boxServer: 'up' })
    const pressure = {
      cpus: 8,
      load: [28, 20, 12] as [number, number, number],
      memTotalMb: 16000,
      memAvailableMb: 4000,
    }
    client.health = async () => ({ healthy: true, devboxReady: true, version: 'v1', uptimeSeconds: 10, pressure })
    expect(await mgr.getSandboxStatus('squad_s1')).toMatchObject({ status: 'starting', pressure })
    expect(await mgr.getSandboxStatus('squad_s1')).not.toHaveProperty('assetsRefreshPending')
    h.setBoxStatus('starting')
    expect(await mgr.getSandboxStatus('squad_s1')).not.toHaveProperty('assetsRefreshPending')
  })

  test.each(['pending', 'reconciling'] as const)(
    'preserves Docker diagnostics while assets are %s',
    async (readiness) => {
      const h = makeHarness()
      const mgr = new VmSandboxManager(h.deps)
      await mgr.ensureSandbox('squad_s1', squadOpts)
      h.setSetupState({ ...(await h.deps.getSetupState('squad_s1'))!, readiness })
      const runtimeHealth: NonNullable<HealthResponse['runtimeHealth']> = {
        status: 'degraded',
        reason: 'Docker did not answer within 2s',
      }
      const client = [...h.clients.values()][0]
      client.health = async () => ({
        healthy: true,
        devboxReady: true,
        version: 'test',
        uptimeSeconds: 1,
        runtimeHealth,
      })
      const status = await mgr.getSandboxStatus('squad_s1')
      expect(status).toMatchObject({
        status: 'starting',
        readiness,
        devboxReady: false,
        runtimeHealth,
        reason: runtimeHealth.reason,
      })
      expect(status).not.toHaveProperty('assetsRefreshPending')
      expect(h.ensureCalls).toHaveLength(1)
      expect(h.stopCalls).toEqual([])
      expect(h.removeCalls).toEqual([])
    }
  )

  test.each(['starting', 'failed'] as const)(
    'restart %s takes precedence over idle pending assets',
    async (physical) => {
      const h = makeHarness()
      h.deps.boxChainHealth = async () => ({
        status: physical,
        chain: { boxProvisioned: true, machine: 'reachable', boxServer: 'idle' },
        ...(physical === 'starting' ? { restartPending: true } : { reason: 'box restart failed' }),
      })
      const mgr = new VmSandboxManager(h.deps)
      await mgr.ensureSandbox('squad_s1', squadOpts)
      h.setSetupState({ ...(await h.deps.getSetupState('squad_s1'))!, readiness: 'pending' })
      const status = await mgr.getSandboxStatus('squad_s1')
      expect(status).toMatchObject({
        status: physical,
        reason: physical === 'starting' ? 'box restart in progress' : 'box restart failed',
        ...(physical === 'starting' ? { restartPending: true } : {}),
      })
      expect(status).not.toHaveProperty('assetsRefreshPending')
    }
  )

  test('an in-flight ensure is not idle refresh even with a stale idle chain observation', async () => {
    const h = makeHarness()
    const ensureBox = h.deps.ensureBox
    let pause = false
    let release!: () => void
    let entered!: () => void
    const blocked = new Promise<void>((resolve) => {
      entered = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    h.deps.ensureBox = async (opts) => {
      if (pause) {
        entered()
        await gate
      }
      return ensureBox(opts)
    }
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)
    h.setBoxChain({ boxProvisioned: true, machine: 'reachable', boxServer: 'idle' })
    h.setSetupState({ ...(await h.deps.getSetupState('squad_s1'))!, readiness: 'pending' })
    pause = true
    const ensuring = mgr.ensureSandbox('squad_s1', squadOpts)
    await blocked
    try {
      expect(await mgr.getSandboxStatus('squad_s1')).not.toHaveProperty('assetsRefreshPending')
    } finally {
      release()
      await ensuring
    }
  })

  test('buildBoxEnv sets FICUS_SANDBOX_ROLE mirroring pod-spec (agent→agent, squad/system-manager→squad)', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)

    await mgr.ensureSandbox('agent_a1', agentOpts)
    expect(h.ensureCalls.at(-1)!.role).toBe('agent')
    expect(h.ensureCalls.at(-1)!.env.FICUS_SANDBOX_ROLE).toBe('agent')

    await mgr.ensureSandbox('squad_s1', squadOpts)
    expect(h.ensureCalls.at(-1)!.role).toBe('squad')
    expect(h.ensureCalls.at(-1)!.env.FICUS_SANDBOX_ROLE).toBe('squad')

    // system-manager boxes run the heavy squad-style runtime, so pod-spec maps them
    // to 'squad' (only 'agent' is the light role); mirror that exactly.
    const smOpts: SandboxOptions = { workspacePath: '/core/host/private', k8s: { sandboxType: 'system-manager' } }
    await mgr.ensureSandbox('system_manager_x', smOpts)
    expect(h.ensureCalls.at(-1)!.role).toBe('system-manager')
    expect(h.ensureCalls.at(-1)!.env.FICUS_SANDBOX_ROLE).toBe('squad')
  })

  test('stopSandbox parks the box, closes the client, and drops in-memory state', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)
    const client = [...h.clients.values()][0]

    await mgr.stopSandbox('squad_s1')

    expect(h.stopCalls).toEqual(['squad_s1'])
    expect(client.closed).toBe(1)
    expect(mgr.hasSandbox('squad_s1')).toBe(false)
  })

  test('reports an unverified low-level stop without retaining a stale client', async () => {
    const h = makeHarness()
    h.deps.stopBox = async (sandboxId) => {
      h.stopCalls.push(sandboxId)
      return { kind: 'unverified' }
    }
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)
    const client = [...h.clients.values()][0]

    expect(await mgr.stopSandbox('squad_s1')).toEqual({ kind: 'unverified' })
    expect(h.stopCalls).toEqual(['squad_s1'])
    expect(client.closed).toBe(1)
    expect(mgr.hasSandbox('squad_s1')).toBe(false)
  })

  test('removeSandbox archives private for agent boxes but not squad boxes', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)

    await mgr.ensureSandbox('agent_a1', agentOpts)
    await mgr.removeSandbox('agent_a1')
    expect(h.removeCalls).toContainEqual({ sandboxId: 'agent_a1', archivePrivate: true, timeoutMs: 5 * 60_000 })
    expect(mgr.hasSandbox('agent_a1')).toBe(false)

    await mgr.ensureSandbox('squad_s1', squadOpts)
    await mgr.removeSandbox('squad_s1')
    expect(h.removeCalls).toContainEqual({ sandboxId: 'squad_s1', archivePrivate: false, timeoutMs: 5 * 60_000 })
  })

  // Removal is dominated by a `tar czf` over the whole home, and the runner's
  // 30s default is not a budget for that. When this caller passed no timeout,
  // gzipping a 549MB home ran past 30s, the timeout was recorded as a failure,
  // the sweep retried every 60s, and each retry re-tarred the same live box —
  // 240 tarballs and 42GB onto one machine host until its disk was full.
  test('removal is given a real budget, not the runner default', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)

    await mgr.ensureSandbox('agent_a1', agentOpts)
    await mgr.removeSandbox('agent_a1')

    const call = h.removeCalls.find((c) => c.sandboxId === 'agent_a1')
    expect(call?.timeoutMs).toBeDefined()
    // Comfortably past what a large home takes to archive; matches the budget
    // provisioning already gets.
    expect(call!.timeoutMs!).toBeGreaterThanOrEqual(5 * 60_000)
  })

  test('full lifecycle ordering: ensure -> exec -> status -> stop -> remove', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)
    await mgr.exec('squad_s1', ['ls'])
    await mgr.getSandboxStatus('squad_s1')
    await mgr.stopSandbox('squad_s1')
    // Re-ensure to remove (removeSandbox works whether tracked or not).
    await mgr.ensureSandbox('squad_s1', squadOpts)
    await mgr.removeSandbox('squad_s1')

    expect(h.log.filter((l) => l.startsWith('ensureBox'))).toHaveLength(2)
    expect(h.stopCalls).toEqual(['squad_s1'])
    expect(h.removeCalls.map((r) => r.sandboxId)).toEqual(['squad_s1'])
  })

  test('a keep-warm re-ensure over an unchanged healthy box reuses the live client', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('agent_a1', agentOpts)
    const first = mgr.getClient('agent_a1') as unknown as FakeClient
    const createdBefore = h.createdEndpoints.length

    // Exactly what warmupWorkStreamAgentSandboxes drives roughly once a minute for
    // every agent in an active work stream.
    await mgr.ensureSandbox('agent_a1', agentOpts)

    expect(h.createdEndpoints.length).toBe(createdBefore)
    expect(mgr.getClient('agent_a1')).toBe(first as never)
    // close() aborts EVERY in-flight request on the client, and an aborted /bash
    // stream ends with no terminal exitCode — which reaches the agent as
    // "Bash invocation outcome is unknown". Closing a
    // still-current client here killed live agent commands at a ~60s drumbeat.
    expect(first.closed).toBe(0)
  })

  test('a re-ensure onto a relocated box still replaces and closes the old client', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('agent_a1', agentOpts)
    const first = mgr.getClient('agent_a1') as unknown as FakeClient
    const createdBefore = h.createdEndpoints.length

    h.rotateBoxEndpoint('agent_a1')
    await mgr.ensureSandbox('agent_a1', agentOpts)

    expect(h.createdEndpoints.length).toBe(createdBefore + 1)
    expect(mgr.getClient('agent_a1')).not.toBe(first as never)
    // The old client addresses a forward that no longer exists, so it MUST close.
    expect(first.closed).toBe(1)
  })

  test.each([
    ['registered', 'machine_registered'],
    ['bootstrapping', 'machine_bootstrapping'],
    ['unreachable', 'machine_unreachable'],
    ['reaping', 'box_stop_unverified'],
    ['terminated', 'box_stop_unverified'],
    ['unknown', 'box_stop_unverified'],
    ['ready', 'box_stop_unverified'],
    [undefined, 'box_stop_unverified'],
  ])('recreate preserves an unverified %s stop and its retry classification', async (machineStatus, retryCode) => {
    const h = makeHarness()
    let unverified = true
    const stopBox = h.deps.stopBox!
    h.deps.stopBox = async (sandboxId) =>
      unverified ? { kind: 'unverified', ...(machineStatus ? { machineStatus } : {}) } : stopBox(sandboxId)
    const manager = new VmSandboxManager(h.deps)
    await manager.ensureSandbox('squad_s1', squadOpts)
    h.setMachineBoxRow({ machineId: 'm1', port: 50100, status: 'stop_unverified' })
    h.log.length = 0

    const error = await manager.recreateSandbox('squad_s1', squadOpts).then(
      () => {
        throw new Error('recreate unexpectedly succeeded')
      },
      (error: unknown) => error
    )
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('until its stop is verified')
    expect<string | null>(startupRetryCode(error)).toBe(retryCode)
    if (machineStatus && machineStatus !== 'ready') {
      expect(error).toBeInstanceOf(MachineUnavailableError)
      expect((error as MachineUnavailableError).machineStatus).toBe(machineStatus)
    } else {
      expect(error).not.toBeInstanceOf(MachineUnavailableError)
    }
    expect(h.log).not.toContain('ensureBox:squad_s1')
    expect(h.removeCalls).toHaveLength(0)

    // Recovery still requires a new, verified physical stop before ensuring.
    unverified = false
    await manager.recreateSandbox('squad_s1', squadOpts)
    expect(h.log[0]).toBe('stopBox:squad_s1')
    expect(h.log).toContain('ensureBox:squad_s1')
  })

  test('recreate waits for startup admission without stopping the old box or closing its client', async () => {
    const h = makeHarness()
    const { isCommandDrainActive } = await import('../command-drain')
    let admitted = true
    h.deps.reserveHostCapacity = async () => {
      expect(isCommandDrainActive('squad_s1')).toBe(false)
      h.log.push('startup-admission')
      if (!admitted) throw new Error('startup slots busy')
    }
    const manager = new VmSandboxManager(h.deps)
    await manager.ensureSandbox('squad_s1', squadOpts)
    const client = manager.getClient('squad_s1') as unknown as FakeClient
    h.setProvisionVersion('prov-2')
    h.log.length = 0
    admitted = false
    await expect(manager.recreateSandbox('squad_s1', squadOpts)).rejects.toThrow('startup slots busy')
    expect(h.log).toEqual(['startup-admission'])
    expect(client.closed).toBe(0)
    expect(manager.getClient('squad_s1')).toBe(client as never)
    expect(h.removeCalls).toHaveLength(0)
    admitted = true
    h.log.length = 0
    await manager.recreateSandbox('squad_s1', squadOpts)
    expect(h.log.slice(0, 3)).toEqual(['startup-admission', 'stopBox:squad_s1', 'ensureBox:squad_s1'])
    expect(client.closed).toBe(1)
  })

  test('recreate does not stop or drain a generation replaced while waiting for the setup lease', async () => {
    const h = makeHarness()
    const leaseState: { replacement?: string } = {}
    h.deps.withSetupLease = async (_id, operation) => {
      if (leaseState.replacement)
        h.setMachineBoxRow({
          machineId: 'm1',
          port: 40001,
          status: 'ready',
          reconcilableSpecHash: leaseState.replacement,
        })
      return operation()
    }
    const manager = new VmSandboxManager(h.deps)
    const options = { ...squadOpts, lifecycleGeneration: 'original' }
    await manager.ensureSandbox('squad_s1', options)
    const client = manager.getClient('squad_s1') as unknown as FakeClient
    h.setMachineBoxRow({
      machineId: 'm1',
      port: 40001,
      status: 'ready',
      reconcilableSpecHash: manager.computeSpecHash(options),
    })
    leaseState.replacement = manager.computeSpecHash({ ...options, lifecycleGeneration: 'replacement' })
    h.setProvisionVersion('prov-2')
    const ensureCount = h.ensureCalls.length
    await manager.recreateSandbox('squad_s1', options)
    expect(h.stopCalls).toEqual([])
    expect(h.ensureCalls.length).toBe(ensureCount)
    expect(client.closed).toBe(0)
    expect(await manager.getRunningSandboxSpecHash('squad_s1')).toBe(leaseState.replacement)
  })

  test('spec drift detection and recreate = stop + re-ensure', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)

    // No drift right after ensure.
    expect(mgr.isSandboxSpecDrifted('squad_s1', squadOpts)).toBe(false)
    expect(await mgr.getRunningSandboxSpecHash('squad_s1')).toBe(mgr.computeSpecHash(squadOpts))

    // Change a spec input the box baked (provision script version) -> drift.
    h.setProvisionVersion('prov-2')
    expect(mgr.isSandboxSpecDrifted('squad_s1', squadOpts)).toBe(true)

    // Recreate parks then re-ensures (state persists on disk).
    const progress: SandboxSetupProgressEvent[] = []
    observeSandboxSetupProgress(mgr, 'squad_s1', (event) => progress.push(event))
    h.log.length = 0
    await mgr.recreateSandbox('squad_s1', squadOpts)
    expect(h.log[0]).toBe('stopBox:squad_s1')
    expect(h.log).toContain('ensureBox:squad_s1')
    const reconcileStart = progress.find((event) => event.type === 'started' && event.reason === 'spec_reconcile')!
    expect(progress.filter((event) => event.operationId === reconcileStart.operationId)).toEqual([
      reconcileStart,
      expect.objectContaining({ type: 'finished', outcome: 'ready' }),
    ])
    // After recreate the baked hash reflects the new provision version -> no drift.
    expect(mgr.isSandboxSpecDrifted('squad_s1', squadOpts)).toBe(false)
  })

  test('getRunningSandboxSpecHash reads the durable box spec after a Core restart', async () => {
    const h = makeHarness()
    h.setMachineBoxRow({
      machineId: 'machine-squad_s1',
      port: 40_001,
      status: 'ready',
      reconcilableSpecHash: 'old-bundle-spec',
    })
    const mgr = new VmSandboxManager(h.deps)
    expect(await mgr.getRunningSandboxSpecHash('squad_s1')).toBe('old-bundle-spec')
    h.setMachineBoxRow(null)
    expect(await mgr.getRunningSandboxSpecHash('squad_unknown')).toBeNull()
  })

  test("cleanup releases only this process's forwards for touched machines — never machine teardown — and closes clients", async () => {
    const h = makeHarness({ machineForSandbox: (id) => (id === 'squad_s1' ? 'm1' : 'm2') })
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)
    await mgr.ensureSandbox('agent_a1', agentOpts)
    const clients = [...h.clients.values()]

    await mgr.cleanup()

    // Routine shutdown cancels this process's own forwards per touched machine.
    // It must NOT `-O exit` the shared ControlMaster (that would sever the other
    // core process's forwards and every box's baked reverse-tunnel callback) —
    // guaranteed structurally: the deps surface exposes no machine-close hook,
    // only the forward release recorded here.
    expect(h.releasedMachines.sort()).toEqual(['m1', 'm2'])
    for (const c of clients) expect(c.closed).toBe(1)
    expect(mgr.hasSandbox('squad_s1')).toBe(false)
    expect(mgr.hasSandbox('agent_a1')).toBe(false)
  })

  test('toContainerPath rebases host paths onto the box work root, else returns as-is', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)
    const root = `/home/${boxUnixUser('squad_s1')}/workspace`
    expect(mgr.toContainerPath('squad_s1', '/core/host/ws/src/a.ts')).toBe(`${root}/src/a.ts`)
    expect(mgr.toContainerPath('squad_s1', '/etc/passwd')).toBe('/etc/passwd')
  })

  test('getWorkspaceLayout returns the box-native work root for a squad', () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    const expected = `/home/${boxUnixUser('squad_s1')}/workspace`
    expect(mgr.getWorkspaceLayout({ squadId: 's1' }).workspaceMount).toBe(expected)
    expect(mgr.getWorkspaceLayout({ squadId: 's1' }).cwd).toBe(expected)
  })

  test('getWorkspaceLayout(sandboxId) resolves a solo agent box to its own ~/.private (the old squadId-only wart)', () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    const home = `/home/${boxUnixUser('agent_a1')}`
    const layout = mgr.getWorkspaceLayout({ sandboxId: 'agent_a1' })
    expect(layout.workspaceMount).toBe(`${home}/.private`)
    expect(layout.privateMount).toBe(`${home}/.private`)
    expect(layout.cwd).toBe(`${home}/.private`)
    expect(layout.memoryMount).toBe(`${home}/memory`)
  })

  test('getLifecycleState seeds idle-policy from opts.k8s (idleTimeout in ms + alwaysOn)', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    const opts: SandboxOptions = {
      workspacePath: '/core/host/ws',
      squadId: 's1',
      k8s: { sandboxType: 'squad', idleTimeout: 1800000, alwaysOn: true },
    }
    await mgr.ensureSandbox('squad_s1', opts)

    expect(mgr.getLifecycleState('squad_s1')).toEqual({
      lastActivityAt: 1000,
      idleTimeoutMs: 1800000,
      alwaysOn: true,
      status: 'ready',
    })
  })

  test('getLifecycleState defaults idleTimeoutMs to DEFAULT_IDLE_TIMEOUT_MS and alwaysOn to true (vm always-on policy) when absent', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    // squadOpts carries no idleTimeout / alwaysOn.
    await mgr.ensureSandbox('squad_s1', squadOpts)

    const state = mgr.getLifecycleState('squad_s1')
    expect(state?.idleTimeoutMs).toBe(15 * 60 * 1000) // DEFAULT_IDLE_TIMEOUT_MS
    expect(state?.alwaysOn).toBe(true)
    expect(state?.status).toBe('ready')
  })

  test('getLifecycleState returns undefined for an untracked sandbox', () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    expect(mgr.getLifecycleState('squad_unknown')).toBeUndefined()
  })

  test('re-ensure refreshes idleTimeout; alwaysOn stays true under the vm default policy regardless of the caller opts', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', {
      workspacePath: '/core/host/ws',
      squadId: 's1',
      k8s: { sandboxType: 'squad', idleTimeout: 1800000, alwaysOn: true },
    })
    expect(mgr.getLifecycleState('squad_s1')?.alwaysOn).toBe(true)

    // The caller explicitly requests alwaysOn:false, but the vm-runtime default
    // policy (parking disabled) still wins — a single global switch, not a
    // per-box opt-out. idleTimeout still refreshes on re-ensure.
    await mgr.ensureSandbox('squad_s1', {
      workspacePath: '/core/host/ws',
      squadId: 's1',
      k8s: { sandboxType: 'squad', idleTimeout: 60000, alwaysOn: false },
    })
    expect(mgr.getLifecycleState('squad_s1')).toEqual({
      lastActivityAt: 1000,
      idleTimeoutMs: 60000,
      alwaysOn: true,
      status: 'ready',
    })
  })

  // -------------------------------------------------------------------------
  // computeProvisioningMarker — the resume fast-path marker must bust on a
  // rotated secret, not just a bundle/role/provision-script change (review
  // finding #1: the resume fast path skips the server.env push, so a stale
  // GITHUB_TOKEN/callback secret/API URL must force the full path).
  // -------------------------------------------------------------------------

  test('setup fingerprint changes for every setup-relevant input', () => {
    const base = { specHash: 'spec', devboxSeedHash: 'devbox', bashrcContent: 'bashrc', gitCredentialsRequired: false }
    const fingerprint = computeVmSetupFingerprint(base)
    expect(computeVmSetupFingerprint(base)).toBe(fingerprint)
    expect(computeVmSetupFingerprint({ ...base, specHash: 'other' })).not.toBe(fingerprint)
    expect(computeVmSetupFingerprint({ ...base, devboxSeedHash: 'other' })).not.toBe(fingerprint)
    expect(computeVmSetupFingerprint({ ...base, bashrcContent: 'other' })).not.toBe(fingerprint)
    expect(computeVmSetupFingerprint({ ...base, gitCredentialsRequired: true })).not.toBe(fingerprint)
  })

  describe('computeProvisioningMarker', () => {
    const baseEnv: BoxEnv = {
      FICUS_SANDBOX_ID: 'squad_s1',
      GITHUB_TOKEN: 'ghtok',
      GH_TOKEN: 'ghtok',
      SANDBOX_CALLBACK_SECRET: 'cbsecret',
      FICUS_API_URL: 'http://127.0.0.1:59999',
    }

    test('identical specHash + env produce the identical marker', () => {
      expect(computeProvisioningMarker('spec-1', { ...baseEnv })).toBe(
        computeProvisioningMarker('spec-1', { ...baseEnv })
      )
    })

    test('a rotated secret (GITHUB_TOKEN) changes the marker even though specHash is unchanged', () => {
      const before = computeProvisioningMarker('spec-1', baseEnv)
      const after = computeProvisioningMarker('spec-1', { ...baseEnv, GITHUB_TOKEN: 'rotated-token' })
      expect(before).not.toBe(after)
    })

    test('a changed callback secret or API URL also changes the marker', () => {
      const base = computeProvisioningMarker('spec-1', baseEnv)
      expect(computeProvisioningMarker('spec-1', { ...baseEnv, SANDBOX_CALLBACK_SECRET: 'new-secret' })).not.toBe(base)
      expect(computeProvisioningMarker('spec-1', { ...baseEnv, FICUS_API_URL: 'http://127.0.0.1:1' })).not.toBe(base)
    })

    test('a changed specHash changes the marker even with an identical env', () => {
      expect(computeProvisioningMarker('spec-1', baseEnv)).not.toBe(computeProvisioningMarker('spec-2', baseEnv))
    })

    test('key insertion order does not affect the marker (canonicalized)', () => {
      const reordered: BoxEnv = {
        FICUS_API_URL: baseEnv.FICUS_API_URL,
        SANDBOX_CALLBACK_SECRET: baseEnv.SANDBOX_CALLBACK_SECRET,
        GH_TOKEN: baseEnv.GH_TOKEN,
        GITHUB_TOKEN: baseEnv.GITHUB_TOKEN,
        FICUS_SANDBOX_ID: baseEnv.FICUS_SANDBOX_ID,
      }
      expect(computeProvisioningMarker('spec-1', baseEnv)).toBe(computeProvisioningMarker('spec-1', reordered))
    })
  })

  test('credential rotation does not restart a box or change its provisioning marker', async () => {
    const h = makeHarness()
    const mgr = new VmSandboxManager(h.deps)
    await mgr.ensureSandbox('squad_s1', squadOpts)
    const before = h.ensureCalls[0].specHash
    h.setGithubToken('rotated-token')
    await mgr.ensureSandbox('squad_s1', squadOpts)
    expect(h.ensureCalls[1].specHash).toBe(before)
    expect(h.ensureCalls[1].env.GITHUB_TOKEN).toBeUndefined()
  })

  describe('GitHub token refresh window', () => {
    // The manager over the REAL box-manager ensure (fake SSH/tunnel/row), so the
    // assertion is on what would reach the machine: box-provision.sh, the
    // server.env push and the unit restart.
    function realBoxHarness() {
      const h = makeHarness()
      const commands: string[] = []
      let row: any = null
      let identity: { gitUserName?: string; gitUserEmail?: string } = {
        gitUserName: 'Synthetic Person',
        gitUserEmail: 'synthetic@example.com',
      }
      let active = true
      h.deps.resolveGitIdentity = async () => identity
      const boxDeps = {
        runner: {
          async run(_machine: unknown, command: string) {
            if (command.includes('--write-server-env')) commands.push('env')
            else if (command.includes('box-provision.sh')) commands.push('provision')
            else if (command.includes('systemctl') && command.includes('restart')) commands.push('restart')
            return {
              exitCode: 0,
              stdout: command.includes('box-provision.sh') ? 'FICUS_BOX_UID=4321\n' : '',
              stderr: '',
            }
          },
        },
        tunnels: {
          ensureMaster: async () => {},
          addForward: async () => 59999,
          removeForward: async () => {},
          endpointFor: () => 'http://127.0.0.1:59999',
          checkHealth: async () => true,
        },
        fetch: async () => ({ ok: true, status: 200, json: async () => ({ bunVersion: '1.4.2' }) }),
        getMachine: async (id: string) => ({
          id,
          name: id,
          provider: 'ssh',
          sshHost: '10.0.0.5',
          sshPort: 22,
          sshUser: 'ficus',
          status: 'ready',
          capabilities: { forwarding: 'yes' },
          scope: 'shared',
          artifactVersions: {},
        }),
        getMachineBox: async () => row,
        findPrivateArchive: async () => null,
        clearBoxSyncedHashes: async () => {},
        ensureMachineArtifacts: async () => {},
        listMachineBoxes: async () => [],
        findUnverifiedStopRemnant: async () => null,
        bindMachineBox: async (b: { sandboxId: string; machineId: string; unixUser: string }) =>
          (row = { port: 50100, authToken: 'synthetic-box-token', status: 'ensuring', ...row, ...b }),
        upsertMachineBox: async (b: Record<string, unknown>) => {
          const defined = Object.fromEntries(Object.entries(b).filter(([, value]) => value !== undefined))
          return (row = { ...row, ...defined })
        },
        hasActiveExecution: async () => active,
        healthBudgetMs: 10_000,
        sleep: async () => {},
      }
      h.deps.ensureBox = (options) => {
        h.ensureCalls.push(options)
        return realEnsureBox(options, boxDeps as never)
      }
      return {
        h,
        commands,
        stamp: () => row?.provisionedSpecHash as string | undefined,
        setIdentity: (value: typeof identity) => void (identity = value),
        setActive: (value: boolean) => void (active = value),
      }
    }

    test('an ensure during the refresh window does not provision or restart a working box', async () => {
      const box = realBoxHarness()
      const mgr = new VmSandboxManager(box.h.deps)

      await mgr.ensureSandbox('squad_s1', squadOpts)
      expect(box.commands).toEqual(expect.arrayContaining(['provision', 'env', 'restart']))
      const provisioned = [...box.commands]
      const stamp = box.stamp()
      expect(stamp?.split('.')).toHaveLength(3)

      // Fixed resolver: the identity is the same while the token is being validated.
      await mgr.ensureSandbox('squad_s1', squadOpts)
      expect(box.commands).toEqual(provisioned)

      // Even if the author keys drop out of the env (what the refresh used to
      // cause), the marker does not move: identity is not part of it.
      box.setIdentity({})
      await mgr.ensureSandbox('squad_s1', squadOpts)
      const during = box.h.ensureCalls.at(-1)!
      expect(Object.keys(during.env).filter((key) => key.startsWith('GIT_'))).toEqual([])
      expect(during.specHash).toBe(stamp)
      expect(classifyProvisioningMarkerDrift(stamp, during.specHash, during.env)).toBe('none')
      expect(box.commands).toEqual(provisioned)
      expect(box.stamp()).toBe(stamp)

      // Refresh finished: the keys are back and the marker matches the stamp again.
      box.setIdentity({ gitUserName: 'Synthetic Person', gitUserEmail: 'synthetic@example.com' })
      await mgr.ensureSandbox('squad_s1', squadOpts)
      expect(box.h.ensureCalls.at(-1)!.specHash).toBe(stamp)
      expect(box.commands).toEqual(provisioned)
    })

    test('a lasting identity change never provisions or restarts the box, busy or idle', async () => {
      // The new identity reaches the box as the content-hashed git-identity
      // asset (file-sync.test.ts covers its push and the boxFilesCurrent miss);
      // the unit keeps running either way.
      const box = realBoxHarness()
      const mgr = new VmSandboxManager(box.h.deps)
      await mgr.ensureSandbox('squad_s1', squadOpts)
      const provisioned = box.commands.length
      const stamp = box.stamp()

      box.setIdentity({ gitUserName: 'Renamed Person', gitUserEmail: 'synthetic@example.com' })
      await mgr.ensureSandbox('squad_s1', squadOpts)
      expect(box.commands).toHaveLength(provisioned)

      box.setActive(false)
      await mgr.ensureSandbox('squad_s1', squadOpts)
      expect(box.commands).toHaveLength(provisioned)
      expect(box.h.ensureCalls.at(-1)!.specHash).toBe(stamp)
      expect(box.stamp()).toBe(stamp)
    })
  })

  describe('caller-independent provisioning marker', () => {
    // The provisioning marker must be a function of the BOX, not of whichever
    // caller happens to run ensure. A caller passing partial options (no
    // squadId, no sandboxType) used to compute a different spec hash than the
    // canonical ensure for the same box, so box-manager's healthy fast path
    // missed and it full-re-provisioned — env push + systemd unit RESTART —
    // then the next keep-warm tick (real options) saw the marker drifted BACK
    // and restarted the unit again, killing whatever ran on the box at a ~60s
    // drumbeat (terminal shells died with "[Process exited with code 0]").

    test('a partial-opts re-ensure of a squad box produces the SAME marker and role as the real ensure', async () => {
      const h = makeHarness()
      const mgr = new VmSandboxManager(h.deps)

      await mgr.ensureSandbox('squad_s1', squadOpts)
      await mgr.ensureSandbox('squad_s1', { workspacePath: '/core/host/ws', hostAccess: true })

      expect(h.ensureCalls).toHaveLength(2)
      expect(h.ensureCalls[1].specHash).toBe(h.ensureCalls[0].specHash)
      expect(h.ensureCalls[1].role).toBe('squad')
      expect(h.ensureCalls[1].env.FICUS_BOX_SPEC_HASH).toBe(h.ensureCalls[0].env.FICUS_BOX_SPEC_HASH)
      // The whole env must match too — the marker folds an env hash in, so a
      // caller-dependent env would still restart the unit.
      expect(h.ensureCalls[1].env).toEqual(h.ensureCalls[0].env)
    })

    test('a system_manager box keeps its prefix role and marker even when a caller passes sandboxType agent', async () => {
      // ensureWorkspaceSandbox (the per-turn runner path) hardcodes
      // sandboxType: 'agent' for every non-squad box, while the vm lifecycle
      // recovery ensures the same system_manager_<userId> box with
      // sandboxType: 'system-manager' — the box must not flip identity (and
      // marker, and FICUS_SANDBOX_ROLE) depending on who ensured it last.
      const h = makeHarness()
      const mgr = new VmSandboxManager(h.deps)

      await mgr.ensureSandbox('system_manager_u1', {
        workspacePath: '/core/host/private',
        k8s: { sandboxType: 'system-manager', alwaysOn: true },
      })
      await mgr.ensureSandbox('system_manager_u1', {
        workspacePath: '/core/host/private',
        k8s: { sandboxType: 'agent' },
      })

      expect(h.ensureCalls).toHaveLength(2)
      expect(h.ensureCalls[0].role).toBe('system-manager')
      expect(h.ensureCalls[1].role).toBe('system-manager')
      expect(h.ensureCalls[1].specHash).toBe(h.ensureCalls[0].specHash)
      expect(h.ensureCalls[1].env).toEqual(h.ensureCalls[0].env)
    })

    test('an agent box re-ensured without sandboxType keeps its prefix role and marker', async () => {
      const h = makeHarness()
      const mgr = new VmSandboxManager(h.deps)

      await mgr.ensureSandbox('agent_a1', agentOpts)
      await mgr.ensureSandbox('agent_a1', { workspacePath: '/core/host/private' })

      expect(h.ensureCalls[0].role).toBe('agent')
      expect(h.ensureCalls[1].role).toBe('agent')
      expect(h.ensureCalls[1].specHash).toBe(h.ensureCalls[0].specHash)
    })
  })

  describe('vm boxes always-on by default (park-on-idle policy)', () => {
    const ORIGINAL_ENV = process.env.FICUS_VM_BOX_PARK_ON_IDLE

    afterEach(() => {
      if (ORIGINAL_ENV === undefined) delete process.env.FICUS_VM_BOX_PARK_ON_IDLE
      else process.env.FICUS_VM_BOX_PARK_ON_IDLE = ORIGINAL_ENV
    })

    test('agent boxes default to alwaysOn:true too — the policy is role-agnostic (ensure.ts hardcodes alwaysOn:false for agents)', async () => {
      const h = makeHarness()
      const mgr = new VmSandboxManager(h.deps)
      await mgr.ensureSandbox('agent_a1', {
        workspacePath: '/core/host/ws',
        k8s: { sandboxType: 'agent', idleTimeout: 1800000, alwaysOn: false },
      })
      expect(mgr.getLifecycleState('agent_a1')?.alwaysOn).toBe(true)
    })

    test('FICUS_VM_BOX_PARK_ON_IDLE=true re-enables parking: the caller opts value is honored again', async () => {
      process.env.FICUS_VM_BOX_PARK_ON_IDLE = 'true'
      const h = makeHarness()
      const mgr = new VmSandboxManager(h.deps)
      await mgr.ensureSandbox('squad_s1', {
        workspacePath: '/core/host/ws',
        squadId: 's1',
        k8s: { sandboxType: 'squad', idleTimeout: 1800000, alwaysOn: false },
      })
      expect(mgr.getLifecycleState('squad_s1')?.alwaysOn).toBe(false)
    })

    test('FICUS_VM_BOX_PARK_ON_IDLE=true still lets an explicit alwaysOn:true opt-in through', async () => {
      process.env.FICUS_VM_BOX_PARK_ON_IDLE = 'true'
      const h = makeHarness()
      const mgr = new VmSandboxManager(h.deps)
      await mgr.ensureSandbox('squad_s1', {
        workspacePath: '/core/host/ws',
        squadId: 's1',
        k8s: { sandboxType: 'squad', idleTimeout: 1800000, alwaysOn: true },
      })
      expect(mgr.getLifecycleState('squad_s1')?.alwaysOn).toBe(true)
    })
  })

  // -------------------------------------------------------------------------
  // getOrAttachClient — cross-process attach-on-miss
  // -------------------------------------------------------------------------

  describe('getOrAttachClient', () => {
    test('returns the tracked client for a box this process ensured, without touching the DB or tunnels', async () => {
      const h = makeHarness()
      const mgr = new VmSandboxManager(h.deps)
      await mgr.ensureSandbox('squad_s1', squadOpts)

      const client = await mgr.getOrAttachClient('squad_s1')

      expect(client).toBe(mgr.getClient('squad_s1')!)
      expect(h.ensureMasterCalls).toEqual([])
      expect(h.addForwardCalls).toEqual([])
    })

    test('attaches on a map miss: reads the ready row, tunnels in, and returns a client at the forwarded port', async () => {
      const h = makeHarness()
      const mgr = new VmSandboxManager(h.deps)
      // A box the WORKER ensured: ready row in the DB, nothing in THIS process.
      h.setMachineBoxRow({ machineId: 'm1', port: 50123, status: 'ready' })

      const client = await mgr.getOrAttachClient('agent_worker_box')

      expect(client).not.toBeNull()
      expect(h.ensureMasterCalls).toEqual(['m1'])
      expect(h.addForwardCalls).toEqual([{ machineId: 'm1', remotePort: 50123 }])
      // Client built at the local forwarded endpoint (bare host:port, no
      // scheme), presenting the ROW's executor auth token (the cross-process
      // source of truth for a box another process ensured).
      expect(h.createdEndpoints).toEqual(['127.0.0.1:61001'])
      expect(h.createdClientTokens).toEqual(['row-tok-agent_worker_box'])
      // The box is attached, not fully tracked (this process never built it).
      expect(mgr.hasSandbox('agent_worker_box')).toBe(false)

      // A successful attach persists a one-shot activity heartbeat: attached
      // reads never go through touch(), so a long rescan/ssh-push on a box near
      // its idle threshold would otherwise be parked mid-operation.
      expect(h.persistCalls).toEqual([{ sandboxId: 'agent_worker_box', atMs: 1000 }])

      // A second call reuses the attached client — no second forward.
      const again = await mgr.getOrAttachClient('agent_worker_box')
      expect(again).toBe(client!)
      expect(h.addForwardCalls).toHaveLength(1)
    })

    test('keeps a Docker-degraded live box attached and usable after status sampling', async () => {
      const h = makeHarness()
      const owner = new VmSandboxManager(h.deps)
      await owner.ensureSandbox('squad_s1', squadOpts)
      h.setMachineBoxRow({ machineId: 'm1', port: 50123, status: 'ready' })
      const createClient = h.deps.createClient!
      const runtimeHealth: NonNullable<HealthResponse['runtimeHealth']> = {
        status: 'degraded',
        reason: 'Docker did not answer within 2s',
      }
      h.deps.createClient = (...args) => {
        const client = createClient(...args)
        client.health = async () => ({
          healthy: true,
          devboxReady: true,
          version: 'test',
          uptimeSeconds: 1,
          runtimeHealth,
        })
        return client
      }
      // A separate process attaches without re-ensuring/restarting the box.
      const observer = new VmSandboxManager(h.deps)
      expect(await observer.attachExistingSandbox('squad_s1', squadOpts)).toBe(true)
      const attached = await observer.getOrAttachClient('squad_s1')
      expect(await observer.getSandboxStatus('squad_s1')).toMatchObject({
        status: 'running',
        readiness: 'ready_degraded',
        devboxReady: true,
        runtimeHealth,
        reason: runtimeHealth.reason,
      })
      expect(await observer.getOrAttachClient('squad_s1')).toBe(attached)
      expect(h.clients.get('127.0.0.1:61001')?.closed).toBe(0)
      expect((await h.deps.getSetupState('squad_s1'))?.readiness).toBe('ready')
      expect(h.ensureCalls).toHaveLength(1)
      expect(h.stopCalls).toEqual([])
      expect(h.removeCalls).toEqual([])
    })

    test('returns null when there is no row, the row is not ready, or the machine is not ready', async () => {
      const h = makeHarness()
      const mgr = new VmSandboxManager(h.deps)

      // No machine_boxes row at all.
      expect(await mgr.getOrAttachClient('agent_absent')).toBeNull()

      // A parked (stopped) row must not be attached to.
      h.setMachineBoxRow({ machineId: 'm1', port: 50123, status: 'stopped' })
      expect(await mgr.getOrAttachClient('agent_parked')).toBeNull()

      // A ready row on a machine that is no longer ready.
      h.setMachineBoxRow({ machineId: 'm1', port: 50123, status: 'ready' })
      h.setMachineStatus('unreachable')
      expect(await mgr.getOrAttachClient('agent_dead_machine')).toBeNull()

      expect(h.addForwardCalls).toEqual([])
    })

    test('concurrent misses share one attach (single forward)', async () => {
      const h = makeHarness()
      const mgr = new VmSandboxManager(h.deps)
      h.setMachineBoxRow({ machineId: 'm1', port: 50123, status: 'ready' })

      const [a, b] = await Promise.all([
        mgr.getOrAttachClient('agent_worker_box'),
        mgr.getOrAttachClient('agent_worker_box'),
      ])

      expect(a).not.toBeNull()
      expect(b).toBe(a!)
      expect(h.addForwardCalls).toHaveLength(1)
    })

    test('a full ensure supersedes the attached client (closes it); stop/cleanup drop it too', async () => {
      const h = makeHarness()
      const mgr = new VmSandboxManager(h.deps)
      h.setMachineBoxRow({ machineId: 'm1', port: 50123, status: 'ready' })

      await mgr.getOrAttachClient('squad_s1')
      const attached = h.clients.get('127.0.0.1:61001')!

      await mgr.ensureSandbox('squad_s1', squadOpts)
      expect(attached.closed).toBe(1)
      // The tracked (ensured) client now serves reads.
      expect(await mgr.getOrAttachClient('squad_s1')).toBe(mgr.getClient('squad_s1')!)

      // stopSandbox also drops a lingering attached client.
      await mgr.getOrAttachClient('agent_other')
      const otherAttached = h.clients.get('127.0.0.1:61002')!
      await mgr.stopSandbox('agent_other')
      expect(otherAttached.closed).toBe(1)

      // cleanup closes any remaining attached clients.
      await mgr.getOrAttachClient('agent_third')
      const thirdAttached = h.clients.get('127.0.0.1:61003')!
      await mgr.cleanup()
      expect(thirdAttached.closed).toBe(1)
    })
  })

  // -------------------------------------------------------------------------
  // Cross-process invalidation via box.status events
  // -------------------------------------------------------------------------

  describe('box.status invalidation', () => {
    test("box.status gone drops the tracked client AND this process's forward for that box", async () => {
      const h = makeHarness()
      const mgr = new VmSandboxManager(h.deps)
      await mgr.ensureSandbox('squad_evt_gone', squadOpts)
      const client = [...h.clients.values()][0]

      // A teardown served by the OTHER core process announces itself over the
      // distributed emitter; this process must drop its stale client + forward
      // (a reused MAX(port)+1 port would otherwise route to a DIFFERENT box).
      eventEmitter.emit('box.status', { sandboxId: 'squad_evt_gone', machineId: 'm1', status: 'gone', port: 50777 })

      expect(client.closed).toBe(1)
      expect(mgr.hasSandbox('squad_evt_gone')).toBe(false)
      expect(h.removeForwardCalls).toContainEqual({ machineId: 'm1', remotePort: 50777 })
      await mgr.cleanup()
    })

    test('box.status stopped drops an ATTACHED client too, and ready events are ignored', async () => {
      const h = makeHarness()
      const mgr = new VmSandboxManager(h.deps)
      h.setMachineBoxRow({ machineId: 'm1', port: 50123, status: 'ready' })
      await mgr.getOrAttachClient('agent_evt_attached')
      const attached = h.clients.get('127.0.0.1:61001')!

      // 'ready' must not tear anything down.
      eventEmitter.emit('box.status', {
        sandboxId: 'agent_evt_attached',
        machineId: 'm1',
        status: 'ready',
        port: 50123,
      })
      expect(attached.closed).toBe(0)

      eventEmitter.emit('box.status', {
        sandboxId: 'agent_evt_attached',
        machineId: 'm1',
        status: 'stopped',
        port: 50123,
      })

      expect(attached.closed).toBe(1)
      expect(h.removeForwardCalls).toContainEqual({ machineId: 'm1', remotePort: 50123 })
      // A later read re-attaches fresh rather than reusing the dropped client.
      const reattached = await mgr.getOrAttachClient('agent_evt_attached')
      expect(reattached).not.toBe(attached as any)
      await mgr.cleanup()
    })

    test('box.status stopped racing an in-flight attach: the client is NOT cached and its forward is released', async () => {
      const h = makeHarness()
      h.setMachineBoxRow({ machineId: 'm1', port: 50123, status: 'ready' })
      // Park the attach on a deferred addForward so the teardown event lands
      // mid-attach — the window where onBoxStatus finds nothing cached to
      // invalidate and only the tombstone can stop the attach from resurrecting
      // a client for the dead box (whose reallocated MAX(port)+1 port could
      // silently route into a DIFFERENT box).
      let releaseForward!: () => void
      const gate = new Promise<void>((resolve) => {
        releaseForward = resolve
      })
      const recordedAddForward = h.deps.addForward!
      h.deps.addForward = async (machine: any, remotePort: number) => {
        await gate
        return recordedAddForward(machine, remotePort)
      }
      const mgr = new VmSandboxManager(h.deps)

      const attachP = mgr.getOrAttachClient('agent_evt_race')
      eventEmitter.emit('box.status', { sandboxId: 'agent_evt_race', machineId: 'm1', status: 'stopped', port: 50123 })
      releaseForward()

      // The attach aborts: no client, no cached entry, no activity heartbeat.
      expect(await attachP).toBeNull()
      expect(h.persistCalls).toEqual([])
      // The forward it added mid-flight was released again — nothing strands.
      expect(h.addForwardCalls).toEqual([{ machineId: 'm1', remotePort: 50123 }])
      expect(h.removeForwardCalls).toContainEqual({ machineId: 'm1', remotePort: 50123 })

      // Nothing was cached AND the tombstone was cleared on settle: a later
      // read (the row reads ready again in this fake) attaches FRESH.
      const later = await mgr.getOrAttachClient('agent_evt_race')
      expect(later).not.toBeNull()
      expect(h.addForwardCalls).toHaveLength(2)
      await mgr.cleanup()
    })

    test('cleanup unsubscribes: post-shutdown events no longer drive removeForward', async () => {
      const h = makeHarness()
      const mgr = new VmSandboxManager(h.deps)
      await mgr.ensureSandbox('squad_evt_unsub', squadOpts)
      await mgr.cleanup()
      h.removeForwardCalls.length = 0

      eventEmitter.emit('box.status', { sandboxId: 'squad_evt_unsub', machineId: 'm1', status: 'gone', port: 50778 })

      expect(h.removeForwardCalls).toEqual([])
    })
  })

  // -------------------------------------------------------------------------
  // Shutdown drain: cleanup must observe parked attaches/ensures before sweeping
  // -------------------------------------------------------------------------

  describe('cleanup drain', () => {
    test('cleanup drains an in-flight attach first, so its client is closed and its machine released, not stranded', async () => {
      const h = makeHarness()
      h.setMachineBoxRow({ machineId: 'm1', port: 50123, status: 'ready' })
      // Park the attach on a deferred addForward so cleanup starts while the
      // forward is still being established — the window where a sweep that
      // ignored attachInflight would run BEFORE the attach registers its
      // forward/adds m1 to touchedMachines, permanently stranding the listener
      // in the shared (process-surviving) master.
      let releaseForward!: () => void
      const gate = new Promise<void>((resolve) => {
        releaseForward = resolve
      })
      const recordedAddForward = h.deps.addForward!
      h.deps.addForward = async (machine: any, remotePort: number) => {
        await gate
        return recordedAddForward(machine, remotePort)
      }
      const mgr = new VmSandboxManager(h.deps)

      const attachP = mgr.getOrAttachClient('agent_cleanup_race')
      const cleanupP = mgr.cleanup()
      releaseForward()
      const [client] = await Promise.all([attachP, cleanupP])

      // The drain let the attach finish BEFORE the sweep: the just-cached
      // client was closed and the machine's forwards were released.
      expect(client).not.toBeNull()
      expect(h.addForwardCalls).toEqual([{ machineId: 'm1', remotePort: 50123 }])
      expect((client as unknown as FakeClient).closed).toBe(1)
      expect(h.releasedMachines).toContain('m1')
    })

    test('cleanup drains an in-flight ensure first, so its client is closed and its machine released, not stranded', async () => {
      const h = makeHarness()
      // Park the ensure inside ensureBox — cleanup starts before the manager
      // has tracked the box or touched its machine.
      let releaseEnsure!: () => void
      const gate = new Promise<void>((resolve) => {
        releaseEnsure = resolve
      })
      const recordedEnsureBox = h.deps.ensureBox!
      h.deps.ensureBox = async (o: EnsureBoxOpts) => {
        await gate
        return recordedEnsureBox(o)
      }
      const mgr = new VmSandboxManager(h.deps)

      const ensureP = mgr.ensureSandbox('squad_s1', squadOpts)
      const cleanupP = mgr.cleanup()
      releaseEnsure()
      await Promise.all([ensureP, cleanupP])

      // The drain let the ensure finish BEFORE the sweep: its tracked client
      // was closed and its machine's forwards were released.
      const client = [...h.clients.values()][0]
      expect(client.closed).toBe(1)
      expect(h.releasedMachines).toContain('m1')
    })
  })

  // -------------------------------------------------------------------------
  // Cross-process activity heartbeat persistence
  // -------------------------------------------------------------------------

  describe('activity heartbeat persistence', () => {
    test('touch persists the row heartbeat at most once per throttle interval', async () => {
      const h = makeHarness({ bashScript: { stdout: 'ok', exitCode: 0 } })
      const mgr = new VmSandboxManager(h.deps)
      await mgr.ensureSandbox('squad_s1', squadOpts) // ensure at t=1000 seeds the row heartbeat itself
      expect(h.persistCalls).toEqual([{ sandboxId: 'squad_s1', atMs: 1000 }])

      // First exec 31s after ensure → past the 30s throttle → persists.
      h.setNow(32_000)
      await mgr.exec('squad_s1', ['ls'])
      expect(h.persistCalls).toHaveLength(2)
      expect(h.persistCalls[1]).toEqual({ sandboxId: 'squad_s1', atMs: 32_000 })

      // A burst of activity within the throttle window persists nothing more...
      h.setNow(40_000)
      await mgr.exec('squad_s1', ['ls'])
      h.setNow(50_000)
      mgr.spawnShell('squad_s1', 80, 24)
      expect(h.persistCalls).toHaveLength(2)
      // ...but the in-memory activity still advanced (keepalive reads it live).
      expect(mgr.getLastActivityAt('squad_s1')).toBe(50_000)

      // Past the interval again → another persisted heartbeat.
      h.setNow(63_000)
      await mgr.exec('squad_s1', ['ls'])
      expect(h.persistCalls).toHaveLength(3)
      expect(h.persistCalls[2]).toEqual({ sandboxId: 'squad_s1', atMs: 63_000 })
      await mgr.cleanup()
    })

    test('ensure refreshes the row heartbeat unconditionally — a re-ensure over an already-healthy (fast-pathed) box included', async () => {
      const h = makeHarness()
      const mgr = new VmSandboxManager(h.deps)
      await mgr.ensureSandbox('squad_s1', squadOpts)
      expect(h.persistCalls).toEqual([{ sandboxId: 'squad_s1', atMs: 1000 }])

      // A much later re-ensure may take box-manager's healthy fast-path, which
      // returns BEFORE the ready upsert that seeds the heartbeat — so the row
      // heartbeat would be stale and the OTHER process's idle reaper
      // (max(local, row), both stale) could park a box under a live session.
      // The manager must therefore persist once per ensure, unconditionally.
      h.setNow(600_000)
      await mgr.ensureSandbox('squad_s1', squadOpts)
      expect(h.persistCalls).toHaveLength(2)
      expect(h.persistCalls[1]).toEqual({ sandboxId: 'squad_s1', atMs: 600_000 })
      await mgr.cleanup()
    })
  })

  describe('resolveToolApiUrl', () => {
    test('a tracked box gets exactly its baked callback URL', async () => {
      const h = makeHarness()
      const mgr = new VmSandboxManager(h.deps)
      await mgr.ensureSandbox('squad_s1', squadOpts)

      expect(mgr.resolveToolApiUrl('squad_s1')).toBe('http://127.0.0.1:59999')
      await mgr.cleanup()
    })

    test('an untracked sandbox yields "" — APP_URL must NEVER leak into an exec env', async () => {
      // APP_URL may be a gated/unreachable public URL (the exact footgun the
      // reverse-tunnel-default change removed from the bake path). Tools only
      // reach resolveToolApiUrl for tracked boxes (via getClientForSandbox), so
      // the untracked answer is a benign '' — not a possibly-poisonous APP_URL.
      const h = makeHarness()
      h.setAppUrl('https://gated.example.com')
      const mgr = new VmSandboxManager(h.deps)

      expect(mgr.resolveToolApiUrl('squad_unknown')).toBe('')
      await mgr.cleanup()
    })
  })
})

// ---------------------------------------------------------------------------
// The box-provision spec-hash ingredient (#1155 x #1163, fourth derivation).
//
// `provisionVersion` is one of computeSpecHash's four inputs, so a box is
// recreated when the provisioning script changes. It used to be read off disk
// via a path relative to `import.meta.dir` with a `'noscript'` catch-all — a
// path that resolves ONLY in a src-layout run. Every production core runs the
// bundle (`bun run dist/index.js`), where `import.meta.dir` is `apps/core/dist`
// and the traversal lands outside the repo: the read always threw, the marker
// was memoized forever, and the spec hash silently stopped tracking the script.
// ---------------------------------------------------------------------------
describe('defaultBoxProvisionVersion', () => {
  const CHECKED_IN_SCRIPT = join(import.meta.dir, '../../../../../../scripts/machine/box-provision.sh')

  test('hashes the checked-in box-provision.sh, and is never the "noscript" blind spot', () => {
    // Bun has a separate identity so other script drift keeps its normal path.
    const expected = createHash('sha256').update(readFileSync(CHECKED_IN_SCRIPT)).digest('hex').slice(0, 16)

    const version = defaultBoxProvisionVersion()
    expect(version()).toBe(expected)
    expect(version()).not.toBe('noscript')
    // Memoized: a second call is the same process-stable string.
    expect(version()).toBe(version())
  })

  test('in an artifact deployment it tracks the RELEASE script, not the bundle-inlined copy', () => {
    const root = mkdtempSync(join(tmpdir(), 'vm-boxprov-'))
    try {
      writeFileSync(join(root, 'artifact.json'), '{}')
      mkdirSync(join(root, 'machine'), { recursive: true })
      const sentinel = '#!/bin/bash\n# SENTINEL-BOX-PROVISION-FROM-ARTIFACT\n'
      writeFileSync(join(root, 'machine', 'box-provision.sh'), sentinel)
      writeFileSync(join(root, 'machine', 'bootstrap.sh'), '#!/bin/bash\nBUN_VERSION="9.8.7"\n')

      const expected = createHash('sha256').update(sentinel).digest('hex').slice(0, 16)
      expect(defaultBoxProvisionVersion({ root })()).toBe(expected)
      // The injection actually changed the answer (not the git-checkout value).
      expect(defaultBoxProvisionVersion({ root })()).not.toBe(defaultBoxProvisionVersion()())
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('VmSandboxManager local deployment targets', () => {
  /**
   * The gap this closes: VmSandboxManager had no getLocalDeploymentTarget, so
   * resolveLocalDeploymentTarget threw "not supported by this sandbox runtime".
   * The proxy route had no try/catch, so every tokenized app URL and every
   * /api/health probe returned 500 on hosted tenants, and the health poller —
   * which resolves the same target — marked healthy apps unhealthy.
   */
  test('forwards the app port over the machine SSH tunnel', async () => {
    const forwards: { remotePort: number }[] = []
    const manager = new VmSandboxManager({
      getMachineBox: async () => ({ machineId: 'machine-1', port: 41000 }) as any,
      getMachine: async () => ({ id: 'machine-1' }) as any,
      addForward: async (_machine: any, remotePort: number) => {
        forwards.push({ remotePort })
        return 54321
      },
    } as any)

    const target = await manager.getLocalDeploymentTarget('agent_box', 3000)

    // The app binds the MACHINE's loopback (a VM box is a systemd unit running
    // as a box_<hash> user, not a container), so the forward targets the app
    // port itself — not the box's executor port.
    expect(forwards).toEqual([{ remotePort: 3000 }])
    expect(target).toEqual({ host: '127.0.0.1', port: 54321 })
  })

  test('reports a missing box with the message the proxy retries on', async () => {
    const manager = new VmSandboxManager({ getMachineBox: async () => null } as any)
    // proxyLocalDeploymentRequest retries once through ensureSquadSandbox when
    // it sees "Sandbox not found", which is what brings a cold box up on the
    // first request instead of failing it.
    await manager
      .getLocalDeploymentTarget('agent_box', 3000)
      .then(() => {
        throw new Error('expected a rejection')
      })
      .catch((err: Error) => expect(err.message).toContain('Sandbox not found'))
  })

  test('reports the machine as the port scope, because boxes share its loopback', async () => {
    const manager = new VmSandboxManager({
      getMachineBox: async () => ({ machineId: 'machine-7', port: 41000 }) as any,
    } as any)
    expect(await manager.getSandboxMachineId('agent_box')).toBe('machine-7')
  })
})

describe('VM last-resort restart', () => {
  test('uses the box manager without attaching/ensuring/execing and refuses duplicate restart', async () => {
    const h = makeHarness()
    let finish!: () => void
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    const calls: string[] = []
    h.deps.restartBox = async (id) => {
      calls.push(id)
      await pending
      return 'http://127.0.0.1:62000'
    }
    const mgr = new VmSandboxManager(h.deps)
    try {
      const first = mgr.restartSandbox('squad_s1')
      await Bun.sleep(0)
      await expect(mgr.restartSandbox('squad_s1')).rejects.toThrow('busy')
      expect(calls).toEqual(['squad_s1'])
      expect(h.ensureCalls).toEqual([])
      expect(h.createdEndpoints).toEqual([])
      finish()
      await first
      await mgr.restartSandbox('squad_s1')
      expect(calls).toEqual(['squad_s1', 'squad_s1'])
    } finally {
      finish()
      await mgr.cleanup()
    }
  })

  test('failed restart releases the lifecycle gate and surfaces failure without deleting data', async () => {
    const h = makeHarness()
    let fail = true
    h.deps.restartBox = async () => {
      if (fail) throw new Error('restart failed')
      return 'http://127.0.0.1:62000'
    }
    const mgr = new VmSandboxManager(h.deps)
    try {
      await expect(mgr.restartSandbox('squad_s1')).rejects.toThrow('restart failed')
      fail = false
      await mgr.restartSandbox('squad_s1')
      expect(h.removeCalls).toEqual([])
      expect(h.stopCalls).toEqual([])
    } finally {
      await mgr.cleanup()
    }
  })

  test('restart takes a non-waiting setup lease and does not execute when setup owns it', async () => {
    const h = makeHarness()
    let called = false
    h.deps.restartBox = async () => {
      called = true
      return 'http://127.0.0.1:62000'
    }
    h.deps.withSetupLease = async (id, _fn, options) => {
      expect(id).toBe('squad_s1')
      expect(options?.ifAvailable).toBe(true)
      throw new Error('setup busy')
    }
    const mgr = new VmSandboxManager(h.deps)
    try {
      await expect(mgr.restartSandbox('squad_s1')).rejects.toThrow('busy')
      expect(called).toBe(false)
    } finally {
      await mgr.cleanup()
    }
  })
})

test('restart preserves tracked execution layout and lifecycle options while refreshing the client', async () => {
  const h = makeHarness()
  h.deps.restartBox = async () => 'http://127.0.0.1:62000'
  const mgr = new VmSandboxManager(h.deps)
  try {
    await mgr.ensureSandbox('squad_s1', squadOpts)
    const before = mgr.getLifecycleState('squad_s1')
    const apiUrl = mgr.resolveToolApiUrl('squad_s1')
    await mgr.restartSandbox('squad_s1')
    expect(mgr.getLifecycleState('squad_s1')).toEqual(before)
    expect(mgr.resolveToolApiUrl('squad_s1')).toBe(apiUrl)
    expect(mgr.getClient('squad_s1')).not.toBeNull()
    expect(h.createdEndpoints.at(-1)).toBe('127.0.0.1:62000')
  } finally {
    await mgr.cleanup()
  }
})

test('exposure retirement repairs on first ensure and attach, independently of periodic retry', async () => {
  const h = makeHarness()
  const contacts: string[] = []
  h.deps.cleanupExposure = async (id) => {
    contacts.push(id)
  }
  const mgr = new VmSandboxManager(h.deps)
  await mgr.ensureSandbox('squad_s1', squadOpts)
  expect(contacts).toContain('squad_s1')
  h.setMachineBoxRow({ machineId: 'm1', port: 50100, status: 'ready' })
  await mgr.getOrAttachClient('agent_retirement')
  expect(contacts).toContain('agent_retirement')
  await mgr.cleanup()
})

test('ready reconnect checks health in parallel without a setup lease or setup Bash', async () => {
  const managers: VmSandboxManager[] = []
  let active = 0
  let peak = 0
  let leases = 0
  const count = 20
  try {
    const harnesses = await Promise.all(
      Array.from({ length: count }, async (_, i) => {
        const h = makeHarness()
        const id = `agent_resume_${crypto.randomUUID()}_${i}`
        const opts = { workspacePath: '', k8s: { sandboxType: 'agent' as const } }
        const mgr = new VmSandboxManager(h.deps)
        managers.push(mgr)
        await mgr.ensureSandbox(id, opts)
        const ensured = h.ensureCalls[0]!
        const placed = await h.deps.ensureBox(ensured)
        placed.box.provisionedSpecHash = ensured.specHash!
        placed.box.reconcilableSpecHash = ensured.env.FICUS_BOX_SPEC_HASH!
        placed.machine.status = 'ready'
        const hashes: Record<string, unknown> = {}
        placed.box.syncedHashes = hashes
        let assetReads = 0
        const assets: SyncBoxFilesDeps = {
          box: placed.box,
          listSkillFiles: async () => {
            assetReads++
            return [{ relPath: 'test/SKILL.md', content: Buffer.from('skill') }]
          },
          readIdentityPem: () => null,
          resolveGitIdentityEnv: async () => ({}),
          stampBoxSyncedHash: async (_machine, _id, name, hash, files) => {
            hashes[name] = { hash, files }
          },
        }
        await realSyncBoxFiles(mgr.getClient(id)!, id, opts, assets)
        assetReads = 0
        h.deps.boxFilesCurrent = (id, opts, box) => realBoxFilesCurrent(id, opts, { ...assets, box })
        h.deps.getMachineBox = async () => placed.box
        // The manager copies dependencies at construction. Reconnect in a new
        // process-shaped manager using the same durable rows and fake transport.
        h.deps.withSetupLease = async (id, fn) => {
          leases++
          return withVmSetupLease(id, fn)
        }
        h.deps.ensureBox = async () => {
          active++
          peak = Math.max(peak, active)
          await Bun.sleep(40)
          active--
          return placed
        }
        h.deps.createClient = () =>
          ({
            ...makeFakeClient('resume'),
            health: async () => {
              active++
              peak = Math.max(peak, active)
              await Bun.sleep(40)
              active--
              return { healthy: true, devboxReady: true, version: 'test', uptimeSeconds: 100 }
            },
          }) as any
        const resumed = new VmSandboxManager(h.deps)
        managers.push(resumed)
        return { h, id, opts, resumed, assetReads: () => assetReads }
      })
    )
    const before = performance.now()
    await Promise.all(harnesses.map(({ resumed, id, opts }) => resumed.ensureSandbox(id, opts)))
    console.log(
      `synthetic ready resume N=${count} elapsedMs=${(performance.now() - before).toFixed(1)} peakHealth=${peak} leases=${leases}`
    )
    expect(peak).toBe(count)
    expect(leases).toBe(0)
    for (const { h, assetReads } of harnesses) {
      expect(h.syncCalls).toHaveLength(1)
      expect(assetReads()).toBeGreaterThan(0)
    }
  } finally {
    await Promise.all(managers.map((manager) => manager.cleanup()))
  }
}, 30_000)

test('generation remains running through owner setup and pending setup never admits execution Bash', async () => {
  const h = makeHarness()
  const setup = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let published = false
  h.deps.withProvision = async (_id, provision) => {
    const value = await provision()
    published = true
    return value
  }
  h.deps.seedBoxDevbox = async () => {
    setup.resolve()
    await release.promise
    return {}
  }
  const mgr = new VmSandboxManager(h.deps)
  const ensure = mgr.ensureSandbox('agent_fresh', { workspacePath: '', k8s: { sandboxType: 'agent' } })
  let bash: Promise<Buffer> | undefined
  try {
    await setup.promise
    expect(published).toBe(false)
    const client = [...h.clients.values()][0]!
    // Runner startup admits its prelude only after ensure resolves. Steady-state
    // exec is deliberately not an execution-admission boundary.
    bash = ensure.then(() => mgr.exec('agent_fresh', ['bash', '-lc', 'echo admitted']))
    await Bun.sleep(20)
    expect(client.bashCalls.some((call) => call.command.includes('echo admitted'))).toBe(false)
    release.resolve()
    await ensure
    await bash
    expect(published).toBe(true)
    expect(client.bashCalls.some((call) => call.command.includes('echo admitted'))).toBe(true)
  } finally {
    release.resolve()
    await ensure
    await bash
    await mgr.cleanup()
  }
})

for (const status of ['registered', 'bootstrapping', 'unreachable']) {
  test(`a successful-generation join preserves retryability when its machine becomes ${status}`, async () => {
    const h = makeHarness()
    h.setMachineBoxRow({ machineId: 'm1', port: 51234, status: 'ready' })
    h.setMachineStatus(status)
    h.deps.withProvision = async (_id, _run, join) => join()
    const mgr = new VmSandboxManager(h.deps)
    try {
      const error = await mgr.ensureSandbox('agent_joined', agentOpts).catch((error) => error)
      expect<string | null>(startupRetryCode(error)).toBe(`machine_${status}`)
      expect(h.ensureCalls).toHaveLength(0)
    } finally {
      await mgr.cleanup()
    }
  })
}

for (const change of ['assets', 'spec', 'pending', 'reconciling', 'degraded-due', 'unhealthy'] as const) {
  test(`ready reconnect retains the full setup fence for ${change}`, async () => {
    const h = makeHarness()
    const id = 'agent_reconnect_fence'
    const opts = { workspacePath: '', k8s: { sandboxType: 'agent' as const } }
    const original = new VmSandboxManager(h.deps)
    let resumed: VmSandboxManager | undefined
    try {
      await original.ensureSandbox(id, opts)
      const request = h.ensureCalls[0]!
      const placed = await h.deps.ensureBox(request)
      placed.box.provisionedSpecHash = change === 'spec' ? 'outdated' : request.specHash!
      placed.machine.status = 'ready'
      h.deps.getMachineBox = async () => placed.box
      h.deps.boxFilesCurrent = async () => change !== 'assets'
      const setup = (await h.deps.getSetupState(id))!
      if (change === 'pending' || change === 'reconciling') h.setSetupState({ ...setup, readiness: change })
      if (change === 'degraded-due')
        h.setSetupState({ ...setup, readiness: 'ready_degraded', nextAttemptAt: new Date(0) })
      if (change === 'unhealthy') {
        const create = h.deps.createClient!
        h.deps.createClient = (...args) => {
          const client = create(...args)
          client.health = async () => {
            throw new Error('synthetic transport unavailable')
          }
          return client
        }
      }
      let leases = 0
      h.deps.withSetupLease = async (_id, fn) => {
        leases++
        return fn()
      }
      resumed = new VmSandboxManager(h.deps)
      await resumed.ensureSandbox(id, opts)
      expect(leases).toBe(1)
      expect(h.syncCalls).toEqual([id, id])
    } finally {
      await original.cleanup()
      await resumed?.cleanup()
    }
  })
}

test('post-physical setup failure remains startup-retryable', async () => {
  const h = makeHarness()
  h.setSyncBoxFiles(async () => {
    throw new Error('synthetic asset sync failure')
  })
  const manager = new VmSandboxManager(h.deps)
  try {
    const error = await manager.ensureSandbox('agent_setup_error', agentOpts).catch((error) => error)
    expect(h.ensureCalls).toHaveLength(1)
    expect(startupRetryCode(error)).toBe('sandbox_readiness_pending')
  } finally {
    await manager.cleanup()
  }
})

test('an actual required-asset Bash refusal keeps the busy startup code', async () => {
  const h = makeHarness({
    bashScript: { exitCode: 127, error: 'Failed to start bash invocation: bash invocation is already active' },
  })
  h.setSyncBoxFiles(async (client) => {
    await runBash(client, 'synthetic asset sync')
  })
  const manager = new VmSandboxManager(h.deps)
  try {
    const error = await manager.ensureSandbox('agent_bash_busy', agentOpts).catch((error) => error)
    expect(startupRetryCode(error)).toBe('box_bash_busy')
    expect([...h.clients.values()][0]!.bashCalls).toHaveLength(1)
  } finally {
    await manager.cleanup()
  }
})

test('steady-state exec is not gated by background pending or reconciling setup', async () => {
  const h = makeHarness()
  const manager = new VmSandboxManager(h.deps)
  try {
    await manager.ensureSandbox('agent_steady', agentOpts)
    const setup = (await h.deps.getSetupState('agent_steady'))!
    for (const readiness of ['pending', 'reconciling'] as const) {
      h.setSetupState({ ...setup, readiness })
      expect((await manager.exec('agent_steady', ['echo', 'steady'])).toString()).toBe('ok')
    }
  } finally {
    await manager.cleanup()
  }
})

test('plain ensure re-verifies a pending stop before provisioning without relying on the lifecycle sweep', async () => {
  const h = makeHarness()
  h.setMachineBoxRow({ machineId: 'm1', port: 51234, status: 'stop_unverified' })
  const resolve = h.deps.resolveMachine!
  h.deps.resolveMachine = async (request) => ({ ...(await resolve(request)), status: 'ready' })
  let verified = false
  let stops = 0
  h.deps.stopBox = async () => {
    stops++
    return verified ? { kind: 'verified' } : { kind: 'unverified' }
  }
  const manager = new VmSandboxManager(h.deps)
  try {
    const error = await manager.ensureSandbox('agent_stopping', agentOpts).catch((error) => error)
    expect(startupRetryCode(error)).toBe('box_stop_unverified')
    expect(stops).toBe(1)
    expect(h.ensureCalls).toHaveLength(0)
    verified = true
    await manager.ensureSandbox('agent_stopping', agentOpts)
    expect(stops).toBe(2)
    expect(h.ensureCalls).toHaveLength(1)
  } finally {
    await manager.cleanup()
  }
})

test('successful-generation join rejects a different desired setup fingerprint', async () => {
  const h = makeHarness()
  const setup = await h.deps.ensureSetupFingerprint!('agent_versioned', 'different-version')
  h.setSetupState({ ...setup, readiness: 'ready' })
  h.setMachineBoxRow({ machineId: 'm1', port: 51234, status: 'ready' })
  h.deps.withProvision = async (_id, _provision, join) => join()
  const manager = new VmSandboxManager(h.deps)
  try {
    const error = await manager.ensureSandbox('agent_versioned', agentOpts).catch((error) => error)
    expect(startupRetryCode(error)).toBe('sandbox_readiness_pending')
    expect(h.syncCalls).toEqual([])
  } finally {
    await manager.cleanup()
  }
})

for (const machineStatus of ['registered', 'bootstrapping', 'unreachable']) {
  test(`plain ensure retains machine_${machineStatus} when stop verification cannot contact the old machine`, async () => {
    const h = makeHarness()
    h.setMachineBoxRow({ machineId: 'm1', port: 51234, status: 'stop_unverified' })
    h.deps.stopBox = async () => ({ kind: 'unverified', machineStatus })
    const manager = new VmSandboxManager(h.deps)
    try {
      const error = await manager.ensureSandbox('agent_stop_machine', agentOpts).catch((error) => error)
      expect<string | null>(startupRetryCode(error)).toBe(`machine_${machineStatus}`)
      expect(h.ensureCalls).toHaveLength(0)
    } finally {
      await manager.cleanup()
    }
  })
}

describe('Bun adoption through normal spec reconciliation', () => {
  test('polling a live legacy process defers without HTTP, park, publication or client close; idle ensure adopts', async () => {
    const h = makeHarness()
    let idle = false
    Object.assign(h.deps, { runtimeAdoptionIdle: async () => idle, hasActiveExecution: async () => false })
    const manager = new VmSandboxManager(h.deps)
    const id = 'agent_runtime-fixture'
    const options = { ...agentOpts, lifecycleGeneration: 'owning-generation', boxLiveness: 'listening' as const }
    await manager.ensureSandbox(id, options)
    const oldSpec = await manager.getRunningSandboxSpecHash(id)
    h.setMachineBoxRow({ machineId: 'm1', port: 40001, status: 'ready', reconcilableSpecHash: oldSpec })
    h.setBunVersion('1.4.2')
    const client = [...h.clients.values()][0]!
    const before = { ensures: h.ensureCalls.length, health: client.healthCalls, writes: h.syncCalls.length }
    for (let i = 0; i < 3; i++) await manager.recreateSandbox(id, options)
    expect(h.ensureCalls.length).toBe(before.ensures)
    expect(h.stopCalls).toHaveLength(0)
    expect(h.syncCalls.length).toBe(before.writes)
    expect(client.healthCalls).toBe(before.health)
    expect(client.closed).toBe(0)
    expect(await manager.getRunningSandboxSpecHash(id)).toBe(oldSpec)
    expect(manager.isSandboxSpecDrifted(id, options)).toBe(true)
    // A later normal ensure, after natural idle exit, applies the desired bytes.
    idle = true
    await manager.ensureSandbox(id, options)
    expect(h.ensureCalls.length).toBe(before.ensures + 1)
    expect(h.ensureCalls.at(-1)!.env.FICUS_BOX_SPEC_HASH).toStartWith('lifecycle:owning-generation:')
    expect(manager.isSandboxSpecDrifted(id, options)).toBe(false)
  })

  test.each(['active', 'unknown', 'pending', 'deployment'] as const)(
    '%s work blocks replacement before the host probe',
    async (kind) => {
      const h = makeHarness()
      let probes = 0
      Object.assign(h.deps, {
        hasActiveDeployment: async () => kind === 'deployment',
        runtimeAdoptionIdle: async () => {
          probes++
          return true
        },
        hasActiveExecution: async () => {
          if (kind === 'unknown') throw new Error('activity unavailable')
          return kind === 'active'
        },
      })
      const manager = new VmSandboxManager(h.deps)
      await manager.ensureSandbox('squad_s1', squadOpts)
      const oldSpec = await manager.getRunningSandboxSpecHash('squad_s1')
      h.setMachineBoxRow({ machineId: 'm1', port: 40001, status: 'ready', reconcilableSpecHash: oldSpec })
      h.setBunVersion('1.4.2')
      if (kind === 'pending') {
        const setup = await h.deps.getSetupState('squad_s1')
        h.setSetupState({ ...setup!, pendingInvocationId: 'remote-outcome-unproven' })
      }
      const before = h.ensureCalls.length
      const outcome = await manager.ensureSandbox('squad_s1', squadOpts).catch((error) => error)
      if (kind === 'pending') expect(startupRetryCode(outcome)).toBe('sandbox_readiness_pending')
      else expect(outcome).toBe('squad_s1')
      expect(h.ensureCalls.length).toBe(before)
      expect(probes).toBe(0)
      expect(await manager.getRunningSandboxSpecHash('squad_s1')).toBe(oldSpec)
    }
  )
})

test('legacy installed executor idle-exits and the next normal ensure adopts the atomically replaced Bun', async () => {
  const { copyFile, mkdir, readlink, rename, rm } = await import('node:fs/promises')
  const { SandboxClient } = await import('../client/http-client')
  const { createHttpBashOperations } = await import('../../../tools/sandbox-tools')
  const { isCommandDrainActive, restartContextForCommandError } = await import('../command-drain')
  const { probeBoxBunAdoption, withIdleBunRuntimeClaim } = await import('../../machines/bun-runtime-adoption')
  const root = mkdtempSync(join(tmpdir(), 'legacy-bun-adoption-'))
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  const stable = join(bin, 'bun')
  const socket = join(root, 'executor.sock')
  const children: Array<ReturnType<typeof Bun.spawn>> = []
  const output: Array<Promise<string>> = []
  const connections: Array<InstanceType<typeof SandboxClient>> = []
  const entry =
    process.env.FICUS_SANDBOX_TEST_SERVER_ENTRY ??
    new URL('../../../../../../packages/sandbox-server/src/server.ts', import.meta.url).pathname
  const legacyEntry = process.env.FICUS_TEST_LEGACY_SERVER_ENTRY ?? entry
  const legacyBun = process.env.FICUS_TEST_LEGACY_BUN ?? process.execPath
  const id = 'agent_installed-runtime-fixture'
  const options = {
    ...agentOpts,
    squadId: '11111111-1111-4111-8111-111111111111',
    lifecycleGeneration: 'preserved-generation',
    // The fixture's active listener models the lifecycle's non-waking ss hint.
    boxLiveness: 'listening' as const,
  }
  const h = makeHarness()
  let current: ReturnType<typeof Bun.spawn>
  let launches = 0
  let healthRequests = 0
  const launch = async (boxHome = home, boxSocket = socket, executable = stable, serverEntry = entry) => {
    const proc = Bun.spawn([executable, serverEntry], {
      env: {
        ...process.env,
        HOME: boxHome,
        FICUS_BOX_HOME: boxHome,
        WORKSPACE_PATH: boxHome,
        EXECUTOR_SOCKET: boxSocket,
        EXECUTOR_SERVICE_CGROUP: '',
        EXECUTOR_AUTH_TOKEN: 'fixture-token',
        EXECUTOR_BIND: '',
        FICUS_BOX_PORT: '',
        EXECUTOR_DOCKER_RUNTIME: '',
        EXECUTOR_IDLE_EXIT_MS: '750',
        FICUS_SANDBOX_ROLE: 'agent',
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
        PATH: `${bin}:${process.env.PATH}`,
      },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    children.push(proc)
    let logs = ''
    const drain = async (stream: ReadableStream<Uint8Array>) => {
      for await (const bytes of stream) logs += new TextDecoder().decode(bytes)
    }
    output.push(
      Promise.all([
        drain(proc.stdout as ReadableStream<Uint8Array>),
        drain(proc.stderr as ReadableStream<Uint8Array>),
      ]).then(() => logs)
    )
    const deadline = Date.now() + 10000
    while (!logs.includes('HTTP server listening on unix:')) {
      if (proc.exitCode !== null || proc.signalCode !== null || Date.now() >= deadline)
        throw new Error(`Owned executor failed to start: ${logs}`)
      await Bun.sleep(10)
    }
    if (boxSocket === socket) launches++
    return proc
  }
  let manager: VmSandboxManager | undefined
  let retiredManager: VmSandboxManager | undefined
  try {
    await mkdir(home)
    await mkdir(bin)
    await copyFile(legacyBun, stable)
    current = await launch(home, socket, stable, legacyEntry)
    const otherHome = join(root, 'other-home')
    const otherSocket = join(root, 'other.sock')
    await mkdir(otherHome)
    const other = await launch(otherHome, otherSocket, process.execPath)
    const otherClient = new SandboxClient('other-fixture', 'fixture-token', {
      fetch: (url, init) => fetch(url, { ...init, unix: otherSocket } as RequestInit & { unix: string }),
    })
    connections.push(otherClient)
    const otherReady = Promise.withResolvers<void>()
    const otherOps = createHttpBashOperations(
      {
        getClientForSandbox: () => otherClient,
        getSandboxStatus: async () => ({ status: 'running' }),
        resolveToolApiUrl: () => 'http://fixture',
      },
      'other-box'
    )
    const otherRunning = otherOps
      .exec('printf ready; while [ ! -f release ]; do sleep .05; done; printf completed > affected', otherHome, {
        onData: (data) => {
          if (data.toString().includes('ready')) otherReady.resolve()
        },
      })
      .catch((error) => error)
    await otherReady.promise
    const legacyExe = await readlink(`/proc/${current.pid}/exe`)
    const previous = Bun.spawnSync([`/proc/${current.pid}/exe`, '--version'])
      .stdout.toString()
      .trim()
    if (process.env.FICUS_TEST_LEGACY_BUN) expect(previous).toBe('1.2.23')
    const fetchExecutor = async (url: string | URL | Request, init?: RequestInit) => {
      if (new URL(typeof url === 'string' ? url : url instanceof URL ? url.href : url.url).pathname === '/healthz')
        healthRequests++
      return fetch(url, { ...init, unix: socket } as RequestInit & { unix: string })
    }
    const unsupported = await fetchExecutor('http://fixture/runtime/restart', {
      method: 'POST',
      headers: { authorization: 'Bearer fixture-token' },
      body: '{}',
    })
    expect(unsupported.status).toBe(404)
    await unsupported.text()
    h.deps.createClient = () => {
      const client = new SandboxClient('fixture', 'fixture-token', { fetch: fetchExecutor })
      connections.push(client)
      // Required asset writes/prunes and agent tools use the actual HTTP
      // executor. Unrelated Devbox/bashrc setup remains a fixture seam.
      const write = client.write.bind(client)
      const bash = client.bash.bind(client)
      const health = client.health.bind(client)
      return Object.assign(client, {
        health: async () => ({ ...(await health()), devboxReady: true }),
        bash: (request: any) =>
          request.cwd === home || request.command.includes(home) ? bash(request) : makeBashStream({ exitCode: 0 }),
        write: (request: Parameters<typeof write>[0]) =>
          request.path.startsWith(`${home}/`) ? write(request) : Promise.resolve({}),
        toolchainReady: async () => {},
        devboxReady: async () => {},
      }) as any
    }
    let sshFiles = [{ relPath: 'ficus_remote_fixture', content: Buffer.from('synthetic-private-key') }]
    let squadEnv = 'SYNTHETIC_ROTATION=before\n'
    const hashes: Record<string, unknown> = {}
    const assets: SyncBoxFilesDeps = {
      box: { machineId: 'm1', syncedHashes: hashes },
      boxHome: () => home,
      readSquadEnv: () => squadEnv,
      readIdentityPem: () => null,
      listSkillFiles: async () => [],
      listMemoryFiles: async () => [],
      materializeSquadRemoteHosts: async () => {},
      listSquadSshFiles: async () => sshFiles,
      recordKnownHostsConflicts: async () => {},
      resolveGitIdentityEnv: async () => ({}),
      stampBoxSyncedHash: async (_machine, _id, name, hash, files) => {
        hashes[name] = { hash, files }
      },
    }
    const readRow = h.deps.getMachineBox!
    h.deps.getMachineBox = async (sandboxId) => {
      const row = await readRow(sandboxId)
      return row ? { ...row, syncedHashes: hashes } : null
    }
    h.deps.boxFilesCurrent = (sandboxId, opts) => realBoxFilesCurrent(sandboxId, opts, assets)
    h.setSyncBoxFiles((client, sandboxId, opts, _box, bashFence, trackSetupWork) =>
      realSyncBoxFiles(client, sandboxId, opts, { ...assets, bashFence, trackSetupWork })
    )
    let desiredMarker: string | null = null
    const ensure = h.deps.ensureBox
    let previousPlacement: Awaited<ReturnType<typeof ensure>>
    let socketClaims = 0
    h.deps.ensureBox = async (input) => {
      const provision = async () => {
        if (current.exitCode !== null || current.signalCode !== null) {
          current = await launch(home, socket, stable, input.adoptIdleRuntime ? entry : legacyEntry)
          const health = await fetchExecutor('http://fixture/healthz')
          expect(health.ok).toBe(true)
          expect(input.expectedBunVersion).toBe(input.adoptIdleRuntime ? '1.4.2' : undefined)
          if (input.adoptIdleRuntime) expect(((await health.json()) as { bunVersion: string }).bunVersion).toBe('1.4.2')
        }
        const placed = await ensure(input)
        placed.box.reconcilableSpecHash = input.adoptIdleRuntime
          ? input.env.FICUS_BOX_SPEC_HASH!
          : input.env.FICUS_BOX_SPEC_HASH!.replace(/:bun:\d+_\d+_\d+$/, ':bun:1_2_23')
        desiredMarker = placed.box.reconcilableSpecHash
        h.setMachineBoxRow({
          machineId: 'm1',
          port: placed.box.port,
          status: 'ready',
          reconcilableSpecHash: desiredMarker,
        })
        previousPlacement = placed
        return placed
      }
      if (!input.adoptIdleRuntime) return provision()
      const claim = await withIdleBunRuntimeClaim(
        previousPlacement.machine,
        previousPlacement.box,
        input.expectedBunVersion!,
        async () => {
          socketClaims++
          expect(readFileSync(join(root, 'socket-state'), 'utf8').trim()).toBe('inactive')
          // Exercise the actual normal-ensure gate, not only the standalone
          // drain helper: a racing agent command gets trusted restart evidence.
          expect(isCommandDrainActive(id)).toBe(true)
          const refused = await createHttpBashOperations(manager!, id)
            .exec('printf forbidden', home, { onData: () => {} })
            .catch((error) => error)
          expect(refused.message).toStartWith('Command not started: Ficus is restarting this box')
          expect(restartContextForCommandError(refused)).toEqual({
            restartId: expect.any(String),
            restartedAt: expect.any(String),
          })
          return provision()
        },
        fixtureRunner
      )
      return claim.adopted ? claim.value : { ...previousPlacement, runtimeAdoptionDeferred: true }
    }
    const executable = (name: string, script: string) =>
      writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
    executable('id', 'echo 1000')
    executable('sudo', '[ "$1" = -n ] && shift; case "$1" in systemctl|bash) exec "$@" ;; *) exit 99 ;; esac')
    executable(
      'systemctl',
      'for unit; do :; done; case "$1" in stop) echo inactive > "$STATE_ROOT/socket-state" ;; start) echo active > "$STATE_ROOT/socket-state" ;; show) echo 0 ;; is-active) case "$unit" in *.socket) cat "$STATE_ROOT/socket-state" ;; *proxy.service) echo inactive ;; *.service) echo "$SERVER_STATE" ;; *) exit 98 ;; esac ;; *) exit 97 ;; esac'
    )
    writeFileSync(join(root, 'socket-state'), 'active\n')
    const fixtureRunner = {
      run: async (_machine: unknown, command: string) => {
        const relocated = command.replaceAll(`/home/${boxUnixUser(id)}`, home).replaceAll('/opt/ficus/bin/bun', stable)
        const proc = Bun.spawn(['bash', '-c', relocated], {
          env: {
            PATH: `${bin}:/usr/bin:/bin`,
            SERVER_STATE: current.exitCode === null && current.signalCode === null ? 'active' : 'inactive',
            STATE_ROOT: root,
            FICUS_HOST_ROOT: root,
          },
          stdout: 'pipe',
          stderr: 'pipe',
        })
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ])
        return { stdout, stderr, exitCode }
      },
    }
    let hostBun = '1.2.23'
    const resolve = h.deps.resolveMachine!
    const readMachine = h.deps.getMachine!
    h.deps.resolveMachine = async (request) => ({ ...(await resolve(request)), capabilities: { bunVersion: hostBun } })
    h.deps.getMachine = async (machineId) => {
      const machine = await readMachine(machineId)
      return machine ? { ...machine, capabilities: { bunVersion: hostBun } } : null
    }
    h.deps.runtimeAdoptionIdle = (machine, box) => probeBoxBunAdoption(machine, box, '1.4.2', fixtureRunner)
    manager = new VmSandboxManager(h.deps)
    await manager.ensureSandbox(id, options)
    const oldSpec = desiredMarker
    if (process.env.FICUS_TEST_LEGACY_BUN) {
      // Required availability proof: an actual old-runtime executor crashes
      // before disk upgrade. A normal request (NO listening hint) repairs it,
      // without strict target Bun, adoption, or a false convergence stamp.
      h.setBunVersion('1.4.2')
      current.kill('SIGKILL')
      await current.exited
      await manager.ensureSandbox(id, { ...options, boxLiveness: undefined })
      expect(launches).toBe(2)
      expect(socketClaims).toBe(0)
      expect(desiredMarker).toBe(oldSpec)
      expect(
        Bun.spawnSync([`/proc/${current.pid}/exe`, '--version'])
          .stdout.toString()
          .trim()
      ).toBe('1.2.23')
      expect((await manager.getClientForSandbox(id)!.health()).healthy).toBe(true)
      expect(other.exitCode).toBeNull()
    }
    const legacyLaunches = launches
    const legacyOutput = children.indexOf(current)
    let ops = createHttpBashOperations(manager, id)
    const ready = Promise.withResolvers<void>()
    const running = ops
      .exec('printf ready; while [ ! -f release ]; do sleep .05; done; printf completed > affected', home, {
        onData: (data) => {
          if (data.toString().includes('ready')) ready.resolve()
        },
      })
      .catch((error) => error)
    await ready.promise
    // Publish new bytes by rename: the old process retains the old executable inode.
    await copyFile(process.execPath, `${stable}.next`)
    await rename(`${stable}.next`, stable)
    expect(await readlink(`/proc/${current.pid}/exe`)).toBe(`${legacyExe} (deleted)`)
    expect(Bun.spawnSync([stable, '--version']).stdout.toString().trim()).toBe('1.4.2')
    h.setBunVersion('1.4.2')
    hostBun = '1.4.2'
    // A deployed/restarted Core starts with no usable state. Keep the original
    // actual HTTP command alive, and prove fresh deferral supplies real tools
    // and the existing callback URL, not just a fake attached-client cache.
    retiredManager = manager
    manager = new VmSandboxManager(h.deps)
    ops = createHttpBashOperations(manager, id)
    expect(manager.hasSandbox(id)).toBe(false)
    const beforeHealth = healthRequests
    for (let i = 0; i < 3; i++) {
      await manager.recreateSandbox(id, options)
      await Bun.sleep(50)
    }
    expect(healthRequests).toBe(beforeHealth)
    expect(desiredMarker).toBe(oldSpec)
    expect(h.stopCalls).toHaveLength(0)
    expect(manager.getClientForSandbox(id)).toBeInstanceOf(SandboxClient)
    expect(await ops.exec('printf "%s" "$FICUS_API_URL" > fresh-manager-client', home, { onData: () => {} })).toEqual({
      exitCode: 0,
    })
    expect(h.ensureCalls[0]!.env.FICUS_API_URL).toBeTruthy()
    expect(readFileSync(join(home, 'fresh-manager-client'), 'utf8')).toBe(h.ensureCalls[0]!.env.FICUS_API_URL)
    expect(healthRequests).toBe(beforeHealth)
    // Revocation and rendered secret rotation must not be postponed with Bun.
    expect(readFileSync(join(home, '.ssh/ficus_remote_fixture'), 'utf8')).toBe('synthetic-private-key')
    sshFiles = []
    squadEnv = 'SYNTHETIC_ROTATION=after\n'
    await manager.ensureSandbox(id, options)
    expect(await Bun.file(join(home, '.ssh/ficus_remote_fixture')).exists()).toBe(false)
    expect(readFileSync(join(home, 'workspace/.ficus/.env'), 'utf8')).toBe(squadEnv)
    expect(current.exitCode).toBeNull()
    expect(launches).toBe(legacyLaunches)
    expect(socketClaims).toBe(0)
    expect(desiredMarker).toBe(oldSpec)
    expect(healthRequests).toBe(beforeHealth)
    writeFileSync(join(home, 'release'), '')
    expect(await running).toEqual({ exitCode: 0 })
    expect(readFileSync(join(home, 'affected'), 'utf8')).toBe('completed')
    // The legacy server, not Core and not the test, performs its normal idle exit.
    const naturalExit = await Promise.race([current.exited, Bun.sleep(8000).then(() => 'timeout')])
    expect(naturalExit).toBe(0)
    expect(await output[legacyOutput]).toContain('exiting')
    expect(other.exitCode).toBeNull()
    // Unknown persisted work remains a blocker even after the process stood down.
    const active = join(home, '.ficus/runtime/bash-invocations/active')
    await mkdir(active, { recursive: true })
    writeFileSync(join(active, 'unknown.json'), '{"state":"quarantined"}')
    await manager.ensureSandbox(id, options)
    expect(launches).toBe(legacyLaunches)
    expect(desiredMarker).toBe(oldSpec)
    await rm(join(active, 'unknown.json'))
    await manager.ensureSandbox(id, options)
    expect(launches).toBe(legacyLaunches + 1)
    expect(socketClaims).toBe(1)
    expect(readFileSync(join(root, 'socket-state'), 'utf8').trim()).toBe('active')
    expect(desiredMarker).toStartWith('lifecycle:preserved-generation:')
    expect(desiredMarker).not.toBe(oldSpec)
    expect(
      Bun.spawnSync([`/proc/${current.pid}/exe`, '--version'])
        .stdout.toString()
        .trim()
    ).toBe('1.4.2')
    expect(await ops.exec('printf resumed > resumed', home, { onData: () => {} })).toEqual({ exitCode: 0 })
    expect(readFileSync(join(home, 'resumed'), 'utf8')).toBe('resumed')
    expect(other.exitCode).toBeNull()
    writeFileSync(join(otherHome, 'release'), '')
    expect(await otherRunning).toEqual({ exitCode: 0 })
    expect(readFileSync(join(otherHome, 'affected'), 'utf8')).toBe('completed')
  } finally {
    // No live hosts/units are touched. Stop every owned server and drain pipes.
    for (const client of connections) client.close()
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
      const exited = await Promise.race([child.exited, Bun.sleep(3000).then(() => null)])
      if (exited === null) {
        child.kill('SIGKILL')
        await child.exited
      }
    }
    await Promise.all(output)
    // Harness cleanup must not issue commands to an already-exited executor.
    if (manager) await manager.cleanup()
    if (retiredManager) await retiredManager.cleanup()
    await rm(root, { recursive: true, force: true })
  }
}, 30000) // Real legacy/current processes, natural idle exit, HTTP Bash and normal manager ensure.

test('routine setup without runtime spec drift does not activate box command drain', async () => {
  const { isCommandDrainActive } = await import('../command-drain')
  const h = makeHarness()
  const ensure = h.deps.ensureBox
  h.deps.ensureBox = async (input) => {
    expect(isCommandDrainActive(input.sandboxId)).toBe(false)
    return ensure(input)
  }
  const manager = new VmSandboxManager(h.deps)
  await manager.ensureSandbox('agent_unchanged', agentOpts)
  const spec = await manager.getRunningSandboxSpecHash('agent_unchanged')
  h.setMachineBoxRow({ machineId: 'm1', port: 40001, status: 'ready', reconcilableSpecHash: spec })
  await manager.ensureSandbox('agent_unchanged', agentOpts)
})

test('runtime recreation rechecks idle proof after acquiring the owning setup lease', async () => {
  const h = makeHarness()
  let idle = true
  let changeDuringLease = false
  h.deps.runtimeAdoptionIdle = async () => idle
  h.deps.withSetupLease = async (_id, action) => {
    if (changeDuringLease) idle = false
    return action()
  }
  const manager = new VmSandboxManager(h.deps)
  await manager.ensureSandbox('agent_lease-race', agentOpts)
  const previous = await manager.getRunningSandboxSpecHash('agent_lease-race')
  h.setMachineBoxRow({ machineId: 'm1', port: 40001, status: 'ready', reconcilableSpecHash: previous })
  changeDuringLease = true
  h.setBunVersion('1.4.2')
  const before = h.ensureCalls.length
  await manager.recreateSandbox('agent_lease-race', agentOpts)
  expect(h.stopCalls).toHaveLength(0)
  expect(h.ensureCalls).toHaveLength(before)
  expect(await manager.getRunningSandboxSpecHash('agent_lease-race')).toBe(previous)
})

test('scoped runtime drain fences generic VM exec admission without affecting another box', async () => {
  const { withBoxCommandDrain, restartContextForCommandError } = await import('../command-drain')
  const h = makeHarness()
  const manager = new VmSandboxManager(h.deps)
  await manager.ensureSandbox('agent_selected', agentOpts)
  await manager.ensureSandbox('agent_other', agentOpts)
  await withBoxCommandDrain(
    'agent_selected',
    async (restart) => {
      const outcome = await manager.exec('agent_selected', ['echo', 'must-not-start']).catch((error) => error)
      expect(outcome).toBeInstanceOf(Error)
      expect(restartContextForCommandError(outcome)).toEqual(restart)
      expect(await manager.exec('agent_other', ['echo', 'allowed'])).toEqual(Buffer.from('ok'))
    },
    0
  )
})

for (const oldStatus of ['unreachable', 'ready']) {
  test(`Bun spec drift preserves replacement/move placement when old machine is ${oldStatus}`, async () => {
    let target = 'old'
    const h = makeHarness({ machineForSandbox: () => target })
    let probes = 0
    h.deps.runtimeAdoptionIdle = async () => {
      probes++
      return false
    }
    h.deps.getMachine = async (id) => ({ id, status: id === 'old' ? oldStatus : 'ready' }) as any
    const manager = new VmSandboxManager(h.deps)
    await manager.ensureSandbox('agent_move', agentOpts)
    const oldSpec = await manager.getRunningSandboxSpecHash('agent_move')
    h.setMachineBoxRow({ machineId: 'old', status: 'ready', port: 40001, reconcilableSpecHash: oldSpec })
    target = 'new'
    h.setBunVersion('1.4.2')
    await manager.ensureSandbox('agent_move', oldStatus === 'ready' ? { ...agentOpts, machineId: 'new' } : agentOpts)
    expect(h.resolveMachineCalls.at(-1)!.explicitMachineId).toBe(oldStatus === 'ready' ? 'new' : null)
    expect(h.ensureCalls).toHaveLength(2)
    expect(h.ensureCalls.at(-1)!.machineId).toBe('new')
    expect(h.ensureCalls.at(-1)!.adoptIdleRuntime).toBe(false)
    expect(probes).toBe(0)
    expect(h.stopCalls).toHaveLength(0)
    await manager.cleanup()
  })
}

for (const phase of ['claimed', 'env-published', 'server-started', 'pending']) {
  test(`normal ensure recovers an abandoned Bun claim after owner SIGKILL at ${phase}`, async () => {
    const { mkdirSync, rmSync } = await import('node:fs')
    const { probeBoxBunAdoption, withIdleBunRuntimeClaim, recoverBoxBunRuntimeClaim } =
      await import('../../machines/bun-runtime-adoption')
    const root = mkdtempSync(join(tmpdir(), 'bun-owner-loss-'))
    try {
      const bin = join(root, 'bin'),
        home = join(root, 'home')
      mkdirSync(bin)
      mkdirSync(home)
      const executable = (name: string, source: string) =>
        writeFileSync(join(bin, name), `#!/bin/sh\n${source}\n`, { mode: 0o755 })
      executable('id', 'echo 1000')
      executable('bun', 'echo 1.4.2')
      executable('sudo', '[ "$1" = -n ] && shift; exec "$@"')
      executable(
        'systemctl',
        'for unit; do :; done; case "$1" in stop) echo inactive > "$STATE_ROOT/socket" ;; start) echo active > "$STATE_ROOT/socket" ;; show) echo 0 ;; is-active) case "$unit" in *.socket) cat "$STATE_ROOT/socket" ;; *proxy.service) echo inactive ;; *) cat "$STATE_ROOT/server" ;; esac ;; *) exit 97 ;; esac'
      )
      writeFileSync(join(root, 'socket'), 'active\n')
      writeFileSync(join(root, 'server'), 'inactive\n')
      const id = 'agent_owner_loss'
      const box = { sandboxId: id, unixUser: boxUnixUser(id), reconcilableSpecHash: 'lifecycle:owner-generation:old' }
      const machine = { id: 'm1' } as any
      const runner = {
        run: async (_machine: unknown, command: string) => {
          const result = Bun.spawnSync(
            [
              'bash',
              '-c',
              command.replaceAll(`/home/${box.unixUser}`, home).replaceAll('/opt/ficus/bin/bun', join(bin, 'bun')),
            ],
            {
              env: { PATH: `${bin}:/usr/bin:/bin`, STATE_ROOT: root, FICUS_HOST_ROOT: root },
            }
          )
          return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
        },
      }
      const child = Bun.spawn(
        [
          process.execPath,
          '--no-install',
          new URL('../../machines/test-fixtures/bun-claim-owner.ts', import.meta.url).pathname,
        ],
        {
          env: {
            ...process.env,
            NODE_ENV: 'test',
            FICUS_BUN_CLAIM_FIXTURE_ROOT: root,
            FICUS_BUN_CLAIM_FIXTURE_BOX: JSON.stringify(box),
            FICUS_BUN_CLAIM_FIXTURE_PHASE: phase,
          },
          stdout: 'pipe',
          stderr: 'pipe',
        }
      )
      const diagnostics = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
      let deadline: ReturnType<typeof setTimeout> | undefined
      try {
        const code = await Promise.race([
          child.exited,
          new Promise<never>((_, reject) => {
            deadline = setTimeout(() => reject(new Error('Owned claimant did not reach SIGKILL boundary')), 3000)
          }),
        ])
        const logs = await diagnostics
        expect(code, logs.join('\n')).toBe(137)
      } finally {
        clearTimeout(deadline)
        if (child.exitCode === null) child.kill('SIGKILL')
        await child.exited
        await diagnostics
      }
      expect(readFileSync(join(root, 'socket'), 'utf8').trim()).toBe('inactive')
      const h = makeHarness()
      let leaseHeld = false
      let restoreCalls = 0
      h.deps.withSetupLease = async (_id, fn) => {
        leaseHeld = true
        try {
          return await fn()
        } finally {
          leaseHeld = false
        }
      }
      Object.assign(h.deps, {
        recoverRuntimeAdoption: async (machine: any, current: any) => {
          expect(leaseHeld).toBe(true)
          restoreCalls++
          return recoverBoxBunRuntimeClaim(machine, current, runner)
        },
      })
      h.deps.runtimeAdoptionIdle = (machine, current) => probeBoxBunAdoption(machine, current, '1.4.2', runner)
      h.setMachineBoxRow({
        machineId: 'm1',
        port: 40001,
        status: phase === 'claimed' ? 'ready' : 'ensuring',
        // This phase is an interrupted Bun operation, not an ordinary failed
        // provision. Real box-manager persists this before physical mutation.
        bunRuntimeAdoptingSpecHash: 'desired-bun-operation',
        reconcilableSpecHash: box.reconcilableSpecHash,
      })
      if (phase === 'pending') {
        const prior = await h.deps.ensureSetupFingerprint!(id, 'previous-fingerprint')
        h.setSetupState({ ...prior, pendingInvocationId: 'unknown-invocation', pendingInvocationKind: 'assets' })
      }
      const ensure = h.deps.ensureBox
      h.deps.ensureBox = async (input) => {
        const claim = await withIdleBunRuntimeClaim(
          machine,
          box,
          '1.4.2',
          async () => {
            const placed = await ensure(input)
            h.setMachineBoxRow({
              machineId: 'm1',
              port: placed.box.port,
              status: 'ready',
              reconcilableSpecHash: input.env.FICUS_BOX_SPEC_HASH,
            })
            return placed
          },
          runner
        )
        if (!claim.adopted) throw new Error('Expected recovered idle claim')
        return claim.value
      }
      h.setBunVersion('1.4.2')
      const manager = new VmSandboxManager(h.deps)
      const options = { ...agentOpts, lifecycleGeneration: 'owner-generation' }
      await Promise.resolve()
      if (phase !== 'claimed')
        h.setMachineBoxRow({
          ...(await h.deps.getMachineBox!(id))!,
          bunRuntimeAdoptingSpecHash: manager.computeSpecHash(options),
        })
      const result = await manager.ensureSandbox(id, options).catch((error) => error)
      if (phase === 'server-started' || phase === 'pending')
        expect(startupRetryCode(result)).toBe('sandbox_readiness_pending')
      else expect(result).toBe(id)
      expect(restoreCalls).toBeGreaterThan(0)
      expect(readFileSync(join(root, 'socket'), 'utf8').trim()).toBe('active')
      if (phase === 'server-started' || phase === 'pending') {
        expect(h.ensureCalls).toHaveLength(0)
        expect(await manager.getRunningSandboxSpecHash(id)).toBe(box.reconcilableSpecHash)
        if (phase === 'pending') {
          expect((await h.deps.getSetupState(id))!.pendingInvocationId).toBe('unknown-invocation')
          h.setSetupState(null) // The fixture now supplies explicit resolution; recovery never clears it.
        }
        writeFileSync(join(root, 'server'), 'inactive\n')
        rmSync(join(home, '.ficus/runtime/bash-invocations/active/unknown.json'), { force: true })
        await manager.ensureSandbox(id, options)
      }
      expect(h.ensureCalls).toHaveLength(1)
      expect(await manager.getRunningSandboxSpecHash(id)).toStartWith('lifecycle:owner-generation:')
      expect(h.stopCalls).toHaveLength(0)
      await manager.cleanup()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
}

test('normal ensure cannot recover a live claim before acquiring the durable setup lease', async () => {
  const { withVmSetupLease } = await import('./setup-state')
  const id = `agent_lease_${crypto.randomUUID()}`
  const h = makeHarness()
  const held = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const waiting = Promise.withResolvers<void>()
  const owner = withVmSetupLease(id, async () => {
    held.resolve()
    await release.promise
  })
  await held.promise
  let recovered = false
  h.deps.recoverRuntimeAdoption = async () => {
    recovered = true
    return true
  }
  h.deps.withSetupLease = (_id, fn) =>
    withVmSetupLease(id, fn, {
      sleep: async () => {
        waiting.resolve()
        await release.promise
      },
    })
  h.deps.runtimeAdoptionIdle = async () => false
  h.setMachineBoxRow({
    machineId: 'm1',
    port: 40001,
    status: 'ready',
    reconcilableSpecHash: 'lifecycle:owner:old',
    bunRuntimeAdoptingSpecHash: 'desired-bun-operation',
  })
  const manager = new VmSandboxManager(h.deps)
  const ensure = manager.ensureSandbox(id, agentOpts)
  try {
    await waiting.promise
    expect(recovered).toBe(false)
  } finally {
    release.resolve()
    await owner
    await ensure
    await manager.cleanup()
  }
  expect(recovered).toBe(true)
})

test('normal adoption propagates the setup-session ownership fence before physical ensure', async () => {
  const h = makeHarness()
  let owned = true
  h.deps.withSetupLease = (_id, fn) =>
    fn(() => {
      if (!owned) throw new Error('setup lease lost')
    })
  h.deps.recoverRuntimeAdoption = async () => {
    owned = false
    return true
  }
  h.setMachineBoxRow({
    machineId: 'm1',
    port: 40001,
    status: 'ready',
    reconcilableSpecHash: 'lifecycle:owner:old',
    bunRuntimeAdoptingSpecHash: 'desired-bun-operation',
  })
  const manager = new VmSandboxManager(h.deps)
  try {
    await expect(manager.ensureSandbox('agent_lease_lost', agentOpts)).rejects.toThrow('setup lease lost')
    expect(h.ensureCalls).toHaveLength(0)
  } finally {
    await manager.cleanup()
  }
})

describe('Bun rollout availability across Core restart and partial provisioning', () => {
  test('fresh-manager active-box deferral provides the normal tools client and retains old spec', async () => {
    const h = makeHarness()
    const id = 'agent_deferred-after-restart'
    const options = { ...agentOpts, lifecycleGeneration: 'existing-owner' }
    h.deps.hasActiveExecution = async () => true
    const manager = new VmSandboxManager(h.deps)
    await Promise.resolve() // constructor's process-stable bundle identity
    const oldSpec = manager.computeSpecHash(options)
    h.setBunVersion('1.4.2')
    h.setMachineBoxRow({ machineId: 'm1', port: 40001, status: 'ready', reconcilableSpecHash: oldSpec })
    const setupBefore = await h.deps.getSetupState(id)
    expect(await manager.ensureSandbox(id, options)).toBe(id)
    expect(manager.getClientForSandbox(id)).not.toBeNull()
    expect((await manager.exec(id, ['echo', 'usable'])).toString()).toBe('ok')
    expect(await manager.execStatus(id, ['true'])).toBe(0)
    expect(manager.hasSandbox(id)).toBe(true)
    expect(manager.isSandboxSpecDrifted(id, options)).toBe(true)
    expect(await manager.getRunningSandboxSpecHash(id)).toBe(oldSpec)
    expect(setupBefore).toBeNull()
    expect((await h.deps.getSetupState(id))!.readiness).toBe('ready')
    expect(h.ensureCalls).toHaveLength(0)
    expect(h.syncCalls).toEqual([id])
    expect([...h.clients.values()].every((client) => client.closed === 0)).toBe(true)
    expect([...h.clients.values()].reduce((total, client) => total + client.healthCalls, 0)).toBe(1)
    await manager.cleanup()
  })

  test.each(['ensuring', 'failed', 'restart_failed'])(
    '%s row retries normal provisioning while execution is active',
    async (status) => {
      const h = makeHarness()
      const id = 'agent_partial-retry'
      h.setMachineBoxRow({ machineId: 'm1', port: 40001, status, reconcilableSpecHash: 'old-spec' })
      const events: string[] = []
      h.deps.recoverRuntimeAdoption = async () => {
        events.push('recovery')
        return true
      }
      h.deps.hasActiveExecution = async () => true
      h.deps.runtimeAdoptionIdle = async () => {
        throw new Error('Partial repair must not wait for Bun adoption')
      }
      const ensure = h.deps.ensureBox
      h.deps.ensureBox = async (input) => {
        events.push('provision')
        return ensure(input)
      }
      const manager = new VmSandboxManager(h.deps)
      expect(await manager.ensureSandbox(id, agentOpts)).toBe(id)
      expect(events).toEqual(['provision'])
      expect(h.ensureCalls).toHaveLength(1)
      expect(h.ensureCalls[0]!.adoptIdleRuntime).toBe(false)
      expect(h.ensureCalls[0]!.expectedBunVersion).toBeUndefined()
      expect(await manager.execStatus(id, ['true'])).toBe(0)
      await manager.cleanup()
    }
  )

  test.each(['new', 'stopped'])(
    '%s box on a not-yet-upgraded host does not require the future Bun version',
    async (status) => {
      const h = makeHarness()
      if (status === 'stopped') h.setMachineBoxRow({ machineId: 'm1', port: 40001, status })
      const manager = new VmSandboxManager(h.deps)
      await manager.ensureSandbox('agent_old-host', agentOpts)
      expect(h.ensureCalls[0]!.expectedBunVersion).toBeUndefined()
      expect(h.ensureCalls[0]!.adoptIdleRuntime).toBe(false)
      await manager.cleanup()
    }
  )
})

describe('Bun-only drift keeps ordinary reconciliation intact', () => {
  for (const drift of ['provision', 'bundle', 'mixed', 'generation', 'role'] as const) {
    test(`${drift} drift uses the established park and re-ensure path without waiting for Bun readiness`, async () => {
      const h = makeHarness()
      let bundleVersion = 'bundle-1'
      h.deps.getBundleVersion = async () => bundleVersion
      h.deps.runtimeAdoptionIdle = async () => {
        throw new Error('Ordinary drift must not depend on disk Bun or natural exit')
      }
      const manager = new VmSandboxManager(h.deps)
      const options = { ...agentOpts, lifecycleGeneration: 'original-generation' }
      const id = 'agent_non-bun-reconcile'
      await manager.ensureSandbox(id, options)
      const previous =
        drift === 'role'
          ? manager.computeSpecHash({ ...options, k8s: { sandboxType: 'squad' } })
          : await manager.getRunningSandboxSpecHash(id)
      h.setMachineBoxRow({ machineId: 'm1', port: 40001, status: 'ready', reconcilableSpecHash: previous })
      if (drift === 'provision' || drift === 'mixed') h.setProvisionVersion('prov-2')
      if (drift === 'bundle') bundleVersion = 'bundle-2'
      if (drift === 'mixed') h.setBunVersion('1.4.2')
      const desired = drift === 'generation' ? { ...options, lifecycleGeneration: 'new-generation' } : options
      await manager.recreateSandbox(id, desired)
      expect(h.stopCalls).toEqual([id])
      expect(h.ensureCalls).toHaveLength(2)
      expect(h.ensureCalls.at(-1)!.adoptIdleRuntime).toBe(false)
      expect(h.ensureCalls.at(-1)!.expectedBunVersion).toBeUndefined()
      expect(manager.isSandboxSpecDrifted(id, desired)).toBe(false)
      await manager.cleanup()
    })
  }

  test('the separate Bun identity does not introduce dots into provisioning-marker specs', async () => {
    const h = makeHarness()
    const manager = new VmSandboxManager(h.deps)
    await manager.ensureSandbox('agent_split-pin', agentOpts)
    const previous = h.ensureCalls[0]!.env.FICUS_BOX_SPEC_HASH!
    h.setBunVersion('1.4.2')
    const desired = manager.computeSpecHash(agentOpts)
    expect(previous).not.toBe(desired)
    expect(desired).not.toContain('.')
    expect(
      classifyProvisioningMarkerDrift(
        computeProvisioningMarker(desired, {}),
        computeProvisioningMarker(desired, {}),
        {}
      )
    ).toBe('none')
    await manager.cleanup()
  })
})

describe('Bun idle admission never cancels work that defeats adoption', () => {
  test('tracked work causes immediate deferral without waiting, cancellation, or remote probing', async () => {
    const { trackCommand } = await import('../command-drain')
    const h = makeHarness()
    let probed = 0
    h.deps.runtimeAdoptionIdle = async () => {
      probed++
      return true
    }
    const manager = new VmSandboxManager(h.deps)
    const id = 'agent_busy-adoption'
    await manager.ensureSandbox(id, agentOpts)
    const previous = await manager.getRunningSandboxSpecHash(id)
    h.setMachineBoxRow({ machineId: 'm1', port: 40001, status: 'ready', reconcilableSpecHash: previous })
    h.setBunVersion('1.4.2')
    const finished = Promise.withResolvers<void>()
    let canceled = 0
    trackCommand({
      sandboxId: id,
      settled: finished.promise,
      cancelForRestart: async () => {
        canceled++
        finished.resolve()
      },
    })
    const ensuring = manager.ensureSandbox(id, agentOpts)
    try {
      await Promise.race([
        ensuring,
        Bun.sleep(100).then(() => {
          throw new Error('Adoption waited for tracked work')
        }),
      ])
      expect(canceled).toBe(0)
      expect(probed).toBe(0)
      expect(h.ensureCalls).toHaveLength(1)
      expect(await manager.getRunningSandboxSpecHash(id)).toBe(previous)
    } finally {
      finished.resolve()
      await ensuring.catch(() => {})
      await manager.cleanup()
    }
  })

  test('final idle proof runs under the box fence and newly admitted commands never execute', async () => {
    const { isCommandDrainActive, restartContextForCommandError } = await import('../command-drain')
    const h = makeHarness()
    const id = 'agent_fenced-proof'
    let proved = false
    let proofs = 0
    h.deps.runtimeAdoptionIdle = async () => {
      if (++proofs === 1) {
        expect(isCommandDrainActive(id)).toBe(false)
        return true
      }
      expect(isCommandDrainActive(id)).toBe(true)
      const refusal = await manager.exec(id, ['echo', 'must-not-run']).catch((error) => error)
      expect(restartContextForCommandError(refusal)).toBeDefined()
      proved = true
      return true
    }
    const manager = new VmSandboxManager(h.deps)
    await manager.ensureSandbox(id, agentOpts)
    const previous = await manager.getRunningSandboxSpecHash(id)
    h.setMachineBoxRow({ machineId: 'm1', port: 40001, status: 'ready', reconcilableSpecHash: previous })
    h.setBunVersion('1.4.2')
    await manager.ensureSandbox(id, agentOpts)
    expect(proved).toBe(true)
    expect(proofs).toBe(2)
    expect(h.ensureCalls.at(-1)!.adoptIdleRuntime).toBe(true)
    expect(h.ensureCalls.at(-1)!.expectedBunVersion).toBe('1.4.2')
    expect(isCommandDrainActive(id)).toBe(false)
    await manager.cleanup()
  })
})

test('ordinary old-host provisioning keeps the observed Bun identity eligible for later adoption', async () => {
  const h = makeHarness()
  h.setBunVersion('1.4.2')
  const ensure = h.deps.ensureBox
  h.deps.ensureBox = async (input) => {
    const placed = await ensure(input)
    placed.box.reconcilableSpecHash = input.env.FICUS_BOX_SPEC_HASH!.replace(':bun:1_4_2', ':bun:1_2_23')
    return placed
  }
  const manager = new VmSandboxManager(h.deps)
  await manager.ensureSandbox('agent_old-runtime-identity', agentOpts)
  expect(manager.isSandboxSpecDrifted('agent_old-runtime-identity', agentOpts)).toBe(true)
  expect(await manager.getRunningSandboxSpecHash('agent_old-runtime-identity')).toEndWith(':bun:1_2_23')
  await manager.cleanup()
})

test.each([false, true])(
  'a persistent version mismatch bounds adoption, not ordinary availability across Core restarts (cleanup failure: %s)',
  async (cleanupFailure) => {
    const h = makeHarness()
    const id = 'agent_terminal-bun-mismatch'
    const options = { ...agentOpts, lifecycleGeneration: 'generation-one' }
    let oldSpec: string | null = null
    let failures = 0
    let recoveryProven = !cleanupFailure
    const recorded: string[] = []
    const ensure = h.deps.ensureBox
    h.deps.ensureBox = async (input) => {
      if (input.adoptIdleRuntime) {
        failures++
        h.setMachineBoxRow({ machineId: 'm1', port: 40001, status: 'ensuring', reconcilableSpecHash: oldSpec })
        const mismatch = new BunRuntimeMismatchError('Bun runtime mismatch: expected 1.4.2, observed unknown')
        if (cleanupFailure) throw new RuntimeClaimCleanupError(mismatch, new Error('Unproven listener restoration'))
        throw mismatch
      }
      return ensure(input)
    }
    h.deps.recordRuntimeAdoptionFailure = async (box, spec) => {
      recorded.push(spec)
      h.setMachineBoxRow({
        machineId: box.machineId,
        port: box.port,
        status: 'ready',
        reconcilableSpecHash: oldSpec,
        bunRuntimeFailureSpecHash: spec,
        bunRuntimeAdoptingSpecHash: cleanupFailure ? spec : null,
      })
      return true
    }
    h.deps.recoverRuntimeAdoption = async () => {
      if (!recoveryProven) return false
      h.setMachineBoxRow({
        machineId: 'm1',
        port: 40001,
        status: 'ready',
        reconcilableSpecHash: oldSpec,
        bunRuntimeFailureSpecHash: recorded.at(-1),
        bunRuntimeAdoptingSpecHash: null,
      })
      return true
    }
    const manager = new VmSandboxManager(h.deps)
    await manager.ensureSandbox(id, options)
    oldSpec = await manager.getRunningSandboxSpecHash(id)
    h.setMachineBoxRow({ machineId: 'm1', port: 40001, status: 'ready', reconcilableSpecHash: oldSpec })
    h.setBunVersion('1.4.2')
    await expect(manager.ensureSandbox(id, options)).rejects.toThrow(
      cleanupFailure ? 'activation restoration is unproven' : 'Bun runtime mismatch'
    )
    expect(recorded).toEqual([manager.computeSpecHash(options)])
    const fresh = new VmSandboxManager(h.deps)
    try {
      if (cleanupFailure) {
        expect(startupRetryCode(await manager.ensureSandbox(id, options).catch((error) => error))).toBe(
          'sandbox_readiness_pending'
        )
        expect(startupRetryCode(await fresh.ensureSandbox(id, options).catch((error) => error))).toBe(
          'sandbox_readiness_pending'
        )
      }
      recoveryProven = true
      expect(await manager.ensureSandbox(id, options)).toBe(id)
      expect(await fresh.ensureSandbox(id, options)).toBe(id)
      expect(await fresh.recreateSandbox(id, options)).toBe(id)
      expect(fresh.getClientForSandbox(id)).not.toBeNull()
      expect((await h.deps.getMachineBox?.(id))?.bunRuntimeFailureSpecHash).toBe(manager.computeSpecHash(options))
      expect(failures).toBe(1)
      expect(h.ensureCalls).toHaveLength(1)
      expect(h.stopCalls).toHaveLength(0)
      expect(await manager.getRunningSandboxSpecHash(id)).toBe(oldSpec)
      // A genuinely changed generation/spec permits the normal repair path.
      await fresh.ensureSandbox(id, { ...options, lifecycleGeneration: 'generation-two' })
      expect(h.ensureCalls).toHaveLength(2)
      expect(h.ensureCalls.at(-1)!.adoptIdleRuntime).toBe(false)
    } finally {
      await manager.cleanup()
      await fresh.cleanup()
    }
  }
)

test('an interrupted Bun-only provision retries under idle proof even while its startup execution is active', async () => {
  const h = makeHarness()
  h.deps.hasActiveExecution = async () => true
  let probes = 0
  h.deps.runtimeAdoptionIdle = async () => {
    probes++
    return true
  }
  const manager = new VmSandboxManager(h.deps)
  await Promise.resolve()
  h.setMachineBoxRow({
    machineId: 'm1',
    port: 40001,
    status: 'ensuring',
    reconcilableSpecHash: 'old-spec',
    bunRuntimeAdoptingSpecHash: manager.computeSpecHash(agentOpts),
  })
  await manager.ensureSandbox('agent_partial-bun', agentOpts)
  expect(probes).toBe(1)
  expect(h.ensureCalls[0]!.adoptIdleRuntime).toBe(true)
  await manager.cleanup()
})

test('ordinary same-host spec ensure keeps its scoped trusted restart fence', async () => {
  const { isCommandDrainActive } = await import('../command-drain')
  const h = makeHarness()
  const ensure = h.deps.ensureBox
  h.deps.ensureBox = async (input) => {
    if (h.ensureCalls.length > 0) expect(isCommandDrainActive(input.sandboxId)).toBe(true)
    return ensure(input)
  }
  const manager = new VmSandboxManager(h.deps)
  const id = 'agent_ordinary-fence'
  await manager.ensureSandbox(id, agentOpts)
  h.setMachineBoxRow({
    machineId: 'm1',
    port: 40001,
    status: 'ready',
    reconcilableSpecHash: await manager.getRunningSandboxSpecHash(id),
  })
  h.setProvisionVersion('prov-2')
  try {
    await manager.ensureSandbox(id, agentOpts)
  } finally {
    await manager.cleanup()
  }
})

test('changed non-Bun desired spec repairs an interrupted Bun operation through the ordinary path', async () => {
  const h = makeHarness()
  h.deps.runtimeAdoptionIdle = async () => {
    throw new Error('Changed non-Bun spec is ordinary repair')
  }
  const manager = new VmSandboxManager(h.deps)
  await Promise.resolve()
  const priorDesired = manager.computeSpecHash(agentOpts)
  h.setMachineBoxRow({
    machineId: 'm1',
    port: 40001,
    status: 'ensuring',
    reconcilableSpecHash: 'previous-running-spec',
    bunRuntimeAdoptingSpecHash: priorDesired,
  })
  h.setProvisionVersion('prov-2')
  try {
    await manager.ensureSandbox('agent_changed-partial-target', agentOpts)
    expect(h.ensureCalls).toHaveLength(1)
    expect(h.ensureCalls[0]!.adoptIdleRuntime).toBe(false)
  } finally {
    await manager.cleanup()
  }
})

test('ownership loss during idle proof does not publish even a deferred fresh-manager connection', async () => {
  const h = makeHarness()
  let owned = true
  h.deps.withSetupLease = (_id, action) =>
    action(() => {
      if (!owned) throw new Error('setup lease lost')
    })
  h.deps.runtimeAdoptionIdle = async () => {
    owned = false
    return false
  }
  const manager = new VmSandboxManager(h.deps)
  await Promise.resolve()
  const previous = manager.computeSpecHash(agentOpts)
  h.setMachineBoxRow({ machineId: 'm1', port: 40001, status: 'ready', reconcilableSpecHash: previous })
  h.setBunVersion('1.4.2')
  try {
    await expect(manager.ensureSandbox('agent_deferral-owner-loss', agentOpts)).rejects.toThrow('setup lease lost')
    expect(manager.hasSandbox('agent_deferral-owner-loss')).toBe(false)
    expect(h.createdEndpoints).toHaveLength(0)
  } finally {
    await manager.cleanup()
  }
})

describe('ordinary reconciliation while Bun adoption is unavailable', () => {
  for (const change of [
    'none',
    'pin-change-only',
    'port',
    'assets',
    'environment',
    'identity',
    'degraded-due',
    'busy',
  ] as const) {
    test(`keeps old-runtime availability and configuration reconciliation: ${change}`, async () => {
      const { isCommandDrainActive } = await import('../command-drain')
      const h = makeHarness()
      h.setBunVersion(change === 'pin-change-only' ? '1.2.23' : '1.4.2')
      const id = 'agent_unconverged_configuration'
      const ordinaryStart = h.deps.ensureBox
      h.deps.ensureBox = async (input) => {
        const placed = await ordinaryStart(input)
        placed.box.reconcilableSpecHash = input.env.FICUS_BOX_SPEC_HASH!.replace(/:bun:\d+_\d+_\d+$/, ':bun:1_2_23')
        return placed
      }
      const first = new VmSandboxManager(h.deps)
      await first.ensureSandbox(id, agentOpts)
      const request = h.ensureCalls[0]!
      const placed = await h.deps.ensureBox(request)
      placed.box.provisionedSpecHash = request.specHash!
      placed.box.reconcilableSpecHash = request.env.FICUS_BOX_SPEC_HASH!.replace(':bun:1_4_2', ':bun:1_2_23')
      placed.machine.status = 'ready'
      placed.machine.capabilities = { bunVersion: change === 'busy' ? '1.4.2' : '1.2.23' }
      h.deps.getMachineBox = async () => placed.box
      h.deps.resolveMachine = async () => placed.machine
      h.deps.getMachine = async () => placed.machine
      h.deps.hasActiveExecution = async () => change === 'busy' || change === 'identity'
      h.deps.runtimeAdoptionIdle = async () => {
        throw new Error('No idle SSH probe is permitted')
      }
      h.deps.recoverRuntimeAdoption = async () => {
        throw new Error('No claim recovery is permitted')
      }
      let leases = 0
      h.deps.withSetupLease = async (_id, action) => {
        leases++
        return action()
      }
      // An identity change leaves the marker alone and makes the git-identity
      // asset stale, so it reconciles like any changed asset (no restart).
      h.deps.boxFilesCurrent = async () => change !== 'assets' && change !== 'identity'
      h.deps.ensureBox = async (input) => {
        expect(input.adoptIdleRuntime).toBe(false)
        expect(input.expectedBunVersion).toBeUndefined()
        expect(isCommandDrainActive(id)).toBe(change === 'environment')
        h.ensureCalls.push(input)
        return placed
      }
      if (change === 'identity')
        h.deps.resolveGitIdentity = async () => ({ gitUserName: 'Rotated Author', gitUserEmail: 'new@example.test' })
      if (change === 'environment')
        h.deps.getSecret = (key) => (key === 'SANDBOX_CALLBACK_SECRET' ? 'rotated-token' : undefined)
      if (change === 'degraded-due') {
        const setup = (await h.deps.getSetupState(id))!
        h.setSetupState({
          ...setup,
          readiness: 'ready_degraded',
          reasons: ['devbox_unavailable'],
          nextAttemptAt: new Date(0),
        })
      }
      if (change === 'port') placed.box.port += 100
      const beforeSync = h.syncCalls.length
      const beforeEnsure = h.ensureCalls.length
      h.setBunVersion('1.4.2')
      const manager = new VmSandboxManager(h.deps)
      try {
        if (change === 'port') {
          placed.box.port -= 100
          await manager.ensureSandbox(id, { ...agentOpts, boxLiveness: 'listening' })
          h.addForwardCalls.length = 0
          placed.box.port += 100
        }
        await manager.ensureSandbox(id, { ...agentOpts, boxLiveness: 'listening' })
        expect(isCommandDrainActive(id)).toBe(false)
        if (change === 'port')
          expect(h.addForwardCalls).toContainEqual({ machineId: 'm1', remotePort: placed.box.port })
        expect(manager.getClientForSandbox(id)).not.toBeNull()
        expect(await manager.getRunningSandboxSpecHash(id)).toEndWith(':bun:1_2_23')
        if (change === 'none' || change === 'busy' || change === 'pin-change-only' || change === 'port') {
          expect(leases).toBe(0)
          expect(h.ensureCalls.length).toBe(beforeEnsure)
          expect(h.syncCalls.length).toBe(beforeSync)
        } else {
          expect(leases).toBe(1)
          expect(h.syncCalls.length).toBe(beforeSync + 1)
          if (change === 'environment') expect(h.ensureCalls.at(-1)!.env.SANDBOX_CALLBACK_SECRET).toBe('rotated-token')
          if (change === 'identity') expect(h.ensureCalls.at(-1)!.specHash).toBe(request.specHash)
          if (change === 'degraded-due') expect((await h.deps.getSetupState(id))!.readiness).toBe('ready')
        }
      } finally {
        await manager.cleanup()
        await first.cleanup()
      }
    })
  }
})

test('production marked-claim recovery restores only the owned listener and clears the real fenced ready row', async () => {
  const api = await import('./manager')
  expect(typeof api.recoverVmBunRuntimeAdoption).toBe('function')
  const queries = await import('../../machines/queries')
  const root = mkdtempSync(join(tmpdir(), 'vm-bun-real-recovery-'))
  let machineId: string | undefined
  try {
    const machine = await queries.insertMachine({
      name: `bun-recovery-${crypto.randomUUID()}`,
      provider: 'ssh',
      sshHost: 'owned-fixture.invalid',
      sshUser: 'fixture',
      sshKeyId: 'owned-no-secret-key',
      sshPublicKey: 'ssh-ed25519 AAAA synthetic-fixture',
      status: 'ready',
    })
    machineId = machine.id
    const id = `agent_${crypto.randomUUID()}`
    const desired = 'lifecycle:original:base:bun:1_4_2'
    const bound = await queries.bindMachineBox({ sandboxId: id, machineId: machine.id, unixUser: boxUnixUser(id) })
    const row = await queries.upsertMachineBox({
      ...bound,
      status: 'ready',
      reconcilableSpecHash: 'lifecycle:original:base',
      bunRuntimeFailureSpecHash: desired,
      bunRuntimeAdoptingSpecHash: desired,
    })
    const bin = join(root, 'bin')
    const locks = join(root, 'run/ficus-box-locks')
    mkdirSync(bin)
    mkdirSync(locks, { recursive: true })
    writeFileSync(join(bin, 'sudo'), '#!/bin/sh\n[ "$1" = -n ] && shift; [ "$1" = -u ] && shift 2; exec "$@"\n', {
      mode: 0o755,
    })
    writeFileSync(
      join(bin, 'systemctl'),
      '#!/bin/sh\n[ "$1" = start ] || exit 99; echo start >> "$STATE_ROOT/events"\n',
      { mode: 0o755 }
    )
    const identity = (spec: string) =>
      createHash('sha256')
        .update(JSON.stringify([machine.id, id, spec]))
        .digest('hex')
    const journal = join(locks, `ficus-box-${row.unixUser}.bun-adoption`)
    writeFileSync(
      journal,
      `${identity('lifecycle:original:base:bun:1_2_23')}\n${identity(desired)}\n${crypto.randomUUID()}\n`
    )
    const runner = {
      run: async (_machine: unknown, command: string) => {
        const result = Bun.spawnSync(['bash', '-c', command], {
          env: { PATH: `${bin}:/usr/bin:/bin`, FICUS_HOST_ROOT: root, STATE_ROOT: root },
        })
        return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
      },
    }
    expect(
      await withVmSetupLease(id, async (assertOwned) => {
        if (!assertOwned) throw new Error('Missing native setup ownership fence')
        return api.recoverVmBunRuntimeAdoption(machine, row, assertOwned, runner)
      })
    ).toBe(true)
    expect(readFileSync(join(root, 'events'), 'utf8')).toBe('start\n')
    expect(await Bun.file(journal).exists()).toBe(false)
    expect(await queries.getMachineBox(id)).toMatchObject({
      status: 'ready',
      reconcilableSpecHash: row.reconcilableSpecHash,
      bunRuntimeAdoptingSpecHash: null,
      bunRuntimeFailureSpecHash: desired,
    })
  } finally {
    try {
      if (machineId) await queries.deleteMachine(machineId)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
})

/** An ordinary old-host start has already stamped current configuration but
 * truthfully records its old runtime. No host SSH is real in this harness. */
async function keptRuntimeFixture(id: string) {
  const h = makeHarness({ bashScript: { exitCode: 0 } })
  const state = {
    healthError: undefined as Error | undefined,
    cancelError: undefined as Error | undefined,
    healthCalls: 0,
    cancellations: [] as string[],
  }
  const create = h.deps.createClient!
  h.deps.createClient = (endpoint, token) => {
    const client = create(endpoint, token) as unknown as FakeClient
    Object.defineProperty(client, 'healthError', {
      get: () => state.healthError,
      set: (value) => {
        state.healthError = value
      },
    })
    const health = client.health.bind(client)
    client.health = async () => {
      state.healthCalls++
      return health()
    }
    ;(client as any).cancelBashInvocation = async (invocationId: string) => {
      state.cancellations.push(invocationId)
      if (state.cancelError) throw state.cancelError
    }
    return client as unknown as ReturnType<NonNullable<typeof h.deps.createClient>>
  }
  const ordinary = h.deps.ensureBox
  let placed!: Awaited<ReturnType<VmSandboxManagerDeps['ensureBox']>>
  h.deps.ensureBox = async (input) => {
    placed = await ordinary(input)
    state.healthError = undefined // successful physical repair restored this fixture's executor
    placed.box.reconcilableSpecHash = input.env.FICUS_BOX_SPEC_HASH!.replace(/:bun:\d+_\d+_\d+$/, ':bun:1_2_23')
    placed.box.provisionedSpecHash = input.specHash!
    placed.machine.status = 'ready'
    placed.machine.capabilities = { bunVersion: '1.2.23' }
    return placed
  }
  const initial = new VmSandboxManager(h.deps)
  await initial.ensureSandbox(id, agentOpts)
  h.deps.addForward = async () => Number(new URL(placed.endpoint).port)
  h.deps.getMachineBox = async () => placed.box
  h.deps.getMachine = async () => placed.machine
  h.deps.resolveMachine = async () => placed.machine
  h.setBunVersion('1.4.2')
  return { h, initial, placed, state, client: [...h.clients.values()][0]! }
}

describe('kept Bun runtime retains ordinary recovery', () => {
  for (const path of ['fast', 'assets'] as const) {
    test(`repairs a dead old-runtime server through ordinary ensure (${path})`, async () => {
      const id = `agent_dead_kept_${path}`
      const { h, initial, client } = await keptRuntimeFixture(id)
      let broken = false
      h.deps.boxFilesCurrent = async () => !broken || path === 'fast'
      const manager = new VmSandboxManager(h.deps)
      await manager.ensureSandbox(id, { ...agentOpts, boxLiveness: 'listening' })
      broken = true
      client.healthError = new Error('owned fixture: executor connection refused')
      const before = h.ensureCalls.length
      try {
        expect(await manager.ensureSandbox(id, agentOpts)).toBe(id)
        expect(h.ensureCalls).toHaveLength(before + 1)
        expect(h.ensureCalls.at(-1)!.adoptIdleRuntime).toBe(false)
        expect(h.ensureCalls.at(-1)!.expectedBunVersion).toBeUndefined()
        expect(await manager.getRunningSandboxSpecHash(id)).toEndWith(':bun:1_2_23')
        expect((await manager.getClientForSandbox(id)!.health()).healthy).toBe(true)
      } finally {
        await manager.cleanup()
        await initial.cleanup()
      }
    })
  }

  test('a keep-warm check of a listening box is not logged like a start', async () => {
    const id = 'agent_kept_quiet'
    const { h, initial } = await keptRuntimeFixture(id)
    const manager = new VmSandboxManager(h.deps)
    const { log } = console
    const level = process.env.LOG_LEVEL
    const lines: string[] = []
    console.log = (...args: unknown[]) => void lines.push(args.map(String).join(' '))
    process.env.LOG_LEVEL = 'info'
    const reported = () => lines.filter((line) => line.includes(`Box ready: ${id}`)).length
    try {
      await manager.ensureSandbox(id, { ...agentOpts, boxLiveness: 'listening' })
      expect(reported()).toBe(0)
      await manager.ensureSandbox(id, agentOpts)
      expect(reported()).toBe(1)
      expect(h.ensureCalls).toHaveLength(1)
    } finally {
      console.log = log
      if (level === undefined) delete process.env.LOG_LEVEL
      else process.env.LOG_LEVEL = level
      await manager.cleanup()
      await initial.cleanup()
    }
  })

  test('checks the master and repairs a lost tunnel even with a cached old-runtime client', async () => {
    const id = 'agent_kept_lost_tunnel'
    const { h, initial, client } = await keptRuntimeFixture(id)
    let repaired = 0
    h.deps.ensureMaster = async () => {
      repaired++
      client.healthError = undefined
    }
    const manager = new VmSandboxManager(h.deps)
    await manager.ensureSandbox(id, { ...agentOpts, boxLiveness: 'listening' })
    repaired = 0
    client.healthError = new Error('owned fixture: lost forward')
    try {
      expect(await manager.ensureSandbox(id, agentOpts)).toBe(id)
      expect(repaired).toBeGreaterThan(0)
      expect(client.healthCalls).toBeGreaterThan(0)
      expect(h.ensureCalls).toHaveLength(1)
    } finally {
      await manager.cleanup()
      await initial.cleanup()
    }
  })

  for (const pending of [true, false]) {
    test(`recovers owned ${pending ? 'pending invocation after Core loss' : 'ambiguous due setup'} without restarting the retained server`, async () => {
      const id = `agent_kept_setup_${pending}`
      const { h, initial, client, state } = await keptRuntimeFixture(id)
      const setup = (await h.deps.getSetupState(id))!
      h.setSetupState({
        ...setup,
        readiness: pending ? 'reconciling' : 'ready_degraded',
        pendingInvocationId: pending ? 'owned-setup-invocation' : null,
        pendingInvocationKind: pending ? 'assets' : null,
        reasons: ['command_outcome_ambiguous'],
        nextAttemptAt: new Date(0),
        lastAttemptAt: new Date(0),
      })
      const cancellations = state.cancellations
      const manager = new VmSandboxManager(h.deps)
      try {
        expect(await manager.ensureSandbox(id, { ...agentOpts, boxLiveness: 'listening' })).toBe(id)
        expect(cancellations).toEqual(pending ? ['owned-setup-invocation'] : [])
        expect(await h.deps.getSetupState(id)).toMatchObject({
          readiness: 'ready',
          pendingInvocationId: null,
          reasons: [],
        })
        expect(h.ensureCalls).toHaveLength(1)
        expect(h.stopCalls).toHaveLength(0)
        expect(manager.getClientForSandbox(id)).not.toBeNull()
        expect(client.closed).toBe(0)
      } finally {
        await manager.cleanup()
        await initial.cleanup()
      }
    })
  }
})

for (const branch of ['tracked-race', 'second-proof', 'lower-deferred'] as const) {
  test(`releases the Bun fence before deferred asset/setup reconciliation (${branch})`, async () => {
    const { isCommandDrainActive, trackCommand } = await import('../command-drain')
    const id = `agent_deferred_fence_${branch}`
    const { h, initial, placed } = await keptRuntimeFixture(id)
    placed.machine.capabilities = { bunVersion: '1.4.2' }
    h.deps.boxFilesCurrent = async () => false
    const work = Promise.withResolvers<void>()
    let proofs = 0
    h.deps.runtimeAdoptionIdle = async () => {
      proofs++
      return branch !== 'second-proof' || proofs === 1
    }
    if (branch === 'tracked-race')
      h.deps.withSetupLease = async (_id, operation) => {
        trackCommand({
          sandboxId: id,
          settled: work.promise,
          cancelForRestart: async () => {
            throw new Error('Must not cancel user work')
          },
        })
        return operation()
      }
    h.deps.ensureBox = async (input) => {
      expect(input.adoptIdleRuntime).toBe(true)
      return { ...placed, runtimeAdoptionDeferred: true }
    }
    let synced = 0
    h.setSyncBoxFiles(async () => {
      synced++
      expect(isCommandDrainActive(id)).toBe(false)
      expect(await manager.execStatus(id, ['true'])).toBe(0)
    })
    const manager = new VmSandboxManager(h.deps)
    try {
      expect(await manager.ensureSandbox(id, { ...agentOpts, boxLiveness: 'listening' })).toBe(id)
      expect(synced).toBe(1)
      expect(isCommandDrainActive(id)).toBe(false)
    } finally {
      work.resolve()
      await manager.cleanup()
      await initial.cleanup()
    }
  })
}

test('host adoption contention defers outside the command fence without provisioning or blocking ordinary setup', async () => {
  const { isCommandDrainActive } = await import('../command-drain')
  const id = 'agent_host_bun_contention'
  const { h, initial, placed } = await keptRuntimeFixture(id)
  placed.machine.capabilities = { bunVersion: '1.4.2' }
  let permits = 0
  Object.assign(h.deps, {
    withHostBunAdoption: async () => {
      permits++
      return { acquired: false }
    },
  })
  let syncs = 0
  h.setSyncBoxFiles(async () => {
    expect(isCommandDrainActive(id)).toBe(false)
    syncs++
  })
  const manager = new VmSandboxManager(h.deps)
  try {
    expect(await manager.ensureSandbox(id, { ...agentOpts, boxLiveness: 'listening' })).toBe(id)
    expect(h.ensureCalls).toHaveLength(1)
    expect(permits).toBe(1)
    expect(syncs).toBe(1)
  } finally {
    await manager.cleanup()
    await initial.cleanup()
  }
})

test('failed owned setup cancellation stays pending but the next ensure can recover without disturbing user work', async () => {
  const { trackCommand } = await import('../command-drain')
  const id = 'agent_kept_setup_retry'
  const { h, initial, state } = await keptRuntimeFixture(id)
  const prior = (await h.deps.getSetupState(id))!
  h.setSetupState({
    ...prior,
    readiness: 'reconciling',
    pendingInvocationId: 'owned-assets-id',
    pendingInvocationKind: 'assets',
  })
  state.cancelError = new Error('Synthetic unproven cancellation')
  const user = Promise.withResolvers<void>()
  let userCancellations = 0
  trackCommand({
    sandboxId: id,
    settled: user.promise,
    cancelForRestart: async () => {
      userCancellations++
    },
  })
  const manager = new VmSandboxManager(h.deps)
  try {
    expect(
      startupRetryCode(
        await manager.ensureSandbox(id, { ...agentOpts, boxLiveness: 'listening' }).catch((error) => error)
      )
    ).toBe('sandbox_readiness_pending')
    expect((await h.deps.getSetupState(id))!.pendingInvocationId).toBe('owned-assets-id')
    state.cancelError = undefined
    expect(await manager.ensureSandbox(id, { ...agentOpts, boxLiveness: 'listening' })).toBe(id)
    expect(await h.deps.getSetupState(id)).toMatchObject({ readiness: 'ready', pendingInvocationId: null })
    expect(state.cancellations.every((invocation) => invocation === 'owned-assets-id')).toBe(true)
    expect(userCancellations).toBe(0)
    expect(h.stopCalls).toHaveLength(0)
    expect(h.ensureCalls).toHaveLength(1)
  } finally {
    user.resolve()
    await manager.cleanup()
    await initial.cleanup()
  }
})

test('setup failure after ordinary kept-runtime health repair retains the zero-budget post-provision classification', async () => {
  const id = 'agent_kept_repair_setup_failure'
  const { h, initial, state } = await keptRuntimeFixture(id)
  const manager = new VmSandboxManager(h.deps)
  try {
    await manager.ensureSandbox(id, { ...agentOpts, boxLiveness: 'listening' })
    state.healthError = new Error('Synthetic dead executor')
    h.setSyncBoxFiles(async () => {
      throw new Error('Synthetic required-asset failure')
    })
    const error = await manager.ensureSandbox(id, agentOpts).catch((error) => error)
    expect(error.name).toBe('VmPostProvisionSetupError')
    expect(h.ensureCalls).toHaveLength(2)
    h.setSyncBoxFiles(async () => {})
    expect(await manager.ensureSandbox(id, agentOpts)).toBe(id)
    expect(h.ensureCalls).toHaveLength(2)
  } finally {
    await manager.cleanup()
    await initial.cleanup()
  }
})
