# shellcheck shell=bash
# ── palmux lifecycle helpers (sourced, never executed) ────────────────────────
# Shared by scripts/{start,stop,restart,dev}.sh so the node discovery and the
# "is it already running, and is it OURS?" guards live in exactly one place.
# Every caller sets $REPO to the repo root before sourcing this.
# Sets no shell options on purpose — the caller owns `set -e` etc.

PALMUX_PORT="${PALMUX_PORT:-44040}"

# Echo a usable node binary path (empty if none): PATH first, then nvm (loaded
# on demand — a bare boot shell often lacks it), then the newest nvm install.
palmux_node() {
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi
  if [ -s "$HOME/.nvm/nvm.sh" ]; then
    # shellcheck disable=SC1091
    . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1 || true
  fi
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi
  # `|| true` neutralises pipefail when the glob matches nothing.
  # shellcheck disable=SC2012 # Existing glob and version ordering are intentional.
  ls -d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -1 || true
}

# True when a systemd user unit owns palmux FOR THIS CHECKOUT (it then auto-starts
# at boot via linger, so the boot hook must NOT launch a second copy).
#
# The checkout comparison is not pedantry. `palmux.service` is ONE machine-wide
# name, so a bare is-enabled check makes every clone on the box claim the same
# unit: a second checkout's stop.sh then stops the first one's live service, and
# its restart.sh restarts a copy of palmux the user is not even looking at.
# Measured — a throwaway `cp -a` of this repo under /tmp took down the real one.
# Comparing WorkingDirectory keeps the answer true for the checkout that owns the
# unit and false for every other, which drops them to the supervised path where
# every kill is already scoped to $REPO.
palmux_systemd_managed() {
  command -v systemctl >/dev/null 2>&1 || return 1
  systemctl --user is-enabled --quiet palmux.service 2>/dev/null || return 1
  # No $REPO means the caller did not scope itself; keep the historical answer.
  [ -n "${REPO:-}" ] || return 0
  _pmx_wd="$(systemctl --user show palmux.service -p WorkingDirectory --value 2>/dev/null)"
  # An empty value means systemd could not tell us; do not silently disown a
  # unit we cannot inspect.
  [ -z "$_pmx_wd" ] || [ "$_pmx_wd" = "$REPO/packages/server" ] || [ "$_pmx_wd" = "$REPO" ]
}

# True when something already answers on the palmux port.
palmux_serving() {
  command -v curl >/dev/null 2>&1 &&
    curl -sf -o /dev/null "http://127.0.0.1:${PALMUX_PORT}/ping" 2>/dev/null
}

palmux_cfg_dir() {
  realpath -m -- "${PALMUX_CONFIG_DIR:-$HOME/.config/palmux}"
}

palmux_reap_patterns() {
  printf '%s\n' "$REPO/scripts/run.sh" "$REPO/packages/server/src/index.ts" "$REPO/bin/palmux.mjs"
}

# Process probes return 1 for a definite miss and 2 for an unknown identity.
palmux_valid_pid() {
  [[ $1 =~ ^[1-9][0-9]{0,9}$ ]] && (( $1 <= 2147483647 ))
}

palmux_starttime() {
  local stat tail
  local -a fields
  palmux_valid_pid "$1" || return 2
  if ! stat=$(cat -- "/proc/$1/stat" 2>/dev/null); then
    [[ ! -d /proc/$1 ]] && return 1
    return 2
  fi
  # comm can contain spaces, newlines and parentheses. The fields after
  # the final ") " start at field 3 (state), so field 22 is index 19.
  tail=${stat##*) }
  [[ $tail != "$stat" && $stat == "$1 ("* ]] || return 2
  IFS=' ' read -r -a fields <<< "$tail"
  [[ ${fields[19]-} =~ ^[0-9]+$ ]] || return 2
  printf '%s\n' "${fields[19]}"
}

palmux_same_pid() {
  local start
  start=$(palmux_starttime "$1") || return "$?"
  [[ $start == "$2" ]]
}

# Keep the NUL boundaries and check the producer's status, rather than
# treating a failed /proc read as an empty record.
palmux_read_argv() {
  local pid=$1 fd reader
  local -n argv_out=$2
  exec {fd}< <(cat -- "/proc/$pid/cmdline" 2>/dev/null) || return 2
  reader=$!
  mapfile -d '' -t -u "$fd" argv_out
  exec {fd}<&-
  if ! wait "$reader" || (( ${#argv_out[@]} == 0 )); then
    [[ ! -d /proc/$pid ]] && return 1
    return 2
  fi
}

palmux_is_pty_host() {
  local -a argv=()
  local i cfg='' found=0
  palmux_valid_pid "$1" || return 2
  palmux_read_argv "$1" argv || return "$?"
  [[ ${argv[0]##*/} == palmux-pty-host ]] || return 1
  for ((i=1; i<${#argv[@]}; i++)); do
    if [[ ${argv[i]} == --config-dir ]]; then
      (( found == 0 )) && [[ ${argv[i+1]-} == /* ]] || return 2
      cfg=${argv[i+1]}
      found=1
      i=$((i + 1))
    fi
  done
  # Another host (or an ambiguous argv) is not evidence this record is stale.
  [[ $found == 1 && $cfg == "$2" ]] || return 2
}

palmux_signal() {
  kill "-$1" -- "$2" 2>/dev/null
}

# Return once the original PID has gone, including if its number was reused.
# Status 1 means still alive at the deadline, 2 means we could not tell.
palmux_wait_gone() {
  local rc sec centis deadline
  # /proc/uptime is monotonic. Include time spent probing in the deadline.
  IFS='. ' read -r sec centis _ < /proc/uptime || return 2
  deadline=$((sec * 100 + 10#$centis + $3 * 100))
  while true; do
    if palmux_same_pid "$1" "$2"; then
      IFS='. ' read -r sec centis _ < /proc/uptime || return 2
      (( sec * 100 + 10#$centis < deadline )) || return 1
    else
      rc=$?
      (( rc == 1 )) && return 0
      return 2
    fi
    sleep .1
  done
}

# Compare metadata (never token contents). Keeping the original snapshot
# catches replaced or rewritten records, including a new token/socket.
palmux_file_stamp() {
  local path=$1 stamp
  if stamp=$(stat -c '%d:%i:%f:%s:%y:%z' -- "$path" 2>/dev/null); then
    printf '%s\n' "$stamp"
  elif [[ ! -e $path && ! -L $path && -r ${path%/*} && -x ${path%/*} ]]; then
    printf 'absent\n'
  else
    return 1
  fi
}

palmux_host_files() {
  local stamp ext
  for ext in pid token sock; do
    stamp=$(palmux_file_stamp "$1.$ext") || return 1
    printf '%s\n' "$stamp"
  done
}

# Status 1 here is a definite stale record; 2 means leave its files alone.
palmux_host_matches() {
  palmux_same_pid "$1" "$2" || return "$?"
  palmux_is_pty_host "$1" "$3" || return "$?"
  palmux_same_pid "$1" "$2"
}

palmux_stop_host_record() {
  local base=$1 cfg=$2 snapshot current record pid start rc i
  local -a before after
  snapshot=$(palmux_host_files "$base") || return 1
  [[ -f $base.pid && ! -L $base.pid ]] || return 1
  record=$(LC_ALL=C awk '
    NR != 1 || $0 !~ /^[1-9][0-9]* (0|[1-9][0-9]*)$/ { exit 1 }
    { print }
    END { if (!NR) exit 1 }
  ' "$base.pid" 2>/dev/null) || return 1
  IFS=' ' read -r pid start <<< "$record"
  palmux_valid_pid "$pid" || return 1

  current=$(palmux_host_files "$base") && [[ $current == "$snapshot" ]] || return 1
  if palmux_host_matches "$pid" "$start" "$cfg"; then
    palmux_signal TERM "$pid" || { palmux_wait_gone "$pid" "$start" 0 || return 1; }
    if palmux_wait_gone "$pid" "$start" 5; then
      :
    else
      rc=$?
      (( rc == 1 )) || return 1
      # Do not escalate if the same PID exec'd another program, or if
      # cleanup would touch a replacement startup's run files.
      current=$(palmux_host_files "$base") && [[ $current == "$snapshot" ]] || return 1
      if palmux_host_matches "$pid" "$start" "$cfg"; then
        palmux_signal KILL "$pid" || { palmux_wait_gone "$pid" "$start" 0 || return 1; }
        palmux_wait_gone "$pid" "$start" 1 || return 1
      else
        palmux_wait_gone "$pid" "$start" 0 || return 1
      fi
    fi
  else
    [[ $? == 1 ]] || return 1
  fi

  current=$(palmux_host_files "$base") || return 1
  # A host may unlink its own files while exiting. Only remove the remaining
  # original files, and leave the entire set alone if anything was replaced.
  mapfile -t before <<< "$snapshot"
  mapfile -t after <<< "$current"
  for i in 0 1 2; do
    [[ ${after[i]} == absent || ${after[i]} == "${before[i]}" ]] || return 1
  done
  rm -f -- "$base.token" "$base.sock" "$base.pid"
}

palmux_stop_pty_host() {
  local cfg=$1 run=$1/run f port failed=0
  if [[ ! -e $run && ! -L $run ]]; then
    if [[ ! -e $cfg && ! -L $cfg ]] || [[ -d $cfg && -x $cfg ]]; then return 0; fi
  fi
  if [[ ! -d $run || ! -r $run || ! -x $run || -L $run ]]; then
    echo "palmux: cannot inspect host records in $run" >&2
    return 1
  fi
  for f in "$run"/pty-host-*.pid; do
    [[ -e $f || -L $f ]] || continue
    port=${f##*/pty-host-}
    [[ ${port%.pid} =~ ^[0-9]+$ ]] || continue
    if ! palmux_stop_host_record "${f%.pid}" "$cfg"; then
      echo "palmux: cannot safely stop or clean up host for $f" >&2
      failed=1
    fi
  done
  return "$failed"
}

# Resolve relative settings and script operands from the process's own cwd.
palmux_proc_path() {
  local cwd path=$2
  if [[ $path != /* ]]; then
    # -e also rejects a deleted or otherwise inaccessible cwd.
    cwd=$(realpath -e -- "/proc/$1/cwd" 2>/dev/null) || return 2
    path=$cwd/$path
  fi
  realpath -m -- "$path" 2>/dev/null || return 2
}

palmux_proc_config() {
  local pid=$1 fd reader rc item cfg='' home='' seen_cfg=0 seen_home=0 uid _discard
  # Only these two NUL-delimited entries leave grep; never print environment
  # data to diagnostics or store the full environment in a shell variable.
  exec {fd}< <(LC_ALL=C grep -azE '^(PALMUX_CONFIG_DIR|HOME)=' -- "/proc/$pid/environ" 2>/dev/null) || return 2
  reader=$!
  local -a settings=()
  mapfile -d '' -t -u "$fd" settings
  exec {fd}<&-
  if wait "$reader"; then
    :
  else
    rc=$?
    (( rc == 1 )) || return 2
  fi
  for item in "${settings[@]}"; do
    case $item in
      PALMUX_CONFIG_DIR=*) (( seen_cfg == 0 )) || return 2; cfg=${item#*=}; seen_cfg=1 ;;
      HOME=*) (( seen_home == 0 )) || return 2; home=${item#*=}; seen_home=1 ;;
    esac
  done
  if [[ -z $cfg ]]; then
    if (( ! seen_home )); then
      # Node's Unix homedir() falls back to the effective user's passwd entry.
      uid=$(awk '$1 == "Uid:" { print $3 }' "/proc/$pid/status" 2>/dev/null) || return 2
      [[ $uid =~ ^[0-9]+$ ]] || return 2
      IFS=: read -r _discard _discard _discard _discard _discard home _discard < <(getent passwd "$uid") || return 2
      [[ $home == /* ]] || return 2
    fi
    cfg=${home:+$home/}.config/palmux
  fi
  palmux_proc_path "$pid" "$cfg"
}

# Recognize the operand, not simply an argv entry that contains a repo path.
# run.sh uses sh; the service/supervisor use the bundle or tsx CLI, and tsx
# spawns Node with a preflight require and its loader before the entry point.
palmux_server_kind() {
  local pid=$1 program script exe kind
  local tsx="$REPO/node_modules/tsx/dist"
  local -a argv=()
  palmux_valid_pid "$pid" || return 2
  palmux_read_argv "$pid" argv || return "$?"
  program=${argv[0]##*/}
  case $program in
    sh|dash|bash|ash)
      script=${argv[1]-}
      kind=supervisor
      ;;
    node|nodejs)
      script=${argv[1]-}
      kind=worker
      if [[ $script == "$tsx/cli.mjs" ]]; then
        script=${argv[2]-}
      elif [[ $script == --import && ${argv[2]-} == tsx ]]; then
        script=${argv[3-]}
      elif [[ $script == --require && ${argv[2]-} == "$tsx/preflight.cjs" &&
              ( ${argv[3]-} == --import || ${argv[3]-} == --loader ) &&
              ${argv[4]-} == file://*/tsx/dist/loader.mjs ]]; then
        script=${argv[5]-}
      fi
      ;;
    *) return 1 ;;
  esac
  case $kind:$script in
    supervisor:run.sh|supervisor:*/run.sh|worker:index.ts|worker:*/index.ts|worker:palmux.mjs|worker:*/palmux.mjs) ;;
    *) return 1 ;;
  esac
  script=$(palmux_proc_path "$pid" "$script") || return 2
  case $kind:$script in
    "supervisor:$REPO/scripts/run.sh"|"worker:$REPO/packages/server/src/index.ts"|"worker:$REPO/bin/palmux.mjs") ;;
    *) return 1 ;;
  esac
  exe=$(readlink -- "/proc/$pid/exe" 2>/dev/null) || return 2
  case $kind:${exe##*/} in
    supervisor:sh|supervisor:dash|supervisor:bash|supervisor:ash|supervisor:busybox|worker:node|worker:nodejs)
      printf '%s\n' "$kind" ;;
    *) return 1 ;;
  esac
}

palmux_server_matches() {
  local pid=$1 start=$2 cfg=$3 kind=$4 actual
  palmux_same_pid "$pid" "$start" || return "$?"
  actual=$(palmux_server_kind "$pid") || return "$?"
  [[ $actual == "$kind" ]] || return 1
  actual=$(palmux_proc_config "$pid") || return 2
  palmux_same_pid "$pid" "$start" || return "$?"
  [[ $actual == "$cfg" ]]
}

# Stop-only routing. In particular, do not change palmux_systemd_managed's
# answer for start/restart. A live unit's checkout alone is not its identity.
palmux_stop_unit_pid() {
  local wd pid state
  command -v systemctl >/dev/null 2>&1 || return 1
  if ! wd=$(systemctl --user show palmux.service -p WorkingDirectory --value 2>/dev/null); then
    # An unavailable user bus is normal on a supervised install. If we can
    # see a loaded or enabled unit despite the failed query, do not guess.
    if state=$(systemctl --user show palmux.service -p LoadState --value 2>/dev/null); then
      [[ $state == not-found ]] && return 1
      return 2
    fi
    systemctl --user is-enabled --quiet palmux.service 2>/dev/null && return 2
    return 1
  fi
  if [[ -z $wd ]]; then
    state=$(systemctl --user show palmux.service -p LoadState --value 2>/dev/null) || return 2
    [[ $state == not-found ]] && return 1
    return 2
  fi
  [[ $wd == "$REPO/packages/server" || $wd == "$REPO" ]] || return 1
  pid=$(systemctl --user show palmux.service -p MainPID --value 2>/dev/null) || return 2
  if [[ $pid == 0 ]]; then
    state=$(systemctl --user show palmux.service -p ActiveState --value 2>/dev/null) || return 2
    [[ $state == inactive || $state == failed ]] && return 1
    return 2
  fi
  palmux_valid_pid "$pid" || return 2
  printf '%s\n' "$pid"
}

palmux_stop_unit() {
  local cfg=$1 pid start unit_cfg
  pid=$(palmux_stop_unit_pid) || return "$?"
  start=$(palmux_starttime "$pid") || return 2
  [[ $(palmux_server_kind "$pid") == worker ]] || return 2
  unit_cfg=$(palmux_proc_config "$pid") || return 2
  palmux_same_pid "$pid" "$start" || return 2
  [[ $unit_cfg == "$cfg" ]] || return 1
  [[ $(palmux_stop_unit_pid) == "$pid" ]] || return 2
  palmux_server_matches "$pid" "$start" "$cfg" worker || return 2
  echo "palmux: stopping systemd unit"
  systemctl --user stop palmux.service || return 2
  palmux_wait_gone "$pid" "$start" 5 || return 2
}

palmux_stop_servers() {
  local cfg=$1 phase proc pid start actual rc record='' recorded='' current
  local -a patterns pids starts
  local pidfile="$REPO/palmux.pid"
  mapfile -t patterns < <(palmux_reap_patterns)
  if [[ -f $pidfile && ! -L $pidfile ]]; then
    record=$(palmux_file_stamp "$pidfile") || record=''
    recorded=$(cat -- "$pidfile" 2>/dev/null) || recorded=''
    palmux_valid_pid "$recorded" || recorded=''
  fi
  # Snapshot and stop the supervisors first, before discovering their workers
  # again; a surviving supervisor could otherwise relaunch a stopped worker.
  for phase in supervisor worker; do
    pids=() starts=()
    for proc in /proc/[0-9]*; do
      pid=${proc##*/}
      if [[ $pid != "$recorded" ]] && ! LC_ALL=C grep -azFq \
        -e "${patterns[0]}" -e "${patterns[1]}" -e "${patterns[2]}" \
        -e 'run.sh' -e 'index.ts' -e 'palmux.mjs' -- "$proc/cmdline" 2>/dev/null; then
        continue
      fi
      if start=$(palmux_starttime "$pid"); then
        if palmux_server_matches "$pid" "$start" "$cfg" "$phase"; then
          pids+=("$pid") starts+=("$start")
        else
          rc=$?
          if (( rc == 2 )); then palmux_wait_gone "$pid" "$start" 0 || return 1; fi
        fi
      elif [[ $? != 1 ]]; then
        return 1
      fi
    done
    for actual in "${!pids[@]}"; do
      pid=${pids[actual]} start=${starts[actual]}
      if palmux_server_matches "$pid" "$start" "$cfg" "$phase"; then
        palmux_signal TERM "$pid" || { palmux_wait_gone "$pid" "$start" 0 || return 1; }
        palmux_wait_gone "$pid" "$start" 5 || return 1
        if [[ $phase == supervisor && $pid == "$recorded" && -n $record ]]; then
          current=$(palmux_file_stamp "$pidfile") || return 1
          if [[ $current == "$record" ]]; then rm -f -- "$pidfile" || return 1; fi
        fi
      else
        # If an identified target became ambiguous, do not proceed to the host
        # unless the original process is known to have gone away.
        palmux_wait_gone "$pid" "$start" 0 || return 1
      fi
    done
  done
}

palmux_stop() {
  local cfg all=0
  if [[ ${1-} == --all ]]; then all=1; shift; fi
  if (( $# )); then echo 'Usage: stop.sh [--all]' >&2; return 2; fi
  cfg=$(palmux_cfg_dir) || return 1
  if palmux_stop_unit "$cfg"; then
    :
  elif [[ $? != 1 ]]; then
    echo 'palmux: cannot safely identify or stop systemd unit' >&2
    return 1
  fi
  # The shipped unit only signals MainPID. Reap any remaining tsx worker
  # using the same scoped selection as for a supervised install.
  if ! palmux_stop_servers "$cfg"; then
    echo 'palmux: cannot safely identify or stop the selected server' >&2
    return 1
  fi
  if (( all )); then palmux_stop_pty_host "$cfg" || return 1; fi
  echo 'palmux: stopped'
}
