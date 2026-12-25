import type { Schedule } from '../lib/infra/deadline'

/** A clock the test owns: scheduled callbacks run only when `advance` passes their time, in order. */
export function manualSchedule() {
  let now = 0
  const pending = new Set<{ at: number; fn: () => void }>()
  const schedule: Schedule = (fn, ms) => {
    const entry = { at: now + ms, fn }
    pending.add(entry)
    return () => void pending.delete(entry)
  }
  /** Let every promise continuation that is already due run; no wall-clock time passes. */
  const settle = async () => {
    for (let turn = 0; turn < 5; turn++) await new Promise<void>((resolve) => setImmediate(resolve))
  }
  return {
    schedule,
    settle,
    get pending() {
      return pending.size
    },
    async advance(ms: number) {
      const until = now + ms
      await settle()
      for (;;) {
        const next = [...pending].filter((entry) => entry.at <= until).sort((a, b) => a.at - b.at)[0]
        if (!next) break
        now = next.at
        pending.delete(next)
        next.fn()
        await settle()
      }
      now = until
    },
  }
}
