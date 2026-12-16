import { afterEach, beforeEach, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent } from '@testing-library/dom'
import type { GitHubRepositoryAccess as Access } from '@ficus/shared'
import { acquireDomHarness } from '../../test/domHarness'
import { integrationQueryKeys } from '../../queryKeys'
import { palettes } from '../../theme/test/builtins'
import { GitHubRepositoryAccess } from './GitHubRepositoryAccess'

let harness: Awaited<ReturnType<typeof acquireDomHarness>>
let client: QueryClient
let originalFetch: typeof fetch
beforeEach(async () => {
  harness = await acquireDomHarness({ url: 'http://localhost/settings' })
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  originalFetch = globalThis.fetch
})
afterEach(async () => {
  globalThis.fetch = originalFetch
  await harness.cleanup()
  client.clear()
})
const missing: Access = { status: 'missing', complete: true, personalAccountInstalled: false, installations: [] }
async function render(data: Access, usesFicusApp = true) {
  client.setQueryData(integrationQueryKeys.githubRepositoryAccess('account'), data)
  const { root, container } = harness.createRoot()
  await harness.act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <GitHubRepositoryAccess connectionId="account" login="example" usesFicusApp={usesFicusApp} />
      </QueryClientProvider>
    )
  )
  return container
}
test('missing installation gives a prominent grant-access action and explicit personal fork warning', async () => {
  const container = await render(missing)
  expect(container.textContent).toContain('Setup needs repository access')
  expect(container.textContent).toContain('The App is not installed on example')
  const link = container.querySelector('a')!
  expect(link.className).toContain('ficus-button-primary')
  expect(link.href).toBe('https://github.com/apps/ficus-integration/installations/new')
  expect(link.target).toBe('_blank')
})
test('organization access does not hide missing access to personal forks', async () => {
  const container = await render({
    ...missing,
    status: 'verified',
    installations: [
      { account: 'org', repositoryCount: 2, contentsWrite: true, workflowsWrite: false, suspended: false },
    ],
  })
  expect(container.textContent).toContain('org: 2 accessible repositories')
  expect(container.textContent).toContain('Workflows: write permission missing')
  expect(container.textContent).toContain('The App is not installed on example')
})
test('unknown results prompt retry without falsely reporting a missing installation', async () => {
  const container = await render({ ...missing, status: 'unknown', complete: false, personalAccountInstalled: null })
  expect(container.textContent).toContain('Could not fully verify')
  expect(container.textContent).not.toContain('The App is not installed')
})
test('custom Apps link to installation management instead of installing the Ficus App', async () => {
  const container = await render(missing, false)
  expect(container.querySelector('a')!.href).toBe('https://github.com/settings/installations')
})
test('checking again replaces missing-access guidance with verified results', async () => {
  const container = await render(missing)
  globalThis.fetch = (async () =>
    Response.json({
      ...missing,
      status: 'verified',
      personalAccountInstalled: true,
      installations: [
        { account: 'example', repositoryCount: 1, contentsWrite: true, workflowsWrite: true, suspended: false },
      ],
    })) as typeof fetch
  await harness.act(async () => {
    fireEvent.click(container.querySelector('button')!)
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
  expect(container.textContent).toContain('Verified: 1 installation, 1 repository')
  expect(container.textContent).not.toContain('The App is not installed')
  // With access in place the row no longer repeats the card's Grant repository access link.
  expect(container.querySelector('a')).toBeNull()
})

test('a failed recheck does not keep presenting stale installation conclusions', async () => {
  const container = await render(missing)
  globalThis.fetch = (async () => Response.json({ error: 'Unavailable' }, { status: 503 })) as typeof fetch
  await harness.act(async () => {
    fireEvent.click(container.querySelector('button')!)
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
  expect(container.textContent).toContain('Could not fully verify repository access')
  expect(container.textContent).not.toContain('The App is not installed')
  expect(container.textContent).not.toContain('Verified:')
})

test('both repository warnings retain the original light600 and dark400 attention colors', async () => {
  const container = await render(missing)
  const warnings = [...container.querySelectorAll('p')].filter((node) =>
    /Setup needs repository access|The App is not installed/.test(node.textContent!)
  )
  expect(warnings).toHaveLength(2)
  for (const warning of warnings) {
    expect(warning.classList.contains('text-status-attention-600')).toBe(true)
    expect(warning.classList.contains('dark:text-status-attention-400')).toBe(true)
    expect(warning.classList.contains('text-status-attention-fg')).toBe(false)
    for (const palette of palettes) {
      const dark = palette.appearance === 'dark'
      expect(palette.tokens[`--status-attention-${dark ? '400' : '600'}`]).toBe(dark ? '251 191 36' : '217 119 6')
    }
  }
})

test('many installations read as one summary line that opens onto each installation', async () => {
  const counts = [180, 3, 1, 37, 26, 3, 9]
  const container = await render({
    status: 'verified',
    complete: true,
    personalAccountInstalled: true,
    installations: counts.map((repositoryCount, index) => ({
      account: `org-${index}`,
      repositoryCount,
      contentsWrite: true,
      workflowsWrite: true,
      suspended: false,
    })),
  })
  const disclosure = container.querySelector('details')!
  expect(disclosure.open).toBe(false)
  expect(disclosure.querySelector('summary')!.textContent).toBe('Verified: 7 installations, 259 repositories')
  // Each installation's count is still there, behind the summary, one list item each.
  const items = [...disclosure.querySelectorAll('li')].map((item) => item.textContent)
  expect(items).toHaveLength(7)
  expect(items[0]).toBe('org-0: 180 accessible repositories')
  expect(items[2]).toBe('org-2: 1 accessible repository')
  expect(container.textContent).not.toContain('Account connected')
  expect(container.querySelector('a')).toBeNull()
})

test('an installation that needs attention is counted in the summary and shown open', async () => {
  const container = await render({
    status: 'verified',
    complete: true,
    personalAccountInstalled: true,
    installations: [
      { account: 'fine', repositoryCount: 4, contentsWrite: true, workflowsWrite: true, suspended: false },
      { account: 'paused', repositoryCount: 2, contentsWrite: true, workflowsWrite: true, suspended: true },
    ],
  })
  const disclosure = container.querySelector('details')!
  expect(disclosure.open).toBe(true)
  // A suspended installation's repositories are not counted as accessible.
  expect(disclosure.querySelector('summary')!.textContent).toBe(
    'Verified: 2 installations, 4 repositories · 1 needs attention'
  )
  const paused = [...disclosure.querySelectorAll('li')].find(
    (item) => item.textContent === 'paused: installation suspended'
  )!
  expect(paused.classList.contains('text-status-attention-600')).toBe(true)
})

const many: Access = {
  status: 'verified',
  complete: true,
  personalAccountInstalled: true,
  installations: [
    { account: 'org', repositoryCount: 5, contentsWrite: true, workflowsWrite: true, suspended: false },
    { account: 'other', repositoryCount: 2, contentsWrite: true, workflowsWrite: true, suspended: false },
  ],
}

test('the first load shows the checking placeholder', async () => {
  globalThis.fetch = (() => new Promise<Response>(() => {})) as typeof fetch
  const { root, container } = harness.createRoot()
  await harness.act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <GitHubRepositoryAccess connectionId="first-load" login="example" usesFicusApp />
      </QueryClientProvider>
    )
  )
  expect(container.textContent).toContain('Checking repository access…')
})

test('a background refresh keeps the repository list on screen and only marks Check again as busy', async () => {
  const container = await render(many)
  let answer!: (response: Response) => void
  globalThis.fetch = (() =>
    new Promise<Response>((resolve) => {
      answer = resolve
    })) as typeof fetch
  const list = container.querySelector('details')!
  // Someone has the installations open when the window regains focus or an integration changes.
  list.open = true
  const check = container.querySelector('button')!
  const width = check.textContent
  await harness.act(async () => {
    void client.invalidateQueries({ queryKey: integrationQueryKeys.githubRepositoryAccess('account') })
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  expect(container.textContent).not.toContain('Checking repository access…')
  expect(container.querySelector('details')).toBe(list)
  expect(list.open).toBe(true)
  expect(list.textContent).toContain('org: 5 accessible repositories')
  expect(check.disabled).toBe(true)
  expect(check.getAttribute('aria-busy')).toBe('true')
  // Both labels stay in the button while it checks, so its width does not change.
  expect(check.textContent).toBe(width)
  await harness.act(async () => {
    answer(
      Response.json({
        ...many,
        installations: [
          ...many.installations,
          { account: 'new', repositoryCount: 1, contentsWrite: true, workflowsWrite: true, suspended: false },
        ],
      })
    )
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
  expect(container.querySelector('details')).toBe(list)
  expect(list.open).toBe(true)
  expect(list.textContent).toContain('new: 1 accessible repository')
  expect(check.disabled).toBe(false)
})
