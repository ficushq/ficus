/** Run `fn` after `ms`; returns a cancel. Injectable so tests own the clock. */
export type Schedule = (fn: () => void, ms: number) => () => void

export const scheduleTimeout: Schedule = (fn, ms) => {
  const timer = setTimeout(fn, ms)
  return () => clearTimeout(timer)
}

export class DeadlineExceededError extends Error {
  readonly code = 'DEADLINE_EXCEEDED'
  constructor(what: string, ms: number) {
    super(`${what} did not finish within ${Math.round(ms / 1000)}s`)
    this.name = 'DeadlineExceededError'
  }
}

/**
 * `work`'s outcome, or a {@link DeadlineExceededError} once `ms` have passed. The work itself is not
 * stopped: use this for a step nobody may wait on forever, such as a query whose answer was lost.
 */
export async function withDeadline<T>(
  what: string,
  ms: number,
  work: () => Promise<T>,
  schedule: Schedule = scheduleTimeout
): Promise<T> {
  const expired = Promise.withResolvers<never>()
  const cancel = schedule(() => expired.reject(new DeadlineExceededError(what, ms)), ms)
  try {
    return await Promise.race([work(), expired.promise])
  } finally {
    cancel()
  }
}
