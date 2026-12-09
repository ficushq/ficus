import type { QuestionAnswerCardData } from './question-answers'

/**
 * Which kind of waiting an unfinished, unpaused work stream is in. Derived by the server, never
 * stored; the stored status stays `active` (holds capacity) or `queued` (holds none, "parked").
 *
 * - `working`: holds capacity and has work an agent could do now, or a crew execution is live.
 * - `resting`: holds capacity with nothing deliverable (it waits on someone inside its grace).
 * - `waiting_on_someone`: parked, and nothing an agent could do until someone acts.
 * - `waiting_for_capacity`: parked with work to do; it is admitted when the squad has capacity.
 */
export type WorkStreamCapacityState = 'working' | 'resting' | 'waiting_on_someone' | 'waiting_for_capacity'

export interface WorkStreamCapacity {
  state: WorkStreamCapacityState
  /** When the stream entered this state, when the server can tell; null otherwise. */
  since: string | null
  /** 1-based place among the squad's streams waiting for capacity (only `waiting_for_capacity`). */
  position?: number
  /** How many of the squad's streams are waiting for capacity (only `waiting_for_capacity`). */
  queueLength?: number
  /** Updates recorded for the stream that no agent has received yet. */
  pendingCount: number
  /** Whether the stream's flow has ever started (a parked stream that never ran has not). */
  started: boolean
}

/** What arrived for a work stream. */
export type WorkStreamArrivalKind =
  | 'answer'
  | 'wait-resolved'
  | 'person-decision'
  | 'message'
  | 'code-host-event'
  | 'merge-approval'
  | 'delivery-readiness'
  | 'assignment'

export type WorkStreamArrivalOrigin = 'person' | 'external' | 'agent' | 'system'

/**
 * `pending`: no agent has it yet. `delivered`: an agent accepted it. `handled`: the server acted
 * and no agent turn was needed. `superseded`: it went stale before delivery.
 */
export type WorkStreamArrivalState = 'pending' | 'delivered' | 'handled' | 'superseded'

/** One held item in an agent's chat: something recorded for the agent that it has not received. */
export interface AwaitingCapacityItem {
  id: string
  kind: WorkStreamArrivalKind
  origin: WorkStreamArrivalOrigin
  arrivedAt: string
  senderDisplay: string | null
  subject: string | null
  preview: string
  /** The same answer card a delivered answer shows. */
  questionAnswer?: QuestionAnswerCardData
  /** Set when the item waits for something other than capacity, in words a person is shown. */
  heldBy?: string
}

/** The held-messages line of an agent's chat: what waits for the agent's parked work stream. */
export interface AgentAwaitingCapacity {
  workStreamId: string
  workStreamNumber?: number
  capacity: WorkStreamCapacity
  /** Held items for this agent, oldest first. */
  items: AwaitingCapacityItem[]
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`
}

function place(capacity: Pick<WorkStreamCapacity, 'position' | 'queueLength'>): string {
  if (!capacity.position) return ''
  return capacity.queueLength && capacity.queueLength >= capacity.position
    ? ` (${capacity.position} of ${capacity.queueLength})`
    : ` (${capacity.position})`
}

/**
 * The capacity label for a work stream, or null when there is nothing to add to today's status
 * (it holds capacity). A stream waiting on someone keeps its wait label; this adds the marker.
 */
export function workStreamCapacityLabel(capacity: WorkStreamCapacity | null | undefined): string | null {
  if (!capacity) return null
  if (capacity.state === 'waiting_on_someone') return 'Holds no capacity'
  if (capacity.state !== 'waiting_for_capacity') return null
  const updates = capacity.pendingCount > 0 ? `, ${plural(capacity.pendingCount, 'update', 'updates')} waiting` : ''
  return `Waiting for capacity${place(capacity)}${updates}`
}

/** The one-line summary of an agent's held messages, or null when nothing is held. */
export function awaitingCapacityLine(held: AgentAwaitingCapacity | null | undefined): string | null {
  if (!held || held.items.length === 0) return null
  const what = plural(held.items.length, 'message', 'messages')
  return held.capacity.state === 'waiting_for_capacity'
    ? `${what} held until this work stream has capacity${place(held.capacity)}`
    : `${what} held until this work stream can continue`
}

const ARRIVAL_KIND_LABELS: Record<WorkStreamArrivalKind, string> = {
  answer: 'Answer',
  'wait-resolved': 'Unblock',
  'person-decision': 'Decision',
  message: 'Inbox message',
  'code-host-event': 'GitHub event',
  'merge-approval': 'Merge approval',
  'delivery-readiness': 'Pull request update',
  assignment: 'Step assignment',
}

export function workStreamArrivalKindLabel(kind: WorkStreamArrivalKind): string {
  return ARRIVAL_KIND_LABELS[kind] ?? 'Update'
}
