import { expect, test } from 'bun:test'
import { assistantConversationLink, durableAssistantConversationLinks } from './assistantConversationLinks'
import type { VoiceTranscriptEntry } from '../voice/types'

const conversation = { agentId: 'manager', squadId: 'squad', label: 'Squad manager' }
const entry = (result: unknown, extra: Partial<VoiceTranscriptEntry> = {}): VoiceTranscriptEntry => ({
  role: 'tool',
  final: true,
  text: '',
  toolName: 'message_squad_manager',
  toolResult: JSON.stringify(result),
  ...extra,
})

test('message receipts and offered conversations expose durable nested links without replaying sends', () => {
  expect(assistantConversationLink(entry({ receipt: { id: 'message', conversation, delivered: false } }))).toEqual(
    conversation
  )
  expect(assistantConversationLink(entry({ conversation }, { toolName: 'show_conversation' }))).toEqual(conversation)
  expect(assistantConversationLink(entry({ receipt: { id: 'message', agentId: 'manager' } }))).toEqual({
    agentId: 'manager',
    label: 'Agent conversation',
  })
})

test('failed, unfinished, malformed, and unrelated tools never create conversation links', () => {
  for (const bad of [
    entry({ conversation, error: 'Forbidden' }),
    entry({ receipt: { conversation, ok: false } }),
    entry({ conversation }, { toolError: true }),
    entry({ conversation }, { final: false }),
    entry({ conversation }, { role: 'assistant' }),
    entry({ conversation }, { toolName: 'read_squad_file' }),
    entry({ conversation: { agentId: '', label: 'Bad' } }),
    entry({}, { toolResult: '{' }),
  ])
    expect(assistantConversationLink(bad)).toBeUndefined()
})

const receipt = (toolName: string, result: unknown) => ({
  role: 'tool' as const,
  final: true,
  text: '',
  toolName,
  toolResult: JSON.stringify(result),
})

test('delegate_task receipts carry the task label and kind', () => {
  expect(
    assistantConversationLink(
      receipt('delegate_task', {
        id: 'm',
        agentId: 'a',
        delivered: true,
        kind: 'squad',
        squadId: 's',
        conversation: { agentId: 'a', squadId: 's', label: 'Check enabled schedules', kind: 'squad' },
      })
    )
  ).toEqual({ agentId: 'a', squadId: 's', label: 'Check enabled schedules', kind: 'squad' })
})

test('navigate agent offers and legacy message receipts still produce links', () => {
  expect(
    assistantConversationLink(receipt('navigate', { ok: true, conversation: { agentId: 'a', label: 'Morgan' } }))
  ).toEqual({ agentId: 'a', label: 'Morgan' })
  expect(assistantConversationLink(receipt('navigate', { ok: true, navigatedTo: '/x' }))).toBeUndefined()
  expect(assistantConversationLink(receipt('navigate', { ok: true, id: 'm', agentId: 'a' }))).toBeUndefined()
  for (const name of [
    'message_user_assistant',
    'message_squad_manager',
    'message_work_stream_manager',
    'show_conversation',
  ])
    expect(assistantConversationLink(receipt(name, { receipt: { id: 'm', agentId: 'a' } }))?.agentId).toBe('a')
})

test('persisted Pi receipts open delegates and failed wrapped receipts cannot create links', () => {
  const toolResult = {
    content: [{ type: 'text', text: JSON.stringify({ id: 'request', agentId: 'worker', conversation }) }],
  }
  expect(assistantConversationLink(entry(toolResult, { toolName: 'delegate_task' }))).toEqual(conversation)
  expect(
    assistantConversationLink(
      entry(
        { content: [{ type: 'text', text: JSON.stringify({ conversation, error: 'Denied' }) }] },
        { toolName: 'delegate_task' }
      )
    )
  ).toBeUndefined()
})

test('a live reply links each delegation once its tool call finishes, one row per agent', () => {
  const delegation = (id: string, agentId: string, done: boolean | undefined) => ({
    type: 'tool_use',
    id,
    ...(done === undefined ? {} : { _done: done }),
    toolCall: {
      toolCallId: id,
      toolName: 'delegate_task',
      args: '{}',
      isError: false,
      result: JSON.stringify({ receipt: { conversation: { agentId, label: agentId, kind: 'squad' } } }),
    },
  })
  const reply = (blocks: unknown[]) => ({
    kind: 'streaming',
    id: 'sg-1',
    agentId: 'brain',
    status: 'streaming',
    blocks,
  })
  // Still running: a partial result never becomes a link, even when it parses.
  expect(durableAssistantConversationLinks(reply([delegation('c1', 'one', false)]) as never)).toEqual([])
  const finished = [delegation('c1', 'one', true), delegation('c2', 'one', true), delegation('c3', 'two', false)]
  expect(durableAssistantConversationLinks(reply(finished) as never)).toEqual([
    { agentId: 'one', label: 'one', kind: 'squad' },
  ])
  // The saved rows carry no _done flag and link the same delegations once each.
  expect(
    durableAssistantConversationLinks({
      kind: 'persisted',
      id: 'sg-1',
      message: { role: 'assistant' },
      blocks: [delegation('c1', 'one', undefined), delegation('c3', 'two', undefined)],
    } as never).map((link) => link.agentId)
  ).toEqual(['one', 'two'])
})
