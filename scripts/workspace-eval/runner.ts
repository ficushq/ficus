import { closeSync, fsyncSync, lstatSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { isDigest } from './bundle'
import { requestTurn, RunFailure, type Failure, type Transport, type WireRequest } from './provider'
import { contains } from './http'
import { V11, type Comparison } from './v11-contract'

export const MAX_TTL_MS = 24 * 60 * 60 * 1000
const VALID_KEY = /^sk-ant-[A-Za-z0-9_-]{24,200}$/

type Status =
  | { state: 'idle' | 'previously-attempted' }
  | { state: 'running'; requests: number }
  | { state: 'complete'; requests: number; comparison: Comparison }
  | { state: 'failed'; reason: Failure; requests: number }

export function createRunner(options: {
  run: (turn: WireRequest, signal: AbortSignal) => Promise<Comparison>
  bundleDigest: string
  stateDir: string
  ttlMs: number
  transport?: Transport
  verificationKey?: string
  now?: () => number
  setRunTimeout?: (expire: () => void, ms: number) => ReturnType<typeof setTimeout>
}) {
  const { bundleDigest, stateDir, ttlMs, transport = fetch, now = Date.now, setRunTimeout = setTimeout } = options
  if (!isDigest(bundleDigest)) throw new Error('Missing reviewed bundle digest')
  // The key must outlive the whole job: an expiry mid-run would spend the only attempt.
  if (!Number.isSafeInteger(ttlMs) || ttlMs < V11.budget.deadlineMs || ttlMs > MAX_TTL_MS)
    throw new Error('Invalid key lifetime')
  const state = lstatSync(stateDir)
  if (!state.isDirectory() || (state.mode & 0o077) !== 0 || state.uid !== process.getuid?.()) {
    throw new Error('Invalid attempt directory')
  }
  // Deliberately keyed by job identity, not SHA, to prevent silently changing the bundle and retrying under the same id.
  const marker = join(stateDir, `${V11.jobId}.attempted`)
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
      contains(V11, value) ||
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
    const deadline = setRunTimeout(() => controller.abort(new RunFailure('deadline')), V11.budget.deadlineMs)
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
            if (requests >= V11.budget.requests) throw new RunFailure('budget_exhausted')
            status = { state: 'running', requests: ++requests }
          },
        })
      }
      const comparison = await options.run(turn, signal)
      signal.throwIfAborted()
      status = { state: 'complete', requests, comparison }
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
    if (job !== V11.jobId) return 404
    const credential = currentKey()
    if (status.state !== 'idle' || !credential || stopped) return 409
    // Refuse rather than start a run the key cannot finish within the deadline.
    if (credential.expires - now() < V11.budget.deadlineMs) return 409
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
      job: V11.jobId,
      baseline: V11.baselineCommit,
      candidate: V11.candidateCommit,
      harness: V11.harnessCommit,
      tierModels: V11.tierModels,
      plannedRuns: V11.plannedRuns,
      concurrency: V11.concurrency,
      deadlineMs: V11.budget.deadlineMs,
      repeats: V11.repeatPerRef,
      requestCeiling: V11.budget.requests,
      ...status,
    }),
  }
}
export type Runner = ReturnType<typeof createRunner>
