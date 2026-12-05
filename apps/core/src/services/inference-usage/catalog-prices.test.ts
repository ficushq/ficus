import { describe, expect, test } from 'bun:test'
import { calculateCost, type Credential, type CredentialInfo, type CredentialStore } from '@earendil-works/pi-ai'
import { getModel } from '@earendil-works/pi-ai/compat'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { priceUsage, type ModelLookup, type PricedModel } from './pricing'

/**
 * Guards the list-price corrections in the Ficus patch to the pi catalog
 * (patches/@earendil-works%2Fpi-ai@1.6.1.patch, dist/model-catalog.js). The ledger reads prices
 * from that catalog in two ways: pi's own `usage.cost.total` (pi runs `calculateCost` with the
 * catalog model at stream time) and `runtime.getModel` for calls without a cost. Both must see
 * the corrected price.
 *
 * Gemini 4 Carbon: the bundled catalog still carries the introductory 2 in / 10 out / 0.10 cached
 * price that ended on 2026-11-30. Google lists 4 / 20 / 0.20 from 2026-12-01 on the Gemini API
 * and on Vertex AI (global), and batch at half that. GitHub Copilot, OpenCode Console, OpenRouter
 * and Vercel AI Gateway each publish that same 4 / 20 / 0.20 price for Carbon from 2026-12-01.
 *
 * Gemini 4 Argon: the same introductory 2 / 10 / 0.10 price also ended on 2026-11-30, and Google
 * lists 4 / 20 / 0.20 from 2026-12-01 on both pages, batch at half. OpenCode Console, OpenCode Go,
 * OpenRouter, Radius and Vercel AI Gateway publish that price for Argon too, and GitHub Copilot
 * publishes 4 / 20 / 0.20 for Argon with no promotion note (checked 2026-12-05).
 */

const lookupCatalog: ModelLookup = (provider, model) =>
  (getModel as (provider: string, model: string) => PricedModel | undefined)(provider, model)

class EmptyCredentialStore implements CredentialStore {
  async read(): Promise<Credential | undefined> {
    return undefined
  }
  async list(): Promise<readonly CredentialInfo[]> {
    return []
  }
  async modify(): Promise<Credential | undefined> {
    return undefined
  }
  async delete(): Promise<void> {}
}

const carbon = { input: 4, output: 20, cacheRead: 0.2 }
const carbonBatch = { input: 2, output: 10, cacheRead: 0.1 }
const carbonIds = [
  ['google', 'gemini-4-carbon', carbon],
  ['google-vertex', 'gemini-4-carbon', carbon],
  ['openrouter', 'google/gemini-4-carbon', carbon],
  ['openrouter', 'google/gemini-4-carbon:batch', carbonBatch],
  ['github-copilot', 'gemini-4-carbon', carbon],
  ['opencode', 'gemini-4-carbon', carbon],
  ['vercel-ai-gateway', 'google/gemini-4-carbon', carbon],
] as const

const argon = { input: 4, output: 20, cacheRead: 0.2 }
const argonBatch = { input: 2, output: 10, cacheRead: 0.1 }
const argonIds = [
  ['google', 'gemini-4-argon', argon],
  ['google-vertex', 'gemini-4-argon', argon],
  ['openrouter', 'google/gemini-4-argon', argon],
  ['github-copilot', 'gemini-4-argon', argon],
  ['openrouter', 'google/gemini-4-argon:batch', argonBatch],
  ['opencode', 'gemini-4-argon', argon],
  ['opencode-go', 'gemini-4-argon', argon],
  ['radius', 'gemini-4-argon', argon],
  ['vercel-ai-gateway', 'google/gemini-4-argon', argon],
] as const

async function createRuntime() {
  return ModelRuntime.create({
    credentials: new EmptyCredentialStore(),
    modelsPath: null,
    allowModelNetwork: false,
  })
}

describe('Gemini 4 Carbon list price', () => {
  test.each(carbonIds)('%s %s uses the corrected price', (provider, model, price) => {
    expect(lookupCatalog(provider, model)?.cost).toMatchObject(price)
  })

  test('fields the correction does not name keep the catalog value', () => {
    // OpenRouter lists its own cache-write price; the correction only changes input, output and cache reads.
    expect(lookupCatalog('openrouter', 'google/gemini-4-carbon')?.cost.cacheWrite).toBe(0.1875)
    expect(lookupCatalog('google', 'gemini-4-carbon')?.cost.cacheWrite).toBe(0)
  })

  test('the model runtime Core prices with sees the corrected price', async () => {
    const runtime = await createRuntime()
    for (const [provider, model, price] of carbonIds) {
      expect(runtime.getModel(provider, model)?.cost).toMatchObject(price)
    }
  })

  test("pi's per-call cost (usage.cost.total) uses the corrected price", () => {
    const model = lookupCatalog('google', 'gemini-4-carbon')!
    const usage = {
      input: 1_000_000,
      output: 1_000_000,
      cacheRead: 1_000_000,
      cacheWrite: 0,
      totalTokens: 3_000_000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    }
    expect(calculateCost(model, usage).total).toBeCloseTo(24.2, 9)
  })

  test('the ledger prices a Carbon call without a cost at the corrected list price', () => {
    for (const [provider, model, price] of carbonIds) {
      if (price !== carbon) continue
      const priced = priceUsage(
        {
          feature: 'agent-turn',
          provider,
          model,
          billing: 'api',
          tokens: { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000 },
        },
        { lookupModel: lookupCatalog }
      )
      expect(priced.listCostNanodollars).toBe(24_200_000_000)
      expect(priced.costNanodollars).toBe(24_200_000_000)
    }
  })

  test('Gemini 4 Neon and Hydrogen keep the catalog price, which already matches Google', () => {
    for (const provider of ['google', 'google-vertex', 'github-copilot', 'opencode'] as const) {
      expect(lookupCatalog(provider, 'gemini-4-neon')?.cost).toMatchObject({ input: 3, output: 15, cacheRead: 0.15 })
      expect(lookupCatalog(provider, 'gemini-4-hydrogen')?.cost).toMatchObject({
        input: 1.5,
        output: 7.5,
        cacheRead: 0.075,
      })
    }
    expect(lookupCatalog('openrouter', 'google/gemini-4-neon')?.cost).toMatchObject({ input: 3, output: 15 })
    expect(lookupCatalog('openrouter', 'google/gemini-4-hydrogen')?.cost).toMatchObject({ input: 1.5, output: 7.5 })
    expect(lookupCatalog('vercel-ai-gateway', 'google/gemini-4-neon')?.cost).toMatchObject({ input: 3, output: 15 })
    expect(lookupCatalog('vercel-ai-gateway', 'google/gemini-4-hydrogen')?.cost).toMatchObject({
      input: 1.5,
      output: 7.5,
    })
  })
})

describe('Gemini 4 Argon list price', () => {
  test.each(argonIds)('%s %s uses the corrected price', (provider, model, price) => {
    expect(lookupCatalog(provider, model)?.cost).toMatchObject(price)
  })

  test('fields the correction does not name keep the catalog value', () => {
    expect(lookupCatalog('openrouter', 'google/gemini-4-argon')?.cost.cacheWrite).toBe(0.1875)
    expect(lookupCatalog('openrouter', 'google/gemini-4-argon:batch')?.cost.cacheWrite).toBe(0.1875)
    expect(lookupCatalog('google', 'gemini-4-argon')?.cost.cacheWrite).toBe(0)
  })

  test("GitHub Copilot uses its published post-promotion price, not the catalog's 2 / 10 / 0.10", () => {
    expect(lookupCatalog('github-copilot', 'gemini-4-argon')?.cost).toMatchObject({
      input: 4,
      output: 20,
      cacheRead: 0.2,
      cacheWrite: 0,
    })
  })

  test('the model runtime Core prices with sees the corrected price', async () => {
    const runtime = await createRuntime()
    for (const [provider, model, price] of argonIds) {
      expect(runtime.getModel(provider, model)?.cost).toMatchObject(price)
    }
  })

  test("pi's per-call cost (usage.cost.total) uses the corrected price", () => {
    const model = lookupCatalog('google-vertex', 'gemini-4-argon')!
    const usage = {
      input: 1_000_000,
      output: 1_000_000,
      cacheRead: 1_000_000,
      cacheWrite: 0,
      totalTokens: 3_000_000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    }
    expect(calculateCost(model, usage).total).toBeCloseTo(24.2, 9)
  })

  test('the ledger prices an Argon call without a cost at the corrected list price', () => {
    for (const [provider, model, price] of argonIds) {
      const priced = priceUsage(
        {
          feature: 'agent-turn',
          provider,
          model,
          billing: 'api',
          tokens: { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000 },
        },
        { lookupModel: lookupCatalog }
      )
      const expected = price === argon ? 24_200_000_000 : 12_100_000_000
      expect(priced.listCostNanodollars).toBe(expected)
      expect(priced.costNanodollars).toBe(expected)
    }
  })
})
