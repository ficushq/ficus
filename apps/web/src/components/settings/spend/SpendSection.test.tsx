import { afterEach, describe, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter, useLocation } from 'react-router'
import type { SpendBreakdown, SpendSummary, SpendTokenSplit } from '@ficus/shared'
import { PermissionsProvider } from '../../../hooks/usePermissions'
import { acquireDomHarness } from '../../../test/domHarness'
import { untilSettled } from '../../../test/untilRendered'
import { SpendBreakdownTable } from './SpendBreakdownTable'
import { SpendDailyChart } from './SpendDailyChart'
import { SpendSection } from './SpendSection'
import { SpendTotals } from './SpendTotals'
import { TokenBreakdownTable } from './TokenBreakdownTable'
import { TokenDailyChart } from './TokenDailyChart'
import { TokenTotals } from './TokenTotals'

/** The class list of the element whose opening tag contains `marker`, from static markup. */
function classesOf(html: string, marker: string): string[] {
  const at = html.indexOf(marker)
  expect(at).toBeGreaterThanOrEqual(0)
  const tag = html.slice(html.lastIndexOf('<', at), html.indexOf('>', at))
  return tag.match(/class="([^"]*)"/)?.[1].split(' ') ?? []
}

let dom: Awaited<ReturnType<typeof acquireDomHarness>> | undefined
afterEach(async () => {
  await dom?.cleanup()
  dom = undefined
})

const split = (counts: Partial<SpendTokenSplit> = {}): SpendTokenSplit => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  ...counts,
})

const summary: SpendSummary = {
  from: '2026-09-01T00:00:00.000Z',
  to: '2026-10-01T00:00:00.000Z',
  totals: {
    calls: 1234,
    inputTokens: 1_000_000,
    outputTokens: 50_000,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: 0,
    cacheWriteUnsplitTokens: 0,
    billedUsd: 41.5,
    subscriptionFeesUsd: 200,
    totalUsd: 241.5,
    listUsd: 612.25,
    approximate: false,
  },
  series: [
    { day: '2026-09-02', billedUsd: 10, listUsd: 30, calls: 100, tokens: 1000, ...split({ inputTokens: 1000 }) },
    { day: '2026-09-03', billedUsd: 31.5, listUsd: 60, calls: 200, tokens: 2000, ...split({ inputTokens: 2000 }) },
  ],
  subscriptions: [
    {
      provider: 'openai-codex',
      accountId: 'acc_1',
      label: 'OpenAI Codex · Work',
      plan: 'pro',
      planLabel: 'ChatGPT Pro 200',
      planSource: 'detected',
      detectedPlan: 'pro',
      monthlyPriceUsd: 200,
      priceSource: 'default',
      needsChoice: false,
      feeUsd: 200,
      calls: 900,
      listUsd: 570.75,
    },
    {
      provider: 'anthropic',
      accountId: 'acc_claude_code',
      label: 'Anthropic · Claude Code',
      plan: null,
      planLabel: null,
      planSource: null,
      detectedPlan: 'max',
      monthlyPriceUsd: null,
      priceSource: null,
      needsChoice: true,
      feeUsd: 0,
      calls: 12,
      listUsd: 0,
    },
  ],
  projection: { monthUsd: 260 },
  meta: { retentionDays: 180, detailFrom: '2026-04-18T00:00:00.000Z', feesIncluded: true },
}

// Phone layout (390 px): nothing may make the page wider than the viewport. Real layout is measured in
// Chromium by scripts/check-spend-layout.ts; these pin the rules that make it so.
describe('SpendSection on a phone', () => {
  const page = () =>
    renderToStaticMarkup(
      <MemoryRouter>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <PermissionsProvider
            usePermissions={() => ({ permissions: ['*'], can: () => true, isLoading: false, isError: false })}
          >
            <SpendSection />
          </PermissionsProvider>
        </QueryClientProvider>
      </MemoryRouter>
    )

  test('the period pills wrap inside their own row instead of widening the page', () => {
    const html = page()
    expect(html).toContain('>30 days<')
    expect(html).toContain('>Custom<')
    const pills = classesOf(html, 'aria-label="Period"')
    expect(pills).toContain('max-w-full')
    expect(pills).toContain('flex-wrap')
    // Its row is a shrinkable flex parent.
    expect(html).toContain(
      '<div class="flex min-w-0 flex-wrap items-center gap-3"><div role="radiogroup" aria-label="Period"'
    )
    expect(classesOf(html, 'aria-labelledby="spend-heading"')).toContain('min-w-0')
  })

  test('the top lists stack in one shrinkable column', () => {
    expect(classesOf(page(), 'class="grid ')).toEqual(expect.arrayContaining(['grid-cols-1', 'md:grid-cols-2']))
  })
})

describe('SpendTotals', () => {
  test('shows billed usage and each subscription as its own line, with plan-unknown asking for a choice', () => {
    const html = renderToStaticMarkup(
      <SpendTotals summary={summary} periodLabel="last month" preview={false} onPreviewChange={() => {}} />
    )
    expect(html).toContain('$241.50')
    expect(html).toContain('$41.50')
    expect(html).toContain('OpenAI Codex · Work: ChatGPT Pro 200')
    expect(html).toContain('$200.00/month')
    expect(html).toContain('Anthropic · Claude Code: subscription, plan unknown')
    expect(html).toContain('Choose its plan or price to count its fee')
    expect(html).toContain('About <span class="tabular-nums">$260.00</span> this month')
    // The preview is low-key: a link, with its figure hidden until asked.
    expect(html).toContain('Preview without subscriptions')
    expect(html).not.toContain('$612.25')
  })

  test('the preview shows every call at list price with no fees', async () => {
    dom = await acquireDomHarness({ url: 'http://localhost/settings?section=spend' })
    const { container, root } = dom.createRoot()
    let preview = false
    const render = () =>
      root.render(
        <SpendTotals
          summary={summary}
          periodLabel="last month"
          preview={preview}
          onPreviewChange={(next) => {
            preview = next
            render()
          }}
        />
      )
    await dom.act(async () => render())
    const toggle = [...container.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Preview without subscriptions')
    )!
    await dom.act(async () => toggle.click())
    expect(container.textContent).toContain('$612.25 if every call in this period were billed at list price')
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
  })

  test('says when fees are left out of a narrowed view', () => {
    const html = renderToStaticMarkup(
      <SpendTotals
        summary={{ ...summary, subscriptions: [], meta: { ...summary.meta, feesIncluded: false } }}
        periodLabel="7 days"
        preview={false}
        onPreviewChange={() => {}}
      />
    )
    expect(html).toContain('Subscription fees are left out')
  })
})

describe('SpendDailyChart', () => {
  test('draws one bar group per day, empty days included, with an accessible summary', () => {
    const html = renderToStaticMarkup(
      <SpendDailyChart series={summary.series} from="2026-09-01T00:00:00.000Z" to="2026-09-05T00:00:00.000Z" />
    )
    expect(html.match(/data-day=/g)).toHaveLength(4)
    expect(html).toContain('role="img"')
    expect(html).toContain('aria-label="Daily spend, 4 days, $41.50 billed; highest $31.50 on 2026-09-03"')
    expect(html).toContain('<title>2026-09-01: $0.00 billed, 0 calls</title>')
    expect(html).not.toContain('at list price')
  })

  test('with the preview on, each day also shows its list price', () => {
    const html = renderToStaticMarkup(
      <SpendDailyChart series={summary.series} from="2026-09-02T00:00:00.000Z" to="2026-09-04T00:00:00.000Z" showList />
    )
    expect(html).toContain('$30.00 at list price')
    expect(html.match(/opacity="0.25"/g)).toHaveLength(2)
  })
})

describe('SpendBreakdownTable', () => {
  const breakdown: SpendBreakdown = {
    by: 'model',
    by2: 'billing',
    truncated: true,
    rows: [
      {
        key: 'claude-sonnet-4-5',
        label: 'claude-sonnet-4-5',
        key2: 'api',
        label2: 'API key',
        calls: 10,
        tokens: 12_300,
        ...split({ inputTokens: 12_300 }),
        billedUsd: 3,
        listUsd: 3,
        approximate: false,
      },
      {
        key: null,
        label: 'Unknown model',
        key2: 'unknown',
        label2: 'Unknown',
        calls: 2,
        tokens: 5,
        ...split({ outputTokens: 5 }),
        billedUsd: 1,
        listUsd: 1,
        approximate: true,
      },
    ],
  }

  test('lists rows with shares and narrows the view to a clicked value', async () => {
    dom = await acquireDomHarness({ url: 'http://localhost/settings?section=spend' })
    const { container, root } = dom.createRoot()
    const filters: Array<[string, string | null]> = []
    await dom.act(async () =>
      root.render(
        <SpendBreakdownTable
          title="Top models"
          breakdown={breakdown}
          showList={false}
          onFilter={(dimension, key) => filters.push([dimension, key])}
        />
      )
    )
    const text = container.textContent ?? ''
    expect(text).toContain('12.3k')
    expect(text).toContain('75%')
    expect(text).toContain('≈ $1.00')
    expect(text).toContain('Showing the largest 2.')
    const buttons = [...container.querySelectorAll('tbody button')]
    await dom.act(async () => (buttons[0] as HTMLButtonElement).click())
    await dom.act(async () => (buttons[3] as HTMLButtonElement).click())
    expect(filters).toEqual([
      ['model', 'claude-sonnet-4-5'],
      ['billing', 'unknown'],
    ])
  })

  test('fits a phone: the table scrolls in its own container, calls and tokens fold under the label', () => {
    const html = renderToStaticMarkup(
      <SpendBreakdownTable title="Top agents" breakdown={breakdown} showList={false} onFilter={() => {}} />
    )
    expect(classesOf(html, 'aria-labelledby="spend-breakdown-top-agents"')).toContain('min-w-0')
    expect(classesOf(html, 'class="max-w-full overflow-x-auto')).toContain('overflow-x-auto')
    // Calls and tokens columns only from sm up; under it, a line under the label says the same.
    for (const heading of ['>Calls<', '>Tokens<'])
      expect(classesOf(html, heading)).toEqual(expect.arrayContaining(['hidden', 'sm:table-cell']))
    expect(html).toContain('10 calls · 12.3k tokens')
    expect(html).toContain('2 calls · 5 tokens')
    expect(classesOf(html, '10 calls · 12.3k tokens')).toEqual(expect.arrayContaining(['block', 'sm:hidden']))
    // "≈" never wraps away from its amount.
    expect(classesOf(html, '≈ $1.00')).toContain('whitespace-nowrap')
  })

  test('an empty period says so', () => {
    const html = renderToStaticMarkup(
      <SpendBreakdownTable
        title="Top agents"
        breakdown={{ by: 'agent', rows: [], truncated: false }}
        showList={false}
        onFilter={() => {}}
      />
    )
    expect(html).toContain('No spend in this period.')
  })
})

describe('Tokens tab', () => {
  const tokens = split({
    inputTokens: 2_000_000,
    cacheReadTokens: 7_000_000,
    cacheWriteTokens: 1_000_000,
    outputTokens: 500_000,
  })
  const totals = { ...summary.totals, ...tokens, listUsd: 21 }
  const empty = { ...summary.totals, ...split(), calls: 0, listUsd: 0 }

  test('totals show the four counts, the hit rate and the list price per million tokens', () => {
    const html = renderToStaticMarkup(<TokenTotals totals={totals} periodLabel="7 days" />)
    const text = html.replace(/<[^>]+>/g, '|')
    expect(text).toContain('Tokens for 7 days')
    expect(text).toContain('|10.5M|')
    expect(text).toMatch(/Uncached input\|+2\.0M\|/)
    expect(text).toMatch(/Cache read\|+7\.0M\|/)
    expect(text).toMatch(/Cache write\|+1\.0M\|/)
    expect(text).toMatch(/Output\|+500\.0k\|/)
    // 7M of 10M prompt tokens; output is not part of the prompt.
    expect(text).toContain('|70.0%|')
    // $21 at list price over 10.5M tokens, whatever was billed.
    expect(text).toContain('Effective list price per million tokens')
    expect(text).toContain('|$2.00|')
    expect(text).not.toContain('≈')
  })

  test('the price is marked approximate when some calls have no known price', () => {
    const html = renderToStaticMarkup(<TokenTotals totals={{ ...totals, approximate: true }} periodLabel="7 days" />)
    expect(html).toContain('≈ $2.00')
    expect(html).toContain('a price isn&#x27;t known')
  })

  test('an empty period shows dashes instead of a rate and a price', () => {
    const html = renderToStaticMarkup(<TokenTotals totals={empty} periodLabel="7 days" />)
    expect(html.match(/>—</g)).toHaveLength(2)
    const chart = renderToStaticMarkup(
      <TokenDailyChart series={[]} from="2026-09-01T00:00:00.000Z" to="2026-09-03T00:00:00.000Z" />
    )
    expect(chart).toContain('aria-label="Daily tokens, 2 days, no tokens"')
    expect(chart).toContain('No tokens in this period')
  })

  test('the chart stacks each day by kind, scaled to the busiest day', () => {
    const point = { billedUsd: 0, listUsd: 0, calls: 1 }
    const html = renderToStaticMarkup(
      <TokenDailyChart
        series={[
          { ...point, day: '2026-09-01', tokens: 10_500_000, ...tokens },
          { ...point, day: '2026-09-03', tokens: 5_250_000, ...split({ cacheReadTokens: 5_250_000 }) },
        ]}
        from="2026-09-01T00:00:00.000Z"
        to="2026-09-04T00:00:00.000Z"
      />
    )
    expect(html.match(/data-day=/g)).toHaveLength(3)
    const bars = [...html.matchAll(/data-kind="(\w+)"[^>]* y="([\d.]+)"[^>]* height="([\d.]+)"/g)].map(
      ([, kind, y, height]) => ({ kind, y: Number(y), height: Number(height) })
    )
    expect(bars.map((bar) => bar.kind)).toEqual([
      'inputTokens',
      'cacheReadTokens',
      'cacheWriteTokens',
      'outputTokens',
      'cacheReadTokens',
    ])
    // The busiest day fills the chart, each kind on top of the one before it; the other is half as tall.
    const full = bars.slice(0, 4)
    expect(full.reduce((sum, bar) => sum + bar.height, 0)).toBeCloseTo(120)
    for (const [index, bar] of full.entries()) expect(bar.y + bar.height).toBeCloseTo(full[index - 1]?.y ?? 120)
    expect(full.at(-1)!.y).toBeCloseTo(0)
    expect(bars[4]!.height).toBeCloseTo(60)
    expect(html).toContain('2026-09-01: 2.0M uncached input, 7.0M cache read, 1.0M cache write, 500.0k output')
    expect(html).toContain('Peak 10.5M a day')
  })

  const breakdown: SpendBreakdown = {
    by: 'model',
    by2: 'billing',
    truncated: true,
    rows: [
      {
        key: 'm-1',
        label: 'Cached model',
        key2: 'subscription',
        label2: 'Subscription',
        calls: 10,
        tokens: 10_500_000,
        ...tokens,
        billedUsd: 0,
        listUsd: 21,
        approximate: false,
      },
      {
        key: 'whisper-1',
        label: 'whisper-1',
        key2: 'api',
        label2: 'API key',
        calls: 2,
        tokens: 0,
        ...split(),
        billedUsd: 1,
        listUsd: 1,
        approximate: false,
      },
    ],
  }
  const table = (value: SpendBreakdown) =>
    renderToStaticMarkup(
      <TokenBreakdownTable
        breakdown={value}
        by="model"
        onByChange={() => {}}
        onBy2Change={() => {}}
        onFilter={() => {}}
      />
    )

  test('the breakdown shows the split and hit rate, with the split under the label on a phone', () => {
    const html = table(breakdown)
    const cells = [...html.matchAll(/<td class="whitespace-nowrap[^>]*>([^<]*)</g)].map((match) => match[1])
    expect(cells).toEqual(['2.0M', '7.0M', '1.0M', '500.0k', '10.5M', '70.0%', '0', '0', '0', '0', '0', '—'])
    expect(html).toContain('Showing the 2 with the most tokens.')
    for (const heading of ['>Uncached input<', '>Cache read<', '>Cache write<', '>Output<'])
      expect(classesOf(html, heading)).toEqual(expect.arrayContaining(['hidden', 'sm:table-cell']))
    expect(html.replace(/<[^>]+>/g, '')).toContain('2.0M uncached · 7.0M read · 1.0M write · 500.0k output')
    expect(classesOf(html, 'class="block pl-1.5')).toEqual(expect.arrayContaining(['block', 'sm:hidden']))
    expect(classesOf(html, '>7.0M read ·<')).toContain('whitespace-nowrap')
    expect(classesOf(html, 'class="max-w-full overflow-x-auto')).toContain('overflow-x-auto')
    expect(classesOf(html, 'aria-labelledby="token-breakdown"')).toContain('min-w-0')
    expect(table({ by: 'model', rows: [], truncated: false })).toContain('No tokens in this period.')
  })

  describe('in the page', () => {
    let requests: URL[] = []
    let search = ''
    function Location() {
      search = useLocation().search
      return null
    }
    async function open(route: string) {
      requests = []
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      dom = await acquireDomHarness({
        url: `http://localhost${route}`,
        api: {
          '/api/spend/summary': ({ url }: { url: URL }) => {
            requests.push(url)
            return summary
          },
          '/api/spend/breakdown': ({ url }: { url: URL }) => {
            requests.push(url)
            const by = url.searchParams.get('by') as SpendBreakdown['by']
            const row = {
              ...breakdown.rows[0]!,
              key: `${by}-1`,
              label: `Some ${by}`,
              key2: undefined,
              label2: undefined,
            }
            return { by, rows: [row], truncated: false } satisfies SpendBreakdown
          },
        },
        afterUnmount: () => client.clear(),
      })
      const { container, root } = dom.createRoot()
      await dom.act(async () =>
        root.render(
          <MemoryRouter initialEntries={[route]}>
            <QueryClientProvider client={client}>
              <PermissionsProvider
                usePermissions={() => ({ permissions: ['*'], can: () => true, isLoading: false, isError: false })}
              >
                <SpendSection />
                <Location />
              </PermissionsProvider>
            </QueryClientProvider>
          </MemoryRouter>
        )
      )
      const click = (label: string, within = 'button') =>
        dom!.act(async () => {
          const button = [...container.querySelectorAll<HTMLButtonElement>(within)].find(
            (candidate) => candidate.textContent === label
          )
          expect(button).toBeDefined()
          button!.click()
        })
      const settled = (check: () => void) => untilSettled(dom!, check)
      return { container, click, settled }
    }
    const breakdownRequests = () => requests.filter((url) => url.pathname.endsWith('/breakdown'))

    test('switching tabs keeps the period and filters, and orders the breakdown by tokens', async () => {
      const { container, click, settled } = await open('/settings?section=spend')
      await settled(() => expect(container.textContent).toContain('Some feature'))
      expect(container.textContent).toContain('Total for 30 days')
      // The Spend tab leaves the order to the server's default, cost.
      expect(breakdownRequests().some((url) => url.searchParams.has('sort'))).toBe(false)

      await click('7 days')
      await settled(() => expect(container.textContent).toContain('Total for 7 days'))
      await settled(() => expect(container.textContent).toContain('Some feature'))
      await click('Some feature')
      await settled(() => expect(container.textContent).toContain('Feature: Some feature'))
      const filtered = requests.at(-1)!.searchParams

      requests = []
      await click('Tokens', '[role="radio"]')
      await settled(() => expect(container.querySelector('#token-breakdown')).not.toBeNull())
      await settled(() => expect(container.querySelector('table')).not.toBeNull())
      expect(search).toBe('?section=spend&tab=tokens')
      expect(container.textContent).toContain('Tokens for 7 days')
      expect(container.textContent).toContain('Feature: Some feature')
      expect(container.textContent).not.toContain('Top agents')
      expect(breakdownRequests()).toHaveLength(1)
      const request = breakdownRequests()[0]!.searchParams
      expect(request.get('sort')).toBe('tokens')
      expect(request.get('feature')).toBe('feature-1')
      expect([request.get('from'), request.get('to')]).toEqual([filtered.get('from'), filtered.get('to')])

      // And back, with a filter removed on the way.
      await dom!.act(async () =>
        container.querySelector<HTMLButtonElement>('[aria-label="Remove the Feature filter"]')!.click()
      )
      await click('Spend', '[role="radio"]')
      await settled(() => expect(container.textContent).toContain('Total for 7 days'))
      expect(container.textContent).not.toContain('Feature: Some feature')
      expect(search).toBe('?section=spend')
    })

    test('a link opens the Tokens tab, and an unknown tab opens Spend', async () => {
      const linked = await open('/settings?section=spend&tab=tokens')
      await linked.settled(() => expect(linked.container.textContent).toContain('Tokens for 30 days'))
      expect(linked.container.querySelector('[aria-label="Spend view"] [aria-checked="true"]')?.textContent).toBe(
        'Tokens'
      )
      await dom!.cleanup()
      const unknown = await open('/settings?section=spend&tab=nope')
      await unknown.settled(() => expect(unknown.container.textContent).toContain('Total for 30 days'))
    })
  })
})
