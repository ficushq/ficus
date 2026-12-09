import { agentTypeLabel, type SquadPersonTimelineItem } from '@ficus/shared'

/** How one timeline row reads, without its links. */
export function timelineRowText(item: SquadPersonTimelineItem): string {
  const agent = item.agent ? `a ${agentTypeLabel(item.agent.agentTypeId).toLowerCase()}` : 'an agent'
  switch (item.kind) {
    case 'chat':
      return `${item.count} ${item.count === 1 ? 'message' : 'messages'} with ${agent}`
    case 'question_answered':
      return 'Answered a question'
    case 'question_dismissed':
      return 'Dismissed a question'
    case 'input_provided':
      return 'Provided input'
    case 'review_approved':
      return 'Approved a review'
    case 'work_started':
      return 'Started work'
    case 'recovery_decision':
      return `Decided an agent recovery${item.detail ? ` (${item.detail.replace(/[_-]/g, ' ')})` : ''}`
    case 'github_feedback_decision':
      return `Decided on GitHub feedback${item.detail ? ` (${item.detail.replace(/[_-]/g, ' ')})` : ''}`
  }
}

const CHIP_WORDS = {
  chats: ['chat', 'chats'],
  answers: ['answer', 'answers'],
  reviews: ['review', 'reviews'],
  started: ['started', 'started'],
} as const

/** A count chip: "1 chat", "12 chats", "1 started". */
export function countChipLabel(kind: keyof typeof CHIP_WORDS, count: number): string {
  const [one, many] = CHIP_WORDS[kind]
  return `${count} ${count === 1 ? one : many}`
}
