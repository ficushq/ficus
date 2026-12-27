#!/usr/bin/env bash
# nix-store-cleanup.test.sh — nix-store-cleanup.sh against a synthetic host.
# Run: bash scripts/machine/nix-store-cleanup.test.sh
#
# Linux (GNU find, flock). Every path is below a temp root, and nix-store, id,
# df and ps are stand-ins, so it needs no root and never touches a real store.
# The stand-in nix-store follows Nix 2.24's rules for roots, references and
# derivations; nix-store-cleanup.integration.sh proves the same with real Nix.
set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd)
TARGET="${SCRIPT_DIR}/nix-store-cleanup.sh"
TEST_BASH="${TEST_BASH:-bash}"

PASS=0 FAIL=0
expect_eq() { # DESCRIPTION ACTUAL EXPECTED
  if [[ $2 == "$3" ]]; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    printf 'FAIL: %s — expected %q, got %q\n' "$1" "$3" "$2" >&2
  fi
}

TMP=$(mktemp -d)
trap 'rm -rf "${TMP}"' EXIT
mkdir "${TMP}/bin"

cat >"${TMP}/nix-store.py" <<'PY'
import os, re, sys, time
root = os.environ['FICUS_HOST_ROOT']
db_file = root + '/nix/fake-db'
args = sys.argv[1:]
open(root + '/calls', 'a').write(' '.join(a.replace('/nix/store/', '') for a in args) + '\n')
db = {}
for line in open(db_file):
    path, size, deriver, *refs = line.split()
    db[path] = (int(size), deriver, refs)

def hook(name):
    script = root + '/hook-' + name
    if os.path.exists(script):
        os.system('. ' + script)

def live():
    todo = []
    for folder, _, files in os.walk(root + '/nix/var/nix/gcroots'):
        for name in files + [d for d in os.listdir(folder)]:
            link = os.path.join(folder, name)
            if os.path.islink(link):
                todo.append(os.path.basename(os.readlink(link)))
    seen = set()
    while todo:
        path = todo.pop()
        if path in seen or path not in db: continue
        seen.add(path)
        todo += db[path][2]
        if db[path][1] in db: todo.append(db[path][1])
    return seen

def save():
    with open(db_file, 'w') as f:
        for path, (size, deriver, refs) in db.items():
            f.write(' '.join([path, str(size), deriver] + refs) + '\n')

if args == ['--dump-db']:
    for path, (size, deriver, refs) in db.items():
        print('/nix/store/' + path, 'sha256hash', size, '' if deriver == '-' else '/nix/store/' + deriver, len(refs), sep='\n')
        for ref in refs: print('/nix/store/' + ref)
elif args == ['--gc', '--print-dead']:
    print('finding garbage collector roots...', file=sys.stderr)
    alive = live()
    for path in db:
        if path not in alive: print('/nix/store/' + path)
    hook('after-dead')
elif args[0] == '--delete':
    hook('delete')
    wanted = [a[len('/nix/store/'):] for a in args[1:]]
    alive = live()
    done = set()
    def users(path):
        return [p for p in db if p != path and (path in db[p][2] or db[p][1] == path)]
    def closure(path):
        out, todo = [], [path]
        while todo:
            p = todo.pop()
            if p in out: continue
            if p in alive or p not in wanted: return None
            out.append(p)
            todo += users(p)
        return out
    for path in wanted:
        if path in done: continue
        group = closure(path)
        if group is None:
            save()
            print("error: Cannot delete path '/nix/store/%s' since it is still alive. To find out why, use: nix-store --query --roots" % path, file=sys.stderr)
            sys.exit(1)
        for p in group:
            if p in db: del db[p]
            done.add(p)
            print("deleting '/nix/store/%s'" % p, file=sys.stderr)
    save()
    print('%d store paths deleted, 1.00 MiB freed' % len(done))
else:
    sys.exit('unexpected nix-store arguments: %r' % args)
PY
printf '#!/bin/sh\nexec python3 -I %s "$@"\n' "${TMP}/nix-store.py" >"${TMP}/bin/nix-store"
printf '#!/bin/sh\necho 0\n' >"${TMP}/bin/id"
printf '#!/bin/sh\nprintf "Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev/x 100 9 1 %%s%%%% /\\n" "$(cat "$FICUS_HOST_ROOT/disk")"\n' >"${TMP}/bin/df"
printf '#!/bin/sh\ncat "$FICUS_HOST_ROOT/processes"\n' >"${TMP}/bin/ps"
chmod +x "${TMP}/bin/"*

# A 32-character hash from one letter, and a package name.
h() { printf "%032d" 0 | tr 0 "$1"; }
pkg() { printf '%s-%s' "$(h "$1")" "$2"; }

# The packages, by what needs them:
#   a profile  a box's Devbox profile (symbolic link)     -> b glibc
#   c gcc      only named in the saved Devbox environment -> d gcc-lib
#   e python   only named in a program of the box
#   f node     only in the box archive                    -> b glibc
#   g go       nothing                                    -> i go-lib; derivation j
#   k tool     named in the machine's configuration
#   m new      nothing, but only since today (see age_unused)
R=''
new_host() {
  R=$(mktemp -d "${TMP}/host.XXXXXX")
  local box="${R}/home/box_aaaaaaaaaaaa"
  mkdir -p "${R}/nix/store" "${R}/nix/var/nix/gcroots" "${R}/run" "${R}/proc/self" "${R}/etc/systemd/system" "${R}/opt/ficus/archive" \
    "${R}/root" "${R}/tmp/home" "${box}/.ficus/devbox/.devbox/nix/profile" "${box}/workspace/bin"
  echo 'box_aaaaaaaaaaaa:x:1001:1001::/home/box_aaaaaaaaaaaa:/bin/bash' >"${R}/etc/passwd"
  echo 91 >"${R}/disk"
  echo '1 0 8:1 / / rw - ext4 /dev/x rw' >"${R}/proc/self/mountinfo"
  printf '1 0 systemd /sbin/init\n50 1 nix-daemon nix-daemon --daemon\n' >"${R}/processes"
  local mib=1048576
  cat >"${R}/nix/fake-db" <<EOF
$(pkg a profile) $((1 * mib)) - $(pkg b glibc-2.42)
$(pkg b glibc-2.42) $((30 * mib)) - $(pkg b glibc-2.42)
$(pkg c gcc-15.3.0) $((300 * mib)) - $(pkg d gcc-15.3.0-lib)
$(pkg d gcc-15.3.0-lib) $((10 * mib)) -
$(pkg e python3-3.12.1) $((100 * mib)) -
$(pkg f nodejs-24.1.0) $((200 * mib)) - $(pkg b glibc-2.42)
$(pkg i go-1.25-lib) $((900 * mib)) -
$(pkg j go-1.25.drv) 1000 -
$(pkg g go-1.25) $((800 * mib)) $(pkg j go-1.25.drv) $(pkg i go-1.25-lib)
$(pkg k tool-1.0) $((5 * mib)) -
$(pkg m new-1.0) $((7 * mib)) - $(pkg n shared-1.0)
$(pkg n shared-1.0) $((9 * mib)) -
EOF
  ln -s "/nix/store/$(pkg a profile)" "${box}/.ficus/devbox/.devbox/nix/profile/default-3-link"
  ln -s default-3-link "${box}/.ficus/devbox/.devbox/nix/profile/default"
  printf '{"PATH":"/nix/store/%s/bin:/usr/bin"}' "$(pkg c gcc-15.3.0)" >"${box}/.ficus/devbox/.devbox/.nix-print-dev-env-cache"
  printf '\177ELF\0\001/nix/store/%s/lib\0' "$(pkg e python3-3.12.1)" >"${box}/workspace/bin/built"
  chmod +x "${box}/workspace/bin/built"
  # Prose does not keep a package.
  echo "see /nix/store/$(pkg g go-1.25)" >"${box}/workspace/notes.txt"
  echo "ExecStart=/nix/store/$(pkg k tool-1.0)/bin/tool" >"${R}/etc/systemd/system/tool.service"
  mkdir "${R}/tmp/home/box_bbbbbbbbbbbb"
  ln -s "/nix/store/$(pkg f nodejs-24.1.0)" "${R}/tmp/home/box_bbbbbbbbbbbb/default-1-link"
  tar czf "${R}/opt/ficus/archive/box_bbbbbbbbbbbb-1000.tar.gz" -C "${R}/tmp/home" box_bbbbbbbbbbbb
}

# run_cleanup [args...]: stdout+stderr in ${R}/log, exit status in RC.
run_cleanup() {
  : >"${R}/calls"
  FICUS_HOST_ROOT="${R}" FICUS_NIX_STORE_BIN="${TMP}/bin/nix-store" PATH="${TMP}/bin:${PATH}" \
    FICUS_NIX_CLEANUP_MODE="${MODE-auto}" FICUS_NIX_CLEANUP_SERVICE="${AS_SERVICE-1}" FICUS_NIX_CLEANUP_LOCK_WAIT_SECONDS=0 "${TEST_BASH}" "${TARGET}" "$@" >"${R}/log" 2>&1
  RC=$?
}
STATE() { printf '%s/var/lib/ficus/nix-store-cleanup' "${R}"; }
status() { python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$(STATE)/status.json" "$1"; }
# The letters of the packages left in the store.
left() { cut -c1 "${R}/nix/fake-db" | sort | tr -d '\n'; }
roots() { ls "${R}/nix/var/nix/gcroots/ficus/$1" 2>/dev/null | cut -c1 | sort | tr -d '\n'; }
deletes() { grep -c '^--delete' "${R}/calls"; }
# The next timer run, four days after everything but the listed letters was seen.
age_unused() { # [YOUNG_LETTERS]
  awk -v young="${1:-}" '{ print $1, (young != "" && index(young, substr($1, 1, 1))) ? $2 : $2 - 345600 }' \
    "$(STATE)/unused" >"${R}/aged" && mv "${R}/aged" "$(STATE)/unused"
  rm -f "$(STATE)/last-check"
}
ALL=abcdefgijkmn

# --- the first run is a dry run ----------------------------------------------
new_host
run_cleanup
expect_eq 'first run: succeeds' "${RC}" 0
expect_eq 'first run: is a dry run' "$(status result)" dry-run
expect_eq 'first run: deletes nothing on a 91% full disk' "$(left) $(deletes)" "${ALL} 0"
expect_eq 'first run: roots the profile, the saved environment and the program' "$(roots box/box_aaaaaaaaaaaa)" ace
expect_eq 'first run: roots what the archive names' "$(roots archive/box_bbbbbbbbbbbb-1000.tar.gz)" f
expect_eq 'first run: roots what the machine names' "$(roots machine/host)" k
expect_eq 'first run: records exactly the unused packages' "$(cut -c1 "$(STATE)/unused" | sort | tr -d '\n')" gijmn
expect_eq 'first run: logs how much is unused' "$(grep -c 'DRY RUN unused: 5 paths, 1716 MB' "${R}/log")" 1
expect_eq 'first run: logs the largest packages by name' "$(grep -c 'DRY RUN   1700 MB in 3 path(s): go; MENTIONED in box/box_aaaaaaaaaaaa$' "${R}/log")" 1
expect_eq 'first run: logs what qualifies' "$(grep -c 'would delete now: 0 paths' "${R}/log")" 1
expect_eq 'first run: reports the store' "$(status storePaths) $(status storeBytes) $(status unusedPaths)" "12 $((2362 * 1048576 + 1000)) 5"
expect_eq 'first run: reports the archives and no deletion' "$(status archives) $(status lastCleanupAt)" '1 None'
expect_eq 'first run: only root can read the status' "$(stat -c %a "$(STATE)/status.json") $(stat -c %a "$(STATE)")" '600 700'
expect_eq 'first run: leaves no work files' "$([ -e "$(STATE)/work" ] && echo left || echo clean)" clean

run_cleanup
expect_eq 'a run within a day is skipped' "$(grep -c 'checked less than a day ago' "${R}/log") $(wc -l <"${R}/calls" | tr -d ' ')" '1 0'
run_cleanup --dry-run
expect_eq '--dry-run checks anyway' "$(grep -c 'DRY RUN store' "${R}/log")" 1

# --- deletion ------------------------------------------------------------------
# m was first seen today, and keeps n, which has been unused for long enough.
age_unused m
run_cleanup --dry-run
expect_eq '--dry-run never deletes' "$(left) $(status result)" "${ALL} dry-run"
rm -f "$(STATE)/last-check"
run_cleanup
expect_eq 'deletes the unused packages and nothing else' "$(left)" abcdefkmn
expect_eq 'reports the deletion' "$(status result) $(status lastCleanupPaths) $(status lastCleanupBytes)" "cleaned 3 $((1700 * 1048576 + 1000))"
expect_eq 'users are deleted before what they use, across groups' \
  "$(grep '^--delete' "${R}/calls" | tr ' ' '\n' | grep -v '^--' | cut -c1 | tr -d '\n' | sed 's/[ij]/x/g')" gxx
expect_eq 'never ignores liveness' "$(grep -c ignore-liveness "${R}/calls")" 0
rm -f "$(STATE)/last-check"
run_cleanup
expect_eq 'nothing left to delete' "$(left) $(status result) $(status lastCleanupPaths)" 'abcdefkmn dry-run 3'

# --- without a setting a machine only reports ----------------------------------
new_host
MODE='' run_cleanup
age_unused
touch -d '20 days ago' "${R}"/opt/ficus/archive/box_*.tar.gz
MODE='' run_cleanup
expect_eq 'the default deletes no package' "$(left) $(status mode) $(status result) $(deletes)" "${ALL} dry-run dry-run 0"
expect_eq 'and no box archive' "$(ls "${R}/opt/ficus/archive" | wc -l | tr -d ' ') $(status archivesRemoved)" '1 0'
expect_eq 'but logs both' \
  "$(grep -c 'box archives: DRY RUN 1 older than 14 days would be removed' "${R}/log") $(grep -c 'would delete now: 5 paths' "${R}/log")" '1 1'
run_cleanup --dry-run
expect_eq 'a manual dry run deletes nothing in any mode' "$(left) $(ls "${R}/opt/ficus/archive" | wc -l | tr -d ' ')" "${ALL} 1"
mkdir "${R}/etc/ficus"
printf '# comment\nFICUS_NIX_CLEANUP_MODE="auto"\nFICUS_NIX_CLEANUP_UNUSED_DAYS=9\n' >"${R}/etc/ficus/nix-store-cleanup.env"
MODE='' run_cleanup --dry-run
expect_eq 'a manual dry run uses and reports the settings of the machine, and still deletes nothing' \
  "$(status mode) $(status result) $(left) $(grep -c 'at least 9 day' "${R}/log")" "auto dry-run ${ALL} 1"
rm -r "${R}/etc/ficus"
run_cleanup --dry-run
expect_eq 'the report names the largest packages and who mentions them' \
  "$(status largest)" "[{'name': 'go', 'bytes': $((1700 * 1048576 + 1000)), 'paths': 3, 'mentionedIn': ['box/box_aaaaaaaaaaaa']}, {'name': 'shared', 'bytes': $((9 * 1048576)), 'paths': 1, 'mentionedIn': []}, {'name': 'new', 'bytes': $((7 * 1048576)), 'paths': 1, 'mentionedIn': []}]"

# --- a removed box and its archive ---------------------------------------------
new_host
run_cleanup
tar czf "${R}/opt/ficus/archive/box_aaaaaaaaaaaa-2000.tar.gz" -C "${R}/home" box_aaaaaaaaaaaa
rm -rf "${R}/home/box_aaaaaaaaaaaa"
: >"${R}/etc/passwd"
age_unused
run_cleanup
expect_eq 'a removed box keeps its packages through its archive' "$(left | tr -d mngij)" abcdefk
expect_eq 'a removed box no longer has roots of its own' "$(roots box/box_aaaaaaaaaaaa)" ''
touch -d '20 days ago' "${R}"/opt/ficus/archive/box_*.tar.gz
echo keep >"${R}/opt/ficus/archive/other.tar.gz"
touch -d '20 days ago' "${R}/opt/ficus/archive/other.tar.gz"
rm -f "$(STATE)/last-check"
run_cleanup
expect_eq 'box archives past their retention are deleted, other files are not' "$(ls "${R}/opt/ficus/archive")" other.tar.gz
expect_eq 'their packages then wait their days' "$(left | tr -d mngij) $(status archivesRemoved)" 'abcdefk 2'
age_unused
run_cleanup
expect_eq 'and are deleted after them' "$(left)" k
touch -d '14 days ago' "${R}/opt/ficus/archive/box_cccccccccccc-1.tar.gz"
rm -f "$(STATE)/last-check"
run_cleanup
expect_eq 'an archive within its retention stays' "$(ls "${R}/opt/ficus/archive" | wc -l | tr -d ' ')" 2
expect_eq 'the retention equals the one removal applies' \
  "$(grep -c 'FICUS_ARCHIVE_RETENTION_DAYS:-14}' "${SCRIPT_DIR}/box-provision.sh") $(grep -c 'FICUS_ARCHIVE_RETENTION_DAYS:-}" 14 1' "${TARGET}")" '1 1'

# --- conditions ------------------------------------------------------------------
new_host
run_cleanup
ready() { age_unused; }
ready
echo 79 >"${R}/disk"
run_cleanup
expect_eq 'below the disk threshold nothing is deleted' "$(left) $(status result)" "${ALL} below-threshold"
echo 91 >"${R}/disk"
rm -f "$(STATE)/last-check"
FICUS_NIX_CLEANUP_MIN_MB=5000 run_cleanup
expect_eq 'a small gain is not worth it' "$(left) $(status result)" "${ALL} too-little"
rm -f "$(STATE)/last-check"
MODE=dry-run run_cleanup
expect_eq 'mode dry-run never deletes' "$(left) $(status result)" "${ALL} dry-run"
MODE=typo run_cleanup --dry-run
expect_eq 'an unknown mode never deletes' "$(left)" "${ALL}"
AS_SERVICE='' run_cleanup
expect_eq 'only the service, which a provision can stop, deletes' "${RC} $(wc -l <"${R}/calls" | tr -d ' ')" '2 0'
MODE=off run_cleanup
expect_eq 'mode off does nothing' "$(wc -l <"${R}/calls" | tr -d ' ')" 0
rm -f "$(STATE)/last-check"
FICUS_NIX_CLEANUP_UNUSED_DAYS=0 FICUS_NIX_CLEANUP_DISK_PERCENT=x FICUS_NIX_CLEANUP_MIN_MB=-1 run_cleanup --dry-run
expect_eq 'invalid settings mean the defaults' "$(grep -c 'unused for at least 3 day(s)' "${R}/log")" 1

(
  exec 9>>"${R}/run/ficus-nix-store.lock"
  flock -s 9
  run_cleanup
)
expect_eq 'a provision that holds the lock wins' "$(left) $(status result)" "${ALL} busy"
printf '50 1 nix-daemon nix-daemon --daemon\n60 50 nix-daemon nix-daemon 1234\n' >"${R}/processes"
run_cleanup
expect_eq 'an open daemon connection counts as an installation' "$(left) $(status result)" "${ALL} busy"
printf '50 1 nix-daemon nix-daemon --daemon\n60 1 devbox devbox add ripgrep\n' >"${R}/processes"
run_cleanup
expect_eq 'devbox add counts as an installation' "$(left) $(status result)" "${ALL} busy"
printf '50 1 nix-daemon nix-daemon --daemon\n60 1 devbox devbox shell\n' >"${R}/processes"
(
  exec 9>>"$(STATE)/lock"
  flock -x 9
  run_cleanup
)
expect_eq 'a second cleanup does nothing' "$(grep -c 'already running' "${R}/log") $(wc -l <"${R}/calls" | tr -d ' ')" '1 0'
run_cleanup
expect_eq 'a busy run is tried again at the next timer' "$(left) $(status result)" 'abcdefk cleaned'

# --- an incomplete picture never deletes -------------------------------------------
new_host
run_cleanup
age_unused
head -c 60 "${R}/opt/ficus/archive/box_bbbbbbbbbbbb-1000.tar.gz" >"${R}/opt/ficus/archive/box_cccccccccccc-3000.tar.gz"
before="$(cat "$(STATE)/unused")"
run_cleanup
expect_eq 'an archive still being written stops the deletion' "$(left) $(status result) ${RC}" "${ALL} incomplete 0"
expect_eq 'and records nothing as unused' "$(cat "$(STATE)/unused")" "${before}"
expect_eq 'and removes no root' "$(roots box/box_aaaaaaaaaaaa)$(roots archive/box_bbbbbbbbbbbb-1000.tar.gz)" acef
touch -d '2 days ago' "${R}/opt/ficus/archive/box_cccccccccccc-3000.tar.gz"
run_cleanup
expect_eq 'an old damaged archive does not hold the machine up' "$(left) $(status result)" 'abcdefk cleaned'

new_host
run_cleanup
age_unused
real_find=$(command -v find)
printf '#!/bin/sh\ncase "$*" in *home/box_*-xdev*) echo "find: x: Permission denied" >&2; exit 1 ;; esac\nexec %s "$@"\n' "${real_find}" >"${TMP}/bin/find"
chmod +x "${TMP}/bin/find"
run_cleanup
expect_eq 'a home that cannot be read stops the deletion' "$(left) $(status result)" "${ALL} incomplete"
expect_eq 'and the status names the home and the reason' "$(status incompleteCount) $(status incomplete)" \
  "1 ['box_aaaaaaaaaaaa: its files could not be listed: find: x: Permission denied']"
printf '#!/bin/sh\n%s "$@"\ncase "$*" in *home/box_*-xdev*) echo "find: x: No such file or directory" >&2; exit 1 ;; esac\n' "${real_find}" >"${TMP}/bin/find"
run_cleanup
expect_eq 'files that disappear while a live home is read do not' "$(left) $(status result)" 'abcdefk cleaned'
rm "${TMP}/bin/find"

# One home that takes too long is named, with its largest file.
new_host
run_cleanup
age_unused
printf '#!/bin/sh\ncase "$*" in *workspace/bin/slow*) exec sleep 20 ;; esac\nexec %s "$@"\n' "$(command -v cat)" >"${TMP}/bin/cat"
chmod +x "${TMP}/bin/cat"
truncate -s 5000 "${R}/home/box_aaaaaaaaaaaa/workspace/bin/slow"
chmod +x "${R}/home/box_aaaaaaaaaaaa/workspace/bin/slow"
FICUS_NIX_CLEANUP_OWNER_SECONDS=1 run_cleanup
rm "${TMP}/bin/cat"
expect_eq 'a home that takes too long is named with its largest file' "$(left) $(status incomplete | sed "s#${R}##")" \
  "${ALL} ['box_aaaaaaaaaaaa: its files could not be read in time; largest file: 5000 bytes /home/box_aaaaaaaaaaaa/workspace/bin/slow']"
echo "2 1 0:50 / ${R}/home/box_aaaaaaaaaaaa/mnt rw - fuse x rw" >>"${R}/proc/self/mountinfo"
run_cleanup
expect_eq 'a file system mounted in a home stops the deletion and is named' \
  "$(left) $(status incomplete | grep -c 'box_aaaaaaaaaaaa: a mounted file system is not read: .*/mnt')" "${ALL} 1"
expect_eq 'but the report is still made, and says that it is incomplete' \
  "$(status result) $(status unusedPaths) $(status readyBytes) $(grep -c 'this run is INCOMPLETE' "${R}/log") $(status largest | grep -c "'go'")" \
  'incomplete 5 0 1 1'
expect_eq 'and the roots of what was read are kept up' "$(roots box/box_aaaaaaaaaaaa)" ace

# Docker's data directory is left out on purpose, mounted or not.
new_host
docker="${R}/home/box_aaaaaaaaaaaa/.local/share/docker"
mkdir -p "${docker}/volumes/v/_data"
ln -s "/nix/store/$(pkg m new-1.0)" "${docker}/volumes/v/_data/link"
{
  echo "2 1 0:50 / ${docker} rw - ext4 /dev/y rw"
  echo "3 1 0:51 / ${docker}/rootfs/overlayfs/abc rw - overlay overlay rw"
} >>"${R}/proc/self/mountinfo"
run_cleanup
expect_eq 'mounts of rootless Docker do not make a run incomplete' "$(status result) $(status incompleteCount)" 'dry-run 0'
expect_eq 'and what only a container volume names is not kept' "$(roots box/box_aaaaaaaaaaaa)" ace

new_host
run_cleanup
age_unused
FICUS_NIX_CLEANUP_SCAN_SECONDS=0 run_cleanup
expect_eq 'running out of time stops the deletion' "$(left) $(status result)" "${ALL} incomplete"

new_host
run_cleanup
age_unused
echo garbage >>"${R}/nix/fake-db"
run_cleanup
expect_eq 'an unreadable database fails without deleting' "$(status result) ${RC} $(deletes)" 'failed 1 0'

# --- a package that comes into use -------------------------------------------------
new_host
run_cleanup
age_unused
# After the unused packages were listed, a box saves an environment that names one.
cat >"${R}/hook-after-dead" <<EOF
mkdir -p '${R}/home/box_aaaaaaaaaaaa/.ficus/toolchain/.devbox'
echo '/nix/store/$(pkg m new-1.0)/bin' >'${R}/home/box_aaaaaaaaaaaa/.ficus/toolchain/.devbox/.nix-print-dev-env-cache'
EOF
run_cleanup
expect_eq 'a package a box starts to use is kept with what it needs' "$(left)" abcdefkmn
expect_eq 'and the run says it did not delete everything' "$(status result) $(grep -c "keeping $(pkg m new-1.0) .*came into use" "${R}/log")" 'partial 1'
rm "${R}/hook-after-dead"
rm -f "$(STATE)/last-check"
run_cleanup
expect_eq 'the next run gives it a root of the box' "$(roots box/box_aaaaaaaaaaaa) $(roots box/current-devbox | tr -d ac)" 'acem m'
expect_eq 'and starts its days again' "$(grep -c "^$(h m)" "$(STATE)/unused")" 0

# --- contents are read again only when they changed ----------------------------------
new_host
run_cleanup
box="${R}/home/box_aaaaaaaaaaaa"
echo '#!/bin/sh' >"${box}/workspace/bin/built"
sed -i "s/ [0-9]*\$/ $(date +%s)/" "$(STATE)/refs/box/box_aaaaaaaaaaaa.scan"
run_cleanup --dry-run
expect_eq 'what a file named earlier is kept between full scans' "$(roots box/box_aaaaaaaaaaaa)" ace
echo '1 1' >"$(STATE)/refs/box/box_aaaaaaaaaaaa.scan"
run_cleanup --dry-run
expect_eq 'a full scan drops it' "$(roots box/box_aaaaaaaaaaaa)" ac
printf '#!/nix/store/%s/bin/sh\n' "$(pkg m new-1.0)" >"${box}/workspace/bin/script"
chmod +x "${box}/workspace/bin/script"
run_cleanup --dry-run
expect_eq 'a new file is read by the next run' "$(roots box/box_aaaaaaaaaaaa)" acm

# --- other homes ---------------------------------------------------------------------
new_host
mkdir -p "${R}/home/operator" "${R}/srv/app"
echo 'app:x:1500:1500::/srv/app:/bin/bash' >>"${R}/etc/passwd"
ln -s "/nix/store/$(pkg g go-1.25)" "${R}/home/operator/go"
ln -s "/nix/store/$(pkg m new-1.0)" "${R}/srv/app/new"
ln -s "/nix/store/$(pkg i go-1.25-lib)" "${R}/root/lib"
run_cleanup
expect_eq 'every home on the machine is read' "$(roots home/operator) $(roots home/+srv+app) $(roots home/+root)" 'g m i'
expect_eq 'then nothing is unused' "$(wc -l <"$(STATE)/unused" | tr -d ' ')" 0
rm -rf "${R}/home/operator"
run_cleanup --dry-run
expect_eq 'only the home that is gone is forgotten' "$(roots home/operator) $(roots home/+srv+app) $(roots home/+root)" ' m i'

# --- directories that are links, and mounts ---------------------------------------------
new_host
mkdir -p "${R}/data/srv" "${R}/data/app/bin" "${R}/data/tools" "${R}/opt"
ln -s "/nix/store/$(pkg m new-1.0)" "${R}/data/srv/new"
ln -s "${R}/data/srv" "${R}/srv"
# A link inside a directory of the machine, to one that leads on to a file.
printf '#!/nix/store/%s/bin/sh\n' "$(pkg g go-1.25)" >"${R}/data/tools/run"
chmod +x "${R}/data/tools/run"
ln -s "${R}/data/tools/run" "${R}/data/app/bin/run"
ln -s "${R}/data/app" "${R}/opt/app"
ln -s "${R}" "${R}/opt/host"
run_cleanup
age_unused
run_cleanup
expect_eq 'what a linked directory of the machine names is kept' "$(left) $(status result) $(roots machine/host)" "${ALL} dry-run gkm"
rm "${R}/srv"
ln -s "${R}/data/missing-disk" "${R}/srv"
run_cleanup --dry-run
expect_eq 'a link that leads nowhere makes the run incomplete' "$(status result) $(status incomplete | grep -c 'host: .*/srv does not lead to a directory')" 'incomplete 1'
rm "${R}/srv"

# A directory an owner did not have before is read completely, whatever its age.
# The clock runs ahead, so that the file is older than the last scan.
new_host
real_date=$(command -v date)
printf '#!/bin/sh\n[ "$*" = +%%s ] || exec %s "$@"\necho $(($(%s +%%s) + $(cat "$FICUS_HOST_ROOT/ahead")))\n' "${real_date}" "${real_date}" >"${TMP}/bin/date"
chmod +x "${TMP}/bin/date"
echo 500 >"${R}/ahead"
mkdir -p "${R}/data/late"
printf '#!/nix/store/%s/bin/sh\n' "$(pkg m new-1.0)" >"${R}/data/late/run"
chmod +x "${R}/data/late/run"
run_cleanup
ln -s "${R}/data/late" "${R}/opt/late"
echo 1000 >"${R}/ahead"
run_cleanup --dry-run
rm "${TMP}/bin/date"
expect_eq 'a newly linked directory is read completely' "$(roots machine/host)" km

for place in srv/disk var/lib/ficus/box-tmp/box_aaaaaaaaaaaa/tmp/disk usr/local/lib/disk home/operator/disk; do
  new_host
  mkdir -p "${R}/${place}"
  run_cleanup
  age_unused
  echo "2 1 0:50 / ${R}/${place} rw - ext4 /dev/y rw" >>"${R}/proc/self/mountinfo"
  run_cleanup
  expect_eq "a mount at ${place} stops the deletion and is named" \
    "$(left) $(status result) $(status incomplete | grep -c "a mounted file system is not read: ${R}/${place}")" "${ALL} incomplete 1"
done
new_host
mkdir -p "${R}/opt/ficus/cache/nix"
touch "${R}/etc/resolv.conf"
{
  echo "2 1 0:50 / ${R}/opt/ficus/archive rw - ext4 /dev/y rw"
  echo "3 1 0:51 / ${R}/opt/ficus/cache/nix rw - ext4 /dev/z rw"
  echo "4 1 0:52 / ${R}/etc/resolv.conf rw - ext4 /dev/z rw"
  echo "5 1 0:53 / ${R}/home/box_aaaaaaaaaaaa rw - ext4 /dev/z rw"
} >>"${R}/proc/self/mountinfo"
run_cleanup
expect_eq 'mounted archives, cache, single files and whole homes are read or left out on purpose' "$(status result) $(status incompleteCount)" 'dry-run 0'
mv "${R}/opt/ficus/archive" "${R}/archive-disk"
ln -s "${R}/archive-disk" "${R}/opt/ficus/archive"
run_cleanup --dry-run
expect_eq 'archives behind a link are read' "$(status archives) $(roots archive/box_bbbbbbbbbbbb-1000.tar.gz)" '1 f'
rm -r "${R}/archive-disk"
run_cleanup --dry-run
expect_eq 'archives that are missing behind a link make the run incomplete' "$(status result) $(roots archive/box_bbbbbbbbbbbb-1000.tar.gz)" 'incomplete f'

# --- interruption ----------------------------------------------------------------------
new_host
run_cleanup
age_unused
printf 'echo $PPID >"%s/deleting"; sleep 30\n' "${R}" >"${R}/hook-delete"
run_cleanup &
runner=$!
for _ in $(seq 1 200); do [ -s "${R}/deleting" ] && break; sleep 0.05; done
# What `systemctl stop` does: TERM to every process of the service.
cleanup_pid=$(pgrep -P "${runner}" | head -n 1)
started=$(date +%s)
sleeper=$(pgrep -P "$(cat "${R}/deleting")")
kill -TERM "$(cat "${R}/deleting")" "${cleanup_pid}" 2>/dev/null
pkill -TERM -P "${sleeper}" 2>/dev/null
wait "${runner}"
expect_eq 'a stop ends the run at once' "$(($(date +%s) - started < 10))" 1
expect_eq 'a stop deletes nothing more' "$(left) $(status result)" "${ALL} interrupted"
expect_eq 'a stop frees the lock' "$(flock -n -x "${R}/run/ficus-nix-store.lock" echo free)" free
rm "${R}/hook-delete"
run_cleanup
expect_eq 'the next timer run continues' "$(left) $(status result)" 'abcdefk cleaned'

# --- the prewarmed tools (box-provision.sh) -------------------------------------------------
new_host
mkdir -p "${R}/nix/var/nix/gcroots/ficus" "${R}/home/prewarm"
eval "$(awk '/^keep_prewarmed_tools\(\) \{/,/^}/' "${SCRIPT_DIR}/box-provision.sh")"
keep_tools() { # TARGET
  # shellcheck disable=SC2034  # read by the function
  local FICUS_HOST_ROOT="${R}" SANDBOX_ID=devbox-prewarm-squad-0000-11
  eval "readlink() { printf '%s\n' '$1'; }"
  keep_prewarmed_tools "${R}/home/prewarm"
  unset -f readlink
}
keep_tools "/nix/store/$(pkg g go-1.25)"
keep_tools /etc/shadow
run_cleanup
expect_eq 'the prewarmed tools have a root that the cleanup leaves alone' \
  "$(readlink "${R}/nix/var/nix/gcroots/ficus/toolchain/squad")" "/nix/store/$(pkg g go-1.25)"
expect_eq 'so they are not unused' "$(cut -c1 "$(STATE)/unused" | sort | tr -d '\n')" mn

expect_eq 'no bash 4 syntax' \
  "$(grep -nE 'mapfile|readarray|declare -[Ang]|local -[An]|\$\{[a-zA-Z_]+(,,|\^\^)|&>>|\|&' "${TARGET}")" ''
"${TEST_BASH}" "${TARGET}" --delete-everything >/dev/null 2>&1
expect_eq 'unknown arguments are refused' "$?" 2

printf '%s passed, %s failed\n' "${PASS}" "${FAIL}"
[ "${FAIL}" -eq 0 ]
