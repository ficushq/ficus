import { isatty } from 'tty'
import type { Command } from 'commander'
import { STORAGE_DORMANCY_EXEMPT_AGENT_TYPES, type RemoveDormantAgentsResult } from '@ficus/shared'
import { apiGet, apiPost } from '../client'
import { ApiRequestError } from '../client-errors'
import { readLine, StdinClosedError } from '../local-server/prompt'
import { output, outputError } from '../output'
import { formatAge } from './squad-storage'

/** The removal endpoint accepts at most 500 ids per request. */
const MAX_AGENTS = 500
const MIN_ID_PREFIX = 8
const REMOVE_PATH = '/api/system/storage/dormant-agents/remove'
/** Metadata keys the server writes on dormant agents (apps/core/src/entities/agent-queries.ts). */
const STORAGE_RECLAIMED_AT_KEY = 'dormantStorageReclaimedAt'
const REMOVE_NOW_DORMANT_AT_KEY = 'removeNowDormantAt'

/** The fields of GET /api/agents/:id this command reads. */
interface AgentRecord {
  id: string
  agentTypeId: string
  squadId: string | null
  parentAgentId: string | null
  status: string
  dormantAt: string | null
  metadata?: Record<string, unknown> | null
  context?: unknown
}

/** One requested agent and what removing it would do. Nothing is sent for an ineligible one. */
export interface DormantRemovalTarget {
  /** The agent's full id, or the id as typed when it could not be read. */
  id: string
  name: string | null
  agentTypeId: string | null
  squadId: string | null
  status: string | null
  dormantAt: string | null
  eligible: boolean
  /** Why it is not eligible; the same wording the server uses where the rule is the same. */
  reason?: string
  /**
   * `remove`: the agent is terminated, its personal box removed and its private folder archived.
   * `free-storage`: a channel agent's personal box is removed and its private folder archived, but
   * the agent stays dormant so a channel message can wake it.
   */
  removal?: 'remove' | 'free-storage'
  /** The personal box removal deletes, if it still exists. Subagents have none of their own. */
  box: string | null
  /** A removal was already requested for this dormancy; sending again restarts its attempts. */
  alreadyQueued?: boolean
}

export interface RemoveDormantOptions {
  dryRun?: boolean
  yes?: boolean
}

export interface RemoveDormantDeps {
  /** Ask a yes/no question. Throw when nobody can answer. */
  confirm: (question: string) => boolean
}

function dormantEpochMs(agent: AgentRecord): number | null {
  if (!agent.dormantAt) return null
  const ms = Date.parse(agent.dormantAt)
  return Number.isFinite(ms) ? ms : null
}

/** Mirrors isChannelBoundAgent in apps/core/src/entities/agent-queries.ts. */
function isChannelBound(agent: AgentRecord): boolean {
  if (agent.agentTypeId !== 'consultant' || agent.parentAgentId) return false
  const instance = (agent.context as { channelInstance?: { id?: unknown } } | null)?.channelInstance
  return typeof instance?.id === 'string' && instance.id.length > 0
}

function sameDormancy(agent: AgentRecord, key: string): boolean {
  const ms = dormantEpochMs(agent)
  const value = agent.metadata?.[key]
  return ms !== null && value !== undefined && value !== null && String(value) === String(Math.round(ms))
}

/**
 * Describe what removing this agent would do, using the same eligibility rules as the server
 * (requestDormantRemoval in apps/core/src/services/agents/cleanup.ts). This is only a preview:
 * the server re-checks every agent when the request arrives and is the authority.
 */
export function describeRemoval(agent: AgentRecord): DormantRemovalTarget {
  const name = typeof agent.metadata?.name === 'string' && agent.metadata.name ? agent.metadata.name : null
  const base = {
    id: agent.id,
    name,
    agentTypeId: agent.agentTypeId,
    squadId: agent.squadId ?? null,
    status: agent.status,
    dormantAt: agent.dormantAt ?? null,
    box: agent.parentAgentId ? null : `agent_${agent.id}`,
  }
  if (STORAGE_DORMANCY_EXEMPT_AGENT_TYPES.includes(agent.agentTypeId))
    return { ...base, eligible: false, reason: `${agent.agentTypeId} agents are not removed from here.` }
  if (agent.status !== 'dormant')
    return { ...base, eligible: false, reason: `Only dormant agents can be removed now; this one is ${agent.status}.` }
  if (dormantEpochMs(agent) === null)
    return { ...base, eligible: false, reason: 'It has no recorded dormancy start, so it cannot be removed now.' }
  const channel = isChannelBound(agent)
  if (channel && sameDormancy(agent, STORAGE_RECLAIMED_AT_KEY))
    return {
      ...base,
      eligible: false,
      reason: 'Its storage is already freed; channel agents stay dormant so a new message can wake them.',
    }
  return {
    ...base,
    eligible: true,
    removal: channel ? 'free-storage' : 'remove',
    ...(sameDormancy(agent, REMOVE_NOW_DORMANT_AT_KEY) ? { alreadyQueued: true } : {}),
  }
}

function unreadable(id: string, reason: string): DormantRemovalTarget {
  return {
    id,
    name: null,
    agentTypeId: null,
    squadId: null,
    status: null,
    dormantAt: null,
    eligible: false,
    reason,
    box: null,
  }
}

/** Check the ids locally so a typo never reaches the API. */
export function parseAgentIds(raw: string[]): string[] {
  const ids = [...new Set(raw.map((id) => id.trim()).filter(Boolean))]
  if (ids.length === 0) throw new Error('Pass at least one agent id')
  if (ids.length > MAX_AGENTS) throw new Error(`At most ${MAX_AGENTS} agents can be removed at once`)
  for (const id of ids)
    if (id.length < MIN_ID_PREFIX)
      throw new Error(`${id}: use a full agent id or an id prefix of at least ${MIN_ID_PREFIX} characters`)
  return ids
}

/** Read each agent with a normal permission-checked request and describe its removal. */
export async function loadRemovalTargets(ids: string[]): Promise<DormantRemovalTarget[]> {
  const targets = new Map<string, DormantRemovalTarget>()
  for (const id of ids) {
    let target: DormantRemovalTarget
    try {
      target = describeRemoval(await apiGet<AgentRecord>(`/api/agents/${encodeURIComponent(id)}`))
    } catch (error) {
      if (!(error instanceof ApiRequestError)) throw error
      if (error.status === 404) target = unreadable(id, 'Agent not found.')
      else if (error.status === 403) target = unreadable(id, 'You cannot read this agent, so it was not checked.')
      else throw error
    }
    // Two prefixes of the same agent count once.
    if (!targets.has(target.id)) targets.set(target.id, target)
  }
  return [...targets.values()]
}

function label(target: DormantRemovalTarget, now: number): string {
  const short = target.id.slice(0, MIN_ID_PREFIX)
  if (!target.agentTypeId) return short
  const notes = [target.agentTypeId]
  if (target.squadId) notes.push(`squad ${target.squadId.slice(0, MIN_ID_PREFIX)}`)
  notes.push(
    target.status === 'dormant' && target.dormantAt ? `dormant ${formatAge(target.dormantAt, now)}` : `${target.status}`
  )
  return `${short}${target.name ? `  ${target.name}` : ''} (${notes.join(', ')})`
}

function effects(target: DormantRemovalTarget): string[] {
  const box = target.box
    ? `Its personal box ${target.box} is removed, if it still exists, and the box's private folder (.private) is archived.`
    : 'It has no personal box of its own (it ran in its parent agent’s box).'
  const lines =
    target.removal === 'free-storage'
      ? ['Channel agent: only its storage is freed. It stays dormant, and a new channel message wakes it.', box]
      : ['The agent is terminated: it can no longer be woken. Its record and message history are kept.', box]
  if (target.alreadyQueued) lines.push('Removal was already requested; sending again restarts its attempts.')
  return lines
}

/** Human-readable preview. Nothing in it changes anything. */
export function formatRemovalPreview(targets: DormantRemovalTarget[], now = Date.now()): string {
  const eligible = targets.filter((target) => target.eligible)
  const ineligible = targets.filter((target) => !target.eligible)
  const lines: string[] = []
  if (eligible.length > 0) {
    lines.push(`Would remove ${eligible.length} dormant agent${eligible.length === 1 ? '' : 's'}:`)
    for (const target of eligible) {
      lines.push(`  ${label(target, now)}`)
      for (const line of effects(target)) lines.push(`      ${line}`)
    }
    lines.push(
      'Archived private folders are kept for the private-archive retention period (7 days by default), then deleted. Removal cannot be undone.'
    )
  }
  if (ineligible.length > 0) {
    if (lines.length > 0) lines.push('')
    lines.push(`Not eligible, so nothing is sent for ${ineligible.length === 1 ? 'it' : 'them'}:`)
    for (const target of ineligible) lines.push(`  ${label(target, now)}: ${target.reason}`)
  }
  return lines.join('\n')
}

export interface RemoveDormantRun extends RemoveDormantAgentsResult {
  dryRun: false
  agents: DormantRemovalTarget[]
}

export function formatRemovalRun(run: RemoveDormantRun): string {
  const lines: string[] = []
  if (run.accepted.length > 0) {
    lines.push(
      `Queued ${run.accepted.length} dormant agent${run.accepted.length === 1 ? '' : 's'} for removal: ${run.accepted.join(', ')}`,
      'The dormant-retention sweep removes them in the background within the next few minutes. Check with ficus agent get <id>; a removed agent shows status terminated.'
    )
  }
  if (run.skipped.length > 0) {
    lines.push(`Not removed (${run.skipped.length}):`)
    for (const skipped of run.skipped) lines.push(`  ${skipped.id}: ${skipped.reason}`)
  }
  return lines.join('\n')
}

/** Make a forbidden response name the permission, instead of a bare status. */
export function explainRemoveDormantError(error: unknown): Error {
  if (error instanceof ApiRequestError && error.status === 403)
    return new Error('Forbidden: removing dormant agents needs the instance-wide system:cleanup permission')
  return error instanceof Error ? error : new Error(String(error))
}

/** Default confirmation: only a person at a terminal can say yes; anything else must pass --yes. */
export function confirmRemovalOnTerminal(question: string, interactive = isatty(0)): boolean {
  if (!interactive)
    throw new Error(
      'Refusing to remove dormant agents without confirmation: pass --yes (no terminal to ask on), or --dry-run to preview'
    )
  try {
    // stderr, so --json output on stdout stays parseable.
    const answer = readLine(`${question} [y/N] `, 2).trim().toLowerCase()
    return answer === 'y' || answer === 'yes'
  } catch (error) {
    if (error instanceof StdinClosedError) return false
    throw error
  }
}

function skippedLocally(targets: DormantRemovalTarget[]): Array<{ id: string; reason: string }> {
  return targets.filter((target) => !target.eligible).map((target) => ({ id: target.id, reason: target.reason! }))
}

/**
 * Preview (--dry-run) or, after a confirmation, request removal of dormant agents through
 * POST /api/system/storage/dormant-agents/remove (system:cleanup). Only agents the preview found
 * eligible are sent; the server re-checks each one. Returns the process exit code: non-zero when
 * any requested agent is not (or would not be) removed.
 */
export async function runRemoveDormant(
  rawIds: string[],
  options: RemoveDormantOptions,
  deps: RemoveDormantDeps = { confirm: confirmRemovalOnTerminal }
): Promise<number> {
  if (options.yes && options.dryRun) throw new Error('--yes does not apply to --dry-run, which never removes anything')
  const targets = await loadRemovalTargets(parseAgentIds(rawIds))
  const eligible = targets.filter((target) => target.eligible)
  const preview = formatRemovalPreview(targets)
  const allEligible = eligible.length === targets.length

  if (options.dryRun) {
    const hint =
      eligible.length > 0 ? '\nDry run; nothing was changed. Run again without --dry-run to remove them.' : ''
    output({ dryRun: true, agents: targets }, preview + hint)
    return allEligible ? 0 : 1
  }
  if (eligible.length === 0) {
    throw new Error(`Nothing to remove; no agent was changed.\n${preview}`)
  }
  if (!options.yes) {
    process.stderr.write(`${preview}\n`)
    const count = `${eligible.length} dormant agent${eligible.length === 1 ? '' : 's'}`
    if (!deps.confirm(`Remove ${count}? This cannot be undone.`)) {
      output({ dryRun: false, aborted: true, agents: targets }, 'Aborted; nothing was changed.')
      return 0
    }
  }
  let result: RemoveDormantAgentsResult
  try {
    result = await apiPost<RemoveDormantAgentsResult>(REMOVE_PATH, { agentIds: eligible.map((target) => target.id) })
  } catch (error) {
    throw explainRemoveDormantError(error)
  }
  const run: RemoveDormantRun = {
    dryRun: false,
    agents: targets,
    accepted: result.accepted,
    skipped: [...skippedLocally(targets), ...result.skipped],
  }
  output(run, formatRemovalRun(run))
  return run.skipped.length > 0 ? 1 : 0
}

export function registerAgentRemoveDormantCommand(agent: Command): void {
  agent
    .command('remove-dormant <agent-id...>')
    .description(
      'Remove dormant agents and their boxes now instead of after dormant retention (requires system:cleanup)'
    )
    .option('--dry-run', 'Show what would be removed and change nothing')
    .option('-y, --yes', 'Skip the confirmation prompt (required without a terminal)')
    .addHelpText(
      'after',
      '\nPass full agent ids or id prefixes of at least 8 characters.\n' +
        'Removing an agent terminates it (its record and message history are kept), removes its personal box\n' +
        '(agent_<id>) and archives the box’s .private folder. A channel consultant only has its storage freed\n' +
        'and stays dormant so a channel message can wake it. Managers and assistants are never removed here.\n' +
        'The server queues accepted agents and the dormant-retention sweep removes them in the background.\n' +
        'Exits non-zero when any requested agent is not eligible or was not accepted.\n' +
        'Use this for squad agents that ficus agent delete and ficus squad unspawn refuse because they are dormant.'
    )
    .action(async (ids: string[], options: RemoveDormantOptions) => {
      try {
        const code = await runRemoveDormant(ids, options)
        if (code !== 0) process.exitCode = code
      } catch (error) {
        outputError(error as Error)
      }
    })
}
