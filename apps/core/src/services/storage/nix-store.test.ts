import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { NIX_STORE_STATUS_PATH, parseNixStoreStatus } from './nix-store'

const script = readFileSync(join(import.meta.dir, '../../../../../scripts/machine/nix-store-cleanup.sh'), 'utf8')
const status = {
  version: 1,
  mode: 'auto',
  result: 'cleaned',
  checkedAt: 1798329600,
  storeBytes: 46_000_000_000,
  storePaths: 17_756,
  unusedBytes: 9_000,
  unusedPaths: 3,
  readyBytes: 0,
  lastCleanupAt: 1798329500,
  lastCleanupBytes: 12_000,
  lastCleanupPaths: 4,
  archives: 520,
  archiveBytes: 5_600,
  archivesRemoved: 2,
  incompleteCount: 1,
  incomplete: ['box_aaaaaaaaaaaa: its files could not be read in time'],
  mentionsComplete: true,
  largest: [{ name: 'gcc', bytes: 300, paths: 2, mentionedIn: ['box/box_aaaaaaaaaaaa'] }],
}

describe('Nix store status', () => {
  test('reads a complete status', () => {
    expect(parseNixStoreStatus(JSON.stringify(status))).toEqual({
      mode: 'auto',
      result: 'cleaned',
      checkedAt: '2026-12-27T00:00:00.000Z',
      bytes: 46_000_000_000,
      paths: 17_756,
      unusedBytes: 9_000,
      unusedPaths: 3,
      readyBytes: 0,
      lastCleanup: { at: '2026-12-26T23:58:20.000Z', freedBytes: 12_000, paths: 4 },
      incomplete: ['box_aaaaaaaaaaaa: its files could not be read in time'],
      incompleteCount: 1,
      largestUnused: [{ name: 'gcc', bytes: 300, paths: 2, mentionedIn: ['box/box_aaaaaaaaaaaa'] }],
      mentionsComplete: true,
      boxArchives: { count: 520, bytes: 5_600 },
    })
  })

  test('sizes a run could not measure are null, never zero', () => {
    const parsed = parseNixStoreStatus(
      JSON.stringify({ ...status, result: 'failed', storeBytes: null, unusedBytes: -1, lastCleanupAt: null })
    )
    expect(parsed).toMatchObject({ result: 'failed', bytes: null, unusedBytes: null, lastCleanup: null })
  })

  test('anything else is no status', () => {
    for (const text of ['', 'null', '[]', '{', JSON.stringify(status).slice(0, 40)])
      expect(parseNixStoreStatus(text)).toBeNull()
    for (const change of [{ version: 2 }, { result: 'rm -rf' }, { checkedAt: 'now' }])
      expect(parseNixStoreStatus(JSON.stringify({ ...status, ...change }))).toBeNull()
  })

  test('the script writes this path, these fields and only known results', () => {
    expect(script).toContain('STATE_DIR="${FICUS_HOST_ROOT}/var/lib/ficus/nix-store-cleanup"')
    expect(script).toContain('STATUS_FILE="${STATE_DIR}/status.json"')
    expect(NIX_STORE_STATUS_PATH).toBe('/var/lib/ficus/nix-store-cleanup/status.json')
    const fields = /printf '\{("version".*)\}\\n'/.exec(script)![1]!
    expect([...fields.matchAll(/"(\w+)":/g)].map((match) => match[1]!)).toEqual(Object.keys(status))
    const results = new Set([...script.matchAll(/RESULT=([a-z-]+)/g)].map((match) => match[1]!))
    expect(results.size).toBeGreaterThan(5)
    for (const result of results) expect(parseNixStoreStatus(JSON.stringify({ ...status, result }))).not.toBeNull()
  })
})
