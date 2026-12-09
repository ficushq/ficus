import { parseQuestionAnswerCardData, workStreamArrivalKindLabel, type AwaitingCapacityItem } from '@ficus/shared'
import { fullTimestamp, messageTimeLabel, toMessageDate } from '../lib/chatTimestamps'
import { QuestionAnswerDeliveryCard } from './QuestionAnswerCard'

/**
 * The held-messages line (docs/wiki/web-ui.md, "Held messages"): what was recorded for the agent while
 * its work stream is parked. Unlike queued interrupts and follow-ups, the agent has not accepted these,
 * so they carry no delivery-mode picker and no cancel control, and use quieter styling. Each item is its
 * own entry the moment it is recorded; on admission they arrive together and render as delivered cards.
 */
export function HeldMessagesHeader({ label }: { label: string }) {
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="held-messages"
      className="rounded-lg border border-dashed border-th-border px-3 py-2 text-sm text-muted"
    >
      {label}
    </div>
  )
}

export function HeldMessageEntry({ item }: { item: AwaitingCapacityItem }) {
  const arrivedAt = toMessageDate(item.arrivedAt)
  const answer = item.kind === 'answer' ? parseQuestionAnswerCardData(item.questionAnswer) : null
  const waiting = item.heldBy ?? 'Received · waiting for queue admission'
  return (
    <div data-testid="held-message" className="flex flex-col items-end gap-1 opacity-80">
      {answer ? (
        <QuestionAnswerDeliveryCard data={answer} />
      ) : (
        <div className="max-w-[85%] rounded-lg border border-dashed border-th-border px-3 py-2 text-sm text-primary">
          <div className="text-[11px] font-medium text-muted">
            {workStreamArrivalKindLabel(item.kind)}
            {item.senderDisplay ? ` · ${item.senderDisplay}` : ''}
          </div>
          {item.subject && <div className="font-medium">{item.subject}</div>}
          {item.preview && <div className="whitespace-pre-wrap break-words text-muted">{item.preview}</div>}
        </div>
      )}
      <div className="text-[11px] text-muted">
        {waiting}
        {arrivedAt && (
          <>
            {' · '}
            <time className="whitespace-nowrap" dateTime={arrivedAt.toISOString()} title={fullTimestamp(arrivedAt)}>
              {messageTimeLabel(arrivedAt)}
            </time>
          </>
        )}
      </div>
    </div>
  )
}
