import { describe, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { WorkStreamWait } from '@ficus/shared'
import { acquireDomHarness } from '../test/domHarness'
import { StructuredInputActions } from './StructuredInputActions'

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
