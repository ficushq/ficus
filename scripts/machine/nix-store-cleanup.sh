#!/usr/bin/env bash
#
# Ficus shared Nix store cleanup
# ==============================
# Removes packages from a machine's shared /nix/store that nothing on the
# machine needs any more, and box archives past their retention. Run by
# ficus-nix-store-cleanup.timer (installed by bootstrap.sh); delivered to
# /opt/ficus/bin with box-provision.sh. Design, limits and settings:
# docs/wiki/machines/nix-store-cleanup.md.
#
# Usage (root):
#   systemctl start ficus-nix-store-cleanup.service   what the timer runs
#   nix-store-cleanup.sh --dry-run                    check now; delete no package
#
# THE RULE: deleting too much breaks every box, so anything unexpected ends
# without deleting. Only delete_batch deletes packages, only with
# `nix-store --delete` (which checks the GC roots itself), and only after every
# reference on the machine was read in this run.
#
# Deliberately no `set -e`: it is ignored inside conditions, where most of this
# runs. Every step that matters is checked, and an unchecked variable is an error.
# Written for bash 3.2 as well (no associative arrays).
set -uo pipefail
export LC_ALL=C
umask 077

# Test seam: a temp root for every host path. Empty in production.
FICUS_HOST_ROOT="${FICUS_HOST_ROOT:-}"
STATE_DIR="${FICUS_HOST_ROOT}/var/lib/ficus/nix-store-cleanup"
STATUS_FILE="${STATE_DIR}/status.json"
ROOTS_DIR="${FICUS_HOST_ROOT}/nix/var/nix/gcroots/ficus"
ARCHIVE_DIR="${FICUS_HOST_ROOT}/opt/ficus/archive"
CACHE_DIR="${FICUS_HOST_ROOT}/opt/ficus/cache"
BOX_TMP_ROOT="${FICUS_HOST_ROOT}/var/lib/ficus/box-tmp"
SETTINGS_FILE="${FICUS_HOST_ROOT}/etc/ficus/nix-store-cleanup.env"
# Held shared by provision, restore and removal (hold_nix_store in
# box-provision.sh), which also stop this service. Bootstrap stops it too.
STORE_LOCK="${FICUS_HOST_ROOT}/run/ficus-nix-store.lock"
NIX_STORE="${FICUS_NIX_STORE_BIN:-/nix/var/nix/profiles/default/bin/nix-store}"

SCAN_SECONDS="${FICUS_NIX_CLEANUP_SCAN_SECONDS:-5400}"
DELETE_SECONDS="${FICUS_NIX_CLEANUP_DELETE_SECONDS:-1200}"
# One home that takes longer than this must not use up the time of all others.
OWNER_SECONDS="${FICUS_NIX_CLEANUP_OWNER_SECONDS:-1800}"
MENTION_SECONDS=120
LOCK_WAIT_SECONDS="${FICUS_NIX_CLEANUP_LOCK_WAIT_SECONDS:-600}"
CHECK_INTERVAL_SECONDS=72000 # 20 hours: with a 6-hour timer, about once a day
FULL_SCAN_SECONDS=2592000    # 30 days
BATCH_BYTES=1073741824
BATCH_PATHS=200

DRY_RUN=false
MANUAL=false # --dry-run: check now, and leave the timer's schedule alone
INTERRUPTED=false
CHILD=''
INCOMPLETE=''
INCOMPLETE_COUNT=0
MENTIONS_COMPLETE=true
LARGEST=''
WORK=''
STORE_BYTES=null
STORE_PATHS=null
UNUSED_BYTES=null
UNUSED_PATHS=null
READY_BYTES=null
ARCHIVES_REMOVED=0

log() { printf 'nix-store-cleanup: %s\n' "$*" >&2; }

# $1 when it is a whole number of at least $3, else the default $2.
setting() {
  case "$1" in
    '' | *[!0-9]* | ??????????*) printf '%s' "$2" ;;
    *) if [ "$((10#$1))" -ge "$3" ]; then printf '%s' "$((10#$1))"; else printf '%s' "$2"; fi ;;
  esac
}
# systemd gives the service these settings; a manual run reads the same file.
host_setting() {
  [ -r "${SETTINGS_FILE}" ] || return 0
  sed -n "s/^[[:space:]]*$1=//p" "${SETTINGS_FILE}" | tail -n 1 | tr -d "\"'[:space:]"
}
for name in FICUS_NIX_CLEANUP_MODE FICUS_NIX_CLEANUP_DISK_PERCENT FICUS_NIX_CLEANUP_MIN_MB \
  FICUS_NIX_CLEANUP_UNUSED_DAYS FICUS_ARCHIVE_RETENTION_DAYS; do
  [ -n "${!name:-}" ] || printf -v "${name}" '%s' "$(host_setting "${name}")"
done
# Deleting is opt-in for now: without a setting a machine only reports.
MODE="${FICUS_NIX_CLEANUP_MODE:-dry-run}"
case "${MODE}" in auto | off) ;; *) MODE=dry-run ;; esac
DISK_PERCENT="$(setting "${FICUS_NIX_CLEANUP_DISK_PERCENT:-}" 80 0)"
MIN_MB="$(setting "${FICUS_NIX_CLEANUP_MIN_MB:-}" 1024 0)"
UNUSED_DAYS="$(setting "${FICUS_NIX_CLEANUP_UNUSED_DAYS:-}" 3 1)"
# The same default as prune_box_archives in box-provision.sh.
ARCHIVE_DAYS="$(setting "${FICUS_ARCHIVE_RETENTION_DAYS:-}" 14 1)"

now() { date +%s; }
# $1 when it is an epoch second, else 0.
epoch() {
  case "$1" in
    '' | *[!0-9]* | ?????????????*) printf 0 ;;
    *) printf '%s' "$((10#$1))" ;;
  esac
}

# An incomplete picture never deletes. The first five reasons go into the status
# as a JSON list, reduced to characters that need no escaping there.
incomplete() {
  local reason
  log "INCOMPLETE $1"
  INCOMPLETE_COUNT=$((INCOMPLETE_COUNT + 1))
  [ "${INCOMPLETE_COUNT}" -le 5 ] || return 0
  reason="$(printf '%s' "$1" | tr -c 'A-Za-z0-9 ._/+@:(),;=-' '?' | cut -c1-300)"
  INCOMPLETE="${INCOMPLETE:+${INCOMPLETE},}\"${reason}\""
}

on_signal() {
  INTERRUPTED=true
  [ -z "${CHILD}" ] || kill -TERM "${CHILD}" 2>/dev/null
}

# Seconds left for reading; never 0, which `timeout` takes as "no limit".
scan_left() {
  local left=$((SCAN_UNTIL - $(now)))
  [ "${left}" -gt 0 ] || left=1
  printf '%s' "${left}"
}
owner_left() {
  local left
  left="$(scan_left)"
  [ "${left}" -le "${OWNER_SECONDS}" ] || left="${OWNER_SECONDS}"
  printf '%s' "${left}"
}
scan_expired() { "${INTERRUPTED}" || [ "$(now)" -ge "${SCAN_UNTIL}" ]; }

# Root opens the local store directly; the daemon is not involved.
nix_store() { env -u NIX_REMOTE -u NIX_CONFIG "${NIX_STORE}" "$@"; }

# stdin: any bytes. stdout: the 32-character hashes of the store paths named in
# them. Everything a store path prefix cannot contain becomes a line break first,
# so a binary without line breaks is not one huge line.
store_hashes() {
  tr -cs '0-9a-z/' '\n' | { grep -oE '/nix/store/[0-9a-z]{32}' || [ "$?" -eq 1 ]; } | cut -c12-43 | sort -u
}

# True when an error file holds only "it is gone": files disappear while a live
# home is read, and a file that is gone needs nothing.
only_vanished() {
  ! grep -vE ': (No such file or directory|Not a directory)$' "$1" | grep -q .
}

# ---------------------------------------------------------------------------
# References
# ---------------------------------------------------------------------------

# Files whose contents can name a package the owner needs (see the design page).
CONTENT_FILES=(
  -perm /111 -o -name '*.so' -o -name '*.so.*' -o -name '*.node' -o -name '*.a' -o -name '*.la'
  -o -name '*.pc' -o -name '*.cmake' -o -name CMakeCache.txt -o -name build.ninja -o -name Makefile
  -o -name '*.mk' -o -name pyvenv.cfg -o -name '.env*' -o -name '.bash*' -o -name '.profile' -o -name '.zsh*'
  -o -name '*.service' -o -path '*/.devbox/*' -o -path '*/.ficus/*' -o -path '*/.config/*'
  -o -path "$(readlink -f "${FICUS_HOST_ROOT}/etc")/*"
)

# Files that may name a package without that keeping it (a known limit): the
# report says which unused packages they name, so that the limit can be judged.
MENTION_FILES=(
  -name '*.json' -o -name '*.toml' -o -name '*.y*ml' -o -name '*.nix' -o -name '*.lock' -o -name '*.ini' -o -name '*.cfg'
  -o -name '*.conf' -o -name '*.txt' -o -name '*.md' -o -name '*.xml' -o -name '*.sh' -o -name '*.py' -o -name '*.log'
)

# Print the file systems mounted below $1, which find -xdev leaves out without a
# word. Rootless Docker mounts its containers in a namespace of its own, where this
# process does not see them; anything it does mount here is below its data
# directory. That, the archives (read separately) and the download cache (no
# packages) are left out on purpose. A mounted single file is read like any other.
mounts_below() {
  local point
  awk -v dir="${1%/}/" -v archive="${ARCHIVE_DIR}/" -v cache="${CACHE_DIR}/" '
    { point = $5 "/" }
    index(point, dir) == 1 && $5 != substr(dir, 1, length(dir) - 1) && !index(point, "/.local/share/docker/") &&
      index(point, archive) != 1 && index(point, cache) != 1 { print $5 }
  ' "${FICUS_HOST_ROOT}/proc/self/mountinfo" >"${WORK}/mounts" || return 1
  while IFS= read -r point; do
    [ -f "$(printf '%b' "${point}")" ] || printf '%s\n' "${point}"
  done <"${WORK}/mounts"
}

# True when $1 is one of the paths in ${WORK}/dirs or below one.
already_read() {
  awk -v path="$1/" 'index(path, ($0 == "/" ? "" : $0) "/") == 1 { found = 1; exit } END { exit !found }' "${WORK}/dirs"
}

# What scan_owner does not have to follow a link to: other homes are read on their
# own, and the rest belongs to the distribution, Nix, the kernel or this script.
outside() {
  local path="${1#"${FICUS_HOST_ROOT}"}"
  case "${path}/" in
    / | // | /home/* | /root/* | /usr/* | /bin/* | /sbin/* | /lib/* | /lib32/* | /lib64/* | /libx32/* | /boot/* | /nix/* | \
      /proc/* | /sys/* | /dev/* | /run/* | /var/lib/ficus/*) return 0 ;;
  esac
  case "$1/" in "${ARCHIVE_DIR}"/* | "${CACHE_DIR}"/*) return 0 ;; esac
  return 1
}

# collect_dirs <follow> <path>...: write the real paths to read to ${WORK}/dirs.
# find does not follow links, not even a path it is given. With follow=true also
# add what links inside them lead to elsewhere (/srv/app on a data disk); a box is
# never followed, so that it cannot send root through the machine.
collect_dirs() {
  local follow="$1" path real added
  shift
  : >"${WORK}/dirs"
  for path in "$@"; do
    real="$(readlink -f "${path}")" && [ -d "${real}" ] ||
      { SCAN_ERROR="${path} does not lead to a directory"; return 1; }
    printf '%s\n' "${real}" >>"${WORK}/dirs"
  done
  "${follow}" || return 0
  # Each round reads only what the previous one added.
  cp "${WORK}/dirs" "${WORK}/round" || return 1
  for _ in 1 2 3 4 5; do
    tr '\n' '\0' <"${WORK}/round" >"${WORK}/round0"
    # shellcheck disable=SC2016  # expanded by the inner shell
    timeout "$(owner_left)" xargs -0 sh -c 'exec find "$@" -xdev -type d -path "*/.local/share/docker" -prune -o -type l \( -xtype d -o -xtype f \) -print0' sh \
      <"${WORK}/round0" >"${WORK}/found" 2>"${WORK}/errors"
    local rc=$?
    if [ "${rc}" -ne 0 ] && { [ "${rc}" -ne 123 ] || ! only_vanished "${WORK}/errors"; }; then
      SCAN_ERROR="$(scan_error "${rc}" 'its links could not be listed')"
      return 1
    fi
    xargs -0 -r readlink -z -f -- <"${WORK}/found" 2>/dev/null | tr '\n\0' '\001\n' | sort -u >"${WORK}/targets"
    : >"${WORK}/round"
    added=false
    while IFS= read -r real; do
      outside "${real}" || already_read "${real}" || {
        # A name with a line break does not exist in this form.
        [ -e "${real}" ] || { SCAN_ERROR="a link leads to a path that could not be read: ${real}"; return 1; }
        printf '%s\n' "${real}" >>"${WORK}/dirs"
        printf '%s\n' "${real}" >>"${WORK}/round"
        added=true
      }
    done <"${WORK}/targets"
    "${added}" || return 0
  done
  SCAN_ERROR='its links lead on too far'
  return 1
}

# read_owner <follow> <kind> <name> <path>...: everything an owner needs, or a
# reason in the report why the picture is incomplete.
read_owner() {
  local follow="$1" kind="$2" name="$3" path mounted
  shift 3
  SCAN_ERROR='its directories could not be found'
  collect_dirs "${follow}" "$@" || { incomplete "${name}: ${SCAN_ERROR}"; return; }
  set --
  while IFS= read -r path; do
    set -- "$@" "${path}"
    mounted="$(mounts_below "${path}")" || { incomplete "${name}: the mounts of this machine could not be read"; return; }
    [ -z "${mounted}" ] ||
      incomplete "${name}: a mounted file system is not read: $(printf '%s\n' "${mounted}" | sed -n 1p)"
  done <"${WORK}/dirs"
  if ! scan_owner "${kind}" "${name}" "$@" </dev/null; then
    incomplete "${name}: ${SCAN_ERROR}"
  elif [ ! -d "$1" ]; then
    # Gone meanwhile: it looks empty, not unreadable.
    incomplete "${name}: $1 went away while it was read"
  fi
}

# scan_owner <kind> <name> <real path>...: refresh refs/<kind>/<name>. On failure
# SCAN_ERROR says what could not be read.
#
# Links are read completely every time. Contents are read completely the first
# time and every 30 days, and in between only where the inode changed since; what
# an unchanged file named stays recorded. find never follows a link, and a path
# swapped for a link between find and cat can only make root read a file whose
# hashes are then kept.
scan_owner() {
  local refs="${STATE_DIR}/refs/$1/$2" started full=0 last=0 newer mention_newer rc
  shift 2
  SCAN_ERROR='its references could not be saved'
  started="$(now)"
  [ ! -f "${refs}.scan" ] || read -r full last <"${refs}.scan"
  full="$(epoch "${full}")"
  last="$(epoch "${last}")"
  # A directory that is new to this owner has files older than the last scan.
  printf '%s\n' "$@" | sort >"${WORK}/owner-dirs"
  if ! cmp -s "${WORK}/owner-dirs" "${refs}.dirs" || [ ! -f "${refs}.content" ] || [ "${last}" -gt "${started}" ] || [ "$((started - full))" -ge "${FULL_SCAN_SECONDS}" ]; then
    full="${started}"
    last=0
  fi
  # Two minutes of overlap for clocks and files written during the last scan.
  newer="@$((last > 120 ? last - 120 : 0))"
  mention_newer="${newer}"
  [ "${last}" -gt 0 ] && [ -f "${refs}.mentions" ] || mention_newer=@0
  : >"${WORK}/mention-files"
  : >"${WORK}/links"
  : >"${WORK}/files"
  : >"${WORK}/devbox"
  timeout "$(owner_left)" find "$@" -xdev \
    \( -type d \( -path '*/.local/share/docker' -o -path "${ARCHIVE_DIR}" -o -path "${CACHE_DIR}" \) -prune \) \
    -o \( -type d -name .devbox -fprintf "${WORK}/devbox" '%p\0' \) \
    -o \( -type l -lname '/nix/store/*' -fprintf "${WORK}/links" '%l\n' \) \
    -o \( -type f -newerct "${newer}" \( "${CONTENT_FILES[@]}" \) -fprintf "${WORK}/files" '%D:%i %p\0' \) \
    -o \( -type f -newerct "${mention_newer}" -size -1025k \( "${MENTION_FILES[@]}" \) \
    ! -path '*/node_modules/*' ! -path '*/.git/*' -fprintf "${WORK}/mention-files" '%p\0' \) \
    2>"${WORK}/errors"
  rc=$?
  if [ "${rc}" -ne 0 ] && { [ "${rc}" -ne 1 ] || ! only_vanished "${WORK}/errors"; }; then
    SCAN_ERROR="$(scan_error "${rc}" 'its files could not be listed')"
    return 1
  fi
  # One read per inode: package managers hard-link the same file many times.
  sort -z -u -t ' ' -k1,1 "${WORK}/files" | cut -z -d ' ' -f 2- >"${WORK}/unique" || return 1
  timeout "$(owner_left)" xargs -0 -r cat -- <"${WORK}/unique" 2>"${WORK}/errors" | store_hashes >"${WORK}/content"
  local statuses=("${PIPESTATUS[@]}")
  if [ "${statuses[1]}" -ne 0 ] ||
    { [ "${statuses[0]}" -ne 0 ] && { [ "${statuses[0]}" -ne 123 ] || ! only_vanished "${WORK}/errors"; }; }; then
    SCAN_ERROR="$(scan_error "${statuses[0]}" 'its files could not be read')"
    [ "${statuses[0]}" -ne 124 ] ||
      SCAN_ERROR="${SCAN_ERROR}; largest file: $(timeout 30 xargs -0 -r stat -c '%s bytes %n' -- <"${WORK}/unique" 2>/dev/null | sort -rn | sed -n 1p)"
    return 1
  fi
  store_hashes <"${WORK}/links" >"${WORK}/linked" || return 1
  if [ "${last}" -gt 0 ]; then
    sort -u "${WORK}/content" "${refs}.content" >"${WORK}/merged" || return 1
  else
    cp "${WORK}/content" "${WORK}/merged" || return 1
  fi
  mkdir -p "${refs%/*}" &&
    sort -u "${WORK}/merged" "${WORK}/linked" >"${WORK}/refs" &&
    mv -f "${WORK}/refs" "${refs}" &&
    mv -f "${WORK}/merged" "${refs}.content" &&
    cat "${WORK}/devbox" >>"${WORK}/devbox-dirs" || return 1
  [ "${last}" -gt 0 ] || rm -f "${refs}.mentions"
  scan_mentions "${refs}"
  mv -f "${WORK}/owner-dirs" "${refs}.dirs" && printf '%s %s\n' "${full}" "${started}" >"${refs}.scan"
}

# Why a read ended: the exit status of find or xargs, and what it said.
scan_error() {
  if [ "$1" -eq 124 ]; then
    printf '%s in time' "$2"
  else
    printf '%s: %s' "$2" "$(only_vanished "${WORK}/errors" && echo "exit status $1" ||
      grep -vE ': (No such file or directory|Not a directory)$' "${WORK}/errors" | sed -n 1p)"
  fi
}

# Only for the report, so running out of time here blocks nothing.
scan_mentions() {
  local refs="$1"
  [ -s "${WORK}/mention-files" ] || { [ -f "${refs}.mentions" ] || : >"${refs}.mentions"; return; }
  if timeout "${MENTION_SECONDS}" xargs -0 -r cat -- <"${WORK}/mention-files" 2>/dev/null | store_hashes >"${WORK}/mentions" ||
    [ "${PIPESTATUS[0]}" -eq 123 ]; then
    touch "${refs}.mentions" && sort -u "${WORK}/mentions" "${refs}.mentions" >"${WORK}/merged" && mv -f "${WORK}/merged" "${refs}.mentions"
  else
    # Without the file the next run reads all of them again.
    rm -f "${refs}.mentions"
    MENTIONS_COMPLETE=false
  fi
}

# Every home on the machine, one per line: /home/*, /root, and the home of any
# login account elsewhere.
list_homes() {
  {
    find "${FICUS_HOST_ROOT}/home/" -mindepth 1 -maxdepth 1 \( -type d -o -type l \) -print | sed 's#//*#/#g'
    [ "${PIPESTATUS[0]}" -eq 0 ] || exit 1
    printf '%s\n' "${FICUS_HOST_ROOT}/root"
    awk -F: -v root="${FICUS_HOST_ROOT}" '$3 >= 1000 && $3 < 65534 && $6 ~ /^\/./ { print root $6 }' \
      "${FICUS_HOST_ROOT}/etc/passwd"
  } | sort -u
}

# The owner name of a home: its base name below /home, else the whole path with
# + for / (so two homes never share a name). owner_home is the inverse.
home_owner() {
  local path="${1#"${FICUS_HOST_ROOT}"}"
  case "${path#/home/}" in
    */*) printf '%s' "${path}" | tr / + ;;
    *) printf '%s' "${path#/home/}" ;;
  esac
}
owner_home() {
  case "$1" in
    +*) printf '%s' "${FICUS_HOST_ROOT}" && printf '%s' "$1" | tr + / ;;
    *) printf '%s' "${FICUS_HOST_ROOT}/home/$1" ;;
  esac
}

scan_homes() {
  local home name
  list_homes >"${WORK}/homes" || { incomplete 'the homes could not be listed'; return; }
  while IFS= read -r home; do
    # An account may have no home; a link that leads nowhere may be a missing disk.
    [ -d "${home}" ] || [ -L "${home}" ] || continue
    if scan_expired; then incomplete 'time ran out while reading homes'; return; fi
    name="$(home_owner "${home}")"
    case "${name}" in
      '' | *[!A-Za-z0-9._+@-]*) incomplete "unexpected home name ${home}"; continue ;;
    esac
    # /home is root's, so a link in it is the operator's.
    case "${name}" in
      box_*)
        set -- "${home}"
        [ ! -e "${BOX_TMP_ROOT}/${name}" ] || set -- "$@" "${BOX_TMP_ROOT}/${name}"
        read_owner false box "${name}" "$@" </dev/null
        ;;
      *) read_owner true home "${name}" "${home}" </dev/null ;;
    esac
  done <"${WORK}/homes"
}

scan_machine() {
  local dir
  set --
  for dir in etc usr/local opt srv; do
    [ ! -e "${FICUS_HOST_ROOT}/${dir}" ] && [ ! -L "${FICUS_HOST_ROOT}/${dir}" ] || set -- "$@" "${FICUS_HOST_ROOT}/${dir}"
  done
  [ "$#" -gt 0 ] || return 0
  read_owner true machine host "$@"
}

# The retention of box archives, a step of its own next to the package cleanup.
# Same names and age as prune_box_archives in box-provision.sh, which runs only
# when a box is removed. A dry run only counts.
prune_archives() {
  local expired
  [ -d "${ARCHIVE_DIR}" ] || return 0
  if "${DRY_RUN}"; then
    expired="$(find "${ARCHIVE_DIR}" -maxdepth 1 -type f -name 'box_*.tar.gz' -mtime "+${ARCHIVE_DAYS}" | wc -l | tr -d ' ')"
    log "box archives: DRY RUN ${expired} older than ${ARCHIVE_DAYS} days would be removed"
    return 0
  fi
  ARCHIVES_REMOVED="$(find "${ARCHIVE_DIR}" -maxdepth 1 -type f -name 'box_*.tar.gz' -mtime "+${ARCHIVE_DAYS}" -print -delete | wc -l | tr -d ' ')"
  log "box archives: removed ${ARCHIVES_REMOVED} older than ${ARCHIVE_DAYS} days"
}

# An archive never changes, so its unpacked content is read once.
scan_archives() {
  local file name refs stamp statuses
  [ ! -L "${ARCHIVE_DIR}" ] || { incomplete "${ARCHIVE_DIR} does not lead to a directory"; return; }
  [ -d "${ARCHIVE_DIR}" ] || return 0
  mkdir -p "${STATE_DIR}/refs/archive" || { incomplete 'state could not be written'; return; }
  find "${ARCHIVE_DIR}" -mindepth 1 -maxdepth 1 -type f >"${WORK}/archives" ||
    { incomplete 'the box archives could not be listed'; return; }
  while IFS= read -r file; do
    if scan_expired; then incomplete 'time ran out while reading box archives'; return; fi
    name="${file##*/}"
    case "${name}" in
      *[!A-Za-z0-9._+@-]*) incomplete "unexpected archive name ${file}"; continue ;;
    esac
    refs="${STATE_DIR}/refs/archive/${name}"
    stamp="$(stat -c '%s %Y' "${file}" 2>/dev/null)" || continue
    [ "$(cat "${refs}.scan" 2>/dev/null)" != "${stamp}" ] || continue
    timeout "$(scan_left)" zcat -f -- "${file}" 2>/dev/null </dev/null | store_hashes >"${WORK}/refs"
    statuses=("${PIPESTATUS[@]}")
    if [ "${statuses[1]}" -ne 0 ] || [ "${statuses[0]}" -ne 0 ]; then
      # Being written, or damaged. A damaged one keeps what could be read, but
      # does not hold up the machine once nothing can still be writing it.
      if scan_expired || [ "${statuses[1]}" -ne 0 ] || [ -n "$(find "${file}" -mmin -1440 2>/dev/null)" ]; then
        incomplete "box archive ${name} could not be read"
        continue
      fi
      log "box archive ${name} is damaged; keeping the packages named in its readable part"
    fi
    mv -f "${WORK}/refs" "${refs}" && printf '%s\n' "${stamp}" >"${refs}.scan" ||
      incomplete 'state could not be written'
  done <"${WORK}/archives"
}

# Forget owners that are gone: a box or home without a directory and an account,
# and a deleted archive. Their packages then become unused, and wait their days.
forget_removed_owners() {
  local kind entry name
  for kind in box home archive; do
    [ -d "${STATE_DIR}/refs/${kind}" ] || continue
    for entry in "${STATE_DIR}/refs/${kind}"/*.scan; do
      [ -e "${entry}" ] || continue
      name="${entry##*/}"
      name="${name%.scan}"
      if [ "${kind}" = archive ]; then
        [ ! -e "${ARCHIVE_DIR}/${name}" ] || continue
      else
        [ ! -e "$(owner_home "${name}")" ] || continue
        ! cut -d: -f1 "${FICUS_HOST_ROOT}/etc/passwd" | grep -Fxq -- "${name}" || continue
      fi
      rm -rf "${ROOTS_DIR:?}/${kind}/${name}"
      rm -f "${STATE_DIR}/refs/${kind}/${name}" "${STATE_DIR}/refs/${kind}/${name}.content" \
        "${STATE_DIR}/refs/${kind}/${name}.mentions" "${STATE_DIR}/refs/${kind}/${name}.dirs" "${entry}"
    done
  done
}

# ---------------------------------------------------------------------------
# The store and its roots
# ---------------------------------------------------------------------------

# db: one line per fact about the valid paths, by base name:
#   P <path> <size> <deriver or ->      R <path> <path it refers to>
read_store() {
  nix_store --dump-db >"${WORK}/dump" || return 1
  awk '
    function base(p) { sub(/^\/nix\/store\//, "", p); return p }
    BEGIN { field = 0 }
    field == 0 { path = base($0); field = 1; next }
    field == 1 { field = 2; next }
    field == 2 { size = $0; field = 3; next }
    field == 3 { deriver = $0 == "" ? "-" : base($0); field = 4; next }
    field == 4 {
      if (path !~ /^[0-9a-z]+-/ || size !~ /^[0-9]+$/ || $0 !~ /^[0-9]+$/) exit 3
      print "P", path, size, deriver
      left = $0; field = left > 0 ? 5 : 0; next
    }
    { print "R", path, base($0); if (--left == 0) field = 0 }
    END { if (field != 0) exit 3 }
  ' "${WORK}/dump" >"${WORK}/db" || return 1
  awk '$1 == "P" { print $2 }' "${WORK}/db" | sort -u >"${WORK}/valid"
  [ -s "${WORK}/valid" ] || return 1
  STORE_PATHS="$(wc -l <"${WORK}/valid" | tr -d ' ')"
  STORE_BYTES="$(awk '$1 == "P" { sum += $3 } END { printf "%.0f", sum }' "${WORK}/db")"
}

# add_roots <directory> <file of hashes>: one root per named package that exists.
# Prints the wanted link names to ${WORK}/wanted.
add_roots() {
  mkdir -p "$1" || return 1
  awk 'FILENAME == ARGV[1] { wanted[$1] = 1; next } substr($0, 1, 32) in wanted' "$2" "${WORK}/valid" >"${WORK}/wanted" || return 1
  find "$1" -mindepth 1 -maxdepth 1 -printf '%f\n' | sort >"${WORK}/present" || return 1
  comm -23 "${WORK}/wanted" "${WORK}/present" | sed 's#^#/nix/store/#' | xargs -r ln -s -t "$1" --
}

sync_roots() {
  local refs owner
  for refs in "${STATE_DIR}"/refs/*/*.scan; do
    [ -e "${refs}" ] || continue
    refs="${refs%.scan}"
    owner="${ROOTS_DIR}/${refs#"${STATE_DIR}/refs/"}"
    add_roots "${owner}" "${refs}" &&
      comm -13 "${WORK}/wanted" "${WORK}/present" | (cd "${owner}" && xargs -r rm -f --) ||
      incomplete "the GC roots in ${owner} could not be written"
  done
}

# Devbox writes a compiler and build tools into its saved environment without a
# root. A box can start using them while this runs, so the Devbox state of every
# box is read again right before each deletion. Only ever adds roots.
refresh_devbox_roots() {
  local home
  {
    cat "${WORK}/devbox-dirs"
    for home in "${FICUS_HOST_ROOT}"/home/*/.ficus/devbox/.devbox "${FICUS_HOST_ROOT}"/home/*/.ficus/toolchain/.devbox; do
      [ ! -d "${home}" ] || printf '%s\0' "${home}"
    done
  } | sort -z -u >"${WORK}/devbox-now"
  # shellcheck disable=SC2016  # expanded by the inner shell
  xargs -0 -r sh -c 'find "$@" -name virtenv -prune -o -type l -lname "/nix/store/*" -printf "%l\n" -o -type f -size -64M -exec cat {} +' sh \
    <"${WORK}/devbox-now" 2>"${WORK}/errors" | store_hashes >"${WORK}/now"
  local statuses=("${PIPESTATUS[@]}")
  [ "${statuses[1]}" -eq 0 ] && only_vanished "${WORK}/errors" || return 1
  add_roots "${ROOTS_DIR}/box/current-devbox" "${WORK}/now"
}

# ---------------------------------------------------------------------------
# What is unused
# ---------------------------------------------------------------------------

mb() { awk -v b="$1" 'BEGIN { printf "%.0f MB", b / 1048576 }'; }

# ${STATE_DIR}/unused: "<path> <first seen unused>". A path that was in use in
# any complete run starts again.
record_unused() {
  local time
  time="$(now)"
  : >"${WORK}/plan"
  nix_store --gc --print-dead 2>"${WORK}/errors" | sed -n 's#^/nix/store/##p' | sort -u >"${WORK}/dead"
  [ "${PIPESTATUS[0]}" -eq 0 ] || { log "$(tail -n 2 "${WORK}/errors" | tr '\n' ' ')"; return 1; }
  # What an incomplete run finds unused may be needed by what it could not read:
  # it is worth reporting, but does not count towards the days.
  if [ -z "${INCOMPLETE}" ]; then
    touch "${STATE_DIR}/unused" &&
      awk -v now="${time}" '
        # Not NR == FNR: the first file is empty on the first run.
        FILENAME == ARGV[1] { if ($2 ~ /^[0-9]+$/ && $2 <= now) seen[$1] = $2; next }
        { print $1, ($1 in seen) ? seen[$1] : now }
      ' "${STATE_DIR}/unused" "${WORK}/dead" >"${WORK}/unused" &&
      mv -f "${WORK}/unused" "${STATE_DIR}/unused" || return 1
    plan_deletion "${time}" || return 1
  fi

  UNUSED_PATHS="$(wc -l <"${WORK}/dead" | tr -d ' ')"
  awk 'NR == FNR { if ($1 == "P") size[$2] = $3; next } { print $1, size[$1] + 0 }' "${WORK}/db" "${WORK}/dead" >"${WORK}/dead-sizes"
  UNUSED_BYTES="$(awk '{ sum += $2 } END { printf "%.0f", sum }' "${WORK}/dead-sizes")"
  READY_BYTES="$(awk '{ sum += $2 } END { printf "%.0f", sum }' "${WORK}/plan")"

  [ -z "${INCOMPLETE}" ] ||
    log 'DRY RUN this run is INCOMPLETE: packages needed by what could not be read may be listed as unused'
  log "DRY RUN store: ${STORE_PATHS} paths, $(mb "${STORE_BYTES}")"
  log "DRY RUN unused: ${UNUSED_PATHS} paths, $(mb "${UNUSED_BYTES}"): not needed by any of $(count_owners box) box(es), $(count_owners home) other home(s), $(count_owners archive) box archive(s), the machine or a running process"
  log "DRY RUN would delete now: $(wc -l <"${WORK}/plan" | tr -d ' ') paths, $(mb "${READY_BYTES}"): unused for at least ${UNUSED_DAYS} day(s)"
  report_largest
}

# The 20 largest unused packages, all versions of a name together, and which homes
# mention one of them in a file that does not keep it (MENTION_FILES).
report_largest() {
  local file kind bytes paths name owners json
  for file in "${STATE_DIR}"/refs/*/*.mentions; do
    [ -e "${file}" ] || continue
    kind="${file%/*}"
    name="${file##*/}"
    sed "s#\$# ${kind##*/}/${name%.mentions}#" "${file}"
  done >"${WORK}/mentioned"
  awk '
    FILENAME == ARGV[1] { if (index(" " where[$1] ",", " " $2 ",") == 0) where[$1] = where[$1] (where[$1] ? ", " : "") $2; next }
    {
      name = substr($1, 34); sub(/-[0-9][^-]*.*$/, "", name); size[name] += $2; n[name]++
      count = split(where[substr($1, 1, 32)], homes, ", ")
      for (i = 1; i <= count; i++) if (!((name, homes[i]) in seen)) {
        seen[name, homes[i]] = 1
        if (++shown[name] <= 3) owners[name] = owners[name] (owners[name] ? "," : "") homes[i]
      }
    }
    END { for (name in size) printf "%.0f %d %s %s\n", size[name], n[name], name, (name in owners) ? owners[name] : "-" }
  ' "${WORK}/mentioned" "${WORK}/dead-sizes" | sort -rn | sed -n 1,20p >"${WORK}/largest"
  "${MENTIONS_COMPLETE}" || log 'DRY RUN not every file that could mention a package was read in time'
  while read -r bytes paths name owners; do
    if [ "${owners}" = - ]; then
      log "DRY RUN   $(mb "${bytes}") in ${paths} path(s): ${name}; no mention found in a home"
      json=''
    else
      log "DRY RUN   $(mb "${bytes}") in ${paths} path(s): ${name}; MENTIONED in ${owners}"
      json="\"$(printf '%s' "${owners}" | sed 's/,/","/g')\""
    fi
    LARGEST="${LARGEST:+${LARGEST},}{\"name\":\"${name}\",\"bytes\":${bytes},\"paths\":${paths},\"mentionedIn\":[${json}]}"
  done <"${WORK}/largest"
}

count_owners() { find "${STATE_DIR}/refs/$1" -name '*.scan' 2>/dev/null | wc -l | tr -d ' '; }

# ${WORK}/plan: "<path> <size>" for every path unused long enough, each one after
# all paths that refer to it. A path still referred to by one that stays, stays.
plan_deletion() {
  awk -v now="$1" -v wait="$((UNUSED_DAYS * 86400))" '
    FILENAME == ARGV[1] { if (now - $2 >= wait) { go[$1] = 1; list[++count] = $1 }; next }
    $1 == "P" {
      valid[$2] = 1; size[$2] = $3
      # Nix keeps the derivation of a package that stays, so it counts as a reference.
      if ($4 != "-" && $4 != $2) edge($2, $4)
      next
    }
    $1 == "R" && $2 != $3 { edge($2, $3) }
    function edge(from, to) { refs[from] = refs[from] " " to }
    END {
      for (path in valid) if (!(path in go)) stack[++top] = path
      while (top > 0) {
        path = stack[top--]
        n = split(refs[path], to, " ")
        for (i = 1; i <= n; i++) if (to[i] in go) { delete go[to[i]]; stack[++top] = to[i] }
      }
      for (path in go) {
        n = split(refs[path], to, " ")
        for (i = 1; i <= n; i++) if (to[i] in go) users[to[i]]++
      }
      for (c = 1; c <= count; c++) if (list[c] in go && !users[list[c]]) queue[++tail] = list[c]
      for (head = 1; head <= tail; head++) {
        path = queue[head]
        print path, size[path] + 0
        n = split(refs[path], to, " ")
        for (i = 1; i <= n; i++) if (to[i] in go && --users[to[i]] == 0) queue[++tail] = to[i]
      }
    }
  ' "${STATE_DIR}/unused" "${WORK}/db" >"${WORK}/plan"
}

# ---------------------------------------------------------------------------
# Deletion
# ---------------------------------------------------------------------------

# True while packages are being installed. The daemon forks one process per
# connection; a devbox command that changes packages may be between connections.
# An unreadable process list counts as busy.
installing() {
  ps -eo pid=,ppid=,comm=,args= >"${WORK}/processes" 2>/dev/null || return 0
  awk '
    $3 == "nix-daemon" { daemon[$1] = 1; parent[$1] = $2 }
    $3 ~ /^nix(-store|-env|-build|-channel)?$/ { busy = 1 }
    # Not `devbox run` or `devbox shell`: they stay for as long as what they
    # started, and their installation shows as a daemon connection.
    $3 == "devbox" && / (install|add|rm|update|global)( |$)/ { busy = 1 }
    END {
      for (pid in daemon) if (parent[pid] in daemon) busy = 1
      exit !busy
    }
  ' "${WORK}/processes"
}

disk_percent() { df -P "${FICUS_HOST_ROOT}/nix/store" | awk 'NR == 2 { sub(/%/, "", $5); print $5 }'; }

take_store_lock() {
  local until=$(($(now) + LOCK_WAIT_SECONDS))
  exec 8>>"${STORE_LOCK}" || return 1
  while :; do
    if flock -n -x 8; then
      installing || return 0
      # Never make box work wait while this only waits itself.
      flock -u 8
    fi
    [ "$(now)" -lt "${until}" ] && ! "${INTERRUPTED}" || return 1
    pause 15
  done
}

# A sleep that a signal ends.
pause() {
  sleep "$1" &
  CHILD=$!
  wait "${CHILD}" 2>/dev/null
  kill "${CHILD}" 2>/dev/null
  CHILD=''
}

# delete_batch <file of paths>. Nix deletes the paths that are still unused and
# stops at the first one that is not; the batch is then reduced to what it still
# lists as unused.
delete_batch() {
  local alive rc
  for _ in 1 2 3; do
    [ -s "$1" ] || return 0
    # exec: the signal in on_signal must reach Nix itself, not a shell around it.
    # shellcheck disable=SC2046  # store paths contain no spaces or patterns
    (exec env -u NIX_REMOTE -u NIX_CONFIG "${NIX_STORE}" --delete $(sed 's#^#/nix/store/#' "$1")) >"${WORK}/output" 2>&1 8>&- &
    CHILD=$!
    wait "${CHILD}"
    rc=$?
    # A signal ends the wait first; let Nix finish its own clean stop.
    ! "${INTERRUPTED}" || wait "${CHILD}" 2>/dev/null
    CHILD=''
    sed -n "s#^deleting '/nix/store/\\(.*\\)'\$#\\1#p" "${WORK}/output" >>"${WORK}/deleted"
    [ "${rc}" -ne 0 ] || return 0
    ! "${INTERRUPTED}" || return 1
    alive="$(sed -n "s#.*Cannot delete path '/nix/store/\\([^']*\\)' since it is still alive.*#\\1#p" "${WORK}/output" | head -n 1)"
    if [ -z "${alive}" ]; then
      log "nix-store --delete ended with ${rc}: $(tail -n 2 "${WORK}/output" | tr '\n' ' ')"
      return 2
    fi
    log "keeping ${alive} and what it needs: it came into use"
    REFUSED=true
    nix_store --gc --print-dead 2>/dev/null 8>&- | sed -n 's#^/nix/store/##p' | sort -u >"${WORK}/still-dead"
    [ "${PIPESTATUS[0]}" -eq 0 ] || return 2
    # Without the refused one in any case, so that every attempt is a smaller one.
    sort "$1" | comm -12 - "${WORK}/still-dead" | grep -Fxv -- "${alive}" >"$1.next"
    mv -f "$1.next" "$1" || return 2
  done
  return 0
}

# Prints nothing; sets RESULT.
delete_unused() {
  local until batch rc
  until=$(($(now) + DELETE_SECONDS))
  REFUSED=false
  : >"${WORK}/deleted"
  awk -v max_bytes="${BATCH_BYTES}" -v max_paths="${BATCH_PATHS}" -v dir="${WORK}" '
    BEGIN { batch = 1000000 }
    n > 0 && (n >= max_paths || bytes + $2 > max_bytes) { close(dir "/batch." batch); batch++; n = 0; bytes = 0 }
    { print $1 > (dir "/batch." batch); n++; bytes += $2 }
  ' "${WORK}/plan" || { RESULT=failed; return; }
  RESULT=cleaned
  for batch in "${WORK}"/batch.*[0-9]; do
    if "${INTERRUPTED}"; then RESULT=interrupted; break; fi
    if [ "$(now)" -ge "${until}" ]; then RESULT=partial; break; fi
    if installing; then
      log 'stopping: packages are being installed'
      RESULT=partial
      break
    fi
    if ! refresh_devbox_roots; then RESULT=failed; break; fi
    delete_batch "${batch}"
    rc=$?
    if [ "${rc}" -eq 1 ]; then RESULT=interrupted; break; fi
    if [ "${rc}" -ne 0 ]; then RESULT=failed; break; fi
  done
  [ "${RESULT}" != cleaned ] || ! "${REFUSED}" || RESULT=partial
  local freed paths
  sort -u "${WORK}/deleted" >"${WORK}/deleted-paths"
  paths="$(wc -l <"${WORK}/deleted-paths" | tr -d ' ')"
  freed="$(awk 'NR == FNR { size[$1] = $2; next } { sum += size[$1] } END { printf "%.0f", sum }' "${WORK}/plan" "${WORK}/deleted-paths")"
  log "deleted ${paths} paths, $(mb "${freed}")"
  if [ "${paths}" -gt 0 ]; then
    printf '%s %s %s\n' "$(now)" "${freed}" "${paths}" >"${STATE_DIR}/last-cleanup"
    STORE_BYTES="$(awk -v a="${STORE_BYTES}" -v b="${freed}" 'BEGIN { printf "%.0f", a - b }')"
    STORE_PATHS=$((STORE_PATHS - paths))
    UNUSED_BYTES="$(awk -v a="${UNUSED_BYTES}" -v b="${freed}" 'BEGIN { printf "%.0f", (a > b ? a - b : 0) }')"
    UNUSED_PATHS=$((UNUSED_PATHS > paths ? UNUSED_PATHS - paths : 0))
    READY_BYTES="$(awk -v a="${READY_BYTES}" -v b="${freed}" 'BEGIN { printf "%.0f", (a > b ? a - b : 0) }')"
  fi
}

# ---------------------------------------------------------------------------
# Status and main
# ---------------------------------------------------------------------------

# The file Core reads with the disk usage (parseNixStoreStatus in
# apps/core/src/services/storage/nix-store.ts), through sudo. Only root may read
# it: the reasons for an incomplete run name paths inside homes, which boxes must
# not see of each other. The mode is the configured one, also in a manual dry run.
write_status() {
  local at=null freed=null paths=null count bytes
  [ ! -f "${STATE_DIR}/last-cleanup" ] || read -r at freed paths <"${STATE_DIR}/last-cleanup"
  count="$(find "${ARCHIVE_DIR}" -maxdepth 1 -type f 2>/dev/null | wc -l | tr -d ' ')"
  bytes="$(find "${ARCHIVE_DIR}" -maxdepth 1 -type f -printf '%s\n' 2>/dev/null | awk '{ sum += $1 } END { printf "%.0f", sum }')"
  printf '{"version":1,"mode":"%s","result":"%s","checkedAt":%s,"storeBytes":%s,"storePaths":%s,"unusedBytes":%s,"unusedPaths":%s,"readyBytes":%s,"lastCleanupAt":%s,"lastCleanupBytes":%s,"lastCleanupPaths":%s,"archives":%s,"archiveBytes":%s,"archivesRemoved":%s,"incompleteCount":%s,"incomplete":[%s],"mentionsComplete":%s,"largest":[%s]}\n' \
    "${MODE}" "$1" "$(now)" "${STORE_BYTES}" "${STORE_PATHS}" "${UNUSED_BYTES}" "${UNUSED_PATHS}" "${READY_BYTES}" \
    "${at}" "${freed}" "${paths}" "${count}" "${bytes}" "${ARCHIVES_REMOVED}" \
    "${INCOMPLETE_COUNT}" "${INCOMPLETE}" "${MENTIONS_COMPLETE}" "${LARGEST}" >"${STATUS_FILE}.new" &&
    chmod 0600 "${STATUS_FILE}.new" && mv -f "${STATUS_FILE}.new" "${STATUS_FILE}"
  log "result: $1"
}

# Sets RESULT.
run() {
  read_store || { RESULT=failed; log 'the Nix database could not be read'; return; }
  : >"${WORK}/devbox-dirs"
  scan_machine
  scan_homes
  scan_archives
  if "${INTERRUPTED}"; then RESULT=interrupted; return; fi
  # Without a complete picture nothing is forgotten, recorded as unused or deleted,
  # but the report is still made.
  [ -n "${INCOMPLETE}" ] || forget_removed_owners
  sync_roots
  # What earlier refreshes added is in the roots of its box by now.
  [ -n "${INCOMPLETE}" ] || rm -rf "${ROOTS_DIR:?}/box/current-devbox"
  refresh_devbox_roots || incomplete 'the Devbox state could not be read'
  record_unused || { RESULT=failed; return; }
  if "${INTERRUPTED}"; then RESULT=interrupted; return; fi
  if [ -n "${INCOMPLETE}" ]; then RESULT=incomplete; return; fi
  "${MANUAL}" || now >"${STATE_DIR}/last-check"

  RESULT=dry-run
  if "${DRY_RUN}" || [ ! -s "${WORK}/plan" ]; then return; fi
  local percent
  percent="$(disk_percent)"
  case "${percent}" in '' | *[!0-9]*) RESULT=failed; log 'the disk usage could not be read'; return ;; esac
  if [ "${percent}" -lt "${DISK_PERCENT}" ]; then
    log "the disk is ${percent}% full; deleting starts at ${DISK_PERCENT}%"
    RESULT=below-threshold
    return
  fi
  if awk -v ready="${READY_BYTES}" -v min="${MIN_MB}" 'BEGIN { exit !(ready < min * 1048576) }'; then
    RESULT=too-little
    return
  fi
  # From here on an early end is retried at the next timer, not the next day.
  rm -f "${STATE_DIR}/last-check"
  take_store_lock || { RESULT=busy; ! "${INTERRUPTED}" || RESULT=interrupted; return; }
  delete_unused
  flock -u 8
  [ "${RESULT}" != cleaned ] || now >"${STATE_DIR}/last-check"
}

main() {
  case "${1:-}" in
    '') ;;
    --dry-run)
      DRY_RUN=true
      MANUAL=true
      ;;
    *) echo 'usage: nix-store-cleanup.sh [--dry-run]' >&2; return 2 ;;
  esac
  [ "$#" -le 1 ] || { echo 'usage: nix-store-cleanup.sh [--dry-run]' >&2; return 2; }
  case "${MODE}" in
    auto) ;;
    off) log 'switched off by FICUS_NIX_CLEANUP_MODE'; return 0 ;;
    *) DRY_RUN=true ;; # dry-run, and anything unknown
  esac
  # Box work ends a deletion by stopping the service, so only the service deletes.
  if ! "${MANUAL}" && [ "${FICUS_NIX_CLEANUP_SERVICE:-}" != 1 ]; then
    log 'use --dry-run, or: systemctl start ficus-nix-store-cleanup.service'
    return 2
  fi
  [ "$(id -u)" -eq 0 ] || { log 'must run as root'; return 2; }
  [ -x "${NIX_STORE}" ] || { log 'Nix is not installed'; return 0; }
  [ -d "${STATE_DIR%/*}" ] || install -d -m 0755 "${STATE_DIR%/*}" || return 1
  mkdir -p "${STATE_DIR}/refs" "${ROOTS_DIR}" || return 1
  chmod 0700 "${STATE_DIR}" && chmod 0755 "${ROOTS_DIR}" || return 1
  exec 7>>"${STATE_DIR}/lock" || return 1
  flock -n -x 7 || { log 'already running'; return 0; }
  local last
  last="$(epoch "$(cat "${STATE_DIR}/last-check" 2>/dev/null)")"
  if ! "${MANUAL}" && [ "${last}" -le "$(now)" ] && [ "$(($(now) - last))" -lt "${CHECK_INTERVAL_SECONDS}" ]; then
    log 'checked less than a day ago'
    return 0
  fi
  # find is given real paths. A link that leads nowhere stays one: see scan_archives.
  [ ! -d "${ARCHIVE_DIR}" ] || ARCHIVE_DIR="$(readlink -f "${ARCHIVE_DIR}")" || return 1
  [ ! -d "${CACHE_DIR}" ] || CACHE_DIR="$(readlink -f "${CACHE_DIR}")" || return 1
  WORK="${STATE_DIR}/work"
  rm -rf "${WORK}" && mkdir "${WORK}" || return 1
  trap on_signal TERM INT HUP
  trap 'rm -rf "${WORK}"' EXIT
  SCAN_UNTIL=$(($(now) + SCAN_SECONDS))
  RESULT=failed
  prune_archives
  run
  write_status "${RESULT}"
  [ "${RESULT}" != failed ]
}

# Sourced by the tests: define the functions and run nothing.
if (return 0 2>/dev/null); then return 0; fi
main "$@"
