import { describe, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { WorkStreamWait } from '@ficus/shared'
import { acquireDomHarness } from '../test/domHarness'
import { RecoveryClearedNotice } from './RecoveryClearedNotice'
import { StructuredInputActions } from './StructuredInputActions'
import { RECOVERY_CLEARED_TEXT, RECOVERY_TAKEN_OVER_TEXT } from '../lib/recoveryClearedNotice'
import { queryKeys } from '../queryKeys'

const provideWait = {
  id: 'wait-provide-1',
  workStreamId: 'ws-1',
  type: 'manual',
  actor: 'human',
  structured: {
    version: 0,
    summary: { attempted: '', attemptCount: 0, lastError: null, text: 'A configuration value is needed.' },
    request: {
      schemaVersion: 1,
      kind: 'provide',
      purpose: 'task-input',
      input: { type: 'config-value', key: 'git.worktree', declaredIn: 'ficus:work-stream' },
      use: 'Configure the worktree',
    },
  },
} as unknown as WorkStreamWait

describe('StructuredInputActions provide form', () => {
  test('styles the value field with the shared design-system field class', async () => {
    const dom = await acquireDomHarness({ url: 'http://localhost/', api: {} })
    const rendered = dom.createRoot()
    try {
      await dom.act(async () =>
        rendered.root.render(
          <QueryClientProvider client={new QueryClient()}>
            <StructuredInputActions workStreamId="ws-1" wait={provideWait} />
          </QueryClientProvider>
        )
      )
      const textarea = document.querySelector('textarea') as HTMLTextAreaElement
      expect(textarea).not.toBeNull()
      const classes = textarea.className.split(/\s+/)
      expect(classes).toContain('ficus-field')
      // `ficus-input` is not defined anywhere, so it left the field with browser defaults.
      expect(classes).not.toContain('ficus-input')
      expect(textarea.getAttribute('placeholder')).toBe('Configuration value (not credentials)')
      expect(document.body.textContent).toContain('Declared in')
    } finally {
      await dom.cleanup()
    }
  })
})

const recoveryWait = {
  ...provideWait,
  id: 'wait-recovery-1',
  structured: {
    version: 4,
    summary: { attempted: 'continue the task', attemptCount: 3, lastError: 'Closed', text: 'I tried 3 times.' },
    request: {
      schemaVersion: 1,
      kind: 'continue',
      recoveryId: '00000000-0000-4000-8000-000000000002',
      expectedRecoveryVersion: 4,
    },
  },
} as unknown as WorkStreamWait

describe('a recovery decision that meets an ended step', () => {
  test.each([
    ['Continue', 'recovery_cleared', RECOVERY_CLEARED_TEXT],
    ['Stop', 'recovery_taken_over', RECOVERY_TAKEN_OVER_TEXT],
  ])('explains it outside the card and refreshes the card away (%s, %s)', async (label, code, text) => {
    const dom = await acquireDomHarness({ url: 'http://localhost/', api: {} })
    const rendered = dom.createRoot()
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new dom.window.Response(JSON.stringify({ error: 'Ended', code }), {
        status: 409,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch
    const client = new QueryClient()
    // The list the card comes from; its next read no longer has the wait.
    client.setQueryData(queryKeys.actions.pending(), [])
    const page = (card: boolean) => (
      <QueryClientProvider client={client}>
        {card && <StructuredInputActions workStreamId="ws-1" wait={recoveryWait} />}
        <RecoveryClearedNotice />
      </QueryClientProvider>
    )
    try {
      await dom.act(async () => rendered.root.render(page(true)))
      const button = [...document.querySelectorAll('button')].find((entry) => entry.textContent === label)!
      await dom.act(async () => button.click())
      expect(client.getQueryState(queryKeys.actions.pending())!.isInvalidated).toBe(true)
      await dom.act(async () => rendered.root.render(page(false)))
      expect(document.querySelector('[role=status]')!.textContent).toBe(text)
      await dom.act(async () => (document.querySelector('[aria-label=Dismiss]') as HTMLButtonElement).click())
      expect(document.body.textContent).not.toContain(text)
    } finally {
      globalThis.fetch = originalFetch
      await dom.cleanup()
    }
  })
})
