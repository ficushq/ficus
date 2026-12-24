import { afterEach, describe, expect, mock, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { acquireDomHarness } from '../../test/domHarness'
import { apiUnavailable } from '../../test/apiMock'
import type { SshKeyType } from '../../api/ssh-host-keys'
import { SshKeyTypeSelect } from './SshKeyTypeSelect'

let dom: Awaited<ReturnType<typeof acquireDomHarness>> | undefined
afterEach(async () => {
  await dom?.cleanup()
  dom = undefined
})

async function render(answer: unknown, value: SshKeyType = 'ed25519', onChange = mock((_value: SshKeyType) => {})) {
  dom = await acquireDomHarness({ url: 'http://localhost/', api: { '/api/ssh-host-keys/key-types': answer } })
  const { root, container } = dom.createRoot()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await dom.act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <SshKeyTypeSelect value={value} onChange={onChange} />
      </QueryClientProvider>
    )
  )
  // Let the key-types request settle.
  await dom.act(async () => {
    await new Promise((resolve) => dom!.window.setTimeout(resolve, 0))
  })
  return { container, onChange }
}

describe('SshKeyTypeSelect', () => {
  test('renders nothing when only ed25519 is supported', async () => {
    const { container } = await render({ keyTypes: ['ed25519'] })
    expect(container.querySelector('select')).toBeNull()
    expect(container.innerHTML).toBe('')
  })

  test('renders nothing when the request fails', async () => {
    const { container } = await render(apiUnavailable)
    expect(container.innerHTML).toBe('')
  })

  test('renders nothing while loading', async () => {
    dom = await acquireDomHarness({
      url: 'http://localhost/',
      api: { '/api/ssh-host-keys/key-types': () => new Promise(() => {}) },
    })
    const { root, container } = dom.createRoot()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    await dom.act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <SshKeyTypeSelect value="ed25519" onChange={() => {}} />
        </QueryClientProvider>
      )
    )
    expect(container.innerHTML).toBe('')
  })

  test('offers both types with ed25519 selected, and reports a change', async () => {
    const { container, onChange } = await render({ keyTypes: ['ed25519', 'mldsa44-ed25519'] })
    const select = container.querySelector('select') as HTMLSelectElement
    expect([...select.options].map((option) => option.value)).toEqual(['ed25519', 'mldsa44-ed25519'])
    expect(select.value).toBe('ed25519')
    await dom!.act(async () => {
      select.value = 'mldsa44-ed25519'
      select.dispatchEvent(new dom!.window.Event('change', { bubbles: true }))
    })
    expect(onChange).toHaveBeenCalledWith('mldsa44-ed25519')
  })
})
