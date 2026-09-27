#!/usr/bin/env bash
# Install (or refresh) the launchd agent that runs kilo-password-watch.sh at
# login and keeps it running.
#
# The watcher keeps the live kilo serve password (the VS Code Kilo extension
# auto-spawns the server on :4096 and rotates the password on every extension
# restart) mirrored into a secrets file that the Docker container mount reads
# read-only — see kilo-password-watch.sh.
#
# TCC note: background launchd agents cannot read ~/Documents ("Operation
# not permitted"), so the watcher and its secrets live in
# ~/.config/kilocode-web/ instead. This script copies them there with this
# repo's settings baked in, and points compose at the secrets directory via
# KILO_SECRETS_DIR in .env. Run `docker compose up -d` afterwards if the
# variable is new or changed.
#
# Uninstall:
#   launchctl bootout gui/$(id -u)/com.kilocode-web.kilo-password-watch
#   rm -r ~/Library/LaunchAgents/com.kilocode-web.kilo-password-watch.plist ~/.config/kilocode-web
set -euo pipefail
umask 077

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$root/scripts/lib/env.sh"
label="com.kilocode-web.kilo-password-watch"
config_dir="$HOME/.config/kilocode-web"
watch_copy="$config_dir/scripts/kilo-password-watch.sh"
secrets_dir="$config_dir/secrets"
dest="$HOME/Library/LaunchAgents/$label.plist"
uid="$(id -u)"

# Port resolution matches the watcher's own precedence (.env optional).
port="${KILO_SERVE_PORT:-$(env_get KILO_SERVE_PORT "$root/.env")}"
port="${port:-4096}"

# 1. Copy the watcher (and its lib) out of TCC-protected ~/Documents. The
#    copy keeps the repo's scripts/ layout so the watcher's own root/.. and
#    scripts/lib/env.sh resolution keeps working.
mkdir -p "$config_dir/scripts/lib" "$secrets_dir"
cp "$root/scripts/kilo-password-watch.sh" "$config_dir/scripts/kilo-password-watch.sh"
cp "$root/scripts/lib/env.sh" "$config_dir/scripts/lib/env.sh"
chmod 700 "$config_dir" "$secrets_dir"
chmod 755 "$config_dir/scripts/kilo-password-watch.sh"
xattr -c "$config_dir/scripts/kilo-password-watch.sh" 2>/dev/null || true
rm -f "$config_dir/kilo-password-watch.sh" # legacy copy from an earlier layout

# 2. Point compose at the secrets directory (replace or append in .env).
env_file="$root/.env"
current="$(env_get KILO_SECRETS_DIR "$env_file")"
if [[ "$current" != "$secrets_dir" ]]; then
  export SECRETS_DIR="$secrets_dir"
  touch "$env_file"
  awk 'BEGIN { done = 0 }
    /^KILO_SECRETS_DIR=/ { if (!done) { print "KILO_SECRETS_DIR=" ENVIRON["SECRETS_DIR"]; done = 1 } next }
    { print }
    END { if (!done) print "KILO_SECRETS_DIR=" ENVIRON["SECRETS_DIR"] }' \
    "$env_file" > "$env_file.tmp" && mv "$env_file.tmp" "$env_file"
  chmod 600 "$env_file"
  unset SECRETS_DIR
  echo ".env: KILO_SECRETS_DIR=$secrets_dir (run 'docker compose up -d' to apply)"
fi

# 3. Install the launchd agent (EnvironmentVariables carry the port and the
#    secrets directory; the copy itself has no repo paths baked in).
mkdir -p "$HOME/Library/LaunchAgents"
cat > "$dest" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$label</string>
  <key>ProgramArguments</key>
  <array>
    <string>$watch_copy</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>KILO_SERVE_PORT</key>
    <string>$port</string>
    <key>KILO_SECRETS_DIR</key>
    <string>$secrets_dir</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>/tmp/kilo-password-watch.log</string>
  <key>StandardErrorPath</key>
  <string>/tmp/kilo-password-watch.err.log</string>
</dict>
</plist>
PLIST

# bootout→bootstrap is asynchronous; retry briefly (fresh installs often
# need one beat before the label is free again).
launchctl bootout "gui/$uid/$label" 2>/dev/null || true
booted=""
for _ in 1 2 3 4 5; do
  if launchctl bootstrap "gui/$uid" "$dest" 2>/dev/null; then booted=1; break; fi
  sleep 1
done
[[ -n "$booted" ]] || { echo "error: launchctl bootstrap kept failing for $label" >&2; exit 1; }
launchctl kickstart "gui/$uid/$label"

echo "installed $dest"
echo "watcher: $watch_copy (port $port) -> $secrets_dir/kilo_server_password"
echo "starts now and at login (logs: /tmp/kilo-password-watch.log, /tmp/kilo-password-watch.err.log)"
