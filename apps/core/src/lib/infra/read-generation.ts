/**
 * Keeps a read that started before an invalidation from becoming the cache.
 *
 * Clearing a cache does nothing about a query that is already running: it finishes afterwards and
 * would store its older rows as fresh. So every invalidation raises the generation, and a read
 * stores its rows only if the generation is still the one it started in. The caller that started
 * the read still gets its own rows; the next caller reads again.
 *
 *     const isCurrent = this.reads.start() // before the query
 *     const rows = await db.select()...
 *     if (isCurrent()) this.cache = rows
 */
export class ReadGeneration {
  private generation = 0

  /** Call whenever the cache is cleared, whichever process made the change. */
  invalidate(): void {
    this.generation++
  }

  /** Call before the query. The returned check says whether its rows may still be cached. */
  start(): () => boolean {
    const startedIn = this.generation
    return () => startedIn === this.generation
  }
}
