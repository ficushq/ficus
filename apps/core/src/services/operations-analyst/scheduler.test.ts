import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { db } from '../../db'
import { agents, executions, operationsExecutionAnalyses, squads } from '../../db/schema'
import {
  OPERATIONS_ANALYST_BACKFILL_WINDOW_MS,
  OPERATIONS_ANALYST_BATCH_SIZE,
  OPERATIONS_ANALYST_MAX_ATTEMPTS,
  OPERATIONS_ANALYST_RESCAN_OVERLAP_MS,
  analysisFailureReason,
  loadPendingOperationsAnalyses,
  operationsAnalysisRetryState,
  operationsAnalystScanFloor,
  resetOperationsAnalystRetryState,
  resetOperationsAnalystScanFloor,
  runOperationsAnalysisSweepOnce,
} from './scheduler'
import { recordAbandonedAnalysis } from './repository'

let squadId: string | undefined
beforeEach(() => {
  resetOperationsAnalystScanFloor()
  resetOperationsAnalystRetryState()
})
afterEach(async () => {
  resetOperationsAnalystScanFloor()
  resetOperationsAnalystRetryState()
  if (squadId) await db.delete(squads).where(eq(squads.id, squadId))
  squadId = undefined
})

describe('operations analyst backfill query', () => {
  // Drives the REAL query against Postgres rather than the injected
  // `loadPending` seam every other test in this file uses: with only the seam
  // covered, deleting the `startedAt` floor or the anti-join outright left the
  // whole suite green (verified by mutation).
  test('returns only completed, recent, not-yet-analysed executions, oldest first', async () => {
    const [squad] = await db
      .insert(squads)
      .values({ name: `ops-backfill-${crypto.randomUUID()}`, purpose: 'test' })
      .returning()
    squadId = squad.id
    const [agent] = await db.insert(agents).values({ squadId: squad.id, agentTypeId: 'engineer' }).returning()

    // Well inside the window but older than anything else the suite creates, so
    // the eligible rows sort to the front of the ascending batch deterministically.
    const day = 24 * 60 * 60_000
    const at = (daysAgo: number) => new Date(Date.now() - daysAgo * day)
    const [oldestEligible, newerEligible, tooOld, alreadyAnalysed, notCompleted] = await db
      .insert(executions)
      .values([
        { agentId: agent.id, status: 'completed' as const, startedAt: at(29), endedAt: new Date() },
        { agentId: agent.id, status: 'completed' as const, startedAt: at(28), endedAt: new Date() },
        {
          agentId: agent.id,
          status: 'completed' as const,
          startedAt: new Date(Date.now() - OPERATIONS_ANALYST_BACKFILL_WINDOW_MS - 60_000),
          endedAt: new Date(),
        },
        { agentId: agent.id, status: 'completed' as const, startedAt: at(27), endedAt: new Date() },
        { agentId: agent.id, status: 'running' as const, startedAt: at(26) },
      ])
      .returning()
    await db.insert(operationsExecutionAnalyses).values({
      executionId: alreadyAnalysed.id,
      squadId: squad.id,
      algorithmVersion: 'ops-heuristics-v1',
      redactionVersion: 'ops-redaction-v1',
      result: 'analyzed',
    })

    const ids = await loadPendingOperationsAnalyses()

    expect(ids.length).toBeLessThanOrEqual(OPERATIONS_ANALYST_BATCH_SIZE)
    // Positive assertions first: without these the "not.toContain" checks below
    // would all pass against an empty result.
    expect(ids).toContain(oldestEligible.id)
    expect(ids).toContain(newerEligible.id)
    expect(ids.indexOf(oldestEligible.id)).toBeLessThan(ids.indexOf(newerEligible.id))
    expect(ids).not.toContain(tooOld.id)
    expect(ids).not.toContain(alreadyAnalysed.id)
    expect(ids).not.toContain(notCompleted.id)
  })
})

describe('operations analyst abandoned executions', () => {
  test('an execution recorded as abandoned is no longer returned by the backfill query', async () => {
    const [squad] = await db
      .insert(squads)
      .values({ name: `ops-abandon-${crypto.randomUUID()}`, purpose: 'test' })
      .returning()
    squadId = squad.id
    const [agent] = await db.insert(agents).values({ squadId: squad.id, agentTypeId: 'engineer' }).returning()
    const [execution] = await db
      .insert(executions)
      .values({
        agentId: agent.id,
        status: 'completed' as const,
        startedAt: new Date(Date.now() - 29 * 24 * 60 * 60_000),
        endedAt: new Date(),
      })
      .returning()
    expect(await loadPendingOperationsAnalyses()).toContain(execution.id)

    expect(await recordAbandonedAnalysis(execution.id, 'sqlstate-22003')).toBe(true)
    expect(await recordAbandonedAnalysis(execution.id, 'sqlstate-22003')).toBe(false)

    expect(await loadPendingOperationsAnalyses()).not.toContain(execution.id)
    const [row] = await db
      .select()
      .from(operationsExecutionAnalyses)
      .where(eq(operationsExecutionAnalyses.executionId, execution.id))
    expect(row).toMatchObject({ result: 'skipped', skipReason: 'analysis-failed:sqlstate-22003', squadId: null })
  })
})

describe('operations analyst failure reasons', () => {
  test('names the SQLSTATE or error class, never the message', () => {
    const wrapped = Object.assign(new Error('Failed query: insert into ... params: SENTINEL'), {
      name: 'DrizzleQueryError',
      cause: Object.assign(new Error('value out of range for type integer'), { code: '22003' }),
    })
    expect(analysisFailureReason(wrapped)).toBe('sqlstate-22003')
    const constraint = Object.assign(new Error('SENTINEL'), { code: '23503', constraint_name: 'fk_example' })
    expect(analysisFailureReason(constraint)).toBe('sqlstate-23503:fk_example')
    expect(analysisFailureReason(new TypeError('SENTINEL'))).toBe('TypeError')
    expect(analysisFailureReason('SENTINEL')).toBe('string')
  })
})

describe('operations analyst retries', () => {
  const t0 = Date.parse('2026-09-01T12:00:00.000Z')
  const at = (ms: number) => new Date(t0 + ms)
  const queryError = () =>
    Object.assign(new Error('Failed query: params: SENTINEL'), {
      cause: Object.assign(new Error('value out of range for type integer'), { code: '22003' }),
    })

  test('backs off a failing execution, then records it as abandoned', async () => {
    const analyze = mock(async (): Promise<'analyzed'> => {
      throw queryError()
    })
    const abandon = mock(async (_executionId: string, _reason: string) => true)
    const messages: string[] = []
    const sweep = (ms: number) =>
      runOperationsAnalysisSweepOnce({
        now: at(ms),
        loadPending: async () => ['e-bad'],
        analyze,
        abandon,
        logFailure: (message) => messages.push(message),
      })

    // One sweep every 30 seconds for 15 minutes. The attempts land at 0, 1, 3,
    // 7 and 15 minutes; before the backoff all 31 sweeps re-analysed it.
    const attemptTimes: number[] = []
    for (let ms = 0; ms <= 15 * 60_000; ms += 30_000) {
      const before = analyze.mock.calls.length
      await sweep(ms)
      if (analyze.mock.calls.length > before) attemptTimes.push(ms / 60_000)
      if (ms === 30_000) {
        // Waiting out a backoff still counts as pending: the floor must hold.
        expect(operationsAnalystScanFloor(at(ms)).getTime()).toBe(t0 + ms - OPERATIONS_ANALYST_BACKFILL_WINDOW_MS)
      }
    }

    expect(attemptTimes).toEqual([0, 1, 3, 7, 15])
    expect(analyze).toHaveBeenCalledTimes(OPERATIONS_ANALYST_MAX_ATTEMPTS)
    expect(abandon.mock.calls).toEqual([['e-bad', 'sqlstate-22003']])
    expect(messages).toHaveLength(OPERATIONS_ANALYST_MAX_ATTEMPTS)
    expect(messages[0]).toBe('analysis failed for execution e-bad (sqlstate-22003); attempt 1 of 5, retrying in 60s')
    expect(messages[4]).toBe('analysis failed for execution e-bad (sqlstate-22003); gave up after 5 attempts')
    expect(messages.join('\n')).not.toContain('SENTINEL')
    expect(operationsAnalysisRetryState('e-bad')).toBeUndefined()
  })

  test('keeps the execution pending when recording the give-up fails', async () => {
    let abandonCalls = 0
    const options = (ms: number) => ({
      now: at(ms),
      loadPending: async () => ['e-bad'],
      analyze: async (): Promise<'analyzed'> => {
        throw queryError()
      },
      abandon: async () => {
        abandonCalls++
        if (abandonCalls === 1) throw new Error('database unavailable')
        return true
      },
      logFailure: () => {},
    })
    for (let ms = 0; ms <= 15 * 60_000; ms += 30_000) await runOperationsAnalysisSweepOnce(options(ms))
    expect(abandonCalls).toBe(1)
    expect(operationsAnalysisRetryState('e-bad')?.attempts).toBe(OPERATIONS_ANALYST_MAX_ATTEMPTS)
    expect(operationsAnalystScanFloor(at(15 * 60_000)).getTime()).toBe(
      t0 + 15 * 60_000 - OPERATIONS_ANALYST_BACKFILL_WINDOW_MS
    )

    await runOperationsAnalysisSweepOnce(options(15 * 60_000 + 16 * 60_000))
    expect(abandonCalls).toBe(2)
    expect(operationsAnalysisRetryState('e-bad')).toBeUndefined()
  })

  test('executions waiting out a backoff do not starve newer pending work', async () => {
    const failing = Array.from({ length: OPERATIONS_ANALYST_BATCH_SIZE }, (_, index) => `bad-${index}`)
    const limits: number[] = []
    const analyzed: string[] = []
    const options = (ms: number) => ({
      now: at(ms),
      loadPending: async (limit: number) => {
        limits.push(limit)
        return [...failing, 'fresh'].slice(0, limit)
      },
      analyze: async (id: string): Promise<'analyzed'> => {
        analyzed.push(id)
        if (id.startsWith('bad-')) throw queryError()
        return 'analyzed'
      },
      logFailure: () => {},
    })

    await runOperationsAnalysisSweepOnce(options(0))
    expect(analyzed).not.toContain('fresh')
    analyzed.length = 0
    expect(await runOperationsAnalysisSweepOnce(options(30_000))).toBe(1)
    expect(analyzed).toEqual(['fresh'])
    expect(limits).toEqual([OPERATIONS_ANALYST_BATCH_SIZE, 2 * OPERATIONS_ANALYST_BATCH_SIZE])
  })

  test('a later success clears the retry state', async () => {
    let fail = true
    const options = (ms: number) => ({
      now: at(ms),
      loadPending: async () => ['e-flaky'],
      analyze: async (): Promise<'analyzed'> => {
        if (fail) throw queryError()
        return 'analyzed'
      },
      logFailure: () => {},
    })
    await runOperationsAnalysisSweepOnce(options(0))
    expect(operationsAnalysisRetryState('e-flaky')?.attempts).toBe(1)
    fail = false
    expect(await runOperationsAnalysisSweepOnce(options(60_000))).toBe(1)
    expect(operationsAnalysisRetryState('e-flaky')).toBeUndefined()
  })
})

describe('operations analyst scheduler', () => {
  test('bounds each batch and isolates one execution failure', async () => {
    const analyze = mock(async (id: string) => {
      if (id === 'e-3') throw new Error('transient')
      return 'analyzed' as const
    })
    const ids = Array.from({ length: 30 }, (_, i) => `e-${i}`)
    const count = await runOperationsAnalysisSweepOnce({ loadPending: async () => ids, analyze, logFailure: () => {} })
    expect(analyze).toHaveBeenCalledTimes(25)
    expect(analyze.mock.calls.map((call) => call[0])).toContain('e-24')
    expect(count).toBe(24)
  })
})

describe('operations analyst scan cursor', () => {
  // Before the cursor the 30-day anti-join ran on every 60s tick even with an
  // empty backlog. These tests pin both halves: the window narrows once a sweep
  // proves the backlog is drained, and it does NOT narrow while anything the
  // sweep enumerated is still unanalysed.
  test('stops re-scanning the whole retention window once a sweep drains the backlog', async () => {
    const [squad] = await db
      .insert(squads)
      .values({ name: `ops-cursor-${crypto.randomUUID()}`, purpose: 'test' })
      .returning()
    squadId = squad.id
    const [agent] = await db.insert(agents).values({ squadId: squad.id, agentTypeId: 'engineer' }).returning()
    const [oldPending] = await db
      .insert(executions)
      .values({
        agentId: agent.id,
        status: 'completed' as const,
        startedAt: new Date(Date.now() - 5 * 24 * 60 * 60_000),
        endedAt: new Date(),
      })
      .returning()

    expect(await loadPendingOperationsAnalyses()).toContain(oldPending.id)

    await runOperationsAnalysisSweepOnce({ loadPending: async () => [], analyze: async () => 'analyzed' })

    // Same row, still unanalysed — it is now simply outside the scan window.
    expect(await loadPendingOperationsAnalyses()).not.toContain(oldPending.id)
  })

  test('holds the window open while a backlog remains or an analysis fails', async () => {
    const now = new Date('2026-09-01T12:00:00.000Z')
    const retentionFloor = now.getTime() - OPERATIONS_ANALYST_BACKFILL_WINDOW_MS
    const full = Array.from({ length: OPERATIONS_ANALYST_BATCH_SIZE }, (_, index) => `e-${index}`)

    await runOperationsAnalysisSweepOnce({
      now,
      loadPending: async () => full,
      analyze: async () => 'analyzed',
    })
    expect(operationsAnalystScanFloor(now).getTime()).toBe(retentionFloor)

    await runOperationsAnalysisSweepOnce({
      now,
      loadPending: async () => ['e-failing'],
      analyze: async () => {
        throw new Error('transient')
      },
      logFailure: () => {},
    })
    expect(operationsAnalystScanFloor(now).getTime()).toBe(retentionFloor)

    await runOperationsAnalysisSweepOnce({ now, loadPending: async () => ['e-ok'], analyze: async () => 'analyzed' })
    expect(operationsAnalystScanFloor(now).getTime()).toBe(now.getTime() - OPERATIONS_ANALYST_RESCAN_OVERLAP_MS)
  })
})
