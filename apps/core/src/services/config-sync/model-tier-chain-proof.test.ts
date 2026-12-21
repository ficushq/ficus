import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import * as yaml from 'js-yaml'
import { join } from 'node:path'
import { MONOREPO_ROOT } from '../../lib/paths'
import { getModel, getSupportedThinkingLevels } from '@earendil-works/pi-ai/compat'
import { parseModelSpec, validateModelSpecList } from '../../lib/utils/model-spec'
import { selectModelSpec } from '../model-selection/select-model'
const mapping: Record<string, string[]> = {
  fast: [],
  standard: ['subagent', 'artifact-builder-default', 'general', 'engineer', 'system-manager', 'manager', 'sysops'],
  deep: ['consultant', 'reviewer'],
  exhaustive: ['architect', 'security-auditor'],
}
const SHIPPED_TIERS = ['lite', 'fast', 'standard', 'deep', 'exhaustive']
/** The Google (Gemini API key) candidate each shipped tier appends after its other three. */
const googleCandidate: Record<string, string> = {
  lite: 'google:gemini-4-hydrogen:low',
  fast: 'google:gemini-4-hydrogen:medium',
  standard: 'google:gemini-4-neon:high',
  deep: 'google:gemini-4-neon:xhigh',
  exhaustive: 'google:gemini-4-carbon:high',
}
const readChain = (tier: string) =>
  (
    yaml.load(readFileSync(join(MONOREPO_ROOT, 'config/model-tiers', `${tier}.yaml`), 'utf8')) as { chain: string }
  ).chain
    .split(',')
    .map((entry) => entry.trim())
/** Selection deps for an instance whose only signed-in providers are `providers`. */
const only = (providers: string[]) => ({
  isProviderConfigured: (provider: string) => providers.includes(provider),
  isProviderDisabled: () => false,
})
describe('shipped model tier chain proof', () => {
  test('assigns every migrated type to its target tier with no duplicate override chain', () => {
    for (const [tier, ids] of Object.entries(mapping))
      for (const id of ids) {
        const value = yaml.load(readFileSync(join(MONOREPO_ROOT, 'config/agent-types', `${id}.yaml`), 'utf8')) as {
          tier?: string
          model?: string
        }
        expect(value.tier).toBe(tier)
        expect(value.model).toBe('')
      }
  })
  test('every shipped tier tries Anthropic, then OpenAI, then Z.ai, then Google', () => {
    for (const tier of SHIPPED_TIERS)
      expect(readChain(tier).map((entry) => parseModelSpec(entry).provider)).toEqual([
        'anthropic',
        'openai-codex',
        'zai',
        'google',
      ])
  })
  test('every shipped tier ends with its Gemini 4 candidate', () => {
    for (const tier of SHIPPED_TIERS) expect(readChain(tier).at(-1)).toBe(googleCandidate[tier])
  })
  test('no shipped Google candidate asks for a thinking level its model does not support', () => {
    for (const tier of SHIPPED_TIERS) {
      const { provider, modelId, thinkingLevel } = parseModelSpec(readChain(tier).at(-1)!)
      expect(thinkingLevel).toBeDefined()
      const model = getModel(provider as never, modelId as never)
      expect(`${tier}: ${getSupportedThinkingLevels(model).includes(thinkingLevel!)}`).toBe(`${tier}: true`)
    }
  })
  test('no shipped candidate asks for a thinking level above off that its model does not support', () => {
    // `off` is the Lite tier's request for no thinking; lite-tier.test.ts covers it.
    for (const tier of SHIPPED_TIERS)
      for (const entry of readChain(tier)) {
        const { provider, modelId, thinkingLevel } = parseModelSpec(entry)
        if (!thinkingLevel || thinkingLevel === 'off') continue
        const model = getModel(provider as never, modelId as never)
        expect(`${tier} ${entry}: ${getSupportedThinkingLevels(model).includes(thinkingLevel)}`).toBe(
          `${tier} ${entry}: true`
        )
      }
  })
  test('every shipped candidate has catalog pricing, so spend tracking can price it', () => {
    for (const tier of SHIPPED_TIERS)
      for (const entry of readChain(tier)) {
        const { provider, modelId } = parseModelSpec(entry)
        const { cost } = getModel(provider as never, modelId as never) as { cost: { input: number; output: number } }
        expect(`${tier} ${entry}: ${cost.input > 0 && cost.output > 0}`).toBe(`${tier} ${entry}: true`)
      }
  })
  test('a Google-only instance gets the Google candidate on every tier', () => {
    for (const tier of SHIPPED_TIERS)
      expect(selectModelSpec(readChain(tier).join(','), only(['google'])).selected).toBe(googleCandidate[tier])
  })
  test('an instance with Anthropic, OpenAI or Z.ai keeps the candidate it resolved before', () => {
    for (const tier of SHIPPED_TIERS) {
      const chain = readChain(tier)
      const withoutGoogle = chain.slice(0, -1).join(',')
      for (const connected of [['anthropic'], ['openai-codex'], ['zai'], ['anthropic', 'openai-codex', 'zai']]) {
        const before = selectModelSpec(withoutGoogle, only(connected)).selected
        expect(selectModelSpec(chain.join(','), only(connected)).selected).toBe(before)
        expect(selectModelSpec(chain.join(','), only([...connected, 'google'])).selected).toBe(before)
      }
    }
  })
  test('every shipped tier chain resolves against the bundled model catalog', () => {
    for (const tier of SHIPPED_TIERS) {
      const value = yaml.load(readFileSync(join(MONOREPO_ROOT, 'config/model-tiers', `${tier}.yaml`), 'utf8')) as {
        chain: string
      }
      expect(() => validateModelSpecList(value.chain)).not.toThrow()
    }
  })
})
