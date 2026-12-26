import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'fs'
import { join, resolve } from 'path'

/**
 * Privileged code never keeps its files in a directory every user on the host
 * can write to. This scans what Core runs on machines and what runs as root on
 * a host, and fails on any new use of such a directory: a literal path, the
 * platform temp directory, or `mktemp` without an explicit location.
 *
 * Use instead: buildScratchFileCommand (provision-scratch.ts) for a file Core
 * sends to a machine, ensure_scratch_dir in bootstrap.sh, toolkit_mktemp in the
 * setup toolkit, or a sibling of the file being replaced.
 */
const repoRoot = resolve(import.meta.dir, '../../../../..')

const SCANNED: Array<{ dir: string; include: RegExp; exclude: RegExp }> = [
  // CI-only fixtures and capture helpers never reach a machine.
  {
    dir: 'scripts/machine',
    include: /\.(sh|js|service|apparmor)$/,
    exclude: /\.test\.sh$|\.integration\.sh$|box-provision-ci-/,
  },
  { dir: 'scripts/setup', include: /\.(sh|tmpl)$/, exclude: /\.test\.sh$|-e2e\.sh$/ },
  { dir: 'scripts/bigbrain', include: /\.ts$/, exclude: /\.test\.ts$|fixtures\.ts$|linux-acceptance\.ts$/ },
  {
    dir: 'apps/core/src/services/machines',
    include: /\.ts$/,
    exclude: /\.test\.ts$|test-fixtures\/|test-host-key-pin\.ts$/,
  },
  { dir: 'apps/cli/src/local-server', include: /\.ts$/, exclude: /\.test\.ts$/ },
  { dir: 'apps/core/src/services/sandbox/vm', include: /\.ts$/, exclude: /\.test\.ts$/ },
]

const SHARED = '(?:private/)?(?:tmp|var/tmp|dev/shm|run/lock|var/lock|var/crash)'
// A path that starts at the filesystem root, or at the scripts' test root.
// `${dir}/tmp` and `/proc/1/root/tmp` name something else.
const LITERAL_PATH = new RegExp(`(?:(?<![\\w.}/])|\\{FICUS_HOST_ROOT(?::-)?\\})/${SHARED}(?![\\w-])`)
const PLATFORM_TEMP = /\btmpdir\s*\(|\bTMPDIR\b/
const COMMENT = /^\s*(?:#|\/\/|\/?\*)/

function mktempWithoutLocation(line: string): boolean {
  for (const match of line.matchAll(/(?<![\w-])mktemp\b([^)|;&]*)/g)) {
    const args = match[1].trim().split(/\s+/).filter(Boolean)
    if (args.includes('-t')) return true
    const located = args.some((arg) => /^["']?(?:\/|\$(?!@))/.test(arg))
    if (!located) return true
  }
  return false
}

function usesSharedDirectory(line: string): boolean {
  if (COMMENT.test(line)) return false
  return LITERAL_PATH.test(line) || PLATFORM_TEMP.test(line) || mktempWithoutLocation(line)
}

const MACHINES = 'apps/core/src/services/machines'
const PROVISION = 'scripts/machine/box-provision.sh'
const BIGBRAIN_UNITS = 'scripts/setup/systemd'
/** Exact lines, grouped by why each one is safe. */
const ALLOWED: Array<{ why: string; file: string; lines: string[] }> = [
  {
    why: 'log text only',
    file: `${MACHINES}/box-manager.ts`,
    lines: [
      `? "goes back to the machine's shared /tmp when its user manager restarts "`,
      `: "still uses the machine's shared /tmp "`,
      'log.warn(`box ${sandboxId}: failed to record its /tmp state (${tmpIsolation.state}):`, error)',
    ],
  },
  {
    why: 'log text only',
    file: PROVISION,
    lines: [
      `reload_system_manager 'removing the private /tmp settings'`,
      `reload_system_manager 'removing the private /tmp settings' || return $?`,
      `reload_system_manager 'restoring the previous /tmp settings'`,
      `echo "box-provision.sh: restarting \${UNIX_USER}'s user manager to give it a private /tmp" >&2`,
      'echo "box-provision.sh: NOTE could not close every old file of ${UNIX_USER} in the shared /tmp" >&2',
    ],
  },
  {
    why: "mounts the box's own directories over the shared ones, or compares the mounts",
    file: PROVISION,
    lines: [
      '"BindPaths=${dir}/tmp:/tmp" \\',
      '"BindPaths=${dir}/var-tmp:/var/tmp" \\',
      "'TemporaryFileSystem=/dev/shm:mode=1777,nosuid,nodev,size=50%' \\",
      "'TemporaryFileSystem=/run/lock:mode=1777,nosuid,nodev,noexec,size=5M' \\",
      'for dir in /dev/shm /run/lock; do',
    ],
  },
  {
    why: "close_shared_tmp_entries closes a box's old files as that box user, never as root",
    file: PROVISION,
    lines: ['for dir in /tmp /var/tmp /dev/shm /run/lock; do'],
  },
  {
    why: 'removes what older Cores left there, without following links; reads and runs nothing',
    file: 'scripts/machine/bootstrap.sh',
    lines: ['local tmp="${FICUS_HOST_ROOT}/tmp"'],
  },
  {
    why: 'an empty private tmpfs for the unit',
    file: `${BIGBRAIN_UNITS}/ficus-bigbrain-gateway.service.tmpl`,
    lines: [
      'TemporaryFileSystem=/tmp:rw,nosuid,nodev,noexec,size=16M,mode=1777',
      'TemporaryFileSystem=/var/tmp:rw,nosuid,nodev,noexec,size=16M,mode=1777',
    ],
  },
  {
    why: 'an empty private tmpfs for the unit',
    file: `${BIGBRAIN_UNITS}/ficus-bigbrain@.service.tmpl`,
    lines: [
      'TemporaryFileSystem=/tmp:rw,nosuid,nodev,noexec,size=16M,mode=1777',
      'TemporaryFileSystem=/var/tmp:rw,nosuid,nodev,noexec,size=16M,mode=1777',
    ],
  },
  {
    why: 'an empty private tmpfs for the transient unit',
    file: `${BIGBRAIN_UNITS}/ficus-bigbrainctl.tmpl`,
    lines: [
      `--property='TemporaryFileSystem=/tmp:rw,nosuid,nodev,noexec,size=16M,mode=1777 /var/tmp:rw,nosuid,nodev,noexec,size=16M,mode=1777' \\`,
    ],
  },
  {
    why: 'checks the mode of the directories, uses nothing in them',
    file: 'scripts/bigbrain/preflight.ts',
    lines: [`for (const path of ['/tmp', '/var/tmp']) {`],
  },
  {
    why: 'toolkit_mktemp for provision.sh and seed.sh run by an ordinary user; the entrypoint check below covers the rest',
    file: 'scripts/setup/lib.sh',
    lines: ['mktemp "$@"'],
  },
  {
    why: 'a new 0700 directory of the user who then installs the checked file from it with sudo',
    file: 'apps/cli/src/local-server/sysbox.ts',
    lines: [`const dir = await mkdtemp(join(tmpdir(), 'ficus-sysbox-'))`],
  },
  // On Core's own host, not on a machine: a new 0700 directory with a random name.
  {
    why: 'build output on the Core host',
    file: `${MACHINES}/cli-bundle.ts`,
    lines: [`const outdir = await mkdtemp(join(tmpdir(), 'ficus-cli-bundle-'))`],
  },
  {
    why: 'build output on the Core host',
    file: `${MACHINES}/server-bundle.ts`,
    lines: [`const outdir = await mkdtemp(join(tmpdir(), 'ficus-server-bundle-'))`],
  },
  {
    why: 'key generation on the Core host',
    file: `${MACHINES}/keys.ts`,
    lines: [`const dir = await mkdtemp(join(tmpdir(), 'ficus-machine-keygen-'))`],
  },
  {
    why: 'SSH identity on the Core host',
    file: `${MACHINES}/providers/exe-api.ts`,
    lines: [`const dir = await mkdtemp(join(tmpdir(), 'exe-lobby-'))`],
  },
]

function findings(): Array<{ file: string; line: string }> {
  const found: Array<{ file: string; line: string }> = []
  for (const { dir, include, exclude } of SCANNED) {
    for (const name of readdirSync(join(repoRoot, dir), { recursive: true }) as string[]) {
      if (!include.test(name) || exclude.test(name)) continue
      const file = `${dir}/${name}`
      for (const line of readFileSync(join(repoRoot, file), 'utf8').split('\n')) {
        if (usesSharedDirectory(line)) found.push({ file, line: line.trim() })
      }
    }
  }
  return found
}

describe('privileged paths stay out of world-writable directories', () => {
  it('finds no use that is not listed with a reason', () => {
    const allowed = ALLOWED.flatMap(({ file, lines }) => lines.map((line) => `${file}: ${line}`))
    // Equality both ways: a listed line that is gone has to leave the list.
    expect(
      findings()
        .map(({ file, line }) => `${file}: ${line}`)
        .sort()
    ).toEqual(allowed.sort())
  })
  it('recognizes the shapes it is there to stop, and leaves safe ones alone', () => {
    for (const line of [
      `const REMOTE_PATH = '/tmp/x.sh'`,
      'const path = `/var/tmp/x-${id}`',
      'log="${FICUS_HOST_ROOT}/tmp/x"',
      'exec 9>/run/lock/x.lock',
      'dir="${TMPDIR:-/tmp}/x"',
      'tmp="$(mktemp -d)"',
      'tmp=$(mktemp)',
      'tmp=$(mktemp || true)',
      'tmp=$(mktemp -d -t x.XXXXXX)',
      'tmp=$(mktemp x.XXXXXX)',
      `const dir = await mkdtemp(join(tmpdir(), 'x-'))`,
    ])
      expect({ line, flagged: usesSharedDirectory(line) }).toEqual({ line, flagged: true })
    for (const line of [
      '# never /tmp',
      ' * not /tmp either',
      'tmp=$(toolkit_mktemp -d)',
      'stage=$(mktemp -d "$root/.stage.XXXXXXXX")',
      'out="${dir}/tmp"',
      'seen="$(file_id "${FICUS_HOST_ROOT}/proc/$1/root/tmp")"',
      'path=/run/locked',
    ])
      expect({ line, flagged: usesSharedDirectory(line) }).toEqual({ line, flagged: false })
  })

  it('reads the files that matter', () => {
    const names = SCANNED.flatMap(({ dir, include, exclude }) =>
      (readdirSync(join(repoRoot, dir), { recursive: true }) as string[])
        .filter((name) => include.test(name) && !exclude.test(name))
        .map((name) => `${dir}/${name}`)
    )
    for (const file of [
      'scripts/machine/bootstrap.sh',
      PROVISION,
      'scripts/setup/lib.sh',
      'scripts/setup/upgrade-host.sh',
      'scripts/setup/ficus-backup.sh.tmpl',
      `${MACHINES}/bootstrap.ts`,
      `${MACHINES}/box-manager.ts`,
    ])
      expect(names).toContain(file)
  })
})

/**
 * toolkit_mktemp only stays out of the shared temp directory, and only cleans up
 * after a failed step, when the entrypoint gave its run a private directory. So
 * every script that changes the host as root and can reach toolkit_mktemp has to
 * create that directory and remove it on exit.
 */
describe('setup entrypoints give their run a private directory', () => {
  const setup = join(repoRoot, 'scripts/setup')
  const code = (text: string) =>
    text
      .split('\n')
      .filter((line) => !COMMENT.test(line))
      .join('\n')
  const lib = code(readFileSync(join(setup, 'lib.sh'), 'utf8'))
  const functions = new Map(
    [...lib.matchAll(/^([a-zA-Z_]\w*)\(\) (?:\{|\()[^\n]*\n([\s\S]*?)^[})]/gm)].map((m) => [m[1], m[2]] as const)
  )

  /** Every lib.sh function the text names, directly or through another one. */
  function reached(text: string): Set<string> {
    const seen = new Set<string>()
    const queue = [text]
    for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
      for (const [word] of next.matchAll(/[a-zA-Z_]\w*/g)) {
        const body = functions.get(word)
        if (body === undefined || seen.has(word)) continue
        seen.add(word)
        queue.push(body)
      }
    }
    return seen
  }

  function problem(text: string): string | null {
    const script = code(text)
    const names = reached(script)
    if (!names.has('as_root') || !names.has('toolkit_mktemp')) return null
    if (!/^\s*(?:toolkit_scratch_init|require_root_capability)$/m.test(script)) return 'creates no private directory'
    if (!/^\s*(?:trap toolkit_scratch_cleanup EXIT|host_migrate_install_traps)$/m.test(script))
      return 'does not remove it'
    return null
  }

  /** They change nothing on this host but a missing yq (ensure_yq), which needs no temporary file. */
  const NOT_PRIVILEGED = ['provision.sh', 'seed.sh']

  const entrypoints = readdirSync(setup).filter(
    (name) => name.endsWith('.sh') && !/^lib\.sh$|\.test\.sh$|-e2e\.sh$/.test(name)
  )

  it('in every script that can stage a file and change the host', () => {
    const found = entrypoints.flatMap((name) => {
      const why = problem(readFileSync(join(setup, name), 'utf8'))
      return why && !NOT_PRIVILEGED.includes(name) ? [`${name}: ${why}`] : []
    })
    expect(found).toEqual([])
  })

  it('sees through lib.sh to what each script does', () => {
    for (const name of ['require_root_capability', 'install_rendered', 'install_pooler', 'toolkit_mktemp'])
      expect(functions.has(name)).toBe(true)
    expect(reached('install_pooler x').has('toolkit_mktemp')).toBe(true)
    expect(problem('install_pooler x')).toBe('creates no private directory')
    expect(problem('toolkit_scratch_init\ninstall_pooler x')).toBe('does not remove it')
    expect(problem('trap toolkit_scratch_cleanup EXIT\nrequire_root_capability\ninstall_pooler x')).toBeNull()
    expect(problem('# install_pooler x\nlog_info hello')).toBeNull()
  })
})
