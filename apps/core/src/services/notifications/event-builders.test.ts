import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { withStoredPublicAppUrl } from '../../test-utils/public-app-url'
import { buildNotificationEvent, getAppOrigin } from './event-builders'
import { pushPreview } from '../push/preview'
import { assistantAgentChatPath } from '@ficus/shared'
import { WorkStream } from '../../entities/WorkStream'
import { Squad } from '../../entities/Squad'
import { InboxMessage } from '../../entities/InboxMessage'
import { Agent } from '../../entities/Agent'
import { AgentType } from '../../entities/AgentType'
import * as questionsModule from '../agents/questions'
import * as waitsModule from '../work-streams/waits'
import * as assistantReadModule from '../assistant-activity/read'
import { pushAlertText, pushEventType } from '@ficus/shared/push-relay'

const spies: Array<{ mockRestore: () => void }> = []

function track<T extends { mockRestore: () => void }>(spy: T): T {
  spies.push(spy)
  return spy
}

describe('notification event builders', () => {
  const originalAppUrl = process.env.APP_URL
  // No configured type names unless a test sets them: labels title-case the type id.
  let typeNames: Record<string, string> = {}
  let taskLabel: ReturnType<typeof spyOn<typeof assistantReadModule, 'assistantTaskLabel'>>

  beforeEach(() => {
    typeNames = {}
    // No Assistant task resolves unless a test says so; the builder never reaches the database here.
    taskLabel = track(spyOn(assistantReadModule, 'assistantTaskLabel').mockResolvedValue(null))
    track(
      spyOn(AgentType, 'find').mockImplementation(async (id: string) =>
        typeNames[id] ? ({ id, name: typeNames[id] } as any) : null
      )
    )
  })

  afterEach(() => {
    while (spies.length) spies.pop()?.mockRestore()
    if (originalAppUrl === undefined) delete process.env.APP_URL
    else process.env.APP_URL = originalAppUrl
  })

  test('retains complete inbox Markdown for push while preserving the external-channel preview and stored message', async () => {
    const content = `[PR #1591](https://example.com/${'x'.repeat(600)}) merged.`
    const message = Object.freeze({ id: 'm1', senderType: 'system', subject: '**Delivered**', content })
    track(spyOn(InboxMessage, 'find').mockResolvedValue(message as any))
    const event = await buildNotificationEvent('inbox.messageReceived', { messageId: 'm1' })
    expect(event).toMatchObject({ title: message.subject, body: content.slice(0, 300), pushSource: { body: content } })
    expect(pushPreview(event!)).toMatchObject({ title: 'Delivered', body: 'PR #1591 merged.' })
    expect(message.content).toBe(content)
  })

  test.each(['workStream.done', 'workStream.created', 'workStream.updated', 'workStream.review'])(
    'keeps complete push source for %s',
    async (type) => {
      const description = `[PR #1591](https://example.com/${'x'.repeat(600)}) merged.`
      track(
        spyOn(WorkStream, 'find').mockResolvedValue({ id: 'ws1', squadId: 's1', title: 'Ready', description } as any)
      )
      track(spyOn(Squad, 'find').mockResolvedValue({ id: 's1', name: 'Ficus' } as any))
      const event = await buildNotificationEvent(type, { workStreamId: 'ws1', squadId: 's1' })
      expect(event?.body).toBe(description.slice(0, 200))
      expect(pushPreview(event!).body).toBe('PR #1591 merged.')
    }
  )

  test('builds an agent question notification from persisted state', async () => {
    process.env.APP_URL = 'https://ficus.example'
    track(
      spyOn(questionsModule, 'getAgentQuestion').mockResolvedValue({
        id: '00000000-0000-4000-8000-000000000001',
        agentId: 'a1',
        squadId: 's1',
        ownerUserId: null,
        questionData: {
          questions: [
            {
              id: '1',
              type: 'text',
              question: ` [Which release should I target?](https://example.com/${'x'.repeat(600)}) `,
            },
            { id: '2', type: 'text', question: '  ' },
          ],
        },
        status: 'open',
        answer: null,
        answeredByUserId: null,
        createdAt: new Date().toISOString(),
        answeredAt: null,
      })
    )
    track(
      spyOn(Agent, 'find').mockResolvedValue({
        id: 'a1',
        agentTypeId: 'engineer',
        metadata: { name: 'Forge', purpose: 'Release prep' },
      } as any)
    )
    track(spyOn(Squad, 'find').mockResolvedValue({ id: 's1', name: 'Ficus' } as any))

    expect(
      await buildNotificationEvent('agent-question.created', {
        questionId: '00000000-0000-4000-8000-000000000001',
        agentId: 'forged',
      })
    ).toMatchObject({
      type: 'agent-question.created',
      actionId: 'agent-question:00000000-0000-4000-8000-000000000001',
      agentId: 'a1',
      squadId: 's1',
      squadName: 'Ficus',
      // Type first; the purpose stays out of a push its recipient may not be allowed to read.
      title: '❓ Engineer has a question',
      body: `[Which release should I target?](https://example.com/${'x'.repeat(600)})`.slice(0, 300),
      pushSource: { body: `[Which release should I target?](https://example.com/${'x'.repeat(600)})` },
      url: 'https://ficus.example/squads/s1/agents?agent=a1',
    })
  })

  test('builds personal agent question routing and rejects missing questions', async () => {
    process.env.APP_URL = 'https://ficus.example'
    const persisted = {
      id: '00000000-0000-4000-8000-000000000002',
      agentId: 'a-personal',
      squadId: null,
      ownerUserId: 'u1',
      questionData: { questions: [{ id: '1', type: 'text' as const, question: '' }] },
      status: 'open' as const,
      answer: null,
      answeredByUserId: null,
      createdAt: new Date().toISOString(),
      answeredAt: null,
    }
    const getQuestionSpy = track(
      spyOn(questionsModule, 'getAgentQuestion').mockImplementation(async (id) =>
        id === persisted.id ? persisted : null
      )
    )
    track(
      spyOn(Agent, 'find').mockResolvedValue({
        id: 'a-personal',
        agentTypeId: 'manager',
        metadata: {},
      } as any)
    )

    expect(await buildNotificationEvent('agent-question.created', { questionId: 42 })).toBeNull()
    expect(getQuestionSpy).not.toHaveBeenCalled()

    expect(await buildNotificationEvent('agent-question.created', { questionId: persisted.id })).toMatchObject({
      actionId: `agent-question:${persisted.id}`,
      agentId: 'a-personal',
      title: '❓ Manager has a question',
      body: 'Open Ficus to respond',
      // Squadless agents open in the Assistant's conversation view, not the legacy /chat page.
      url: `https://ficus.example${assistantAgentChatPath('a-personal')}`,
    })
    expect(await buildNotificationEvent('agent-question.created', {})).toBeNull()
    expect(await buildNotificationEvent('agent-question.created', { questionId: 'missing' })).toBeNull()
  })

  test('adds the work stream id to work stream notification events', async () => {
    track(
      spyOn(WorkStream, 'find').mockResolvedValue({
        id: 'ws1',
        squadId: 's1',
        title: 'Needs review',
        description: 'Review the changes',
        blockedPrompt: null,
      } as any)
    )
    track(spyOn(Squad, 'find').mockResolvedValue({ id: 's1', name: 'Ficus' } as any))
    track(
      spyOn(waitsModule, 'listOpenWaits').mockResolvedValue([
        { id: 'wait-review-1', workStreamId: 'ws1', type: 'review' } as any,
      ])
    )

    const event = await buildNotificationEvent('workStream.review', {
      workStreamId: 'ws1',
      squadId: 's1',
      waitId: 'wait-review-1',
    })

    expect(event).toMatchObject({
      type: 'workStream.review',
      squadId: 's1',
      squadName: 'Ficus',
      workStreamId: 'ws1',
      waitId: 'wait-review-1',
      actionId: 'workstream-review:ws1:wait-review-1',
    })
    expect(
      await buildNotificationEvent('workStream.review', {
        workStreamId: 'ws1',
        squadId: 'forged-squad',
        waitId: 'wait-review-1',
      })
    ).toBeNull()
  })

  test('uses the exact concurrent manual wait message for the notification body', async () => {
    track(spyOn(WorkStream, 'find').mockResolvedValue({ id: 'ws1', squadId: 's1', title: 'Blocked stream' } as any))
    track(spyOn(Squad, 'find').mockResolvedValue({ id: 's1', name: 'Ficus' } as any))
    track(
      spyOn(waitsModule, 'listOpenWaits').mockResolvedValue([
        { id: 'newer', workStreamId: 'ws1', type: 'manual', message: 'Newer unrelated wait' } as any,
        { id: 'target', workStreamId: 'ws1', type: 'manual', message: 'Exact target wait' } as any,
      ])
    )

    expect(
      await buildNotificationEvent('workStream.blocked', { workStreamId: 'ws1', squadId: 's1', waitId: 'target' })
    ).toMatchObject({
      waitId: 'target',
      actionId: 'workstream-blocked:ws1:target',
      body: 'Exact target wait',
    })
  })

  test('builds no human channel notification for owner-actor manual waits', async () => {
    track(spyOn(WorkStream, 'find').mockResolvedValue({ id: 'ws1', squadId: 's1', title: 'Held stream' } as any))
    track(spyOn(Squad, 'find').mockResolvedValue({ id: 's1', name: 'Ficus' } as any))
    const listOpenWaits = track(spyOn(waitsModule, 'listOpenWaits'))
    for (const actor of ['owner']) {
      listOpenWaits.mockResolvedValue([
        { id: 'target', workStreamId: 'ws1', type: 'manual', actor, message: 'Held for #353' } as any,
      ])
      // Exact target known.
      expect(
        await buildNotificationEvent('workStream.blocked', { workStreamId: 'ws1', squadId: 's1', waitId: 'target' })
      ).toBeNull()
      // Legacy payload without a wait id: no human-actor manual wait is open.
      expect(await buildNotificationEvent('workStream.blocked', { workStreamId: 'ws1', squadId: 's1' })).toBeNull()
    }
    // A human wait alongside keeps the legacy (no wait id) notification and names the human wait.
    listOpenWaits.mockResolvedValue([
      { id: 'hold', workStreamId: 'ws1', type: 'manual', actor: 'owner', message: 'Held for #353' } as any,
      { id: 'key', workStreamId: 'ws1', type: 'manual', actor: 'human', message: 'Need the API key' } as any,
    ])
    expect(await buildNotificationEvent('workStream.blocked', { workStreamId: 'ws1', squadId: 's1' })).toMatchObject({
      type: 'workStream.blocked',
      body: 'Need the API key',
    })
  })

  test('adds the agent id to execution notification events', async () => {
    const { Agent } = await import('../../entities/Agent')
    const { Execution } = await import('../../entities/Execution')
    track(
      spyOn(Agent, 'find').mockResolvedValue({
        id: 'a1',
        agentTypeId: 'engineer',
        squadId: 's1',
        metadata: { name: 'Engineer' },
      } as any)
    )
    track(
      spyOn(Execution, 'find').mockResolvedValue({
        id: 'e1',
        error: `[details](https://example.com/${'x'.repeat(600)})`,
      } as any)
    )
    track(spyOn(Squad, 'find').mockResolvedValue({ id: 's1', name: 'Ficus' } as any))

    const event = await buildNotificationEvent('execution.completed', { executionId: 'e1', agentId: 'a1' })

    expect(event).toMatchObject({
      type: 'execution.completed',
      squadId: 's1',
      squadName: 'Ficus',
      agentId: 'a1',
    })
    const failed = await buildNotificationEvent('execution.failed', { executionId: 'e1', agentId: 'a1' })
    expect(pushPreview(failed!).body).toBe('Engineer agent failed: details')
  })

  test('execution pushes name the type by its configured name and never say "agent" twice', async () => {
    const { Execution } = await import('../../entities/Execution')
    const agents: Record<string, unknown> = {
      general: { id: 'general', agentTypeId: 'general', squadId: null, metadata: { name: 'Quill' } },
      ops: { id: 'ops', agentTypeId: 'sysops', squadId: null, metadata: { name: 'Pike' } },
      helper: { id: 'helper', agentTypeId: 'general', squadId: null, metadata: {} },
    }
    track(spyOn(Agent, 'find').mockImplementation(async (id: string) => agents[id] as any))
    track(spyOn(Execution, 'find').mockResolvedValue({ id: 'e1', error: 'boom' } as any))
    const body = async (type: string, agentId: string) =>
      (await buildNotificationEvent(type, { executionId: 'e1', agentId }))!.body

    expect(await body('execution.completed', 'general')).toBe('General Purpose agent finished execution')
    expect(await body('execution.failed', 'general')).toBe('General Purpose agent failed: boom')
    expect(await body('execution.completed', 'ops')).toBe('Sysops agent finished execution')

    typeNames = { sysops: 'SysOps', general: 'Helper Agent' }
    expect(await body('execution.completed', 'ops')).toBe('SysOps agent finished execution')
    expect(await body('execution.failed', 'ops')).toBe('SysOps agent failed: boom')
    expect(await body('execution.completed', 'helper')).toBe('Helper Agent finished execution')
  })

  test('a question push names the asker by its configured type name', async () => {
    track(
      spyOn(questionsModule, 'getAgentQuestion').mockResolvedValue({
        id: '00000000-0000-4000-8000-000000000003',
        agentId: 'a1',
        squadId: null,
        ownerUserId: 'u1',
        questionData: { questions: [{ id: '1', type: 'text', question: 'Ship it?' }] },
        status: 'open',
        answer: null,
        answeredByUserId: null,
        createdAt: new Date().toISOString(),
        answeredAt: null,
      } as any)
    )
    track(spyOn(Agent, 'find').mockResolvedValue({ id: 'a1', agentTypeId: 'system-manager', metadata: {} } as any))
    typeNames = { 'system-manager': 'User Assistant' }
    expect(
      (await buildNotificationEvent('agent-question.created', { questionId: '00000000-0000-4000-8000-000000000003' }))!
        .title
    ).toBe('❓ User Assistant has a question')
  })

  test('links execution notifications to the squad Chats tab, or the Assistant view for squadless agents', async () => {
    process.env.APP_URL = 'https://ficus.example'
    const { Agent } = await import('../../entities/Agent')
    const { Execution } = await import('../../entities/Execution')
    const agents: Record<string, unknown> = {
      a1: { id: 'a1', agentTypeId: 'engineer', squadId: 's1', metadata: {} },
      system: { id: 'system', agentTypeId: 'manager', squadId: null, metadata: {} },
    }
    track(spyOn(Agent, 'find').mockImplementation(async (id: string) => agents[id] as any))
    track(spyOn(Execution, 'find').mockResolvedValue({ id: 'e1', error: 'boom' } as any))
    track(spyOn(Squad, 'find').mockResolvedValue({ id: 's1', name: 'Ficus' } as any))

    for (const type of ['execution.completed', 'execution.failed'] as const) {
      expect((await buildNotificationEvent(type, { executionId: 'e1', agentId: 'a1' }))?.url).toBe(
        'https://ficus.example/squads/s1/agents?agent=a1'
      )
      const squadless = await buildNotificationEvent(type, { executionId: 'e1', agentId: 'system' })
      expect(squadless?.url).toBe(`https://ficus.example${assistantAgentChatPath('system')}`)
      // A short, stable route: persisted notification URLs never carry the Assistant's internal state.
      expect(squadless?.url).toBe('https://ficus.example/assistant/agents/system')
      expect(squadless?.url).not.toContain('/chat/')
    }
  })

  test('adds message and sender routing fields to agent-sent inbox notification events', async () => {
    track(
      spyOn(InboxMessage, 'find').mockResolvedValue({
        id: 'm1',
        senderType: 'agent',
        senderId: 'a1',
        metadata: { sender: { squadId: 's1' } },
        subject: 'Question',
        content: 'Can you help?',
      } as any)
    )

    const event = await buildNotificationEvent('inbox.messageReceived', { messageId: 'm1' })

    expect(event).toMatchObject({
      type: 'inbox.messageReceived',
      messageId: 'm1',
      squadId: 's1',
      agentId: 'a1',
    })
  })

  /** Everything an alert can show when previews are off: the event minus its preview-only source. */
  function withoutPreviewSource(event: Awaited<ReturnType<typeof buildNotificationEvent>>) {
    const { pushSource: _previewOnly, ...rest } = event!
    return JSON.stringify(rest)
  }

  test('links saved Assistant updates to the conversation; the update text is preview-only', async () => {
    process.env.APP_URL = 'https://ficus.example/app'
    const conversationId = '507a9ac0-164e-4f49-9441-e57522bdc52b'
    track(
      spyOn(InboxMessage, 'find').mockResolvedValue({
        id: 'm-assistant',
        recipientType: 'voice_assistant',
        recipientId: `assistant:${conversationId}`,
        senderType: 'agent',
        senderId: 'a1',
        subject: 'Secret subject',
        content: 'The API key is sk-not-really; deployment finished.',
        metadata: { sender: { squadId: 's1' }, inReplyTo: 'r1', assistantTaskStatus: 'completed' },
      } as any)
    )

    const event = await buildNotificationEvent('inbox.messageReceived', { messageId: 'm-assistant' })

    expect(event).toEqual({
      type: 'inbox.messageReceived',
      messageId: 'm-assistant',
      // No attributed task: the destination still names the conversation.
      assistantDestination: {
        destination: 'assistant',
        destinationVersion: 1,
        assistantConversationId: conversationId,
      },
      title: 'Assistant update',
      body: 'A task has an update. Open Assistant to view it.',
      // No task to name: a generic title over the update text.
      pushSource: {
        title: 'Assistant update',
        body: 'The API key is sk-not-really; deployment finished.',
        subtitle: 'Assistant',
      },
      url: `https://ficus.example/app/?chat=open&assistantConversation=${conversationId}`,
      timestamp: expect.any(Date),
    })
    expect(taskLabel).not.toHaveBeenCalled()
    expect(withoutPreviewSource(event)).not.toContain('sk-not-really')
    expect(JSON.stringify(event)).not.toContain('Secret subject')
    expect(event?.agentId).toBeUndefined()
    // No squad: external channels (Discord, Slack, Telegram) never receive Assistant updates.
    expect(event?.squadId).toBeUndefined()
  })

  test('with previews on, Assistant pushes show the task name and update text; with previews off, only generic text', async () => {
    process.env.APP_URL = 'https://ficus.example'
    const conversationId = '507a9ac0-164e-4f49-9441-e57522bdc52b'
    const taskId = '6f3b8a1e-1c2d-4e5f-8a9b-0c1d2e3f4a5b'
    const messageId = '0f8fad5b-d9cb-469f-a165-70867728950e'
    // Marker words use letters outside a-f, so no UUID in the payload can contain them by chance.
    taskLabel.mockResolvedValue('Refund the Wexford order')
    for (const status of ['needs-input', 'completed', 'failed'] as const) {
      const find = spyOn(InboxMessage, 'find').mockResolvedValue({
        id: messageId,
        recipientType: 'voice_assistant',
        recipientId: `assistant:${conversationId}`,
        senderType: 'agent',
        senderId: 'a1',
        subject: 'Private subject',
        content: 'Should I **refund** the Wexford order to the Quillon card?',
        metadata: { sender: { squadId: 's1' }, inReplyTo: 'r1', assistantTaskStatus: status },
      } as any)
      try {
        // The projection that decided the push carries the task in the event data.
        const event = await buildNotificationEvent('inbox.messageReceived', {
          messageId,
          recipientType: 'voice_assistant',
          recipientId: `assistant:${conversationId}`,
          assistantPush: true,
          assistantTaskId: taskId,
        })
        // The label lookup is scoped to this conversation, so another conversation's task cannot name it.
        expect(taskLabel).toHaveBeenLastCalledWith(conversationId, taskId)
        expect(event).toMatchObject({
          messageId,
          assistantDestination: {
            destination: 'assistant',
            destinationVersion: 1,
            assistantConversationId: conversationId,
            assistantTaskId: taskId,
          },
          title: 'Assistant update',
          body: 'A task has an update. Open Assistant to view it.',
          // Older app builds keep using the conversation URL.
          url: `https://ficus.example/?chat=open&assistantConversation=${conversationId}`,
        })
        // Previews on: the shared presentation every push channel sends names the task and the update.
        expect(pushPreview(event!)).toEqual({
          title: 'Refund the Wexford order',
          body: 'Should I refund the Wexford order to the Quillon card?',
          subtitle: 'Assistant',
        })
        // Previews off: channels build the alert without the preview, which stays generic.
        expect(pushAlertText({ eventType: pushEventType(event!.type) })).toEqual({
          title: 'New inbox message',
          body: 'Open Ficus to see details.',
        })
        const serialized = withoutPreviewSource(event)
        for (const text of ['refund', 'Wexford', 'Quillon', 'Private subject']) expect(serialized).not.toContain(text)
        expect(JSON.stringify(event)).not.toContain('Private subject')
      } finally {
        find.mockRestore()
      }
    }
  })

  test('an Assistant task that does not resolve falls back to a generic title over the update text', async () => {
    const conversationId = '507a9ac0-164e-4f49-9441-e57522bdc52b'
    const taskId = '6f3b8a1e-1c2d-4e5f-8a9b-0c1d2e3f4a5b'
    const content = 'Deploy finished.'
    track(
      spyOn(InboxMessage, 'find').mockResolvedValue({
        id: 'm-update',
        recipientType: 'voice_assistant',
        recipientId: `assistant:${conversationId}`,
        senderType: 'agent',
        senderId: 'a1',
        subject: '',
        content,
        metadata: {},
      } as any)
    )
    const build = () =>
      buildNotificationEvent('inbox.messageReceived', { messageId: 'm-update', assistantTaskId: taskId })

    // Missing, from another conversation, or an unreadable store: never another task's name.
    for (const outcome of ['missing', 'error'] as const) {
      if (outcome === 'missing') taskLabel.mockResolvedValueOnce(null)
      else taskLabel.mockRejectedValueOnce(new Error('database unavailable'))
      const event = await build()
      expect(event?.assistantDestination).toEqual({
        destination: 'assistant',
        destinationVersion: 1,
        assistantConversationId: conversationId,
        assistantTaskId: taskId,
      })
      expect(pushPreview(event!)).toEqual({ title: 'Assistant update', body: content, subtitle: 'Assistant' })
    }

    // An update with no text keeps the generic body rather than an empty alert.
    taskLabel.mockResolvedValueOnce('Ship the release')
    track(
      spyOn(InboxMessage, 'find').mockResolvedValue({
        id: 'm-empty',
        recipientType: 'voice_assistant',
        recipientId: `assistant:${conversationId}`,
        senderType: 'agent',
        senderId: 'a1',
        subject: '',
        content: '  ',
        metadata: {},
      } as any)
    )
    expect(pushPreview((await build())!)).toEqual({
      title: 'Ship the release',
      body: 'A task has an update. Open Assistant to view it.',
      subtitle: 'Assistant',
    })
  })

  test('the Assistant task falls back to server-owned metadata and ignores a malformed task id', async () => {
    const conversationId = '507a9ac0-164e-4f49-9441-e57522bdc52b'
    const taskId = '6f3b8a1e-1c2d-4e5f-8a9b-0c1d2e3f4a5b'
    const message = (metadata: Record<string, unknown>) =>
      ({
        id: 'm-system',
        recipientType: 'voice_assistant',
        recipientId: `assistant:${conversationId}`,
        senderType: 'system',
        senderId: null,
        subject: 'Task cancelled',
        content: 'Squad archived',
        metadata,
      }) as any
    track(spyOn(InboxMessage, 'find').mockResolvedValueOnce(message({ assistantTaskId: taskId })))
    expect(
      (await buildNotificationEvent('inbox.messageReceived', { messageId: 'm-system' }))?.assistantDestination
    ).toEqual({
      destination: 'assistant',
      destinationVersion: 1,
      assistantConversationId: conversationId,
      assistantTaskId: taskId,
    })
    expect(taskLabel).toHaveBeenLastCalledWith(conversationId, taskId)
    spies.pop()?.mockRestore()
    track(spyOn(InboxMessage, 'find').mockResolvedValueOnce(message({ assistantTaskId: 'not a task' })))
    expect(
      (await buildNotificationEvent('inbox.messageReceived', { messageId: 'm-system', assistantTaskId: 'nope' }))
        ?.assistantDestination
    ).toEqual({ destination: 'assistant', destinationVersion: 1, assistantConversationId: conversationId })
    // A malformed id is never looked up.
    expect(taskLabel).toHaveBeenCalledTimes(1)
  })

  test('inbox pushes outside saved Assistant conversations carry no Assistant destination', async () => {
    track(
      spyOn(InboxMessage, 'find').mockResolvedValue({
        id: 'm-user',
        recipientType: 'user',
        recipientId: 'u1',
        senderType: 'agent',
        senderId: 'a1',
        subject: 'Hi',
        content: 'Hello',
        metadata: { sender: { squadId: 's1' } },
      } as any)
    )
    const event = await buildNotificationEvent('inbox.messageReceived', { messageId: 'm-user' })
    expect(event?.assistantDestination).toBeUndefined()
  })

  test('copies exact Action Center targets only from trusted system inbox metadata', async () => {
    track(
      spyOn(InboxMessage, 'find').mockImplementation(
        async (id: string) =>
          ({
            id,
            senderType: id === 'trusted' ? 'system' : 'user',
            senderId: id === 'trusted' ? null : 'user-1',
            metadata: {
              workStreamId: 'ws1',
              waitId: 'wait1',
              questionId: '00000000-0000-4000-8000-000000000001',
              actionId: 'workstream-blocked:ws1:wait1',
            },
            subject: 'Needs attention',
            content: 'Open the exact action.',
          }) as any
      )
    )

    expect(await buildNotificationEvent('inbox.messageReceived', { messageId: 'trusted' })).toMatchObject({
      workStreamId: 'ws1',
      waitId: 'wait1',
      questionId: '00000000-0000-4000-8000-000000000001',
      actionId: 'workstream-blocked:ws1:wait1',
    })
    const spoofed = await buildNotificationEvent('inbox.messageReceived', { messageId: 'spoofed' })
    expect(spoofed?.workStreamId).toBeUndefined()
    expect(spoofed?.waitId).toBeUndefined()
    expect(spoofed?.questionId).toBeUndefined()
    expect(spoofed?.actionId).toBeUndefined()
  })

  test.each(['done', 'canceled', 'review'])(
    'preserves squad routing for system work-stream %s inbox pushes',
    async (event) => {
      const squadId = '00000000-0000-4000-8000-000000000002'
      track(
        spyOn(InboxMessage, 'find').mockResolvedValue({
          id: 'lifecycle-message',
          senderType: 'system',
          metadata: { workStreamId: 'ws1', squadId, event },
          subject: 'Work stream update',
          content: 'Open the work stream.',
        } as any)
      )
      track(spyOn(Squad, 'find').mockResolvedValue({ id: squadId, name: 'Engineering' } as any))
      expect(await buildNotificationEvent('inbox.messageReceived', { messageId: 'lifecycle-message' })).toMatchObject({
        type: 'inbox.messageReceived',
        notificationKind: `workStream.${event}`,
        messageId: 'lifecycle-message',
        workStreamId: 'ws1',
        squadId,
        squadName: 'Engineering',
      })
    }
  )

  test('does not infer work-stream squad routing from user-authored metadata', async () => {
    track(
      spyOn(InboxMessage, 'find').mockResolvedValue({
        id: 'spoofed',
        senderType: 'user',
        senderId: 'user1',
        metadata: { workStreamId: 'ws1', squadId: '00000000-0000-4000-8000-000000000002', event: 'done' },
        subject: 'Update',
        content: 'Body',
      } as any)
    )
    const lookup = track(spyOn(Squad, 'find').mockResolvedValue(null))
    const event = await buildNotificationEvent('inbox.messageReceived', { messageId: 'spoofed' })
    expect(event?.squadId).toBeUndefined()
    expect(event?.workStreamId).toBeUndefined()
    expect(lookup).not.toHaveBeenCalled()
  })

  test('keeps the inbox target when a work-stream squad no longer exists', async () => {
    track(
      spyOn(InboxMessage, 'find').mockResolvedValue({
        id: 'orphaned',
        senderType: 'system',
        metadata: { workStreamId: 'ws1', squadId: '00000000-0000-4000-8000-000000000002', event: 'done' },
        subject: 'Update',
        content: 'Body',
      } as any)
    )
    track(spyOn(Squad, 'find').mockResolvedValue(null))
    const event = await buildNotificationEvent('inbox.messageReceived', { messageId: 'orphaned' })
    expect(event?.messageId).toBe('orphaned')
    expect(event?.squadId).toBeUndefined()
  })

  test('uses the stored push presentation for system inbox messages and ignores it from other senders', async () => {
    const push = {
      title: 'Completed: #197 · Validate deletion',
      body: 'Next steps: ship it',
      subtitle: 'Platform',
      collapseKey: 'ws:abc',
      threadKey: 'squad:def',
      interruptionLevel: 'passive',
      source: { title: '**Full title**', body: '`**literal**` content', subtitle: '*Platform*' },
    }
    track(
      spyOn(InboxMessage, 'find').mockImplementation(
        async (id: string) =>
          ({
            id,
            senderType: id === 'system' ? 'system' : 'agent',
            senderId: id === 'system' ? null : 'a1',
            metadata: { push, ...(id === 'system' ? {} : { sender: { squadId: 's1' } }) },
            subject: 'Work Stream done: #197 · Validate deletion',
            content: 'Work stream "#197 · Validate deletion" has been completed.',
          }) as any
      )
    )

    expect(await buildNotificationEvent('inbox.messageReceived', { messageId: 'system' })).toMatchObject({
      title: push.title,
      body: push.body,
      subtitle: 'Platform',
      collapseKey: 'ws:abc',
      threadKey: 'squad:def',
      interruptionLevel: 'passive',
    })
    const system = await buildNotificationEvent('inbox.messageReceived', { messageId: 'system' })
    expect(pushPreview(system!)).toEqual({ title: 'Full title', body: '**literal** content', subtitle: 'Platform' })
    const agent = await buildNotificationEvent('inbox.messageReceived', { messageId: 'agent' })
    expect(agent).toMatchObject({ title: 'Work Stream done: #197 · Validate deletion' })
    expect(agent?.body).toBe('Work stream "#197 · Validate deletion" has been completed.')
    expect(agent?.subtitle).toBeUndefined()
    expect(agent?.collapseKey).toBeUndefined()
    expect(pushPreview(agent!).body).toBe(agent!.body)
  })

  test('adds fleet alert squad routing while provider-global alerts remain squadless', async () => {
    track(
      spyOn(InboxMessage, 'find').mockImplementation(async (id: string) => {
        if (id === 'fleet-squad') {
          return {
            id,
            senderType: 'system',
            senderId: null,
            metadata: {
              source: 'fleet-alert',
              squadId: '11111111-1111-4111-8111-111111111111',
              incidentKind: 'squad_dead_fleet',
              phase: 'alert',
            },
            subject: 'Execution fleet stalled',
            content: 'No execution starts while actionable work is waiting.',
          } as any
        }
        if (id === 'fleet-manager') {
          return {
            id,
            senderType: 'system',
            senderId: null,
            recipientType: 'agent',
            recipientId: 'manager-1',
            metadata: {
              source: 'fleet-incident-manager',
              audience: 'manager',
              squadId: '11111111-1111-4111-8111-111111111111',
            },
            subject: 'Manager fleet alert',
            content: 'Manager-only work injection.',
          } as any
        }
        if (id === 'fleet-invalid') {
          return {
            id,
            senderType: 'system',
            senderId: null,
            metadata: { source: 'fleet-alert', squadId: 'not-a-uuid' },
            subject: 'Malformed fleet alert',
            content: 'Malformed squad routing must be ignored.',
          } as any
        }
        if (id === 'fleet-spoof') {
          return {
            id,
            senderType: 'user',
            senderId: 'user-1',
            metadata: { source: 'fleet-alert', squadId: '11111111-1111-4111-8111-111111111111' },
            subject: 'Spoofed fleet alert',
            content: 'This must not receive fleet routing.',
          } as any
        }
        return {
          id,
          senderType: 'system',
          senderId: null,
          metadata: { source: 'fleet-alert', provider: 'openai-codex', phase: 'alert' },
          subject: 'Provider unhealthy',
          content: 'Authentication requires operator attention.',
        } as any
      })
    )
    const squadFindSpy = track(
      spyOn(Squad, 'find').mockResolvedValue({ id: '11111111-1111-4111-8111-111111111111', name: 'Ficus' } as any)
    )

    const squadAlert = await buildNotificationEvent('inbox.messageReceived', { messageId: 'fleet-squad' })
    const providerAlert = await buildNotificationEvent('inbox.messageReceived', { messageId: 'fleet-provider' })
    const invalidAlert = await buildNotificationEvent('inbox.messageReceived', { messageId: 'fleet-invalid' })
    const managerAlert = await buildNotificationEvent('inbox.messageReceived', { messageId: 'fleet-manager' })
    const spoofAlert = await buildNotificationEvent('inbox.messageReceived', { messageId: 'fleet-spoof' })

    expect(squadAlert).toMatchObject({
      type: 'inbox.messageReceived',
      messageId: 'fleet-squad',
      source: 'fleet-alert',
      squadId: '11111111-1111-4111-8111-111111111111',
      squadName: 'Ficus',
    })
    expect(providerAlert).toMatchObject({
      type: 'inbox.messageReceived',
      messageId: 'fleet-provider',
      source: 'fleet-alert',
    })
    expect(providerAlert?.squadId).toBeUndefined()
    expect(providerAlert?.squadName).toBeUndefined()
    expect(invalidAlert && 'source' in invalidAlert ? invalidAlert.source : undefined).toBeUndefined()
    expect(invalidAlert?.squadId).toBeUndefined()
    expect(invalidAlert?.squadName).toBeUndefined()
    expect(spoofAlert && 'source' in spoofAlert ? spoofAlert.source : undefined).toBeUndefined()
    expect(spoofAlert?.squadId).toBeUndefined()
    expect(spoofAlert?.squadName).toBeUndefined()
    expect(managerAlert && 'source' in managerAlert ? managerAlert.source : undefined).toBeUndefined()
    expect(managerAlert?.squadId).toBeUndefined()
    expect(managerAlert?.squadName).toBeUndefined()
    expect(squadFindSpy).toHaveBeenCalledTimes(1)
  })

  test('does not add agent chat routing fields to non-agent inbox notification events', async () => {
    track(
      spyOn(InboxMessage, 'find').mockResolvedValue({
        id: 'm2',
        senderType: 'system',
        senderId: null,
        metadata: {},
        subject: 'System message',
        content: 'FYI',
      } as any)
    )

    const event = await buildNotificationEvent('inbox.messageReceived', { messageId: 'm2' })

    expect(event).toMatchObject({
      type: 'inbox.messageReceived',
      messageId: 'm2',
    })
    expect(event?.squadId).toBeUndefined()
    expect(event?.agentId).toBeUndefined()
  })
})

describe('getAppOrigin', () => {
  test('normalizes APP_URL to lowercase origin without a trailing slash, keeping a base path', () => {
    expect(getAppOrigin('https://Ficus.Example.com/')).toBe('https://ficus.example.com')
    expect(getAppOrigin('https://ficus.example.com')).toBe('https://ficus.example.com')
    expect(getAppOrigin('http://localhost:3000/tau/')).toBe('http://localhost:3000/tau')
  })

  test('native routing shares APP_URL authority and legacy PUBLIC_URL fallback', () => {
    const previous = { APP_URL: process.env.APP_URL, PUBLIC_URL: process.env.PUBLIC_URL }
    try {
      process.env.APP_URL = 'https://home.example.com/ficus/'
      process.env.PUBLIC_URL = 'https://legacy.example.com'
      expect(getAppOrigin()).toBe('https://home.example.com/ficus')
      delete process.env.APP_URL
      expect(getAppOrigin()).toBe('https://legacy.example.com')
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })

  test('is undefined when APP_URL is unset or not a URL', () => {
    delete process.env.APP_URL
    expect(getAppOrigin()).toBeUndefined()
    expect(getAppOrigin('')).toBeUndefined()
    expect(getAppOrigin('not a url')).toBeUndefined()
  })
})

describe('getAppOrigin from the public address setting', () => {
  test('follows the stored public address when APP_URL is unset', async () => {
    await withStoredPublicAppUrl('https://Settings.Example.com/app/', () => {
      expect(getAppOrigin()).toBe('https://settings.example.com/app')
    })
  })
})
