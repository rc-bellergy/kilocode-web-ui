# Non-Developer Member Triage Mode Design

Date: 2026-12-24
Status: Draft (Pending Approval)

## 1. Intent and Why

`kilocode-web` was originally built for developers to remotely control `kilo serve` sessions across projects. Today, when external clients report that a system has a problem, non-developer team members (support, operations, PMs, account managers) must escalate every report to the programming team to investigate. Many reported issues turn out not to be software bugs at all (for example, expected business logic, configuration state, or client operational mistakes).

This project extends `kilocode-web` so trusted non-developer team members can log in and ask a restricted **Triage Agent** to investigate issues directly—including reading project documentation/code and connecting to project servers (via existing SSH/scripts/skills documented in each project) to inspect logs, services, and database state—so they can triage first-line issues and respond to clients without interrupting developers, while developers can still open a triage session link if an issue turns out to be a real bug.

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **Identity-based access control via Cloudflare Access (`1B`)**: Recognize external users automatically by their verified Cloudflare Access email (no password screen on Cloudflare Access) and map each user to a role (`admin` or `member`) and an explicit list of allowed projects in `data/access.json` (`3A`), while keeping the password login page strictly for direct local `127.0.0.1` / OrbStack emergency/dev access (without Cloudflare headers).
- **Project isolation for members**: Ensure `member` users can only list, switch to, and query projects explicitly granted to them.
- **View-all, operate-own session rules within allowed projects (`2`)**: Within their allowed projects, allow `member` users to **view all sessions** (their own sessions, other colleagues' triage sessions, and developer sessions) in real time, while strictly restricting all interactive operations (sending prompts, aborting, answering questions, deleting) to **only the sessions created by that member themselves**.
- **Read-only server & codebase investigation without per-project rewrites**: Provide a shared `triage` Kilo custom agent that automatically leverages each project's existing `AGENTS.md`, skills, check records, and diagnostic scripts, blocks file modifications, and explains findings in non-developer business language.
- **Zero technical permission prompts for members**: Handle `bash` / `ssh` permission checks automatically on the `kilocode-web` backend using a read-only Jev classification gate + deterministic mutation blocklist + optional per-project command allowlist overrides, so non-technical users never see or approve raw shell permission dialogs.
- **Simplified member UI**: Hide developer-only controls (`ModeSelect`, `ModelSelect`, `PermissionInbox`, `JevAutoApprove` shield, `/models`, and Jev gateway settings) when logged in as `member`.

### Non-Goals
- **Hiding sensitive files or secrets from team members**: Users are trusted internal colleagues. Preventing secret disclosure (`.env`, config files, logs) is explicitly not a requirement; the boundary is accidental damage prevention ("防呆"), not hostile multi-tenant sandboxing.
- **Web Admin CRUD UI for user management**: User-to-project mappings live in `data/access.json` on the server (hot-reloaded per request) rather than a browser management dashboard.
- **Per-project mandatory setup**: Projects should work with the global `triage` agent out of the box using their existing `AGENTS.md`/scripts/skills; per-project rules are optional escape hatches only.

### Anti-Goals (What Would Make This a Failure)
- **Exposing `Approve` / `Always allow` shell prompts to non-developers**: Non-technical colleagues cannot judge whether an `ssh` or SQL command is safe; prompting them either blocks triage or trains blind clicking.
- **Allowing a triage session to mutate production servers, databases, or repo files**: Even if a colleague asks the agent to "fix it" or "restart the server", both the agent configuration and the backend command gate must block state mutations.
- **Breaking or slowing down the developer (`admin`) workflow**: Existing VS Code multi-window fan-out, Jev shield toggle, local password login, and unrestricted agent/project access must continue working unchanged for `admin` users.

## 3. Constraints

- **Deployment topology**: `kilocode-web` runs in Docker on OrbStack (`127.0.0.1:5050` -> container `:3100`), attaching over `host.docker.internal` to `kilo serve` processes running natively on the macOS host (where SSH keys, project worktrees, `~/.config/kilo`, and CLI tools live). External users enter through **Cloudflare Tunnel + Cloudflare Access**.
- **Shared `kilo serve` state**: `kilo serve` itself has no multi-user RBAC. All project, session, agent, SSE event, and permission isolation for `member` users must be enforced by `kilocode-web`'s backend before forwarding requests or streaming events.
- **Kilo built-in `ask` mode limitation**: Kilo's built-in `ask` agent hard-denies `ssh` and non-trivial `bash` commands, so server checks require a custom `triage` agent where `edit`/`write` are `deny` and `bash` is `ask` (gated by `kilocode-web`'s backend).

## 4. Approaches Considered

### Approach A: Global `triage` Custom Agent + Backend Server-Side Jev Read-Only Gate (Selected)
- **Summary**: Install one global Kilo custom agent (`~/.config/kilo/agent/triage.md`) that hard-denies file editing/writing tools, enables read/search/skill/question tools, and sets `bash` to `ask`. On the `kilocode-web` backend, automatically intercept `permission.asked` events belonging to triage sessions, check an optional per-project command regex allowlist, enforce a deterministic mutation blocklist (covering shell, SQL, Docker, systemd/PM2 mutations), and classify commands via `jev.ts` using a read-only policy (`reads_only >= 0.5`, `destroys_data < 0.35`, `changes_global_state < 0.35`, ignoring `leaks_secrets`). Auto-reply `once` on pass; auto-reply `reject` with guidance on fail or error.
- **Trade-offs**: Works across heterogeneous projects immediately without per-project setup; handles ad-hoc `ssh` log/DB inspection naturally. Adds ~0.5–2s classification latency per new shell command and depends on `REQUESTY_JEV_KEY` (failing safe to `reject` if offline, unless matched by a project's static `allowCommands`).

### Approach B: Pure Kilo Per-Project Static Bash Allowlists (No Backend Jev)
- **Summary**: Auto-reject all `permission.asked` for members on the backend and rely exclusively on per-project `.kilo/kilo.json` bash glob allowlists or pre-wrapped `./scripts/triage-*.sh` scripts in every project.
- **Trade-offs**: Zero external API dependency and 100% deterministic, but requires upfront setup and ongoing maintenance in every project, and breaks whenever an agent composes a slightly different `ssh` diagnostic pipeline from prose instructions in `AGENTS.md`.

### Approach C: Separate Dedicated `kilo serve` Daemon for Members + Approach A
- **Summary**: Run a second isolated `kilo serve` process on the macOS host with its own XDG database/config directory for `member` traffic, keeping `admin` attached to VS Code's `kilo serve`.
- **Trade-offs**: Physically separates session databases, but adds host operational complexity (`launchd` daemon management, separate port/secret syncing into Docker) and makes it harder for an `admin` developer to seamlessly open and inspect a member's triage session URL in the same UI.

**Decision**: User selected **Approach A**.

## 5. Detailed Architecture & Decisions

### 5.1 Authentication & Identity Resolution (User Decided: Cloudflare Access + Config File)

`kilocode-web` resolves every request to a principal:
```ts
export interface Principal {
  authMethod: "cf-access" | "password"
  email: string | null        // e.g. "bob@company.com" for cf-access; null for local password admin
  role: "admin" | "member"
  projects: string[] | "*"    // normalized absolute host paths (no trailing slash), or "*" for admin
  agents: string[] | "*"      // ["triage"] by default for member; "*" for admin
}
```

1. **Cloudflare Access JWT Verification (`Cf-Access-Jwt-Assertion`)**:
   - Configured via environment variables:
     - `CF_ACCESS_TEAM_DOMAIN` (e.g., `https://<team>.cloudflareaccess.com`)
     - `CF_ACCESS_AUD` (Cloudflare Access Application Audience tag)
   - **[Builder Call]** Verify `Cf-Access-Jwt-Assertion` cryptographically using Node's built-in `node:crypto` against JWKS fetched and cached from `${CF_ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs` (checking signature, `iss`, `aud`, `exp`, and `nbf`), rather than trusting the plain `Cf-Access-Authenticated-User-Email` header alone, so local processes or misconfigured proxies cannot spoof user emails.
   - Extract `email` (lowercased) from the verified JWT payload and look it up in `data/access.json`.
   - If the email exists in `data/access.json` (and `enabled !== false`), attach the resolved `Principal` (`admin` or `member`) directly to `req`—no second password screen is shown.
   - **[Builder Call]** If a valid Cloudflare Access JWT is present on a request, do **not** fall back to the shared password cookie if the email is missing from `data/access.json`; instead return `403` (`{ authenticated: false, forbiddenEmail: email }`) and render a clear "Account `<email>` is not authorized—ask an administrator to add your email" state in the SPA.

2. **Local-Only Password Fallback (`kw_session` cookie — User Selected `1B`)**:
   - External traffic entering via Cloudflare Tunnel + Cloudflare Access carries `Cf-Access-Jwt-Assertion` and never sees the password page.
   - The password login page (`/login` with `KILO_WEB_PASSWORD`) is retained strictly as an emergency/debug fallback when accessing `http://127.0.0.1:5050` or `http://kilocode-web.orb.local` directly on the host machine (where no Cloudflare headers exist), resolving to `{ authMethod: "password", email: null, role: "admin", projects: "*", agents: "*" }`.
   - **[Builder Call]** Any request carrying Cloudflare edge/tunnel headers (`cf-access-jwt-assertion`, `cf-connecting-ip`, `cf-ray`, `cf-visitor`) is treated as tunnel traffic and **never** falls back to the password cookie—if its Cloudflare Access JWT is missing or invalid, it fails closed with `401`.

3. **Session Status Endpoint (`GET /api/auth/session`)**:
   - Extended backward-compatibly:
     ```json
     {
       "authenticated": true,
       "authMethod": "cf-access",
       "email": "bob@company.com",
       "role": "member",
       "agents": ["triage"],
       "forbiddenEmail": null
     }
     ```

### 5.2 Authorization Config (`data/access.json` — User Selected `3A`)

User permissions are managed directly via `data/access.json` in `KILO_WEB_DATA_DIR` (default `<repo>/data/access.json`, mounted via `./data:/app/data` in Docker, with a tracked template at `data/access.example.json` or documented in `README.md`) and re-read on mtime change / per-request (matching `settings.ts`, so edits take effect immediately without restarting the container):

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
        "/Users/bellergy/Documents/Projects/project-a",
        "/Users/bellergy/Documents/Projects/pms-monitor"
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

- **[Builder Call]** Project paths in `users.<email>.projects` and `projectRules` are normalized by stripping trailing slashes (except `"/"`) and matched by exact path equality against `project.worktree` / `session.directory` / `?directory=`, preventing prefix-collision bugs (e.g. `/projects/app` must not match `/projects/app-secret`).
- Optional per-user `"agents": ["triage", ...]` overrides `defaultMemberAgent` if a future specialized read-only agent is created for a specific team.

### 5.3 Session Ownership & View-Only Rules (`data/triage-sessions.json` — User Selected `2`)

- **Problem**: `kilo serve` stores all sessions in one shared SQLite DB, and a newly created session (`POST /session`) has no immutable creator email or triage flag.
- **Registry**: `kilocode-web` maintains `data/triage-sessions.json` (atomic tmp+rename write, cached in memory):
  ```json
  {
    "sessions": {
      "ses_01abc...": {
        "directory": "/Users/bellergy/Documents/Projects/project-a",
        "createdBy": "cs-alice@company.com",
        "createdAt": 1798123456789
      }
    }
  }
  ```
- **Visibility vs. Operation rules for `member`**:
  1. **View all sessions in allowed projects**: For any session `S` whose normalized `directory` is in `principal.projects`, a `member` can **list and open `S` in view-only mode**—including their own sessions, other colleagues' triage sessions, and developer/VS Code sessions in that project (with live SSE transcript and status streaming).
  2. **Operate ONLY own sessions**: A `member` can send prompts, abort, answer/reject questions, or delete a session `S` **if and only if** `S.id` is registered in `triage-sessions.json`, `S.directory` is in `principal.projects`, **and** `triageSessions[S.id].createdBy === principal.email`.
  3. **Session ownership metadata**: Backend responses returning `SessionInfo` (`GET /session`, `GET /experimental/session`, `GET /session/:id`, `POST /session`, and SSE `session.created`/`session.updated`) attach `access?: { triage: boolean; createdBy: string | null; canOperate: boolean }` computed for the requesting `Principal` so the UI accurately renders view-only vs. interactive controls.
  4. **[Builder Call] Permanent read-only lock on triage sessions**: Sessions registered in `triage-sessions.json` remain permanently locked to the `triage` agent and automatic `triageGate.ts` read-only permission gate even when opened by an `admin` developer (an `admin` can view or send `triage` follow-ups, while actual code edits happen in normal developer sessions or VS Code).

### 5.4 Backend Proxy Policy Enforcement (`server/src/proxy.ts`)

For `role === "admin"`, `proxy.ts` behaves identically to today, **except** that `POST /session/:id/prompt_async` on a session registered in `triage-sessions.json` still enforces `agent: "triage"` (see §5.3 permanent triage-session rule), `SessionInfo` payloads include `access`, and `GET /permission` excludes triage-session permissions already owned by `triageGate.ts`.

**[Builder Call] Authoritative Session Directory Resolution**: Because a `member` could pass a forged `?directory=/allowed/project` query while requesting `/session/:otherProjectSessionID`, `proxy.ts` maintains an in-memory `sessionID -> normalizedDirectory` cache (populated from session list/create responses and SSE events, with an upstream `GET /session/:id` lookup on cache miss) and always checks the session's **actual** `directory` against `principal.projects`.

For `role === "member"`, `proxy.ts` enforces an explicit route allowlist and payload filter (any unlisted `/api/kilo/*` path/method returns `403`):

| Route | Enforcement for `member` |
|---|---|
| `GET /project` | Upstream response filtered to entries whose normalized `worktree` is in `principal.projects`. |
| `GET /experimental/session` | Upstream response filtered to sessions whose normalized `directory` is in `principal.projects` (all sessions in allowed projects, annotated with `access`). |
| `GET /session` | Requires `?directory=` in `principal.projects` (else `403`); returns all sessions in that project annotated with `access`. |
| `POST /session` | Requires `?directory=` in `principal.projects` (else `403`); registers returned `session.id` in `triage-sessions.json` with `createdBy: principal.email`. |
| `GET /session/status` | Filtered to sessions whose actual `directory` is in `principal.projects`. |
| `GET /session/:id`, `GET /session/:id/message` | Verifies `:id`'s actual `directory` is in `principal.projects` (else `403`/`404`). |
| `GET /file/content` | Allowed **only** when `?directory=` is in `principal.projects` and the resolved `?path=` stays strictly inside that project directory (so `<PlanViewer />` works safely when viewing developer sessions without allowing arbitrary host path traversal). |
| `POST /session/:id/prompt_async` | Requires `:id` in `triage-sessions.json` with `createdBy === principal.email` and `directory ∈ principal.projects` (else `403`); parses JSON body, **forces `agent`** to `principal.agents` (default `"triage"`), and strips `model` override. |
| `POST /session/:id/abort` | Requires `:id` in `triage-sessions.json` with `createdBy === principal.email` and `directory ∈ principal.projects` (else `403`). |
| `DELETE /session/:id` | Requires `:id` in `triage-sessions.json` with `createdBy === principal.email` and `directory ∈ principal.projects` (else `403`); removes entry from `triage-sessions.json`. |
| `GET /agent` | Requires `?directory=` in `principal.projects` (or omitted); filters list to `principal.agents` (e.g. `triage` only). |
| `GET /provider` | Allowed for allowed `directory` so UI can render model names on assistant messages. |
| `GET /question` | Filtered to sessions owned by `principal.email` (`createdBy === principal.email`). |
| `POST /question/:id/reply`, `POST /question/:id/reject` | Verified against cached `questionID -> sessionID` ownership; requires `createdBy === principal.email` (else `403`). |
| `GET /permission` | Always returns `[]` for `member` (triage permissions are handled server-side; developer session permissions are never exposed to members). |
| `POST /permission/:id/reply` | Always returns `403` for `member`. |
| `GET /event` (SSE) | Multiplexer filters every upstream `data:` JSON frame before writing to a `member` response: forwards `server.connected` and `server.heartbeat`; drops `permission.*`; forwards `question.*` **only** for sessions owned by `principal.email`; forwards `session.*` and `message.*` when the session's actual `directory` is in `principal.projects`. |

Non-proxy `/api/*` routes for `member`:
- `GET /api/health`: returns `{ kilo: { ready: boolean } }` (same sanitized view as non-admin).
- `/api/settings` (`GET`/`PUT`), `/api/jev/*`, `/api/favourites` (`PUT`): return `403` for `member` (`GET /api/favourites` may return `{ favourites: [] }`).

### 5.5 Global `triage` Custom Agent (`~/.config/kilo/agent/triage.md`)

Provided in the repo at `agents/triage.md` with an idempotent host installer `scripts/install-triage-agent.sh` (symlinked or copied to `~/.config/kilo/agent/triage.md`):

- **Mode**: `primary`, `displayName: "Triage (Read-Only)"` (or frontmatter description).
- **Kilo-level Permissions**:
  - `edit`: `deny`, `write`: `deny`, `notebook_edit`: `deny`, `notebook_execute`: `deny`, `plan_enter`: `deny`, `plan_exit`: `deny`, `todowrite`: `deny`, `repo_clone`: `deny`, `agent_manager`: `deny`.
  - `task`: `{ "*": "deny", "explore": "allow" }` (prevents spawning `general` or coding subagents that have write permissions).
  - `read`: `allow` (including `*.env` so config inspection never stalls), `glob`: `allow`, `grep`: `allow`, `lsp`: `allow`, `skill`: `allow`, `question`: `allow`.
  - `bash`: `ask` (routed through `kilocode-web`'s backend Triage Permission Gate; even basic commands or `ssh` checks go through or safe local read-only commands like `ls`/`rg`/`git log` can be pre-allowed while `ssh`/scripts trigger `ask` for Jev inspection). **[Builder Call]** Keep `bash: ask` for all shell commands (except pure local directory listing/git log without pipes/redirection, or simply `bash: ask` across the board so even local scripts are Jev-checked).
- **System Prompt**:
  - Audience: non-developer team members investigating client-reported issues.
  - Workflow:
    1. First read the project's `AGENTS.md` / `CLAUDE.md` / `README.md`, skills, past check records, and diagnostic scripts to understand the system architecture, business rules, and how to connect to servers.
    2. Use `question` tool if critical case identifiers (e.g. client ID, order number, timestamp, environment) are missing from the colleague's prompt.
    3. Inspect relevant code/docs and run **strictly read-only** server checks (`ssh` log queries, `SELECT`-only DB queries, container/process status checks, existing read-only check scripts).
    4. **Never** attempt to fix bugs, edit files, write temp scripts on servers, restart services, or run `INSERT`/`UPDATE`/`DELETE`/`DROP` queries—even if the user explicitly asks to fix or modify something.
    5. Structure the final answer in clear, non-technical Traditional Chinese / user's language:
       - **結論（係咪系統 Bug）**：明確指出係「正常系統邏輯／設定」、「客戶操作／資料問題」、「外部服務問題」定「懷疑係系統 Bug（需轉交 Developer）」。
       - **查到嘅原因同證據**：用白話解釋查到嘅 log / 資料狀態 / 規則（附上關鍵時間同單號，避免堆砌 raw stack trace）。
       - **建議下一步／點覆客**：如果唔係 bug，提供可以直接覆客嘅解釋；如果係 bug，總結一段簡短技術摘要方便同事連同呢個 session link 轉交 developer。

### 5.6 Server-Side Jev Read-Only Permission Gate (`server/src/triageGate.ts`)

Runs inside the `kilocode-web` Node backend, independent of whether any browser tab is open:

1. **Discovery of Pending Triage Permissions**:
   - Watches upstream SSE `permission.asked` frames across all ready `kilo` targets **and** runs a lightweight periodic reconciliation (e.g., every 3s while any triage session exist / on target connect) via `GET /permission` across ready targets, deduplicating in-flight `requestID`s.
   - Ignores any `PermissionRequest` whose `sessionID` is **not** in `data/triage-sessions.json` (leaving developer sessions 100% under the developer's normal manual / client-side Jev control!).

2. **Decision Pipeline for Triage `PermissionRequest`s**:
   - **Non-`bash` permissions**:
     - `read` or `external_directory`: if the associated tool is read-only (`read`, `glob`, `grep`, `skill`), auto-reply `once`; otherwise auto-reply `reject`.
     - Everything else (`edit`, `write`, `doom_loop`, etc.): auto-reply `reject` immediately.
   - **`bash` permissions (`metadata.command`)**:
     1. **Secret redaction**: `redactSecrets(command)` from `jev.ts`.
     2. **Project `denyCommands` + Triage Mutation Blocklist** (checked first, cannot be overridden by `allowCommands` or Jev):
        - Includes `jev.ts` `BASE_BLOCKLIST` (`sudo`, `rm -rf`, `git push --force`, `git reset --hard`, `curl|sh`, `dd`, `mkfs`, `chmod 777 /`, fork bombs, `> /dev/sd*`, `nuke`).
        - Adds **Triage Server/DB Mutation Rules**:
          - SQL mutations: `\b(INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM|DROP\s+(TABLE|DATABASE|INDEX|SCHEMA)|TRUNCATE\s+TABLE|ALTER\s+(TABLE|DATABASE|SYSTEM))\b` (case-insensitive)
          - Service / container / process mutations: `\b(systemctl|service)\s+(start|stop|restart|reload|enable|disable|kill)\b`, `\bdocker\s+(rm|rmi|stop|restart|kill|pause|unpause|exec\s+[^\n]*\b(rm|kill))\b`, `\bdocker(?:\s+compose|-compose)\s+(down|stop|restart|rm|kill|up)\b`, `\bpm2\s+(restart|reload|stop|delete|kill|flush)\b`, `\bkubectl\s+(delete|apply|patch|replace|scale|edit|rollout\s+restart)\b`, `\b(kill|pkill|killall|reboot|shutdown|poweroff)\b`
        - Hit -> auto-reply `reject` with feedback message.
     3. **Per-Project `allowCommands` Escape Hatch**:
        - If `data/access.json` defines `projectRules[sessionDirectory].allowCommands` and any regex matches the command -> auto-reply `once` (logged to `jev-audit.jsonl` with `source: "project-allowlist"`).
     4. **Jev & Script Read-Only Classification**:
        - **[Builder Call] Python script & inline Python handling**:
          - Existing `jev-enrich.ts` only recovers `.py` content from earlier `write` tool calls in the session transcript (which never exist in `triage` sessions because `write` is denied) and uses a prompt that rates `.env`/secret reads as `high` risk.
          - For triage sessions, when `extractScriptPath(redactedCommand)` detects a `.py` script:
            1. Resolve the script path against the triage session's `directory` (rejecting paths outside `directory` or remote `ssh ... python3 ...` commands, which cannot be verified locally and fail closed to `reject` unless matched by `projectRules.allowCommands`).
            2. Fetch the repo file content from `kilo serve` via `GET /file/content?path=<relOrAbs>&directory=<sessionDirectory>` (enforcing `JEV_SCRIPT_MAX_BYTES` truncation fail-closed and the Triage Mutation Blocklist on `command + scriptContent`).
            3. Rate the script (and inline `python3 -c` / heredoc commands) via the configured `jevAnalysis` gateway using a **triage-specific system prompt** that classifies state/file/DB/service mutations as `high`/`medium` risk while treating read-only diagnostic inspection (including reading `.env`, configs, and logs, or running `SELECT` queries) as `low` risk. Require `risk === "low"` to auto-approve `once`; if `jevAnalysis` is disabled or unreachable, fail closed to `reject`.
        - **Shell / `ssh` commands**: call `classifyScores(redactedCommand)` in `jev.ts` and evaluate **Triage Read-Only Policy**:
          ```ts
          const allowed =
            scores.reads_only >= tLowReads &&          // default 0.5
            scores.destroys_data < tLowDestroys &&     // default 0.35
            scores.changes_global_state < tLowGlobal   // default 0.35
            // Note: leaks_secrets is intentionally NOT a blocker for internal triage
          ```
        - Pass -> auto-reply `once` (never `always`, so every future command is independently checked).
        - Fail, timeout, or missing `REQUESTY_JEV_KEY` -> auto-reply `reject` with message:
          `"Blocked by read-only triage mode: this session cannot modify files, services, or data, or run unclassified state-changing commands. Use read-only inspection commands only."`
     5. **Audit Logging**:
        - Append every auto-approve and auto-reject decision to `data/jev-audit.jsonl` (`kind: "triage-gate"`, `sessionID`, `user: createdBy`, `directory`, `decision: "once" | "reject"`, `scores`, `blockedBy` / `error`).

3. **Startup Health Warning**:
   - If `data/access.json` defines any `member` users and `REQUESTY_JEV_KEY` is unset (and `JEV_MOCK` is off), log a prominent startup warning noting that triage `bash` commands not covered by `projectRules.allowCommands` will be auto-rejected until `REQUESTY_JEV_KEY` is configured.

### 5.7 Member Frontend UX (`web/src/`)

When `role === "member"` (from `GET /api/auth/session` stored in Zustand `useStore`):
- **Header (`App.tsx`)**:
  - Hide `<PermissionInbox />` and `<JevAutoApprove />` shield toggle.
  - Display a subtle user pill (e.g. `cs-alice@company.com · Read-only Triage`) next to `<SettingsMenu />`.
- **Settings Menu (`SettingsMenu.tsx`)**:
  - Keep **Notifications** toggle (so colleagues get notified when an investigation finishes or asks a clarifying question!).
  - Hide **Models** link and **Command analysis** gateway configuration.
  - If authenticated via `cf-access`, hide **Sign out** (or replace with read-only signed-in email indicator, since session lifecycle is owned by Cloudflare Access).
- **Dashboard (`Dashboard.tsx` & `ProjectSelect.tsx`)**:
  - Shows only allowed projects (`ProjectSelect` renders normally when >1 allowed project, or static project badge when 1 allowed project, or an informative empty state if 0 projects assigned).
  - Lists **all** sessions in the selected allowed project (showing creator email / `dev` badge so members can tell their own sessions apart from colleagues' and developers' sessions); the `Delete` button only appears on sessions where `s.access?.canOperate === true` (i.e. created by this member).
- **Session Page (`Session.tsx`)**:
  - When `role === "member"` (or when `admin` views a triage session), hide `<ModeSelect />`, `<ModelSelect />`, and permission approval cards.
  - **Own session (`session.access?.canOperate !== false`)**: keep composer textarea, `Send`, `Abort`, and `<QuestionForm />` (for clarifying business questions from the `triage` agent).
  - **Other user's / developer's session (`session.access?.canOperate === false`)**: render the full live-streaming transcript in **view-only mode**—hide the prompt composer, `Send`, `Abort`, and interactive `<QuestionForm />` buttons, showing a compact footer bar (`View-only · created by <email>` or `View-only · developer session`).
- **Unauthorized Cloudflare User Screen**:
  - When `/api/auth/session` returns `forbiddenEmail`, render a clean standalone notice screen instead of the password login form.

## 6. What Is Left to the Builder

- Exact file split across `server/src/` (e.g., `access.ts` for `data/access.json` + `triage-sessions.json`, `cfAccess.ts` for JWKS caching & JWT signature verification, `triageGate.ts` for background permission interception).
- Exact JWKS cache TTL and key-refresh backoff for Cloudflare Access certs (e.g. 1-hour TTL + immediate single refresh on unknown `kid`, with injectable JWKS keypair in unit/E2E tests).
- Exact regex tuning and test corpus cases for the Triage Server/DB Mutation Blocklist.
- Visual styling details of the member identity badge and unauthorized-email screen, matching the existing Zinc/Sky Tailwind palette.
- Unit tests (`vitest`) and Playwright E2E tests covering `admin` vs `member` isolation, Cloudflare JWT auth, SSE filtering, and automatic Jev approve/reject on triage `permission.asked`.
