import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import type { SpendBreakdown, SpendCatalogPrice, SpendComparison, SpendSummary } from '@ficus/shared'
import { db, inferenceUsage } from '../db'
import { identityMiddleware } from '../middleware/identity'
import {
  INVALID_JSON_BODY_MESSAGE,
  jsonBodyErrorHandler,
  jsonBodyErrorMiddleware,
} from '../middleware/json-body-errors'
import {
  assignRole,
  authHeaders,
  cleanupTestRbac,
  createTestAdmin,
  createTestRole,
  createTestUser,
  type TestUser,
} from '../test-utils'
import spendRouter from './spend'

// Malformed JSON is answered by the app-wide handler, mounted here as in index.ts.
const app = new Hono()
app.use('*', jsonBodyErrorMiddleware)
app.onError(jsonBodyErrorHandler)
app.use('*', identityMiddleware)
app.route('/api/spend', spendRouter)

const prefix = `spend-route-${crypto.randomUUID()}`
let admin: TestUser
let providerReader: TestUser
let spendReader: TestUser

beforeAll(async () => {
  admin = await createTestAdmin({ prefix })
  providerReader = await createTestUser({ prefix })
  spendReader = await createTestUser({ prefix })
  const providerRole = await createTestRole({ prefix, permissions: ['provider-auth:read', 'settings:read'] })
  const spendRole = await createTestRole({ prefix: `${prefix}-usage`, permissions: ['usage:read'] })
  await assignRole({ userId: providerReader.id, roleId: providerRole.id, scope: 'system' })
  await assignRole({ userId: spendReader.id, roleId: spendRole.id, scope: 'system' })
})

afterAll(async () => {
  await cleanupTestRbac(prefix)
  await cleanupTestRbac(`${prefix}-usage`)
})

const get = (path: string, user: TestUser) => app.request(path, { headers: authHeaders(user.token) })

describe('spend API', () => {
  test('admins and holders of usage:read can read it', async () => {
    const summary = await get('/api/spend/summary', admin)
    expect(summary.status).toBe(200)
    const body = (await summary.json()) as SpendSummary
    expect(body.totals).toMatchObject({ calls: expect.any(Number), totalUsd: expect.any(Number) })
    expect(Array.isArray(body.series)).toBe(true)
    expect(body.meta.retentionDays).toBe(180)

    const breakdown = await get(
      '/api/spend/breakdown?by=feature&by2=billing&limit=5&from=2026-09-01T00:00:00Z&to=2026-10-01T00:00:00Z',
      spendReader
    )
    expect(breakdown.status).toBe(200)
    expect(((await breakdown.json()) as SpendBreakdown).by2).toBe('billing')
  })

  test('the breakdown is ordered by cost, or by tokens when asked, before its limit', async () => {
    const squadId = crypto.randomUUID()
    const call = { occurredAt: new Date('2026-09-10T08:00:00Z'), feature: 'agent-turn', squadId }
    await db.insert(inferenceUsage).values([
      { ...call, model: 'costly', billing: 'api', inputTokens: 10, costNanodollars: 5_000_000_000 },
      { ...call, model: 'cached', billing: 'subscription', inputTokens: 5, cacheReadTokens: 900, costNanodollars: 0 },
    ])
    try {
      const path = `/api/spend/breakdown?by=model&squadId=${squadId}&limit=1&from=2026-09-01T00:00:00Z&to=2026-10-01T00:00:00Z`
      const top = async (query: string) => {
        const response = await get(`${path}${query}`, spendReader)
        expect(response.status).toBe(200)
        const body = (await response.json()) as SpendBreakdown
        expect(body.truncated).toBe(true)
        return body.rows
      }
      expect(await top('')).toMatchObject([{ key: 'costly' }])
      expect(await top('&sort=cost')).toMatchObject([{ key: 'costly' }])
      expect(await top('&sort=tokens')).toMatchObject([
        { key: 'cached', tokens: 905, inputTokens: 5, cacheReadTokens: 900, cacheWriteTokens: 0, outputTokens: 0 },
      ])
    } finally {
      await db.delete(inferenceUsage).where(eq(inferenceUsage.squadId, squadId))
    }
  })

  const compare = (body: unknown, user: TestUser) =>
    app.request('/api/spend/compare', {
      method: 'POST',
      headers: { ...authHeaders(user.token), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })

  test('compares recorded calls with catalog and typed-in prices, and lists the catalog', async () => {
    const squadId = crypto.randomUUID()
    await db.insert(inferenceUsage).values({
      occurredAt: new Date('2026-09-10T08:00:00Z'),
      feature: 'agent-turn',
      squadId,
      billing: 'api',
      inputTokens: 1_000_000,
    })
    try {
      const prices = await get('/api/spend/catalog-prices', spendReader)
      expect(prices.status).toBe(200)
      const opus = ((await prices.json()) as SpendCatalogPrice[]).find(
        (entry) => entry.provider === 'anthropic' && entry.model === 'claude-opus-5-6'
      )!
      const response = await compare(
        {
          from: '2026-09-01T00:00:00Z',
          to: '2026-10-01T00:00:00Z',
          squadId,
          scenarios: [
            { id: 'opus', all: { kind: 'catalog', provider: 'anthropic', model: 'claude-opus-5-6' } },
            { id: 'mine', all: { kind: 'custom', prices: { input: 7, output: 1, cacheRead: null, cacheWrite: 0 } } },
          ],
        },
        spendReader
      )
      expect(response.status).toBe(200)
      const body = (await response.json()) as SpendComparison
      expect(body.usage).toMatchObject({ calls: 1, inputTokens: 1_000_000 })
      expect(body.scenarios.map(({ id, cost }) => [id, cost?.actualUsd])).toEqual([
        ['opus', opus.prices!.input],
        ['mine', 7],
      ])
    } finally {
      await db.delete(inferenceUsage).where(eq(inferenceUsage.squadId, squadId))
    }
  })

  test('a comparison refuses bad prices, targets and ranges', async () => {
    const custom = (prices: object) => ({
      scenarios: [
        {
          id: 'a',
          all: { kind: 'custom', prices: { input: 1, output: 1, cacheRead: null, cacheWrite: null, ...prices } },
        },
      ],
    })
    expect((await compare(custom({}), admin)).status).toBe(200)
    expect((await compare(custom({ input: -1 }), admin)).status).toBe(400)
    expect((await compare(custom({ input: null }), admin)).status).toBe(400)
    expect((await compare({}, admin)).status).toBe(400)
    expect((await compare({ scenarios: [{ id: 'a' }] }, admin)).status).toBe(400)
    const target = custom({}).scenarios[0]!
    expect((await compare({ scenarios: Array(13).fill(target) }, admin)).status).toBe(400)
    expect(
      (await compare({ scenarios: [], from: '2026-10-01T00:00:00Z', to: '2026-09-01T00:00:00Z' }, admin)).status
    ).toBe(400)
  })

  test('a comparison body that is not JSON is a 400', async () => {
    for (const body of ['{"scenarios":', 'scenarios', '']) {
      const response = await app.request('/api/spend/compare', {
        method: 'POST',
        headers: { ...authHeaders(admin.token), 'Content-Type': 'application/json' },
        body,
      })
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ error: INVALID_JSON_BODY_MESSAGE })
    }
    expect((await compare(null, admin)).status).toBe(400)
  })

  test('provider-auth and settings readers without usage:read are refused', async () => {
    expect((await get('/api/spend/summary', providerReader)).status).toBe(403)
    expect((await get('/api/spend/breakdown?by=model', providerReader)).status).toBe(403)
    expect((await get('/api/spend/breakdown?by=model&sort=tokens', providerReader)).status).toBe(403)
    expect((await get('/api/spend/catalog-prices', providerReader)).status).toBe(403)
    expect((await compare({ scenarios: [] }, providerReader)).status).toBe(403)
  })

  test('rejects bad dimensions, filters and ranges', async () => {
    expect((await get('/api/spend/breakdown?by=colour', admin)).status).toBe(400)
    expect((await get('/api/spend/breakdown', admin)).status).toBe(400)
    expect((await get('/api/spend/breakdown?by=model&sort=calls', admin)).status).toBe(400)
    expect((await get('/api/spend/summary?billing=free', admin)).status).toBe(400)
    expect((await get('/api/spend/summary?from=yesterday', admin)).status).toBe(400)
    expect((await get('/api/spend/summary?from=2025-01-01T00:00:00Z&to=2026-10-01T00:00:00Z', admin)).status).toBe(400)
    expect((await get('/api/spend/summary?from=2026-10-01T00:00:00Z&to=2026-09-01T00:00:00Z', admin)).status).toBe(400)
  })

  test('no bundled role grants usage:read', () => {
    const roles = readFileSync(join(import.meta.dir, '../../../../config/roles/defaults.yaml'), 'utf8')
    expect(roles).not.toContain('usage:read')
  })
})
