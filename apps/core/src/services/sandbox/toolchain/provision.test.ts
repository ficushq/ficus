import { describe, expect, it } from 'bun:test'
import type { ISandboxManager, ManagedToolchainRequest, SandboxOptions } from '../types'
import { fingerprintToolchain } from './config'
import {
  createToolchainProvisioner,
  ensureSandboxToolchain,
  ToolchainAdapterError,
  ToolchainProvisioningError,
  type ToolchainProvisionDeps,
} from './provision'
import type { ToolchainReconcileSnapshot } from './state'

const opts: SandboxOptions = { workspacePath: '/workspace' }
const squadId = '11111111-1111-4111-8111-111111111111'
const config = { packages: ['python3@latest'], setupScript: 'echo ready' }

function harness(initial: ToolchainReconcileSnapshot) {
  let snapshot = initial
  const calls: string[] = []
  const manager = {
    reconcileToolchain: async (_id, _opts, request) => {
      calls.push(`runtime:${request.config?.packages.join(',') ?? 'clear'}`)
      if (request.config) await request.reportStage('installing')
      return request.config ? ('applied' as const) : ('cleared' as const)
    },
  } as ISandboxManager
  const deps: ToolchainProvisionDeps = {
    readSnapshot: async () => {
      calls.push('snapshot')
      return snapshot
    },
    markDesired: async () => void calls.push('desired'),
    markActivationRequired: async () => void calls.push('activation'),
    markStage: async ({ status }) => void calls.push(`stage:${status}`),
    markReady: async () => void calls.push('ready'),
    markFailed: async ({ errorCode }) => void calls.push(`failed:${errorCode}`),
    clearState: async () => void calls.push('clear'),
    withLease: async (_sandboxId, reconcile) => {
      calls.push('lease')
      return reconcile()
    },
    readLockPin: async () => null,
    storeLockPin: async () => {},
    verifyLock: async () => ({ ok: false, reason: 'not verified in this test' }),
  }
  return { manager, deps, calls, setSnapshot: (next: ToolchainReconcileSnapshot) => (snapshot = next) }
}

const REV = 'c7def046b9a883d46974757852106483d741586f'
function devboxLock(rev = REV): string {
  return JSON.stringify({
    lockfile_version: '1',
    packages: { 'python3@latest': { resolved: `github:NixOS/nixpkgs/${rev}#python3`, source: 'devbox-search' } },
  })
}

describe('sandbox toolchain provisioning orchestration', () => {
  it('uses the true no-declaration fast path without a lease or runtime mutation', async () => {
    const { manager, deps, calls } = harness({ config: undefined, provision: undefined, activation: undefined })
    await ensureSandboxToolchain(manager, 'squad_clean', opts, squadId, deps)
    expect(calls).toEqual(['snapshot'])
  })

  it('re-reads managed evidence under the lease before clearing it', async () => {
    const { manager, deps, calls } = harness({
      config: undefined,
      provision: undefined,
      activation: { sandboxId: 'squad_one', squadId, updatedAt: new Date() },
    })
    await ensureSandboxToolchain(manager, 'squad_one', opts, squadId, deps)
    expect(calls).toEqual(['snapshot', 'lease', 'snapshot', 'runtime:clear', 'clear'])
  })

  it('reconciles declaration changes committed before the locked re-read', async () => {
    const h = harness({
      config: undefined,
      provision: undefined,
      activation: { sandboxId: 'squad_one', squadId, updatedAt: new Date() },
    })
    h.deps.withLease = async (_sandboxId, reconcile) => {
      h.setSnapshot({ config, provision: undefined, activation: undefined })
      return reconcile()
    }
    await ensureSandboxToolchain(h.manager, 'squad_one', opts, squadId, h.deps)
    expect(h.calls).toContain('runtime:python3@latest')
    expect(h.calls).not.toContain('runtime:clear')
  })

  it('persists activation evidence immediately before configured runtime work', async () => {
    const { manager, deps, calls } = harness({ config, provision: undefined, activation: undefined })
    await ensureSandboxToolchain(manager, 'squad_one', opts, squadId, deps)
    expect(calls).toEqual([
      'snapshot',
      'lease',
      'snapshot',
      'desired',
      'activation',
      'runtime:python3@latest',
      'stage:installing',
      'ready',
    ])
  })

  it('retains evidence when runtime clear fails', async () => {
    const { deps, calls } = harness({
      config: undefined,
      provision: undefined,
      activation: { sandboxId: 'squad_one', squadId, updatedAt: new Date() },
    })
    const manager = {
      reconcileToolchain: async () => {
        calls.push('runtime:clear')
        throw new Error('clear failed')
      },
    } as unknown as ISandboxManager
    await expect(ensureSandboxToolchain(manager, 'squad_one', opts, squadId, deps)).rejects.toBeInstanceOf(
      ToolchainProvisioningError
    )
    expect(calls).not.toContain('clear')
  })

  it('queues a declaration removal behind an apply instead of swallowing its wake-up', async () => {
    const calls: string[] = []
    let current: ToolchainReconcileSnapshot = { config, provision: undefined, activation: undefined }
    let releaseApply!: () => void
    let activeRuntimeCalls = 0
    let maxRuntimeConcurrency = 0
    const blocked = new Promise<void>((resolve) => (releaseApply = resolve))
    const manager = {
      reconcileToolchain: async (_id: string, _opts: SandboxOptions, request: any) => {
        activeRuntimeCalls++
        maxRuntimeConcurrency = Math.max(maxRuntimeConcurrency, activeRuntimeCalls)
        calls.push(request.config ? 'runtime:apply' : 'runtime:clear')
        try {
          if (request.config) await blocked
          return request.config ? 'applied' : 'cleared'
        } finally {
          activeRuntimeCalls--
        }
      },
    } as ISandboxManager
    const deps: ToolchainProvisionDeps = {
      readSnapshot: async () => current,
      withLease: async (_id, reconcile) => reconcile(),
      markDesired: async () => {},
      markActivationRequired: async () => {
        current = {
          ...current,
          activation: { sandboxId: 'squad_race', squadId, updatedAt: new Date() },
        }
      },
      markStage: async () => {},
      markReady: async () => {},
      markFailed: async () => {},
      clearState: async () => {
        current = { config: undefined, provision: undefined, activation: undefined }
      },
      readLockPin: async () => null,
      storeLockPin: async () => {},
      verifyLock: async () => ({ ok: false, reason: 'not verified in this test' }),
    }
    const provision = createToolchainProvisioner()
    const applying = provision(manager, 'squad_race', opts, squadId, deps)
    while (!calls.includes('runtime:apply')) await Bun.sleep(1)
    current = { ...current, config: undefined }
    const clearing = provision(manager, 'squad_race', opts, squadId, deps)
    releaseApply()
    await Promise.all([applying, clearing])
    expect(calls).toEqual(['runtime:apply', 'runtime:clear'])
    expect(maxRuntimeConcurrency).toBe(1)
    expect(current).toEqual({ config: undefined, provision: undefined, activation: undefined })
  })

  describe('pinned devbox.lock', () => {
    // A runtime stub that loads the pin and then reports what it resolved.
    function pinHarness(stored: string | null, resolved: { lock: string; unrealizable: boolean } | undefined) {
      const h = harness({ config, provision: undefined, activation: undefined })
      const reads: Array<[string, string]> = []
      const stores: Array<{ fingerprint: string; lock: string; replacing?: string }> = []
      const verified: string[] = []
      let loaded: string | undefined
      h.deps.readLockPin = async (squad, fingerprint) => {
        reads.push([squad, fingerprint])
        return stored
      }
      h.deps.storeLockPin = async (_squad, fingerprint, lock, replacing) =>
        void stores.push({ fingerprint, lock, replacing })
      // Stands in for upstream verification: Core stores what it built, never the captured bytes.
      h.deps.verifyLock = async (captured) => {
        verified.push(captured)
        return captured.includes('attacker')
          ? { ok: false, reason: 'not upstream' }
          : { ok: true, lock: `verified:${captured}` }
      }
      const manager = {
        reconcileToolchain: async (_id: string, _opts: SandboxOptions, request: ManagedToolchainRequest) => {
          loaded = await request.loadPinnedLock?.()
          if (resolved) await request.recordResolvedLock?.(resolved.lock, { unrealizable: resolved.unrealizable })
          return 'applied' as const
        },
      } as ISandboxManager
      return { ...h, manager, reads, stores, verified, loaded: () => loaded }
    }

    it('hands the runtime the squad pin for the current fingerprint', async () => {
      const h = pinHarness(devboxLock(), undefined)
      await ensureSandboxToolchain(h.manager, 'squad_one', opts, squadId, h.deps)
      expect(h.reads).toEqual([[squadId, fingerprintToolchain(config)]])
      expect(h.loaded()).toBe(devboxLock())
      expect(h.stores).toEqual([])
    })

    it('stores the verified pin Core built from the first fresh resolution', async () => {
      const h = pinHarness(null, { lock: devboxLock(), unrealizable: false })
      await ensureSandboxToolchain(h.manager, 'squad_one', opts, squadId, h.deps)
      expect(h.loaded()).toBeUndefined()
      expect(h.verified).toEqual([devboxLock()])
      expect(h.stores).toEqual([
        { fingerprint: fingerprintToolchain(config), lock: `verified:${devboxLock()}`, replacing: undefined },
      ])
    })

    it('treats a corrupt pin as missing and lets a verified resolution replace it', async () => {
      const h = pinHarness('{not json', { lock: devboxLock(), unrealizable: false })
      await ensureSandboxToolchain(h.manager, 'squad_one', opts, squadId, h.deps)
      expect(h.loaded()).toBeUndefined()
      expect(h.stores).toEqual([
        { fingerprint: fingerprintToolchain(config), lock: `verified:${devboxLock()}`, replacing: '{not json' },
      ])
    })

    it('does not reuse a stored pin with a content-hashed package entry', async () => {
      const hashed = devboxLock().replace('#python3', '?narHash=sha256-AAAA#python3')
      const h = pinHarness(hashed, undefined)
      await ensureSandboxToolchain(h.manager, 'squad_one', opts, squadId, h.deps)
      expect(h.loaded()).toBeUndefined()
    })

    // A box can make its own pinned install fail; that must not let it move the pin.
    it('never replaces a pin because a pinned install failed', async () => {
      const fresh = devboxLock('346dd96ad74dc4457a9db9de4f4f57dab2e5731d')
      const h = pinHarness(devboxLock(), { lock: fresh, unrealizable: true })
      await ensureSandboxToolchain(h.manager, 'squad_one', opts, squadId, h.deps)
      expect(h.verified).toEqual([])
      expect(h.stores).toEqual([])
      expect(h.calls).toContain('ready')
    })

    it('never stores a resolved lock that fails verification', async () => {
      const poisoned = devboxLock().replace('NixOS/nixpkgs', 'attacker/nixpkgs')
      const h = pinHarness(null, { lock: poisoned, unrealizable: false })
      await ensureSandboxToolchain(h.manager, 'squad_one', opts, squadId, h.deps)
      expect(h.stores).toEqual([])
      expect(h.calls).toContain('ready')
    })

    it('resolves afresh when the pin cannot be read', async () => {
      const h = pinHarness(null, undefined)
      h.deps.readLockPin = async () => Promise.reject(new Error('db down'))
      await ensureSandboxToolchain(h.manager, 'squad_one', opts, squadId, h.deps)
      expect(h.loaded()).toBeUndefined()
      expect(h.calls).toContain('ready')
    })
  })

  it('fails safely when a configured runtime has no adapter', async () => {
    const { deps, calls } = harness({ config, provision: undefined, activation: undefined })
    await expect(
      ensureSandboxToolchain({} as ISandboxManager, 'squad_one', opts, squadId, deps)
    ).rejects.toBeInstanceOf(ToolchainProvisioningError)
    expect(calls).toContain('failed:devbox_unavailable')
  })
})

describe('settling the toolchain without blocking the sandbox', () => {
  function gated() {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    return { gate, release }
  }

  /**
   * A runtime whose install (or applied-path check) waits on a gate the test
   * controls. `previous` is whether the box still serves an activated toolchain.
   */
  function slowRuntime(
    calls: string[],
    gate: Promise<void>,
    behaviour: 'install' | 'unchanged' | 'fail' = 'install',
    previous = true
  ) {
    return {
      isManagedToolchainActive: async () => previous,
      reconcileToolchain: async (_id: string, _opts: SandboxOptions, request: ManagedToolchainRequest) => {
        calls.push('runtime')
        if (behaviour === 'unchanged') {
          await gate
          return 'unchanged' as const
        }
        await request.reportStage('installing')
        await gate
        if (behaviour === 'fail') throw new ToolchainAdapterError('setup_failed', 1)
        return 'applied' as const
      },
    } as unknown as ISandboxManager
  }

  async function tracked<T>(promise: Promise<T>) {
    const state = { done: false, value: undefined as T | undefined, error: undefined as unknown }
    const settled = promise.then(
      (value) => {
        state.done = true
        state.value = value
      },
      (error: unknown) => {
        state.done = true
        state.error = error
      }
    )
    return { state, settled }
  }

  it('returns as soon as a slow install starts when the box keeps its previous toolchain', async () => {
    const h = harness({ config, provision: undefined, activation: undefined })
    const { gate, release } = gated()
    const provisioner = createToolchainProvisioner()
    const outcome = await provisioner.settle(slowRuntime(h.calls, gate), 'squad_slow', opts, squadId, {
      deps: h.deps,
      waitMs: 60_000,
    })
    expect(outcome).toBe('installing')
    expect(provisioner.isInstalling('squad_slow')).toBe(true)
    expect(h.calls).not.toContain('ready')

    release()
    await provisioner(slowRuntime(h.calls, gate), 'squad_slow', opts, squadId, h.deps)
    expect(h.calls).toContain('ready')
    expect(provisioner.isInstalling('squad_slow')).toBe(false)
  })

  it('waits for a slow install on a fresh box with declared packages and nothing to fall back to', async () => {
    const h = harness({ config, provision: undefined, activation: undefined })
    const { gate, release } = gated()
    const provisioner = createToolchainProvisioner()
    const settling = await tracked(
      provisioner.settle(slowRuntime(h.calls, gate, 'install', false), 'squad_fresh', opts, squadId, {
        deps: h.deps,
        waitMs: 60_000,
      })
    )
    while (!h.calls.includes('stage:installing')) await Bun.sleep(1)
    await Bun.sleep(20)
    expect(settling.state.done).toBe(false)

    release()
    await settling.settled
    expect(settling.state.value).toBe('settled')
    expect(h.calls).toContain('ready')
  })

  it('fails the ensure like before when a fresh box cannot install its toolchain', async () => {
    const h = harness({ config, provision: undefined, activation: undefined })
    const { gate, release } = gated()
    release()
    const provisioner = createToolchainProvisioner()
    await expect(
      provisioner.settle(slowRuntime(h.calls, gate, 'fail', false), 'squad_fresh_fail', opts, squadId, {
        deps: h.deps,
        waitMs: 60_000,
      })
    ).rejects.toBeInstanceOf(ToolchainProvisioningError)
    expect(h.calls).toContain('failed:setup_failed')

    // A runtime that cannot say whether it has a previous toolchain counts as having none.
    const noAdapter = harness({ config, provision: undefined, activation: undefined })
    await expect(
      provisioner.settle({} as ISandboxManager, 'squad_no_adapter', opts, squadId, { deps: noAdapter.deps })
    ).rejects.toBeInstanceOf(ToolchainProvisioningError)
    expect(noAdapter.calls).toContain('failed:devbox_unavailable')
  })

  it('waits for an already-applied toolchain so the first command has it', async () => {
    const h = harness({ config, provision: undefined, activation: undefined })
    const { gate, release } = gated()
    const provisioner = createToolchainProvisioner()
    const settling = await tracked(
      provisioner.settle(slowRuntime(h.calls, gate, 'unchanged'), 'squad_unchanged', opts, squadId, {
        deps: h.deps,
        waitMs: 60_000,
      })
    )
    while (!h.calls.includes('runtime')) await Bun.sleep(1)
    await Bun.sleep(10)
    expect(settling.state.done).toBe(false)
    release()
    await settling.settled
    expect(settling.state.value).toBe('settled')
  })

  it('reports a background install failure without throwing when the box keeps its previous toolchain', async () => {
    const h = harness({ config, provision: undefined, activation: undefined })
    const notices: unknown[] = []
    h.deps.notifyFailure = async (input) => void notices.push(input)
    const { gate, release } = gated()
    const provisioner = createToolchainProvisioner()
    expect(
      await provisioner.settle(slowRuntime(h.calls, gate, 'fail'), 'squad_fail', opts, squadId, {
        deps: h.deps,
        waitMs: 60_000,
      })
    ).toBe('installing')
    release()
    while (!h.calls.includes('failed:setup_failed')) await Bun.sleep(1)
    while (notices.length === 0) await Bun.sleep(1)
    expect(h.calls).not.toContain('ready')
    expect(notices).toEqual([expect.objectContaining({ sandboxId: 'squad_fail', squadId, errorCode: 'setup_failed' })])

    // A failure on the already-applied path also leaves the box on its previous toolchain.
    const quick = harness({ config, provision: undefined, activation: undefined })
    const failingCheck = {
      isManagedToolchainActive: async () => true,
      reconcileToolchain: async () => {
        throw new ToolchainAdapterError('readiness_failed', 1)
      },
    } as unknown as ISandboxManager
    expect(await provisioner.settle(failingCheck, 'squad_quick', opts, squadId, { deps: quick.deps })).toBe('failed')
  })

  it('never lets a failing notice mask the install failure', async () => {
    const h = harness({ config, provision: undefined, activation: undefined })
    h.deps.notifyFailure = async () => {
      throw new Error('inbox unavailable')
    }
    const failing = {
      reconcileToolchain: async () => {
        throw new ToolchainAdapterError('install_failed', 1)
      },
    } as unknown as ISandboxManager
    await expect(ensureSandboxToolchain(failing, 'squad_notice', opts, squadId, h.deps)).rejects.toMatchObject({
      code: 'install_failed',
    })
    expect(h.calls).toContain('failed:install_failed')
  })

  it('lets every other ensure through while an attach-triggered install is running, without stacking reconciles', async () => {
    const h = harness({ config, provision: undefined, activation: undefined })
    const { gate, release } = gated()
    const provisioner = createToolchainProvisioner()
    const runtime = slowRuntime(h.calls, gate)
    // The integration projection awaits the full reconcile.
    const projection = provisioner(runtime, 'squad_busy', opts, squadId, h.deps)
    while (!provisioner.isInstalling('squad_busy')) await Bun.sleep(1)

    // Agent turns starting meanwhile return immediately.
    const outcomes = await Promise.all(
      [1, 2, 3].map(() => provisioner.settle(runtime, 'squad_busy', opts, squadId, { deps: h.deps, waitMs: 60_000 }))
    )
    expect(outcomes).toEqual(['installing', 'installing', 'installing'])

    release()
    await projection
    // One follow-up reconcile is shared by all three ensures.
    while (h.calls.filter((call) => call === 'ready').length < 2) await Bun.sleep(1)
    await Bun.sleep(20)
    expect(h.calls.filter((call) => call === 'runtime').length).toBe(2)
    expect(provisioner.isInstalling('squad_busy')).toBe(false)
  })

  it('stops waiting when another process holds the provisioning lease for an install', async () => {
    const h = harness({
      config,
      provision: {
        sandboxId: 'squad_peer',
        squadId,
        desiredFingerprint: fingerprintToolchain(config),
        status: 'installing',
        updatedAt: new Date(),
      },
      activation: undefined,
    })
    const { gate, release } = gated()
    h.deps.withLease = async (_id, reconcile) => {
      await gate
      return reconcile()
    }
    const provisioner = createToolchainProvisioner()
    const started = Date.now()
    expect(
      await provisioner.settle(slowRuntime(h.calls, Promise.resolve()), 'squad_peer', opts, squadId, {
        deps: h.deps,
        waitMs: 60_000,
      })
    ).toBe('installing')
    expect(Date.now() - started).toBeLessThan(5_000)
    release()
  })

  it('stops waiting after the budget when the lease is held without a visible install', async () => {
    const h = harness({ config, provision: undefined, activation: undefined })
    const { gate, release } = gated()
    h.deps.withLease = async (_id, reconcile) => {
      await gate
      return reconcile()
    }
    const provisioner = createToolchainProvisioner()
    expect(
      await provisioner.settle(slowRuntime(h.calls, Promise.resolve()), 'squad_lease', opts, squadId, {
        deps: h.deps,
        waitMs: 20,
      })
    ).toBe('installing')
    expect(h.calls).not.toContain('runtime')
    release()
  })

  it('reinstalls after an install interrupted by a Core restart or maintenance drain', async () => {
    // A drain or upgrade that stops Core mid-install releases the provisioning
    // lease with the process, and the box terminates the install command when
    // the connection drops. Nothing marks the row failed, so it is left
    // `installing`, and the box keeps .ready absent and its previous
    // environment (if any). A fresh Core process must reinstall, not trust it.
    const interrupted: ToolchainReconcileSnapshot = {
      config,
      provision: {
        sandboxId: 'squad_drained',
        squadId,
        desiredFingerprint: fingerprintToolchain(config),
        status: 'installing',
        updatedAt: new Date(Date.now() - 60_000),
      },
      activation: { sandboxId: 'squad_drained', squadId, updatedAt: new Date() },
    }

    // With a previous toolchain, the next ensure returns and the reinstall finishes in the background.
    const kept = harness(interrupted)
    const restarted = createToolchainProvisioner()
    expect(
      await restarted.settle(slowRuntime(kept.calls, Promise.resolve()), 'squad_drained', opts, squadId, {
        deps: kept.deps,
        waitMs: 60_000,
      })
    ).toBe('installing')
    while (!kept.calls.includes('ready')) await Bun.sleep(1)
    expect(kept.calls).toContain('runtime')

    // Without one, the next ensure waits for the reinstall.
    const fresh = harness(interrupted)
    const restartedFresh = createToolchainProvisioner()
    expect(
      await restartedFresh.settle(
        slowRuntime(fresh.calls, Promise.resolve(), 'install', false),
        'squad_drained',
        opts,
        squadId,
        {
          deps: fresh.deps,
          waitMs: 60_000,
        }
      )
    ).toBe('settled')
    expect(fresh.calls).toContain('runtime')
    expect(fresh.calls).toContain('ready')
  })
})

describe('toolchain readiness under overload', () => {
  const calm = { cpus: 8, load: [1, 1, 1] as [number, number, number], memTotalMb: 32_000, memAvailableMb: 16_000 }
  const overloaded = { ...calm, load: [27, 20, 12] as [number, number, number] }
  const policy = { maxDeferrals: 3, maxDeferralWindowMs: 60_000, baseDelayMs: 1_000, maxDelayMs: 4_000 }

  function readinessFailure(code: 'readiness_failed' | 'timeout', pressure: typeof calm | undefined) {
    const error = new ToolchainAdapterError(code)
    error.readinessCheckId = 'notion-cli'
    error.pressure = pressure
    return error
  }

  /** Each reconcile pops one outcome: a readiness failure, or success when the list is empty. */
  function overloadHarness(outcomes: ToolchainAdapterError[], onSleep?: () => void) {
    const h = harness({ config, provision: undefined, activation: undefined })
    const requests: ManagedToolchainRequest[] = []
    const failures: Array<{ errorCode: string; overloadDeferrals?: number }> = []
    const notices: Array<{ errorCode: string; overloadDeferrals?: number }> = []
    const sleeps: number[] = []
    let leaseHeld = false
    let now = 0
    h.manager.reconcileToolchain = async (_id, _opts, request) => {
      requests.push(request)
      const outcome = outcomes.shift()
      if (outcome) throw outcome
      return 'unchanged' as const
    }
    h.deps.withLease = async (_sandboxId, reconcile) => {
      h.calls.push('lease')
      leaseHeld = true
      try {
        return await reconcile()
      } finally {
        leaseHeld = false
      }
    }
    h.deps.markFailed = async ({ errorCode, overloadDeferrals }) => void failures.push({ errorCode, overloadDeferrals })
    h.deps.notifyFailure = async ({ errorCode, overloadDeferrals }) =>
      void notices.push({ errorCode, overloadDeferrals })
    const provisioner = createToolchainProvisioner({
      readinessBackoffPolicy: policy,
      now: () => now,
      sleep: async (ms) => {
        // The wait must never hold the provisioning lease (a dedicated DB connection).
        expect(leaseHeld).toBe(false)
        h.calls.push(`sleep:${ms}`)
        sleeps.push(ms)
        now += ms
        onSleep?.()
      },
    })
    const reconcile = () => provisioner(h.manager, 'squad_one', opts, squadId, h.deps)
    const advance = (ms: number) => void (now += ms)
    return { ...h, requests, failures, notices, sleeps, reconcile, advance }
  }

  it('records the failure at once on a box that is not overloaded', async () => {
    const h = overloadHarness([readinessFailure('timeout', calm)])
    await expect(h.reconcile()).rejects.toMatchObject({ code: 'timeout' })
    expect(h.sleeps).toEqual([])
    expect(h.failures).toEqual([{ errorCode: 'timeout', overloadDeferrals: undefined }])
  })

  it('records the failure at once when there is no pressure reading', async () => {
    const h = overloadHarness([readinessFailure('readiness_failed', undefined)])
    await expect(h.reconcile()).rejects.toMatchObject({ code: 'readiness_failed' })
    expect(h.sleeps).toEqual([])
  })

  it('waits outside the lease and retries readiness only, then recovers without a recorded failure', async () => {
    const h = overloadHarness([
      readinessFailure('timeout', overloaded),
      readinessFailure('readiness_failed', overloaded),
    ])
    await h.reconcile()
    expect(h.calls.filter((call) => call === 'lease' || call.startsWith('sleep') || call === 'ready')).toEqual([
      'lease',
      'sleep:1000',
      'lease',
      'sleep:2000',
      'lease',
      'ready',
    ])
    expect(h.failures).toEqual([])
    expect(h.requests.map((request) => request.resumeAfterOverloadDeferral ?? false)).toEqual([false, true, true])
    // Retries are cut to what is left of the 60s window.
    expect(h.requests.map((request) => request.readinessTimeoutSeconds)).toEqual([undefined, 59, 57])
  })

  it('records the failure with its deferral count, in the state and the notice, once the budget is spent', async () => {
    const h = overloadHarness(Array.from({ length: 6 }, () => readinessFailure('timeout', overloaded)))
    await expect(h.reconcile()).rejects.toBeInstanceOf(ToolchainProvisioningError)
    expect(h.sleeps).toEqual([1_000, 2_000, 4_000])
    expect(h.failures).toEqual([{ errorCode: 'timeout', overloadDeferrals: 3 }])
    expect(h.notices).toEqual([{ errorCode: 'timeout', overloadDeferrals: 3 }])
  })

  it('records earlier deferrals when the box recovers but the check still fails, then starts afresh', async () => {
    const h = overloadHarness([
      readinessFailure('readiness_failed', overloaded),
      readinessFailure('readiness_failed', calm),
    ])
    await expect(h.reconcile()).rejects.toMatchObject({ code: 'readiness_failed' })
    expect(h.sleeps).toEqual([1_000])
    expect(h.failures).toEqual([{ errorCode: 'readiness_failed', overloadDeferrals: 1 }])
    // The episode ended with the recorded failure: the next overload gets a full budget.
    h.requests.length = 0
    await expect(h.reconcile().catch(() => undefined)).resolves.toBeUndefined()
    expect(h.requests[0]?.resumeAfterOverloadDeferral).toBeUndefined()
  })

  it('never defers a failure that is not a readiness check', async () => {
    const install = new ToolchainAdapterError('install_failed')
    install.pressure = overloaded
    const h = overloadHarness([install])
    await expect(h.reconcile()).rejects.toMatchObject({ code: 'install_failed' })
    expect(h.sleeps).toEqual([])
  })

  describe('ends the episode with the run, however it ends', () => {
    // A run that ended without a result must not leave its episode behind: a
    // later calm failure would be recorded with deferrals it never took, and a
    // later overload past the stale window would get no deferral at all.
    async function expectFreshEpisode(h: ReturnType<typeof overloadHarness>, outcomes: ToolchainAdapterError[]) {
      h.advance(120_000)
      h.failures.length = 0
      h.sleeps.length = 0
      outcomes.push(readinessFailure('timeout', calm))
      await expect(h.reconcile()).rejects.toMatchObject({ code: 'timeout' })
      expect(h.failures).toEqual([{ errorCode: 'timeout', overloadDeferrals: undefined }])

      outcomes.push(readinessFailure('timeout', overloaded))
      await h.reconcile()
      expect(h.sleeps).toEqual([1_000])
      expect(h.failures).toHaveLength(1)
    }

    it('when the toolchain is removed during the wait', async () => {
      const outcomes = [readinessFailure('timeout', overloaded)]
      let removed = false
      const h = overloadHarness(outcomes, () => {
        if (removed) return
        removed = true
        h.setSnapshot({ config: undefined, provision: undefined, activation: undefined })
      })
      await h.reconcile()
      expect(h.requests).toHaveLength(1)
      h.setSnapshot({ config, provision: undefined, activation: undefined })
      await expectFreshEpisode(h, outcomes)
    })

    it('when the retry cannot read its snapshot', async () => {
      const outcomes = [readinessFailure('timeout', overloaded)]
      const h = overloadHarness(outcomes)
      const read = h.deps.readSnapshot
      let reads = 0
      h.deps.readSnapshot = async (...args) => {
        // The run's preflight read, the first locked read, then the retry's locked read.
        if (++reads === 3) throw new Error('database unavailable')
        return read(...args)
      }
      await expect(h.reconcile()).rejects.toThrow('database unavailable')
      await expectFreshEpisode(h, outcomes)
    })

    it('when the retry cannot take the lease', async () => {
      const outcomes = [readinessFailure('timeout', overloaded)]
      const h = overloadHarness(outcomes)
      const lease = h.deps.withLease
      let leases = 0
      h.deps.withLease = async (sandboxId, reconcile) => {
        if (++leases === 2) throw new Error('no connection slot')
        return lease(sandboxId, reconcile)
      }
      await expect(h.reconcile()).rejects.toThrow('no connection slot')
      await expectFreshEpisode(h, outcomes)
    })
  })

  it('treats a toolchain changed during the wait as a new install, with the normal timeout and a fresh budget', async () => {
    const changed = { ...config, packages: ['python3@latest', 'jq@latest'] }
    const outcomes = [readinessFailure('timeout', overloaded), readinessFailure('timeout', overloaded)]
    let sleeps = 0
    const h = overloadHarness(outcomes, () => {
      if (++sleeps === 1) h.setSnapshot({ config: changed, provision: undefined, activation: undefined })
    })
    await h.reconcile()
    expect(h.requests.map((request) => request.config?.packages.length)).toEqual([1, 2, 2])
    expect(h.requests.map((request) => request.resumeAfterOverloadDeferral ?? false)).toEqual([false, false, true])
    // Only a retry of the same toolchain is cut to its episode window.
    expect(h.requests.map((request) => request.readinessTimeoutSeconds)).toEqual([undefined, undefined, 59])
    // The new toolchain's first deferral starts its own budget at the base delay.
    expect(h.sleeps).toEqual([1_000, 1_000])
    expect(h.failures).toEqual([])
  })

  describe('a fresh resolution deferred at readiness', () => {
    function lockHarness(stored: string | null) {
      const deferred = readinessFailure('timeout', overloaded)
      deferred.resolvedLock = { lock: devboxLock(), unrealizable: false }
      const outcomes = [deferred]
      const h = overloadHarness(outcomes)
      const stores: Array<{ fingerprint: string; lock: string }> = []
      h.deps.readLockPin = async () => stored
      h.deps.verifyLock = async (captured) => ({ ok: true, lock: `verified:${captured}` })
      h.deps.storeLockPin = async (_squad, fingerprint, lock) => void stores.push({ fingerprint, lock })
      return { ...h, outcomes, stores }
    }

    it('stores its pin once the retry that skipped the install succeeds', async () => {
      const h = lockHarness(null)
      await h.reconcile()
      expect(h.stores).toEqual([{ fingerprint: fingerprintToolchain(config), lock: `verified:${devboxLock()}` }])
      expect(h.calls.at(-1)).toBe('ready')
    })

    it('keeps it through a second deferral and drops it when the check finally fails', async () => {
      const h = lockHarness(null)
      h.outcomes.push(readinessFailure('timeout', overloaded))
      await h.reconcile()
      expect(h.sleeps).toEqual([1_000, 2_000])
      expect(h.stores).toHaveLength(1)

      const failed = lockHarness(null)
      failed.outcomes.push(readinessFailure('readiness_failed', calm))
      await expect(failed.reconcile()).rejects.toMatchObject({ code: 'readiness_failed' })
      expect(failed.stores).toEqual([])
    })

    it('leaves a valid pin stored meanwhile in place', async () => {
      const h = lockHarness(devboxLock('346dd96ad74dc4457a9db9de4f4f57dab2e5731d'))
      await h.reconcile()
      expect(h.stores).toEqual([])
    })

    it('records only what the runtime reports when the retry had to reinstall', async () => {
      const h = lockHarness(null)
      const runtime = h.manager.reconcileToolchain!
      let attempts = 0
      h.manager.reconcileToolchain = async (id, options, request) => {
        if (++attempts === 2) {
          await request.recordResolvedLock?.(devboxLock('346dd96ad74dc4457a9db9de4f4f57dab2e5731d'), {
            unrealizable: false,
          })
        }
        return runtime(id, options, request)
      }
      await h.reconcile()
      expect(h.stores.map((store) => store.lock)).toEqual([
        `verified:${devboxLock('346dd96ad74dc4457a9db9de4f4f57dab2e5731d')}`,
      ])
    })

    it('never fails the retry when recording the pin fails', async () => {
      const h = lockHarness(null)
      h.deps.storeLockPin = async () => Promise.reject(new Error('db down'))
      await h.reconcile()
      expect(h.calls.at(-1)).toBe('ready')
    })
  })

  it('resumes a toolchain another reconcile left unfinished instead of reinstalling, with the normal timeout', async () => {
    // Another Core process deferred this toolchain's readiness and is waiting
    // outside the lease, or a reconcile was cut short: the row for this
    // fingerprint is neither ready nor failed.
    const provision = {
      sandboxId: 'squad_one',
      squadId,
      desiredFingerprint: fingerprintToolchain(config),
      updatedAt: new Date(),
    }
    const expectations = [
      ['running_setup', true],
      ['pending', true],
      ['installing', true],
      ['failed', false],
      ['ready', false],
    ] as const
    for (const [status, resume] of expectations) {
      const h = overloadHarness([])
      h.setSnapshot({ config, provision: { ...provision, status }, activation: undefined })
      await h.reconcile()
      expect(h.requests[0]?.resumeAfterOverloadDeferral ?? false).toBe(resume)
      expect(h.requests[0]?.readinessTimeoutSeconds).toBeUndefined()
    }
    const other = overloadHarness([])
    other.setSnapshot({
      config,
      provision: { ...provision, desiredFingerprint: 'another', status: 'running_setup' },
      activation: undefined,
    })
    await other.reconcile()
    expect(other.requests[0]?.resumeAfterOverloadDeferral).toBeUndefined()
  })
})
