import { getModel, getModels, getProviders } from '@earendil-works/pi-ai/compat'
import { type Api, type Model } from '@earendil-works/pi-ai'
import type { ThinkingLevel } from '@earendil-works/pi-agent-core'
import { tryGetModelRuntime } from '../../services/agent/auth-backend'
import { openRouterEndpointForModelId } from '@ficus/shared/openrouter-tier-expansion'

const THINKING_LEVELS = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const satisfies readonly ThinkingLevel[]

export interface ParsedModelSpec {
  provider: string
  modelId: string
  thinkingLevel?: ThinkingLevel
}

function isThinkingLevel(value: string): value is ThinkingLevel {
  return THINKING_LEVELS.includes(value as ThinkingLevel)
}

function splitThinkingLevel(value: string): { modelSpec: string; thinkingLevel?: ThinkingLevel } {
  const lastColonIndex = value.lastIndexOf(':')
  if (lastColonIndex <= 0) return { modelSpec: value }

  const suffix = value.slice(lastColonIndex + 1).trim()
  if (!suffix) return { modelSpec: value }

  if (!isThinkingLevel(suffix)) return { modelSpec: value }
  return { modelSpec: value.slice(0, lastColonIndex).trim(), thinkingLevel: suffix }
}

function splitModelSpec(modelSpec: string): { provider: string; modelId: string; thinkingLevel?: ThinkingLevel } {
  const value = modelSpec.trim()

  if (!value) {
    throw new Error('Model must be a non-empty string')
  }

  const { modelSpec: modelSpecWithoutThinking, thinkingLevel } = splitThinkingLevel(value)

  const slashIndex = modelSpecWithoutThinking.indexOf('/')
  const colonIndex = modelSpecWithoutThinking.indexOf(':')
  // Prefer provider:model when its separator comes first. OpenRouter model ids
  // themselves contain a slash (openrouter:vendor/model), which must remain in
  // modelId rather than becoming part of the provider name.
  if (colonIndex > 0 && (slashIndex === -1 || colonIndex < slashIndex)) {
    return {
      provider: modelSpecWithoutThinking.slice(0, colonIndex).trim().toLowerCase(),
      modelId: modelSpecWithoutThinking.slice(colonIndex + 1).trim(),
      thinkingLevel,
    }
  }

  if (slashIndex > 0) {
    return {
      provider: modelSpecWithoutThinking.slice(0, slashIndex).trim().toLowerCase(),
      modelId: modelSpecWithoutThinking.slice(slashIndex + 1).trim(),
      thinkingLevel,
    }
  }

  throw new Error(`Invalid model '${modelSpec}': must be 'provider:model-id' (preferred) or 'provider/model-id'`)
}

export function parseModelSpec(modelSpec: string): ParsedModelSpec {
  const { provider, modelId, thinkingLevel } = splitModelSpec(modelSpec)

  if (!provider) {
    throw new Error(`Invalid model '${modelSpec}': provider is empty`)
  }
  if (!modelId) {
    throw new Error(`Invalid model '${modelSpec}': model id is empty`)
  }

  return {
    provider,
    modelId,
    thinkingLevel,
  }
}

export interface DynamicModelCatalog {
  getModel(provider: string, modelId: string): Model<Api> | undefined
  getProviders(): readonly { id: string }[]
}
export function validateModelSpec(
  modelSpec: string,
  dynamicCatalog: DynamicModelCatalog | undefined = tryGetModelRuntime()
): ParsedModelSpec {
  const parsed = parseModelSpec(modelSpec)
  const runtime = dynamicCatalog
  if (runtime?.getModel(parsed.provider, parsed.modelId)) return parsed
  const providers = getProviders()
  if (!providers.includes(parsed.provider as any)) {
    const available = [...new Set([...providers, ...(runtime?.getProviders().map((provider) => provider.id) ?? [])])]
    throw new Error(`Unknown provider '${parsed.provider}'. Available providers: ${available.join(', ')}`)
  }
  const providerModels = getModels(parsed.provider as any)
  if (!providerModels.some((model) => model.id === parsed.modelId))
    throw new Error(`Unknown model '${parsed.modelId}' for provider '${parsed.provider}'`)
  return parsed
}

export function resolveModelSpec(
  modelSpec: string,
  dynamicCatalog: DynamicModelCatalog | undefined = tryGetModelRuntime()
): Model<Api> {
  const { provider, modelId } = validateModelSpec(modelSpec, dynamicCatalog)
  return dynamicCatalog?.getModel(provider, modelId) ?? getModel(provider as any, modelId as any)
}

export function resolveAgentModelSpec(
  modelSpec: string,
  dynamicCatalog: DynamicModelCatalog | undefined = tryGetModelRuntime()
): { model: Model<Api>; thinkingLevel?: ThinkingLevel } {
  const { provider, modelId, thinkingLevel } = validateModelSpec(modelSpec, dynamicCatalog)
  const model = dynamicCatalog?.getModel(provider, modelId) ?? getModel(provider as any, modelId as any)
  return {
    model: disableAnthropicMessageThreads(pinOpenRouterBackend(model)),
    thinkingLevel,
  }
}

/**
 * Keep Anthropic requests self-contained. Pi 1.5.1 turned on message threads by default for
 * api.anthropic.com: a request then sends only the new messages and the server continues from the
 * previous reply. Core's precompaction, history replay, session persistence and usage accounting
 * assume every request carries the full conversation, so Core opts out until that is decided.
 */
function disableAnthropicMessageThreads(model: Model<Api>): Model<Api> {
  if (model.api !== 'anthropic-messages') return model
  return {
    ...model,
    compat: { ...model.compat, supportsMessageThreads: false },
  } as Model<Api>
}

/** Pin OpenRouter to the model creator's backend family and require full tool/parameter support. */
function pinOpenRouterBackend(model: Model<Api>): Model<Api> {
  if (model.provider !== 'openrouter') return model
  const endpoint = openRouterEndpointForModelId(model.id)
  if (!endpoint) return model
  return {
    ...model,
    compat: {
      ...model.compat,
      openRouterRouting: {
        only: [endpoint],
        order: [endpoint],
        allow_fallbacks: false,
        require_parameters: true,
      },
    },
  }
}

/** Returns whether a single, selected model spec accepts image input according to the Pi registry. */
export function supportsImageInput(modelSpec: string): boolean {
  const { model } = resolveAgentModelSpec(modelSpec)
  return Array.isArray(model.input) && model.input.includes('image')
}

/**
 * Like {@link supportsImageInput}, but never throws. A stored spec can name a model the current
 * catalog no longer knows (a catalog update removed it after it was saved); its image support is
 * then unknown, and `error` says why so callers can surface it instead of failing.
 */
export function tryImageInputSupport(modelSpec: string): { supportsImages?: boolean; error?: string } {
  try {
    return { supportsImages: supportsImageInput(modelSpec) }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

/** Whether the current catalog knows a single model spec. Never throws. */
export function isKnownModelSpec(modelSpec: string): boolean {
  try {
    validateModelSpec(modelSpec)
    return true
  } catch {
    return false
  }
}

/**
 * Split a comma-separated model priority list into trimmed, non-empty specs.
 * A single spec is returned as a one-element list (backward compatible).
 * @throws if the list contains no non-empty specs.
 */
export function splitModelPriorityList(spec: string): string[] {
  const parts = spec
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (parts.length === 0) {
    throw new Error('Model must be a non-empty string')
  }
  return parts
}

/** Parse every candidate in a (possibly comma-separated) priority list. */
export function parseModelPriorityList(spec: string): ParsedModelSpec[] {
  return splitModelPriorityList(spec).map(parseModelSpec)
}

/**
 * Structurally validate every candidate in a priority list (provider + model
 * known in the Pi registry). Does NOT check auth/disabled state — that happens
 * at selection time. A single spec is validated as a one-element list.
 */
export function validateModelSpecList(spec: string, dynamicCatalog?: DynamicModelCatalog): ParsedModelSpec[] {
  return splitModelPriorityList(spec).map((candidate) => validateModelSpec(candidate, dynamicCatalog))
}

/** A priority list entry the current catalog cannot use, with the validation error that says why. */
export interface UnusableModelSpec {
  spec: string
  reason: string
}

/**
 * Keep the entries of a stored priority list that the current catalog knows, instead of rejecting
 * the whole list. A catalog update can remove a model after a chain naming it was saved; selection
 * then skips that entry, so a run should too. Saving a chain still uses
 * {@link validateModelSpecList}, which rejects any unknown entry.
 * @throws if no entry is usable; the message names every entry and why it is unusable.
 */
export function usableModelSpecList(
  spec: string,
  dynamicCatalog: DynamicModelCatalog | undefined = tryGetModelRuntime()
): { chain: string; skipped: UnusableModelSpec[] } {
  const usable: string[] = []
  const skipped: UnusableModelSpec[] = []
  for (const candidate of splitModelPriorityList(spec)) {
    try {
      validateModelSpec(candidate, dynamicCatalog)
      usable.push(candidate)
    } catch (error) {
      skipped.push({ spec: candidate, reason: error instanceof Error ? error.message : String(error) })
    }
  }
  if (usable.length === 0) {
    const lines = skipped.map((entry) => `  - ${entry.spec}: ${entry.reason}`)
    throw new Error(`No usable model in priority list '${spec}'. Unusable entries:\n${lines.join('\n')}`)
  }
  return { chain: usable.join(','), skipped }
}
