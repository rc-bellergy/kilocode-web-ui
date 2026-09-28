#!/usr/bin/env bash
# Mirror every running `kilo serve` into the secrets directory:
#
#   kilo_servers.json      manifest [{pid, port, password}, ...] — one entry
#                          per serve process (the VS Code Kilo extension spawns
#                          one per window, each on a random port with its own
#                          rotated password). The backend fans out per-process
#                          state (pending permissions/questions, busy statuses)
#                          across all manifest targets.
#   kilo_server_password   legacy single password for the process listening on
#                          :${KILO_SERVE_PORT:-4096} (KILO_SERVER_URL target).
#
# The Docker container bind-mounts the secrets dir read-only and the backend
# re-reads both files on every probe cycle, so rotated passwords, new windows
# and closed windows all converge within one watcher interval.
#
# Usage: scripts/kilo-password-watch.sh [--once] [interval-seconds]
#   --once              write once and exit (manual sync)
#   interval-seconds    poll cadence in loop mode (default 5)
#
# Loop mode never exits on transient errors (kilo not started yet, machine
# still booting); install it at login with scripts/install-kilo-password-watch.sh.
#
# Passwords are never printed and never persisted anywhere except these files.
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
manifest_file="$secrets_dir/kilo_servers.json"
tmp_file="$secrets_dir/.kilo_secrets.tmp"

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

# Listening TCP port of a pid (first LISTEN entry); empty when none.
# -a ANDs the -p and -iTCP filters (without it lsof ORs them and reports
# system-wide sockets).
port_of_pid() {
  lsof -nP -a -p "$1" -iTCP -sTCP:LISTEN 2>/dev/null | awk 'NR > 1 {
    n = split($9, a, ":")
    if (n >= 2) { print a[n]; exit }
  }'
}

# KILO_SERVER_PASSWORD from the process environment; empty when unsecured.
password_of_pid() {
  if [[ "$(uname)" == "Darwin" ]]; then
    ps eww -p "$1" -o command= 2>/dev/null | tr ' ' '\n' | sed -n 's/^KILO_SERVER_PASSWORD=//p' | head -n1 || true
  else
    tr '\0' '\n' < "/proc/$1/environ" 2>/dev/null | sed -n 's/^KILO_SERVER_PASSWORD=//p' | head -n1 || true
  fi
}

json_escape() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'; }

# One poll: rediscover every `kilo serve`, rewrite the manifest when it
# changed (so external edits also self-heal), and keep the legacy single
# password file pointed at the :$port process when one is listening.
sync_once() {
  local pids pid sport spw entries legacy_pw current has_listener count
  # ps+awk instead of pgrep -f: pgrep's full-command matching silently misses
  # some long-running processes on macOS (KERN_PROCARGS quirks). The [k]
  # bracket keeps the awk's own argv from matching.
  pids="$(ps ax -o pid=,command= | awk '/[k]ilo serve/ {print $1}' | sort -n)"
  entries=""
  legacy_pw=""
  has_listener=""
  for pid in $pids; do
    [[ "$pid" == "$$" ]] && continue
    sport="$(port_of_pid "$pid" || true)"
    [[ -z "$sport" ]] && continue
    spw="$(password_of_pid "$pid" || true)"
    [[ -n "$entries" ]] && entries+=","
    entries+="{\"pid\":$pid,\"port\":$sport,\"password\":\"$(json_escape "${spw:-}")\"}"
    if [[ "$sport" == "$port" ]]; then legacy_pw="${spw:-}"; has_listener=1; fi
  done
  entries="[$entries]"

  local current_manifest
  current_manifest="$(cat "$manifest_file" 2>/dev/null || true)"
  if [[ "$entries" != "$current_manifest" ]]; then
    printf '%s' "$entries" > "$tmp_file"
    mv "$tmp_file" "$manifest_file" # atomic within the bind-mounted directory
    chmod 600 "$manifest_file"
    count=0
    [[ "$entries" != "[]" ]] && count=$(printf '%s' "$entries" | grep -o '"pid"' | wc -l | tr -d ' ')
    echo "$(date '+%F %T') manifest: $count kilo serve process(es) -> $manifest_file" >&2
  fi

  # Legacy single-password file: only the :$port process, only while it runs
  # (loop mode keeps the last known password when it disappears).
  current="$(cat "$secret_file" 2>/dev/null || true)"
  if [[ -n "$has_listener" && "$legacy_pw" != "$current" ]]; then
    printf '%s' "$legacy_pw" > "$tmp_file"
    mv "$tmp_file" "$secret_file"
    chmod 600 "$secret_file"
    echo "$(date '+%F %T') port $port: password $(show "$legacy_pw") (was $(show "$current"))" >&2
  elif [[ -z "$has_listener" && $once -eq 1 ]]; then
    echo "note: nothing is listening on port $port (manifest still written)" >&2
  fi
  return 0
}

if [[ $once -eq 1 ]]; then
  sync_once
  echo "synced manifest -> $manifest_file"
  echo "synced port $port -> $secret_file"
  exit 0
fi

echo "watching kilo serve processes -> $manifest_file (every ${interval}s)"
while :; do
  sync_once || true
  sleep "$interval" || sleep 5
done
