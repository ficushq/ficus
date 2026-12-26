/**
 * Calls `onSilent` once nothing was heard for a while.
 *
 * It counts checks in a row that heard nothing instead of comparing clock
 * times: when Core itself was blocked or suspended, that is one missed check,
 * not proof that the other side was silent all along.
 */
export const SILENCE_CHECKS = 12

export class SilenceWatch {
  private timer: ReturnType<typeof setInterval> | undefined
  private missed = 0
  private limitMs = 0

  constructor(
    limitMs: number,
    private readonly onSilent: () => void
  ) {
    this.setLimit(limitMs)
  }

  heard(): void {
    this.missed = 0
  }

  /** Silence is reported after `limitMs`, and at most one check (a twelfth of it) later. */
  setLimit(limitMs: number): void {
    if (limitMs === this.limitMs) return
    this.stop()
    this.limitMs = limitMs
    this.missed = 0
    this.timer = setInterval(() => {
      // The first check can follow the last byte at once, so it does not count as a full one.
      if (++this.missed <= SILENCE_CHECKS) return
      this.stop()
      this.onSilent()
    }, limitMs / SILENCE_CHECKS)
  }

  stop(): void {
    clearInterval(this.timer)
    this.timer = undefined
  }
}
