import { describe, expect, mock, test } from 'bun:test'
import type { Agent } from '@ficus/shared'
import { createHandleAgentWaitingInputEvent } from './agentInputAnnouncements'
import type { VoiceAssistantRuntime } from './useRealtimeVoiceAssistant'

type TestState = { spokenWaitingInputAgentIds: string[] }

function waitingAgent(id: string): Agent {
  return {
    id,
    agentTypeId: 'engineer',
    squadId: 'squad-1',
    status: 'waiting-input',
    metadata: { name: `Engineer ${id}` },
    questionData: { questions: [{ id: 'q1', type: 'text', question: `Question for ${id}?` }] },
  } as Agent
}

function createRuntime(initialIds: string[] = []) {
  let state: TestState = { spokenWaitingInputAgentIds: initialIds }
  const announcements: string[] = []
  const runtime: VoiceAssistantRuntime<TestState> = {
    getState: () => state,
    setState: (updater) => {
      state = typeof updater === 'function' ? updater(state) : updater
    },
    updateInstructions: mock(() => {}),
    sendUserText: mock((text: string) => announcements.push(text)),
    requestResponse: mock(() => {}),
    enqueueMessage: mock((message) => {
      message.onStart?.(runtime)
      runtime.sendUserText(message.text)
    }),
    flushPendingMessages: mock(() => {}),
    setMicEnabled: mock(() => {}),
    isResponseActive: mock(() => false),
    markResponseActive: mock(() => {}),
  }
  return { runtime, announcements, getState: () => state }
}

describe('createHandleAgentWaitingInputEvent', () => {
  test('names the waiting agent by the configured type names it is given, and reads nothing else', async () => {
    const getAgent = mock(async (id: string) => waitingAgent(id))
    const handle = createHandleAgentWaitingInputEvent(getAgent as never)
    const { runtime, announcements } = createRuntime()
    await handle(runtime, 'agent-1', undefined, (id) => (id === 'engineer' ? 'Builder' : undefined))
    expect(announcements[0]).toStartWith('Agent Builder needs your input')
    // The names come from the app's shared read; the event itself only reads the agent.
    expect(getAgent).toHaveBeenCalledTimes(1)
    // Without the names (no permission, offline) the type id is title-cased.
    const fallback = createRuntime()
    await handle(fallback.runtime, 'agent-2')
    expect(fallback.announcements[0]).toStartWith('Agent Engineer needs your input')
  })

  test('suppresses an identical event replay already spoken in this execution', async () => {
    const getAgent = mock(async (id: string) => waitingAgent(id))
    const handle = createHandleAgentWaitingInputEvent(getAgent as never)
    const { runtime, announcements, getState } = createRuntime()

    await handle(runtime, 'agent-1')
    expect(getState().spokenWaitingInputAgentIds).toEqual(['agent-1'])
    await handle(runtime, 'agent-1')

    expect(announcements).toHaveLength(1)
    expect(announcements[0]).toContain('Question for agent-1?')
  })

  test('suppresses concurrent identical events after fetching but announces distinct executions', async () => {
    let releaseFetch: ((agent: Agent) => void) | undefined
    const firstFetch = new Promise<Agent>((resolve) => {
      releaseFetch = resolve
    })
    const getAgent = mock((id: string) => (id === 'agent-1' ? firstFetch : Promise.resolve(waitingAgent(id))))
    const handle = createHandleAgentWaitingInputEvent(getAgent as never)
    const { runtime, announcements, getState } = createRuntime()

    const first = handle(runtime, 'agent-1')
    const replay = handle(runtime, 'agent-1')
    expect(getAgent).toHaveBeenCalledTimes(2)
    expect(getState().spokenWaitingInputAgentIds).toEqual([])
    releaseFetch?.(waitingAgent('agent-1'))
    await Promise.all([first, replay])
    await handle(runtime, 'agent-2')

    expect(announcements).toHaveLength(2)
    expect(announcements[0]).toContain('Question for agent-1?')
    expect(announcements[1]).toContain('Question for agent-2?')
    expect(getState().spokenWaitingInputAgentIds).toEqual(['agent-1', 'agent-2'])
  })

  test('announces the first eligible transition, suppresses its replay, and resets with new assistant state', async () => {
    let current = { ...waitingAgent('agent-1'), status: 'running' as const }
    const getAgent = mock(async () => current)
    const handle = createHandleAgentWaitingInputEvent(getAgent as never)
    const connected = createRuntime()

    await handle(connected.runtime, 'agent-1')
    expect(connected.announcements).toHaveLength(0)
    expect(connected.getState().spokenWaitingInputAgentIds).toEqual([])

    current = waitingAgent('agent-1')
    await handle(connected.runtime, 'agent-1')
    expect(connected.announcements).toHaveLength(1)
    expect(connected.getState().spokenWaitingInputAgentIds).toEqual(['agent-1'])

    current = { ...current, status: 'running' }
    await handle(connected.runtime, 'agent-1')
    current = waitingAgent('agent-1')
    await handle(connected.runtime, 'agent-1')
    expect(connected.announcements).toHaveLength(1)

    const reconnected = createRuntime()
    await handle(reconnected.runtime, 'agent-1')
    expect(reconnected.announcements).toHaveLength(1)
  })

  test('does not consume dedupe state for inactive or ineligible events', async () => {
    let current = { ...waitingAgent('agent-1'), status: 'running' as const }
    const getAgent = mock(async () => current)
    const handle = createHandleAgentWaitingInputEvent(getAgent as never)
    const { runtime, announcements, getState } = createRuntime()

    await handle(runtime, 'agent-1')
    // The agent must be fully ELIGIBLE here, otherwise "inactive" is
    // indistinguishable from "ineligible" and this case proves nothing about
    // the isActive guard — the status check would suppress it either way.
    current = waitingAgent('agent-1')
    const fetchesBefore = getAgent.mock.calls.length
    await handle(runtime, 'agent-1', () => false)
    expect(announcements).toHaveLength(0)
    // Suppressed before the fetch, not after it.
    expect(getAgent.mock.calls.length).toBe(fetchesBefore)
    expect(getState().spokenWaitingInputAgentIds).toEqual([])
    await handle(runtime, 'agent-1')

    expect(announcements).toHaveLength(1)
    expect(getState().spokenWaitingInputAgentIds).toEqual(['agent-1'])
  })

  test('abandons an eligible announcement when the assistant disconnects mid-fetch', async () => {
    let releaseFetch: ((agent: Agent) => void) | undefined
    const pending = new Promise<Agent>((resolve) => {
      releaseFetch = resolve
    })
    const getAgent = mock(() => pending)
    const handle = createHandleAgentWaitingInputEvent(getAgent as never)
    const { runtime, announcements, getState } = createRuntime()

    let active = true
    const inFlight = handle(runtime, 'agent-1', () => active)
    // Disconnect only AFTER the fetch is under way, so the pre-fetch guard
    // cannot be what suppresses this — only the post-fetch one can.
    active = false
    releaseFetch?.(waitingAgent('agent-1'))
    await inFlight

    expect(announcements).toHaveLength(0)
    expect(getState().spokenWaitingInputAgentIds).toEqual([])
  })

  test('does not announce a waiting agent that carries no questions', async () => {
    const getAgent = mock(async () => ({ ...waitingAgent('agent-1'), questionData: { questions: [] } }) as Agent)
    const handle = createHandleAgentWaitingInputEvent(getAgent as never)
    const { runtime, announcements, getState } = createRuntime()

    await handle(runtime, 'agent-1')

    expect(announcements).toHaveLength(0)
    expect(getState().spokenWaitingInputAgentIds).toEqual([])
  })
})

test('spoken waiting-input prompts include each question’s context', async () => {
  const { buildAgentWaitingInputPrompt } = await import('./agentInputAnnouncements')
  const agent = waitingAgent('a1')
  agent.questionData = {
    questions: [{ id: 'q1', type: 'text', question: 'Deploy now?', context: 'Tests passed on main.' }],
  }
  expect(buildAgentWaitingInputPrompt(agent)).toContain('1. Deploy now? Context: Tests passed on main.')
})

test('spoken waiting-input prompts name the recommended option and its reason', async () => {
  const { buildAgentWaitingInputPrompt } = await import('./agentInputAnnouncements')
  const agent = waitingAgent('a1')
  agent.questionData = {
    questions: [
      {
        id: 'q1',
        type: 'select',
        question: 'Where should I deploy?',
        options: [
          { value: 'staging', label: 'Staging' },
          { value: 'prod', label: 'Production', recommended: true, reason: 'The release build passed there.' },
        ],
      },
    ],
  }
  expect(buildAgentWaitingInputPrompt(agent)).toContain(
    '1. Where should I deploy? Options: Staging, Production. Recommended: Production (The release build passed there.).'
  )
})

test('spoken waiting-input prompts name every recommended option of a multi-select question', async () => {
  const { buildAgentWaitingInputPrompt } = await import('./agentInputAnnouncements')
  const agent = waitingAgent('a1')
  agent.questionData = {
    questions: [
      {
        id: 'q1',
        type: 'multi-select',
        question: 'Which follow-ups?',
        options: [
          { value: 'docs', label: 'Docs', recommended: true, reason: 'The API changed.' },
          { value: 'tests', label: 'Tests' },
          { value: 'release', label: 'Release notes', recommended: true },
        ],
      },
      {
        id: 'q2',
        type: 'multi-select',
        question: 'Which checks?',
        options: [
          { value: 'unit', recommended: true },
          { value: 'lint', recommended: true },
          { value: 'e2e', recommended: true, reason: 'Sign-in changed' },
        ],
      },
    ],
  }
  const prompt = buildAgentWaitingInputPrompt(agent)
  expect(prompt).toContain(
    '1. Which follow-ups? Options: Docs, Tests, Release notes. Recommended: Docs (The API changed.) and Release notes.\n'
  )
  expect(prompt).toContain(
    '2. Which checks? Options: unit, lint, e2e. Recommended: unit, lint and e2e (Sign-in changed).'
  )
})

test('spoken waiting-input prompts add no full stop after a recommended label that already ends a sentence', async () => {
  const { buildAgentWaitingInputPrompt } = await import('./agentInputAnnouncements')
  const agent = waitingAgent('a1')
  agent.questionData = {
    questions: [
      {
        id: 'q1',
        type: 'select',
        question: 'What now?',
        options: [
          { value: 'ship', label: 'Ship it now?', recommended: true },
          { value: 'wait', label: 'Wait' },
        ],
      },
      {
        id: 'q2',
        type: 'select',
        question: 'Where?',
        options: [
          { value: 'staging', label: 'Staging', recommended: true },
          { value: 'prod', label: 'Production' },
        ],
      },
    ],
  }
  const prompt = buildAgentWaitingInputPrompt(agent)
  expect(prompt).toContain('1. What now? Options: Ship it now?, Wait. Recommended: Ship it now?\n')
  expect(prompt).not.toContain('Ship it now?.')
  expect(prompt).toContain('2. Where? Options: Staging, Production. Recommended: Staging.')
})
