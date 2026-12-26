#!/usr/bin/env bash
# box-home.root.test.sh — what box-provision.sh does in a box's home, with real
# users: root provisions, the box user owns its home, a second box looks on.
# Whatever stands at a path the script needs, before or during a run, files
# outside the home stay as they are and the box ends up usable.
#
# Creates and deletes accounts, so it needs root on a DISPOSABLE Linux host or
# container. Never run it on a shared or live machine:
#   sudo FICUS_TEST_DISPOSABLE_ROOT=1 bash scripts/machine/box-home.root.test.sh
# In a container, start it with an init process (docker run --init): without one,
# ended processes stay behind as zombies and the removal cases fail.
set -euo pipefail

if [ "${FICUS_TEST_DISPOSABLE_ROOT:-}" != 1 ] || [ "$(id -u)" != 0 ]; then
  echo 'Requires root on an explicitly opted-in disposable host' >&2
  exit 2
fi
if getent passwd | grep -q '^box_'; then
  echo 'Existing box accounts: refusing host' >&2
  exit 2
fi

for tool in systemctl dockerd-rootless-setuptool.sh; do
  [ ! -e "/usr/local/bin/$tool" ] || { echo "/usr/local/bin/$tool exists: refusing host" >&2; exit 2; }
done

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
  while umount -l "$H/.ficus" 2>/dev/null || umount -l "$H" 2>/dev/null; do :; done
  pkill -KILL -u "$OTHER" 2>/dev/null || true
  sleep 0.2
  userdel -r "$BOX" >/dev/null 2>&1 || true
  userdel -r "$OTHER" >/dev/null 2>&1 || true
  rm -f /usr/local/bin/systemctl /usr/local/bin/dockerd-rootless-setuptool.sh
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
  # The box's processes and mounts are real, unlike the rest of this host.
  ln -s /proc "$W/host/proc"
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
    settle_box_pause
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

for state in nothing linked-parent linked-staging root-parent twice; do
  fresh
  before=$(outside)
  case "$state" in
    linked-parent) as_box "ln -s '$OUT/open' ~/.ficus-migrate" ;;
    linked-staging) as_box "mkdir ~/.ficus-migrate; ln -s '$OUT/open' ~/.ficus-migrate/$ID" ;;
    root-parent) mkdir -p "$H/.ficus-migrate/$ID" ;;
    # Unpacks a read-only directory, which the second run has to clear.
    twice) restore_stream ;;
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
expect_eq 'changing paths: every run completes all the same' "$completed" 60
expect_eq 'changing paths: nothing outside the home changed' "$(outside)" "$before"
expect_eq 'changing paths: another box saw no content' "$(cat "$W/seen")" ''
write_env system
expect_eq 'changing paths: the next run repairs the box' "$RC $(describe "$H/.ficus/server.env")" "0 regular file $BOX 600 1"

# --- processes of the box that get in the way ------------------------------------
state_of() { sed -n 's/^State:[[:space:]]*\(.\).*/\1/p' "/proc/$1/status" 2>/dev/null; }
# A process of the box that pauses whatever else starts to run as the box.
pause_others() {
  runuser -u "$BOX" -- bash -c 'cd /; while :; do for d in /proc/[0-9]*; do
    [ "$d" != "/proc/$$" ] && [ -O "$d" ] && [ "$(tr "\0" " " <"$d/cmdline")" != "sleep 7777 " ] && kill -STOP "${d#/proc/}"
  done; done' >/dev/null 2>&1 &
  sleep 0.5
}
fresh
prepare_copies
runuser -u "$BOX" -- sleep 7777 &
sleep 0.2
work=$(pgrep -u "$BOX" -x sleep)
write_env system
expect_eq 'a run without trouble pauses nothing' "$RC $(state_of "$work") $(grep -c 'paused' "$W/out" || true)" '0 S 0'
# Not through runuser, which would stop with it.
setpriv --reuid "$BOX" --regid "$BOX" --init-groups bash -c 'kill -STOP $$; sleep 1' &
sleep 0.2
own_pause=$(pgrep -u "$BOX" -x bash)
pause_others
started=$SECONDS
for run in 1 2 3; do
  write_env system "RUN=$run"
  expect_eq "a process that pauses commands, run $run: succeeds" "$RC $(cat "$H/.ficus/server.env")" "0 RUN=$run"
done
expect_eq 'a process that pauses commands: the runs stay within the time Core allows' "$((SECONDS - started < 300))" 1
step user "$STEPS"
expect_eq 'a process that pauses commands: every home step succeeds' "$RC" 0
rm -f "$H/$units/sockets.target.wants/ficus-sandbox-server.socket"
as_box_quiet() { setpriv --reuid "$BOX" --regid "$BOX" --init-groups "$@" >/dev/null 2>&1; }
cat >"$W/deferred.sh" <<'DEFERRED'
DEFER_SOCKET_START=true
restart_user_manager() { :; }
process_tmp_private() { :; }
unit_main_pid() { echo 1; }
convert_user_manager x
DEFERRED
mkdir -p "$H/$units/sockets.target.wants"
ln -s ../ficus-sandbox-server.socket "$H/$units/sockets.target.wants/ficus-sandbox-server.socket"
chown -hR "$BOX:$BOX" "$H/$units/sockets.target.wants"
step user "source $W/deferred.sh"
expect_eq 'a process that pauses commands: a deferred start clears its link' \
  "$RC $(ls -A "$H/$units/sockets.target.wants")" '0 '
# The setup tool takes a second, like the real one. Everything around it that
# needs a real systemd or Docker is left out.
printf '#!/bin/bash\numask 022\nsleep 1\nmkdir -p ~/.config/systemd/user\nprintf "[Service]\\nExecStart=/usr/bin/dockerd-rootless.sh\\n" >~/.config/systemd/user/docker.service\n' \
  >/usr/local/bin/dockerd-rootless-setuptool.sh
chmod 755 /usr/local/bin/dockerd-rootless-setuptool.sh
cat >"$W/docker.sh" <<'DOCKER'
verify_box_cgroup() { :; }
ensure_subid_range() { :; }
docker_containment_failure() { echo "containment: $1"; }
reload_docker_dropin() { :; }
sysu() { :; }
verify_docker_cgroup() { :; }
docker_running_with_stale_flags() { return 1; }
unit_main_pid() { echo 0; }
provision_docker
DOCKER
for run in 1 2; do
  rm -f "$H/$units/docker.service"
  started=$SECONDS
  step user "source $W/docker.sh"
  expect_eq "a process that pauses commands, run $run: the Docker unit is installed" "$RC $(describe "$H/$units/docker.service")" "0 regular file $BOX 644 1"
  expect_eq "a process that pauses commands, run $run: Docker leaves time for the rest" "$((SECONDS - started < 120))" 1
done
# The same when it starts only after the home steps, so that the tool itself is
# the first command to fail.
rm -f "$H/$units/docker.service"
step user "INSTALLS=0; $(printf '%s' 'install_docker_unit() { INSTALLS=$((INSTALLS + 1)); [ -e "$(box_pause_file disturbed)" ] || return 124; BOX_COMMAND_TIMEOUT=75 run_as_box dockerd-rootless-setuptool.sh; }'); source $W/docker.sh"
expect_eq 'a setup tool that failed and left no unit is repeated' "$RC $(describe "$H/$units/docker.service")" "0 regular file $BOX 644 1"
rm -f /usr/local/bin/dockerd-rootless-setuptool.sh
sleep 0.2
expect_eq 'what was running runs again, and so does its parent' "$(state_of "$work") $(state_of "$(ps -o ppid= -p "$work" | tr -d ' ')")" 'S S'
expect_eq 'what the box had paused itself stays paused' "$(state_of "$own_pause")" T
expect_eq 'no record of a pause stays' "$(find "$W/host/run/ficus-box-paused" -name '*.paused' | wc -l)" 0
pkill -KILL -u "$BOX" || true
wait 2>/dev/null || true

# Pausing does not take longer for each process of the box.
as_box_quiet bash -c 'for i in $(seq 700); do sleep 7779 & done; wait' &
sleep 3
expect_eq 'many processes: the case is real' "$(($(pgrep -u "$BOX" -fc 'sleep 7779') >= 700))" 1
started=$(date +%s%N)
step user 'undisturbed files bash -c "cat /proc/[0-9]*/stat 2>/dev/null | grep -c \"^[0-9]* (sleep) T\""'
took=$((($(date +%s%N) - started) / 1000000))
expect_eq 'many processes: all are paused' "$RC $(($(cat "$W/out") >= 700))" '0 1'
expect_eq "many processes: one pause takes less than 5 seconds (${took} ms)" "$((took < 5000))" 1
sleep 0.3
expect_eq 'many processes: all run again' "$(cat /proc/[0-9]*/stat 2>/dev/null | grep -c '^[0-9]* (sleep) T' || true)" 0
# A process name cannot pass for another process.
cp /bin/sleep "$W/"$'x) T 1\n'"$$ (y) S"
as_box_quiet "$W/"$'x) T 1\n'"$$ (y) S" 7780 &
sleep 0.3
step user "undisturbed files true; ! grep -q '^$$ ' \$(box_pause_file paused) 2>/dev/null"
expect_eq 'an odd process name confuses nothing' "$RC $(cat /proc/[0-9]*/stat 2>/dev/null | grep -c ') T ' || true)" '0 1'
pkill -KILL -u "$BOX" || true
wait 2>/dev/null || true

# Only the box is paused, with its subordinate uids, and also on a failure.
inner_uid=30005
echo "$BOX:30000:100" >"$W/subuid"
runuser -u "$OTHER" -- sleep 7777 &
setpriv --reuid "$inner_uid" --regid 65534 --clear-groups sleep 7777 &
sleep 0.3
other=$(pgrep -u "$OTHER" -x sleep) inner=$(pgrep -U "$inner_uid" -x sleep)
cat >"$W/look.sh" <<'LOOK'
sed -n 's/^State:[[:space:]]*\(.\).*/\1/p' "/proc/$1/status" "/proc/$2/status"
exit 3
LOOK
step user "SUBUID_FILE=$W/subuid; undisturbed files bash $W/look.sh $other $inner"
expect_eq "another box runs on, the box's own subordinate uid is paused, and the status passes through" \
  "$RC $(paste -sd' ' "$W/out")" '3 S T'
expect_eq 'a failed command resumes the box too' "$(state_of "$inner")" S
# A run that was killed outright: the next one resumes what it had paused.
step user "kill -STOP $inner; echo $inner \$(proc_start_time $inner) >\$(box_pause_file paused)"
expect_eq 'a run that was killed can leave a process paused' "$(state_of "$inner")" T
write_env user
expect_eq 'the next run resumes it' "$RC $(state_of "$inner")" '0 S'
# A call to the box's manager that ran out of time is repeated with the box
# paused, except for that manager. Another failure is not repeated.
setpriv --reuid "$BOX" --regid "$BOX" --init-groups sleep 7778 &
manager=$!
sleep 0.2
cat >"$W/manager.sh" <<'MANAGER'
unit_main_pid() { echo "$MANAGER_PID"; }
sysu_once() {
  echo "$1 $(for p in "$MANAGER_PID" "$INNER_PID"; do sed -n 's/^State:[[:space:]]*\(.\).*/\1/p' "/proc/$p/status"; done | paste -sd' ' -)"
  [ -e "$(box_pause_file disturbed)" ] || return "$FIRST"
}
sysu show && echo done
MANAGER
step user "SUBUID_FILE=$W/subuid MANAGER_PID=$manager INNER_PID=$inner FIRST=124; source $W/manager.sh"
expect_eq "a call to the box's manager that ran out of time" "$RC $(paste -sd, "$W/out")" '0 show S S,show S T,done'
cat >"$W/ended.sh" <<'ENDED'
unit_main_pid() { echo 0; }
sysu_once() { return 143; }
sysu start ficus-sandbox-server.socket
ENDED
step user "source $W/ended.sh"
expect_eq 'a call that a signal ends twice names the box, the unit and the reason' \
  "$RC $(grep -c "box $BOX: 'systemctl --user start ficus-sandbox-server.socket'.* failed: signal 15 ended the call" "$W/out")" '143 1'
cat >"$W/silent.sh" <<'SILENT'
unit_main_pid() { echo 0; }
sysu_once() { return 124; }
sysu start ficus-sandbox-server.socket
SILENT
step user "source $W/silent.sh"
expect_eq 'a call that never answers names the box, the unit and the reason' \
  "$RC $(grep -c "box $BOX: 'systemctl --user start ficus-sandbox-server.socket'.* failed: .*did not answer in time" "$W/out")" '124 1'
for signal in 143 129 137; do
  step user "SUBUID_FILE=$W/subuid MANAGER_PID=$manager INNER_PID=$inner FIRST=$signal; source $W/manager.sh"
  expect_eq "a call to the box's manager that a signal ended (exit $signal)" "$RC $(paste -sd, "$W/out")" '0 show S S,show S T,done'
done
step user "SUBUID_FILE=$W/subuid MANAGER_PID=$manager INNER_PID=$inner FIRST=5; source $W/manager.sh"
expect_eq "a call to the box's manager that failed" "$RC $(head -n 1 "$W/out") $(grep -c "box $BOX: 'systemctl --user show' .* failed: exit 5: systemctl gave no message" "$W/out")" '5 show S S 1'
kill -KILL "$other" "$inner" "$manager"
cat >/usr/local/bin/systemctl <<'SYSTEMCTL'
#!/bin/bash
[ "$1" = --user ] || exit 0
sleep 0.5
echo "answered $2"
SYSTEMCTL
chmod 755 /usr/local/bin/systemctl
runuser -u "$BOX" -- bash -c 'cd /; while :; do for d in /proc/[0-9]*; do
  [ "$d" != "/proc/$$" ] && [ -O "$d" ] && kill -TERM "${d#/proc/}"
done; done' >/dev/null 2>&1 &
sleep 0.5
for run in 1 2; do
  step user 'unit_main_pid() { echo 0; }; sysu start ficus-sandbox-server.socket'
  expect_eq "a process that ends commands, run $run: the call to the manager succeeds" "$RC $(grep -c '^answered start$' "$W/out")" '0 1'
done
pkill -KILL -u "$BOX" || true
rm -f /usr/local/bin/systemctl
wait 2>/dev/null || true

# --- mounts of the box in its home -------------------------------------------------
if ! command -v fuse-overlayfs >/dev/null || ! command -v fusermount3 >/dev/null || ! [ -w /dev/fuse ]; then
  [ "${FICUS_TEST_REQUIRE_FUSE:-}" != 1 ] || expect_eq 'this host can run the mount cases' no yes
  echo 'SKIP: mount cases (need /dev/fuse, fusermount3 and fuse-overlayfs)'
else
  mounts() { grep -c " $H" /proc/self/mountinfo || true; }
  mount_at() { # PATH BELOW THE HOME, or .
    as_box "mkdir -p ~/d/l ~/d/u ~/d/w ~/$1; fuse-overlayfs -o lowerdir=\$HOME/d/l,upperdir=\$HOME/d/u,workdir=\$HOME/d/w ~/$1" >/dev/null 2>&1
  }
  end_box() { pkill -KILL -u "$BOX" || true; sleep 0.5; }
  for at in .ficus . workspace .config; do
    for served in yes no; do
      fresh
      prepare_copies
      mount_at "$at"
      expect_eq "a mount on ~/$at: the case is real" "$(mounts)" 1
      [ "$served" = yes ] || end_box
      write_env system
      expect_eq "a mount on ~/$at, served $served: the environment is written" "$RC" 0
      step user "$STEPS"
      expect_eq "a mount on ~/$at, served $served: provisioning succeeds" "$RC" 0
      if [ "$served" = no ]; then
        expect_eq "a mount on ~/$at whose process ended is gone" "$(mounts)" 0
        expect_eq "a mount on ~/$at whose process ended: the files are in place" \
          "$(describe "$H/.ficus/host.env") $(describe "$H/$units/ficus-sandbox-server.service")" \
          "regular file $BOX 644 1 regular file $BOX 644 1"
      fi
      end_box
      umount -l "$H/$at" 2>/dev/null || true
    done
  done
  # Nothing is detached that is not in the way, or that the box did not mount.
  fresh
  mount_at data
  mkdir "$H/disk"
  mount --bind "$OUT/dir" "$H/disk"
  write_env user
  step user 'undisturbed files detach_box_mounts needed; detach_box_mounts all'
  expect_eq "an administrator's mount stays, the box's goes when all have to" "$RC $(grep -o " $H/[^ ]*" /proc/self/mountinfo)" "0  $H/disk"
  umount "$H/disk"
  mount_at data
  write_env user
  expect_eq 'a working mount elsewhere in the home stays' "$RC $(mounts)" '0 1'
  mount_at 'odd\ name'
  step user 'detach_box_mounts all'
  expect_eq 'unusual names are detached too' "$RC $(mounts)" '0 0'
  end_box

  # Removal, for real: the archive, the account and the home.
  fresh
  as_box 'echo keep >~/work'
  prepare_copies
  step user 'record_box_layout'
  expect_eq 'the layout record belongs to root, in a directory closed to the box' \
    "$(stat -c '%U %a' "${COPY%/*}/layout" "${COPY%/*}" | paste -sd' ') $(as_box "rm -f '${COPY%/*}/layout' 2>&1 | grep -c 'Permission denied'")" 'root 600 root 700 1'
  mount_at .ficus
  mount_at data
  end_box
  RC=0
  FICUS_HOST_ROOT="$W/host" bash "$TARGET" --unix-user "$BOX" --remove >"$W/out" 2>&1 || RC=$?
  expect_eq 'removal with mounts left behind: succeeds' "$RC" 0
  expect_eq 'removal with mounts left behind: account and home are gone' "$(id -u "$BOX" 2>/dev/null; ls -d "$H" 2>/dev/null)" ''
  expect_eq 'removal deletes the layout record' "$(ls -A "$W/host/var/lib/ficus/box-tmp")" ''
  expect_eq 'removal with mounts left behind: the archive holds the work' "$(tar xzOf "$W/host/opt/ficus/archive/$BOX"-*.tar.gz "$BOX/work")" keep
fi

echo "${PASS} passed, ${FAIL} failed"
[ "$FAIL" = 0 ]
