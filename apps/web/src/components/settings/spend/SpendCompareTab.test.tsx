import { afterEach, describe, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import type {
  SpendCatalogPrice,
  SpendCompareModel,
  SpendCompareRequest,
  SpendComparison,
  SpendCompareTarget,
  SpendSummary,
} from '@ficus/shared'
import { PermissionsProvider } from '../../../hooks/usePermissions'
import { acquireDomHarness } from '../../../test/domHarness'
import { untilSettled } from '../../../test/untilRendered'
import { SpendSection } from './SpendSection'

const M = 1_000_000

const summary: SpendSummary = {
  from: '',
  to: '',
  totals: {
    calls: 12,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: 0,
    cacheWriteUnsplitTokens: 0,
    billedUsd: 45,
    subscriptionFeesUsd: 190,
    totalUsd: 235,
    listUsd: 600,
    approximate: false,
  },
  series: [],
  subscriptions: [
    {
      provider: 'openai-codex',
      accountId: 'work',
      label: 'OpenAI Codex · Work',
      plan: 'pro',
      planLabel: 'ChatGPT Pro 200',
      planSource: 'detected',
      detectedPlan: 'pro',
      monthlyPriceUsd: 200,
      priceSource: 'default',
      needsChoice: false,
      feeUsd: 190,
      calls: 9,
      listUsd: 500,
    },
  ],
  projection: { monthUsd: null },
  meta: { retentionDays: 180, detailFrom: null, feesIncluded: true },
}

const usage = { calls: 5, outputTokens: 0, cacheWriteTokens: 0, approximate: false }
const models: SpendCompareModel[] = [
  {
    ...usage,
    provider: 'anthropic',
    model: 'claude-opus-5-6',
    label: 'claude-opus-5-6 · Anthropic',
    catalog: { provider: 'anthropic', model: 'claude-opus-5-6' },
    inputTokens: 2 * M,
    cacheReadTokens: 6 * M,
    billedUsd: 40,
    listUsd: 500,
  },
  {
    ...usage,
    provider: null,
    model: null,
    label: 'Unknown model',
    catalog: null,
    inputTokens: 2 * M,
    cacheReadTokens: 0,
    billedUsd: 0,
    listUsd: 90,
  },
]
const catalog: SpendCatalogPrice[] = [
  {
    provider: 'anthropic',
    model: 'claude-opus-5-6',
    name: 'Claude Opus 5.6',
    prices: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    longPromptAbove: null,
  },
  {
    provider: 'zai',
    model: 'glm-5.4',
    name: 'GLM-5.4',
    prices: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: null },
    longPromptAbove: 200_000,
  },
]

/** The server's part, for input and cache reads only (the made-up usage has nothing else). */
function answer(request: SpendCompareRequest): SpendComparison {
  const cost = (target: SpendCompareTarget, input: number, read: number) => {
    const prices =
      target.kind === 'custom'
        ? target.prices
        : catalog.find((entry) => entry.provider === target.provider && entry.model === target.model)!.prices!
    return (input * prices.input + read * (prices.cacheRead ?? prices.input)) / M
  }
  return {
    from: request.from!,
    to: request.to!,
    usage: { ...usage, calls: 10, inputTokens: 4 * M, cacheReadTokens: 6 * M, billedUsd: 40, listUsd: 590 },
    models,
    excluded: [{ feature: 'transcription', label: 'Transcription', calls: 2, billedUsd: 5 }],
    elapsedDays: 29.5,
    scenarios: request.scenarios.map((scenario) => {
      const targets = models.map((model) =>
        'all' in scenario
          ? scenario.all
          : scenario.swaps.find((swap) => swap.provider === model.provider && swap.model === model.model)?.target
      )
      const swapped = models.filter((_, index) => targets[index])
      const read = swapped.reduce((sum, model) => sum + model.cacheReadTokens, 0)
      const prompt = read + swapped.reduce((sum, model) => sum + model.inputTokens, 0)
      const total = (tokens: (model: SpendCompareModel) => [number, number]) =>
        models.reduce((sum, model, index) => {
          const target = targets[index]
          return sum + (target ? cost(target, ...tokens(model)) : model.listUsd)
        }, 0)
      return {
        id: scenario.id,
        hitRate: prompt > 0 ? read / prompt : null,
        notes: 'all' in scenario ? ['one-hour-unknown'] : [],
        cost: {
          actualUsd: total((model) => [model.inputTokens, model.cacheReadTokens]),
          noCacheUsd: total((model) => [model.inputTokens + model.cacheReadTokens, 0]),
          allCacheUsd: total((model) => [0, model.inputTokens + model.cacheReadTokens]),
        },
      }
    }),
  }
}

let dom: Awaited<ReturnType<typeof acquireDomHarness>> | undefined
afterEach(async () => {
  await dom?.cleanup()
  dom = undefined
})

/** Opens the tab. `storage` is what an earlier visit left behind. */
async function open(storage: Record<string, string> = {}) {
  const requests: SpendCompareRequest[] = []
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  dom = await acquireDomHarness({
    url: 'http://localhost/settings?section=spend&tab=compare',
    api: {
      '/api/spend/summary': summary,
      '/api/spend/catalog-prices': catalog,
      '/api/spend/breakdown': { by: 'feature', rows: [], truncated: false },
      'POST /api/spend/compare': ({ init }: { init?: RequestInit }) => {
        const request = JSON.parse(String(init!.body)) as SpendCompareRequest
        requests.push(request)
        return answer(request)
      },
    },
    afterUnmount: () => client.clear(),
  })
  for (const [key, value] of Object.entries(storage)) dom.window.localStorage.setItem(key, value)
  const { container, root } = dom.createRoot()
  await dom.act(async () =>
    root.render(
      <MemoryRouter initialEntries={['/settings?section=spend&tab=compare']}>
        <QueryClientProvider client={client}>
          <PermissionsProvider
            usePermissions={() => ({ permissions: ['*'], can: () => true, isLoading: false, isError: false })}
          >
            <SpendSection />
          </PermissionsProvider>
        </QueryClientProvider>
      </MemoryRouter>
    )
  )
  const body = dom.window.document.body
  const find = <T extends Element = HTMLButtonElement>(selector: string, text?: string): T => {
    const found = [...body.querySelectorAll<T>(selector)].find(
      (element) =>
        !element.closest('[data-state="closed"]') &&
        (text === undefined || element.textContent === text || element.getAttribute('aria-label') === text)
    )
    if (!found) throw new Error(`No ${selector} ${text ?? ''}`)
    return found
  }
  const click = (text: string, selector = 'button') => dom!.act(async () => find(selector, text).click())
  const type = (field: HTMLInputElement, value: string) =>
    dom!.act(async () => {
      Object.getOwnPropertyDescriptor(dom!.window.HTMLInputElement.prototype, 'value')!.set!.call(field, value)
      field.dispatchEvent(new dom!.window.Event('input', { bubbles: true }) as unknown as Event)
    })
  const field = (label: string) =>
    [...body.querySelectorAll('form label')]
      .find((element) => element.querySelector('span')?.textContent === label)!
      .querySelector('input')!
  /** Name, period and month of each result row. */
  const rows = () =>
    [...container.querySelectorAll('tbody tr')].map((row) =>
      [...row.querySelectorAll('td')].map((cell) => cell.querySelector('span')!.textContent)
    )
  const settled = (check: () => void) => untilSettled(dom!, check)
  const stored = () => Object.fromEntries(Object.entries({ ...dom!.window.localStorage }))
  return { container, requests, click, type, field, find, rows, settled, stored }
}

const PAID = ['Actually paid', '$230.00', '$241.24']
const LIST = ['Same usage at list price', '$590.00', '$608.33']

describe('Compare models', () => {
  test('opens on moving everything to one model, comparing targets side by side with what was paid', async () => {
    const { container, requests, click, rows, settled, find } = await open()
    // 4M input at $4 and 6M cache reads at $0.20; a month is 30.4 days of the 29.5 with records.
    await settled(() => expect(rows()).toEqual([PAID, LIST, ['Claude Opus 5.6', '≈ $17.20', '≈ $17.73']]))
    expect(find('[role="radio"][aria-checked="true"]', 'Move everything to one model')).toBeDefined()

    await click('Add a model to compare')
    await click('GLM-5.4', '[role="option"]')
    await settled(() => expect(rows()[3]).toEqual(['GLM-5.4', '≈ $7.16', '≈ $7.38']))
    expect(rows()).toHaveLength(4)
    expect(requests.at(-1)!.scenarios.map((scenario) => scenario.id)).toEqual([
      'catalog:anthropic/claude-opus-5-6',
      'catalog:zai/glm-5.4',
    ])
    const text = container.textContent!
    expect(text).toContain('$40.00 billed per call and $190.00 in subscription fees')
    expect(text).toContain('$1.40 input · $0.26 cache read · cache write at input price · $4.40 output')
    expect(text).toContain('more for prompts over 200,000 tokens')
    expect(text).toContain('daily average over the 29.5 days with records in this period, times 30.4')
    expect(text).toContain('Left out of every row, because a language model could not do them: Transcription (2 calls')
    expect(text).toContain('Another model would not use exactly the same number of tokens or turns')
    expect(text).toContain('Subscription usage limits can’t be worked out from token counts')
    expect(text).toContain('≈ Some cache writes don’t say')

    await click('Remove Claude Opus 5.6')
    await settled(() => expect(rows().map(([name]) => name)).toEqual([PAID[0]!, LIST[0]!, 'GLM-5.4']))
  })

  test('the hit rate starts at the actual one, with a low and high figure, and moves without asking again', async () => {
    const { container, requests, click, type, find, rows, settled } = await open()
    await settled(() => expect(rows()[2]?.[1]).toBe('≈ $17.20'))
    expect(container.textContent).toContain('60.0% (actual)')
    // 50% and 70% of 10M prompt tokens.
    const range = () => find('[data-option] td:nth-child(2) span:nth-child(2)').textContent
    expect(range()).toBe('$13.40 – $21.00')

    const asked = requests.length
    await type(find<HTMLInputElement>('input[type="range"]'), '90')
    expect(rows()[2]![1]).toBe('≈ $5.80')
    expect(range()).toBe('$2.00 – $9.60')
    expect(container.textContent).not.toContain('(actual)')
    await click('Use the actual rate (60.0%)')
    expect(rows()[2]![1]).toBe('≈ $17.20')
    expect(requests).toHaveLength(asked)
  })

  test('individual swaps: each model, unknown ones too, gets its own target or stays as it is', async () => {
    const { container, requests, click, rows, settled } = await open()
    await settled(() => expect(rows()).toHaveLength(3))
    await click('Swap individual models', '[role="radio"]')
    expect(rows()).toEqual([PAID, LIST])
    expect(container.textContent).toContain('claude-opus-5-6 · Anthropic')

    await click('Swap Unknown model for')
    await click('GLM-5.4', '[role="option"]')
    // $500 kept at list price, and 2M uncached input at $1.40.
    await settled(() => expect(rows()[2]).toEqual(['With your swaps', '$502.80', '$518.42']))
    await click('Swap claude-opus-5-6 · Anthropic for')
    await click('Claude Opus 5.6', '[role="option"]')
    await settled(() => expect(rows()[2]![1]).toBe('$12.00'))
    expect(requests.at(-1)!.scenarios).toEqual([
      {
        id: 'swaps',
        swaps: [
          {
            provider: 'anthropic',
            model: 'claude-opus-5-6',
            target: { kind: 'catalog', provider: 'anthropic', model: 'claude-opus-5-6' },
          },
          { provider: null, model: null, target: { kind: 'catalog', provider: 'zai', model: 'glm-5.4' } },
        ],
      },
    ])
    await click('Swap Unknown model for')
    await click('Keep as it is', '[role="option"]')
    await settled(() => expect(rows()[2]![1]).toBe('$99.20'))

    // The choices survive a look at another tab.
    await click('Tokens', '[role="radio"]')
    expect(container.textContent).not.toContain('With your swaps')
    await click('Compare models', '[role="radio"]')
    await settled(() => expect(rows()[2]?.[1]).toBe('$99.20'))
  })

  test('custom prices for a model the catalog does not know work in both modes and persist', async () => {
    const first = await open()
    await first.settled(() => expect(first.rows()).toHaveLength(3))
    await first.click('Add custom prices')
    await first.type(first.field('Name'), 'My own GPU')
    await first.type(first.field('Uncached input'), '1')
    await first.type(first.field('Output'), '3')
    // Blank means the input price; a typed 0 means free.
    expect(first.field('Cache read').placeholder).toBe('Same as input')
    await first.type(first.field('Cache write'), '0')
    await first.click('Save prices')
    await first.settled(() => expect(first.rows()[3]).toEqual(['My own GPU', '≈ $10.00', '≈ $10.31']))
    const request = first.requests.at(-1)!.scenarios[1]!
    expect(request).toMatchObject({
      all: { kind: 'custom', prices: { input: 1, output: 3, cacheRead: null, cacheWrite: 0 } },
    })
    expect(first.container.textContent).toContain('$1 input · cache read at input price · $0 cache write · $3 output')
    const stored = first.stored()
    await dom!.cleanup()

    const second = await open(stored)
    await second.settled(() =>
      expect(second.rows().slice(2)).toEqual([
        ['My own GPU', '≈ $10.00', '≈ $10.31'],
        ['Claude Opus 5.6', '≈ $17.20', '≈ $17.73'],
      ])
    )
    await second.click('Swap individual models', '[role="radio"]')
    await second.click('Swap Unknown model for')
    await second.click('My own GPU', '[role="option"]')
    await second.settled(() => expect(second.rows()[2]![1]).toBe('$502.00'))

    // Typed straight into a swap.
    await second.click('Swap claude-opus-5-6 · Anthropic for')
    await second.click('Custom prices…', '[role="option"]')
    await second.type(second.field('Name'), 'Quote')
    await second.type(second.field('Uncached input'), '2')
    await second.type(second.field('Cache read'), '0')
    await second.type(second.field('Output'), '2')
    await second.click('Save prices')
    await second.settled(() => expect(second.rows()[2]![1]).toBe('$6.00'))

    // Deleting an entry takes it out of the swaps too.
    await second.click('Edit prices for Quote')
    await second.click('Delete')
    await second.settled(() => expect(second.rows()[2]![1]).toBe('$502.00'))
    expect(Object.values(second.stored()).join()).not.toContain('Quote')
  })

  test('a catalog price can be overridden, which persists, and put back', async () => {
    const first = await open()
    await first.settled(() => expect(first.rows()).toHaveLength(3))
    await first.click('Set your own prices for Claude Opus 5.6')
    // Starts from the catalog's prices; the model keeps its name.
    expect(first.field('Uncached input').value).toBe('4')
    expect(first.field('Cache write').value).toBe('5')
    expect(
      [...dom!.window.document.querySelectorAll('form label span')].map((label) => label.textContent)
    ).not.toContain('Name')
    await first.type(first.field('Uncached input'), '2')
    await first.click('Save prices')
    await first.settled(() => expect(first.rows()[2]).toEqual(['Claude Opus 5.6', '≈ $9.20', '≈ $9.49']))
    expect(first.container.textContent).toContain('Anthropic · your prices')
    const stored = first.stored()
    await dom!.cleanup()

    const second = await open(stored)
    await second.settled(() => expect(second.rows()[2]?.[1]).toBe('≈ $9.20'))
    await second.click('Edit prices for Claude Opus 5.6')
    await second.click('Use catalog prices')
    await second.settled(() => expect(second.rows()[2]?.[1]).toBe('≈ $17.20'))
    expect(Object.keys(second.stored()).filter((key) => key.includes('spendCustomPrices'))).toEqual([])
  })

  test('unusable stored prices are ignored', async () => {
    const key = 'ficus.spendCustomPrices.v1:http://localhost'
    const { rows, settled } = await open({
      [key]: JSON.stringify([{ id: 'custom:1', name: 'Bad', prices: { input: 'x', output: 1 } }, null, 7]),
    })
    await settled(() => expect(rows().map(([name]) => name)).toEqual([PAID[0]!, LIST[0]!, 'Claude Opus 5.6']))
  })
})
