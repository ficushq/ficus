import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'fs'
import { join, resolve } from 'path'

/**
 * The box user controls every name below its home, so root must not act there by
 * path. This scans the machine scripts and everything Core runs on machines, and
 * fails on a new command that names such a path, unless the line itself hands
 * the work to the box user.
 *
 * Use instead: `box_home` or `run_as_box` in box-provision.sh, `boxUserShell`
 * (box-paths.ts) for a command Core sends. A line that is safe for another
 * reason goes on the list below, with that reason. A bare `[ -d … ]` is not
 * reported: it learns whether something is there, and touches nothing.
 */
const repoRoot = resolve(import.meta.dir, '../../../../..')
const SERVICES = 'apps/core/src/services'
const PROVISION = 'scripts/machine/box-provision.sh'
const BOOTSTRAP = 'scripts/machine/bootstrap.sh'

const COMMENT = /^\s*(?:#|\/\/|\/?\*)/
const COMMAND =
  /(?:^|[\s;&|(`'"{!])(?:install|chown|chmod|chgrp|setfacl|rm|rmdir|mv|cp|ln|mkdir|touch|tee|truncate|mktemp|tar|rsync|cat|head|tail|sed|awk|grep|find|du|dd|stat|realpath|readlink|sha256sum|cd|source)\s/
const REDIRECT = /(?<![<&\d])>{1,2}\s*["']?\$/
/** A box home, or a variable these files use for a directory or file below one. */
const HOME_PATH =
  /\$\{?(?:home|HOME_DIR|staging|stagingHome|base|dot|registry|directory)\b|\$\{q\}|\$\{(?:shellQuote|quote|q)\([^)]*[hH]ome|\/home\/(?:\$|box_|\*)|\buser_(?:home|unit_path|socket_path|proxy_path)\b/
const AS_BOX_USER = /\b(?:box_home|run_as_box|asbox|boxUserShell)\b/

function namesHomePathAsRoot(line: string): boolean {
  if (COMMENT.test(line) || AS_BOX_USER.test(line)) return false
  return HOME_PATH.test(line) && (COMMAND.test(line) || REDIRECT.test(line))
}

const ALLOWED: Array<{ why: string; file: string; lines: string[] }> = [
  {
    why: 'counts and stats a state directory without following a link; no name or content leaves the machine',
    file: `${SERVICES}/machines/box-manager.ts`,
    lines: [
      '`"$(sudo find ${q}/"$d" -mindepth 1 -maxdepth 1 | wc -l | tr -d \' \')"; ` +',
      '`"$(sudo stat -c \'%U:%a\' ${q}/"$d")" ` +',
    ],
  },
  {
    why: 'tar reads below the root-owned /home and opens every member without following links',
    file: `${SERVICES}/machines/box-manager.ts`,
    lines: [
      '`else sudo tar -c ${flag} -f - -C ${q} --files-from /dev/null; fi`',
      '`else sudo tar czf - -C ${q} --files-from /dev/null; fi | base64 -w0`',
      '`else sudo tar czf - -C ${q} --files-from /dev/null; fi | base64 -w0`',
      '`if [ -n "$m" ]; then sudo tar -c ${flag} -f - -C ${q} $m; ` +',
      '`if [ -n "$m" ]; then sudo tar czf - -C ${q} $m; ` +',
      '`if sudo test -d ${q}/${d}; then sudo tar czf - -C ${q} ${d}; ` +',
    ],
  },
  {
    why: 'the program runs as the box user (boxUserShell, asbox)',
    file: `${SERVICES}/machines/box-reprovision-runtime.ts`,
    lines: [
      '[ ! -L "$home" ] && [ "$(realpath -e "$home")" = "$home" ]',
      '[ "$(realpath -e "$file")" = "$home/.ficus/server.env" ]',
      '[ "$(stat -c "%u:%a" "$1/.ficus/server.env")" = "$2:600" ]\' verify "$home" "$uid"',
      'if grep -q "^Alias=" "$1"; then exit 3; fi\' verify "$base/$name" "$owner"',
    ],
  },
  {
    why: "learns whether the box's own command registry is empty, and prints no name",
    file: `${SERVICES}/machines/bun-runtime-adoption.ts`,
    lines: [
      'record=$(find "$directory" -maxdepth 1 -name \'*.json\' -print -quit) || return 1',
      'record=$(find "$directory" -mindepth 1 -maxdepth 1 -print -quit) || return 1',
    ],
  },
  {
    why: 'the program runs as the box user (boxUserShell)',
    file: `${SERVICES}/machines/migration-exposure-cleanup.ts`,
    lines: [
      'if [ ! -e "$dot" ]; then install -d -m 0755 -- "$dot"; fi',
      'mv -T -- "$temporary" "$dot/.env"',
      'rm -f -- "$home/.private/.ficus/agent-secrets.env"',
      'temporary="$(mktemp "$dot/.env.migrate-XXXXXX")"',
    ],
  },
  {
    why: 'enters the root, confirms where it is, and then uses one name at a time without following links',
    file: `${SERVICES}/machines/migration-scanner.ts`,
    lines: [
      'case "$home" in "$homes"/*) home="$(cd -P -- "$homes" && /bin/pwd -P)\\${home#"$homes"}" ;; esac',
      'cd -P -- "$base"',
      'find . -mindepth 1 -xdev -execdir bash -c "$entries" scan-entries "$root" "$base" "$user" {} +',
    ],
  },
  {
    why: 'an error message, not a path',
    file: `${SERVICES}/machines/tunnel-manager.ts`,
    lines: ['return new Error(tail ? `${base}\\nssh master log tail:\\n${tail}` : base)'],
  },
  {
    why: 'enters the root-owned /home, not the home',
    file: PROVISION,
    lines: ['home="$(cd -P -- "${home%/*}" && /bin/pwd -P)/${home##*/}" || return 1'],
  },
  {
    why: 'the home itself, an entry of the root-owned /home (claim_box_home)',
    file: PROVISION,
    lines: [
      '"${SUDO[@]}" chmod 700 "${home}"',
      '"${SUDO[@]}" chown "${UNIX_USER}:${UNIX_USER}" "${home}" || return 1',
      'owner="$(stat -c %u -- "${home}")" || return 1',
    ],
  },
  {
    why: 'publish_nix_cache: a staging directory below the root-owned cache',
    file: PROVISION,
    lines: [
      'LC_ALL=C comm -23 "${staging}/source" "${staging}/shared" >"${staging}/new"',
      'git --git-dir="${shared}" cat-file --batch-all-objects --batch-check=\'%(objectname)\' | LC_ALL=C sort -u >"${staging}/shared"',
      'pack="$(awk \'{print $2}\' "${staging}/result")"',
      'trap \'rm -rf "${staging}"\' EXIT',
      '| git --git-dir="${shared}" index-pack --stdin --strict >"${staging}/result"',
    ],
  },
  {
    why: 'a message, not a path',
    file: PROVISION,
    lines: [
      'echo "box-provision.sh: archived ${home} -> ${archive}" >&2',
      'echo "box-provision.sh: restored ${RESTORE_TAR} -> ${home} (${members[*]-})" >&2',
    ],
  },
  {
    why: "removal's archive, after every process of the box has ended; tar opens members without following links",
    file: PROVISION,
    lines: ['if ! "${SUDO[@]}" tar czf "${archive}" -C "${parent}" "${base}"; then'],
  },
  {
    why: 'prepare_nix_cache runs as the box user',
    file: PROVISION,
    lines: ['stale="$(mktemp -d "${parent}/.${base}.reset.XXXXXX")"'],
  },
]

function sources(): Array<{ file: string; text: string }> {
  const files = [PROVISION, BOOTSTRAP]
  for (const dir of ['machines', 'storage', 'integrations/ghcr']) {
    for (const name of readdirSync(join(repoRoot, SERVICES, dir), { recursive: true }) as string[]) {
      if (name.endsWith('.ts') && !/\.test\.ts$|fixture|test-helper/.test(name))
        files.push(`${SERVICES}/${dir}/${name}`)
    }
  }
  return files.map((file) => {
    const text = readFileSync(join(repoRoot, file), 'utf8')
    if (file !== PROVISION) return { file, text }
    // The program box_home runs is the box user's.
    const program = text.match(/^BOX_HOME_PROGRAM='[\s\S]*?^esac'$/m)
    if (!program) throw new Error('BOX_HOME_PROGRAM not found')
    return { file, text: text.replace(program[0], '') }
  })
}

describe('root does not act by path below a box home', () => {
  it('finds no use that is not listed with a reason', () => {
    const found = sources().flatMap(({ file, text }) =>
      text
        .split('\n')
        .filter(namesHomePathAsRoot)
        .map((line) => `${file}: ${line.trim()}`)
    )
    const allowed = ALLOWED.flatMap(({ file, lines }) => lines.map((line) => `${file}: ${line}`))
    // Equality both ways: a listed line that is gone has to leave the list.
    expect(found.sort()).toEqual(allowed.sort())
  })

  it('recognizes the shapes it is there to stop, and leaves safe ones alone', () => {
    for (const line of [
      '"${SUDO[@]}" install -o "${UNIX_USER}" -m 0644 /dev/stdin "${home}/.ficus/host.env"',
      '"${SUDO[@]}" chown -R "${UNIX_USER}" "${home}/${m}"',
      '"${SUDO[@]}" rm -f "$(user_unit_path "${home}")"',
      'printf x >"${home}/.ficus/x"',
      'const cmd = `sudo install -m 0600 /dev/stdin ${shellQuote(`${boxHome(user)}/x`)}`',
      '`sudo cat ${home}/.ficus/server.env`',
      '`sudo rm -rf -- ${stagingHome}`',
      'chown "$user:$user" "$dot/.env"',
    ])
      expect({ line, flagged: namesHomePathAsRoot(line) }).toEqual({ line, flagged: true })
    for (const line of [
      '# never chown "${home}/x" as root',
      'printf x | box_home write .ficus/x 0600',
      'run_as_box tar -x -C "${staging}"',
      '"${SUDO[@]}" install -m 0644 /dev/stdin "${SYSTEMD_SYSTEM_DIR}/x"',
      'const devbox = `${home}/.ficus/devbox`',
    ])
      expect({ line, flagged: namesHomePathAsRoot(line) }).toEqual({ line, flagged: false })
  })

  it('no unit read by PID1 names a file in a home', () => {
    const { stdout, exitCode } = Bun.spawnSync([
      'bash',
      join(repoRoot, PROVISION),
      ...['--unix-user', 'box_0123456789ab', '--port', '50100', '--unit-mode', 'system', '--print-units'],
    ])
    expect(exitCode).toBe(0)
    const named = stdout
      .toString()
      .split('\n')
      .filter((line) => line.includes('/home/'))
    // PID1 changes to it only after it has become the box user.
    expect(named).toEqual(['WorkingDirectory=/home/box_0123456789ab'])
  })
})
