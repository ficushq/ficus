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

  test('slow boxes never exceed the total of a lane, and do not count in another', async () => {
    const pool = new BoxTaskPool({ concurrency: 1, slowAfterMs: 1, maxRunning: 2 })
    const release = Promise.withResolvers<void>()
    const seen: string[] = []
    const task = async (box: string) => {
      seen.push(box)
      await release.promise
    }
    await pool.run('a', ['1', '2', '3'], id, task)
    expect(seen).toEqual(['1', '2'])
    await pool.run('b', ['4'], id, task)
    expect(seen).toEqual(['1', '2', '4'])
    release.resolve()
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
