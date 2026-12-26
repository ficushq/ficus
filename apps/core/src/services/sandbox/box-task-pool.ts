/**
 * Runs per-box work of a periodic loop so that one slow box holds up neither the
 * other boxes nor the rest of the loop.
 *
 * Each lane works on a few boxes at a time. A task that runs for longer than
 * `slowAfterMs` keeps running, but gives its place in the lane to the next box,
 * and {@link run} no longer waits for it. Its box is left out, in every lane,
 * until it settles. At most `maxRunning` tasks of a lane run at once; entries
 * beyond that wait for the loop's next pass. With an infinite `slowAfterMs`,
 * {@link run} waits for every task.
 */
export class BoxTaskPool {
  private readonly tasks = new Map<string, { lane: string; slow: boolean; done: Promise<void> }>()
  private readonly concurrency: number
  private readonly slowAfterMs: number
  private readonly maxRunning: number
  private stopped = false
  private changed = Promise.withResolvers<void>()

  constructor(options: { concurrency?: number; slowAfterMs?: number; maxRunning?: number } = {}) {
    this.concurrency = options.concurrency ?? 3
    this.slowAfterMs = options.slowAfterMs ?? 20_000
    this.maxRunning = options.maxRunning ?? 16
  }

  /** `task` handles its own errors: a rejection only ends that box's task. */
  async run<T>(
    lane: string,
    entries: readonly T[],
    sandboxIdOf: (entry: T) => string,
    task: (entry: T) => Promise<unknown>
  ): Promise<void> {
    const started: string[] = []
    for (const entry of entries) {
      const sandboxId = sandboxIdOf(entry)
      while (!this.stopped && this.count(lane, true) >= this.concurrency) await this.changed.promise
      if (this.stopped || this.count(lane) >= this.maxRunning) break
      if (this.tasks.has(sandboxId)) continue
      this.start(lane, sandboxId, () => task(entry))
      started.push(sandboxId)
    }
    while (!this.stopped && started.some((sandboxId) => this.tasks.get(sandboxId)?.slow === false))
      await this.changed.promise
  }

  /** Start nothing more, and give what is running `graceMs` to finish. */
  async stop(graceMs = 20_000): Promise<void> {
    this.stopped = true
    this.notify()
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      Promise.all([...this.tasks.values()].map((entry) => entry.done)),
      new Promise<void>((resolve) => (timer = setTimeout(resolve, graceMs))),
    ])
    clearTimeout(timer)
  }

  private count(lane: string, waitedFor = false): number {
    let n = 0
    for (const entry of this.tasks.values()) if (entry.lane === lane && !(waitedFor && entry.slow)) n++
    return n
  }

  private start(lane: string, sandboxId: string, task: () => Promise<unknown>): void {
    const entry = { lane, slow: false, done: Promise.resolve() }
    const becomeSlow = () => {
      entry.slow = true
      this.notify()
    }
    const timer = Number.isFinite(this.slowAfterMs) ? setTimeout(becomeSlow, this.slowAfterMs) : undefined
    this.tasks.set(sandboxId, entry)
    entry.done = (async () => task())()
      .then(
        () => {},
        () => {}
      )
      .then(() => {
        clearTimeout(timer)
        this.tasks.delete(sandboxId)
        this.notify()
      })
  }

  private notify(): void {
    const { resolve } = this.changed
    this.changed = Promise.withResolvers<void>()
    resolve()
  }
}
