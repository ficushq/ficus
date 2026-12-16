import { isWorkflowHumanGateWait, workflowReviewBlockingWaits } from './workflow-review-waits'
import type {
  AgentStatus,
  ExecutionStatus,
  SandboxRuntimeState,
  SandboxToolchainStatus,
  WorkStreamDerivedState,
  WorkStreamSlotWait,
  WorkStreamStatus,
  WorkStreamWaitActor,
  WorkStreamWaitType,
} from './types'
import { workStreamWaitActor } from './types'

/** Platform-neutral meanings used by web, mobile, and native adapters. */
export type StatusRole =
  'progress' | 'queue' | 'review' | 'humanWait' | 'externalWait' | 'attention' | 'danger' | 'success' | 'neutral'

export type AgentPresentationState = AgentStatus | 'offline'
export type DeliveryPresentationKind = 'approval' | 'review' | 'merge' | 'external' | 'setup' | 'failure'

export const DELIVERY_STATUS_LABELS = {
  delivery_approval: 'Approve Delivery',
  delivery_review: 'Review Pull Request',
  delivery_merge: 'Merge Pull Request',
  delivery_external: 'Awaiting Code Host',
  delivery_setup: 'Delivery Setup Required',
  delivery_failure: 'Delivery Changes Required',
} as const satisfies Record<`delivery_${DeliveryPresentationKind}`, string>

/** One designated delivery pull request in the server's delivery view, primary first. */
export interface WorkStreamDeliveryPullRequestFact {
  number: number
  /** Open unless a merge or close is positively observed. */
  state: 'open' | 'merged' | 'closed'
}

/** Provider gate facts for one delivery pull request, as last observed. */
export interface WorkStreamDeliveryGateFacts {
  mergeState?: string
  checksState?: 'success' | 'failure' | 'pending' | 'unknown'
  reviewDecision?: 'required' | 'approved' | 'changes_requested' | 'unknown'
  draft?: boolean
  pendingHumanReview?: boolean
}

/** Presentation-only reason selected by Core from the canonical winning PR's evidence.
 * Never grants approval/merge authority. Omission and future values mean unknown.
 */
export type CodeHostDeliveryReason =
  'ci-pending' | 'ci-failed' | 'merge-conflict' | 'changes-requested' | 'draft' | 'awaiting-merge' | 'merged' | 'closed'

/**
 * Server-owned facts explaining a delivery presentation. Omitted fields are
 * unknown; consumers must fail soft rather than infer them client-side.
 */
export interface WorkStreamDeliveryExplanation {
  /** Canonical reason, not a client inference from sparse `gates` or PR existence. */
  codeHostReason?: CodeHostDeliveryReason
  /** Why a `setup` presentation cannot complete, when the classifier knows. */
  setupReason?: 'unbound' | 'not-following-changes' | 'branch-mismatch' | 'direct-merge-facts'
  /** Stream vs pull request branch disagreement, when `setupReason` is `branch-mismatch`. */
  branchMismatch?: {
    streamBranch?: string
    pullRequestBranch?: string
    streamBaseBranch?: string
    pullRequestBaseBranch?: string
  }
  /** Designated delivery pull requests, primary first. */
  pullRequests?: WorkStreamDeliveryPullRequestFact[]
  /** Gate facts for the pull request that decided the kind, when evidence exists. */
  gates?: WorkStreamDeliveryGateFacts
  /**
   * The delivery merged, and these holds from outside the stream's crew keep it open. The server
   * finishes it only when every such hold closed as an approved review gate; otherwise the delivery
   * participant decides (`mergeDecided`). Present only while at least one such hold is open.
   */
  heldBy?: WorkStreamMergeHold[]
  /**
   * The delivery merged, and a hold from outside the crew closed without an approval since: the server
   * does not finish, and the delivery participant decides whether to finish or start follow-up work.
   * Present only while no such hold is open (then `heldBy` is).
   */
  mergeDecided?: true
}

/** One open wait from outside a merged stream's crew that keeps the stream open, as the server classified it. */
export interface WorkStreamMergeHold {
  waitId: string
  /** Who placed it: a person, an operator, the squad manager, another agent, a dependency, or the system. */
  by: 'person' | 'operator' | 'manager' | 'agent' | 'dependency' | 'system'
  /** The person's or agent's name, or the dependency's reference (`#1870`), when known. */
  name?: string
}

/** A merged stream whose outside hold closed without an approval: its delivery participant decides. */
export const MERGE_DECIDED_LABEL = 'Merged; delivery participant decides'

const MERGE_HOLDER_FALLBACK = {
  person: 'a person',
  operator: 'an operator',
  manager: 'the manager',
  agent: 'an agent',
  dependency: 'a dependency',
  system: 'a system hold',
} as const satisfies Record<WorkStreamMergeHold['by'], string>

/**
 * "Merged; held by Noah and #1870" for a merged stream that holds from outside its crew keep open,
 * "Merged; delivery participant decides" once such a hold closed without an approval, else null. Each holder is named once, in the server's order.
 */
export function workStreamMergeHoldLabel(delivery?: WorkStreamDeliveryPresentation): string | null {
  const holds = delivery?.explanation?.heldBy
  if (!holds?.length) return delivery?.explanation?.mergeDecided ? MERGE_DECIDED_LABEL : null
  const names = [
    ...new Set(
      holds.map((hold) =>
        hold.by === 'manager' || hold.by === 'operator' || hold.by === 'system'
          ? MERGE_HOLDER_FALLBACK[hold.by]
          : hold.name?.trim() || MERGE_HOLDER_FALLBACK[hold.by] || 'someone'
      )
    ),
  ]
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]
  return `Merged; held by ${list}`
}

/** Server-owned delivery facts, never inferred from client metadata. Unknown kinds are ignored. */
export interface WorkStreamDeliveryPresentation {
  kind: DeliveryPresentationKind
  /** The one operational approval wait represented by this gate; other waits retain precedence. */
  approvalWaitId?: string
  /**
   * Server-classified: this `approval` is a merge review, the review a person gives before a stream
   * whose flow asked for a human-merged delivery is merged locally. Omitted otherwise and by older servers.
   */
  mergeReview?: true
  /** Explanatory facts, attached only when the server owns them. */
  explanation?: WorkStreamDeliveryExplanation
}

/** The status of a merge review, the same words as its Needs-you phrase (`WAIT_PHRASES.reviewBeforeMerge`). */
export const MERGE_REVIEW_STATUS_LABEL = 'Review Before Merge'

/**
 * The status label for a stream's delivery: the code-host refinement when there is one, "Review Before
 * Merge" for a merge review, else the kind's generic label. Null for a kind this client does not know.
 */
export function workStreamDeliveryLabel(delivery?: WorkStreamDeliveryPresentation): string | null {
  if (!delivery) return null
  if (delivery.kind === 'approval' && delivery.mergeReview === true) return MERGE_REVIEW_STATUS_LABEL
  return (
    codeHostDeliveryLabel(delivery) ??
    DELIVERY_STATUS_LABELS[`delivery_${delivery.kind}` as keyof typeof DELIVERY_STATUS_LABELS] ??
    null
  )
}

/** One- or two-word forms of the delivery labels, for rows too narrow for the full label. */
const DELIVERY_SHORT_LABELS = {
  delivery_approval: 'Approve',
  delivery_review: 'Review',
  delivery_merge: 'Merge',
  delivery_external: 'Code host',
  delivery_setup: 'Setup',
  delivery_failure: 'Changes',
} as const satisfies Record<`delivery_${DeliveryPresentationKind}`, string>

function codeHostDeliveryShortLabel(delivery: WorkStreamDeliveryPresentation): string | null {
  if (delivery.explanation?.heldBy?.length) return 'Held'
  if (delivery.explanation?.mergeDecided) return 'Decide'
  const reason = delivery.explanation?.codeHostReason
  if (delivery.kind === 'failure') {
    if (reason === 'ci-failed') return 'CI failed'
    if (reason === 'merge-conflict') return 'Conflicts'
    if (reason === 'changes-requested') return 'Changes'
    if (reason === 'closed') return 'PR closed'
  }
  if (delivery.kind === 'setup' && reason === 'merged') return 'Merged'
  if (delivery.kind === 'external') {
    if (reason === 'ci-pending') return 'CI running'
    if (reason === 'draft') return 'Draft'
    if (reason === 'awaiting-merge') return 'Merging'
    if (reason === 'merged') return 'Finishing'
  }
  return null
}

/**
 * `workStreamDeliveryLabel` in a word or two ("Review Before Merge" → "Review", "Merge Pull Request" →
 * "Merge"), for clients whose rows cannot fit the full label, such as the Ficus Paper device. It follows
 * the same rule, so there is a short label exactly when there is a full one.
 */
export function workStreamDeliveryShortLabel(delivery?: WorkStreamDeliveryPresentation): string | null {
  if (!delivery) return null
  if (delivery.kind === 'approval' && delivery.mergeReview === true) return 'Review'
  return (
    codeHostDeliveryShortLabel(delivery) ??
    DELIVERY_SHORT_LABELS[`delivery_${delivery.kind}` as keyof typeof DELIVERY_SHORT_LABELS] ??
    null
  )
}

/** Shared row-label refinement. Call only after selecting the canonical presentation state.
 * Old payloads, unknown reasons and incompatible kind/reason pairs keep the caller's generic label.
 * Raw gate facts are intentionally not interpreted: they can outlive readiness evidence.
 */
export function codeHostDeliveryLabel(delivery?: WorkStreamDeliveryPresentation): string | null {
  const held = workStreamMergeHoldLabel(delivery)
  if (held) return held
  const reason = delivery?.explanation?.codeHostReason
  if (delivery?.kind === 'failure') {
    switch (reason) {
      case 'ci-failed':
        return 'CI failed'
      case 'merge-conflict':
        return 'Resolve merge conflicts'
      case 'changes-requested':
        return 'Changes requested'
      case 'closed':
        return 'PR closed without merging'
      default:
        return null
    }
  }
  // The flow does not follow its pull request, so nothing will finish it: say what to do instead.
  if (delivery?.kind === 'setup' && reason === 'merged')
    return (delivery.explanation?.pullRequests?.length ?? 0) > 1
      ? 'PRs already merged — finish delivery'
      : 'PR already merged — finish delivery'
  if (delivery?.kind === 'external') {
    switch (reason) {
      case 'ci-pending':
        return 'Awaiting CI'
      case 'draft':
        return 'PR is draft'
      case 'awaiting-merge':
        return 'Awaiting merge'
      case 'merged':
        return (delivery.explanation?.pullRequests?.length ?? 0) > 1
          ? 'PRs merged — finalizing delivery'
          : 'PR merged — finalizing delivery'
      default:
        return null
    }
  }
  return null
}

/**
 * Presentation-only states for a manual wait another party must clear. Core
 * keeps the stored/derived vocabulary (`blocked`) for older consumers; these
 * are selected only from explicit wait facts carrying an actor.
 */
export type ManualWaitPresentationState = 'waiting_on_owner' | 'waiting_on_manager'

/**
 * Legacy derived values that never present as themselves. `awaiting_delivery`
 * is the derived name for the `delivery_external` presentation, so clients
 * keep one label, color and bucket for a stream waiting on its code host.
 */
type DerivedOnlyState = 'awaiting_delivery'

export type WorkStreamPresentationState =
  | WorkStreamStatus
  | Exclude<WorkStreamDerivedState, DerivedOnlyState>
  | 'waiting_for_slot'
  | 'monitoring'
  | ManualWaitPresentationState
  | `delivery_${DeliveryPresentationKind}`
export type SubagentPresentationState = 'queued' | 'running' | 'idle' | 'stopped' | 'done' | 'failed'
export type SandboxPresentationState =
  SandboxRuntimeState | 'installing_packages' | 'running_setup' | 'degraded' | 'idle'

export const AGENT_STATUS_ROLE = {
  active: 'progress',
  idle: 'neutral',
  'waiting-input': 'humanWait',
  compacting: 'attention',
  resetting: 'attention',
  dormant: 'neutral',
  terminated: 'neutral',
  offline: 'neutral',
} as const satisfies Record<AgentPresentationState, StatusRole>

export const WORK_STREAM_STATUS_ROLE = {
  delivery_approval: 'review',
  delivery_review: 'review',
  delivery_merge: 'review',
  delivery_external: 'externalWait',
  delivery_setup: 'attention',
  delivery_failure: 'danger',
  paused: 'neutral',
  queued: 'queue',
  active: 'progress',
  in_progress: 'progress',
  in_review: 'review',
  waiting_on_answer: 'humanWait',
  waiting_on_dependency: 'externalWait',
  waiting_on_owner: 'externalWait',
  waiting_on_manager: 'externalWait',
  blocked: 'attention',
  idle: 'neutral',
  waiting_for_slot: 'queue',
  monitoring: 'externalWait',
  execution_failed: 'danger',
  done: 'success',
  canceled: 'neutral',
} as const satisfies Record<WorkStreamPresentationState, StatusRole>

export const EXECUTION_STATUS_ROLE = {
  queued: 'queue',
  'waiting-maintenance': 'externalWait',
  'waiting-sandbox': 'externalWait',
  running: 'progress',
  stopping: 'attention',
  stopped: 'neutral',
  completed: 'success',
  failed: 'danger',
  'set-aside': 'queue',
} as const satisfies Record<ExecutionStatus, StatusRole>

export const SUBAGENT_STATUS_ROLE = {
  queued: 'queue',
  running: 'progress',
  idle: 'neutral',
  stopped: 'neutral',
  done: 'success',
  failed: 'danger',
} as const satisfies Record<SubagentPresentationState, StatusRole>

export const SANDBOX_STATUS_ROLE = {
  idle: 'neutral',
  not_found: 'neutral',
  pending: 'attention',
  starting: 'attention',
  running: 'success',
  succeeded: 'neutral',
  failed: 'danger',
  terminating: 'attention',
  unknown: 'neutral',
  installing_packages: 'progress',
  running_setup: 'progress',
  degraded: 'attention',
} as const satisfies Record<SandboxPresentationState, StatusRole>

export const WORK_STREAM_WAIT_DISPLAY_PRECEDENCE = [
  'review',
  'question',
  'dependency',
  'manual',
] as const satisfies readonly WorkStreamWaitType[]

export const WORK_STREAM_WAIT_STATE = {
  review: 'in_review',
  question: 'waiting_on_answer',
  dependency: 'waiting_on_dependency',
  manual: 'blocked',
} as const satisfies Record<WorkStreamWaitType, WorkStreamDerivedState>

export interface WorkStreamWaitDisplayFacts {
  workflowHumanGate?: boolean
  type: WorkStreamWaitType
  resolutionHandler?: 'workflow'
  flowAttemptId?: number | null
  /** Manual waits only; missing or unknown means `human`. */
  actor?: WorkStreamWaitActor | string | null
}

/**
 * The state a manual wait presents, by who must act. Human (and legacy
 * actor-less) waits stay `blocked` and need the user; owner waits are
 * non-alarming waits on the stream's owning agent.
 */
export const MANUAL_WAIT_ACTOR_STATE = {
  human: 'blocked',
  owner: 'waiting_on_owner',
  manager: 'waiting_on_manager',
} as const satisfies Record<WorkStreamWaitActor, WorkStreamPresentationState>

/**
 * The wait type a stream presents. A workflow human-approval gate is stored as
 * a manual wait the workflow resolves, pinned to its attempt; it is a review
 * waiting on a person, not a blocked stream. Delivery and attempt-limit waits
 * are whole-stream (no attempt) and keep their stored type.
 */
export function workStreamWaitDisplayType(wait: WorkStreamWaitDisplayFacts): WorkStreamWaitType {
  return isWorkflowHumanGateWait(wait) ? 'review' : wait.type
}

/**
 * One unmerged dependency that holds a completion-ready stream's delivery: the stream builds on that
 * dependency's branch, so its own pull request must not merge first. Server-owned.
 */
export interface WorkStreamDeliveryHold {
  workStreamId: string
  /** The dependency's number, for "Waiting on #2028". Absent when the server could not read it. */
  number?: number
}

/** "Waiting on #2028", "Waiting on #2028 and #2030"; "Waiting on Dependency" when no number is known. */
export function workStreamDeliveryHoldLabel(holds?: ReadonlyArray<WorkStreamDeliveryHold>): string | null {
  if (!holds?.length) return null
  const numbers = [...new Set(holds.flatMap((hold) => (hold.number ? [`#${hold.number}`] : [])))]
  if (numbers.length !== holds.length) return 'Waiting on Dependency'
  const list = numbers.length > 1 ? `${numbers.slice(0, -1).join(', ')} and ${numbers.at(-1)}` : numbers[0]
  return `Waiting on ${list}`
}

/** `workStreamDeliveryHoldLabel` in a word, for rows too narrow for it (the Ficus Paper device). */
export const DELIVERY_HOLD_SHORT_LABEL = 'Dependency'

/**
 * The delivery context a row shows beside its state (Activity cards' `deliveryLabel` and
 * `deliveryShortLabel`): the delivery fact's label, else what holds delivery ("Waiting on #2028",
 * in short "Dependency"). Null for both exactly together.
 */
export function workStreamDeliveryContextLabels(facts: {
  delivery?: WorkStreamDeliveryPresentation
  deliveryHeldBy?: ReadonlyArray<WorkStreamDeliveryHold>
}): { label: string | null; shortLabel: string | null } {
  const label = workStreamDeliveryLabel(facts.delivery)
  if (label) return { label, shortLabel: workStreamDeliveryShortLabel(facts.delivery) }
  const hold = workStreamDeliveryHoldLabel(facts.deliveryHeldBy)
  return { label: hold, shortLabel: hold ? DELIVERY_HOLD_SHORT_LABEL : null }
}

export interface WorkStreamPresentationFacts {
  /**
   * Server-owned: the stream is completion-ready, but delivery waits for these unmerged dependencies
   * it builds on. The server then omits `delivery`, since no code-host state (changes requested,
   * awaiting code host) is the stream's real blocker. Absent from older servers.
   */
  deliveryHeldBy?: ReadonlyArray<WorkStreamDeliveryHold>
  /** Read-only server projection; absent/false never implies a live resource wait. */
  hasActiveSlotWait?: boolean
  /** Pool and queue detail for `hasActiveSlotWait`; older servers send only the boolean. */
  slotWait?: WorkStreamSlotWait
  /** Read-only server projection; absent/false never implies a live agent monitor. */
  hasActiveMonitor?: boolean
  delivery?: WorkStreamDeliveryPresentation
  pause?: unknown
  status: WorkStreamStatus
  derivedState?: WorkStreamDerivedState
  openWaits?: ReadonlyArray<WorkStreamWaitDisplayFacts & { id?: string }>
}

/**
 * Select one display state from server facts. An explicit wait list is
 * authoritative; omitted waits retain compatibility with older payloads.
 */
export function selectWorkStreamPresentationState(
  workStream: WorkStreamPresentationFacts
): WorkStreamPresentationState {
  if (workStream.status === 'done' || workStream.status === 'canceled') return workStream.status

  if (workStream.pause || workStream.derivedState === 'paused') return 'paused'

  // The typed delivery fact wins. A payload that carries only the derived
  // `awaiting_delivery` value still presents as the code-host wait it names.
  const typedDeliveryState =
    workStream.delivery &&
    ['approval', 'review', 'merge', 'external', 'setup', 'failure'].includes(workStream.delivery.kind)
      ? (`delivery_${workStream.delivery.kind}` as WorkStreamPresentationState)
      : workStream.derivedState === 'awaiting_delivery'
        ? 'delivery_external'
        : undefined
  // A delivery a dependency holds waits on that dependency, whatever its code host says. Only a
  // delivery approval, a person's gate rather than a code-host state, keeps its own label.
  const deliveryState: WorkStreamPresentationState | undefined =
    workStream.deliveryHeldBy?.length && typedDeliveryState !== 'delivery_approval'
      ? 'waiting_on_dependency'
      : typedDeliveryState
  if (workStream.openWaits !== undefined) {
    const actionableWaits = workStream.openWaits.filter(
      (wait) => !isWorkflowHumanGateWait(wait) || !workflowReviewBlockingWaits(wait, workStream.openWaits!).length
    )
    const waitType = WORK_STREAM_WAIT_DISPLAY_PRECEDENCE.find((type) =>
      actionableWaits.some(
        (wait) =>
          workStreamWaitDisplayType(wait) === type &&
          !(
            deliveryState === 'delivery_approval' &&
            wait.type === 'manual' &&
            wait.id &&
            wait.id === workStream.delivery?.approvalWaitId
          )
      )
    )
    if (waitType === 'manual') {
      // Anything a human must clear wins over an owner-only hold.
      const humanActionable = actionableWaits.some(
        (wait) =>
          workStreamWaitDisplayType(wait) === 'manual' &&
          !(deliveryState === 'delivery_approval' && wait.id && wait.id === workStream.delivery?.approvalWaitId) &&
          workStreamWaitActor(wait) === 'human'
      )
      const ownerActionable = actionableWaits.some(
        (wait) => workStreamWaitDisplayType(wait) === 'manual' && workStreamWaitActor(wait) === 'owner'
      )
      return MANUAL_WAIT_ACTOR_STATE[humanActionable ? 'human' : ownerActionable ? 'owner' : 'manager']
    }
    if (waitType) return WORK_STREAM_WAIT_STATE[waitType]
    // Only this real wait is re-labeled as delivery approval. It still blocks
    // active work, even if an inconsistent/older payload says in_progress.
    if (
      deliveryState === 'delivery_approval' &&
      workStream.openWaits.some(
        (wait) => wait.type === 'manual' && wait.id && wait.id === workStream.delivery?.approvalWaitId
      )
    )
      return deliveryState
    if (workStream.derivedState === 'execution_failed') return 'execution_failed'
    if (workStream.status === 'active' && workStream.derivedState === 'in_progress') return 'in_progress'
    if (deliveryState) return deliveryState
    if (workStream.status === 'queued') return 'queued'
    // An explicit empty list clears stale wait-derived states (in_review/…),
    // but cannot speak against the live/failed executions handled above.
    return idlePresentationState(workStream)
  }

  if (workStream.derivedState === 'execution_failed') return 'execution_failed'
  // Omitted waits cannot disprove an identified blocking delivery approval.
  if (deliveryState === 'delivery_approval' && workStream.delivery?.approvalWaitId) return deliveryState
  if (workStream.status === 'active' && workStream.derivedState === 'in_progress') return 'in_progress'
  // `awaiting_delivery` always produced a deliveryState above, so it never reaches here.
  const state =
    deliveryState ?? (workStream.derivedState as WorkStreamPresentationState | undefined) ?? workStream.status
  return state === 'idle' ? idlePresentationState(workStream) : state
}

/**
 * Refine an otherwise idle stream from additive server context. A proven slot
 * wait outranks a live monitor; neither fact ever replaces any other state.
 */
function idlePresentationState(workStream: WorkStreamPresentationFacts): WorkStreamPresentationState {
  if (workStream.hasActiveSlotWait === true || workStream.slotWait) return 'waiting_for_slot'
  if (workStream.hasActiveMonitor === true) return 'monitoring'
  return 'idle'
}

/**
 * "Waiting for heavy-work slot (position 2 of 5, host busy)". Without detail (an older server)
 * it is the plain "Waiting for slot".
 */
export function workStreamSlotWaitLabel(slotWait: WorkStreamSlotWait | undefined): string {
  if (!slotWait) return 'Waiting for slot'
  const parts = [
    slotWait.queuedCount > 1
      ? `position ${slotWait.position} of ${slotWait.queuedCount}`
      : `position ${slotWait.position}`,
    ...(slotWait.hostBusy ? ['host busy'] : []),
  ]
  return `Waiting for ${slotWait.poolKey} slot (${parts.join(', ')})`
}

/** Delivery stays discoverable while execution owns the primary status.
 * Shared by row adapters; never infer provider state from sparse gate facts.
 */
export function workStreamSecondaryDeliveryLabel(workStream: WorkStreamPresentationFacts): string | null {
  // A held delivery says what holds it, never a code-host state, beside live work.
  const hold = workStreamDeliveryHoldLabel(workStream.deliveryHeldBy)
  if (hold && workStream.delivery?.kind !== 'approval')
    return selectWorkStreamPresentationState(workStream) === 'in_progress' ? hold : null
  if (!workStream.delivery) return null
  const state = selectWorkStreamPresentationState(workStream)
  // A merged stream held open by a wait shows the wait, and beside it that the merge is done.
  const held = workStreamMergeHoldLabel(workStream.delivery)
  if (held && !state.startsWith('delivery_') && state !== 'done' && state !== 'canceled') return held
  if (state !== 'in_progress') return null
  return workStreamDeliveryLabel(workStream.delivery)
}

/**
 * Whether this one open wait asks a person to act: a question, an actionable review,
 * or a human-actor manual blocker other than the delivery approval wait. Ignores pause
 * and terminal state; `workStreamNeedsHumanAttention` applies those.
 */
export function workStreamWaitNeedsHuman(
  wait: WorkStreamWaitDisplayFacts & { id?: string },
  workStream: Pick<WorkStreamPresentationFacts, 'openWaits' | 'delivery'>
): boolean {
  return (
    wait.type === 'question' ||
    (!isWorkflowHumanGateWait(wait) &&
      wait.type === 'manual' &&
      workStreamWaitActor(wait) === 'human' &&
      !(workStream.delivery?.kind === 'approval' && wait.id === workStream.delivery.approvalWaitId)) ||
    (workStreamWaitDisplayType(wait) === 'review' &&
      !workflowReviewBlockingWaits(wait, workStream.openWaits ?? [wait]).length)
  )
}

/** Whether a stream contributes to a user-attention aggregate, independently of its primary bucket. */
export function workStreamNeedsHumanAttention(workStream: WorkStreamPresentationFacts): boolean {
  const state = selectWorkStreamPresentationState(workStream)
  if (['done', 'canceled', 'paused'].includes(state)) return false
  if (workStream.openWaits?.some((wait) => workStreamWaitNeedsHuman(wait, workStream))) return true
  if (state === 'delivery_approval' || state === 'delivery_review' || state === 'delivery_merge') return true
  if (state === 'in_progress' && ['approval', 'review', 'merge'].includes(String(workStream.delivery?.kind)))
    return true
  // `blocked` is selected only for a manual wait a human must clear (a missing
  // or unknown actor is human), or from an older payload that omitted waits,
  // whose historical `blocked` fallback is retained. Owner manual waits
  // present as waiting_on_owner instead.
  return state === 'in_review' || state === 'waiting_on_answer' || state === 'blocked'
}

export interface SandboxPresentationFacts {
  status: SandboxRuntimeState
  devboxReady?: boolean
  readiness?: 'pending' | 'reconciling' | 'ready' | 'ready_degraded'
  /** Explicit deferred refresh, never inferred from a pending readiness alone. */
  assetsRefreshPending?: boolean
  toolchain?: { status: SandboxToolchainStatus }
}

/** Project physical and setup facts into a named state before applying UI treatment. */
export function selectSandboxPresentationState(facts: SandboxPresentationFacts): SandboxPresentationState {
  const deferred = facts.status === 'starting' && facts.assetsRefreshPending === true
  if (facts.status !== 'running' && !deferred) return facts.status
  if (facts.readiness === 'ready_degraded') return 'degraded'
  if (facts.toolchain?.status === 'failed') return 'failed'
  if (facts.toolchain?.status === 'running_setup') return 'running_setup'
  if (facts.toolchain?.status === 'installing') return 'installing_packages'
  if (deferred) return 'idle'
  if (facts.toolchain?.status === 'pending') return 'degraded'
  if (facts.devboxReady === false) return 'installing_packages'
  return 'running'
}
