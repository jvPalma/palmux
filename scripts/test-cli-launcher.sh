#!/usr/bin/env bash
set -euo pipefail

# A copy of scripts/palmux in a scratch checkout: it runs the built CLI only while nothing the
# build was made from is newer, and the source otherwise. File times are set, never waited for.
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
root=$(cd "$root" && pwd -P)
fail() { echo "test-cli-launcher: $*" >&2; exit 1; }

# A path a pattern could take for the sources, with a space in it.
fake="$root/src/my repo"
server="$fake/packages/server"
shared="$fake/packages/shared"
build="$server/dist/palmux-cli.mjs"
tsx="$fake/node_modules/tsx/dist/cli.mjs"
mkdir -p "$fake/scripts" "$server/src/deep" "$shared/src" "$server/dist" "${tsx%/*}" "$root/path"
cp -- "$REPO/scripts/palmux" "$fake/scripts/"
ln -s -- "$fake/scripts/palmux" "$root/path/palmux"
echo 'console.log(["built", ...process.argv.slice(2)].join("|"));' > "$build"
# tsx gets the source file first.
echo 'console.log(["tsx", ...process.argv.slice(3)].join("|"));' > "$tsx"
inputs=("$server/src/palmux-cli-main.ts" "$server/src/deep/a.ts" "$shared/src/index.ts"
  "$server/package.json" "$shared/package.json" "$fake/package.json" "$fake/yarn.lock"
  "$fake/scripts/build-cli.mjs")
touch -- "${inputs[@]}" "$server/src/notes.md"

# As the owner runs it: through a link on the PATH, from another directory.
palmux() { (cd /tmp && PATH="$root/path:$PATH" command palmux "$@" 2>&1); }
runs() {
  local said
  said=$(palmux "${@:3}") || fail "$1: exit $?: $said"
  [[ $said == "$2" ]] || fail "$1: ran $said"
}
fresh() {
  touch -d '2026-01-01 00:00' -- "${inputs[@]}"
  touch -d '2026-01-02 00:00' -- "$build"
}

fresh
runs "a build newer than its sources" built
runs "arguments" 'built|open|-w|a b.ts||*' open -w 'a b.ts' '' '*'
for input in "${inputs[@]}"; do
  touch -d '2026-01-03 00:00' -- "$input"
  runs "a newer ${input#"$fake/"}" 'tsx|open|a b.ts' open 'a b.ts'
  fresh
done
touch -d '2026-01-03 00:00' -- "$server/src/notes.md"
runs "a newer file no build reads" built

# Whether something is newer cannot be told, so the build does not count.
rm -- "$fake/yarn.lock"
runs "an input that is gone" tsx
touch -d '2026-01-01 00:00' -- "$fake/yarn.lock"
runs "every input back" built
mkdir "$root/stubs"
printf '#!/bin/sh\necho find: broken >&2\nexit 1\n' > "$root/stubs/find"
chmod +x "$root/stubs/find"
PATH="$root/stubs:$PATH" runs "a find that fails" tsx

rm -- "$build"
runs "no build" tsx
rmdir -- "$server/dist"
runs "no dist directory" 'tsx|status' status

printf '#!/bin/sh\necho "own node: $*"\n' > "$root/stubs/node"
chmod +x "$root/stubs/node"
PALMUX_NODE="$root/stubs/node" runs "PALMUX_NODE" \
  "own node: $tsx $server/src/palmux-cli-main.ts skill" skill
echo "test-cli-launcher: passed"
