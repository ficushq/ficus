import { closeSync, fsyncSync, lstatSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { isDigest, type Bundle } from './bundle'
import {
  compare,
  requestTurn,
  RunFailure,
  type Failure,
  type Row,
  type Transport,
  type WireRequest,
} from './comparison'
import { contains } from './http'
import type { Diagnostic } from './v10-contract'

export const MAX_TTL_MS = 24 * 60 * 60 * 1000
const VALID_KEY = /^sk-ant-[A-Za-z0-9_-]{24,200}$/

type Status =
  | { state: 'idle' | 'previously-attempted' }
  | { state: 'running'; requests: number }
  | { state: 'complete'; requests: number; diagnostic: Diagnostic }
  | { state: 'failed'; reason: Failure; requests: number }
  | {
      state: 'complete'
      requests: number
      rows: Row[]
      verdict: 'regressed' | 'no-regression'
      candidateMustFailures: number
    }

export type JobMetadata = Omit<Bundle, 'cases' | 'tiers'> & { tiers: readonly Bundle['tiers'][number][] }
export type Job =
  | { bundle: Bundle; run?: undefined }
  | {
      bundle: JobMetadata
      run: (turn: WireRequest, signal: AbortSignal) => Promise<Diagnostic>
    }

export function createRunner(
  options: Job & {
    bundleDigest: string
    stateDir: string
    ttlMs: number
    transport?: Transport
    verificationKey?: string
    now?: () => number
  }
) {
  const { bundle, bundleDigest, stateDir, ttlMs, transport = fetch, now = Date.now } = options
  if (!isDigest(bundleDigest)) throw new Error('Missing reviewed bundle digest')
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_TTL_MS) throw new Error('Invalid key lifetime')
  const state = lstatSync(stateDir)
  if (!state.isDirectory() || (state.mode & 0o077) !== 0 || state.uid !== process.getuid?.()) {
    throw new Error('Invalid attempt directory')
  }
  // Deliberately keyed by job identity, not SHA, to prevent silently changing the bundle and retrying under the same id.
  const marker = join(stateDir, `${bundle.id}.attempted`)
  let status: Status = { state: 'idle' }
  try {
    lstatSync(marker)
    status = { state: 'previously-attempted' }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  let key: { value: string; expires: number; timer: ReturnType<typeof setTimeout> } | undefined
  let active: { controller: AbortController; promise: Promise<void> } | undefined
  let stopped = false

  function abort(reason: Failure) {
    active?.controller.abort(new RunFailure(reason))
  }
  function clear(reason: Failure) {
    if (key) clearTimeout(key.timer)
    key = undefined
    abort(reason)
  }
  function currentKey() {
    if (key && now() >= key.expires) clear('expired')
    return key
  }
  function setKey(value: unknown) {
    if (stopped || status.state !== 'idle') return 409
    if (
      typeof value !== 'string' ||
      !VALID_KEY.test(value) ||
      contains(bundle, value) ||
      (options.verificationKey !== undefined && value !== options.verificationKey)
    )
      return 400
    clear('cleared')
    key = { value, expires: now() + ttlMs, timer: setTimeout(() => clear('expired'), ttlMs) }
    return 204
  }

  async function execute(controller: AbortController) {
    const { signal } = controller
    let requests = 0
    const deadline = setTimeout(() => controller.abort(new RunFailure('deadline')), bundle.budget.deadlineMs)
    try {
      const turn: WireRequest = (payload) => {
        const credential = currentKey()
        signal.throwIfAborted()
        if (!credential) throw new RunFailure('expired')
        return requestTurn({
          key: credential.value,
          payload,
          signal,
          transport,
          spend: () => {
            if (requests >= bundle.budget.requests) throw new RunFailure('budget_exhausted')
            status = { state: 'running', requests: ++requests }
          },
        })
      }
      if (options.run) {
        const diagnostic = await options.run(turn, signal)
        signal.throwIfAborted()
        status = { state: 'complete', requests, diagnostic }
        return
      }
      const rows = await compare(options.bundle, turn)
      signal.throwIfAborted()
      const totalChange = rows.reduce((sum, row) => sum + row.candidate.pass - row.baseline.pass, 0)
      const regressed = totalChange < 0 || rows.some((row) => row.must && row.candidate.pass < row.baseline.pass)
      const candidateMustFailures = rows.reduce(
        (sum, row) => sum + (row.must ? bundle.repeats - row.candidate.pass : 0),
        0
      )
      status = {
        state: 'complete',
        requests,
        rows,
        verdict: regressed ? 'regressed' : 'no-regression',
        candidateMustFailures,
      }
    } catch (error) {
      const cause: unknown = signal.aborted ? signal.reason : error
      const reason = cause instanceof RunFailure ? cause.reason : 'provider_protocol'
      status = { state: 'failed', requests, reason }
    } finally {
      if (status.state === 'failed') controller.abort(new RunFailure(status.reason))
      clearTimeout(deadline)
      active = undefined
      // An admitted job consumes the only attempt; there is no subsequent use for the key.
      clear('cleared')
    }
  }

  function admit(job: unknown) {
    if (job !== bundle.id) return 404
    if (status.state !== 'idle' || !currentKey() || stopped) return 409
    try {
      const fd = openSync(marker, 'wx', 0o600)
      try {
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      const dir = openSync(stateDir, 'r')
      try {
        fsyncSync(dir)
      } finally {
        closeSync(dir)
      }
    } catch (error) {
      status = { state: 'previously-attempted' }
      return (error as NodeJS.ErrnoException).code === 'EEXIST' ? 409 : 503
    }
    const controller = new AbortController()
    status = { state: 'running', requests: 0 }
    active = { controller, promise: Promise.resolve().then(() => execute(controller)) }
    return 202
  }

  return {
    setKey,
    admit,
    verification: options.verificationKey !== undefined,
    hasKey: () => Boolean(currentKey()),
    clearKey: () => clear('cleared'),
    cancel: () => {
      if (!active) return 409
      abort('cancelled')
      return 204
    },
    idle: async () => {
      await active?.promise
    },
    shutdown: () => {
      stopped = true
      clear('shutdown')
    },
    report: () => ({
      protocol: 1,
      mode: options.verificationKey === undefined ? 'development' : 'fake-only',
      bundleDigest,
      job: bundle.id,
      baseline: bundle.baseline,
      candidate: bundle.candidate,
      harness: bundle.harness,
      tiers: bundle.tiers,
      repeats: bundle.repeats,
      requestCeiling: bundle.budget.requests,
      ...status,
    }),
  }
}
export type Runner = ReturnType<typeof createRunner>
