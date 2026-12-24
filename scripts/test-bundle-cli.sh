#!/usr/bin/env bash
set -euo pipefail

# The real bundle, copied away from the checkout and its node_modules, answers as the `palmux`
# command with Node alone and no server running. It builds the web client and the PTY host too.
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
fail() { echo "test-bundle-cli: $*" >&2; exit 1; }

node "$REPO/scripts/bundle.mjs" --out "$root/bundle" --client-out "$root/bundle-client"
cp -r -- "$root/bundle" "$root/unpacked"
rm -r -- "$root/bundle"
mkdir "$root/home"
cd "$root/unpacked"

# None of the caller's configuration, terminal or tmux, and a port that nothing serves.
clean() {
  env -i PATH="$PATH" HOME="$root/home" PALMUX_CONFIG_DIR="$root/cfg" PALMUX_PORT=45997 "$@"
}
version=$(node -p 'require(process.argv[1]).version' "$REPO/package.json")

# What the updater asks both parts before it keeps a bundle.
said=$(clean ./palmux version) || fail "version: exit $?"
[[ $said == "palmux $version" ]] || fail "version printed $said"
# What the updater of a 1.x install asks.
said=$(clean ./palmux --version) || fail "--version: exit $?"
[[ $said == "$version" ]] || fail "--version printed $said"
said=$(clean node palmux.mjs --version) || fail "the server's --version: exit $?"
[[ $said == "$version" ]] || fail "the server's --version printed $said"
said=$(clean ./palmux skill) || fail "skill: exit $?"
[[ $said == $'---\nname: palmux\n'* ]] || fail "skill printed $said"

initialize='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"test","version":"1"}}}'
said=$(clean ./palmux mcp <<< "$initialize") || fail "mcp: exit $?"
node -e '
  const { id, result } = JSON.parse(process.argv[1]);
  process.exitCode = id === 1 && result.serverInfo.name === "palmux" ? 0 : 1;
' "$said" || fail "mcp answered $said"

said=$(echo '{}' | clean timeout 2 ./palmux agent-hook 2>&1) || fail "agent-hook: exit $?"
[[ -z $said ]] || fail "agent-hook printed $said"
echo "test-bundle-cli: passed"
