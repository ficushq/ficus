import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { HeldMessageEntry, HeldMessagesHeader } from './HeldMessages'

const item = {
  id: 'a1',
  kind: 'code-host-event' as const,
  origin: 'external' as const,
  arrivedAt: '2026-12-09T06:01:00.000Z',
  senderDisplay: 'GitHub',
  subject: 'CI failed on PR 12',
  preview: 'typecheck failed',
}

describe('held messages', () => {
  test('the header is a polite live status line with the summary', () => {
    const html = renderToStaticMarkup(
      <HeldMessagesHeader label="3 messages held until this work stream has capacity (2 of 5)" />
    )
    expect(html).toContain('role="status"')
    expect(html).toContain('aria-live="polite"')
    expect(html).toContain('3 messages held until this work stream has capacity (2 of 5)')
  })

  test('an entry says what it is, who sent it, and that it waits for queue admission, with no controls', () => {
    const html = renderToStaticMarkup(<HeldMessageEntry item={item} />)
    expect(html).toContain('GitHub event · GitHub')
    expect(html).toContain('CI failed on PR 12')
    expect(html).toContain('typecheck failed')
    expect(html).toContain('Received · waiting for queue admission')
    // Held items are not accepted yet: no delivery-mode picker, no cancel.
    expect(html).not.toContain('<button')
    expect(html).not.toContain('<select')
  })

  test('an entry held by something other than capacity says so', () => {
    const html = renderToStaticMarkup(<HeldMessageEntry item={{ ...item, heldBy: 'Held by an open question' }} />)
    expect(html).toContain('Held by an open question')
    expect(html).not.toContain('waiting for queue admission')
  })

  test('a held answer shows the same answer card a delivered answer shows', () => {
    const html = renderToStaticMarkup(
      <HeldMessageEntry
        item={{
          ...item,
          kind: 'answer',
          origin: 'person',
          senderDisplay: 'Noah',
          questionAnswer: {
            questionId: 'question-1',
            answeredBy: 'Noah',
            answeredAt: '2026-12-09T06:00:00.000Z',
            questions: [
              { questionId: 'color', question: 'Pick a color?', choices: [{ label: 'Blue', value: 'blue' }] },
            ],
          },
        }}
      />
    )
    expect(html).toContain('aria-label="Question answer"')
    expect(html).toContain('Answered by Noah')
    expect(html).toContain('>Blue<')
    expect(html).toContain('Received · waiting for queue admission')
  })
})
