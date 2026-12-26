import { SLOT_NOT_HELD_EXIT_CODE, SLOT_QUEUED_EXIT_CODE, SLOT_QUEUED_HEADLINE } from '@ficus/shared'
import { Command } from 'commander'
import {
  apiDelete as defaultApiDelete,
  apiGet as defaultApiGet,
  apiPatch as defaultApiPatch,
  apiPost as defaultApiPost,
} from '../client'
import { isQuietMode, output as defaultOutput, outputError } from '../output'
import { catchSignals, runCommandWithClaim, systemSlotRunDependencies, type SlotRunDependencies } from './slot-run'

const MAX_CAPACITY = 1_000
const DEFAULT_HISTORY_LIMIT = 50
const MAX_HISTORY_LIMIT = 100
const MIN_TIMEOUT_MS = 60_000
const MAX_TIMEOUT_MS = 86_400_000
const MAX_USAGE_LENGTH = 1_000
const CLAIM_TIMEOUT_MS = 30_000
const DURATION = /^(\d+)(ms|s|m|h|d)$/

type SlotOptions = { squad?: string }
export interface SlotCommandDependencies {
  apiGet: typeof defaultApiGet
  apiPost: typeof defaultApiPost
  apiPatch: typeof defaultApiPatch
  apiDelete: typeof defaultApiDelete
  output: typeof defaultOutput
  setExitCode?: (code: number) => void
  /** How `slot run` starts and stops its command. */
  runner?: Omit<SlotRunDependencies, 'apiPost' | 'apiDelete'>
}

const defaultDependencies: SlotCommandDependencies = {
  apiGet: defaultApiGet,
  apiPost: defaultApiPost,
  apiPatch: defaultApiPatch,
  apiDelete: defaultApiDelete,
  output: defaultOutput,
}
type SlotPoolProjection = {
  key: string
  capacity: number
  activeCount: number
  availableCount: number
  queuedCount: number
  /** Usage guidance; absent on servers that predate it. */
  usage?: string | null
  /** False while disabled; absent on servers that predate enable/disable. */
  enabled?: boolean
  /** True when claims also draw on the machine host's budget; absent on older servers. */
  hostShared?: boolean
  /** True when the pool has no cap of its own and follows the machine host's budget. */
  capacityFollowsHost?: boolean
  /** The machine host's budget, shared by every squad on it; absent when the squad has none. */
  host?: { capacity: number; activeCount: number; availableCount: number }
  oldestWaiterAgeMs?: number | null
  callerClaim?: { id?: string; expiresAt: string }
  callerWaiter?: { id?: string; queuedAt?: string }
}
type SlotPoolMutationResponse = {
  outcome: 'registered' | 'updated' | 'unregistered'
  message: string
  pool: Record<string, unknown>
}
export type SlotHistoryPage = {
  items: Array<{
    kind: 'claim' | 'waiter'
    id: string
    ownerAgentId: string
    ownerShortId: string
    status: string
    reason: string | null
    endedAt: string | null
  }>
  hasMore: boolean
  nextCursor: string | null
}
type SlotAcquireResponse = {
  outcome: 'granted' | 'queued' | 'unavailable' | 'disabled'
  message: string
  pool: { key: string }
  claim?: { id: string; expiresAt: string }
  waiter?: { id: string }
}
type SlotRenewResponse = {
  outcome: 'renewed' | 'expired' | 'already_released'
  message: string
  claimId: string
  expiresAt: string
}
type SlotReleaseResponse = {
  outcome: 'released' | 'expired' | 'already_released'
  message: string
  claimId: string
}
type SlotUnsubscribeResponse =
  | { outcome: 'canceled'; message: string; waiterId: string }
  | {
      outcome: 'already_granted'
      message: string
      waiterId: string
      claimId: string
      claimStatus?: 'active' | 'released' | 'expired'
    }

export function resolveSlotSquadId(explicit?: string, environment = process.env.FICUS_SQUAD_ID): string {
  const squadId = explicit ?? environment
  if (!squadId) {
    throw new Error('No squad context: pass --squad <id> or run in a squad agent box with FICUS_SQUAD_ID.')
  }
  return squadId
}

export function parseSlotDuration(value: string): number {
  const match = DURATION.exec(value)
  if (!match) throw new Error('Timeout must be a duration such as 60s, 15m, or 1h.')
  const units: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }
  const result = Number(match[1]) * units[match[2]!]!
  if (!Number.isSafeInteger(result) || result < MIN_TIMEOUT_MS || result > MAX_TIMEOUT_MS) {
    throw new Error('Timeout must be between 60s and 24h.')
  }
  return result
}

export function parseSlotHistoryLimit(value: string): number {
  const limit = Number(value)
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_HISTORY_LIMIT) {
    throw new Error(`History limit must be between 1 and ${MAX_HISTORY_LIMIT}.`)
  }
  return limit
}

/** `--capacity host` drops the pool's own cap; a number sets one. */
export const SLOT_CAPACITY_HOST = 'host'

/** The capacity part of a register or update body for a `--capacity` value. */
export function slotCapacityFields(value: string): { capacity: number } | { capacityFollowsHost: true } {
  return value.trim().toLowerCase() === SLOT_CAPACITY_HOST
    ? { capacityFollowsHost: true }
    : { capacity: parseSlotCapacity(value) }
}

export function parseSlotCapacity(value: string): number {
  const capacity = Number(value)
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > MAX_CAPACITY) {
    throw new Error(`Capacity must be between 1 and ${MAX_CAPACITY}.`)
  }
  return capacity
}

/**
 * Usage guidance as sent to the server: trimmed, with blank meaning "clear".
 * Rejects text over the server's prompt budget before any API call.
 */
export function parseSlotUsage(value: string): string {
  const usage = value.trim()
  if (usage.length > MAX_USAGE_LENGTH) {
    throw new Error(`Usage guidance must be at most ${MAX_USAGE_LENGTH} characters.`)
  }
  return usage
}

function path(squadId: string, suffix = ''): string {
  return `/api/squads/${encodeURIComponent(squadId)}/slots${suffix}`
}

function segment(value: string): string {
  return encodeURIComponent(value)
}

/** Claim and waiter ids are globally unique, so these need no squad or pool key. */
function resourcePath(suffix: string): string {
  return `/api/slots${suffix}`
}

function withSquad(command: Command): Command {
  return command.option('--squad <id>', 'Squad ID (defaults to FICUS_SQUAD_ID)')
}

export function renderSlotPools(result: SlotPoolProjection | SlotPoolProjection[], _squadId: string): string {
  const pools = Array.isArray(result) ? result : [result]
  if (pools.length === 0) return 'No slot pools registered.'
  const summary = (pool: SlotPoolProjection) =>
    `${pool.key}: ${pool.activeCount}/${pool.capacity} active, ${pool.availableCount} available, ${pool.queuedCount} queued${
      pool.enabled === false ? ' (disabled: not enforced)' : ''
    }${hostSharedNote(pool)}`
  if (Array.isArray(result)) {
    // Each pool carries its own caller recovery state so a held claim or
    // queued wait is actionable straight from the list output.
    return pools
      .map((pool) => [summary(pool), ...[...usageLines(pool), ...callerStateLines(pool)].map((line) => `  ${line}`)])
      .flat()
      .join('\n')
  }
  const lines = [summary(result), ...usageLines(result)]
  if (result.oldestWaiterAgeMs != null) lines.push(`Oldest wait: ${result.oldestWaiterAgeMs}ms`)
  lines.push(...callerStateLines(result))
  return lines.join('\n')
}

/**
 * A host-shared pool is also limited by its machine host's budget, which all
 * squads share. Nothing is said where no budget applies (the squad has no
 * machine, or budgets are off): the pool is then limited by its capacity alone.
 */
function hostSharedNote(pool: SlotPoolProjection): string {
  return pool.hostShared && pool.host
    ? `, host-shared${pool.capacityFollowsHost ? ' with no cap of its own' : ''} (machine host: ${pool.host.activeCount}/${
        pool.host.capacity
      } in use across squads)`
    : ''
}

function usageLines(pool: SlotPoolProjection): string[] {
  const usage = pool.usage?.trim()
  return usage ? [`Usage: ${usage.replace(/\s*\n\s*/g, ' ')}`] : []
}

function callerStateLines(pool: SlotPoolProjection): string[] {
  const lines: string[] = []
  if (pool.callerClaim?.id) {
    lines.push(
      `Your claim: ${pool.callerClaim.id}`,
      `Expires: ${pool.callerClaim.expiresAt}`,
      `Release: ficus slot release ${pool.callerClaim.id}`,
      `Renew: ficus slot renew ${pool.callerClaim.id}`
    )
  }
  if (pool.callerWaiter?.id) {
    lines.push(
      `Your waiter: ${pool.callerWaiter.id}`,
      ...(pool.callerWaiter.queuedAt ? [`Queued: ${pool.callerWaiter.queuedAt}`] : []),
      `Unsubscribe: ficus slot unsubscribe ${pool.callerWaiter.id}`
    )
  }
  return lines
}

export function renderSlotHistory(page: SlotHistoryPage, key: string, squadId: string, limit: number): string {
  if (page.items.length === 0) return 'No terminal slot history.'
  const lines = page.items.map(
    (item) =>
      `${item.kind} ${item.id}: ${item.status}, owner ${item.ownerShortId}, ended ${item.endedAt ?? 'unknown'}${
        item.reason ? `, reason ${item.reason}` : ''
      }`
  )
  if (page.hasMore && page.nextCursor) {
    lines.push(`More: ficus slot history ${key} --squad ${squadId} --limit ${limit} --cursor ${page.nextCursor}`)
  }
  return lines.join('\n')
}

/**
 * What a claim or subscribe tells the shell: 0 only when the protected work may start, so that a
 * command chained with `&&` never runs without the slot. An answer this CLI does not know is an error.
 */
export function slotAcquireExitCode(result: Pick<SlotAcquireResponse, 'outcome'>): number {
  switch (result.outcome) {
    case 'granted':
    case 'disabled':
      return 0
    case 'queued':
      return SLOT_QUEUED_EXIT_CODE
    case 'unavailable':
      return SLOT_NOT_HELD_EXIT_CODE
    default:
      throw new Error(`The server gave an unknown claim outcome: ${String(result.outcome)}. Do not start the work.`)
  }
}

const EXIT_CODE_HELP = `
Exit codes:
  0   the protected work may start: the slot is granted, or the pool is disabled (not enforced)
  ${SLOT_QUEUED_EXIT_CODE}  queued. Not an error: nothing may start yet, and a message wakes you when the slot is
      granted. End your turn instead of claiming again; you keep your place in the queue
  ${SLOT_NOT_HELD_EXIT_CODE}  no slot and not queued
  1   error`

const RUN_HELP = `
Claims the pool, runs the command only once the slot is granted, renews the claim while the command
runs, and releases it when the command ends or this process is told to stop (SIGINT, SIGTERM, SIGHUP).
A claim you already hold is used, and released at the end like any other. A disabled pool is not
enforced, so the command runs without a claim.

  ficus slot run heavy-work -- bun run build
  ficus slot run heavy-work -- bash -c 'cd apps/core && bun run test src/x.test.ts'

Everything after -- is one command. Put several in bash -c '...': anything after an unquoted && or ;
runs without the slot. Run one at a time per pool: you hold one claim per pool, and the first command
to finish releases it. Keep the work in the foreground: what the command leaves running is not covered.

Give your tool call a timeout longer than the command needs. A tool timeout kills this process outright,
so the claim stays held until you release it or it expires. To stop in time, put a shorter limit in
front: timeout 50m ficus slot run heavy-work -- bun run build

If the claim is lost while the command runs (it expired or was released elsewhere), the command is
stopped: SIGTERM, then SIGKILL after 10 seconds. A server that does not answer is not a loss: the
command keeps running and renewal is retried.

Exit codes:
  the command's own exit code (128 + the signal number when a signal ended it), or
  ${SLOT_QUEUED_EXIT_CODE}  queued, and the command was not started. Not an error: end your turn, and run the same
      command again when the grant wakes you
  ${SLOT_NOT_HELD_EXIT_CODE}  the claim was lost: the command was stopped, or not started
  126, 127  the command could not be started
  1   error, and the command was not started
A command can use these codes itself; messages on stderr starting with [ficus slot run] say which it was.`

export function renderSlotAcquire(result: SlotAcquireResponse, squadId: string, forRun = false): string {
  if (result.outcome === 'disabled') {
    return `${result.message}\nYOU DO NOT OWN CAPACITY AND ARE NOT QUEUED. The pool is not enforced while disabled.`
  }
  if (result.outcome === 'unavailable') {
    return `${result.message}\nSubscribe: ficus slot subscribe ${result.pool.key} --squad ${squadId}`
  }
  if (result.outcome === 'queued') {
    return [
      result.message,
      `${SLOT_QUEUED_HEADLINE} This is not an error. YOU DO NOT OWN CAPACITY YET. Nothing this pool protects may start.`,
      ...(forRun ? ['The command was not started.'] : []),
      'Do not claim again or poll: you keep your place in the queue. End your turn, and a message wakes you when the slot is granted.',
      ...(forRun ? ['Then run this same command again; it uses the claim you were granted.'] : []),
      `Exit code ${SLOT_QUEUED_EXIT_CODE} means queued, so a command chained with && does not run.`,
      `Waiter ID: ${result.waiter!.id}`,
      `Unsubscribe: ficus slot unsubscribe ${result.waiter!.id}`,
    ].join('\n')
  }
  return [
    result.message,
    'YOU MUST RELEASE THIS CLAIM AS SOON AS YOU ARE DONE.',
    `Claim ID: ${result.claim!.id}`,
    `Expires: ${result.claim!.expiresAt}`,
    `Release: ficus slot release ${result.claim!.id}`,
    `Renew: ficus slot renew ${result.claim!.id}`,
  ].join('\n')
}

export function renderSlotRelease(result: SlotReleaseResponse): string {
  if (result.outcome === 'released') return result.message
  return `${result.message}\nYOU NO LONGER OWN THIS SLOT CAPACITY.`
}

export function renderSlotRenew(result: SlotRenewResponse): string {
  if (result.outcome !== 'renewed') {
    return `${result.message}\nYOU NO LONGER OWN THIS SLOT CAPACITY. Do not continue protected work without a new claim.`
  }
  return [
    `Renewed claim ${result.claimId}.`,
    `Expires: ${result.expiresAt}`,
    `Release: ficus slot release ${result.claimId}`,
  ].join('\n')
}

export function renderSlotUnsubscribe(result: SlotUnsubscribeResponse): string {
  if (result.outcome === 'canceled') return result.message
  // Only warn about outstanding ownership when the granted claim is still
  // active. A released or expired claim owes nothing, and the old unconditional
  // banner sent callers to release a claim that no longer existed. An older
  // server omits claimStatus; treat that as active so the warning is never lost.
  if ((result.claimStatus ?? 'active') !== 'active') {
    return `${result.message}\nYOU NO LONGER OWN THIS SLOT CAPACITY.`
  }
  return [
    result.message,
    'YOU OWN A LIVE CLAIM AND MUST RELEASE IT AS SOON AS YOU ARE DONE.',
    `Claim ID: ${result.claimId}`,
    `Release: ficus slot release ${result.claimId}`,
  ].join('\n')
}

/**
 * Administration mutations return an explicit outcome/message envelope. Never
 * infer success from HTTP 2xx or a bare pool object shape.
 */
function requireSlotMutationResponse(result: SlotPoolMutationResponse): SlotPoolMutationResponse {
  if (!result || typeof result !== 'object' || typeof (result as SlotPoolMutationResponse).outcome !== 'string') {
    throw new Error('Slot administration response is missing its outcome contract.')
  }
  return result
}

async function run(action: () => Promise<void>): Promise<void> {
  try {
    await action()
  } catch (error) {
    outputError(error as Error)
  }
}

export function registerSlotCommands(program: Command, dependencies = defaultDependencies): void {
  const { apiDelete, apiGet, apiPatch, apiPost, output } = dependencies
  const setExitCode =
    dependencies.setExitCode ??
    ((code: number) => {
      process.exitCode = code
    })
  const slot = program.command('slot').description('Coordinate squad-scoped capacity slots')
  // Without this, `slot` itself consumes the `--` of `slot run <key> -- <command> --flag`, and the
  // command's own flags are then read as flags of `run`.
  slot.enablePositionalOptions()

  withSquad(slot.command('list [key]').description('List slot pools or show one pool')).action(
    (key: string | undefined, options: SlotOptions) =>
      run(async () => {
        const squadId = resolveSlotSquadId(options.squad)
        const result = await apiGet<SlotPoolProjection | SlotPoolProjection[]>(
          path(squadId, key ? `/${segment(key)}` : '')
        )
        output(result, renderSlotPools(result, squadId))
      })
  )

  withSquad(slot.command('history <key>').description('Show paginated terminal slot history'))
    .option('--limit <n>', 'History page size (1-100)')
    .option('--cursor <opaque>', 'Continue from an earlier history page')
    .action((key: string, options: SlotOptions & { limit?: string; cursor?: string }) =>
      run(async () => {
        const squadId = resolveSlotSquadId(options.squad)
        const limit = options.limit ? parseSlotHistoryLimit(options.limit) : DEFAULT_HISTORY_LIMIT
        const query = new URLSearchParams()
        if (options.limit) query.set('limit', String(limit))
        if (options.cursor) query.set('cursor', options.cursor)
        const suffix = query.size > 0 ? `?${query.toString()}` : ''
        const result = await apiGet<SlotHistoryPage>(path(squadId, `/${segment(key)}/history${suffix}`))
        output(result, renderSlotHistory(result, key, squadId, limit))
      })
    )

  withSquad(slot.command('register <key>').description('Register a slot pool'))
    .option('--capacity <n|host>', "Pool capacity, or 'host' for no cap of its own (follows the machine host budget)")
    .option('--timeout <duration>', 'Claim timeout')
    .option('--usage <text>', 'Usage guidance published to every agent prompt (what it protects, when to claim)')
    .option(
      '--host-shared',
      "Also draw on the machine host's slot budget, shared with every squad on that machine (the default)"
    )
    .option(
      '--no-host-shared',
      'Limit the pool by its own capacity only: for pools that protect something other than box memory or CPU'
    )
    .action(
      (
        key: string,
        options: SlotOptions & { capacity?: string; timeout?: string; usage?: string; hostShared?: boolean }
      ) =>
        run(async () => {
          const squadId = resolveSlotSquadId(options.squad)
          const usage = options.usage === undefined ? undefined : parseSlotUsage(options.usage)
          const result = requireSlotMutationResponse(
            await apiPost<SlotPoolMutationResponse>(path(squadId), {
              key,
              ...(options.capacity ? slotCapacityFields(options.capacity) : {}),
              ...(options.timeout ? { claimTimeoutMs: parseSlotDuration(options.timeout) } : {}),
              ...(usage ? { usage } : {}),
              ...(options.hostShared === undefined ? {} : { hostShared: options.hostShared }),
            })
          )
          output(result, result.message)
        })
    )

  withSquad(slot.command('update <key>').description('Update a slot pool; omitted settings are unchanged'))
    .option('--capacity <n|host>', "Pool capacity, or 'host' for no cap of its own (follows the machine host budget)")
    .option('--timeout <duration>', 'Claim timeout')
    .option('--usage <text>', 'Replace the usage guidance ("" clears it)')
    .option('--clear-usage', 'Remove the usage guidance')
    .option('--host-shared', "Also draw on the machine host's slot budget, shared with every squad on that machine")
    .option('--no-host-shared', 'Stop drawing on the machine host budget: only the pool capacity limits it')
    .option('--rename <key>', 'Give the pool a new key; its claims, waiters and history stay with it')
    .action(
      (
        key: string,
        options: SlotOptions & {
          capacity?: string
          timeout?: string
          usage?: string
          clearUsage?: boolean
          hostShared?: boolean
          rename?: string
        }
      ) =>
        run(async () => {
          if (options.clearUsage && options.usage !== undefined) {
            throw new Error('Pass either --usage or --clear-usage, not both.')
          }
          if (
            !options.capacity &&
            !options.timeout &&
            options.usage === undefined &&
            !options.clearUsage &&
            options.hostShared === undefined &&
            !options.rename
          ) {
            throw new Error(
              'Pass --capacity, --timeout, --usage, --clear-usage, --host-shared, --no-host-shared, or --rename.'
            )
          }
          const squadId = resolveSlotSquadId(options.squad)
          const usage = options.clearUsage
            ? null
            : options.usage === undefined
              ? undefined
              : parseSlotUsage(options.usage)
          const result = requireSlotMutationResponse(
            await apiPatch<SlotPoolMutationResponse>(path(squadId, `/${segment(key)}`), {
              ...(options.rename ? { key: options.rename.trim().toLowerCase() } : {}),
              ...(options.capacity ? slotCapacityFields(options.capacity) : {}),
              ...(options.timeout ? { claimTimeoutMs: parseSlotDuration(options.timeout) } : {}),
              // Blank guidance clears it, the same as --clear-usage.
              ...(usage === undefined ? {} : { usage: usage || null }),
              ...(options.hostShared === undefined ? {} : { hostShared: options.hostShared }),
            })
          )
          output(result, result.message)
        })
    )

  for (const [name, enabled, description] of [
    ['disable', false, 'Stop enforcing a pool: cancel and notify its waiters, keep its configuration'],
    ['enable', true, 'Resume enforcing a disabled pool with its saved configuration'],
  ] as const) {
    withSquad(slot.command(`${name} <key>`).description(description)).action((key: string, options: SlotOptions) =>
      run(async () => {
        const squadId = resolveSlotSquadId(options.squad)
        const result = requireSlotMutationResponse(
          await apiPatch<SlotPoolMutationResponse>(path(squadId, `/${segment(key)}`), { enabled })
        )
        output(result, result.message)
      })
    )
  }

  withSquad(slot.command('unregister <key>').description('Unregister an empty slot pool')).action(
    (key: string, options: SlotOptions) =>
      run(async () => {
        const squadId = resolveSlotSquadId(options.squad)
        const result = requireSlotMutationResponse(
          await apiDelete<SlotPoolMutationResponse>(path(squadId, `/${segment(key)}`))
        )
        output(result, result.message)
      })
  )

  withSquad(
    slot
      .command('claim <key>')
      .description('Claim capacity, queueing when none is free')
      .option('--no-subscribe', 'Fail immediately instead of queueing when no capacity is available')
      .addHelpText('after', EXIT_CODE_HELP)
  ).action((key: string, options: SlotOptions & { subscribe?: boolean }) =>
    run(async () => {
      const squadId = resolveSlotSquadId(options.squad)
      // commander sets subscribe=false for --no-subscribe; the flag is only sent
      // when opting out, so older servers keep their queueing default.
      const query = options.subscribe === false ? '?subscribe=false' : ''
      const result = await apiPost<SlotAcquireResponse>(path(squadId, `/${segment(key)}/claims${query}`), {})
      const exitCode = slotAcquireExitCode(result)
      output(result, renderSlotAcquire(result, squadId))
      setExitCode(exitCode)
    })
  )

  withSquad(
    slot
      .command('run <key> <command...>')
      .usage('[options] <key> -- <command> [args...]')
      .description('Run a command under a granted claim, renewing it meanwhile and releasing it afterwards')
      .addHelpText('after', RUN_HELP)
  ).action((key: string, command: string[], options: SlotOptions) =>
    run(async () => {
      const squadId = resolveSlotSquadId(options.squad)
      const runner = dependencies.runner ?? systemSlotRunDependencies
      // Caught from before the claim is sent, so that a claim granted meanwhile is still released.
      const signals = catchSignals(runner)
      try {
        const result = await apiPost<SlotAcquireResponse>(
          path(squadId, `/${segment(key)}/claims`),
          {},
          { timeoutMs: CLAIM_TIMEOUT_MS }
        ).catch((error: Error) => {
          throw new Error(
            `${error.message} The command was not started. Check for a claim with: ficus slot list ${key}`
          )
        })
        if (slotAcquireExitCode(result) !== 0) {
          output(result, renderSlotAcquire(result, squadId, true))
          return setExitCode(slotAcquireExitCode(result))
        }
        if (result.outcome === 'disabled') runner.note(`${result.message} Running the command without a claim.`)
        setExitCode(
          await runCommandWithClaim(
            { key, command, claimPath: (id) => resourcePath(`/claims/${segment(id)}`), quiet: isQuietMode() },
            result.outcome === 'granted' ? result.claim! : undefined,
            signals,
            { ...runner, apiPost, apiDelete }
          )
        )
      } finally {
        signals.stop()
      }
    })
  )

  slot
    .command('renew <claim-id>')
    .description('Renew an active claim')
    .action((claimId: string) =>
      run(async () => {
        const result = await apiPost<SlotRenewResponse>(resourcePath(`/claims/${segment(claimId)}/renew`), {})
        output(result, renderSlotRenew(result))
      })
    )

  slot
    .command('release <claim-id>')
    .description('Release a claim')
    .action((claimId: string) =>
      run(async () => {
        const result = await apiDelete<SlotReleaseResponse>(resourcePath(`/claims/${segment(claimId)}`))
        output(result, renderSlotRelease(result))
      })
    )

  withSquad(
    slot
      .command('subscribe <key>')
      .description('Join the durable priority-ordered wait queue')
      .addHelpText('after', EXIT_CODE_HELP)
  ).action((key: string, options: SlotOptions) =>
    run(async () => {
      const squadId = resolveSlotSquadId(options.squad)
      const result = await apiPost<SlotAcquireResponse>(path(squadId, `/${segment(key)}/waiters`), {})
      const exitCode = slotAcquireExitCode(result)
      output(result, renderSlotAcquire(result, squadId))
      setExitCode(exitCode)
    })
  )

  slot
    .command('unsubscribe <waiter-id>')
    .description('Cancel a queued waiter')
    .action((waiterId: string) =>
      run(async () => {
        const result = await apiDelete<SlotUnsubscribeResponse>(resourcePath(`/waiters/${segment(waiterId)}`))
        output(result, renderSlotUnsubscribe(result))
      })
    )
}
