#!/usr/bin/env bash
# box-home.root.test.sh — what box-provision.sh does in a box's home, with real
# users: root provisions, the box user owns its home, a second box looks on.
# Whatever stands at a path the script needs, before or during a run, files
# outside the home stay as they are and the box ends up usable.
#
# Creates and deletes accounts, so it needs root on a DISPOSABLE Linux host or
# container. Never run it on a shared or live machine:
#   sudo FICUS_TEST_DISPOSABLE_ROOT=1 bash scripts/machine/box-home.root.test.sh
set -euo pipefail

if [ "${FICUS_TEST_DISPOSABLE_ROOT:-}" != 1 ] || [ "$(id -u)" != 0 ]; then
  echo 'Requires root on an explicitly opted-in disposable host' >&2
  exit 2
fi
if getent passwd | grep -q '^box_'; then
  echo 'Existing box accounts: refusing host' >&2
  exit 2
fi

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd)
BOX=box_0123456789ab
OTHER=box_ba9876543210
H=/home/$BOX
SECRET=EXECUTOR_AUTH_TOKEN=synthetic-value-1f0c
W=$(mktemp -d)
chmod 755 "$W"
# Readable by every user, as /opt/ficus/bin/box-provision.sh is on a machine.
TARGET="$W/box-provision.sh"
install -m 0755 "$SCRIPT_DIR/box-provision.sh" "$TARGET"
# Everything above the lock and the dispatch, to call one step at a time.
awk '/^# ExecStartPre cache preparation and Docker recovery are unprivileged and do$/ { found = 1; exit } { print } END { exit !found }' \
  "$TARGET" >"$W/steps.sh"

PASS=0 FAIL=0
expect_eq() { # DESCRIPTION ACTUAL EXPECTED
  if [[ $2 == "$3" ]]; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    printf 'FAIL: %s — expected %q, got %q\n' "$1" "$3" "$2" >&2
  fi
}

cleanup() {
  pkill -KILL -u "$BOX" 2>/dev/null || true
  pkill -KILL -u "$OTHER" 2>/dev/null || true
  sleep 0.2
  userdel -r "$BOX" >/dev/null 2>&1 || true
  userdel -r "$OTHER" >/dev/null 2>&1 || true
  rm -rf -- "$W"
}
trap cleanup EXIT

useradd --create-home --shell /bin/bash "$BOX"
useradd --create-home --shell /bin/bash "$OTHER"
chmod 755 /home

# What must never change: a root file, a root directory, another box's file.
OUT=$W/outside
fresh() {
  rm -rf -- "$OUT" "$W/host" "$H"
  mkdir -p "$OUT/dir" "$W/host/run"
  echo root-only >"$OUT/file"
  echo inside >"$OUT/dir/server.env"
  chmod 600 "$OUT/file" "$OUT/dir/server.env"
  # Writable by the box, so that only following a link into it can show.
  mkdir -m 777 "$OUT/open"
  install -d -o "$BOX" -g "$BOX" -m 755 "$H"
}
outside() { # Everything outside the home, with owners, modes and contents.
  (cd "$OUT" && find . -printf '%p %y %U:%G %m\n' | sort && find . -type f -exec sha256sum {} + | sort)
}
as_box() { (cd / && runuser -u "$BOX" -- bash -c "$1"); }
write_env() { # MODE [CONTENT]
  RC=0
  printf '%s\n' "${2:-$SECRET}" |
    FICUS_HOST_ROOT="$W/host" bash "$TARGET" --unix-user "$BOX" --unit-mode "$1" --write-server-env >"$W/out" 2>&1 || RC=$?
}
step() { # MODE COMMANDS...
  RC=0
  FICUS_HOST_ROOT="$W/host" bash -c 'steps=$1 mode=$2 commands=$3 box=$4
    set -- --unix-user "$box" --unit-mode "$mode" --port 50100
    source "$steps"
    eval "$commands"' step "$W/steps.sh" "$1" "$2" "$BOX" >"$W/out" 2>&1 || RC=$?
}
describe() { stat -c '%F %U %a %h' "$1" 2>/dev/null || echo missing; }
prepare_copies() { install -d -m 0700 "$W/host/var/lib/ficus/box-tmp/$BOX"; }
COPY=$W/host/var/lib/ficus/box-tmp/$BOX/server.env

# --- server.env, whatever its path is beforehand -------------------------------
for mode in user system; do
  for state in nothing file link hard-link directory missing-parent linked-parent open-parent file-parent \
    root-file closed-parent foreign-home; do
    fresh
    prepare_copies
    before=$(outside)
    [ "$state" = missing-parent ] || as_box 'mkdir -m 700 ~/.ficus'
    case "$state" in
      file) as_box 'echo old >~/.ficus/server.env' ;;
      link) as_box "ln -s '$OUT/file' ~/.ficus/server.env" ;;
      # Made by root: the kernel setting that keeps a box from making one is not relied on.
      hard-link) ln "$OUT/file" "$H/.ficus/server.env" ;;
      directory) as_box 'mkdir -p ~/.ficus/server.env/full' ;;
      linked-parent) as_box "rmdir ~/.ficus; ln -s '$OUT/dir' ~/.ficus" ;;
      open-parent) as_box "rmdir ~/.ficus; ln -s '$OUT/open' ~/.ficus" ;;
      file-parent) as_box 'rmdir ~/.ficus; echo x >~/.ficus' ;;
      # An older Core left this when its second command did not run.
      root-file) install -m 0600 /dev/null "$H/.ficus/server.env" ;;
      closed-parent) as_box 'chmod 000 ~/.ficus' ;;
      foreign-home) chown "$OTHER" "$H"; chmod 000 "$H" ;;
    esac
    write_env "$mode"
    expect_eq "$mode server.env over $state: succeeds" "$RC" 0
    expect_eq "$mode server.env over $state: nothing outside the home changed" "$(outside)" "$before"
    expect_eq "$mode server.env over $state: a private file of the box" "$(describe "$H/.ficus/server.env")" "regular file $BOX 600 1"
    expect_eq "$mode server.env over $state: the content" "$(as_box 'cat ~/.ficus/server.env')" "$SECRET"
    expect_eq "$mode server.env over $state: a real private directory" "$(stat -c '%F %U %a' "$H/.ficus")" "directory $BOX 700"
    expect_eq "$mode server.env over $state: the home is closed" "$(stat -c '%U %a' "$H")" "$BOX 700"
    expect_eq "$mode server.env over $state: no temporary file stays" "$(find "$H" "$W/host/var" \( -name '.ficus-write.*' -o -name '*.tmp.*' \) | wc -l)" 0
    if [ "$mode" = system ]; then
      expect_eq "system server.env over $state: PID1's copy" "$(describe "$COPY") $(cat "$COPY")" "regular file root 600 1 $SECRET"
    else
      expect_eq "user server.env over $state: no copy" "$(describe "$COPY")" missing
    fi
    expect_eq "$mode server.env over $state: the content is in no message" "$(grep -c synthetic-value "$W/out" || true)" 0
  done
done

# What was in the way is kept.
fresh
as_box 'mkdir -p ~/.ficus/server.env; echo mine >~/.ficus/server.env/notes'
write_env user
expect_eq 'an obstructing directory is kept under another name' "$(cat "$H"/.ficus/server.env.replaced-*/notes)" mine

fresh
as_box 'mkdir ~/.ficus; echo old >~/.ficus/server.env'
RC=0
FICUS_HOST_ROOT="$W/host" bash "$TARGET" --unix-user "$BOX" --unit-mode user --write-server-env </dev/null >"$W/out" 2>&1 || RC=$?
expect_eq 'an empty transfer fails and keeps the environment' "$RC $(cat "$H/.ficus/server.env")" '1 old'
RC=0
FICUS_HOST_ROOT="$W/host" bash "$TARGET" --unix-user root --unit-mode user --write-server-env <<<x >"$W/out" 2>&1 || RC=$?
expect_eq 'only a box account is ever written to' "$RC" 2

# --- the other provisioning steps ----------------------------------------------
STEPS='home=$(user_home); claim_box_home "$home"; reconcile_unit_mode; ensure_dirs "$home"; write_host_env; seed_unit_server_env; install_unit "$home"'
units=.config/systemd/user
for state in nothing links files directories foreign; do
  fresh
  prepare_copies
  before=$(outside)
  case "$state" in
    links) as_box "ln -s '$OUT/open' ~/.private; ln -s '$OUT/open' ~/workspace; ln -s '$OUT/dir' ~/.config; mkdir ~/.ficus; ln -s '$OUT/file' ~/.ficus/host.env" ;;
    files) as_box 'touch ~/.private ~/workspace ~/.ficus; mkdir -p ~/.config/systemd; touch ~/.config/systemd/user' ;;
    directories) as_box "mkdir -p ~/.ficus/host.env/x ~/$units/ficus-sandbox-server.service/x ~/$units/ficus-sandbox-server.socket/x" ;;
    foreign) mkdir "$H/.private" "$H/workspace" "$H/.ficus"; echo kept >"$H/workspace/work"; chmod 700 "$H/workspace" ;;
  esac
  step user "$STEPS"
  expect_eq "provisioning over $state: succeeds" "$RC" 0
  expect_eq "provisioning over $state: nothing outside the home changed" "$(outside)" "$before"
  for want in '.private directory 700' '.ficus directory 700' 'workspace directory 755' "$units directory 700" \
    '.ficus/host.env regular_file 644' "$units/ficus-sandbox-server.service regular_file 644" \
    "$units/ficus-sandbox-server.socket regular_file 644" "$units/ficus-sandbox-server-proxy.service regular_file 644"; do
    read -r name kind perm <<<"$want"
    expect_eq "provisioning over $state: $name" "$(stat -c '%F %U %a' "$H/$name" 2>&1 | sed 's/regular file/regular_file/')" "$kind $BOX $perm"
  done
  [ "$state" != foreign ] || expect_eq 'a directory left to root is handed back with its content' "$(as_box 'cat ~/workspace/work')" kept
done

# A box may keep a needed directory elsewhere in its own home.
fresh
as_box 'mkdir -p ~/dotfiles/config ~/data; echo work >~/data/file; ln -s dotfiles/config ~/.config; ln -s data ~/workspace'
step user "$STEPS"
expect_eq 'links inside the home stay' "$RC $(readlink "$H/.config") $(readlink "$H/workspace") $(cat "$H/workspace/file")" '0 dotfiles/config data work'
expect_eq 'links inside the home are written through' "$(describe "$H/dotfiles/config/systemd/user/ficus-sandbox-server.service")" "regular file $BOX 644 1"

# Changing the unit mode removes the old units, whatever they are by then.
fresh
prepare_copies
as_box "mkdir -p ~/$units/ficus-sandbox-server.service; ln -s '$OUT/file' ~/$units/ficus-sandbox-server.socket"
before=$(outside)
step system 'sysu() { :; }; systemctl() { :; }; loginctl() { :; }; timeout() { case "$*" in *systemctl*) ;; *) command timeout "$@" ;; esac; }
mkdir -p "$SYSTEMD_SYSTEM_DIR"; claim_box_home "$(user_home)"; reconcile_unit_mode'
expect_eq 'leaving user mode over a directory and a link succeeds' "$RC" 0
expect_eq 'leaving user mode removes the unit names' "$(cd "$H/$units" && ls -A | sed 's/replaced-.*/replaced/')" ficus-sandbox-server.service.replaced
expect_eq 'leaving user mode changes nothing outside the home' "$(outside)" "$before"

# A system box of an older Core keeps its environment until Core sends the next.
fresh
prepare_copies
as_box 'mkdir -m 700 ~/.ficus; echo OLD=1 >~/.ficus/server.env'
step system 'seed_unit_server_env'
expect_eq 'first provision after an older Core: the environment carries over' "$RC $(cat "$COPY") $(stat -c '%U %a' "$COPY")" '0 OLD=1 root 600'
rm "$COPY"
as_box "rm ~/.ficus/server.env; ln -s '$OUT/file' ~/.ficus/server.env"
step system 'seed_unit_server_env'
expect_eq 'a link is not carried over, and does not fail the provision' "$RC $(describe "$COPY")" '0 missing'
as_box 'rm ~/.ficus/server.env; mkfifo ~/.ficus/server.env'
step system 'seed_unit_server_env'
expect_eq 'a pipe neither blocks nor fails the provision' "$RC $(describe "$COPY")" '0 missing'

# The box cannot hold a run up, or keep its locks.
step user 'BOX_COMMAND_TIMEOUT=1 run_as_box bash -c "kill -STOP \$\$"'
expect_eq 'a stopped command of the box is ended' "$([ "$RC" != 0 ] && echo ended)" ended
step user 'exec 200>"$FICUS_HOST_ROOT/lock"; run_as_box bash -c "[ ! -e /proc/self/fd/200 ]"'
expect_eq 'a command of the box does not inherit the lock' "$RC" 0

# --- restores -------------------------------------------------------------------
mkdir -p "$W/src/workspace/sub" "$W/src/.private"
echo restored >"$W/src/workspace/sub/file"
chmod 555 "$W/src/workspace/sub"
echo secret >"$W/src/.private/key"
chmod 640 "$W/src/.private/key"
tar czf "$W/state.tar.gz" -C "$W/src" workspace .private
chmod 600 "$W/state.tar.gz"
ID=11111111-1111-4111-8111-111111111111
restore() { # ARCHIVE
  RC=0
  FICUS_HOST_ROOT="$W/host" bash "$TARGET" --unix-user "$BOX" --restore "$1" >"$W/out" 2>&1 || RC=$?
}
restore_stream() {
  RC=0
  FICUS_HOST_ROOT="$W/host" bash "$TARGET" --unix-user "$BOX" --restore-stream --codec gzip \
    --state-dirs 'workspace .private' --staging-id "$ID" <"$W/state.tar.gz" >"$W/out" 2>&1 || RC=$?
}
for state in nothing links twice foreign; do
  fresh
  before=$(outside)
  case "$state" in
    links) as_box "ln -s '$OUT/open' ~/workspace; mkdir ~/.private; ln -s '$OUT/file' ~/.private/key" ;;
    twice) restore "$W/state.tar.gz" ;;
    foreign) mkdir -p "$H/workspace/sub"; echo old >"$H/workspace/sub/file" ;;
  esac
  restore "$W/state.tar.gz"
  expect_eq "restore over $state: succeeds" "$RC" 0
  expect_eq "restore over $state: nothing outside the home changed" "$(outside)" "$before"
  expect_eq "restore over $state: content, owner and modes" \
    "$(cat "$H/workspace/sub/file") $(stat -c '%U:%a' "$H/workspace" "$H/workspace/sub" "$H/.private" "$H/.private/key" | paste -sd' ')" \
    "restored $BOX:755 $BOX:555 $BOX:700 $BOX:640"
done
fresh
as_box 'mkdir ~/workspace; echo current >~/workspace/file'
head -c 150 "$W/state.tar.gz" >"$W/cut.tar.gz"
restore "$W/cut.tar.gz"
expect_eq 'a damaged archive is refused and changes nothing' "$([ "$RC" != 0 ] && echo refused) $(ls -A "$H") $(cat "$H/workspace/file")" 'refused workspace current'

for state in nothing linked-parent linked-staging root-parent; do
  fresh
  before=$(outside)
  case "$state" in
    linked-parent) as_box "ln -s '$OUT/open' ~/.ficus-migrate" ;;
    linked-staging) as_box "mkdir ~/.ficus-migrate; ln -s '$OUT/open' ~/.ficus-migrate/$ID" ;;
    root-parent) mkdir -p "$H/.ficus-migrate/$ID" ;;
  esac
  restore_stream
  expect_eq "streamed restore over $state: succeeds" "$RC" 0
  expect_eq "streamed restore over $state: nothing outside the home changed" "$(outside)" "$before"
  expect_eq "streamed restore over $state: content, owner and modes" \
    "$(cat "$H/.ficus-migrate/$ID/workspace/sub/file") $(cd "$H/.ficus-migrate/$ID" && stat -c '%U:%a' workspace workspace/sub .private .private/key | paste -sd' ')" \
    "restored $BOX:755 $BOX:555 $BOX:700 $BOX:640"
done

# --- paths that change while the script runs ------------------------------------
# A process of the box keeps replacing the file and its directory for as long as
# root provisions; another box keeps looking for the content.
fresh
prepare_copies
before=$(outside)
as_box "mkdir -m 700 ~/.ficus"
runuser -u "$BOX" -- bash -c 'cd ~; while :; do
  ln -sfn "$1/file" .ficus/server.env; ln -sfn "$1/file" .ficus/host.env
  rm -rf .ficus/server.env; mkdir -p .ficus/server.env/x
  mv .ficus away; ln -s "$1/dir" .ficus; rm -f .ficus
  rm -rf .ficus; mkdir -p .ficus; rm -rf away .ficus.replaced-*
done' replace "$OUT" >/dev/null 2>&1 &
runuser -u "$OTHER" -- bash -c 'cd /; while :; do
  cat "$1"/.ficus/server.env "$1"/.ficus/.ficus-write.* "$2" 2>/dev/null
  cat /proc/[0-9]*/cmdline 2>/dev/null | tr "\0" "\n" | grep "synthetic[-]value"
done' look "$H" "$COPY" >"$W/seen" 2>/dev/null &
completed=0
for _ in $(seq 1 60); do
  write_env system
  [ "$RC" = 0 ] && completed=$((completed + 1))
  step user 'ensure_dirs "$(user_home)" && write_host_env' || true
done
pkill -KILL -u "$BOX" || true
pkill -KILL -u "$OTHER" || true
wait 2>/dev/null || true
echo "note: ${completed} of 60 environment writes completed while the paths kept changing"
expect_eq 'changing paths: nothing outside the home changed' "$(outside)" "$before"
expect_eq 'changing paths: another box saw no content' "$(cat "$W/seen")" ''
write_env system
expect_eq 'changing paths: the next run repairs the box' "$RC $(describe "$H/.ficus/server.env")" "0 regular file $BOX 600 1"

echo "${PASS} passed, ${FAIL} failed"
[ "$FAIL" = 0 ]
