#!/usr/bin/env bash
set -euo pipefail

# bundle.mjs empties both of its outputs. This runs a COPY of it in a scratch
# checkout, so neither the real bin/ nor the real client build is ever an output,
# with a stub yarn that records whether any build was started.
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
root=$(cd "$root" && pwd -P)
fail() { echo "test-bundle-output: $*" >&2; exit 1; }

fake="$root/repo"
mkdir -p "$fake/scripts" "$fake/native" "$fake/packages/client/public" \
  "$fake/packages/server/src" "$fake/packages/shared/src" "$root/stubs"
cp -- "$REPO/scripts/bundle.mjs" "$REPO/scripts/build-cli.mjs" "$fake/scripts/"
cp -- "$REPO/packages/shared/src/cli-usage.ts" "$fake/packages/shared/src/"
ln -s -- "$REPO/node_modules" "$fake/node_modules"
printf '{"type":"module","version":"9.8.7"}\n' > "$fake/package.json"
# fonts.ts has this shape in the real server, and esbuild does not follow it.
cat > "$fake/packages/server/src/fonts.ts" <<'TS'
import { createRequire } from 'node:module';
export const fontkit = createRequire(import.meta.url)('fontkit') as { openSync: unknown };
TS
cat > "$fake/packages/server/src/index.ts" <<'TS'
import { fontkit } from './fonts';
console.log(typeof fontkit.openSync === 'function' ? __PALMUX_VERSION__ : 'no fontkit');
console.log(['server', ...process.argv.slice(2)].join('|'));
TS
cat > "$fake/packages/server/src/palmux-cli-main.ts" <<'TS'
if (process.argv[2] === 'mcp') await import('./palmux-mcp');
else console.log(['cli', __PALMUX_VERSION__, ...process.argv.slice(2)].join('|'));
TS
echo 'console.log("mcp");' > "$fake/packages/server/src/palmux-mcp.ts"

cat > "$root/stubs/yarn" <<'SH'
#!/bin/sh
# Stands in for the client build: `... vite build --outDir <dir> --emptyOutDir`.
printf '%s\n' "$*" >>"$STUB_ROOT/yarn-calls"
while [ $# -gt 0 ] && [ "$1" != --outDir ]; do shift; done
out=${2-}
case $out in "$STUB_ROOT"/*) ;; *) exit 1 ;; esac
case ${STUB_VITE-} in
  ok|partial) rm -rf -- "$out"; mkdir -p -- "$out"; echo built >"$out/index.html" ;;
esac
[ "${STUB_VITE-}" = ok ]
SH
# No Cargo: the native build is not what this test is about.
printf '#!/bin/sh\nexit 1\n' > "$root/stubs/cargo"
chmod +x "$root/stubs/yarn" "$root/stubs/cargo"

bundle() {
  : > "$root/yarn-calls"
  rc=0
  STUB_ROOT="$root" PATH="$root/stubs:$PATH" \
    node "$fake/scripts/bundle.mjs" "$@" >"$root/log" 2>&1 || rc=$?
}
# refused <flag> <bundle args...>
refused() {
  local flag=$1
  shift
  bundle "$@"
  (( rc != 0 )) || fail "--$flag: accepted"
  grep -q -- "--$flag .*\.palmux-bundle" "$root/log" || fail "--$flag: wrong refusal: $(<"$root/log")"
  [[ ! -s $root/yarn-calls ]] || fail "--$flag: a build started before the refusal"
}
reached_build() { [[ -s $root/yarn-calls ]] || fail "$1: no build: $(<"$root/log")"; }
precious() { mkdir -p -- "$1"; echo keep > "$1/.precious"; }
kept() { [[ -f $1/.precious && $(<"$1/.precious") == keep ]] || fail "lost the files of $1"; }
marked() { [[ -f $1/.palmux-bundle ]] || fail "no marker in $1"; }

precious "$root/a/out"
refused out --out "$root/a/out" --client-out "$root/a/client"
kept "$root/a/out"
[[ ! -e $root/a/client ]] || fail "touched --client-out after refusing --out"

precious "$root/b/client"
refused client-out --out "$root/b/out" --client-out "$root/b/client"
kept "$root/b/client"
[[ ! -e $root/b/out ]] || fail "created --out before checking --client-out"

# Both are checked before either is emptied, so a marked --out survives too.
precious "$root/c/out"
: > "$root/c/out/.palmux-bundle"
precious "$root/c/client"
refused client-out --out "$root/c/out" --client-out "$root/c/client"
kept "$root/c/out"
kept "$root/c/client"

# The marker is a file. A directory of that name says nothing.
precious "$root/d/out"
mkdir "$root/d/out/.palmux-bundle"
refused out --out "$root/d/out" --client-out "$root/d/client"
kept "$root/d/out"

# Missing and empty directories are accepted, and a failed build can be run again.
mkdir -p "$root/e/client"
bundle --out "$root/e/out" --client-out "$root/e/client"
reached_build "missing --out, empty --client-out"
marked "$root/e/out"
bundle --out "$root/e/out" --client-out "$root/e/client"
reached_build "after a failed build"

# The same when the client build fails with part of its output written.
STUB_VITE=partial bundle --out "$root/f/out" --client-out "$root/f/client"
(( rc != 0 )) || fail "a failed client build passed"
marked "$root/f/client"
STUB_VITE=partial bundle --out "$root/f/out" --client-out "$root/f/client"
reached_build "after a partial client build"

# A whole run marks both outputs, keeps the marker out of what is served, and can
# be repeated over its own output.
for run in first second; do
  STUB_VITE=ok bundle --out "$root/g/out" --client-out "$root/g/client"
  (( rc == 0 )) || fail "$run run failed: $(<"$root/log")"
  grep -q 'WARNING: palmux-pty-host not built' "$root/log" || fail "$run run: no warning without Cargo"
  marked "$root/g/out"
  marked "$root/g/client"
  [[ -f $root/g/out/client/index.html ]] || fail "$run run: no client in the bundle"
  [[ ! -e $root/g/out/client/.palmux-bundle ]] || fail "$run run: marker in the served client"
done
# Outside the checkout there is no node_modules to fall back on. A command goes to the CLI,
# through a link too, and anything else to the server.
ln -s -- "$root/g/out/palmux" "$root/linked"
# launches <what it prints last> <args...>
launches() {
  local said
  said=$(cd "$root" && ./linked "${@:2}" 2>&1) || fail "the bundle fails with ${*:2}: $said"
  [[ ${said##*$'\n'} == "$1" ]] || fail "${*:2} ran $said"
}
[[ $(cd "$root" && g/out/palmux --port 1) == $'9.8.7\nserver|--port|1' ]] || fail "the server does not run"
launches server
launches 'server|' ''
launches 'server|stat' stat
launches 'server|.*' '.*'
launches 'server|--port|status' --port status
launches 'cli|9.8.7|open|a b.ts|' open 'a b.ts' ''
launches mcp mcp
for word in download open wait web git comments status notify agent-hook hooks skill \
  -v version -h --help help; do
  launches "cli|9.8.7|$word" "$word"
done
# The server's own: the updater of a 1.x install reads it through this launcher.
launches 'server|--version' --version

# The default outputs need no marker and get none. The committed bin/ has none.
precious "$fake/bin"
precious "$fake/packages/client/dist"
STUB_VITE=ok bundle
(( rc == 0 )) || fail "defaults refused: $(<"$root/log")"
[[ ! -e $fake/bin/.palmux-bundle && ! -e $fake/packages/client/dist/.palmux-bundle ]] ||
  fail "marked a default output"

# A fonts.ts the bundler cannot rewrite stops the build, so no bundle ships without fontkit.
echo 'export const fontkit = { openSync: 1 };' > "$fake/packages/server/src/fonts.ts"
STUB_VITE=ok bundle --out "$root/h/out" --client-out "$root/h/client"
if (( rc == 0 )) || ! grep -q 'Cannot inline fontkit' "$root/log"; then
  fail "bundled without inlining fontkit"
fi
echo "test-bundle-output: passed"
