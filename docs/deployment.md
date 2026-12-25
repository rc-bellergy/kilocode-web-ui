# Deployment & Security

## Docker + OrbStack (macOS)

### Requirements

- [OrbStack](https://orbstack.dev) — ensure the local Docker context is `orbstack` (`docker context show`; if using Docker Desktop, run `docker context use orbstack`).
- Kilo CLI (`kilo` available in `PATH`).

### Steps

1. Create `.env` in the repo root (copy from `.env.example`):

   ```bash
   cp .env.example .env
   ```

   At minimum, set `KILO_WEB_PASSWORD` for non-local/public deployments.

2. Install the kilo password watcher (one-time on macOS):

   ```bash
   scripts/install-kilo-password-watch.sh
   ```

   The VS Code Kilo extension spawns one `kilo serve` per window, each on its own port with a rotated Basic auth password. The watcher (a `launchd` agent starting at login) mirrors:
   - Every running `kilo serve` into `~/.config/kilocode-web/secrets/kilo_servers.json` (`{pid, port, password}` manifest)
   - The `:4096` (or `KILO_SERVE_PORT`) process password into `secrets/kilo_server_password`

   It writes outside `~/Documents` because macOS TCC blocks background agents from reading `~/Documents`. The installer writes `KILO_SECRETS_DIR` into `.env`; without it, compose falls back to `./secrets` (Linux/dev). The backend re-reads both files on every probe cycle, so rotated passwords and opened/closed windows converge within seconds with no container recreate.

   Manual one-shot sync:

   ```bash
   scripts/kilo-password-watch.sh --once
   ```

3. Build and start the container:

   ```bash
   docker compose up -d --build
   ```

   The container attaches to host `kilo serve` processes via `host.docker.internal`; project paths, git, and `~/.config/kilo` stay on the host.

### URLs

- Local: `http://127.0.0.1:5050` or `http://kilocode-web.orb.local`
- Remote: via Cloudflare Tunnel + Cloudflare Access targeting `http://127.0.0.1:5050`

### Common Commands

```bash
docker compose logs -f                 # follow logs
docker compose down                    # stop container
scripts/kilo-password-watch.sh --once  # manual password sync
```

## Environment Variables

The backend loads the repo-root `.env` on startup. **Real environment variables always win** (that is how `docker-compose.yml`'s `environment:` overrides `.env`).

### Core & Auth

| Variable | Default | Meaning |
|---|---|---|
| `KILO_WEB_PASSWORD` | `kilo` | Shared login password for the web UI (logs a warning if unset; always set in production) |
| `CF_ACCESS_TEAM_DOMAIN` | – | Cloudflare Access team domain (e.g. `https://<team>.cloudflareaccess.com`) for JWKS verification |
| `CF_ACCESS_AUD` | – | Cloudflare Access Application Audience (`aud`) tag paired with `CF_ACCESS_TEAM_DOMAIN` |
| `ALLOWED_IPS` | – (allow all) | Comma-separated IP/CIDR allowlist for native runs; invalid entries fail startup |
| `PORT` / `HOST` | `3100` / `127.0.0.1` | Backend listen port / address (Docker sets `HOST=0.0.0.0`) |
| `COOKIE_SECURE` | `0` | Set to `1` when serving over HTTPS |
| `KILO_WEB_DATA_DIR` | `./data` | Override location of runtime JSON data files |

### `kilo serve` Connection

| Variable | Default | Meaning |
|---|---|---|
| `KILO_CLI_PATH` | `kilo` | Path to `kilo` CLI for spawn mode |
| `KILO_SERVE_PORT` | `4096` | Default host `kilo serve` port followed by `kilo-password-watch.sh` and compose |
| `KILO_SECRETS_DIR` | `./secrets` | Directory mounted read-only as `/app/secrets` in Docker |
| `KILO_SERVER_URL` | – | Attach mode target (compose sets `http://host.docker.internal:${KILO_SERVE_PORT:-4096}`) |
| `KILO_SERVER_USERNAME` / `KILO_SERVER_PASSWORD` | `kilo` / – | Attach mode Basic auth fallback (spawn mode generates random credentials) |
| `KILO_SERVER_PASSWORD_FILE` | – | File re-read on every attach attempt (compose: `/app/secrets/kilo_server_password`; empty file = unsecured target) |
| `KILO_SERVERS_FILE` | – | Manifest of all running `kilo serve` processes (compose: `/app/secrets/kilo_servers.json`) |

### Jev Auto-Approve & Analysis

| Variable | Default | Meaning |
|---|---|---|
| `REQUESTY_JEV_KEY` | – | requesty.ai router API key; unset disables Jev classification (and triage auto-checks) |
| `JEV_API_URL` | `https://router.requesty.ai/v1` | OpenAI-compatible router base URL for Jev |
| `JEV_MODEL_ID` | `typesafe/jev-1.13.0` | Jev model ID (version pinned deliberately) |
| `JEV_TIMEOUT_MS` | `20000` | Per-command classification timeout (`504` past it) |
| `JEV_BLOCKLIST_EXTRA` | – | Comma-separated extra regexes appended to the blocklist |
| `JEV_T_*` | see [Jev](jev-auto-approve.md) | `mapRisk` thresholds (`HIGH_DESTROYS` `0.6`, `HIGH_LEAKS` `0.35`, `LOW_READS` `0.5`, `LOW_DESTROYS`/`LOW_LEAKS`/`LOW_GLOBAL` `0.35`) |
| `JEV_ANALYZE_URL` | `http://host.docker.internal:11434` | Fallback base URL for model second opinion when UI settings are empty (host dev: `http://127.0.0.1:11434`) |
| `JEV_ANALYZE_MODEL` | `qwen3.8:27b-mlx` | Fallback model tag when UI settings are empty |
| `JEV_ANALYZE_TIMEOUT_MS` | `120000` | Second-opinion timeout (`504` past it) |
| `JEV_ANALYZE_CONCURRENCY` | `1` | Max simultaneous analysis calls |
| `JEV_ENRICH` | `1` | Script-content routing for `.py` runs (`0` disables) |
| `JEV_SCRIPT_MAX_BYTES` | `16384` | Script content cap in chars |
| `JEV_ENRICH_TIMEOUT_MS` | `3000` | Session-transcript fetch timeout for script lookup |
| `JEV_GATEWAY_CLASSIFY_TIMEOUT_MS` | `60000` | Gateway rating timeout for script cases |
| `JEV_GATEWAY_CLASSIFY_CONCURRENCY` | `2` | Max parallel gateway script ratings |

## Security Model

- **Network layer (Docker)**: Port is published only on `127.0.0.1:5050` (loopback). LAN/ZeroTier direct access is refused; remote access goes through Cloudflare Tunnel + Cloudflare Access. Inside Docker, compose clears `ALLOWED_IPS` because every client IP appears as the OrbStack gateway.
- **App layer (native)**: When running via `npm start`, client IPs are real and `ALLOWED_IPS` applies to every route (health, login, API, SPA). Non-listed IPs receive `403`.
- **HTTP security headers**: Sets `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, strict CSP, and HSTS on HTTPS requests, plus `Cache-Control: no-store` on `/api/*`.
- **Same-origin protection**: All `/api` requests enforce same-origin checks (`requireSameOrigin`).
- **Authentication**:
  - Local/emergency password login uses HMAC-signed cookies with a per-startup secret (restarting the backend logs everyone out). Login is rate-limited (10 failed tries/minute per IP and global).
  - External requests carrying Cloudflare Tunnel headers must authenticate via verified Cloudflare Access JWTs and never fall back to the shared password cookie.
  - Set `COOKIE_SECURE=1` when serving over HTTPS.
- **Secrets**: `.env` is gitignored and never baked into the Docker image. The macOS secrets directory (`~/.config/kilocode-web/secrets`) uses mode `700` with mode `600` files, mounted read-only in Docker. The analysis API key in `data/settings.json` is write-only (never returned by the API) with best-effort `chmod 600`.
