import {
  providerLabel,
  SPEND_COMPARE_APPROXIMATE_NOTES,
  SPEND_COMPARE_MAX_SWAPS,
  type SpendCatalogPrice,
  type SpendCompareModel,
  type SpendCompareNote,
  type SpendCompareScenario,
  type SpendCompareTarget,
  type SpendModelRef,
  type SpendTokenPrices,
} from '@ficus/shared'
import { SPEND_CUSTOM_PRICES_STORAGE_KEY } from '@ficus/shared/browser-keys'
import { getApiUrl } from '../../../api/client'

export type CompareMode = 'all' | 'swaps'

/**
 * A model to compare with, by id: `catalog:<provider>/<model>`, or `custom:<time added>` for one typed in by hand.
 * Saved prices under a catalog id override that model's catalog prices.
 */
export type CompareTargetId = string

/** Prices typed in by hand, kept in this browser. */
export interface SavedPrices {
  id: CompareTargetId
  name: string
  prices: SpendTokenPrices
}

export const catalogId = (ref: { provider: string; model: string }): CompareTargetId =>
  `catalog:${ref.provider}/${ref.model}`
/** Prices are typed in one at a time, so the time is unique enough (`crypto.randomUUID` needs HTTPS). */
export const newCustomId = (): CompareTargetId => `custom:${Date.now()}`
export const isCatalogId = (id: CompareTargetId) => id.startsWith('catalog:')

function catalogRef(id: CompareTargetId): { provider: string; model: string } {
  const path = id.slice('catalog:'.length)
  const separator = path.indexOf('/')
  return { provider: path.slice(0, separator), model: path.slice(separator + 1) }
}

export const modelKey = (ref: SpendModelRef) => JSON.stringify([ref.provider, ref.model])

// ── Saved prices ─────────────────────────────────────────────────────────────

const storageKey = () => `${SPEND_CUSTOM_PRICES_STORAGE_KEY}:${getApiUrl()}`

const isPrice = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0

function readEntry(value: unknown): SavedPrices[] {
  const { id, name, prices } = (value ?? {}) as Partial<SavedPrices>
  if (typeof id !== 'string' || typeof name !== 'string' || !/^(catalog:[^/]+\/.|custom:.)/.test(id)) return []
  if (!prices || !isPrice(prices.input) || !isPrice(prices.output)) return []
  const cache = (price: unknown) => (isPrice(price) ? price : null)
  const { input, output } = prices
  return [
    { id, name, prices: { input, output, cacheRead: cache(prices.cacheRead), cacheWrite: cache(prices.cacheWrite) } },
  ]
}

/** The prices saved in this browser for this backend; anything unusable is dropped. */
export function readSavedPrices(): SavedPrices[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(storageKey()) ?? '[]')
    return Array.isArray(stored) ? stored.flatMap(readEntry) : []
  } catch {
    return []
  }
}

export function writeSavedPrices(saved: SavedPrices[]): void {
  try {
    if (saved.length > 0) localStorage.setItem(storageKey(), JSON.stringify(saved))
    else localStorage.removeItem(storageKey())
  } catch {
    // Storage unavailable: the prices last until the page is left.
  }
}

// ── Targets ──────────────────────────────────────────────────────────────────

export interface CompareTarget {
  id: CompareTargetId
  name: string
  /** The provider, or that the prices were typed in. */
  detail: string
  /** Null when the catalog lists no price and none was typed in. */
  prices: SpendTokenPrices | null
  /** Prompts above this many tokens cost more. Typed-in prices are flat. */
  longPromptAbove: number | null
  saved: boolean
}

export function describeTarget(
  id: CompareTargetId,
  saved: SavedPrices[],
  catalog: Map<CompareTargetId, SpendCatalogPrice>
): CompareTarget {
  const own = saved.find((entry) => entry.id === id)
  const listed = catalog.get(id)
  const provider = isCatalogId(id) ? providerLabel(catalogRef(id).provider) : null
  return {
    id,
    name: listed?.name ?? own?.name ?? (isCatalogId(id) ? catalogRef(id).model : id),
    detail: own ? (provider ? `${provider} · your prices` : 'Your prices') : (provider ?? ''),
    prices: own ? own.prices : (listed?.prices ?? null),
    longPromptAbove: own ? null : (listed?.longPromptAbove ?? null),
    saved: own !== undefined,
  }
}

function requestTarget(id: CompareTargetId, saved: SavedPrices[]): SpendCompareTarget {
  const own = saved.find((entry) => entry.id === id)
  return own ? { kind: 'custom', prices: own.prices } : { kind: 'catalog', ...catalogRef(id) }
}

export const SWAPS_SCENARIO = 'swaps'

/** What to ask the server to price: one scenario per target, or one with every swap in it. */
export function scenariosFor(
  mode: CompareMode,
  targets: CompareTargetId[],
  swaps: Record<string, CompareTargetId>,
  models: SpendCompareModel[],
  saved: SavedPrices[]
): SpendCompareScenario[] {
  if (mode === 'all') return targets.map((id) => ({ id, all: requestTarget(id, saved) }))
  const chosen = models.flatMap((model) => {
    const id = swaps[modelKey(model)]
    return id ? [{ provider: model.provider, model: model.model, target: requestTarget(id, saved) }] : []
  })
  return chosen.length > 0 ? [{ id: SWAPS_SCENARIO, swaps: chosen.slice(0, SPEND_COMPARE_MAX_SWAPS) }] : []
}

const DEFAULT_TARGETS = 3

/** What to compare before anything is chosen: saved prices, then the models used most. */
export function defaultTargets(saved: SavedPrices[], models: SpendCompareModel[]): CompareTargetId[] {
  const used = models.flatMap((model) => (model.catalog ? [catalogId(model.catalog)] : []))
  return [...new Set([...saved.map((entry) => entry.id), ...used])].slice(0, DEFAULT_TARGETS)
}

// ── Text ─────────────────────────────────────────────────────────────────────

function formatTokenPrice(price: number): string {
  const digits = Number.isInteger(price) ? 0 : 2
  return `$${price.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: 4 })}`
}

/** Prices per million tokens in one line, saying what a missing cache price costs. */
export function priceLine({ prices, longPromptAbove }: Pick<CompareTarget, 'prices' | 'longPromptAbove'>): string {
  if (!prices) return 'No list price: set your own'
  const cache = (label: string, price: number | null) =>
    price === null ? `${label} at input price` : `${formatTokenPrice(price)} ${label}`
  return [
    `${formatTokenPrice(prices.input)} input`,
    cache('cache read', prices.cacheRead),
    cache('cache write', prices.cacheWrite),
    `${formatTokenPrice(prices.output)} output`,
    ...(longPromptAbove ? [`more for prompts over ${longPromptAbove.toLocaleString('en-US')} tokens`] : []),
  ].join(' · ')
}

export const NOTE_TEXT: Record<SpendCompareNote, string> = {
  'long-prompts-unknown':
    'Daily totals and usage imported from before tracking don’t say how long each prompt was, so they are priced without long-prompt rates.',
  'one-hour-unknown':
    'Some cache writes don’t say whether they were kept for one hour, which Claude charges more for. They are priced at the ordinary rate.',
  'no-tokens': 'Some calls reported no tokens, so they cost nothing here.',
  'kept-approximate': 'Some calls on models you keep have an estimated or unknown list price.',
  'cache-read-as-input':
    'A model without a cache-read price in the catalog is charged its input price for cached tokens.',
  'cache-write-as-input':
    'A model without a cache-write price in the catalog is charged its input price for those tokens.',
}

export function isApproximate(notes: readonly SpendCompareNote[]): boolean {
  return notes.some((note) => (SPEND_COMPARE_APPROXIMATE_NOTES as readonly SpendCompareNote[]).includes(note))
}

/** How far the low and high figures move the cache hit rate each way. */
export const HIT_RATE_SPREAD = 0.1

export function formatRate(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`
}

/** Two amounts, cents left out where they would only add noise. */
export function formatRange(a: number, b: number): string {
  const amount = (usd: number) => {
    const digits = usd >= 100 ? 0 : 2
    return `$${usd.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`
  }
  return `${amount(Math.min(a, b))} – ${amount(Math.max(a, b))}`
}
