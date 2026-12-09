import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager, SettingsManager, type AgentSessionEvent } from '@earendil-works/pi-coding-agent'
import { controlledPiSession } from '../../test-utils/controlled-pi-session'
import { ceilingReserveTokens, installCompactionCeiling } from './compaction-ceiling'
import {
  DEFAULT_EARLY_MARGIN_TOKENS,
  DEFAULT_IN_FLIGHT_MARGIN_TOKENS,
  earlyThresholdReached,
} from './precompaction/config'
import {
  compactionCeilingError,
  DEFAULT_COMPACTION_CEILING_TOKENS,
  resolveCompactionCeiling,
} from './compaction-ceiling-setting'

const PI_DEFAULT_RESERVE = 16_384
const CEILING = DEFAULT_COMPACTION_CEILING_TOKENS
const defaultCeiling = () => CEILING

describe('ceilingReserveTokens', () => {
  it('raises the reserve on a 1M window so compaction fires past 800k', () => {
    expect(ceilingReserveTokens(1_000_000, PI_DEFAULT_RESERVE, CEILING)).toBe(200_000)
    expect(1_000_000 - ceilingReserveTokens(1_000_000, PI_DEFAULT_RESERVE, CEILING)).toBe(
      DEFAULT_COMPACTION_CEILING_TOKENS
    )
  })

  it('keeps the base reserve on a 200k window', () => {
    expect(ceilingReserveTokens(200_000, PI_DEFAULT_RESERVE, CEILING)).toBe(PI_DEFAULT_RESERVE)
  })

  it('switches over exactly at 816,384 tokens', () => {
    expect(ceilingReserveTokens(816_384, PI_DEFAULT_RESERVE, CEILING)).toBe(PI_DEFAULT_RESERVE)
    expect(ceilingReserveTokens(816_385, PI_DEFAULT_RESERVE, CEILING)).toBe(16_385)
  })

  it('follows a non-default ceiling', () => {
    expect(ceilingReserveTokens(1_000_000, PI_DEFAULT_RESERVE, 600_000)).toBe(400_000)
    expect(ceilingReserveTokens(200_000, PI_DEFAULT_RESERVE, 150_000)).toBe(50_000)
    expect(ceilingReserveTokens(616_384, PI_DEFAULT_RESERVE, 600_000)).toBe(PI_DEFAULT_RESERVE)
  })

  it('never lowers a larger base reserve', () => {
    expect(ceilingReserveTokens(1_000_000, 300_000, CEILING)).toBe(300_000)
  })
})

describe('installCompactionCeiling', () => {
  const model = (contextWindow: number) => ({ provider: 'anthropic', id: 'claude-sonnet-4-6', contextWindow })

  it('applies the ceiling for the model passed in', () => {
    const settings = SettingsManager.inMemory({})
    installCompactionCeiling(settings, defaultCeiling)

    expect(settings.getCompactionSettings(model(1_000_000)).reserveTokens).toBe(200_000)
    expect(settings.getCompactionSettings(model(200_000)).reserveTokens).toBe(PI_DEFAULT_RESERVE)
    expect(settings.getCompactionSettings(model(816_384)).reserveTokens).toBe(PI_DEFAULT_RESERVE)
    // Other settings pass through untouched.
    expect(settings.getCompactionSettings(model(1_000_000))).toMatchObject({ enabled: true, keepRecentTokens: 20_000 })
  })

  it('leaves settings unchanged without a model or context window', () => {
    const settings = SettingsManager.inMemory({})
    installCompactionCeiling(settings, defaultCeiling)

    expect(settings.getCompactionSettings().reserveTokens).toBe(PI_DEFAULT_RESERVE)
    expect(settings.getCompactionSettings({ provider: 'anthropic', id: 'claude-sonnet-4-6' }).reserveTokens).toBe(
      PI_DEFAULT_RESERVE
    )
  })

  it('builds on per-model overrides and is idempotent', () => {
    const settings = SettingsManager.inMemory({
      compaction: { modelOverrides: { 'anthropic/claude-sonnet-4-6': { reserveTokens: 250_000 } } },
    })
    installCompactionCeiling(settings, defaultCeiling)
    installCompactionCeiling(settings, defaultCeiling)

    expect(settings.getCompactionSettings(model(1_000_000)).reserveTokens).toBe(250_000)
    expect(
      settings.getCompactionSettings({ provider: 'openai', id: 'gpt-5.5', contextWindow: 1_000_000 } as never)
    ).toMatchObject({ reserveTokens: 200_000 })
  })
})

describe('installCompactionCeiling reads the ceiling at call time', () => {
  it('applies a changed ceiling to an already-wrapped session', () => {
    let ceiling = DEFAULT_COMPACTION_CEILING_TOKENS
    const settings = SettingsManager.inMemory({})
    installCompactionCeiling(settings, () => ceiling)
    const oneMillion = { provider: 'anthropic', id: 'claude-sonnet-4-6', contextWindow: 1_000_000 }

    expect(settings.getCompactionSettings(oneMillion).reserveTokens).toBe(200_000)
    ceiling = 600_000
    expect(settings.getCompactionSettings(oneMillion).reserveTokens).toBe(400_000)
  })
})

describe('precompaction thresholds under the ceiling (formula unchanged)', () => {
  it('starts the early bake past 775,424 and the in-flight trigger past 791,808 on a 1M window', () => {
    const settings = SettingsManager.inMemory({})
    installCompactionCeiling(settings, defaultCeiling)
    const { reserveTokens } = settings.getCompactionSettings({
      provider: 'zai',
      id: 'glm-5.2',
      contextWindow: 1_000_000,
    } as never)

    expect(earlyThresholdReached(775_424, 1_000_000, reserveTokens, DEFAULT_EARLY_MARGIN_TOKENS)).toBe(false)
    expect(earlyThresholdReached(775_425, 1_000_000, reserveTokens, DEFAULT_EARLY_MARGIN_TOKENS)).toBe(true)
    expect(earlyThresholdReached(791_808, 1_000_000, reserveTokens, DEFAULT_IN_FLIGHT_MARGIN_TOKENS)).toBe(false)
    expect(earlyThresholdReached(791_809, 1_000_000, reserveTokens, DEFAULT_IN_FLIGHT_MARGIN_TOKENS)).toBe(true)
  })

  it('leaves 200k-window precompaction where it was', () => {
    const settings = SettingsManager.inMemory({})
    installCompactionCeiling(settings, defaultCeiling)
    const { reserveTokens } = settings.getCompactionSettings({
      provider: 'anthropic',
      id: 'claude-sonnet-4-6',
      contextWindow: 200_000,
    } as never)
    expect(reserveTokens).toBe(PI_DEFAULT_RESERVE)
    expect(earlyThresholdReached(159_040, 200_000, reserveTokens, DEFAULT_EARLY_MARGIN_TOKENS)).toBe(false)
    expect(earlyThresholdReached(159_041, 200_000, reserveTokens, DEFAULT_EARLY_MARGIN_TOKENS)).toBe(true)
  })
})

describe('COMPACTION_CEILING_TOKENS setting validation', () => {
  it('accepts whole token counts in range', () => {
    for (const value of ['100000', '800000', ' 600000 ', '10000000']) expect(compactionCeilingError(value)).toBeNull()
  })

  it('rejects non-integers and out-of-range values with a clear message', () => {
    for (const value of ['', 'abc', '800000.5', '-800000', '1e6', '99999', '10000001', '0']) {
      expect(compactionCeilingError(value)).toBe('Use a whole number of tokens from 100,000 to 10,000,000.')
    }
  })

  it('resolves stored values, falling back to the default outside the accepted range', () => {
    expect(resolveCompactionCeiling(600_000)).toBe(600_000)
    expect(resolveCompactionCeiling(Number.NaN)).toBe(DEFAULT_COMPACTION_CEILING_TOKENS)
    expect(resolveCompactionCeiling(5_000)).toBe(DEFAULT_COMPACTION_CEILING_TOKENS)
    expect(resolveCompactionCeiling(800_000.5)).toBe(DEFAULT_COMPACTION_CEILING_TOKENS)
    expect(resolveCompactionCeiling('800000')).toBe(DEFAULT_COMPACTION_CEILING_TOKENS)
  })
})

/**
 * Real pi SDK session: guards that pi itself still consults
 * `getCompactionSettings(model)` for threshold auto-compaction, so the ceiling
 * keeps working across pi upgrades.
 */
describe('pi threshold auto-compaction with the ceiling installed', () => {
  const roots: string[] = []
  const sessions: Array<{ dispose(): void }> = []

  afterEach(() => {
    for (const session of sessions.splice(0)) session.dispose()
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  async function fixture(contextWindow: number, withCeiling: boolean, readCeiling?: () => number) {
    const root = mkdtempSync(join(tmpdir(), 'pi-compaction-ceiling-'))
    roots.push(root)
    const manager = SessionManager.create(root, root)
    // Enough history (~75k estimated tokens) that pi finds a cut point past keepRecentTokens.
    for (let i = 0; i < 3; i++) {
      manager.appendMessage({ role: 'user', content: `question ${i} ${'x'.repeat(100_000)}`, timestamp: Date.now() })
      manager.appendMessage({
        role: 'assistant',
        content: [{ type: 'text', text: `answer ${i} ${'y'.repeat(100_000)}` }],
        api: 'anthropic-messages',
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        stopReason: 'stop',
        timestamp: Date.now(),
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      } as never)
    }
    const built = await controlledPiSession(root, manager, {
      contextWindow,
      compaction: true,
      configureSettings: withCeiling
        ? (settingsManager) => installCompactionCeiling(settingsManager, readCeiling ?? defaultCeiling)
        : undefined,
    })
    sessions.push(built.session)
    const events: AgentSessionEvent[] = []
    built.session.subscribe((event) => events.push(event))
    return { ...built, events }
  }

  /** Run one turn whose reply reports `contextTokens`, answering any compaction summarize requests. */
  async function turnReporting(f: Awaited<ReturnType<typeof fixture>>, contextTokens: number) {
    const run = f.session.prompt('next step')
    await f.waitForRequest(1)
    f.reply(0, { input: contextTokens, totalTokens: contextTokens })
    let replied = 1
    const pump = setInterval(() => {
      while (replied < f.requests.length) f.reply(replied++)
    }, 5)
    try {
      await run
      await f.session.waitForIdle()
    } finally {
      clearInterval(pump)
    }
  }

  const compactionStarts = (events: AgentSessionEvent[]) =>
    events.filter((event) => event.type === 'compaction_start').map((event) => (event as { reason: string }).reason)

  it('compacts a 1M-window session once context passes 800k', async () => {
    const f = await fixture(1_000_000, true)
    await turnReporting(f, DEFAULT_COMPACTION_CEILING_TOKENS + 1)

    expect(compactionStarts(f.events)).toEqual(['threshold'])
    const end = f.events.find((event) => event.type === 'compaction_end') as
      { result?: unknown; errorMessage?: string } | undefined
    expect(end?.errorMessage).toBeUndefined()
    expect(end?.result).toBeDefined()
    expect(f.session.sessionManager.getBranch().some((entry) => entry.type === 'compaction')).toBe(true)
  })

  it('does not compact a 1M-window session at 800k or below', async () => {
    const f = await fixture(1_000_000, true)
    await turnReporting(f, DEFAULT_COMPACTION_CEILING_TOKENS)

    expect(compactionStarts(f.events)).toEqual([])
    expect(f.requests).toHaveLength(1)
  })

  it('without the ceiling, pi would wait until about 983k on a 1M window', async () => {
    const f = await fixture(1_000_000, false)
    await turnReporting(f, DEFAULT_COMPACTION_CEILING_TOKENS + 1)

    expect(compactionStarts(f.events)).toEqual([])
  })

  it('applies a changed ceiling at the next compaction check without rebuilding the session', async () => {
    let ceiling = DEFAULT_COMPACTION_CEILING_TOKENS
    const f = await fixture(1_000_000, true, () => ceiling)
    ceiling = 600_000
    await turnReporting(f, 600_001)

    expect(compactionStarts(f.events)).toEqual(['threshold'])
  })

  it('keeps the default threshold on a 200k window', async () => {
    const below = await fixture(200_000, true)
    await turnReporting(below, 200_000 - PI_DEFAULT_RESERVE)
    expect(compactionStarts(below.events)).toEqual([])

    const above = await fixture(200_000, true)
    await turnReporting(above, 200_000 - PI_DEFAULT_RESERVE + 1)
    expect(compactionStarts(above.events)).toEqual(['threshold'])
  })
})
