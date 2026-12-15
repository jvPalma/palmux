#!/usr/bin/env bash
# ── palmux — stop the selected config; --all also stops its PTY hosts ─────────
set -euo pipefail

# Resolve through symlinks: a script linked into ~/.local/bin would
# otherwise take that directory as the repo and look for the repo's
# files one level above it.
_pmx_self="${BASH_SOURCE[0]}"
while [ -L "$_pmx_self" ]; do
  _pmx_dir="$(cd "$(dirname "$_pmx_self")" && pwd -P)"
  _pmx_self="$(readlink "$_pmx_self")"
  case "$_pmx_self" in /*) ;; *) _pmx_self="$_pmx_dir/$_pmx_self" ;; esac
done
REPO="$(cd "$(dirname "$_pmx_self")/.." && pwd -P)"
# Interpret relative PALMUX_CONFIG_DIR from the caller's cwd, as Node does.
# shellcheck source=scripts/palmux-env.sh
. "$REPO/scripts/palmux-env.sh"
palmux_stop "$@"
