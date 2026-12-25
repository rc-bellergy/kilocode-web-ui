# Architecture

Kilo Code Web is an npm workspace monorepo containing two packages (`server` and `web`) plus host scripts and a custom read-only `triage` agent.

```mermaid
flowchart LR
    Browser["Browser (React SPA)"] -- "/api/*" --> Server["Express 5 Backend (:3100)"]
    Server -- "Auth / Settings / Favourites / Jev" --> Data["data/*.json & jev-audit.jsonl"]
    Server -- "REST + multiplexed SSE" --> Kilo1["kilo serve :4096"]
    Server -- "Manifest fan-out" --> Kilo2["kilo serve :other (VS Code windows)"]
    Server -- "HTTPS (opt-in)" --> Jev["TypeSafe Jev (requesty.ai)"]
    Server -- "HTTP (opt-in)" --> Analyze["Analysis Gateway (Ollama / OpenAI-compatible)"]
```

## Repository Structure

```text
kilocode-web/
├── agents/
│   └── triage.md                  # Global read-only triage agent definition
├── data/                          # Persistent runtime state (mounted in Docker)
│   ├── access.example.json        # Template for Cloudflare Access RBAC & project rules
│   ├── favourites.json            # Server-side model favourites
│   ├── settings.json              # Server-side settings (incl. command analysis config)
│   ├── triage-sessions.json       # Registry of member-created triage sessions
│   └── jev-audit.jsonl            # Append-only Jev classification & analysis audit log
├── docs/                          # Documentation (this folder)
├── e2e/                           # Playwright E2E tests against mock kilo serve
├── e2e-real/                      # Playwright smoke tests against real kilo serve
├── scripts/
│   ├── install-kilo-password-watch.sh  # Installs launchd password watcher (macOS)
│   ├── kilo-password-watch.sh          # Mirrors running kilo serve ports & passwords
│   ├── install-triage-agent.sh         # Atomically installs agents/triage.md (TCC-safe)
│   ├── jev-eval-run.ts / report.ts     # Jev accuracy evaluation harness
│   ├── jev-eval-corpus.jsonl           # Labelled shell command eval corpus
│   └── jev-script-eval.ts              # External .py script rating eval harness
├── server/                        # Express 5 + TypeScript backend
│   ├── src/
│   └── test/                      # Vitest unit tests
├── web/                           # React 19 + Vite + Zustand + Tailwind v4 SPA
│   └── src/
├── docker-compose.yml             # Loopback-bound container deployment
├── Dockerfile
├── playwright.config.ts
└── playwright.real.config.ts
```

## Backend (`server/src/`)

| File | Responsibility |
|---|---|
| `index.ts` | Entry point: loads `.env` first, checks auth config, starts Express, initializes `kilo`, starts triage gate, handles graceful shutdown |
| `env.ts` | Loads repo-root `.env` without overriding real environment variables |
| `app.ts` | Express app factory: security headers, CSP, IP allowlist, cookie parser, same-origin check, principal middleware, routers, static SPA fallback |
| `ipAllowlist.ts` | Optional comma-separated IP/CIDR allowlist (`ALLOWED_IPS`); rejects invalid entries on startup |
| `auth.ts` | Password login, HMAC-signed session cookies, rate limiting, Cloudflare Access principal resolution, `requireAuth` / `requireAdmin` / `requireSameOrigin` |
| `cfAccess.ts` | Cloudflare Access JWT verification via JWKS (`${CF_ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`) and tunnel header detection |
| `access.ts` | Hot-reloaded `data/access.json` loader (users, roles, projects, `projectRules`) and `data/triage-sessions.json` registry (fails closed on corrupt files) |
| `kilo.ts` | Manages `kilo serve` lifecycle in **spawn** mode (starts CLI with random creds) or **attach** mode (reads password file & manifest, auto-recovers up to 5 consecutive failures) |
| `proxy.ts` | Proxies `/api/kilo/*` to `kilo serve`, fans out per-process endpoints across manifest targets, multiplexes SSE, enforces member allowlists & session ownership |
| `triageGate.ts` | Background permission gate for triage sessions: subscribes to SSE, validates bash/tool requests against mutation blocklist + project rules + Jev read-only policy |
| `jev.ts` | Jev classification router (`/api/jev/*`), secret redaction, deterministic blocklist, `mapRisk` thresholds, model second opinion, and rotating audit log |
| `jev-enrich.ts` | Detects external `.py` script runs, recovers script content from session transcripts, and prepares evidence payloads for gateway rating |
| `settings.ts` | Server-side `/api/settings` router backed by `data/settings.json` (write-only API key with last-4 hint) |
| `favourites.ts` | Server-side `/api/favourites` router backed by `data/favourites.json` |

### Backend API Routes

| Prefix | Auth | Purpose |
|---|---|---|
| `GET /api/health` | Public (IP-allowlisted) | Backend + `kilo serve` readiness and mode (`spawned` / `attached`) |
| `/api/auth/*` | Public / session | Login, logout, and `GET /api/auth/session` (principal role, email, `authMethod`) |
| `/api/favourites` | Authenticated | Global model favourites list |
| `/api/settings` | Admin only | App settings including command analysis gateway config |
| `/api/jev/*` | Admin only | Jev status, classification, and model second-opinion analysis |
| `/api/kilo/*` | Authenticated | Raw-body proxy to `kilo serve` (filtered/allowlisted for `role: "member"`) |

## Frontend (`web/src/`)

| Path | Responsibility |
|---|---|
| `main.tsx` / `App.tsx` | Router, auth session bootstrap, member/unauthorized screens, header bar, health polling, title badge, toasts |
| `store.ts` | Zustand store: auth principal, projects, sessions, messages, permissions, questions, SSE state, notifications |
| `pages/Login.tsx` | Shared-password login screen (local/emergency admin access) |
| `pages/Dashboard.tsx` | Project switcher, session list with live status, create/delete session |
| `pages/Session.tsx` | Chat view, composer, agent/model selectors, abort, view-only banner for other members' triage sessions |
| `pages/Models.tsx` | Model catalog and favourites management (hidden from members) |
| `components/MessageList.tsx` | Streaming messages, reasoning, tool call cards, files, subtasks, compaction/retry parts |
| `components/Markdown.tsx` | Marked + DOMPurify XSS-sanitized markdown renderer |
| `components/ModeSelect.tsx` / `ModelSelect.tsx` / `ProjectSelect.tsx` | Composer & top-bar selectors |
| `components/PermissionInbox.tsx` | Permission approval drawer (`Allow once` / `Always allow` / `Reject` with feedback) |
| `components/QuestionForm.tsx` | Interactive UI for `question.asked` prompts |
| `components/PlanCard.tsx` / `PlanViewer.tsx` | Inline plan preview and modal/viewer for agent plan files |
| `components/JevAutoApprove.tsx` / `JevAssessment.tsx` | Shield toggle, risk level selector, verdict badges, and model second-opinion display |
| `components/SettingsMenu.tsx` | Gear menu: notifications, command analysis settings, sign-out / CF Access notice |
| `lib/api.ts` | Typed fetch wrappers |
| `lib/events.ts` | SSE client with reconnect and gap-fill |
| `lib/notify.ts` | Browser notifications, title badge, optional beep |
| `lib/jevScript.ts` | Client-side `.py` script detection mirroring `server/src/jev-enrich.ts` |
| `lib/types.ts` | TypeScript interfaces mirroring `kilo serve` and backend payloads |

## Multi-Window Manifest Fan-Out

Sessions and message transcripts live in the shared `~/.kilo` database, so any `kilo serve` process can serve them. However, **pending permissions, pending questions, and busy statuses are stored in memory per process**.

When running in attach mode with `KILO_SERVERS_FILE` (populated by `scripts/kilo-password-watch.sh`):

- `GET /permission`, `GET /question`, and `GET /session/status` are fanned out across every running `kilo serve` entry and merged.
- Permission and question replies are routed back to the exact `kilo serve` process holding that request ID.
- The SSE event stream is multiplexed across all upstream targets into a single client stream (`server.connected` frames are throttled so multiple targets reconnecting trigger one gap-fill).
