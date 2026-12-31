# Member Triage Mode (Cloudflare Access)

Member Triage Mode lets non-developer team members (support, operations, PMs) log in through Cloudflare Tunnel + Cloudflare Access and investigate client-reported issues using a global read-only `triage` agent (`agents/triage.md`) while keeping developer/admin workflows unchanged.

## Architecture Overview

```mermaid
flowchart LR
    Member["Member Browser"] --> CF["Cloudflare Tunnel + Access"]
    CF -- "Cf-Access-Jwt-Assertion" --> Auth["cfAccess.ts (JWKS verify)"]
    Auth --> Access["data/access.json (role + projects)"]
    Access --> Proxy["proxy.ts (allowlist + session ownership + SSE filter)"]
    Proxy --> Kilo["kilo serve (triage agent)"]
    Kilo -- "permission.asked" --> Gate["triageGate.ts (background gate)"]
    Gate --> Policy["Mutation blocklist + projectRules + Jev read-only policy"]
    Policy -- "once / reject" --> Kilo
```

- **Backend**: `server/src/cfAccess.ts`, `server/src/access.ts`, `server/src/auth.ts`, `server/src/proxy.ts`, `server/src/triageGate.ts`
- **Agent & installer**: `agents/triage.md`, `scripts/install-triage-agent.sh`
- **Frontend**: `web/src/App.tsx`, `web/src/pages/Dashboard.tsx`, `web/src/pages/Session.tsx`, `web/src/components/SettingsMenu.tsx`
- **Design spec & plan**: [2026-12-24-member-triage-mode-design.md](superpowers/specs/2026-12-24-member-triage-mode-design.md), [2026-12-25-member-triage-mode.md](superpowers/plans/2026-12-25-member-triage-mode.md)

## 1. Install the Global `triage` Agent

Run the idempotent installer on the macOS host (or wherever `kilo serve` runs):

```bash
scripts/install-triage-agent.sh
```

This atomically copies `agents/triage.md` as a regular `0644` file to `${KILO_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/kilo}/agent/triage.md`, replacing any existing file or symlink so macOS TCC protections on `~/Documents` never block `kilo serve`.

What `triage` allows and denies:

- Runs in `mode: primary` with a 5-step read-only investigation workflow and a 3-section Traditional Chinese reply format (結論 / 查到嘅原因同證據 / 建議下一步／點覆客).
- **Denied**: `edit`, `write`, `notebook_edit`, `notebook_execute`, `plan_enter`, `plan_exit`, `todowrite`, `repo_clone`, `agent_manager`, `board_post`, `kilo_memory_save`, and all `task` subagents except `explore`.
- **Allowed**: `read` (including `*.env` / `*.env.*`), `glob`, `grep`, `lsp`, `skill`, `question`, and `task: explore`.
- **Gated (`bash: ask`)**: Automatically evaluated server-side by `triageGate.ts`.

## 2. Configure Cloudflare Access & `data/access.json`

Set `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD` in `.env`, then create `data/access.json` from [data/access.example.json](../data/access.example.json). Changes are hot-reloaded automatically without restarting the container:

```json
{
  "defaultMemberAgent": "triage",
  "users": {
    "dev@company.com": {
      "role": "admin"
    },
    "cs-alice@company.com": {
      "role": "member",
      "projects": [
        "/Users/bellergy/Documents/Projects/project-a"
      ]
    }
  },
  "projectRules": {
    "/Users/bellergy/Documents/Projects/project-a": {
      "allowCommands": [
        "^\\./scripts/check-status\\.sh(\\s|$)"
      ],
      "denyCommands": []
    }
  }
}
```

Access rules:

- `role: "member"` users can only see their assigned `projects` and view sessions inside those projects.
- Interactive actions (send prompt, abort, answer questions, delete session) are restricted to **triage sessions they created themselves** (`data/triage-sessions.json`). Other sessions in the project open in **view-only mode**.
- Verified Cloudflare Access emails missing from `data/access.json` (or marked `"enabled": false`) receive `403` and an unauthorized screen — never falling back to password login.
- `projectRules.<path>.allowCommands` / `denyCommands` add optional per-project regex overrides for the triage command gate (`denyCommands` and the built-in mutation blocklist always win).

## 3. Background Triage Permission Gate (`triageGate.ts`)

Member sessions never show raw shell permission prompts. Instead, `server/src/triageGate.ts` subscribes to `kilo serve` SSE events (plus periodic reconciliation) and evaluates pending permissions for registered triage sessions:

- Hard-blocks mutations across shell wrappers, heredocs, subshells, SQL mutations (`INSERT`/`UPDATE`/`DELETE`/`DROP`/`TRUNCATE`/`ALTER`), file writes, service restarts, and ambiguous variable bindings.
- Checks `projectRules` (`denyCommands` wins over `allowCommands`).
- Uses Jev read-only policy (`REQUESTY_JEV_KEY`) — and gateway inspection for external/inline scripts — to approve safe read-only commands (`once`) and reject mutating or unclassified commands with a clear message.
- Fails closed if `data/triage-sessions.json` is corrupt or unreadable (refuses to overwrite it).

## 4. Member UI Behaviour

- Header displays a `<email> · Read-only Triage` pill and hides admin-only controls (`PermissionInbox`, `JevAutoApprove`, `/models` route, and command analysis settings in `SettingsMenu`).
- `SettingsMenu` displays the Cloudflare Access identity notice for `cf-access` sessions and routes **Sign out** to Cloudflare Access's `/cdn-cgi/access/logout` endpoint (instead of `/login`). Unauthorized / auth-required Cloudflare Access screens also expose a **Sign out** link so users can switch accounts.
- Requests arriving with Cloudflare Tunnel / Access headers (`cf-access-jwt-assertion`, `cf-connecting-ip`, `cf-ray`, `cf-visitor`) **never** fall back to the shared password cookie.
- Opening `http://127.0.0.1:5050` or `http://kilocode-web.orb.local` directly (without Cloudflare headers) keeps the `KILO_WEB_PASSWORD` login screen as an emergency/developer fallback resolving to `role: "admin"`.

## 5. Verification

Run the triage-specific test suites:

```bash
npm run test:unit -- access cfAccess proxy triageAgent triageGate
E2E_BACKEND_PORT=3200 E2E_BASE_URL=http://127.0.0.1:3200 npx playwright test e2e/member-auth.spec.ts e2e/member-triage.spec.ts
```
