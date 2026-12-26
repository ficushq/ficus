import { readdirSync, readFileSync } from 'node:fs'
import { constants } from 'node:os'
import { SLOT_NOT_HELD_EXIT_CODE } from '@ficus/shared'
import type { apiDelete, apiPost } from '../client'

/*
 * `ficus slot run <key> -- <command>`: the part after the claim is granted. It keeps the claim
 * renewed while the command runs, stops the command when the claim is lost, and releases the claim
 * however the command ends.
 *
 * The command stays in this process's session and process group. A new session would hide it from
 * the box server, which ends a timed-out agent command by its session (sandbox-server bash.ts).
 * So the command is stopped by walking its process tree instead of signalling a group.
 */

/** Renewals are at most this far apart, so a lost claim is noticed soon. */
const MAX_RENEW_INTERVAL_MS = 60_000
const MIN_RENEW_INTERVAL_MS = 10_000
/** Renew after this share of the time left: well before the server's expiry warning (45 s of a 60 s claim). */
const RENEW_DIVISOR = 5
/** Next try after a renewal that got no answer. */
const RENEW_RETRY_MS = 10_000
const REQUEST_TIMEOUT_MS = 15_000
/** How long a command told to stop may take before it is killed. */
export const STOP_GRACE_MS = 10_000
const STOP_POLL_MS = 200
const RELEASE_RETRY_DELAYS_MS = [1_000, 2_000]
const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
type ForwardedSignal = (typeof FORWARDED_SIGNALS)[number]

/** One running process. `started` tells a reused pid apart. */
export interface ProcessEntry {
  pid: number
  ppid: number
  started: string
}

export interface SlotRunChild {
  pid: number
  /** The exit code, or 128 + the signal number when a signal ended it. */
  exited: Promise<number>
}

export interface SlotRunDependencies {
  apiPost: typeof apiPost
  apiDelete: typeof apiDelete
  spawn: (command: string[]) => SlotRunChild
  listProcesses: () => ProcessEntry[]
  kill: (pid: number, signal: NodeJS.Signals) => void
  /** Run `callback` after `ms`; the returned function cancels it. */
  schedule: (callback: () => void, ms: number) => () => void
  now: () => number
  onSignal: (signal: ForwardedSignal, handler: () => void) => () => void
  /** True when a terminal delivers Ctrl-C to the command by itself. */
  interactive: () => boolean
  /** Notes go to stderr: stdout belongs to the command. */
  note: (line: string) => void
}

/** Processes that are running (zombies excluded), or an empty list when they cannot be read. */
function listProcesses(): ProcessEntry[] {
  try {
    if (process.platform === 'linux') {
      return readdirSync('/proc').flatMap((name) => {
        if (!/^\d+$/.test(name)) return []
        try {
          const stat = readFileSync(`/proc/${name}/stat`, 'utf8')
          // The name in parentheses may hold spaces; fields after it start with the state (field 3).
          const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
          return fields[0] === 'Z' ? [] : [{ pid: Number(name), ppid: Number(fields[1]), started: fields[19]! }]
        } catch {
          return [] // Exited meanwhile.
        }
      })
    }
    const listed = Bun.spawnSync(['ps', '-A', '-o', 'pid=,ppid=,stat=,lstart='])
    return listed.stdout
      .toString()
      .split('\n')
      .flatMap((line) => {
        const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line)
        if (!match || match[3]!.startsWith('Z')) return []
        return [{ pid: Number(match[1]), ppid: Number(match[2]), started: match[4]! }]
      })
  } catch {
    return []
  }
}

export const systemSlotRunDependencies: Omit<SlotRunDependencies, 'apiPost' | 'apiDelete'> = {
  spawn: (command) => Bun.spawn(command, { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' }),
  listProcesses,
  kill: (pid, signal) => {
    try {
      process.kill(pid, signal)
    } catch {
      // Already gone.
    }
  },
  schedule: (callback, ms) => {
    const timer = setTimeout(callback, ms)
    return () => clearTimeout(timer)
  },
  now: Date.now,
  onSignal: (signal, handler) => {
    process.on(signal, handler)
    return () => process.off(signal, handler)
  },
  interactive: () => process.stdin.isTTY === true,
  note: (line) => console.error(`[ficus slot run] ${line}`),
}

const signalExitCode = (signal: ForwardedSignal): number => 128 + constants.signals[signal]

/** The command's process and everything below it that has been seen, for stopping all of it. */
class CommandTree {
  private readonly seen = new Map<number, string | undefined>()

  constructor(
    private readonly root: number,
    private readonly deps: Pick<SlotRunDependencies, 'listProcesses' | 'kill'>
  ) {
    this.seen.set(root, undefined)
    this.running()
  }

  /** Add new descendants and return the pids that still run; undefined when processes cannot be read. */
  private running(): number[] | undefined {
    const processes = this.deps.listProcesses()
    if (processes.length === 0) return undefined
    const alive = new Set<number>()
    for (const entry of processes) {
      if (!this.seen.has(entry.pid)) continue
      const started = this.seen.get(entry.pid)
      if (started === undefined) this.seen.set(entry.pid, entry.started)
      if (started === undefined || started === entry.started) alive.add(entry.pid)
    }
    for (let grew = true; grew;) {
      grew = false
      for (const entry of processes) {
        if (alive.has(entry.pid) || !alive.has(entry.ppid)) continue
        this.seen.set(entry.pid, entry.started)
        alive.add(entry.pid)
        grew = true
      }
    }
    return [...alive]
  }

  signal(signal: NodeJS.Signals): void {
    for (const pid of this.running() ?? [this.root]) this.deps.kill(pid, signal)
  }

  gone(): boolean {
    return !this.running()?.length
  }
}

export interface SlotRunCommand {
  key: string
  command: string[]
  /** The API path of a claim, such as `/api/slots/claims/<id>`. */
  claimPath: (claimId: string) => string
  /** Leave out the opening note. */
  quiet?: boolean
}

/** Signals received from now on, held until there is a command to pass them to. */
export function catchSignals(deps: Pick<SlotRunDependencies, 'onSignal'>) {
  let received: ForwardedSignal | undefined
  let forward: ((signal: ForwardedSignal) => void) | undefined
  const stops = FORWARDED_SIGNALS.map((signal) =>
    deps.onSignal(signal, () => {
      received ??= signal
      forward?.(signal)
    })
  )
  return {
    received: () => received,
    forwardTo: (handler: (signal: ForwardedSignal) => void) => {
      forward = handler
    },
    stop: () => stops.forEach((stop) => stop()),
  }
}
type CaughtSignals = ReturnType<typeof catchSignals>

/** Run the command, under `claim` when there is one (a disabled pool grants none). Returns the exit code. */
export async function runCommandWithClaim(
  { key, command, claimPath, quiet }: SlotRunCommand,
  claim: { id: string; expiresAt: string } | undefined,
  signals: CaughtSignals,
  deps: SlotRunDependencies
): Promise<number> {
  const { note } = deps
  const sleep = (ms: number) => new Promise<void>((resolve) => deps.schedule(resolve, ms))
  let finished = false
  let cancelRenewal = () => {}
  let lost: string | undefined
  let loseClaim = (reason: string) => {
    lost ??= reason
  }

  const renewDelay = (expiresAt: string) => {
    const share = (Date.parse(expiresAt) - deps.now()) / RENEW_DIVISOR
    return Math.min(MAX_RENEW_INTERVAL_MS, Math.max(MIN_RENEW_INTERVAL_MS, share || 0))
  }
  let unanswered = false
  /** One renewal; returns the wait until the next one. Only the server's own answer counts as a loss. */
  const renew = async (claimId: string): Promise<number> => {
    try {
      const result = await deps.apiPost<{ outcome: string; message?: string; expiresAt: string }>(
        `${claimPath(claimId)}/renew`,
        {},
        { timeoutMs: REQUEST_TIMEOUT_MS }
      )
      if (result.outcome === 'expired' || result.outcome === 'already_released') {
        if (!finished) loseClaim(result.message ?? result.outcome)
        return RENEW_RETRY_MS
      }
      if (result.outcome !== 'renewed') throw new Error('unexpected answer')
      if (unanswered && !finished) note(`Claim ${claimId} is renewed again.`)
      unanswered = false
      return renewDelay(result.expiresAt)
    } catch (error) {
      const { status, message } = error as Error & { status?: number }
      if (!finished && (status === 404 || status === 410)) loseClaim(message)
      else if (!finished && !unanswered) {
        unanswered = true
        note(`Could not renew claim ${claimId} (${message}). The command keeps running while this is retried.`)
      }
      return RENEW_RETRY_MS
    }
  }
  const keepRenewing = (claimId: string, wait: number) => {
    if (finished || lost) return
    cancelRenewal = deps.schedule(() => void renew(claimId).then((next) => keepRenewing(claimId, next)), wait)
  }

  const run = async (): Promise<number> => {
    const early = signals.received()
    if (early) return signalExitCode(early)
    if (claim) {
      // A claim granted while the caller was away may be close to its expiry.
      const wait = await renew(claim.id)
      if (lost) {
        note(`The claim on "${key}" ended before the command started (${lost}). The command was not run.`)
        return SLOT_NOT_HELD_EXIT_CODE
      }
      const interrupted = signals.received()
      if (interrupted) return signalExitCode(interrupted)
      keepRenewing(claim.id, wait)
      if (!quiet)
        note(
          `Holding claim ${claim.id} on "${key}": renewed while the command runs, released when it ends. ` +
            `If this is killed outright (a tool timeout does that), release it yourself: ficus slot release ${claim.id}`
        )
    }

    let child: SlotRunChild
    try {
      child = deps.spawn(command)
    } catch (error) {
      note(`Could not start ${command[0]}: ${(error as Error).message}`)
      return (error as { code?: string }).code === 'EACCES' ? 126 : 127
    }

    const tree = new CommandTree(child.pid, deps)
    let stopping = false
    let cancelKill = () => {}
    signals.forwardTo((signal) => {
      stopping = true
      if (signal !== 'SIGINT' || !deps.interactive()) tree.signal(signal)
    })
    loseClaim = (reason) => {
      if (lost) return
      lost = reason
      stopping = true
      note(
        `CLAIM LOST on "${key}": ${reason} You no longer hold this slot, so the command is being stopped ` +
          `(SIGTERM now, SIGKILL after ${STOP_GRACE_MS / 1000}s).`
      )
      tree.signal('SIGTERM')
      cancelKill = deps.schedule(() => tree.signal('SIGKILL'), STOP_GRACE_MS)
    }

    const exitCode = await child.exited
    // A stopped shell can leave its own children behind: they must not outlive the claim.
    if (stopping) {
      for (let waited = 0; !tree.gone(); waited += STOP_POLL_MS) {
        if (waited >= STOP_GRACE_MS) {
          tree.signal('SIGKILL')
          break
        }
        await sleep(STOP_POLL_MS)
      }
    }
    cancelKill()
    if (!lost) return exitCode
    note(
      `The command was stopped because the claim was lost (it ended with exit code ${exitCode}). Its work may be ` +
        'incomplete: check it, then run it again under a new claim.'
    )
    return SLOT_NOT_HELD_EXIT_CODE
  }

  try {
    return await run()
  } finally {
    finished = true
    cancelRenewal()
    if (claim && !lost) await release(claim.id)
  }

  async function release(claimId: string): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await deps.apiDelete<{ outcome: string }>(claimPath(claimId), undefined, {
          timeoutMs: REQUEST_TIMEOUT_MS,
        })
        if (result.outcome === 'expired' || result.outcome === 'already_released')
          note(`Claim ${claimId} had already ended (${result.outcome}), so the last part ran without the slot.`)
        return
      } catch (error) {
        const { status, message } = error as Error & { status?: number }
        if (status === 404) return
        const delay = RELEASE_RETRY_DELAYS_MS[attempt]
        if (delay === undefined) {
          note(`COULD NOT RELEASE claim ${claimId} (${message}). Release it yourself: ficus slot release ${claimId}`)
          return
        }
        await sleep(delay)
      }
    }
  }
}
