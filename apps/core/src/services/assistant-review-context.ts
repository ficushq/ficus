import { workStreamTitle } from '@ficus/shared'
import { reviewOfConversation } from './assistant-conversation-query'
import { findReviewGate } from './workflows/review-reading'

/** How a review's Assistant answers: from the review first, and the producing agent only when needed. */
const REVIEW_GUIDANCE = [
  "Answer from the review: open its files with read_attachment and its agent's messages with read_thread when the brief does not answer.",
  'Ask the producing agent (delegate_task with its agentId) only for a change or for what only it knows:',
  'name the review, say the person is deciding it now, and ask only for an answer or an amended brief, reported once.',
  'If it cannot amend, say so and suggest Request changes.',
].join(' ')

/** A name others wrote, as it may appear in a prompt: one line, no quotes of its own, cut short. */
function named(text: string): string {
  const plain = text
    .replace(/["\u201c\u201d\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return `"${plain.length > 120 ? `${plain.slice(0, 120)}…` : plain}"`
}

/**
 * What a review's own conversation tells its Assistant: which review it serves and where the person
 * is reading it. Null for any other conversation, and when the review can no longer be found.
 */
export async function assistantReviewPromptSection(
  conversation: { reviewWorkStreamId: string | null; reviewWaitId: string | null },
  /** Whether the conversation's owner may still read work in this squad: access can end after the conversation began. */
  mayReadSquad: (squadId: string) => Promise<boolean>
): Promise<string | null> {
  const review = reviewOfConversation(conversation)
  const found = review && (await findReviewGate(review))
  if (!review || !found || !(await mayReadSquad(found.stream.squadId))) return null
  return [
    `This conversation is about one review: the step named ${named(found.name)} on the work stream titled ${named(workStreamTitle(found.stream))}`,
    `(work stream ${review.workStreamId}, wait ${review.waitId}).`,
    found.wait.closedAt ? 'It has already been decided.' : 'It is still open.',
    'The person is reading it on Ficus Paper, a small e-paper screen, and decides it there themselves.',
    'Read it with read_review before you answer. You never approve, decide or advance it.',
    'Keep answers short and plain: no tables, no long lists.',
    REVIEW_GUIDANCE,
  ].join(' ')
}
