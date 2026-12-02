import { describe, expect, test } from 'bun:test'
import type { Message, MessageMetadata } from '@ficus/shared'
import type { RenderItem } from './types'
import {
  beginComposerMessageEdit,
  cancelComposerMessageEdit,
  composerMessageEditChanged,
  composerMessageEditGone,
  composerMessageEditRequest,
  editableMessageId,
  isReplacedMessage,
} from './edit'

let clock = Date.parse('2026-12-01T12:00:00Z')
const me = 'user-me'

function message(
  role: Message['role'],
  content: string,
  metadata: MessageMetadata,
  extra: Partial<Message> = {}
): Message {
  clock += 1000
  return {
    id: `${role}-${content}`,
    agentId: 'agent-1',
    role,
    content,
    metadata,
    pending: false,
    createdAt: new Date(clock),
    ...extra,
  }
}

/** A delivered chat message and its reply, as the server stores them. */
function turn(text: string, userId = me) {
  const execution = `exec-${text}`
  const entry = `entry-${text}`
  return [
    message('human', text, {
      source: 'user_chat',
      sender: { userId, name: 'Someone' },
      executionId: execution,
      sessionEntryId: entry,
      consumedAt: new Date(clock).toISOString(),
      streamGroupId: `${execution}:session:${entry}:0`,
    }),
    message('assistant', `reply to ${text}`, {
      executionId: execution,
      streamGroupId: `${execution}:session:${entry}:1`,
    }),
  ]
}

describe('editableMessageId', () => {
  test('is the latest message the user sent, with its reply', () => {
    const history = [...turn('first'), ...turn('second')]
    expect(editableMessageId(history, me, 'idle')).toBe('human-second')
    // History order does not matter.
    expect(editableMessageId([...history].reverse(), me, 'idle')).toBe('human-second')
  })

  test('is offered while the agent is live, and not while it is dormant, terminated or not yet known', () => {
    const history = turn('only')
    for (const status of ['idle', 'active', 'waiting-input', 'compacting', 'resetting'] as const)
      expect(editableMessageId(history, me, status)).toBe('human-only')
    // The server refuses an edit to a dormant agent: a new message wakes it, an edit does not.
    expect(editableMessageId(history, me, 'dormant')).toBeNull()
    expect(editableMessageId(history, me, 'terminated')).toBeNull()
    expect(editableMessageId(history, me, undefined)).toBeNull()
    expect(editableMessageId(history, me, null)).toBeNull()
  })

  test('ignores queued messages behind it', () => {
    const queued = message(
      'human',
      'queued',
      { source: 'user_chat', sender: { userId: me, name: 'Me' } },
      {
        pending: true,
        queued: true,
      }
    )
    expect(editableMessageId([...turn('first'), queued], me, 'idle')).toBe('human-first')
  })

  test('is nothing while the latest message has not reached the agent', () => {
    const first = turn('first')
    const opening = message(
      'human',
      'starting',
      { source: 'user_chat', sender: { userId: me, name: 'Me' } },
      {
        pending: true,
        queued: false,
      }
    )
    expect(editableMessageId([...first, opening], me, 'idle')).toBeNull()
  })

  test('is nothing for another person\u2019s latest message or without a user', () => {
    expect(editableMessageId(turn('theirs', 'user-other'), me, 'idle')).toBeNull()
    expect(editableMessageId(turn('mine'), null, 'idle')).toBeNull()
  })

  test('is nothing once other input followed it', () => {
    const first = turn('first')
    const inbox = message('human', 'inbox delivery', { source: 'inbox', consumedAt: new Date().toISOString() })
    expect(editableMessageId([...first, inbox], me, 'idle')).toBeNull()
    const second = turn('second')
    const notice = message('assistant', '[System] Session history reset.', { isSystem: true })
    expect(editableMessageId([...first, ...second, notice], me, 'idle')).toBeNull()
    expect(editableMessageId([...first, ...second], me, 'idle')).toBe('human-second')
  })

  test('counts the stop notice of its reply as part of the reply', () => {
    const [question, reply] = turn('question')
    const notice = message('assistant', '[System] Agent was interrupted.', {
      systemMessageKey: `interrupted:${reply!.metadata!.streamGroupId!.replace(/1$/, '')}1`,
    })
    expect(editableMessageId([question!, reply!, notice], me, 'idle')).toBe('human-question')
  })

  test('is nothing when it reached the agent in one delivery with another message', () => {
    const [mine, reply] = turn('mine')
    const theirs = message('human', 'theirs', {
      ...mine!.metadata,
      sender: { userId: 'user-other', name: 'Other' },
    })
    expect(editableMessageId([mine!, theirs, reply!], me, 'idle')).toBeNull()
  })

  test('is editable when it was sent during a running turn and delivered later', () => {
    // Sent while the previous reply was still running: written before that reply's last row, but
    // received after it. The reply that came before it is not "after" it.
    const [first, firstReply] = turn('first')
    const sentEarly = message('human', 'sent early', {
      source: 'user_chat',
      sender: { userId: me, name: 'Me' },
      executionId: 'exec-first',
      sessionEntryId: 'entry-early',
      streamGroupId: 'exec-first:session:entry-early:0',
    })
    const lateReplyRow = message('assistant', 'more of the first reply', {
      executionId: 'exec-first',
      streamGroupId: 'exec-first:session:entry-first:1',
    })
    sentEarly.metadata!.consumedAt = new Date(clock + 500).toISOString()
    const answer = message('assistant', 'answer to sent early', {
      executionId: 'exec-first',
      streamGroupId: 'exec-first:session:entry-early:1',
    })
    expect(editableMessageId([first!, firstReply!, sentEarly, lateReplyRow, answer], me, 'idle')).toBe(
      'human-sent early'
    )
  })

  describe('after Stop', () => {
    const notice = (group: string) =>
      message('assistant', '[System] Agent was interrupted.', { systemMessageKey: `interrupted:${group}` })

    /** The opening message of a turn Stop ended before it reached the agent: pending, queued, held back. */
    function stoppedOpening(text: string, userId = me, extra: Partial<Message> = {}) {
      return message(
        'human',
        text,
        {
          source: 'user_chat',
          sender: { userId, name: 'Someone' },
          deliveryMode: 'steer',
          executionId: `exec-${text}`,
        },
        { pending: true, queued: true, heldBack: { queuedBefore: false }, ...extra }
      )
    }

    /** Input queued into a turn: queued, never held back. */
    const queuedInto = (text: string, executionId: string, extra: Partial<Message> = {}) =>
      message(
        'human',
        text,
        { source: 'user_chat', sender: { userId: me, name: 'Me' }, deliveryMode: 'steer', executionId },
        { pending: true, queued: true, ...extra }
      )

    test('keeps the latest message editable when Stop landed after it reached the agent', () => {
      const [question, reply] = turn('question')
      expect(editableMessageId([question!, reply!, notice('exec-question:session:entry-question:1')], me, 'idle')).toBe(
        'human-question'
      )
      // Stop before the runner recorded the entry: the notice is keyed to the entry the stop found.
      expect(editableMessageId([question!, notice('exec-question:session:entry-question:0')], me, 'idle')).toBe(
        'human-question'
      )
    })

    test('offers the message Stop held back before it reached the agent, not the one before it', () => {
      const first = turn('first')
      const typo = stoppedOpening('typo')
      // Stopped while queued: no notice at all.
      expect(editableMessageId([...first, typo], me, 'idle')).toBe('human-typo')
      // Stopped after the turn started (or its claim was released): the notice names the turn.
      expect(editableMessageId([...first, typo, notice('exec-typo:run-1:1')], me, 'idle')).toBe('human-typo')
    })

    test('still blocks on a notice from another turn', () => {
      const [question, reply] = turn('question')
      // Another run of the same execution, not this message's reply.
      expect(editableMessageId([question!, reply!, notice('exec-question:run-2:1')], me, 'idle')).toBeNull()
      const first = turn('first')
      const typo = stoppedOpening('typo')
      expect(editableMessageId([...first, typo, notice('exec-other:run-1:1')], me, 'idle')).toBeNull()
    })

    test('offers nothing when the held-back message cannot be edited', () => {
      const first = turn('first')
      // Another person's message was held back: it is the latest, so mine is not editable.
      expect(editableMessageId([...first, stoppedOpening('theirs', 'user-other')], me, 'idle')).toBeNull()
      // A claimed row may already be in the agent's session.
      expect(
        editableMessageId([...first, stoppedOpening('claimed', me, { injectedAt: new Date() })], me, 'idle')
      ).toBeNull()
      // Queued input ahead of it would reach the agent first; the server says so, loaded or not.
      const one = stoppedOpening('one')
      const two = stoppedOpening('two', me, { heldBack: { queuedBefore: true } })
      expect(editableMessageId([...first, one, two], me, 'idle')).toBeNull()
      expect(editableMessageId([...first, two], me, 'idle')).toBeNull()
    })

    test('skips interrupts queued into the stopped turn, which stay ordinary queued input', () => {
      const first = turn('first')
      const typo = stoppedOpening('typo')
      const interrupt = queuedInto('interrupt', 'exec-typo')
      expect(editableMessageId([...first, typo, interrupt], me, 'idle')).toBe('human-typo')
    })

    test('never offers input queued into a turn without a message of its own', () => {
      // A continuation or resume has no opening message: its first queued input is not one either,
      // even while it runs and even after Stop.
      const first = turn('first')
      const followUp = queuedInto('follow-up', 'exec-continuation')
      expect(editableMessageId([...first, followUp], me, 'active')).toBe('human-first')
      expect(editableMessageId([...first, followUp], me, 'idle')).toBe('human-first')
    })

    test('offers nothing while other input is claimed for delivery', () => {
      // A claim left by a stopped run may already be in the session; the server refuses until it settles.
      const first = turn('first')
      const claimed = queuedInto('claimed interrupt', 'exec-first', { injectedAt: new Date() })
      expect(editableMessageId([...first, claimed], me, 'idle')).toBeNull()
      const typo = stoppedOpening('typo')
      const stale = queuedInto('stale claim', 'exec-typo', { injectedAt: new Date() })
      expect(editableMessageId([...first, typo, stale], me, 'idle')).toBeNull()
    })
  })

  test('skips replaced rows, so the edited message becomes editable again', () => {
    const [original, reply] = turn('original')
    const replaced = [original!, reply!].map((row) => ({
      ...row,
      metadata: { ...row.metadata, replacedAt: new Date().toISOString() },
    }))
    expect(isReplacedMessage(replaced[0]!)).toBe(true)
    expect(editableMessageId([...turn('first'), ...replaced], me, 'idle')).toBe('human-first')
    expect(editableMessageId([...replaced, ...turn('edited')], me, 'idle')).toBe('human-edited')
  })
})

describe('composer message edit', () => {
  const original = turn('look at this')[0]!
  original.metadata = { ...original.metadata, imageIds: ['img-1', 'img-2'] }

  test('fills the composer with the message and its stored attachments, and cancel restores the draft', () => {
    const previous = { text: 'half-written draft', attachments: [{ id: 'draft-img' }] }
    const { edit, draft } = beginComposerMessageEdit(previous, original, (id) => ({ id }))
    expect(draft).toEqual({ text: 'look at this', attachments: [{ id: 'img-1' }, { id: 'img-2' }] })
    expect(edit.messageId).toBe(original.id)
    expect(cancelComposerMessageEdit(edit)).toEqual(previous)
  })

  test('tells whether anything changed and builds the request with the resulting image set', () => {
    const { edit } = beginComposerMessageEdit({ text: '', attachments: [] }, original, (id) => id)
    expect(composerMessageEditChanged(edit, 'look at this ', ['img-1', 'img-2'])).toBe(false)
    expect(composerMessageEditChanged(edit, 'look at this', ['img-1'])).toBe(true)
    expect(composerMessageEditChanged(edit, 'look here', ['img-1', 'img-2'])).toBe(true)
    expect(composerMessageEditRequest('look here', ['img-1', 'img-3'], 'client-1')).toEqual({
      content: 'look here',
      imageIds: ['img-1', 'img-3'],
      clientId: 'client-1',
    })
    expect(composerMessageEditRequest('text only', [])).toEqual({ content: 'text only' })
  })

  describe('when the edited message is gone', () => {
    const delivered = (message: Message, mergedFrom = [message]): RenderItem => ({
      kind: 'persisted',
      id: mergedFrom[0]!.id,
      message: mergedFrom[0]!,
      mergedFrom,
      blocks: [],
    })
    const queuedRow = (id: string, accepted = true): RenderItem => ({
      kind: 'pending',
      id,
      ...(accepted ? { messageId: id } : {}),
      content: 'queued',
      status: 'queued',
      queued: true,
    })
    const earlier = turn('earlier')[0]!

    test('keeps the edit while its message is delivered, merged into a row, or queued', () => {
      expect(composerMessageEditGone({ messageId: original.id }, [delivered(earlier), delivered(original)])).toBe(false)
      expect(composerMessageEditGone({ messageId: original.id }, [delivered(earlier, [earlier, original])])).toBe(false)
      expect(composerMessageEditGone({ messageId: 'held-back' }, [delivered(earlier), queuedRow('held-back')])).toBe(
        false
      )
    })

    test('leaves the edit once neither a delivered nor an accepted queued row shows it', () => {
      expect(composerMessageEditGone({ messageId: 'held-back' }, [delivered(earlier), queuedRow('other')])).toBe(true)
      // An optimistic send the server has not accepted yet is not the edited message, even with its ID as key.
      expect(composerMessageEditGone({ messageId: 'held-back' }, [queuedRow('held-back', false)])).toBe(true)
      expect(composerMessageEditGone({ messageId: 'held-back' }, [])).toBe(true)
    })
  })
})
