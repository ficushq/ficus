import { afterEach, expect, mock, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { SettingMetadata } from '../../api/settings'
import { PermissionsProvider } from '../../hooks/usePermissions'
import { queries } from '../../queryOptions'
import { queryKeys } from '../../queryKeys'
import { acquireDomHarness } from '../../test/domHarness'
import { SettingsApiProvider } from './settingsApi'
import { PERSON_SUMMARIES_SETTING, PersonSummariesSetting } from './PersonSummariesSetting'
import { SETTINGS_SEARCH_ENTRIES } from './settingsSearch'

let dom: Awaited<ReturnType<typeof acquireDomHarness>> | undefined
afterEach(async () => {
  await dom?.cleanup()
  dom = undefined
})

const setting = (value: string): SettingMetadata => ({
  key: PERSON_SUMMARIES_SETTING,
  value,
  type: 'boolean',
  default: 'true',
  description: 'Write People summaries.',
  isDefault: value === 'true',
  updatedAt: null,
  updatedBy: null,
})

test('turning People summaries off saves the setting and refreshes People tabs', async () => {
  let stored = 'true'
  dom = await acquireDomHarness({ url: 'http://localhost/', api: { '/api/settings': () => [setting(stored)] } })
  const { root, container } = dom.createRoot()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  client.setQueryData(queries.settings.list().queryKey, [setting('true')])
  client.setQueryData(queryKeys.squads.people('squad-1', '7d'), { people: [] })
  const setSetting = mock((_key: string, next: string) => {
    stored = next
    return Promise.resolve()
  })
  const permissions = ['settings:read', 'settings:write']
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
          <SettingsApiProvider api={{ setSetting }}>
            <PersonSummariesSetting usableCandidates={['lite-model']} />
          </SettingsApiProvider>
        </PermissionsProvider>
      </QueryClientProvider>
    )
  )
  expect(container.textContent).toContain('People summaries')
  const toggle = container.querySelector<HTMLInputElement>('input[role="switch"]')!
  expect(toggle.checked).toBe(true)
  await dom.act(async () => toggle.click())
  expect(setSetting.mock.calls).toEqual([[PERSON_SUMMARIES_SETTING, 'false']])
  expect(client.getQueryState(queryKeys.squads.people('squad-1', '7d'))?.isInvalidated).toBe(true)
  expect(SETTINGS_SEARCH_ENTRIES).toContainEqual(
    expect.objectContaining({ section: 'work-features', id: 'person-summaries' })
  )
})
