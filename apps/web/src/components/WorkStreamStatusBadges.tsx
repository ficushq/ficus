import {
  workStreamCapacityLabel,
  workStreamQueuedReviewLabel,
  type WorkStreamCapacity,
  type WorkStreamPresentationFacts,
} from '@ficus/shared'
import clsx from 'clsx'
import { Link } from 'react-router'
import { Badge } from './Badge'
import { liveEmphasisProps } from '../lib/liveListMotion'
import {
  getWsDisplayState,
  isWorkStreamParked,
  workStreamDeliveryTag,
  workStreamStatusLabel,
  WS_STATUS_BADGE_COLORS,
} from '../lib/workStreamStatusPresentation'

/**
 * How the secondary delivery label renders: muted `text` where the surrounding line is text
 * (board cards, the mobile details line), a colored `pill` among other pills, or `none` when
 * the caller attaches it to the delivery pull request instead.
 */
export type WorkStreamDeliveryLabelMode = 'text' | 'pill' | 'none'

/** The reason for waiting and admission state are independent facts. */
export function WorkStreamStatusBadges({
  workStream,
  showPrimary = true,
  showQueuePosition = false,
  deliveryLabel = 'text',
  showQueuedReview = true,
  className,
  liveEmphasis = false,
}: {
  workStream: WorkStreamPresentationFacts & { queuePosition?: number | null; capacity?: WorkStreamCapacity | null }
  showPrimary?: boolean
  showQueuePosition?: boolean
  deliveryLabel?: WorkStreamDeliveryLabelMode
  /**
   * Text surfaces show "Review queued". Pill rows pass `'touch'`: a mouse reads it in the peek card, which
   * never opens on a device that cannot hover, so only there does the row show it.
   */
  showQueuedReview?: boolean | 'touch'
  className?: string
  /** The element a live list emphasizes when this stream's status changes (LiveListMotion). */
  liveEmphasis?: boolean
}) {
  const state = getWsDisplayState(workStream)
  const parked = isWorkStreamParked(workStream)
  const deliveryTag = deliveryLabel === 'none' ? null : workStreamDeliveryTag(workStream)
  const queuedReview = showQueuedReview ? workStreamQueuedReviewLabel(workStream) : null
  if (!showPrimary && !parked && !deliveryTag && !queuedReview) return null
  // A parked stream with work to do says so, with its place in line and what waits for it; one
  // waiting on someone keeps its wait label and is marked as holding no capacity. Older servers send
  // no capacity field and keep "Queued" and "Parked".
  const capacity = workStream.status === 'queued' ? workStream.capacity : null
  const capacityLabel =
    state === 'queued' && capacity?.state === 'waiting_for_capacity' ? workStreamCapacityLabel(capacity) : null
  const holdsNoCapacity = parked && capacity?.state === 'waiting_on_someone'
  const label =
    capacityLabel ??
    (showQueuePosition && state === 'queued' && workStream.queuePosition != null
      ? `${workStreamStatusLabel(workStream)} — position ${workStream.queuePosition}`
      : workStreamStatusLabel(workStream))
  const title =
    !capacityLabel && !showQueuePosition && workStream.status === 'queued' && workStream.queuePosition != null
      ? `${label} (${workStream.queuePosition})`
      : label
  return (
    <span
      className={clsx('inline-flex flex-wrap items-center gap-1.5 min-w-0', className)}
      {...(liveEmphasis ? liveEmphasisProps : {})}
    >
      {showPrimary && (
        <Badge color={WS_STATUS_BADGE_COLORS[state]} title={title}>
          {label}
        </Badge>
      )}
      {queuedReview && (
        <span
          className={clsx(
            'text-xs text-secondary',
            showQueuedReview === 'touch' && 'hidden [@media(hover:none)]:inline'
          )}
          data-testid="queued-review-label"
        >
          {queuedReview}
        </span>
      )}
      {deliveryTag &&
        (deliveryLabel === 'pill' ? (
          <Badge color={deliveryTag.color} title={`Delivery: ${deliveryTag.label}`}>
            <span className="sr-only">Delivery: </span>
            {deliveryTag.label}
          </Badge>
        ) : (
          <span className="text-xs text-secondary" title={`Delivery: ${deliveryTag.label}`}>
            <span className="sr-only">Delivery: </span>
            {deliveryTag.label}
          </span>
        ))}
      {parked && (
        <Badge
          color="neutral"
          title="This work stream has released its squad concurrency slot. It can run again once its blockers or pause are cleared and capacity is available."
        >
          {holdsNoCapacity ? 'Holds no capacity' : 'Parked'}
        </Badge>
      )}
    </span>
  )
}

/**
 * The detail's link from a parked stream's held count to the list itself: the held-messages line in
 * the chat of the agent the work is held for (design 7.1). Nothing renders while nothing is held.
 */
export function HeldUpdatesLink({
  workStream,
  agentHref,
  onNavigate,
}: {
  workStream: { status: string; capacity?: WorkStreamCapacity | null }
  /** The chat of the agent the updates are held for; without one there is nowhere to link. */
  agentHref: string | null
  onNavigate?: () => void
}) {
  const count = workStream.status === 'queued' ? (workStream.capacity?.pendingCount ?? 0) : 0
  if (!count || !agentHref) return null
  return (
    <Link
      to={agentHref}
      onClick={onNavigate}
      data-testid="held-updates-link"
      className="text-xs text-accent-light hover:text-link-hover hover:underline"
      title="Open the agent's chat, where held messages are listed"
    >
      {count === 1 ? 'View the held update' : `View ${count} held updates`}
    </Link>
  )
}
