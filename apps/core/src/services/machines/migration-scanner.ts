import { createMigrationManifest } from './migration-manifest'
import type { MigrationManifestV1, MigrationRootInput, ManifestEntryV1 } from './migration-manifest'
import type { Machine } from './queries'
import type { SshRunner } from './ssh'

const BOX_USER = /^box_[0-9a-f]{12}$/
const HOME = /^\/home\/box_[0-9a-f]{12}(?:\/.ficus-migrate\/[0-9a-f-]{36})?$/

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`

/**
 * Records the entries of one directory. `find -execdir` runs it inside that
 * directory, which it entered without following links, so each entry is one
 * name in a directory that can no longer change meaning. Contents are opened
 * with O_NOFOLLOW (and O_NONBLOCK, so a pipe put there cannot hold the scan).
 */
const SCAN_ENTRIES_PROGRAM = `set -euo pipefail
root="$1"; base="$2"; user="$3"; shift 3
here="$(/bin/pwd -P; echo x)"; here="\${here%?x}"
case "$here" in
  "$base") prefix="" ;;
  "$base"/*) prefix="\${here#"$base/"}/" ;;
  *) echo "entry moved during the scan" >&2; exit 44 ;;
esac
for path in "$@"; do
  rel="$prefix\${path#./}"
  # Branch on links before any file/dir predicate so dangling links are never
  # dereferenced. GNU stat defaults to lstat unless -L is supplied.
  owner="$(stat -c %U -- "$path")"; [ "$owner" = "$user" ] || { echo "invalid owner" >&2; exit 41; }
  mode="$(stat -c %a -- "$path")"; path64="$(printf %s "$rel" | base64 -w0)"
  if [ -L "$path" ]; then
    printf "E\\t%s\\tsymlink\\t%s\\t%s\\t\\t\\t%s\\n" "$root" "$path64" "$mode" "$(readlink -- "$path" | base64 -w0)"
  elif [ -f "$path" ]; then
    links="$(stat -c %h -- "$path")"; [ "$links" = 1 ] || { echo "unsupported hardlink" >&2; exit 42; }
    size="$(stat -c %s -- "$path")"
    digest="$(dd if="$path" iflag=nofollow,nonblock bs=1M status=none | sha256sum | cut -d " " -f1)"
    printf "E\\t%s\\tfile\\t%s\\t%s\\t%s\\t%s\\t\\n" "$root" "$path64" "$mode" "$size" "$digest"
  elif [ -d "$path" ]; then
    printf "E\\t%s\\tdirectory\\t%s\\t%s\\t\\t\\t\\n" "$root" "$path64" "$mode"
  else echo "unsupported entry" >&2; exit 43; fi
done`

/**
 * Runs as root, unlike the other commands below a box home, because a box may
 * own files it cannot read itself (mode 0200, say) and a migration has to carry
 * them. So it never uses a longer path than one name: it enters each root,
 * confirms with the kernel where it is, and walks from there.
 */
const SCAN_PROGRAM = `set -euo pipefail
home="$1"; user="$2"; homes="$3"; entries="$4"
case "$home" in "$homes"/*) home="$(cd -P -- "$homes" && /bin/pwd -P)\${home#"$homes"}" ;; esac
for root in workspace .private; do
  base="$home/$root"
  if [ ! -e "$base" ]; then printf "R\\t%s\\tabsent\\t\\t\\n" "$root"; continue; fi
  [ -d "$base" ] && [ ! -L "$base" ] || { echo "unsupported root" >&2; exit 40; }
  cd -P -- "$base"
  [ "$(/bin/pwd -P)" = "$base" ] || { echo "unsupported root" >&2; exit 40; }
  [ "$(stat -c %U .)" = "$user" ] || { echo "invalid owner" >&2; exit 41; }
  printf "R\\t%s\\tpresent\\t%s\\tbox-user\\n" "$root" "$(stat -c %a .)"
  find . -mindepth 1 -xdev -execdir bash -c "$entries" scan-entries "$root" "$base" "$user" {} +
done`

export function buildMigrationScanCommand(home: string, unixUser: string): string {
  if (!BOX_USER.test(unixUser) || !HOME.test(home) || !home.startsWith(`/home/${unixUser}`))
    throw new Error('invalid box scan identity')
  return `sudo bash -c ${[SCAN_PROGRAM, '--', home, unixUser, '/home', SCAN_ENTRIES_PROGRAM].map(quote).join(' ')}`
}

export async function scanMigrationManifest(
  runner: SshRunner,
  machine: Machine,
  home: string,
  unixUser: string,
  identity: Omit<MigrationManifestV1, 'schema' | 'roots' | 'totals' | 'manifestSha256'>
): Promise<MigrationManifestV1> {
  const result = await runner.run(machine, buildMigrationScanCommand(home, unixUser), { timeoutMs: 30 * 60_000 })
  if (result.exitCode !== 0) throw new Error(`migration scan failed (exit ${result.exitCode}): ${result.stderr.trim()}`)
  return createMigrationManifest(identity, parseMigrationScanRecords(result.stdout))
}

export function parseMigrationScanRecords(stdout: string): MigrationRootInput[] {
  const roots = new Map<string, MigrationRootInput>()
  for (const line of stdout.split('\n')) {
    if (!line) continue
    const fields = line.split('\t')
    if (fields[0] === 'R') {
      const [, name, presence, mode, owner] = fields
      if (name !== 'workspace' && name !== '.private') throw new Error('unsupported migration root')
      if (roots.has(name)) throw new Error(`duplicate migration root ${name}`)
      if (presence === 'absent') roots.set(name, { name, presence, entries: [] })
      else if (presence === 'present') {
        if (owner !== 'box-user') throw new Error(`invalid root owner for ${name}`)
        roots.set(name, { name, presence, mode, owner, entries: [] })
      } else throw new Error('invalid root presence')
      continue
    }
    if (fields[0] === 'E') {
      const [, rootName, type, pathB64, mode, size, digest, targetB64] = fields
      const root = roots.get(rootName)
      if (!root || root.presence !== 'present') throw new Error('entry precedes present root')
      let entry: ManifestEntryV1
      if (type === 'file') entry = { pathB64, type, mode, size, contentSha256: digest }
      else if (type === 'directory') entry = { pathB64, type, mode }
      else if (type === 'symlink') entry = { pathB64, type, mode, targetB64 }
      else throw new Error(`unsupported migration entry type ${type}`)
      root.entries.push(entry)
      continue
    }
    throw new Error('invalid migration scan record')
  }
  const workspace = roots.get('workspace')
  const privateRoot = roots.get('.private')
  if (!workspace) throw new Error('workspace scan record missing')
  if (!privateRoot) throw new Error('.private scan record missing')
  return [workspace, privateRoot]
}
