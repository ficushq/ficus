/**
 * The session half of editing the latest message: rewind the agent's Pi session to just before the
 * original message, so the edited text is appended in its place and the original turn leaves the
 * active path. Nothing is deleted; the original entries stay in the session file on an abandoned
 * branch.
 */
import type { MessageMetadata } from '@ficus/shared'

/** Custom session entry recording an applied edit, so a retried turn does not rewind again. */
export const MESSAGE_EDIT_SESSION_ENTRY = 'ficus-message-edit'

type Entry = {
  type: string
  id: string
  customType?: string
  data?: unknown
  message?: { role?: string }
}

/** The parts of a Pi agent session the rewind uses. */
export interface EditableSession {
  sessionManager: {
    getBranch(fromId?: string): Entry[]
    appendCustomEntry(customType: string, data?: unknown): string
  }
  navigateTree(targetId: string): Promise<{ cancelled: boolean }>
}

export type MessageEditSessionResult =
  /** The session now continues from just before the original message. */
  | 'applied'
  /** An earlier attempt of this turn already rewound the session. */
  | 'already-applied'
  /** The original message is not on the session's active path (reset or rotated session). */
  | 'entry-missing'
  /** Other input follows the original message in the session, so rewinding would drop it. */
  | 'later-input'
  /** The SDK refused to move the session. */
  | 'cancelled'
  /** The original never reached the session (stopped first): the edited text is simply delivered. */
  | 'not-delivered'

/**
 * Rewind `session` for the edited message `messageId`. Call before the edited text is prompted and
 * while the session is idle. Anything other than `applied` or `already-applied` leaves the session
 * unchanged; the edited text is then delivered as an ordinary new message.
 */
export async function applyMessageEditToSession(
  session: EditableSession,
  messageId: string,
  editOf: NonNullable<MessageMetadata['editOf']>
): Promise<MessageEditSessionResult> {
  const branch = session.sessionManager.getBranch()
  // This edit already rewound the session, or the edit it replaces rewound it past the same entry (that
  // edit was held back by Stop after its rewind, before its text was prompted): the session is in place.
  const recorded = branch.some((entry) => {
    if (entry.type !== 'custom' || entry.customType !== MESSAGE_EDIT_SESSION_ENTRY) return false
    const data = entry.data as { messageId?: unknown; replacedEntryId?: unknown } | undefined
    return (
      data?.messageId === messageId ||
      (data?.messageId === editOf.messageId &&
        editOf.sessionEntryId !== undefined &&
        data.replacedEntryId === editOf.sessionEntryId)
    )
  })
  if (recorded) return 'already-applied'
  const entryId = editOf.sessionEntryId
  // The original was stopped before it reached the session, so there is nothing to rewind.
  if (!entryId) return 'not-delivered'
  const index = branch.findIndex((entry) => entry.id === entryId)
  const original = branch[index]
  if (!original || original.type !== 'message' || original.message?.role !== 'user') return 'entry-missing'
  // Only the agent's own reply may follow: its assistant messages and tool results, and bookkeeping
  // entries that never reach the model as input.
  const laterInput = branch
    .slice(index + 1)
    .some(
      (entry) =>
        (entry.type === 'message' && entry.message?.role === 'user') ||
        entry.type === 'custom_message' ||
        entry.type === 'branch_summary'
    )
  if (laterInput) return 'later-input'
  // For a user message the SDK moves the leaf to its parent (or the root) and reloads the context.
  const result = await session.navigateTree(entryId)
  if (result.cancelled) return 'cancelled'
  session.sessionManager.appendCustomEntry(MESSAGE_EDIT_SESSION_ENTRY, {
    messageId,
    replacedMessageId: editOf.messageId,
    replacedEntryId: entryId,
  })
  return 'applied'
}
