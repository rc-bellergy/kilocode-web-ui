#!/usr/bin/env bash
# Install (or refresh) the global Kilo custom `triage` agent definition.
#
# Copies agents/triage.md atomically as a regular file (0644) into
# ${KILO_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/kilo}/agent/triage.md,
# replacing any existing file or symlink cleanly so macOS TCC protections on
# ~/Documents never block background/GUI Kilo processes from reading it.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
src="$root/agents/triage.md"
[[ -f "$src" ]] || { echo "error: missing source agent file: $src" >&2; exit 1; }

config_dir="${KILO_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/kilo}"
dest_dir="$config_dir/agent"
dest="$dest_dir/triage.md"

mkdir -p "$dest_dir"

tmp="$(mktemp "$dest_dir/.triage.md.XXXXXX")"
trap 'rm -f "$tmp"' EXIT

cp "$src" "$tmp"
chmod 644 "$tmp"
xattr -c "$tmp" 2>/dev/null || true
mv -f "$tmp" "$dest"
trap - EXIT

echo "installed $dest"
