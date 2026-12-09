import type { ParkedWorkStreamChat } from '@ficus/shared'

/**
 * Agent guidance, model-only: a person is chatting with the agent of a parked work stream. Direct chat
 * is the one turn that runs on a parked stream, outside the squad's capacity, so the note says where
 * the stream stands and keeps the turn to the conversation. Guidance, not enforcement.
 */
export function parkedChatNote(context: ParkedWorkStreamChat): string {
  const why =
    context.waitingFor === 'capacity'
      ? 'it has work waiting and the squad is at capacity'
      : 'it is waiting on someone (an open question, review, hold or dependency)'
  return [
    `Parked work stream, captured when this message was sent: work stream ${context.workStreamRef} is parked because ${why}.`,
    'A person is chatting with you directly, so this turn runs while the stream holds no capacity.',
    'Answer them. If they ask you to submit or amend your result, you may record it with ficus workstream advance.',
    'Do not continue the step otherwise: it resumes when the stream is admitted, and anything else waiting for you arrives then.',
  ].join(' ')
}
