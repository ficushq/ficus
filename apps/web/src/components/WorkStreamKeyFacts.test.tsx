/**
 * The detail modal's key facts line: squad, live time worked, the wait on a person, the delivery pull
 * requests with their state and CI (three, then "+N"), and a priority that is not normal, in that order.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { MemoryRouter } from 'react-router'
import type { Squad, WorkStream, WorkStreamViewer } from '@ficus/shared'
import { acquireDomHarness } from '../test/domHarness'
import { WorkStreamKeyFacts, workStreamPriorityFact } from './WorkStreamKeyFacts'

let dom: Awaited<ReturnType<typeof acquireDomHarness>> | undefined
afterEach(async () => {
  await dom?.cleanup()
  dom = undefined
})

const squad = { id: 'squad-1', name: 'Ficus' } as unknown as Squad

const pullRequest = (number: number) => ({
  integration: 'github',
  repository: 'example/product',
  kind: 'pull_request',
  number,
  delivery: true,
})

function stream(overrides: Partial<WorkStream> = {}): WorkStream {
  return {
    id: 'ws-1',
    number: 12,
    squadId: squad.id,
    title: 'Make retries safe',
    status: 'active',
    derivedState: 'in_progress',
    priority: 'normal',
    openWaits: [],
    dependsOn: [],
    metadata: {},
    completionMode: 'auto-merge',
    runtime: { totalMs: 20 * 60_000, activeCount: 0, workingCount: 0, computedAt: new Date().toISOString() },
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as unknown as WorkStream
}

async function render(workStream: WorkStream, viewer?: WorkStreamViewer) {
  dom = await acquireDomHarness({ url: 'http://localhost/' })
  const rendered = dom.createRoot()
  let navigated = 0
  await dom.act(async () =>
    rendered.root.render(
      <MemoryRouter>
        <WorkStreamKeyFacts
          workStream={workStream}
          squad={squad}
          squadHref="/squads/ficus"
          viewer={viewer}
          onNavigate={() => navigated++}
        />
      </MemoryRouter>
    )
  )
  const list = dom.window.document.body.querySelector<HTMLElement>('ul[aria-label="Key facts"]')!
  expect(list).not.toBeNull()
  const facts = () => [...list.children].map((item) => item.getAttribute('data-key-fact'))
  const fact = (name: string) => list.querySelector<HTMLElement>(`[data-key-fact="${name}"]`)
  return { list, facts, fact, navigated: () => navigated }
}

describe('WorkStreamKeyFacts', () => {
  test('shows only the squad and time worked for a plain stream with no pull request', async () => {
    const { facts, fact, navigated } = await render(stream())
    expect(facts()).toEqual(['squad', 'time-worked'])
    const squadLink = fact('squad')!.querySelector('a')!
    expect(squadLink.textContent).toBe('Ficus')
    expect(squadLink.getAttribute('href')).toBe('/squads/ficus')
    await dom!.act(async () => squadLink.click())
    expect(navigated()).toBe(1)
    const time = fact('time-worked')!
    expect(time.textContent).toBe('20m worked')
    expect(time.querySelector('[title]')!.getAttribute('title')).toContain('Time worked')
  })

  test('orders squad, wait, pull requests and priority, with state and CI on each chip', async () => {
    const { facts, fact } = await render(
      stream({
        priority: 'high',
        metadata: {
          codeHost: { integration: 'github', repository: 'example/product', changeRequest: { number: 1290 } },
          tracked: [pullRequest(1291)],
        },
        delivery: {
          kind: 'review',
          explanation: {
            pullRequests: [
              { number: 1290, state: 'open' },
              { number: 1291, state: 'merged' },
            ],
            gates: { checksState: 'success' },
          },
        },
        openWaits: [
          {
            id: 'wait-1',
            workStreamId: 'ws-1',
            type: 'question',
            referenceId: null,
            message: 'Which retry limit?',
            createdBy: 'agent',
            createdByAgentId: null,
            createdByUserId: null,
            openedAt: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
            closedAt: null,
            resolution: null,
            resolutionNote: null,
          },
        ] as WorkStream['openWaits'],
      }),
      { can: () => true }
    )
    expect(facts()).toEqual(['squad', 'time-worked', 'person-wait', 'pull-requests', 'priority'])
    expect(fact('person-wait')!.textContent).toBe('Waiting on you 2h')
    expect(fact('person-wait')!.querySelector('time')!.getAttribute('title')).toStartWith('Since ')
    const chips = [...fact('pull-requests')!.querySelectorAll('a')]
    expect(chips.map((chip) => chip.textContent)).toEqual(['PR #1290 · open · CI passing', 'PR #1291 · merged'])
    expect(chips[0]!.getAttribute('href')).toBe('https://github.com/example/product/pull/1290')
    expect(chips[0]!.getAttribute('target')).toBe('_blank')
    expect(chips[0]!.getAttribute('rel')).toBe('noopener noreferrer')
    expect(fact('priority')!.textContent).toBe('high priority')
  })

  test('collapses pull requests past three into "+N", which shows the rest', async () => {
    const { fact } = await render(
      stream({ metadata: { tracked: [1, 2, 3, 4, 5].map(pullRequest) } as WorkStream['metadata'] })
    )
    const shown = () =>
      [...fact('pull-requests')!.querySelectorAll('[data-key-fact-pull-request]')].map((chip) =>
        chip.getAttribute('data-key-fact-pull-request')
      )
    expect(shown()).toEqual(['1', '2', '3'])
    const more = fact('pull-requests')!.querySelector('button')!
    expect(more.textContent).toBe('+2')
    expect(more.getAttribute('aria-label')).toBe('Show 2 more pull requests')
    await dom!.act(async () => more.click())
    expect(shown()).toEqual(['1', '2', '3', '4', '5'])
    expect(fact('pull-requests')!.querySelector('button')).toBeNull()
  })

  test('ticks time worked live while an execution is working', async () => {
    const { fact } = await render(
      stream({
        runtime: { totalMs: 59_000, activeCount: 1, workingCount: 1, computedAt: new Date().toISOString() },
      })
    )
    expect(fact('time-worked')!.textContent).toBe('59s worked')
    // The one-second tick re-renders on its own; nothing else changes the stream.
    await dom!.act(() => new Promise((resolve) => setTimeout(resolve, 1_200)))
    expect(fact('time-worked')!.textContent).toBe('1m worked')
  })
})

describe('workStreamPriorityFact', () => {
  test('is omitted for a plainly normal stream and names any lift', () => {
    expect(workStreamPriorityFact({ priority: 'normal' })).toBeNull()
    expect(workStreamPriorityFact({ priority: 'normal', effectivePriority: 'normal' })).toBeNull()
    expect(workStreamPriorityFact({ priority: 'low' })).toBe('low priority')
    expect(workStreamPriorityFact({ priority: 'normal', effectivePriority: 'high', effectivePriorityVia: '#12' })).toBe(
      'normal priority, effective high via #12'
    )
  })
})
