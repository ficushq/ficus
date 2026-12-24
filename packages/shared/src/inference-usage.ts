/**
 * The inference cost ledger: what every model call costs, by feature, model, account and billing type.
 * Core writes one row per provider call (`recordInferenceUsage`); Settings → Spend reads them.
 * See docs/wiki/inference-usage.md.
 */
import { DECISION_PURPOSE_INFO, type DecisionPurpose } from './decisions'

/** How a call was paid for. Subscription and self-hosted calls bill $0 per call. */
export const INFERENCE_BILLING = ['api', 'subscription', 'self-hosted', 'unknown'] as const
export type InferenceBilling = (typeof INFERENCE_BILLING)[number]

/** Non-token quantities some services bill by. */
export interface InferenceUnits {
  audioSeconds?: number
  characters?: number
  images?: number
}

export interface InferenceFeatureInfo {
  /** A feature id, or a prefix (`decision`, `lite`) for `<prefix>:<purpose>` ids. */
  id: string
  label: string
  description: string
  /** True for `<id>:<purpose>` families. */
  prefix?: boolean
  /** Not a language model that bills by token, so another language model could not have served its calls. */
  notLanguageModel?: true
}

/**
 * Every kind of model call Ficus makes. A new feature adds its id here so the viewer can name it, then
 * records its calls with that id. Ids are kebab-case; `<prefix>:<purpose>` for purpose-qualified families.
 */
export const INFERENCE_FEATURES: readonly InferenceFeatureInfo[] = [
  { id: 'agent-turn', label: 'Agent turns', description: 'Model calls agents make while they work.' },
  { id: 'compaction', label: 'Compaction', description: 'Summarizing a long agent conversation to fit.' },
  {
    id: 'precompaction',
    label: 'Pre-compaction',
    description: 'Summaries prepared ahead of time so compaction is instant.',
  },
  { id: 'decision', label: 'Decision models', description: 'Small yes/no and pick-one questions.', prefix: true },
  { id: 'lite', label: 'Lite tier', description: 'Short completions on the Lite model tier.', prefix: true },
  {
    id: 'transcription',
    label: 'Transcription',
    description: 'Speech to text (voice messages, dictation).',
    notLanguageModel: true,
  },
  { id: 'tts-reformat', label: 'Speech rewrite', description: 'Rewriting a message so it reads well aloud.' },
  { id: 'tts', label: 'Text to speech', description: 'Reading messages aloud.', notLanguageModel: true },
  { id: 'ai-extract', label: 'AI extract', description: 'Pulling structured fields out of text.' },
  {
    id: 'public-voice-derive',
    label: 'Voice derivation',
    description: "Drafting a public voice from a GitHub user's writing.",
  },
  {
    id: 'embedding:index',
    label: 'Memory indexing',
    description: 'Embeddings for indexed memory.',
    notLanguageModel: true,
  },
  {
    id: 'embedding:search',
    label: 'Memory search',
    description: 'Embeddings for memory search queries.',
    notLanguageModel: true,
  },
]

function titleCase(id: string): string {
  const words = id.split(/[-_\s]+/).filter(Boolean)
  return words.map((word, index) => (index === 0 ? word[0]!.toUpperCase() + word.slice(1) : word)).join(' ')
}

/** A human label for a feature id; unknown ids fall back to the id itself. */
export function featureLabel(id: string): string {
  const exact = INFERENCE_FEATURES.find((feature) => !feature.prefix && feature.id === id)
  if (exact) return exact.label
  const separator = id.indexOf(':')
  if (separator > 0) {
    const prefix = id.slice(0, separator)
    const purpose = id.slice(separator + 1)
    if (prefix === 'decision') return DECISION_PURPOSE_INFO[purpose as DecisionPurpose]?.label ?? purpose
    if (prefix === 'lite') return `${titleCase(purpose)} · Lite tier`
  }
  return id
}

/**
 * List prices for non-token services, in USD. Reviewed 2026-10-15 against the providers' price pages;
 * check them again when a provider changes prices.
 */
export const SERVICE_PRICES = {
  /** OpenAI Whisper: per minute of audio. */
  transcription: { 'openai/whisper-1': { perAudioMinuteUsd: 0.006 } },
  /** OpenAI embeddings: per million input tokens. */
  embedding: {
    'openai/text-embedding-3-small': { perMillionTokensUsd: 0.02 },
    'openai/text-embedding-3-large': { perMillionTokensUsd: 0.13 },
    'openai/text-embedding-ada-002': { perMillionTokensUsd: 0.1 },
  } as Record<string, { perMillionTokensUsd: number }>,
  /** Google Cloud Text-to-Speech Chirp 3 HD voices: per million characters. */
  tts: { google: { perMillionCharactersUsd: 30 } },
} as const

export interface SubscriptionPlanInfo {
  label: string
  /** List price per month in USD (per seat for team plans); null when it is negotiated. */
  monthlyUsd: number | null
}

/**
 * Well-known subscription plans by provider, with their monthly list prices in USD. Reviewed 2026-11-20;
 * admins can override the price per account in Settings → Spend.
 *
 * ChatGPT plan ids are the values of the Codex access token's `chatgpt_plan_type` claim, so a detected
 * plan is priced without a mapping. ChatGPT Pro has three tiers, which the claim tells apart: `prolite`
 * is Pro 100, `pro` is Pro 200 (so accounts stored as `pro` before the tiers existed stay at $200) and
 * `promax` is Pro 500. The names follow OpenAI's Pro tiers help page and the Codex CLI's status labels.
 * ChatGPT Business has two seat types: a Standard seat signs in as `team` (mapped to `business`) and a
 * Premium seat as `self_serve_business_prolite`. Team prices are the monthly-billed seat price.
 */
export const SUBSCRIPTION_PLANS: Record<string, Record<string, SubscriptionPlanInfo>> = {
  anthropic: {
    pro: { label: 'Claude Pro', monthlyUsd: 20 },
    'max-5x': { label: 'Claude Max 5x', monthlyUsd: 100 },
    'max-20x': { label: 'Claude Max 20x', monthlyUsd: 200 },
    team: { label: 'Claude Team', monthlyUsd: 30 },
    enterprise: { label: 'Claude Enterprise', monthlyUsd: null },
  },
  'openai-codex': {
    free: { label: 'ChatGPT Free', monthlyUsd: 0 },
    go: { label: 'ChatGPT Go', monthlyUsd: 8 },
    plus: { label: 'ChatGPT Plus', monthlyUsd: 20 },
    prolite: { label: 'ChatGPT Pro 100', monthlyUsd: 100 },
    pro: { label: 'ChatGPT Pro 200', monthlyUsd: 200 },
    promax: { label: 'ChatGPT Pro 500', monthlyUsd: 500 },
    business: { label: 'ChatGPT Business', monthlyUsd: 25 },
    self_serve_business_prolite: { label: 'ChatGPT Business Premium', monthlyUsd: 125 },
    enterprise: { label: 'ChatGPT Enterprise', monthlyUsd: null },
    edu: { label: 'ChatGPT Edu', monthlyUsd: null },
  },
}

/** The plan table for a provider; the Claude Code bridge uses Claude's plans. */
export function subscriptionPlansFor(provider: string): Record<string, SubscriptionPlanInfo> | undefined {
  return SUBSCRIPTION_PLANS[provider === 'claude-code' ? 'anthropic' : provider]
}

/** A plan's label; unknown plans are labelled by their id. */
export function planLabel(provider: string, plan: string): string {
  return subscriptionPlansFor(provider)?.[plan]?.label ?? plan
}

// ── Spend API ────────────────────────────────────────────────────────────────

export const SPEND_DIMENSIONS = [
  'feature',
  'provider',
  'model',
  'account',
  'billing',
  'squad',
  'workStream',
  'agent',
  'user',
] as const
export type SpendDimension = (typeof SPEND_DIMENSIONS)[number]

/** The longest range one spend request may cover. */
export const SPEND_MAX_RANGE_DAYS = 400

/** What a breakdown is ordered by, largest first, before its row limit applies. */
export const SPEND_SORTS = ['cost', 'tokens'] as const
export type SpendSort = (typeof SPEND_SORTS)[number]

/** Tokens by how they are priced. The four never overlap: prompt tokens are input + cache read + cache write. */
export interface SpendTokenSplit {
  /** Uncached input. */
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

export interface SpendTotals extends SpendTokenSplit {
  calls: number
  /** The known one-hour part of `cacheWriteTokens` (a subset, already counted in it). */
  cacheWrite1hTokens: number
  /** The part of `cacheWriteTokens` whose retention is unknown. Above 0, `cacheWrite1hTokens` is a lower bound. */
  cacheWriteUnsplitTokens: number
  /** What calls billed (0 for subscription and self-hosted calls). */
  billedUsd: number
  /** Subscription fees for the range (see the fee rule in docs/wiki/inference-usage.md). */
  subscriptionFeesUsd: number
  /** billedUsd + subscriptionFeesUsd. */
  totalUsd: number
  /** Every call at list price, with no subscription fees: the "without subscriptions" preview. */
  listUsd: number
  /** Some calls had estimated costs or no known list price. */
  approximate: boolean
}

export interface SpendSeriesPoint extends SpendTokenSplit {
  /** YYYY-MM-DD, UTC. */
  day: string
  billedUsd: number
  listUsd: number
  calls: number
  /** The four token counts together. */
  tokens: number
}

export type SubscriptionPlanSource = 'detected' | 'manual'

export interface SpendSubscriptionLine {
  provider: string
  accountId: string
  label: string
  plan: string | null
  planLabel: string | null
  planSource: SubscriptionPlanSource | null
  /** What the provider reported when it does not map to one priced plan (Claude Code `max`). */
  detectedPlan: string | null
  monthlyPriceUsd: number | null
  priceSource: 'default' | 'custom' | null
  /** No plan or price is known: no fee is counted until an admin chooses one. */
  needsChoice: boolean
  feeUsd: number
  calls: number
  listUsd: number
}

export interface SpendSummary {
  from: string
  to: string
  totals: SpendTotals
  series: SpendSeriesPoint[]
  subscriptions: SpendSubscriptionLine[]
  /** Projected total for the current UTC month at this month's rate, with full subscription fees. */
  projection: { monthUsd: number | null }
  meta: {
    retentionDays: number
    /** Per-call rows are read from this day (UTC) on; earlier days come from daily totals. Null before any pruning. */
    detailFrom: string | null
    /** False when filters narrow to a slice of calls (a squad, a model, ...) that fees cannot be split by. */
    feesIncluded: boolean
  }
}

export interface SpendBreakdownRow extends SpendTokenSplit {
  key: string | null
  label: string
  key2?: string | null
  label2?: string
  calls: number
  /** The four token counts together. */
  tokens: number
  billedUsd: number
  listUsd: number
  approximate: boolean
}

export interface SpendBreakdown {
  by: SpendDimension
  by2?: SpendDimension
  rows: SpendBreakdownRow[]
  truncated: boolean
}

export interface SpendFilters {
  squadId?: string
  workStreamId?: string
  agentId?: string
  userId?: string
  feature?: string
  provider?: string
  model?: string
  accountId?: string
  billing?: InferenceBilling
}

/** Which filter narrows to one value of a dimension. */
export const SPEND_DIMENSION_FILTER: Record<SpendDimension, keyof SpendFilters> = {
  feature: 'feature',
  provider: 'provider',
  model: 'model',
  account: 'accountId',
  billing: 'billing',
  squad: 'squadId',
  workStream: 'workStreamId',
  agent: 'agentId',
  user: 'userId',
}

// ── Compare models ───────────────────────────────────────────────────────────

/** USD per million tokens. A null cache price means those tokens cost the input price; 0 means they are free. */
export interface SpendTokenPrices {
  input: number
  output: number
  cacheRead: number | null
  cacheWrite: number | null
}

/** A model to reprice usage as: one from the catalog, or prices typed in by hand. */
export type SpendCompareTarget =
  { kind: 'catalog'; provider: string; model: string } | { kind: 'custom'; prices: SpendTokenPrices }

/** A provider's model as the ledger recorded it; null when not known. */
export interface SpendModelRef {
  provider: string | null
  model: string | null
}

/** What to reprice: every call as one model, or chosen models each as another (the rest stay as they are). */
export type SpendCompareScenario = { id: string } & (
  { all: SpendCompareTarget } | { swaps: Array<SpendModelRef & { target: SpendCompareTarget }> }
)

export const SPEND_COMPARE_MAX_SCENARIOS = 12
export const SPEND_COMPARE_MAX_SWAPS = 200

export interface SpendCompareRequest extends SpendFilters {
  from?: string
  to?: string
  scenarios: SpendCompareScenario[]
}

/**
 * What to know about a scenario's cost. The first group makes it approximate; the second says how a missing
 * catalog price was read.
 */
export const SPEND_COMPARE_APPROXIMATE_NOTES = [
  /** Daily totals or imported executions may hold calls past a long-prompt tier: priced at base prices. */
  'long-prompts-unknown',
  /** Cache writes whose retention is unknown, on a target that charges more for one hour. */
  'one-hour-unknown',
  /** Calls that reported no tokens cost nothing here. */
  'no-tokens',
  /** Models left as they are include calls with an estimated cost or no known list price. */
  'kept-approximate',
] as const
export type SpendCompareNote =
  (typeof SPEND_COMPARE_APPROXIMATE_NOTES)[number] | 'cache-read-as-input' | 'cache-write-as-input'

export interface SpendCompareCost {
  /** At the actual cache hit rate: the recorded token counts, unchanged. */
  actualUsd: number
  /** With no prompt token read from cache, and with every one. */
  noCacheUsd: number
  allCacheUsd: number
}

export interface SpendCompareResult {
  id: string
  /** Null when a target has no price in the catalog. */
  cost: SpendCompareCost | null
  /** The share of the repriced calls' prompt tokens read from cache; null without prompt tokens. */
  hitRate: number | null
  notes: SpendCompareNote[]
}

export interface SpendCompareUsage extends SpendTokenSplit {
  calls: number
  billedUsd: number
  listUsd: number
  approximate: boolean
}

export interface SpendCompareModel extends SpendCompareUsage, SpendModelRef {
  label: string
  /** The catalog model with this model's list price, when there is one. */
  catalog: { provider: string; model: string } | null
}

export interface SpendComparison {
  from: string
  to: string
  /** Every compared call: language-model calls billed by token. */
  usage: SpendCompareUsage
  /** The compared calls by model, most tokens first. */
  models: SpendCompareModel[]
  /** Calls that are left out because no language model could serve them. */
  excluded: Array<{ feature: string; label: string; calls: number; billedUsd: number }>
  /**
   * Days of the range with records, for a monthly projection: from the range's start (or the ledger's first
   * record, if later) to its end (or now, if earlier), so today counts only up to now.
   */
  elapsedDays: number
  scenarios: SpendCompareResult[]
}

/** One priced model for the target picker. */
export interface SpendCatalogPrice {
  provider: string
  model: string
  name: string
  /** Null when the catalog has no price. A null cache price costs the input price. */
  prices: SpendTokenPrices | null
  /** Prompts above this many tokens cost more; null when they don't. */
  longPromptAbove: number | null
}

/**
 * A scenario's cost at a cache hit rate (0 to 1; null = the actual one). Moving the rate moves prompt tokens
 * between cache reads and the rest, so the cost is a straight line on each side of the actual rate.
 */
export function spendCompareCostAt(
  result: Pick<SpendCompareResult, 'cost' | 'hitRate'>,
  rate: number | null
): number | null {
  const { cost, hitRate } = result
  if (!cost) return null
  if (rate === null || hitRate === null || rate === hitRate) return cost.actualUsd
  const wanted = Math.min(1, Math.max(0, rate))
  return wanted < hitRate
    ? cost.noCacheUsd + (cost.actualUsd - cost.noCacheUsd) * (wanted / hitRate)
    : cost.actualUsd + (cost.allCacheUsd - cost.actualUsd) * ((wanted - hitRate) / (1 - hitRate))
}

/** An average month. */
export const SPEND_MONTH_DAYS = 365 / 12

/** A period's cost as a month at the same daily rate; null for less than a day of records, too little to project. */
export function spendPerMonth(usd: number, elapsedDays: number): number | null {
  return elapsedDays >= 1 ? (usd / elapsedDays) * SPEND_MONTH_DAYS : null
}
