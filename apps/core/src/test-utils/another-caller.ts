import { runAsAnotherCallerForTest } from '../db'

/**
 * Run `work` as a different request would: outside the transaction that is open around this line.
 *
 * Use it in a test hook that plays a rival (another request, process or worker) while the code under
 * test holds its transaction. The rival needs a connection of its own, so the check for pool use
 * inside a transaction does not apply to it. Never use it for work the open transaction itself needs.
 */
export function asAnotherCaller<T>(work: () => T): T {
  return runAsAnotherCallerForTest(work)
}
