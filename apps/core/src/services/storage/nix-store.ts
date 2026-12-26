import type { NixStoreStatus } from '@ficus/shared'

/** Written by scripts/machine/nix-store-cleanup.sh (write_status) after every run. */
export const NIX_STORE_STATUS_PATH = '/var/lib/ficus/nix-store-cleanup/status.json'

const RESULTS: readonly NixStoreStatus['result'][] = [
  'dry-run',
  'below-threshold',
  'too-little',
  'incomplete',
  'busy',
  'cleaned',
  'partial',
  'interrupted',
  'failed',
]

/** Null for a machine without the file (no cleanup has run yet) and for anything that is not a complete status. */
export function parseNixStoreStatus(text: string): NixStoreStatus | null {
  let raw: Record<string, unknown>
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  if (raw === null || typeof raw !== 'object' || raw.version !== 1) return null
  const number = (key: string) => {
    const value = raw[key]
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
  }
  const time = (key: string) => {
    const seconds = number(key)
    return seconds === null || seconds > 8_640_000_000_000 ? null : new Date(seconds * 1000).toISOString()
  }
  const result = RESULTS.find((value) => value === raw.result)
  const checkedAt = time('checkedAt')
  if (!result || !checkedAt) return null
  const lastCleanupAt = time('lastCleanupAt')
  return {
    result,
    checkedAt,
    bytes: number('storeBytes'),
    paths: number('storePaths'),
    unusedBytes: number('unusedBytes'),
    unusedPaths: number('unusedPaths'),
    readyBytes: number('readyBytes'),
    lastCleanup: lastCleanupAt && {
      at: lastCleanupAt,
      freedBytes: number('lastCleanupBytes') ?? 0,
      paths: number('lastCleanupPaths') ?? 0,
    },
    boxArchives: { count: number('archives') ?? 0, bytes: number('archiveBytes') ?? 0 },
  }
}
