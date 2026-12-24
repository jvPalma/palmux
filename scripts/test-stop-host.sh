#!/usr/bin/env bash
set -euo pipefail

# No checkout lifecycle scripts or real systemd calls. All signal targets are
# children of this test, and no fake listens on a port.
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
PALMUX_PORT=44097
# shellcheck source=scripts/palmux-env.sh
. "$REPO/scripts/palmux-env.sh"
root=$(mktemp -d)
children=()
# The job that keeps a fixture unreaped, by the fixture's PID. While it runs,
# that PID cannot be reused, so the fixture is as safe to signal as a job.
declare -A keeper=()
owned_job() { [[ $(jobs -pr) =~ (^|[[:space:]])${keeper[$1]-$1}($|[[:space:]]) ]]; }
cleanup() {
  local pid
  for pid in "${children[@]}"; do
    if owned_job "$pid"; then builtin kill -KILL -- "$pid" 2>/dev/null || true; fi
    wait "$pid" 2>/dev/null || true
  done
  rm -rf -- "$root"
}
trap cleanup EXIT

fail() { echo "test-stop-host: $*" >&2; exit 1; }
alive() { builtin kill -0 -- "$1" 2>/dev/null; }
await() {
  local i
  for ((i=0; i<100; i++)); do
    if "$@"; then return; fi
    sleep .02
  done
  fail "timed out: $*"
}
gone() { ! alive "$1"; }
empty_files() { local f; for f; do [[ ! -e $f ]] || fail "left $f"; done; }

REPO="$root/repo [test].with spaces"
export HOME="$root/home (test)"
export PALMUX_CONFIG_DIR="$root/config (one)"
cfg=$PALMUX_CONFIG_DIR
other="$HOME/.config/palmux"
mkdir -p "$cfg/run" "$other/run" "$REPO/scripts" "$REPO/bin" "$REPO/packages/server/src" \
  "$REPO/node_modules/tsx/dist" "$root/cwd (test)" "$cfg"$'\n'
[[ $(palmux_cfg_dir) == "$cfg" ]] || fail "selected config"
[[ $(PALMUX_CONFIG_DIR='' palmux_cfg_dir) == "$other" ]] || fail "default config"
ln -s -- "$cfg"$'\n' "$root/config-link"
if PALMUX_CONFIG_DIR="$root/config-link" palmux_cfg_dir >/dev/null; then
  fail "accepted canonical config path with a trailing newline"
fi
if palmux_proc_path "$$" "$root/config-link" >/dev/null; then
  fail "accepted process path with a trailing newline"
fi
mkdir "$root/cwd"$'\n'
if (cd "$root/cwd"$'\n' && palmux_proc_path "$BASHPID" operand >/dev/null); then
  fail "accepted process cwd with a trailing newline"
fi

# A successful canonicalization must still check the producer's exit status.
failed_path() { printf '%s\0' "$cfg"; return 1; }
if palmux_read_path failed_path; then fail "used a path from a failed canonicalization"; fi

# An unavailable process listing must not look like an empty one. Even a
# partial listing of this shell must be discarded when the producer fails.
(
  set -f # Do not let an older glob-based implementation enumerate real jobs.
  self_pid=$BASHPID
  list_status=0
  mountinfo="$root/mountinfo"
  proc_line='28 32 0:25 / /proc rw,nosuid,nodev,noexec shared:13 - proc proc rw'
  printf '%s\n' "$proc_line" > "$mountinfo"
  # shellcheck disable=SC2329 # A regressed implementation calls this stub.
  findmnt() { return 127; }
  awk() {
    [[ ${*: -1} == /proc/self/mountinfo ]] || fail "unexpected awk call"
    command awk "${@:1:$#-1}" "$mountinfo"
  }
  find() { printf '%s\n' "$self_pid"; return "$list_status"; }
  pids=()
  palmux_list_pids pids || fail "rejected an available process listing without findmnt"
  [[ ${#pids[@]} == 1 && ${pids[0]} == "$self_pid" ]] || fail "lost fixture PID"
  list_status=1
  if palmux_stop_servers "$cfg"; then fail "accepted failed process enumeration"; fi
  list_status=0
  printf '%s\n' "$proc_line,hidepid=off" > "$mountinfo"
  palmux_list_pids pids || fail "rejected hidepid=off"
  printf '%s\n' "$proc_line,hidepid=invisible" > "$mountinfo"
  if palmux_list_pids pids; then fail "accepted a restricted proc mount"; fi
  printf '%s\n' "$proc_line" '41 28 0:87 / /proc rw - tmpfs tmpfs rw' > "$mountinfo"
  if palmux_list_pids pids; then fail "accepted an ambiguous proc mount"; fi
)
# Run the real discovery and selection logic over only this test's jobs.
list_fails=0
palmux_list_pids() {
  (( ! list_fails )) || return 1
  local -a live=()
  local pid
  for pid in "${children[@]}"; do
    if owned_job "$pid"; then live+=("$pid"); fi
  done
  readarray -t "$1" < <(for pid in "${live[@]}"; do printf '%s\n' "$pid"; done)
}

# Test the real absence probe against fixture paths, not the user's runtime.
canonical_runtime="$root/canonical-runtime"
export XDG_RUNTIME_DIR="$root/custom-runtime"
unset DBUS_SESSION_BUS_ADDRESS
denied_runtime=''
mkdir -- "$XDG_RUNTIME_DIR"
stat() {
  local path=${*: -1}
  case $path in
    "/run/user/$EUID/"*) path=$canonical_runtime/${path#"/run/user/$EUID/"} ;;
    "$XDG_RUNTIME_DIR/"*) ;;
    *) command stat "$@"; return ;;
  esac
  if [[ -n $denied_runtime && $path == "$denied_runtime/"* ]]; then
    printf "stat: cannot statx '%s': Permission denied\n" "$path" >&2
    return 1
  fi
  command stat "${@:1:$#-1}" "$path"
}

unit_query=ok
unit_pid=0
unit_state=inactive
unit_wd="$REPO/packages/server"
unit_stops=0
systemctl() {
  [[ $1 == --user ]] || fail "unexpected systemctl call"
  case "$2:$*" in
    show:*WorkingDirectory*)
      [[ $unit_query == ok ]] || return 1
      printf '%s\n' "$unit_wd" ;;
    show:*LoadState*)
      [[ $unit_query == absent ]] || return 1
      printf 'not-found\n'
      return 4 ;;
    show:*MainPID*) printf '%s\n' "$unit_pid" ;;
    show:*ActiveState*) printf '%s\n' "$unit_state" ;;
    is-enabled:*) [[ $unit_query == ok ]] ;;
    stop:*)
      unit_stops=$((unit_stops + 1))
      palmux_signal TERM "$unit_pid"
      wait "$unit_pid" 2>/dev/null || true
      unit_pid=0
      unit_state=inactive
      ;;
    *) fail "unexpected systemctl call" ;;
  esac
}

blocked_pid=''
replacement_pid=''
replacement_base=''
escalation_pid=''
palmux_signal() {
  local child
  for child in "${children[@]}"; do
    if [[ $child == "$2" ]] && owned_job "$child"; then
      printf '%s %s\n' "$1" "$2" >> "$root/signals"
      if [[ $2 == "$blocked_pid" ]]; then return 1; fi
      builtin kill "-$1" -- "$2" || return
      if [[ $2 == "$escalation_pid" && $1 == TERM ]]; then
        await test -f "$cfg/run/after-exec"
      fi
      if [[ $2 == "$replacement_pid" ]]; then
        wait "$2" 2>/dev/null || true
        # Like Rust Drop, cleanup needs the directory lock during shutdown.
        (
          exec {fd}<"${replacement_base%/*}"
          command flock -xn "$fd" || fail "held the run directory lock across TERM"
          record "$replacement_base" "$h3"
        ) || fail "could not replace the record after TERM"
      fi
      return 0
    fi
  done
  fail "attempted to signal unowned PID $2"
}

# Use a busy shell with only builtins so it has no child to orphan. A ready
# file ensures even the negative argv tests inspect it after exec.
host() {
  local dir=$1 port=$2 program=$3
  shift 3
  bash -c 'exec -a "$@"' _ "$program" bash -c \
    'printf "test ) host\n" > /proc/self/comm; if [[ $3 == 44109 ]]; then trap "" TERM; fi; : > "$1"; while :; do :; done' \
    _ "$dir/run/ready-$port" --port "$port" --config-dir "$dir" "$@" &
  spawned=$!
  children+=("$spawned")
  await test -f "$dir/run/ready-$port"
}
record() {
  local base=$1 pid=$2 start=${3-}
  if [[ -z $start ]]; then
    # Independent reference parse; the name contains ')' and spaces.
    start=$(sed -zE 's/^.*\) //' "/proc/$pid/stat" | cut -d ' ' -f 20)
  fi
  printf '%s %s\n' "$pid" "$start" > "$base.pid"
  touch -- "$base.token" "$base.sock"
}

host "$cfg" 44097 "$root/palmux-pty-host"; h1=$spawned
host "$cfg" 44098 palmux-pty-host; h2=$spawned
host "$other" 44101 palmux-pty-host; h3=$spawned
host "$other" 44102 bash palmux-pty-host; unrelated=$spawned
host "$other" 44103 palmux-pty-host --config-dir "$cfg"; duplicate=$spawned
host "$cfg" 44104 palmux-pty-host; recycled=$spawned
palmux_is_pty_host "$h1" "$cfg" || fail "host argv match"
if palmux_is_pty_host "$h3" "$cfg" || palmux_is_pty_host "$unrelated" "$other" ||
   palmux_is_pty_host "$duplicate" "$cfg" || palmux_is_pty_host "$$" "$cfg"; then
  fail "accepted an unrelated or ambiguous host argv"
fi
for host_pid in "$h1" "$h2" "$h3"; do
  host_argv=()
  palmux_read_argv "$host_pid" host_argv || fail "could not inspect fixture host"
  while IFS= read -r pat; do
    [[ ${host_argv[*]} != *"$pat"* ]] || fail "server discovery matched a host"
  done < <(palmux_reap_patterns)
done
record "$cfg/run/pty-host-44097" "$h1"
record "$cfg/run/pty-host-44098" "$h2"
record "$other/run/pty-host-44101" "$h3"
record "$cfg/run/pty-host-44103" "$unrelated" 1
record "$cfg/run/pty-host-44104" "$recycled" 1
record "$cfg/run/pty-host-44105" "$unrelated"
# A dead PID record and a malformed one are different: only the dead one is stale.
bash -c 'exit 0' &
dead=$!
wait "$dead"
record "$cfg/run/pty-host-44106" "$dead" 1
record "$cfg/run/pty-host-44107" "$unrelated" 'not-a-starttime'
record "$cfg/run/pty-host-44110" "$unrelated" 18446744073709551616
record "$cfg/run/pty-host-44111" "$unrelated" 18446744073709551615
if palmux_stop_pty_host "$cfg"; then fail "accepted a malformed PID record"; fi
for bad in "$cfg/run/pty-host-"{44107,44110}; do
  [[ -f $bad.pid && -f $bad.token && -f $bad.sock ]] || fail "removed an invalid record set"
  rm -- "$bad."{pid,token,sock}
done
empty_files "$cfg/run/pty-host-44111."{pid,token,sock}
# The host loop is allowed to handle independent valid records despite one bad record.
for host_pid in "$h1" "$h2"; do
  if alive "$host_pid"; then fail "host was not stopped"; fi
done
for pid in "$h3" "$unrelated" "$duplicate" "$recycled"; do alive "$pid" || fail "stopped a foreign process"; done
empty_files "$cfg/run/pty-host-"{44097,44098,44103,44104,44105,44106}.{pid,token,sock}
[[ -f $other/run/pty-host-44101.pid ]] || fail "removed foreign host files"

host "$cfg" 44108 palmux-pty-host; stuck=$spawned
base="$cfg/run/pty-host-44108"
record "$base" "$stuck"
blocked_pid=$stuck
if palmux_stop_pty_host "$cfg"; then fail "reported success for a live host"; fi
alive "$stuck" || fail "stopped the unsignalled host"
[[ -f $base.pid && -f $base.token && -f $base.sock ]] || fail "did not preserve live host files"
blocked_pid=''
replacement_pid=$stuck
replacement_base=$base
if palmux_stop_pty_host "$cfg"; then fail "reported cleanup across replacement startup"; fi
await gone "$stuck"
[[ $(<"$base.pid") == "$h3 "* && -f $base.token && -f $base.sock ]] || fail "removed replacement files"
replacement_pid=''
rm -- "$base."{pid,token,sock}

host "$cfg" 44109 palmux-pty-host; stubborn=$spawned
base="$cfg/run/pty-host-44109"
record "$base" "$stubborn"
: > "$root/signals"
palmux_stop_pty_host "$cfg"
[[ $(<"$root/signals") == "TERM $stubborn"$'\n'"KILL $stubborn" ]] || fail "did not escalate TERM to KILL"
empty_files "$base."{pid,token,sock}

# TERM can exec another program without changing the PID or its start time.
cat > "$root/exec-on-term.sh" <<'SH'
after_exec() { exec bash -c ': > "$1"; while :; do :; done' _ "$2"; }
trap 'after_exec "$@"' TERM
: > "$1"
while :; do :; done
SH
bash -c 'exec -a palmux-pty-host bash "$@"' _ "$root/exec-on-term.sh" "$cfg/run/before-exec" \
  "$cfg/run/after-exec" --config-dir "$cfg" &
escalation_pid=$!
children+=("$escalation_pid")
await test -f "$cfg/run/before-exec"
base="$cfg/run/pty-host-44112"
record "$base" "$escalation_pid"
: > "$root/signals"
if palmux_stop_pty_host "$cfg"; then fail "reported success after host exec"; fi
[[ $(<"$root/signals") == "TERM $escalation_pid" ]] || fail "escalated after host exec"
alive "$escalation_pid" || fail "killed process after host exec"
[[ -f $base.pid && -f $base.token && -f $base.sock ]] || fail "removed records after host exec"
rm -- "$base."{pid,token,sock}

# Use the actual directory flock. The stub announces contention only after
# the stopper has opened the directory and tried to acquire that same lock.
flock() {
  local rc=0
  if command flock -xn "${@: -1}"; then fail "expected directory lock contention"; fi
  : > "$marker"
  if [[ $change != timeout ]]; then
    command flock "$@"
    return
  fi
  # The parent keeps the lock held. Bound the wait even if -w goes away.
  timeout -k 1s 5s flock "$@" || rc=$?
  printf '%s\n' "$rc" > "$marker.status"
  return "$rc"
}
rm() {
  if [[ ${check_unlink:-0} == 1 ]]; then
    local check_fd
    exec {check_fd}<"$dir"
    if command flock -xn "$check_fd"; then fail "unlinked without the run directory lock"; fi
    exec {check_fd}<&-
    [[ $# == 4 && $3 == /proc/self/fd/*/pty-host-44113.sock &&
      $4 == /proc/self/fd/*/pty-host-44113.pid ]] || fail "unlinked outside the pinned directory or removed a missing entry"
  fi
  command rm "$@"
}
locked_cleanup() {
  local change=$1 base=$2 dir=${2%/*} held stopper lock_status
  local marker="$dir.contended"
  exec {held}<"$dir"
  command flock -x -w 2 "$held"
  (
    exec {held}<&-
    if [[ $change == survivors ]]; then check_unlink=1; fi
    palmux_stop_host_record "$base" "$cfg"
  ) &
  stopper=$!
  children+=("$stopper")
  await test -f "$marker"
  case $change in
    record)
      printf '%s %s\n' "$h3" "$(palmux_starttime "$h3")" > "$base.new"
      mv -- "$base.new" "$base.pid"
      exec {held}<&- ;;
    directory)
      mv -- "$dir" "$dir.old"
      mkdir -- "$dir"
      # The new path is empty, but the pinned directory still has the
      # original stamps. Neither is enough without the inode check.
      exec {held}<&- ;;
    survivors)
      rm -- "$base.token"
      exec {held}<&- ;;
  esac
  if [[ $change == survivors ]]; then
    wait "$stopper" || fail "could not clean up the original survivors"
    empty_files "$base."{pid,token,sock}
    return
  fi
  if wait "$stopper"; then fail "cleaned up after $change while waiting for lock"; fi
  if [[ $change == timeout ]]; then
    exec {held}<&-
    [[ -f $marker.status ]] || fail "missing flock exit status"
    lock_status=$(<"$marker.status")
    [[ $lock_status == 1 ]] || fail "expected flock's lock timeout, got exit status $lock_status"
  fi
  if [[ $change == directory ]]; then base=$dir.old/${base##*/}; fi
  [[ -f $base.pid && -f $base.sock && -f $base.token ]] || fail "removed records during $change"
  if [[ $change == record ]]; then
    [[ $(<"$base.pid") == "$h3 "* ]] || fail "lost replacement PID record"
  fi
}
for change in record directory survivors timeout; do
  dir="$root/lock-$change/run"
  mkdir -p -- "$dir"
  base="$dir/pty-host-44113"
  record "$base" "$dead" 1
  locked_cleanup "$change" "$base"
done
unset -f flock rm

# The same checkout can have two supervisors and two Node workers. Use a
# relative config and a cwd with spaces for one, HOME's default for the other.
cat > "$REPO/scripts/run.sh" <<'SH'
: > "$1"
while :; do :; done
SH
cat > "$REPO/bin/palmux.mjs" <<'JS'
import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], '');
setInterval(() => {}, 60000);
JS
spawn() {
  local config=$1 program=$2 script=$3
  shift 3
  local ready="$root/ready-${#children[@]}"
  (
    cd "$root/cwd (test)"
    if [[ $config == DEFAULT ]]; then unset PALMUX_CONFIG_DIR; else export PALMUX_CONFIG_DIR="$config"; fi
    exec "$program" "$script" "$@" "$ready"
  ) &
  spawned=$!
  children+=("$spawned")
  await test -f "$ready"
}
spawn '../config (one)' sh "$REPO/scripts/run.sh"; sup1=$spawned
spawn DEFAULT sh "$REPO/scripts/run.sh"; sup2=$spawned
spawn '../config (one)' node "$REPO/bin/palmux.mjs"; worker1=$spawned
spawn DEFAULT node "$REPO/bin/palmux.mjs"; worker2=$spawned
# The shipped unit invokes the tsx launcher with the server as an operand.
cat > "$REPO/node_modules/tsx/dist/cli.mjs" <<'JS'
import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[3], '');
setInterval(() => {}, 60000);
JS
spawn DEFAULT node "$REPO/node_modules/tsx/dist/cli.mjs" "$REPO/packages/server/src/index.ts"; launcher=$spawned
# Exercise actual Node argv for direct --import tsx and tsx's child shape.
mkdir -p "$root/cwd (test)/node_modules/tsx"
printf '{"type":"module","main":"index.js"}\n' > "$root/cwd (test)/node_modules/tsx/package.json"
: > "$root/cwd (test)/node_modules/tsx/index.js"
: > "$REPO/node_modules/tsx/dist/preflight.cjs"
: > "$REPO/node_modules/tsx/dist/loader.mjs"
cp -- "$REPO/bin/palmux.mjs" "$REPO/packages/server/src/index.ts"
spawn '../config (one)' node --import tsx "$REPO/packages/server/src/index.ts"; direct=$spawned
spawn '../config (one)' node --require "$REPO/node_modules/tsx/dist/preflight.cjs" \
  --import "file://$REPO/node_modules/tsx/dist/loader.mjs" "$REPO/packages/server/src/index.ts"; tsx_child=$spawned
# Only the operand counts. This Node process has the exact bundle string as
# user data, not as the script it runs.
cat > "$root/not-server.mjs" <<'JS'
import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[3], '');
setInterval(() => {}, 60000);
JS
spawn '../config (one)' node "$root/not-server.mjs" "$REPO/bin/palmux.mjs"; decoy=$spawned
# A PALMUX_NODE such as /opt/node24 is still node, both in argv and as the
# executable; a name that only starts like one is not. Links give each its exe.
mkdir -- "$root/opt"
node_bin=$(node -p process.execPath)
ln -- "$node_bin" "$root/opt/node24" 2>/dev/null || cp -- "$node_bin" "$root/opt/node24"
ln -- "$root/opt/node24" "$root/opt/node24x"
spawn '../config (one)' "$root/opt/node24" "$REPO/bin/palmux.mjs"; numbered=$spawned
spawn '../config (one)' "$root/opt/node24x" "$REPO/bin/palmux.mjs"; lookalike=$spawned
[[ $(readlink -- "/proc/$numbered/exe") == "$root/opt/node24" ]] || fail "fixture runs another node"
[[ $(palmux_server_kind "$numbered") == worker ]] || fail "did not recognize node24"
if palmux_server_kind "$lookalike" >/dev/null; then fail "recognized node24x as node"; fi
host "$cfg" 44097 palmux-pty-host; h1=$spawned
record "$cfg/run/pty-host-44097" "$h1"
printf '%s\n' "$sup2" > "$REPO/palmux.pid"
unit_pid=$launcher
unit_state=active
: > "$root/signals"
palmux_stop
for pid in "$sup1" "$worker1" "$direct" "$tsx_child" "$numbered"; do await gone "$pid"; done
[[ $(head -n 1 "$root/signals") == "TERM $sup1" ]] || fail "worker was signalled before supervisor"
[[ $(<"$REPO/palmux.pid") == "$sup2" ]] || fail "overwrote the shared pidfile"
[[ $unit_stops == 0 ]] || fail "sent a unit stop for another config"
for pid in "$sup2" "$worker2" "$launcher" "$decoy" "$lookalike" "$h1" "$h3"; do
  alive "$pid" || fail "plain stop affected a host, decoy or other config"
done

spawn '../config (one)' sh "$REPO/scripts/run.sh"; sup1=$spawned
spawn '../config (one)' node "$REPO/bin/palmux.mjs"; worker1=$spawned
# A failed query is ambiguous if either runtime could still host a transport.
unit_query=unknown
: > "$root/signals"
for runtime in "$canonical_runtime" "$XDG_RUNTIME_DIR"; do
  mkdir -p -- "$runtime/systemd"
  for endpoint in systemd/private bus; do
    touch -- "$runtime/$endpoint"
    if palmux_stop --all; then fail "reported success with unknown unit state and $runtime/$endpoint present"; fi
    rm -- "$runtime/$endpoint"
  done
  denied_runtime=$runtime
  if palmux_stop --all; then fail "treated an inaccessible runtime as absent"; fi
  denied_runtime=''
done
if DBUS_SESSION_BUS_ADDRESS="unix:path=$root/custom-bus" palmux_stop --all; then
  fail "ignored a custom bus address"
fi
[[ ! -s $root/signals ]] || fail "signalled a process with unknown unit state"

# With no local manager transport, plain stop uses the scoped supervisor path.
rm -r -- "$canonical_runtime"
palmux_stop || fail "did not fall back without a user-manager transport"
await gone "$sup1"
await gone "$worker1"
[[ $(<"$root/signals") == "TERM $sup1"$'\n'"TERM $worker1" ]] || fail "fallback signalled the wrong processes"
[[ $(<"$REPO/palmux.pid") == "$sup2" && $unit_stops == 0 ]] || fail "fallback claimed the other config"
for pid in "$sup2" "$worker2" "$launcher" "$decoy" "$h1" "$h3"; do
  alive "$pid" || fail "fallback affected a host, decoy or other config"
done
for base in "$cfg/run/pty-host-44097" "$other/run/pty-host-44101"; do
  [[ -f $base.pid && -f $base.token && -f $base.sock ]] || fail "fallback removed host records"
done

# An explicit not-found permits fallback even with a user-manager transport.
spawn '../config (one)' sh "$REPO/scripts/run.sh"; sup1=$spawned
spawn '../config (one)' node "$REPO/bin/palmux.mjs"; worker1=$spawned
touch -- "$XDG_RUNTIME_DIR/bus"
unit_query=absent
: > "$root/signals"
list_fails=1
if palmux_stop --all; then fail "reported success without process enumeration"; fi
list_fails=0
[[ ! -s $root/signals && -f $cfg/run/pty-host-44097.pid ]] || fail "touched selected processes with unknown state"
for pid in "$sup1" "$worker1" "$h1"; do alive "$pid" || fail "stopped a selected process with unknown state"; done
blocked_pid=$sup1
if palmux_stop --all; then fail "reported success for a live supervisor"; fi
for pid in "$sup1" "$worker1" "$h1"; do alive "$pid" || fail "continued after a server stop failure"; done
blocked_pid=''
palmux_stop --all
await gone "$sup1"
await gone "$worker1"
await gone "$h1"
[[ $(<"$REPO/palmux.pid") == "$sup2" && $unit_stops == 0 ]] || fail "claimed other config on full stop"
for pid in "$sup2" "$worker2" "$launcher" "$decoy" "$h3"; do alive "$pid" || fail "full stop affected the other config"; done

# Unknown MainPID identity must not fall through. Then verify that selecting
# the config of a live unit uses the shipped systemd stop path.
unit_query=ok
unit_pid=$dead
if PALMUX_CONFIG_DIR="$other" palmux_stop --all; then fail "guessed the config of an unknown MainPID"; fi
alive "$h3" || fail "stopped a host after failing to identify the server"
unit_pid=$launcher
unit_wd="$root/foreign-checkout/packages/server"
if palmux_stop_unit_pid; then fail "claimed a foreign checkout's unit"; else [[ $? == 1 ]]; fi
unit_wd="$REPO/packages/server"
: > "$root/signals"
list_fails=1
if PALMUX_CONFIG_DIR="$other" palmux_stop --all; then fail "reported success without process enumeration for the active unit"; fi
list_fails=0
[[ $unit_stops == 0 ]] || fail "stopped the active unit before checking process enumeration"
[[ ! -s $root/signals ]] || fail "signalled a process without enumeration"
for pid in "$launcher" "$worker2" "$h3"; do alive "$pid" || fail "stopped a process without enumeration"; done
base="$other/run/pty-host-44101"
[[ -f $base.pid && -f $base.token && -f $base.sock ]] || fail "removed host records without enumeration"
PALMUX_CONFIG_DIR="$other" palmux_stop
[[ $unit_stops == 1 ]] || fail "did not select the unit's own config"
await gone "$launcher"
await gone "$worker2"
empty_files "$REPO/palmux.pid"
alive "$h3" || fail "plain systemd stop affected the host"

# Only a leader left alone as a zombie proves that the whole process exited.
(
  # shellcheck disable=SC2329 # palmux_starttime reads the record through it.
  cat() { printf '%s (a) cmd) %s 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 %s 21 22222 23\n' "$$" "$state" "$threads"; }
  for row in 'Z 1 1' 'X 1 1' 'Z 2 0' 'Z ? 0' 'T 1 0' 'S 1 0'; do
    IFS=' ' read -r state threads expected <<< "$row"
    rc=0
    palmux_same_pid "$$" 22222 || rc=$?
    [[ $rc == "$expected" ]] || fail "state $state with $threads threads answered $rc"
  done
)

# Start a fixture under a parent that never reaps it, as PID 1 of some
# containers does not. What ends there stays in /proc as a zombie.
unreaped() {
  local ready="$root/ready-${#children[@]}" parent
  (
    "$@" "$ready" &
    printf '%s\n' "$!" > "$ready.pid"
    exec sleep 60
  ) &
  parent=$!
  await test -s "$ready.pid"
  spawned=$(<"$ready.pid")
  keeper[$spawned]=$parent
  # In this order, so that cleanup kills the fixture while its keeper still runs.
  children+=("$spawned" "$parent")
  await test -f "$ready"
}
kept="$root/config (unreaped)"
mkdir -p -- "$kept/run"
unit_query=absent
unreaped env PALMUX_CONFIG_DIR="$kept" sh "$REPO/scripts/run.sh"; sup1=$spawned
unreaped env PALMUX_CONFIG_DIR="$kept" node "$REPO/bin/palmux.mjs"; worker1=$spawned
# shellcheck disable=SC2016 # The inner shell expands it.
unreaped bash -c 'exec -a "$@"' _ palmux-pty-host bash -c ': > "${!#}"; while :; do :; done' _ \
  --port 44114 --config-dir "$kept"; h1=$spawned
base="$kept/run/pty-host-44114"
record "$base" "$h1"
printf '%s\n' "$sup1" > "$REPO/palmux.pid"
: > "$root/signals"
PALMUX_CONFIG_DIR="$kept" palmux_stop --all || fail "waited for unreaped processes to disappear"
[[ $(<"$root/signals") == "TERM $sup1"$'\n'"TERM $worker1"$'\n'"TERM $h1" ]] || fail "signalled the wrong unreaped processes"
empty_files "$REPO/palmux.pid" "$base."{pid,token,sock}
for pid in "$sup1" "$worker1" "$h1"; do
  [[ $(<"/proc/$pid/stat") == *') Z '* ]] || fail "fixture $pid was reaped"
done
rc=0
palmux_is_pty_host "$h1" "$kept" || rc=$?
[[ $rc == 1 ]] || fail "an unreaped host is not a definite miss"
# Records that name them are as stale as those of processes that are gone.
record "$base" "$h1"
printf '%s\n' "$sup1" > "$REPO/palmux.pid"
: > "$root/signals"
PALMUX_CONFIG_DIR="$kept" palmux_stop --all || fail "took unreaped processes for running ones"
[[ ! -s $root/signals ]] || fail "signalled an unreaped process"
empty_files "$base."{pid,token,sock}
echo "test-stop-host: passed"
