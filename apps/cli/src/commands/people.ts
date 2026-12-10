/**
 * `ficus squad people` and `ficus user activity`: what a person has been working on, from the squad
 * People data (docs/wiki/squad-people.md). Both read stored summaries and timelines only; neither
 * needs the user directory (users:read), so a person is found by id or by the names the caller can
 * already see in the squads it reads.
 */
import {
  isPersonUserId,
  parseSquadPeopleWindow,
  SQUAD_PEOPLE_WINDOWS,
  type ActivePeopleResponse,
  type PersonActivityResponse,
  type SquadPeopleResponse,
  type SquadPeopleWindow,
  type SquadPerson,
  type SquadPersonTimelineItem,
} from '@ficus/shared'
import { apiGet } from '../client'
import { isJsonMode, output } from '../output'

/** Timeline rows printed per person outside JSON mode. */
export const PRINTED_TIMELINE_ROWS = 10

export const WINDOW_OPTION_DESCRIPTION = `Time window: ${SQUAD_PEOPLE_WINDOWS.join(', ')} (default 7d)`

export function parseWindowOption(value: string | undefined): SquadPeopleWindow {
  if (value === undefined) return '7d'
  const window = parseSquadPeopleWindow(value)
  if (!window) throw new Error(`Invalid --window: ${value}. Use one of ${SQUAD_PEOPLE_WINDOWS.join(', ')}`)
  return window
}

interface NamedPerson {
  userId: string
  name: string
}

const windowWords: Record<SquadPeopleWindow, string> = {
  '24h': 'last 24 hours',
  '7d': 'last 7 days',
  '30d': 'last 30 days',
}

/**
 * The person `ref` names among `people`: a full user id, an exact name (case-insensitive), a unique
 * id prefix, or a unique part of a name. Throws with the candidates when it is ambiguous.
 */
export function matchPerson<T extends NamedPerson>(people: readonly T[], ref: string, where: string): T {
  const needle = ref.trim().toLowerCase()
  if (!needle) throw new Error('Name a person by user id or name')
  const ambiguous = (matches: readonly T[]) =>
    new Error(
      `"${ref}" matches ${matches.length} people ${where}: ` +
        matches.map((person) => `${person.name} (${person.userId})`).join(', ') +
        '. Use the user id.'
    )
  const byId = people.find((person) => person.userId.toLowerCase() === needle)
  if (byId) return byId
  const exact = people.filter((person) => person.name.toLowerCase() === needle)
  if (exact.length === 1) return exact[0]
  if (exact.length > 1) throw ambiguous(exact)
  if (/^[0-9a-f-]{4,}$/.test(needle)) {
    const byPrefix = people.filter((person) => person.userId.toLowerCase().startsWith(needle))
    if (byPrefix.length === 1) return byPrefix[0]
    if (byPrefix.length > 1) throw ambiguous(byPrefix)
  }
  const partial = people.filter((person) => person.name.toLowerCase().includes(needle))
  if (partial.length === 1) return partial[0]
  if (partial.length > 1) throw ambiguous(partial)
  throw new Error(`No one matching "${ref}" was active ${where}. Try a longer --window or the user id.`)
}

function agentLabel(item: SquadPersonTimelineItem): string {
  const agent = item.agent
  if (!agent) return 'an agent'
  const label = agent.name || agent.purpose
  return label ? `${agent.agentTypeId} "${label}"` : agent.agentTypeId
}

function streamLabel(item: SquadPersonTimelineItem): string {
  return item.workStream ? `#${item.workStream.number} ${item.workStream.title}` : 'a work stream'
}

/** One timeline row in words: "2 messages with consultant "Fern"", "approved a review on #12 ...". */
export function describeTimelineItem(item: SquadPersonTimelineItem): string {
  switch (item.kind) {
    case 'chat':
      return `${item.count} message${item.count === 1 ? '' : 's'} with ${agentLabel(item)}`
    case 'question_answered':
      return `answered a question from ${agentLabel(item)}${item.workStream ? ` on ${streamLabel(item)}` : ''}`
    case 'question_dismissed':
      return `dismissed a question from ${agentLabel(item)}${item.workStream ? ` on ${streamLabel(item)}` : ''}`
    case 'input_provided':
      return `provided input on ${streamLabel(item)}`
    case 'review_approved':
      return `approved a review on ${streamLabel(item)}`
    case 'work_started':
      return `started ${streamLabel(item)}`
    case 'recovery_decision':
      return `decided a recovery${item.detail ? ` (${item.detail})` : ''} for ${agentLabel(item)}`
    case 'github_feedback_decision':
      return `decided on GitHub feedback${item.detail ? ` (${item.detail})` : ''}`
    default:
      return item.kind
  }
}

const shortTime = (iso: string) => iso.slice(0, 16).replace('T', ' ')

/** A person's summary first, then counts and a compact timeline, indented by `indent`. */
export function formatPerson(person: SquadPerson, summariesEnabled: boolean, indent = ''): string[] {
  const summary = person.summary
    ? person.summary.text
    : summariesEnabled
      ? '(no summary yet)'
      : '(summaries are switched off on this instance)'
  const { chats, answers, reviews, started } = person.counts
  const lines = [
    `${indent}Summary: ${summary}`,
    `${indent}Last active ${shortTime(person.lastActiveAt)} UTC · ${chats} chats, ${answers} answers, ${reviews} reviews, ${started} started`,
    `${indent}Timeline:`,
    ...person.timeline
      .slice(0, PRINTED_TIMELINE_ROWS)
      .map((item) => `${indent}  ${shortTime(item.at)}  ${describeTimelineItem(item)}`),
  ]
  const hidden = person.timeline.length - PRINTED_TIMELINE_ROWS
  if (hidden > 0) lines.push(`${indent}  … ${hidden} more (use --json for all)`)
  return lines
}

/** `ficus squad people <squad> [--user <person>] [--window]`. */
export async function squadPeopleCommand(squadId: string, options: { user?: string; window?: string }): Promise<void> {
  const window = parseWindowOption(options.window)
  const base = `/api/squads/${encodeURIComponent(squadId)}/people?window=${window}`
  const ref = options.user?.trim()
  let body: SquadPeopleResponse
  if (ref && isPersonUserId(ref)) body = await apiGet<SquadPeopleResponse>(`${base}&user=${ref.toLowerCase()}`)
  else {
    body = await apiGet<SquadPeopleResponse>(base)
    if (ref) body = { ...body, people: [matchPerson(body.people, ref, `in this squad in the ${windowWords[window]}`)] }
  }
  if (isJsonMode()) return output(body)
  if (body.people.length === 0) {
    console.log(
      ref
        ? `${ref} did nothing in this squad in the ${windowWords[window]}.`
        : `No one was active in this squad in the ${windowWords[window]}.`
    )
    return
  }
  const blocks = body.people.map((person) =>
    [`${person.name} (${person.userId})`, ...formatPerson(person, body.summariesEnabled, '  ')].join('\n')
  )
  console.log(blocks.join('\n\n'))
}

/** `ficus user activity <person> [--window]`. */
export async function userActivityCommand(ref: string, options: { window?: string }): Promise<void> {
  const window = parseWindowOption(options.window)
  let userId = ref.trim()
  if (!isPersonUserId(userId)) {
    const active = await apiGet<ActivePeopleResponse>(`/api/activity/people?window=${window}`)
    userId = matchPerson(active.people, ref, `in the squads you can read in the ${windowWords[window]}`).userId
  }
  const body = await apiGet<PersonActivityResponse>(`/api/activity/people/${userId.toLowerCase()}?window=${window}`)
  if (isJsonMode()) return output(body)
  if (body.squads.length === 0) {
    console.log(`${body.name ?? ref} did nothing in the squads you can read in the ${windowWords[window]}.`)
    return
  }
  const header = `${body.name ?? ref} (${body.userId}), ${windowWords[window]}, ${body.squads.length} squad${
    body.squads.length === 1 ? '' : 's'
  }`
  const blocks = body.squads.map((entry) =>
    [`Squad ${entry.squadName} (${entry.squadId})`, ...formatPerson(entry.person, body.summariesEnabled, '  ')].join(
      '\n'
    )
  )
  console.log([header, ...blocks].join('\n\n'))
}
