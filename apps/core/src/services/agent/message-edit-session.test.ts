import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { controlledPiSession } from '../../test-utils/controlled-pi-session'
import { applyMessageEditToSession, MESSAGE_EDIT_SESSION_ENTRY } from './message-edit-session'

type Fixture = Awaited<ReturnType<typeof controlledPiSession>>

const roots: string[] = []
const sessions: Fixture['session'][] = []

afterEach(() => {
  for (const session of sessions.splice(0)) session.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function fixture(manager?: (root: string) => SessionManager) {
  const root = mkdtempSync(join(tmpdir(), 'pi-message-edit-'))
  roots.push(root)
  const built = await controlledPiSession(root, manager?.(root))
  sessions.push(built.session)
  return { ...built, root }
}

/** Send one prompt and let the model answer it. */
async function turn(f: Fixture, text: string, deliveryId: string) {
  const index = f.requests.length
  const run = f.session.prompt(text, { deliveryId })
  await f.waitForRequest(index + 1)
  f.reply(index)
  await run
}

function userEntryId(f: Fixture, deliveryId: string): string {
  const entry = f.session.sessionManager
    .getEntries()
    .find((candidate) => candidate.type === 'message' && candidate.deliveryId === deliveryId)
  if (!entry) throw new Error(`no entry for ${deliveryId}`)
  return entry.id
}

function userTexts(context: { messages: Array<{ role: string; content: unknown }> }): string[] {
  return context.messages
    .filter((message) => message.role === 'user')
    .map((message) =>
      typeof message.content === 'string'
        ? message.content
        : (message.content as Array<{ type: string; text?: string }>)
            .filter((block) => block.type === 'text')
            .map((block) => block.text)
            .join('')
    )
}

describe('applyMessageEditToSession', () => {
  it('answers the edited text without the original turn on the active path', async () => {
    const f = await fixture()
    await turn(f, 'first question', 'first')
    await turn(f, 'original question', 'original')
    const originalEntry = userEntryId(f, 'original')

    const result = await applyMessageEditToSession(f.session, 'edited-row', {
      messageId: 'original-row',
      sessionEntryId: originalEntry,
      executionId: 'execution-1',
    })
    expect(result).toBe('applied')

    await turn(f, 'edited question', 'edited')
    expect(userTexts(f.requests.at(-1)!)).toEqual(['first question', 'edited question'])
    // The model saw the first reply but not the replaced one.
    expect(f.requests.at(-1)!.messages.filter((message) => message.role === 'assistant')).toHaveLength(1)
    // Nothing is deleted: the original stays in the file on an abandoned branch.
    expect(f.session.sessionManager.getEntry(originalEntry)).toBeDefined()
    expect(f.session.sessionManager.getBranch().some((entry) => entry.id === originalEntry)).toBe(false)
  })

  it('keeps the rewind after the session is reopened from disk, and does not rewind twice', async () => {
    const f = await fixture()
    await turn(f, 'first question', 'first')
    await turn(f, 'original question', 'original')
    const originalEntry = userEntryId(f, 'original')
    const editOf = { messageId: 'original-row', sessionEntryId: originalEntry, executionId: 'execution-1' }
    expect(await applyMessageEditToSession(f.session, 'edited-row', editOf)).toBe('applied')

    // A crash before the edited text was prompted: the next attempt reopens the file.
    const reopened = SessionManager.open(f.session.sessionManager.getSessionFile()!, f.root, f.root)
    expect(reopened.getBranch().some((entry) => entry.id === originalEntry)).toBe(false)
    const marker = reopened.getLeafEntry()
    expect(marker?.type === 'custom' && marker.customType).toBe(MESSAGE_EDIT_SESSION_ENTRY)

    const g = await fixture(() => reopened)
    expect(await applyMessageEditToSession(g.session, 'edited-row', editOf)).toBe('already-applied')
    await turn(g, 'edited question', 'edited')
    expect(userTexts(g.requests.at(-1)!)).toEqual(['first question', 'edited question'])
  })

  it('leaves the session alone for a message Stop cut off before it reached the session', async () => {
    const f = await fixture()
    await turn(f, 'first question', 'first')
    const before = f.session.sessionManager.getLeafEntry()?.id
    // No session entry: the original never reached the agent.
    const result = await applyMessageEditToSession(f.session, 'edited-row', {
      messageId: 'original-row',
      executionId: 'execution-1',
    })
    expect(result).toBe('not-delivered')
    expect(f.session.sessionManager.getLeafEntry()?.id).toBe(before)
    await turn(f, 'edited question', 'edited')
    // The agent answers the edited text; the original was never in its context.
    expect(userTexts(f.requests.at(-1)!)).toEqual(['first question', 'edited question'])
  })

  it('rewinds for a second edit when Stop held the first back before it ran', async () => {
    const f = await fixture()
    await turn(f, 'first question', 'first')
    await turn(f, 'typo question', 'typo')
    const originalEntry = userEntryId(f, 'typo')
    // The first edit's turn was stopped before it claimed its message: the session was never rewound.
    // The second edit carries the first edit's session entry.
    const carried = { messageId: 'first-edit-row', sessionEntryId: originalEntry, executionId: 'execution-1' }
    expect(await applyMessageEditToSession(f.session, 'second-edit-row', carried)).toBe('applied')
    await turn(f, 'fixed question, again', 'fixed')
    expect(userTexts(f.requests.at(-1)!)).toEqual(['first question', 'fixed question, again'])
  })

  it('leaves the session alone for a second edit when the first already rewound it', async () => {
    const f = await fixture()
    await turn(f, 'first question', 'first')
    await turn(f, 'typo question', 'typo')
    const originalEntry = userEntryId(f, 'typo')
    // The first edit's run rewound the session, then Stop released its claim before prompting.
    const first = { messageId: 'original-row', sessionEntryId: originalEntry, executionId: 'execution-1' }
    expect(await applyMessageEditToSession(f.session, 'first-edit-row', first)).toBe('applied')
    const carried = { messageId: 'first-edit-row', sessionEntryId: originalEntry, executionId: 'execution-1' }
    expect(await applyMessageEditToSession(f.session, 'second-edit-row', carried)).toBe('already-applied')
    await turn(f, 'fixed question, again', 'fixed')
    expect(userTexts(f.requests.at(-1)!)).toEqual(['first question', 'fixed question, again'])
  })

  it('rewinds again when an edit that reached the agent is edited', async () => {
    const f = await fixture()
    await turn(f, 'first question', 'first')
    await turn(f, 'typo question', 'typo')
    const first = { messageId: 'original-row', sessionEntryId: userEntryId(f, 'typo'), executionId: 'execution-1' }
    expect(await applyMessageEditToSession(f.session, 'first-edit-row', first)).toBe('applied')
    await turn(f, 'fixed question', 'fixed')
    // The first edit was delivered and answered: its own entry is what the second edit replaces.
    const second = { messageId: 'first-edit-row', sessionEntryId: userEntryId(f, 'fixed'), executionId: 'execution-2' }
    expect(await applyMessageEditToSession(f.session, 'second-edit-row', second)).toBe('applied')
    await turn(f, 'fixed question, again', 'again')
    expect(userTexts(f.requests.at(-1)!)).toEqual(['first question', 'fixed question, again'])
  })

  it('rewinds to the root when the original was the first message', async () => {
    const f = await fixture()
    await turn(f, 'original question', 'original')
    const result = await applyMessageEditToSession(f.session, 'edited-row', {
      messageId: 'original-row',
      sessionEntryId: userEntryId(f, 'original'),
      executionId: 'execution-1',
    })
    expect(result).toBe('applied')
    await turn(f, 'edited question', 'edited')
    expect(userTexts(f.requests.at(-1)!)).toEqual(['edited question'])
  })

  it('leaves the session alone when other input followed the original', async () => {
    const f = await fixture()
    await turn(f, 'original question', 'original')
    const originalEntry = userEntryId(f, 'original')
    await turn(f, 'an inbox delivery', 'inbox')
    const leaf = f.session.sessionManager.getLeafId()

    const result = await applyMessageEditToSession(f.session, 'edited-row', {
      messageId: 'original-row',
      sessionEntryId: originalEntry,
      executionId: 'execution-1',
    })
    expect(result).toBe('later-input')
    expect(f.session.sessionManager.getLeafId()).toBe(leaf)
  })

  it('reports an original that is no longer in the session', async () => {
    const f = await fixture()
    await turn(f, 'after a reset', 'reset')
    const leaf = f.session.sessionManager.getLeafId()
    const result = await applyMessageEditToSession(f.session, 'edited-row', {
      messageId: 'original-row',
      sessionEntryId: 'not-in-this-session',
      executionId: 'execution-1',
    })
    expect(result).toBe('entry-missing')
    expect(f.session.sessionManager.getLeafId()).toBe(leaf)
  })
})
