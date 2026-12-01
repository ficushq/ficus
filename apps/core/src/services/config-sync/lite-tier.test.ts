import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as yaml from 'js-yaml'
import { getModel, getModels, getSupportedThinkingLevels } from '@earendil-works/pi-ai/compat'
import { MONOREPO_ROOT } from '../../lib/paths'

interface TierYaml {
  slug: string
  label: string
  description?: string
  chain: string
  sortOrder: number
}

const readTier = (slug: string) =>
  yaml.load(readFileSync(join(MONOREPO_ROOT, 'config/model-tiers', `${slug}.yaml`), 'utf8')) as TierYaml

const lite = readTier('lite')
const entries = lite.chain.split(',').map((entry) => {
  const [provider, modelId, thinkingLevel] = entry.trim().split(':')
  return { provider, modelId, thinkingLevel }
})
const catalogModel = (provider: string, modelId: string) =>
  (getModels(provider as never) as Array<{ id: string; cost: { input: number; output: number } }>).find(
    (model) => model.id === modelId
  )

describe('the shipped Lite tier', () => {
  test('is the cheapest tier, listed before Fast', () => {
    expect(lite.slug).toBe('lite')
    expect(lite.label).toBe('Lite')
    expect(lite.description).toBeTruthy()
    expect(lite.sortOrder).toBeLessThan(readTier('fast').sortOrder)
  })

  test('tries Haiku, then GPT-6 Luna, then a zai model without thinking, then Gemini 4 Hydrogen', () => {
    expect(entries.map(({ provider, modelId }) => `${provider}:${modelId}`)).toEqual([
      'anthropic:claude-haiku-5-5',
      'openai-codex:gpt-6-luna',
      expect.stringMatching(/^zai:/),
      'google:gemini-4-hydrogen',
    ])
    for (const entry of entries.slice(0, 3)) expect(entry.thinkingLevel).toBe('off')
  })

  test('its Gemini model thinks at the lowest level it supports, since it cannot turn thinking off', () => {
    const { provider, modelId, thinkingLevel } = entries[3]
    const levels = getSupportedThinkingLevels(getModel(provider as never, modelId as never))
    expect(levels).not.toContain('off')
    expect(thinkingLevel).toBe(levels[0])
  })

  test('its Gemini model is the cheapest Gemini 4 model in the catalog', () => {
    const gemini4 = (getModels('google' as never) as Array<{ id: string; cost: { input: number; output: number } }>)
      .filter((model) => model.id.startsWith('gemini-4-'))
      .sort((a, b) => a.cost.input + a.cost.output - (b.cost.input + b.cost.output))
    expect(entries[3].modelId).toBe(gemini4[0].id)
  })

  test('every model exists in the catalog', () => {
    for (const { provider, modelId } of entries) expect(catalogModel(provider, modelId)).toBeDefined()
  })

  test('its zai model is the cheapest priced zai model in the catalog', () => {
    const priced = (getModels('zai' as never) as Array<{ id: string; cost: { input: number; output: number } }>)
      .filter((model) => model.cost.input > 0 && model.cost.output > 0)
      .sort((a, b) => a.cost.input + a.cost.output - (b.cost.input + b.cost.output))
    expect(entries[2].modelId).toBe(priced[0].id)
  })

  test('no shipped agent type uses it, so no agent’s model changes', () => {
    const dir = join(MONOREPO_ROOT, 'config/agent-types')
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.yaml'))) {
      const type = yaml.load(readFileSync(join(dir, file), 'utf8')) as { tier?: string }
      expect(`${file}: ${type?.tier}`).not.toBe(`${file}: lite`)
    }
  })
})
