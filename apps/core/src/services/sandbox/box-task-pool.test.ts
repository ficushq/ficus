import { describe, expect, test } from 'bun:test'
import { BoxTaskPool } from './box-task-pool'

const id = (sandboxId: string) => sandboxId

describe('BoxTaskPool', () => {
  test('works on as many boxes at a time as the lane allows and waits for all of them', async () => {
    const pool = new BoxTaskPool({ concurrency: 2, slowAfterMs: Infinity })
    let running = 0
    let peak = 0
    const finished: string[] = []
    await pool.run('a', ['1', '2', '3', '4', '5'], id, async (box) => {
      peak = Math.max(peak, ++running)
      await Bun.sleep(2)
      running--
      finished.push(box)
      if (box === '2') throw new Error('only ends this task')
    })
    expect(peak).toBe(2)
    expect(finished.sort()).toEqual(['1', '2', '3', '4', '5'])
  })

  test('a slow box gives its place away and stays out of every lane until it settles', async () => {
    const pool = new BoxTaskPool({ concurrency: 1, slowAfterMs: 5 })
    const slow = Promise.withResolvers<void>()
    const seen: string[] = []
    const task = async (box: string) => {
      seen.push(box)
      if (box === 'slow') await slow.promise
    }
    await pool.run('a', ['slow', 'x'], id, task)
    await pool.run('b', ['slow', 'y'], id, task)
    expect(seen).toEqual(['slow', 'x', 'y'])
    slow.resolve()
    await Bun.sleep(0)
    await pool.run('b', ['slow'], id, task)
    expect(seen).toEqual(['slow', 'x', 'y', 'slow'])
  })

  test('all lanes share one limit, slow boxes included, and one place is kept for stops', async () => {
    const pool = new BoxTaskPool({ slowAfterMs: 1 })
    const release = Promise.withResolvers<void>()
    const seen: string[] = []
    const task = async (box: string) => {
      seen.push(box)
      await release.promise
    }
    await pool.run('setup', ['1', '2', '3', '4'], id, task)
    await pool.run('warm-squads', ['5'], id, task)
    expect(seen).toEqual(['1', '2', '3'])
    await pool.run('stop', ['6', '7'], id, task)
    expect(seen).toEqual(['1', '2', '3', '6'])
    release.resolve()
    await pool.stop()
  })

  test('boxes that were slow go last the next time, so that they cannot keep the others out', async () => {
    const pool = new BoxTaskPool({ slowAfterMs: 5 })
    const boxes = ['s1', 's2', 's3', 's4', 'ok']
    let release = Promise.withResolvers<void>()
    const seen: string[] = []
    const task = async (box: string) => {
      seen.push(box)
      if (box !== 'ok') await release.promise
    }
    await pool.run('stop', boxes, id, task)
    expect(seen).toEqual(['s1', 's2', 's3', 's4'])
    release.resolve()
    await Bun.sleep(1)
    release = Promise.withResolvers<void>()
    seen.length = 0
    await pool.run('stop', boxes, id, task)
    expect(seen[0]).toBe('ok')
    release.resolve()
    await Bun.sleep(1)
    // A box that is gone is forgotten; if it returns, it starts like any other.
    pool.keepOnly(new Set(['ok']))
    seen.length = 0
    await pool.run('stop', ['s1', 'ok'], id, async (box) => void seen.push(box))
    expect(seen).toEqual(['s1', 'ok'])
    await pool.stop()
  })

  test('stopping starts nothing more and waits a bounded time for what runs', async () => {
    const pool = new BoxTaskPool({ concurrency: 1, slowAfterMs: Infinity })
    const release = Promise.withResolvers<void>()
    const seen: string[] = []
    const run = pool.run('a', ['1', '2'], id, async (box) => {
      seen.push(box)
      await release.promise
    })
    await pool.stop(5)
    await run
    release.resolve()
    await pool.run('a', ['3'], id, async (box) => void seen.push(box))
    expect(seen).toEqual(['1'])
  })
})
