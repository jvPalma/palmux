#!/usr/bin/env bash
set -euo pipefail

# A copy of run.sh in a scratch checkout, with a stub node: a bundle left only as
# bin.prev/ is put back, at start and before a relaunch, and the server is told it
# runs supervised. The stub sleep holds the loop between two launches until the
# test releases it, so nothing here waits for a clock.
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
root=$(mktemp -d)
sup=''
cleanup() {
  if [[ -n $sup ]]; then builtin kill -KILL -- "-$sup" 2>/dev/null || true; fi
  rm -rf -- "$root"
}
trap cleanup EXIT
root=$(cd "$root" && pwd -P)
fail() {
  echo "test-run-recovery: $*" >&2
  [[ ! -f $root/log ]] || cat "$root/log" >&2
  exit 1
}

fake="$root/repo"
mkdir -p "$fake/scripts" "$fake/bin.prev" "$fake/node_modules/tsx/dist" \
  "$fake/packages/client/dist" "$root/stubs" "$root/home"
cp -- "$REPO/scripts/run.sh" "$fake/scripts/"
echo bundle-v1 > "$fake/bin.prev/palmux.mjs"
# The source runtime is complete too, so a late restore would choose it.
: > "$fake/node_modules/tsx/dist/cli.mjs"
: > "$fake/packages/client/dist/index.html"
mkfifo "$root/asleep" "$root/wake"

cat > "$root/stubs/node" <<'SH'
#!/bin/sh
if [ "${1-}" = -v ]; then echo v0.0.0; exit 0; fi
printf '%s|%s|%s\n' "${PALMUX_SUPERVISED-unset}" "$*" "$(cat -- "$1")" >>"$STATE/launches"
exit 1
SH
cat > "$root/stubs/sleep" <<'SH'
#!/bin/sh
echo asleep >"$STATE/asleep"
read -r _ <"$STATE/wake"
SH
chmod +x "$root/stubs/node" "$root/stubs/sleep"

# Returns once the supervisor is between two launches.
await_pause() { timeout 10 cat "$root/asleep" >/dev/null || fail "the loop did not come round"; }
# shellcheck disable=SC2016 # the inner sh expands $1
release() { timeout 10 sh -c 'echo >"$1"' _ "$root/wake" || fail "nothing waits for a release"; }
# launched <n> <bundle content>: launch n ran that bundle, supervised.
launched() {
  [[ $(sed -n "$1p" "$root/launches") == "1|$fake/bin/palmux.mjs|$2" ]] ||
    fail "launch $1: $(<"$root/launches")"
}

# Job control gives the supervisor its own process group, which is all we signal.
set -m
env -u PALMUX_SUPERVISED -u PALMUX_CLIENT_DIR HOME="$root/home" PATH="$root/stubs:$PATH" \
  PALMUX_NODE="$root/stubs/node" PALMUX_LOG="$root/log" STATE="$root" \
  sh "$fake/scripts/run.sh" &
sup=$!
set +m

await_pause
launched 1 bundle-v1
[[ -d $fake/bin && ! -e $fake/bin.prev ]] || fail "not restored at start"

# An update killed between its two renames.
mv -- "$fake/bin" "$fake/bin.prev"
release
await_pause
launched 2 bundle-v1
[[ -d $fake/bin && ! -e $fake/bin.prev ]] || fail "not restored before the relaunch"

# A finished update leaves both, and both stay.
mkdir "$fake/bin.prev"
echo bundle-v0 > "$fake/bin.prev/palmux.mjs"
release
await_pause
launched 3 bundle-v1
[[ $(<"$fake/bin.prev/palmux.mjs") == bundle-v0 ]] || fail "touched bin.prev beside a live bin"

builtin kill -TERM -- "-$sup"
wait "$sup" 2>/dev/null || true
sup=''
echo "test-run-recovery: passed"
