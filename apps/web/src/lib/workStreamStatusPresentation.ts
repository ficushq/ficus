import {
  codeHostDeliveryLabel,
  DELIVERY_STATUS_LABELS,
  MERGE_REVIEW_STATUS_LABEL,
  MANUAL_WAIT_ACTOR_STATE,
  selectWorkStreamPresentationState,
  workStreamWaitActor,
  workStreamSecondaryDeliveryLabel,
  workStreamWaitDisplayType,
  WORK_STREAM_STATUS_ROLE,
  type WorkStreamWaitActor,
  type WorkStreamWaitDisplayFacts,
  type WorkStreamWaitType,
  type WorkStreamDeliveryExplanation,
  type WorkStreamPresentationFacts,
  type WorkStreamPresentationState,
  workStreamSlotWaitLabel,
  workStreamDeliveryLabel,
  workStreamDeliveryHoldLabel,
  type StatusRole,
  type PendingAction,
  type WorkStreamActionData,
  type WorkStreamDeliveryActionData,
} from '@ficus/shared'
import { webStatus } from './statusPresentation'

// Merged label/color maps covering BOTH stored statuses (queued/active/done/canceled) and derived
// display states (in_progress/in_review/waiting_on_answer/waiting_on_dependency/blocked/idle). The
// key spaces overlap on queued/done/canceled, which share the same label either way.
export const WS_STATUS_LABELS: Record<WorkStreamPresentationState, string> = {
  ...DELIVERY_STATUS_LABELS,
  // Stored statuses
  queued: 'Queued',
  active: 'Active',
  done: 'Done',
  canceled: 'Canceled',
  // Derived display states
  in_progress: 'In Progress',
  in_review: 'In Review',
  waiting_on_answer: 'Waiting on Answer',
  waiting_on_dependency: 'Waiting on Dependency',
  // Manual waits by actor: `blocked` is the human one (Needs you).
  waiting_on_owner: 'Waiting on Owner',
  waiting_on_manager: 'Waiting on Manager',
  blocked: 'Blocked',
  idle: 'Idle',
  waiting_for_slot: 'Waiting for slot',
  monitoring: 'Monitoring',
  execution_failed: 'Execution Failed',
  paused: 'Paused',
}

/** Glyph per state; always paired with the role color and the state label so color is never the only cue. */
export const WS_STATUS_ICONS: Record<WorkStreamPresentationState, string> = {
  delivery_approval: '◎',
  delivery_review: '◎',
  delivery_merge: '◎',
  delivery_external: '⧗',
  delivery_setup: '⊘',
  delivery_failure: '✖',
  active: '●',
  in_progress: '●',
  in_review: '◎',
  waiting_on_answer: '?',
  waiting_on_dependency: '⧗',
  waiting_on_owner: '⧗',
  waiting_on_manager: '⧗',
  waiting_for_slot: '⧗',
  monitoring: '◉',
  blocked: '⊘',
  idle: '○',
  execution_failed: '✖',
  paused: 'Ⅱ',
  queued: '○',
  done: '✓',
  canceled: '×',
}

export const WS_STATUS_BADGE_COLORS: Record<WorkStreamPresentationState, StatusRole> = {
  delivery_approval: webStatus(WORK_STREAM_STATUS_ROLE.delivery_approval).badgeColor,
  delivery_review: webStatus(WORK_STREAM_STATUS_ROLE.delivery_review).badgeColor,
  delivery_merge: webStatus(WORK_STREAM_STATUS_ROLE.delivery_merge).badgeColor,
  delivery_external: webStatus(WORK_STREAM_STATUS_ROLE.delivery_external).badgeColor,
  delivery_failure: webStatus(WORK_STREAM_STATUS_ROLE.delivery_failure).badgeColor,
  delivery_setup: webStatus(WORK_STREAM_STATUS_ROLE.delivery_setup).badgeColor,
  queued: webStatus(WORK_STREAM_STATUS_ROLE.queued).badgeColor,
  active: webStatus(WORK_STREAM_STATUS_ROLE.active).badgeColor,
  done: webStatus(WORK_STREAM_STATUS_ROLE.done).badgeColor,
  canceled: webStatus(WORK_STREAM_STATUS_ROLE.canceled).badgeColor,
  in_progress: webStatus(WORK_STREAM_STATUS_ROLE.in_progress).badgeColor,
  in_review: webStatus(WORK_STREAM_STATUS_ROLE.in_review).badgeColor,
  waiting_on_answer: webStatus(WORK_STREAM_STATUS_ROLE.waiting_on_answer).badgeColor,
  waiting_on_dependency: webStatus(WORK_STREAM_STATUS_ROLE.waiting_on_dependency).badgeColor,
  waiting_on_owner: webStatus(WORK_STREAM_STATUS_ROLE.waiting_on_owner).badgeColor,
  waiting_on_manager: webStatus(WORK_STREAM_STATUS_ROLE.waiting_on_manager).badgeColor,
  blocked: webStatus(WORK_STREAM_STATUS_ROLE.blocked).badgeColor,
  waiting_for_slot: webStatus(WORK_STREAM_STATUS_ROLE.waiting_for_slot).badgeColor,
  monitoring: webStatus(WORK_STREAM_STATUS_ROLE.monitoring).badgeColor,
  idle: webStatus(WORK_STREAM_STATUS_ROLE.idle).badgeColor,
  execution_failed: webStatus(WORK_STREAM_STATUS_ROLE.execution_failed).badgeColor,
  paused: webStatus(WORK_STREAM_STATUS_ROLE.paused).badgeColor,
}

export const getWsDisplayState = selectWorkStreamPresentationState

/** Compatibility export; label policy is shared with native consumers. */
export function externalDeliveryLabel(explanation?: WorkStreamDeliveryExplanation): string | null {
  return codeHostDeliveryLabel({ kind: 'external', explanation })
}

/**
 * Refine only the selected delivery state (a code-host reason, or a merge review); waits/pause/failures
 * keep their precedence.
 */
export function workStreamStatusLabel(workStream: WorkStreamPresentationFacts): string {
  const state = getWsDisplayState(workStream)
  if (state.startsWith('delivery_')) return workStreamDeliveryLabel(workStream.delivery) ?? WS_STATUS_LABELS[state]
  // A delivery held by a dependency names it, by number ("Waiting on" and the stream reference).
  if (state === 'waiting_on_dependency')
    return workStreamDeliveryHoldLabel(workStream.deliveryHeldBy) ?? WS_STATUS_LABELS[state]
  if (state === 'waiting_for_slot') return workStreamSlotWaitLabel(workStream.slotWait)
  return WS_STATUS_LABELS[state]
}

/**
 * Badge text/color for one wait: open manual waits are labeled by who must act.
 * A resolved wait (`history`) keeps its type label, naming a non-human actor.
 */
export function workStreamWaitBadge(
  wait: WorkStreamWaitDisplayFacts,
  opts: { history?: boolean } = {}
): { label: string; color: StatusRole } {
  const type = workStreamWaitDisplayType(wait)
  if (type === 'manual') {
    const actor = workStreamWaitActor(wait)
    const label = opts.history
      ? `${WAIT_TYPE_LABELS.manual}${actor === 'human' ? '' : ` · ${MANUAL_WAIT_ACTOR_NAMES[actor]}`}`
      : MANUAL_WAIT_ACTOR_LABELS[actor]
    return { label, color: MANUAL_WAIT_ACTOR_BADGE_COLORS[actor] }
  }
  return { label: WAIT_TYPE_LABELS[type], color: WAIT_TYPE_BADGE_COLORS[type] }
}

const MANUAL_WAIT_ACTOR_NAMES: Record<WorkStreamWaitActor, string> = {
  human: 'Human',
  owner: 'Owner',
  manager: 'Manager',
}

const WAIT_TYPE_LABELS: Record<WorkStreamWaitType, string> = {
  dependency: 'Dependency',
  question: 'Question',
  review: 'Review',
  manual: 'Manual',
}

const WAIT_TYPE_BADGE_COLORS: Record<WorkStreamWaitType, StatusRole> = {
  dependency: 'externalWait',
  question: 'humanWait',
  review: 'review',
  manual: 'attention',
}

export const MANUAL_WAIT_ACTOR_LABELS: Record<WorkStreamWaitActor, string> = {
  human: 'Needs you',
  owner: WS_STATUS_LABELS[MANUAL_WAIT_ACTOR_STATE.owner],
  manager: WS_STATUS_LABELS[MANUAL_WAIT_ACTOR_STATE.manager],
}

const MANUAL_WAIT_ACTOR_BADGE_COLORS: Record<WorkStreamWaitActor, StatusRole> = {
  human: WS_STATUS_BADGE_COLORS[MANUAL_WAIT_ACTOR_STATE.human],
  owner: WS_STATUS_BADGE_COLORS[MANUAL_WAIT_ACTOR_STATE.owner],
  manager: WS_STATUS_BADGE_COLORS[MANUAL_WAIT_ACTOR_STATE.manager],
}

/**
 * The state a work-stream pending action presents, chosen from the same facts
 * and vocabulary as the stream's row so one stream looks the same in Needs you
 * and in the work list. A workflow human-approval/decision gate is stored as a
 * manual wait but presents as `in_review`; the final delivery approval presents
 * as `delivery_approval`; other manual waits a person must clear stay `blocked`.
 * Returns null for actions that are not about a work stream.
 */
export function workStreamActionPresentationState(action: PendingAction): WorkStreamPresentationState | null {
  switch (action.type) {
    case 'workstream-review':
      return 'in_review'
    case 'workstream-blocked': {
      const data = action.data as WorkStreamActionData
      if (workStreamWaitDisplayType(data.wait) === 'review') return 'in_review'
      if (data.deliveryApproval) return 'delivery_approval'
      return MANUAL_WAIT_ACTOR_STATE[workStreamWaitActor(data.wait)]
    }
    case 'workstream-delivery':
      return (action.data as WorkStreamDeliveryActionData).deliveryKind === 'merge'
        ? 'delivery_merge'
        : 'delivery_review'
    default:
      return null
  }
}

/**
 * The label for a work-stream pending action in `state` (from `workStreamActionPresentationState`),
 * matching its row: a merge review reads "Review Before Merge" rather than the generic delivery approval.
 */
export function workStreamActionStatusLabel(action: PendingAction, state: WorkStreamPresentationState): string {
  if (state === 'delivery_approval' && (action.data as WorkStreamActionData).mergeReview)
    return MERGE_REVIEW_STATUS_LABEL
  return WS_STATUS_LABELS[state]
}

/** Queued work with a retained wait or pause has released its admission slot. */
export function isWorkStreamParked(workStream: WorkStreamPresentationFacts): boolean {
  if (workStream.status !== 'queued') return false
  return [
    'in_review',
    'waiting_on_answer',
    'waiting_on_dependency',
    'waiting_on_owner',
    'waiting_on_manager',
    'blocked',
    'paused',
  ].includes(
    // Admission state follows retained waits/pause, independently of delivery's primary label.
    getWsDisplayState({ ...workStream, delivery: undefined, deliveryHeldBy: undefined })
  )
}

/**
 * The delivery state a row attaches to its delivery pull request while execution owns the
 * primary pill: "CI failed" in the failure color, "Awaiting CI" in the external-wait color.
 * Null whenever the primary pill already presents delivery, so the two never repeat.
 */
export function workStreamDeliveryTag(
  workStream: WorkStreamPresentationFacts
): { label: string; color: StatusRole; textClass: string } | null {
  const label = workStreamSecondaryDeliveryLabel(workStream)
  if (!label) return null
  // Without a delivery fact the label is a dependency hold: it reads in the dependency-wait color.
  const treatment = webStatus(
    workStream.delivery
      ? (WORK_STREAM_STATUS_ROLE[`delivery_${workStream.delivery.kind}`] ?? 'neutral')
      : WORK_STREAM_STATUS_ROLE.waiting_on_dependency
  )
  return { label, color: treatment.badgeColor, textClass: treatment.textClass }
}

/**
 * Which rendered pull request carries the delivery tag: the first of Core's designated
 * delivery pull requests (primary first) that the row shows, else the first delivery pull
 * request the row shows, else the first one. Null when the row shows no pull request link.
 */
export function deliveryTagPullRequestKey(
  delivery: WorkStreamPresentationFacts['delivery'],
  pullRequests: ReadonlyArray<{ key: string; number?: number; url?: string; delivery?: boolean }>
): string | null {
  const shown = pullRequests.filter((pullRequest) => pullRequest.url)
  for (const designated of delivery?.explanation?.pullRequests ?? []) {
    const match = shown.find((pullRequest) => pullRequest.number === designated.number)
    if (match) return match.key
  }
  return (shown.find((pullRequest) => pullRequest.delivery) ?? shown[0])?.key ?? null
}
