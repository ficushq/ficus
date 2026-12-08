import {
  endsWithSentencePunctuation,
  joinLabelsInProse,
  recommendedQuestionOptions,
  type Agent,
  type QuestionItem,
} from '@ficus/shared'
import { getAgent } from '../api/agents'
import { getAgentLabel, noAgentTypeNames, type AgentTypeName } from '../lib/agentDisplay'
import type { PendingVoiceMessage, VoiceAssistantRuntime } from './useRealtimeVoiceAssistant'

type WaitingInputState = {
  spokenWaitingInputAgentIds?: string[] | Set<string>
}

// Spoken the way the app names agents: type first (by its configured name), then the purpose.
function getAgentDisplayName(agent: Agent, typeNames: AgentTypeName): string {
  return getAgentLabel(agent, undefined, typeNames)
}

function formatQuestion(question: QuestionItem, index: number): string {
  const options = question.options?.map((option) => option.label ?? option.value).filter(Boolean)
  const optionText = options?.length ? ` Options: ${options.join(', ')}.` : ''
  // Agents give their recommendation as an option field rather than in the question text. A
  // multi-select question may recommend several options, read out together: "Recommended: A and B."
  const recommended = recommendedQuestionOptions(question)
  const recommendedList = joinLabelsInProse(
    recommended.map((option) => {
      const label = option.label ?? option.value
      return option.reason ? `${label} (${option.reason})` : label
    })
  )
  // A list ending in a label that already ends a sentence ("Ship it now?") gets no extra full stop;
  // a closing reason in brackets always does.
  const last = recommended[recommended.length - 1]
  const endsSentence = last !== undefined && !last.reason && endsWithSentencePunctuation(last.label ?? last.value)
  const recommendedText = recommended.length ? ` Recommended: ${recommendedList}${endsSentence ? '' : '.'}` : ''
  const optionalText = question.optional ? ' Optional.' : ''
  const contextText = question.context?.trim() ? ` Context: ${question.context.trim()}` : ''
  return `${index + 1}. ${question.question}${contextText}${optionText}${recommendedText}${optionalText}`
}

export function buildAgentWaitingInputPrompt(agent: Agent, typeNames: AgentTypeName = noAgentTypeNames): string {
  const displayName = getAgentDisplayName(agent, typeNames)
  const questions = agent.questionData?.questions ?? []
  const questionText = questions.length
    ? questions.map(formatQuestion).join('\n')
    : 'The agent needs a human answer before it can continue, but did not provide structured question text.'

  return `Agent ${displayName} needs your input before it can continue. Ask the user for the answer in natural language.\n\nQuestions:\n${questionText}\n\nAfter the user answers, send their answer back to agent ${agent.id} with the message_agent tool. Use mode "steer" so the waiting agent can resume immediately.`
}

function hasSpokenWaitingInput(state: WaitingInputState, agentId: string): boolean {
  const spoken = state.spokenWaitingInputAgentIds
  if (spoken instanceof Set) return spoken.has(agentId)
  return Array.isArray(spoken) && spoken.includes(agentId)
}

function markSpokenWaitingInput<TState extends WaitingInputState>(
  runtime: VoiceAssistantRuntime<TState>,
  agentId: string
): void {
  const state = runtime.getState()
  const spoken = state.spokenWaitingInputAgentIds
  if (spoken instanceof Set) {
    const next = new Set(spoken)
    next.add(agentId)
    runtime.setState({ ...state, spokenWaitingInputAgentIds: next })
    return
  }

  const ids = Array.isArray(spoken) ? spoken : []
  if (ids.includes(agentId)) return
  runtime.setState({ ...state, spokenWaitingInputAgentIds: [...ids.slice(-49), agentId] })
}

/**
 * Speaks an agent's waiting-input questions. `typeNames` is the app's shared read of the configured
 * agent type names (`useAgentTypeNames`, kept in the React Query cache), so an event never reads the
 * agent types again; without it the type id is title-cased.
 */
export function createHandleAgentWaitingInputEvent(getAgentDependency: typeof getAgent) {
  return async function handleAgentWaitingInputEvent<TState extends WaitingInputState>(
    runtime: VoiceAssistantRuntime<TState>,
    agentId: string,
    isActive: () => boolean = () => true,
    typeNames: AgentTypeName = noAgentTypeNames
  ): Promise<void> {
    if (!isActive()) return

    const agent = await getAgentDependency(agentId)
    if (!isActive()) return
    if (agent.status !== 'waiting-input' || !agent.questionData?.questions?.length) return
    if (hasSpokenWaitingInput(runtime.getState(), agentId)) return

    const message: PendingVoiceMessage<TState> = {
      id: `agent-waiting-input:${agent.id}`,
      dedupeKey: `agent-waiting-input:${agent.id}`,
      text: buildAgentWaitingInputPrompt(agent, typeNames),
      onStart: (queuedRuntime) => {
        markSpokenWaitingInput(queuedRuntime, agent.id)
      },
    }
    runtime.enqueueMessage(message)
  }
}

export const handleAgentWaitingInputEvent = createHandleAgentWaitingInputEvent(getAgent)
