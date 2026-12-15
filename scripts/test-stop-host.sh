#!/usr/bin/env bash
set -euo pipefail

# No checkout lifecycle scripts or real systemd calls. All signal targets are
# children of this test, and no fake listens on a port.
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
# shellcheck source=scripts/palmux-env.sh
. "$REPO/scripts/palmux-env.sh"
root=$(mktemp -d)
children=()
owned_job() { [[ $(jobs -pr) =~ (^|[[:space:]])$1($|[[:space:]]) ]]; }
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
mkdir -p "$cfg/run" "$other/run" "$REPO/scripts" "$REPO/bin" "$REPO/packages/server" "$root/cwd (test)"
[[ $(palmux_cfg_dir) == "$cfg" ]] || fail "selected config"
[[ $(PALMUX_CONFIG_DIR='' palmux_cfg_dir) == "$other" ]] || fail "default config"

unit_pid=0
unit_state=inactive
unit_wd="$REPO/packages/server"
unit_stops=0
systemctl() {
  [[ $1 == --user ]] || fail "unexpected systemctl call"
  case "$2:$*" in
    show:*WorkingDirectory*) printf '%s\n' "$unit_wd" ;;
    show:*MainPID*) printf '%s\n' "$unit_pid" ;;
    show:*ActiveState*) printf '%s\n' "$unit_state" ;;
    is-enabled:*) return 0 ;;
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
palmux_signal() {
  local child
  for child in "${children[@]}"; do
    if [[ $child == "$2" ]] && owned_job "$child"; then
      printf '%s %s\n' "$1" "$2" >> "$root/signals"
      if [[ $2 == "$blocked_pid" ]]; then return 1; fi
      builtin kill "-$1" -- "$2" || return
      if [[ $2 == "$replacement_pid" ]]; then
        wait "$2" 2>/dev/null || true
        record "$replacement_base" "$h3"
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
palmux_is_pty_host "$h1" "$cfg" || fail "host argv match"
if palmux_is_pty_host "$h3" "$cfg" || palmux_is_pty_host "$unrelated" "$other" ||
   palmux_is_pty_host "$duplicate" "$cfg" || palmux_is_pty_host "$$" "$cfg"; then
  fail "accepted an unrelated or ambiguous host argv"
fi
while IFS= read -r pat; do
  if pgrep -af -- 'palmux-pty-host' | grep -E "^($h1|$h2|$h3) " | grep -F -- "$pat" >/dev/null; then
    fail "server discovery matched a host"
  fi
done < <(palmux_reap_patterns)
record "$cfg/run/pty-host-44097" "$h1"
record "$cfg/run/pty-host-44098" "$h2"
record "$other/run/pty-host-44101" "$h3"
record "$cfg/run/pty-host-44103" "$unrelated" 1
record "$cfg/run/pty-host-44104" "$h1" 1
record "$cfg/run/pty-host-44105" "$unrelated"
# A dead PID record and a malformed one are different: only the dead one is stale.
bash -c 'exit 0' &
dead=$!
wait "$dead"
record "$cfg/run/pty-host-44106" "$dead" 1
record "$cfg/run/pty-host-44107" "$unrelated" 'not-a-starttime'
if palmux_stop_pty_host "$cfg"; then fail "accepted a malformed PID record"; fi
[[ -f $cfg/run/pty-host-44107.pid ]] || fail "removed a malformed record"
rm -- "$cfg/run/pty-host-44107."{pid,token,sock}
# The host loop is allowed to handle independent valid records despite one bad record.
for host_pid in "$h1" "$h2"; do
  if alive "$host_pid"; then fail "host was not stopped"; fi
done
for pid in "$h3" "$unrelated" "$duplicate"; do alive "$pid" || fail "stopped a foreign process"; done
empty_files "$cfg/run/pty-host-"{44097,44098,44103,44104,44105,44106}.{pid,token,sock}
[[ -f $other/run/pty-host-44101.pid ]] || fail "removed foreign host files"

host "$cfg" 44108 palmux-pty-host; stuck=$spawned
base="$cfg/run/pty-host-44108"
record "$base" "$stuck"
blocked_pid=$stuck
if palmux_stop_pty_host "$cfg"; then fail "reported success for a live host"; fi
alive "$stuck" && [[ -f $base.pid && -f $base.token && -f $base.sock ]] || fail "did not preserve live host files"
blocked_pid=''
replacement_pid=$stuck
replacement_base=$base
if palmux_stop_pty_host "$cfg"; then fail "reported cleanup across replacement startup"; fi
await gone "$stuck"
[[ $(<"$base.pid") == "$h3 "* && -f $base.token && -f $base.sock ]] || fail "removed replacement files"
replacement_pid=''
rm -- "$base."{pid,token,sock}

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
# Only the operand counts. This Node process has the exact bundle string as
# user data, not as the script it runs.
cat > "$root/not-server.mjs" <<'JS'
import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[3], '');
setInterval(() => {}, 60000);
JS
spawn '../config (one)' node "$root/not-server.mjs" "$REPO/bin/palmux.mjs"; decoy=$spawned
host "$cfg" 44097 palmux-pty-host; h1=$spawned
record "$cfg/run/pty-host-44097" "$h1"
printf '%s\n' "$sup2" > "$REPO/palmux.pid"
unit_pid=$worker2
unit_state=active
: > "$root/signals"
palmux_stop
await gone "$sup1"
await gone "$worker1"
[[ $(head -n 1 "$root/signals") == "TERM $sup1" ]] || fail "worker was signalled before supervisor"
[[ $(<"$REPO/palmux.pid") == "$sup2" ]] || fail "overwrote the shared pidfile"
[[ $unit_stops == 0 ]] || fail "sent a unit stop for another config"
for pid in "$sup2" "$worker2" "$decoy" "$h1" "$h3"; do
  alive "$pid" || fail "plain stop affected a host, decoy or other config"
done

spawn '../config (one)' sh "$REPO/scripts/run.sh"; sup1=$spawned
spawn '../config (one)' node "$REPO/bin/palmux.mjs"; worker1=$spawned
palmux_stop --all
await gone "$sup1"
await gone "$worker1"
await gone "$h1"
[[ $(<"$REPO/palmux.pid") == "$sup2" && $unit_stops == 0 ]] || fail "claimed other config on full stop"
for pid in "$sup2" "$worker2" "$decoy" "$h3"; do alive "$pid" || fail "full stop affected the other config"; done

# Unknown MainPID identity must not fall through. Then verify that selecting
# the config of a live unit uses the shipped systemd stop path.
unit_pid=$dead
if palmux_stop --all; then fail "guessed the config of an unknown MainPID"; fi
alive "$h3" || fail "stopped a host after failing to identify the server"
unit_pid=$worker2
PALMUX_CONFIG_DIR="$other" palmux_stop
[[ $unit_stops == 1 ]] || fail "did not select the unit's own config"
await gone "$worker2"
alive "$h3" || fail "plain systemd stop affected the host"
echo "test-stop-host: passed"
