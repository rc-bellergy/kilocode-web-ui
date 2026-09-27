#!/usr/bin/env bash
# Keep ./secrets/kilo_server_password in sync with the live
# KILO_SERVER_PASSWORD of the kilo serve listening on :${KILO_SERVE_PORT:-4096}
# (typically the VS Code Kilo extension's auto-spawned server, whose password
# rotates on every extension restart). The Docker container bind-mounts
# ./secrets read-only and the backend re-reads the file on every attach
# attempt, so a rotated password recovers automatically — no container
# recreate, no .env edits.
#
# Usage: scripts/kilo-password-watch.sh [--once] [interval-seconds]
#   --once              write once and exit (manual sync)
#   interval-seconds    poll cadence in loop mode (default 5)
#
# Loop mode never exits on transient errors (kilo not started yet, machine
# still booting); install it at login with scripts/install-kilo-password-watch.sh.
#
# The password is never printed and never persisted anywhere except the file.
set -euo pipefail
umask 077

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$root/scripts/lib/env.sh"
env_file="$root/.env"
port="${KILO_SERVE_PORT:-$(env_get KILO_SERVE_PORT "$env_file")}"
port="${port:-4096}"
# The launchd-installed copy runs from ~/.config/kilocode-web (TCC blocks
# background agents from ~/Documents), so the secrets directory comes from
# KILO_SECRETS_DIR — the installer sets it. Repo-relative default for dev.
secrets_dir="${KILO_SECRETS_DIR:-$root/secrets}"
secret_file="$secrets_dir/kilo_server_password"
tmp_file="$secrets_dir/.kilo_server_password.tmp"

once=0
interval=5
for arg in "$@"; do
  if [[ "$arg" == "--once" ]]; then
    once=1
  elif [[ "$arg" =~ ^[0-9]+$ ]]; then
    interval="$arg"
  else
    echo "usage: $0 [--once] [interval-seconds]" >&2
    exit 2
  fi
done

mkdir -p "$secrets_dir"
chmod 700 "$secrets_dir"
trap 'rm -f "$tmp_file"' EXIT

show() { if [[ -z "$1" ]]; then echo "(empty)"; else echo "***"; fi; }

# One poll: extract the live password from the serving process and rewrite
# the file when it differs from the file's current content (so external edits
# also self-heal). Empty/missing env means the target runs unsecured; that is
# valid (the backend then sends no auth header).
sync_once() {
  local pid live_pw current
  current="$(cat "$secret_file" 2>/dev/null || true)"
  pid="$(lsof -nP -iTCP:"$port" -sTCP:LISTEN -t 2>/dev/null | head -n1 || true)"
  if [[ -z "$pid" ]]; then
    if [[ $once -eq 1 ]]; then
      echo "error: nothing is listening on port $port" >&2
      echo "hint: start kilo first (the VS Code Kilo extension auto-spawns 'kilo serve' on :4096)" >&2
      return 1
    fi
    return 0 # loop mode: kilo not up (yet) — keep the last known password
  fi
  if [[ "$(uname)" == "Darwin" ]]; then
    live_pw="$(ps eww -p "$pid" -o command= | tr ' ' '\n' | sed -n 's/^KILO_SERVER_PASSWORD=//p' | head -n1 || true)"
  else
    live_pw="$(tr '\0' '\n' < "/proc/$pid/environ" 2>/dev/null | sed -n 's/^KILO_SERVER_PASSWORD=//p' | head -n1 || true)"
  fi
  live_pw="${live_pw:-}"
  if [[ "$live_pw" == "$current" ]]; then return 0; fi
  printf '%s' "$live_pw" > "$tmp_file"
  mv "$tmp_file" "$secret_file" # atomic within the bind-mounted directory
  chmod 600 "$secret_file"
  echo "$(date '+%F %T') port $port pid $pid: password $(show "$live_pw") (was $(show "$current"))" >&2
  return 0
}

if [[ $once -eq 1 ]]; then
  sync_once
  echo "synced port $port -> $secret_file"
  exit 0
fi

echo "watching port $port -> $secret_file (every ${interval}s)"
while :; do
  sync_once || true
  sleep "$interval" || sleep 5
done
