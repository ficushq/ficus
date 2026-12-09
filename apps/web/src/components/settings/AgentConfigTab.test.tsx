import { afterEach, expect, mock, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { SettingMetadata } from '../../api/settings'
import { PermissionsProvider } from '../../hooks/usePermissions'
import { queries } from '../../queryOptions'
import { acquireDomHarness } from '../../test/domHarness'
import { AgentConfigTab, COMPACTION_CEILING_SETTING } from './AgentConfigTab'
import { AgentTypesSection } from './AgentTypesSection'
import { SettingsApiProvider } from './settingsApi'

let dom: Awaited<ReturnType<typeof acquireDomHarness>> | undefined
afterEach(async () => {
  await dom?.cleanup()
  dom = undefined
})

const setting = (value: string): SettingMetadata => ({
  key: COMPACTION_CEILING_SETTING,
  value,
  type: 'number',
  default: '800000',
  description: 'Agents on models with larger context windows compact once their context passes this many tokens.',
  isDefault: value === '800000',
  updatedAt: null,
  updatedBy: null,
})

async function render(
  node: ReactNode,
  {
    value = '800000',
    permissions = ['settings:read', 'settings:write'],
    setSetting = mock((_key: string, _value: string) => Promise.resolve()),
  }: {
    value?: string
    permissions?: string[]
    setSetting?: (key: string, value: string) => Promise<void>
  } = {}
) {
  dom = await acquireDomHarness({
    url: 'http://localhost/',
    api: {
      '/api/settings': () => [setting(value)],
      // The Types tab, which the Agents section opens on, loads these.
      '/api/agent-types': () => [],
      '/api/provider-auth': () => [],
      '/api/provider-auth/openrouter/routing': () => ({
        enabled: false,
        active: false,
        configured: false,
        health: 'available',
        tiers: [],
        vendors: [],
      }),
    },
  })
  const { root, container } = dom.createRoot()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  client.setQueryData(queries.settings.list().queryKey, [setting(value)])
  await dom.act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <PermissionsProvider
          usePermissions={() => ({
            can: (permission: string) => permissions.includes(permission),
            permissions,
            isLoading: false,
            isError: false,
          })}
        >
          <SettingsApiProvider api={{ setSetting, deleteSetting: () => Promise.resolve() }}>{node}</SettingsApiProvider>
        </PermissionsProvider>
      </QueryClientProvider>
    )
  )
  const input = () => container.querySelector<HTMLInputElement>('input[aria-label="Compaction ceiling (tokens)"]')
  const saveButton = () => [...container.querySelectorAll('button')].find((button) => button.textContent === 'Save')!
  return { container, input, saveButton, setSetting }
}

async function typeValue(input: HTMLInputElement, value: string) {
  await dom!.act(async () => {
    input.value = value
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

test('shows the current ceiling with its default and explanation', async () => {
  const { container, input } = await render(<AgentConfigTab />)
  expect(input()?.value).toBe('800000')
  expect(container.textContent).toContain('Default: 800000')
  expect(container.textContent).toContain('compact once their context passes this many tokens')
})

test('saves a changed ceiling to the compaction ceiling setting', async () => {
  const { input, saveButton, setSetting } = await render(<AgentConfigTab />)
  await typeValue(input()!, ' 600000 ')
  await dom!.act(async () => saveButton().click())
  expect((setSetting as ReturnType<typeof mock>).mock.calls).toEqual([[COMPACTION_CEILING_SETTING, '600000']])
})

test('shows the server validation message when a save is rejected', async () => {
  const message = 'Use a whole number of tokens from 100,000 to 10,000,000.'
  const { container, input, saveButton } = await render(<AgentConfigTab />, {
    setSetting: () => Promise.reject(new Error(message)),
  })
  await typeValue(input()!, '5000')
  await dom!.act(async () => saveButton().click())
  // The rejection settles a few microtasks after the click.
  for (let i = 0; i < 20 && !container.querySelector('[role="alert"]'); i++) {
    await dom!.act(async () => new Promise((resolve) => setTimeout(resolve, 5)))
  }
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(message)
})

test('is read-only without settings:write', async () => {
  const { container, input, saveButton } = await render(<AgentConfigTab />, { permissions: ['settings:read'] })
  expect(input()?.disabled).toBe(true)
  expect(saveButton().disabled).toBe(true)
  expect(container.textContent).toContain('Requires the settings:write permission.')
})

test('asks for settings:read instead of loading without it', async () => {
  const { container, input } = await render(<AgentConfigTab />, { permissions: [] })
  expect(input()).toBeNull()
  expect(container.textContent).toContain('Requires the settings:read permission.')
})

test('is the Config tab under Settings → Work → Agents', async () => {
  const { container, input } = await render(<AgentTypesSection />, {
    permissions: ['settings:read', 'settings:write'],
  })
  const tabs = [...container.querySelectorAll('[role="radiogroup"][aria-label="Agents view"] button')]
  expect(tabs.map((tab) => tab.textContent)).toEqual(['Types', 'Model tiers', 'Shared prompts', 'Config'])
  expect(input()).toBeNull()
  await dom!.act(async () => (tabs.at(-1) as HTMLButtonElement).click())
  expect(input()?.value).toBe('800000')
})
