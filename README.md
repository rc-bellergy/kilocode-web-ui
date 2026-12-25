# Kilo Code Web

A self-hosted web app for using [Kilo Code](https://kilo.ai) in the browser. The Node backend runs on `kilo serve` (the Kilo CLI): it can spawn a new instance automatically or attach to running VS Code / CLI instances.

## Goals

- Use Kilo Code without opening VS Code
- Access and monitor agent sessions from any device (phone, tablet, desktop)
- Self-host and self-manage with one Node backend and one password (or Cloudflare Access for teams)

## Features

- **Password & team authentication**: HMAC-signed session cookie with rate limiting for local/admin use, plus optional [Cloudflare Access Member Triage Mode](docs/member-triage-mode.md)
- **Multi-project & multi-window**: Switch projects/worktrees in the top bar; automatically fans out permissions, questions, busy status, and SSE streams across all running `kilo serve` processes
- **Real-time session dashboard & chat**: Live busy/retrying/offline status, streaming replies, reasoning, tool call cards, plan viewer, markdown (XSS-sanitized), and abort support
- **Model & agent controls**: Per-browser agent mode and model selection, plus server-side model favourites (`/models`)
- **Permission & question inbox**: Approve (`Allow once` / `Always allow` / `Reject`) and answer interactive agent questions across windows
- **Browser notifications**: System notifications, title badge, and optional beep for permissions, questions, and completions (while tab is open)
- **Jev auto-approve (opt-in)**: Risk-classifies shell commands and `.py` scripts with a deterministic blocklist + TypeSafe Jev and optional model second opinion — see [Jev auto-approve](docs/jev-auto-approve.md)
- **Auto recovery**: Restarts or reconnects automatically when `kilo serve` crashes

## Quick Start

### Docker + OrbStack (recommended for macOS)

```bash
cp .env.example .env                     # set KILO_WEB_PASSWORD (and optional keys)
scripts/install-kilo-password-watch.sh   # one-time: syncs VS Code kilo serve passwords
docker compose up -d --build
```

Open `http://127.0.0.1:5050` or `http://kilocode-web.orb.local`. See [Deployment](docs/deployment.md) for full details.

### Local development

```bash
npm install        # installs server + web workspaces
npm run dev        # backend :3100 (watch) + Vite :5173 (proxies /api)
```

Open `http://127.0.0.1:5173`. See [Development](docs/development.md) for build, scripts, and environment setup.

## Documentation

| Guide | Contents |
|---|---|
| [Architecture](docs/architecture.md) | System overview, repo structure, server & web modules, API routes, multi-window fan-out |
| [Development](docs/development.md) | Prerequisites, local workflow, npm scripts, adding features, code layout |
| [Testing](docs/testing.md) | Unit tests (Vitest), mocked E2E (Playwright), real `kilo serve` E2E, Jev eval harnesses |
| [Deployment](docs/deployment.md) | Docker + OrbStack, password watcher, environment variables, security model |
| [Usage](docs/usage.md) | Using the web UI: projects, sessions, chat, models/favourites, permissions, questions, plans, settings |
| [Jev auto-approve](docs/jev-auto-approve.md) | Classification flowchart, blocklist, thresholds, script-content routing, model second opinion, eval results |
| [Member Triage Mode](docs/member-triage-mode.md) | Read-only `triage` agent, Cloudflare Access auth, `data/access.json`, background permission gate, member UI |

Design specs and implementation plans live under [docs/superpowers/](docs/superpowers/).

## Common Commands

```bash
npm run dev              # start backend (:3100) + frontend (:5173)
npm run build            # build server + web
npm run typecheck        # typecheck server + web
npm run test:unit        # server unit tests (vitest)
npm run test:e2e         # Playwright E2E with mock kilo
npm run test:real        # Playwright E2E against a real kilo serve
docker compose logs -f   # view container logs
docker compose down      # stop container
```
