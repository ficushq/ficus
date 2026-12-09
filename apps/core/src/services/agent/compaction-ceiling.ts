import type { SettingsManager } from '@earendil-works/pi-coding-agent'

/**
 * Hard compaction ceiling for pi sessions. Pi auto-compacts when
 * `contextTokens > contextWindow - reserveTokens`; with pi's default reserve
 * (16,384) a 1M-token window would not compact until about 983,616 tokens.
 * Raising the reserve for large windows makes pi compact once context passes
 * the ceiling instead. Windows at or below `ceiling + baseReserve` (816,384
 * with the defaults) keep the base reserve and behave exactly as before. The
 * ceiling is the instance setting `COMPACTION_CEILING_TOKENS`
 * (see `compaction-ceiling-setting.ts`); this module stays free of the
 * settings store so it can be tested without a database.
 */

/** Effective reserve for a window: at least `baseReserve`, and enough to cap compaction at `ceiling`. */
export function ceilingReserveTokens(contextWindow: number, baseReserve: number, ceiling: number): number {
  return Math.max(baseReserve, contextWindow - ceiling)
}

type CompactionSettingsModel = Parameters<SettingsManager['getCompactionSettings']>[0]

const CEILING_INSTALLED = Symbol('ficus.compactionCeilingInstalled')

/**
 * Wrap a session's `getCompactionSettings(model)` so the returned
 * `reserveTokens` applies the compaction ceiling for the model's context
 * window, with `readCeiling` returning the current ceiling. Pi passes the
 * current model into every compaction path (threshold check, auto, manual,
 * projected context), so the ceiling follows model failover and temporary
 * model switches without any refresh. The ceiling is read on every call, so a setting change applies to running sessions at
 * their next compaction check. Calls without a model, or with a model that
 * carries no context window, are returned unchanged. Idempotent per settings
 * manager.
 *
 * The reserve is sized for the window of the model passed in. Pi's threshold
 * checks read settings with the session model (`this.model`) but compare
 * against the window of the model that produced the message; the two only
 * differ for pi virtual models, which Ficus does not use. Moving to virtual
 * models would need the reserve sized for the physical model's window.
 */
export function installCompactionCeiling(settingsManager: SettingsManager, readCeiling: () => number): void {
  const marked = settingsManager as SettingsManager & { [CEILING_INSTALLED]?: true }
  if (marked[CEILING_INSTALLED]) return
  const original = settingsManager.getCompactionSettings.bind(settingsManager)
  settingsManager.getCompactionSettings = (model?: CompactionSettingsModel) => {
    const settings = original(model)
    const contextWindow = (model as { contextWindow?: unknown } | undefined)?.contextWindow
    if (typeof contextWindow !== 'number' || !Number.isFinite(contextWindow) || contextWindow <= 0) return settings
    return { ...settings, reserveTokens: ceilingReserveTokens(contextWindow, settings.reserveTokens, readCeiling()) }
  }
  marked[CEILING_INSTALLED] = true
}
