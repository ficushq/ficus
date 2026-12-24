import { useState } from 'react'
import {
  readSavedPrices,
  writeSavedPrices,
  type CompareMode,
  type CompareTargetId,
  type SavedPrices,
} from './compareUi'

/** What the Compare models tab compares. Kept by the page, so switching tabs does not lose it. */
export function useCompareSelection() {
  const [mode, setMode] = useState<CompareMode>('all')
  /** Null until a target is added or removed: the defaults apply. */
  const [targets, setTargets] = useState<CompareTargetId[] | null>(null)
  const [swaps, setSwaps] = useState<Record<string, CompareTargetId>>({})
  /** 0 to 1; null follows the actual rate. */
  const [hitRate, setHitRate] = useState<number | null>(null)
  const [saved, setSaved] = useState(readSavedPrices)

  const store = (next: SavedPrices[]) => {
    setSaved(next)
    writeSavedPrices(next)
  }
  const swap = (key: string, target: CompareTargetId | null) =>
    setSwaps((current) => {
      const next = { ...current }
      if (target) next[key] = target
      else delete next[key]
      return next
    })
  return {
    mode,
    setMode,
    targets,
    setTargets,
    swaps,
    swap,
    hitRate,
    setHitRate,
    saved,
    savePrices: (entry: SavedPrices) =>
      store(
        saved.some((other) => other.id === entry.id)
          ? saved.map((other) => (other.id === entry.id ? entry : other))
          : [...saved, entry]
      ),
    /** Forgets typed-in prices: a catalog model goes back to the catalog's, anything else is gone. */
    removePrices: (id: CompareTargetId) => {
      store(saved.filter((entry) => entry.id !== id))
      if (id.startsWith('catalog:')) return
      setTargets((current) => current?.filter((target) => target !== id) ?? null)
      setSwaps((current) => Object.fromEntries(Object.entries(current).filter(([, target]) => target !== id)))
    },
  }
}
export type CompareSelection = ReturnType<typeof useCompareSelection>
