/**
 * Runs per-box work of a periodic loop so that one slow box holds up neither the
 * other boxes nor the rest of the loop.
 *
 * Each lane works on a few boxes at a time. A task that runs for longer than
 * `slowAfterMs` keeps running, but gives its place in the lane to the next box,
 * and {@link run} no longer waits for it. Its box is left out, in every lane,
 * until it settles, and goes last the next time.
 *
 * `maxRunning` is one limit for all lanes together, slow tasks included: every
 * task uses the process's four query connections and its SSH connections. One
 * place of it is only for the `stop` lane, so that slow setups cannot hold up
 * stops. Boxes that find no place wait for the loop's next pass. With an infinite `slowAfterMs`,
 * {@link run} waits for every task.
 */
export class BoxTaskPool {
  private readonly tasks = new Map<string, { lane: string; slow: boolean; done: Promise<void> }>()
  private readonly concurrency: number
  private readonly slowAfterMs: number
  private readonly maxRunning: number
  /** Boxes whose last task was slow. */
  private readonly wasSlow = new Set<string>()
  private stopped = false
  private changed = Promise.withResolvers<void>()

  constructor(options: { concurrency?: number; slowAfterMs?: number; maxRunning?: number } = {}) {
    this.concurrency = options.concurrency ?? 3
    this.slowAfterMs = options.slowAfterMs ?? 20_000
    this.maxRunning = options.maxRunning ?? 4
  }

  /** `task` handles its own errors: a rejection only ends that box's task. */
  async run<T>(
    lane: string,
    entries: readonly T[],
    sandboxIdOf: (entry: T) => string,
    task: (entry: T) => Promise<unknown>
  ): Promise<void> {
    const started: string[] = []
    const limit = lane === 'stop' ? this.maxRunning : Math.max(1, this.maxRunning - 1)
    const slowLast = [...entries].sort(
      (a, b) => Number(this.wasSlow.has(sandboxIdOf(a))) - Number(this.wasSlow.has(sandboxIdOf(b)))
    )
    for (const entry of slowLast) {
      const sandboxId = sandboxIdOf(entry)
      if (this.tasks.has(sandboxId)) continue
      // Wait for a place while a task of this lane may still free one soon.
      for (;;) {
        const active = this.active(lane)
        if (this.stopped || (active < this.concurrency && this.tasks.size < limit) || active === 0) break
        await this.changed.promise
      }
      if (this.stopped || this.tasks.size >= limit) break
      this.start(lane, sandboxId, () => task(entry))
      started.push(sandboxId)
    }
    while (!this.stopped && started.some((sandboxId) => this.tasks.get(sandboxId)?.slow === false))
      await this.changed.promise
  }

  /** Forget which boxes were slow, except for the ones that still exist. */
  keepOnly(sandboxIds: ReadonlySet<string>): void {
    for (const sandboxId of this.wasSlow) if (!sandboxIds.has(sandboxId)) this.wasSlow.delete(sandboxId)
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

  private active(lane: string): number {
    return [...this.tasks.values()].filter((entry) => entry.lane === lane && !entry.slow).length
  }

  private start(lane: string, sandboxId: string, task: () => Promise<unknown>): void {
    const entry = { lane, slow: false, done: Promise.resolve() }
    const becomeSlow = () => {
      entry.slow = true
      this.wasSlow.add(sandboxId)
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
        if (!entry.slow) this.wasSlow.delete(sandboxId)
        this.notify()
      })
  }

  private notify(): void {
    const { resolve } = this.changed
    this.changed = Promise.withResolvers<void>()
    resolve()
  }
}
