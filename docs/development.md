# Development

## Prerequisites

- Node.js 20+ (with npm workspaces)
- Kilo CLI (`kilo` available on `PATH`) — only required when running against a real `kilo serve` (mocked unit & E2E tests do not need it)
- Optional: Docker + [OrbStack](https://orbstack.dev) if testing container builds locally

## Getting Started

1. Install dependencies for both workspaces (`server` and `web`):

   ```bash
   npm install
   ```

2. Copy `.env.example` to `.env` and configure any needed values:

   ```bash
   cp .env.example .env
   ```

   For local development, unset `KILO_SERVER_URL` lets the backend spawn its own `kilo serve`, or set `KILO_SERVER_URL=http://127.0.0.1:4096` to attach to an existing one. See [Deployment — Environment variables](deployment.md#environment-variables) for the full list.

3. Start the backend and frontend dev servers together:

   ```bash
   npm run dev
   ```

   - Backend (`tsx watch server/src/index.ts`): `http://127.0.0.1:3100`
   - Frontend (Vite dev server, proxies `/api` to `:3100`): `http://127.0.0.1:5173`

Open `http://127.0.0.1:5173` in your browser.

> **Tip:** If you are working on the local analysis gateway (Ollama on the host), set `JEV_ANALYZE_URL=http://127.0.0.1:11434` in `.env` (the Docker default uses `host.docker.internal`).

## Workspace Scripts

Run from the repo root:

| Command | Description |
|---|---|
| `npm run dev` | Runs `server` (`tsx watch`) and `web` (`vite`) concurrently |
| `npm run build` | Compiles `server` (`tsc`) and builds `web` (`tsc --noEmit && vite build`) |
| `npm run start` | Starts the compiled backend (`node server/dist/index.js`), serving `web/dist` |
| `npm run typecheck` | Typechecks `server` (src + tests) and `web` without emitting files |
| `npm run test` | Runs server unit tests (`vitest run`) followed by mocked Playwright E2E |
| `npm run test:unit` | Runs server unit tests only |
| `npm run test:e2e` | Runs Playwright E2E suite against the mock `kilo` server |
| `npm run test:real` | Runs Playwright smoke tests against a real `kilo serve` |
| `npm run eval:jev` | Runs Jev accuracy evaluation corpus and prints report |

Package-specific commands can also be run with `-w`:

```bash
npm run dev -w server
npm run dev -w web
npm run typecheck -w server
npm run test -w server
```

## Notes for Contributors

- **Environment loading**: `server/src/env.ts` MUST stay the first import in `server/src/index.ts` because other modules read `process.env` at import time. Real environment variables always take precedence over `.env`.
- **Middleware order in `server/src/app.ts`**:
  - `/api/settings` and `/api/jev` are mounted with `requireAdmin` and JSON body parsers **before** the `/api/kilo` raw-body proxy catch-all.
  - `/api/favourites` requires any authenticated session (`requireAuth`).
  - `/api/health` and `/api/auth/*` remain public (still subject to `ALLOWED_IPS` and `requireSameOrigin`).
- **Triage agent changes**: When editing `agents/triage.md`, re-run `scripts/install-triage-agent.sh` to atomically copy the updated file to `~/.config/kilo/agent/triage.md` (and run `server/test/triageAgent.test.ts`).
- **State files in `data/`**: `favourites.json`, `settings.json`, `triage-sessions.json`, and `jev-audit.jsonl` are runtime state. Only `data/access.example.json` is committed.
- **Port conflict with E2E**: The dev server runs on `:3100`. To run Playwright E2E alongside `npm run dev`, override `E2E_BACKEND_PORT` and `E2E_BASE_URL` (see [Testing](testing.md)).
