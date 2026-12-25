# Non-Developer Member Triage Mode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 令非開發團隊成員可以透過 Cloudflare Access 免密碼登入 `kilocode-web`，喺獲授權項目入面使用唯讀 `triage` custom agent 自行調查客戶回報問題（查閱專案文件／程式碼、透過 `ssh` 查 log 同執行唯讀資料庫／服務狀態檢查），同時只可檢視項目內其他人嘅 session、只可操作自己建立嘅 session，且全程唔會彈出任何 shell 權限批核對話框。

**Architecture:** 由於底層 `kilo serve` 無多用戶 RBAC，所有身份識別同權限隔離統一喺 `kilocode-web` Node/Express 後端分三層執行：(1) `cfAccess.ts` + `access.ts` + `auth.ts` 以 `node:crypto` 驗證 `Cf-Access-Jwt-Assertion` JWKS 簽名並對照 `data/access.json` 解析成 `Principal`（帶任何 Cloudflare tunnel header 嘅請求一律禁止 fallback 去本地密碼 cookie）；(2) `proxy.ts` 對 `member` 執行嚴格路由白名單、真實 session `directory` 反查、檔案路徑邊界檢查、SSE 逐幀順序過濾，以及透過 `data/triage-sessions.json` 追蹤 session 擁有權並永久鎖定 `triage` agent；(3) `triageGate.ts` 喺後端背景攔截 triage session 嘅 `permission.asked`，依序通過 mutation blocklist、`projectRules.allowCommands`、triage Python 腳本審查同 Jev read-only policy 自動回覆 `once` 或 `reject`。

**Tech Stack:** Node.js 24 (`node:crypto`), Express 5, TypeScript 5.8 (ESM workspaces `server` + `web`), React 19, Vite 6, Zustand 5, Tailwind CSS 4, Vitest 5, Playwright 1.63, TypeSafe Jev (`typesafe/jev-1.13.0` via Requesty router / `JEV_MOCK=1`).

**Spec:** `docs/superpowers/specs/2026-12-24-member-triage-mode-design.md`

## Global Constraints

- **無原生 RBAC 邊界**：`kilo serve` 共用同一個 SQLite DB 同執行狀態；所有 project、session、agent、SSE event 同 permission 隔離必須喺 `kilocode-web` 後端轉發或串流之前完成。
- **Tunnel 流量 Fail-Closed**：任何帶有 `cf-access-jwt-assertion`、`cf-connecting-ip`、`cf-ray` 或 `cf-visitor` header 嘅請求均視為 Cloudflare Tunnel 流量，**絕不** fallback 去 `kw_session` 密碼 cookie，亦禁止呼叫 `POST /api/auth/login`；JWT 缺失或無效回 `401`，JWT 有效但 email 未授權（或 `enabled: false`）回 `403` `{ authenticated: false, forbiddenEmail: email }`。
- **路徑精確匹配**：`data/access.json` 內嘅 `users.<email>.projects`、`projectRules` key、`project.worktree`、`session.directory` 同 `?directory=` 一律去除尾部 `/`（`"/ "` 除外）並用 exact equality 比對，防止 `/projects/app` 誤中 `/projects/app-secret`。
- **View-All / Operate-Own 規則**：`member` 可列出並以唯讀模式即時觀看獲授權項目內所有 session（包括同事嘅 triage session 同 developer session），但只有 `triage-sessions.json` 內 `createdBy === principal.email` 且實際 `directory ∈ principal.projects` 嘅 session 先可 `prompt_async`、`abort`、回答／拒絕 `question` 或 `DELETE`。
- **Triage Session 永久唯讀鎖**：凡登記喺 `data/triage-sessions.json` 嘅 session，無論由 `member` 定 `admin` 發送 `POST /session/:id/prompt_async`，後端一律強制 `agent` 為獲准 triage agent（預設 `"triage"`），其權限請求永久由 `triageGate.ts` 接管並喺 `GET /permission` 及 `permission.*` SSE 中隱藏。
- **零權限彈窗與逐次審批**：`GET /api/kilo/permission` 對 `member` 永遠回 `[]`，`POST /api/kilo/permission/:id/reply` 對 `member` 永遠回 `403`；`triageGate.ts` 自動批核只准回 `"once"`（絕不回 `"always"`），失敗／超時／未設 `REQUESTY_JEV_KEY` 一律 fail-closed 回 `"reject"` 並附帶指定引導訊息：`"Blocked by read-only triage mode: this session cannot modify files, services, or data, or run unclassified state-changing commands. Use read-only inspection commands only."`。
- **零額外執行期依賴與熱更新**：JWT 驗證只用 Node 內建 `node:crypto`（唔新增 npm package）；`data/access.json` 按 mtime 變化即時重讀，`data/triage-sessions.json` 用 tmp + `chmod 0o600` + `rename` 原子寫入；測試全程用本地 RSA keypair + `JEV_MOCK=1` / `JEV_ANALYZE_MOCK=1`，唔打外部網絡。
- **精確前端文案**：Member header pill 顯示 `<email> · Read-only Triage`；未授權畫面顯示 `Account <email> is not authorized—ask an administrator to add your email`；唯讀 session footer 顯示 `View-only · created by <email>` 或 `View-only · developer session`。

## Review Focus

1. **Cloudflare Access `aud` 陣列格式與金鑰輪替冷卻**：真實 Cloudflare Access JWT 嘅 `aud` 經常係 `string[]`（例如 `["<aud>"]`）而非單一字串，且金鑰輪替會出現新 `kid`；驗證器必須同時接受 `string | string[]` 嘅 `aud`、喺未知 `kid` 時單次重抓 JWKS，並用 10 秒冷卻期防止偽造隨機 `kid` 觸發 JWKS 請求風暴（由 Task 1 測試鎖定）。
2. **SSE 非同步反查目錄時嘅事件順序與目錄訂閱範圍**：`proxy.ts` 喺 SSE cache miss 時非同步呼叫 `GET /session/:id` 期間，同一連線後續嘅 `message.part.delta` 唔可以超車早到嘅 `message.updated`；同時 `kilo serve` 只向帶 `?directory=<dir>` 嘅 `/event` 連線推送項目級 `permission.asked`，`triageGate.ts` 必須同時訂閱活躍 triage 目錄 SSE 及定期輪詢 `GET /permission`（由 Task 4 及 Task 5 測試鎖定）。
3. **診斷命令常見重導向（`2>&1`、`2>/dev/null`）與遠端 `ssh ... python3` 繞過**：唯讀 `ssh` 查 log 經常帶 `2>&1` 或 `2>/dev/null`，唔可以誤觸寫碟 blocklist；相反未加引號嘅 `ssh prod python3 /srv/app/check.py` 唔可以當成本機 repo `.py` 腳本去查 `/file/content`，必須 fail-closed `reject`（除非命中 `allowCommands`）（由 Task 5 測試鎖定）。
4. **直接開啟他人 Session URL（Deep-Link）與訊息內嵌互動卡片（`QuestionToolCard` / `SuggestToolCard`）**：`member` 直接打開 `/session/:id` 時，喺 `session.access` 載入確認 `canOperate === true` 之前預設必須係唯讀（唔可以閃現可輸入 composer），且訊息列表入面未完成嘅 `question` 卡片同 `suggest` 按鈕喺 `canOperate === false` 時亦必須停用互動（由 Task 8 測試鎖定）。
5. **`data/access.json` 即時撤銷權限後對既有 Session 嘅生效**：當管理員喺 `data/access.json` 移除某 `member` 嘅項目授權或設為 `enabled: false` 時，即使該 session 早前已寫入 `triage-sessions.json`，後續嘅 `prompt_async`、`abort`、`question` 回覆及訊息讀取都必須即時回 `403`（由 Task 3 及 Task 4 測試鎖定）。

---

### Task 1: Cloudflare Access JWT 驗證與 Tunnel Header 偵測 (`cfAccess.ts`)

**Files:**
- Create: `server/src/cfAccess.ts`
- Test: `server/test/cfAccess.test.ts`

**Interfaces:**
- Consumes: `node:crypto`, `process.env.CF_ACCESS_TEAM_DOMAIN`, `process.env.CF_ACCESS_AUD`
- Produces:
  ```ts
  export interface CfAccessIdentity {
    email: string // trimmed + lowercased
    sub: string
    iss: string
    aud: string | string[]
    exp: number
    nbf?: number
  }

  export function isCloudflareTunnelRequest(
    headers: Record<string, string | string[] | undefined>,
  ): boolean

  export function normalizeTeamDomain(raw: string | undefined): string | null

  export async function verifyCfAccessJwt(
    token: string,
    env?: NodeJS.ProcessEnv,
  ): Promise<CfAccessIdentity | null>

  export function clearJwksCache(): void
  ```

- [ ] **Step 1: 喺 `server/test/cfAccess.test.ts` 撰寫失敗單元測試（涵蓋 RS256 簽名、`aud` 字串與陣列、過期／`nbf`／篡改、未知 `kid` 輪替與 10 秒重抓冷卻、以及 tunnel header 偵測）**

```ts
import crypto from "node:crypto"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { clearJwksCache, isCloudflareTunnelRequest, normalizeTeamDomain, verifyCfAccessJwt } from "../src/cfAccess.js"

// 建立本地 JWKS HTTP server 模擬 ${CF_ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs，計算 certsHits 次數
// 驗證：
// 1. 合法 RS256 JWT（aud 為 ["aud-123"] 陣列、email 為 "CS-Alice@Company.com"）-> 回傳 { email: "cs-alice@company.com", ... }
// 2. 篡改 payload、過期 exp、未來 nbf（超出 30s skew）、錯誤 iss、錯誤 aud、alg:"none"、無 email（service token）-> 全部回傳 null
// 3. Key rotation：切換至 kid="k2" 時觸發單次重抓並驗證成功；10s 冷卻期內連續傳入未知 kid="k-random-1", "k-random-2" 唔會再次請求 certs endpoint
// 4. isCloudflareTunnelRequest 對 cf-access-jwt-assertion / cf-connecting-ip / cf-ray / cf-visitor 任一存在回 true，空 headers 回 false
// 5. normalizeTeamDomain("team.cloudflareaccess.com/") === "https://team.cloudflareaccess.com"，且保留 http://127.0.0.1:<port> 供本地測試使用
```

- [ ] **Step 2: 執行測試確認因模組未存在而失敗**

Run: `npm run test -w server -- server/test/cfAccess.test.ts`
Expected: FAIL with `Cannot find module '../src/cfAccess.js'`

- [ ] **Step 3: 實作 `server/src/cfAccess.ts`**

使用 `crypto.createPublicKey({ key: jwk, format: "jwk" })` 及 `crypto.verify("RSA-SHA256", ...)`（僅允許 `RS256`；若 JWK 為 EC `P-256` 則支援 `ES256` `dsaEncoding: "ieee-p1363"`，拒絕其他 `alg`）。JWKS 從 `${teamDomain}/cdn-cgi/access/certs` 以 `5_000ms` timeout 抓取，TTL 為 `3_600_000ms`（1 小時），未知 `kid` 單次重抓冷卻期為 `10_000ms`，時間容許誤差 `30` 秒。`CF_ACCESS_TEAM_DOMAIN` 或 `CF_ACCESS_AUD` 未設定時直接回 `null`。

- [ ] **Step 4: 執行測試確認全部通過**

Run: `npm run test -w server -- server/test/cfAccess.test.ts && npm run typecheck -w server`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add server/src/cfAccess.ts server/test/cfAccess.test.ts
git commit -m "feat(server): add Cloudflare Access JWKS verifier and tunnel header guard"
```

---

### Task 2: 存取控制設定與 Triage Session 擁有權註冊表 (`access.ts`)

**Files:**
- Create: `server/src/access.ts`
- Create: `data/access.example.json`
- Modify: `.gitignore:14-16`
- Test: `server/test/access.test.ts`

**Interfaces:**
- Consumes: `node:fs`, `node:path`, `process.env.KILO_WEB_DATA_DIR`
- Produces:
  ```ts
  export interface Principal {
    authMethod: "cf-access" | "password"
    email: string | null
    role: "admin" | "member"
    projects: string[] | "*"
    agents: string[] | "*"
  }

  export interface ProjectRule {
    allowCommands: RegExp[]
    denyCommands: RegExp[]
  }

  export interface TriageSessionRecord {
    directory: string
    createdBy: string
    createdAt: number
  }

  export interface SessionAccess {
    triage: boolean
    createdBy: string | null
    canOperate: boolean
  }

  export function normalizeProjectPath(rawPath: string): string
  export function isPathInsideProject(projectDir: string, candidatePath: string): boolean
  export function isProjectAllowed(principal: Principal, directory: string | null | undefined): boolean
  export function resolveEmailPrincipal(email: string, env?: NodeJS.ProcessEnv): Principal | null
  export function getProjectRules(directory: string, env?: NodeJS.ProcessEnv): ProjectRule
  export function hasConfiguredMembers(env?: NodeJS.ProcessEnv): boolean

  export function registerTriageSession(
    sessionID: string,
    record: { directory: string; createdBy: string; createdAt?: number },
    env?: NodeJS.ProcessEnv,
  ): TriageSessionRecord
  export function getTriageSession(sessionID: string, env?: NodeJS.ProcessEnv): TriageSessionRecord | null
  export function removeTriageSession(sessionID: string, env?: NodeJS.ProcessEnv): boolean
  export function listTriageSessionDirectories(env?: NodeJS.ProcessEnv): string[]
  export function computeSessionAccess(
    principal: Principal,
    sessionID: string,
    sessionDirectory?: string | null,
    env?: NodeJS.ProcessEnv,
  ): SessionAccess
  export function resetAccessCaches(): void
  ```

- [ ] **Step 1: 喺 `server/test/access.test.ts` 撰寫失敗單元測試**

```ts
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  computeSessionAccess,
  getProjectRules,
  getTriageSession,
  hasConfiguredMembers,
  isPathInsideProject,
  isProjectAllowed,
  listTriageSessionDirectories,
  normalizeProjectPath,
  registerTriageSession,
  removeTriageSession,
  resetAccessCaches,
  resolveEmailPrincipal,
} from "../src/access.js"

// 驗證：
// 1. normalizeProjectPath("/Users/x/proj/") === "/Users/x/proj"；normalizeProjectPath("/") === "/"
// 2. isPathInsideProject("/Users/x/app", ".kilo/plans/p.md") === true；
//    isPathInsideProject("/Users/x/app", "../app-secret/p.md") === false；
//    isPathInsideProject("/Users/x/app", "/Users/x/app-secret/p.md") === false
// 3. resolveEmailPrincipal 大小寫無關、enabled:false 回 null、admin 得 projects:"*" & agents:"*"、member 預設 agents:["triage"]
// 4. 修改 access.json（更新內容與 mtime）後毋須重啟即刻生效；無效 regex 只 warn 並忽略該條，唔會弄崩整個檔案
// 5. registerTriageSession / getTriageSession / removeTriageSession 原子寫入 triage-sessions.json；
//    computeSessionAccess 對建立者回 canOperate:true、對同項目其他 member 回 canOperate:false、對已被撤銷項目嘅建立者回 canOperate:false、對 admin 回 { triage:true, createdBy, canOperate:true }
```

- [ ] **Step 2: 執行測試確認失敗**

Run: `npm run test -w server -- server/test/access.test.ts`
Expected: FAIL with `Cannot find module '../src/access.js'`

- [ ] **Step 3: 實作 `server/src/access.ts`、`data/access.example.json`，並更新 `.gitignore`**

喺 `.gitignore` 將 `/data/` 改為 `/data/*` 加 `!/data/access.example.json`，以便提交 spec §5.2 範例設定模板而繼續忽略所有執行期檔案。`access.ts` 以 `(resolvedFilePath, mtimeMs, size)` 快取 `access.json` 與 `triage-sessions.json`，寫入 `triage-sessions.json` 時採用與 `settings.ts` 相同嘅 `tmp` + `chmod 0o600` + `fs.renameSync` 模式。

- [ ] **Step 4: 執行測試確認通過**

Run: `npm run test -w server -- server/test/access.test.ts && npm run typecheck -w server`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add .gitignore data/access.example.json server/src/access.ts server/test/access.test.ts
git commit -m "feat(server): add access.json hot-reload loader and triage session registry"
```

---

### Task 3: Principal 認證中介層、`/api/auth/session` 擴充與非 Proxy 路由保護 (`auth.ts`, `app.ts`, `favourites.ts`)

**Files:**
- Modify: `server/src/auth.ts:214-307`
- Modify: `server/src/favourites.ts:91-109`
- Modify: `server/src/app.ts:53-76`
- Modify: `server/test/auth.test.ts:160-220`

**Interfaces:**
- Consumes: `isCloudflareTunnelRequest`, `verifyCfAccessJwt` (`cfAccess.ts`), `Principal`, `resolveEmailPrincipal` (`access.ts`)
- Produces:
  ```ts
  declare global {
    namespace Express {
      interface Request {
        principal?: Principal
        forbiddenEmail?: string
        cfTunnelRequest?: boolean
      }
    }
  }

  export function attachPrincipal(req: Request, res: Response, next: NextFunction): Promise<void>
  export function requireAuth(req: Request, res: Response, next: NextFunction): void
  export function requireAdmin(req: Request, res: Response, next: NextFunction): void
  ```

- [ ] **Step 1: 喺 `server/test/auth.test.ts` 更新既有 session 斷言並新增 Cloudflare Access 與 `member` 路由限制測試**

```ts
// 更新既有密碼登入 GET /api/auth/session 斷言：
// 未登入本地請求 -> 200 { authenticated: false }
// 密碼登入本地請求 -> 200 {
//   authenticated: true,
//   authMethod: "password",
//   email: null,
//   role: "admin",
//   agents: "*",
//   forbiddenEmail: null,
// }

// 新增測試案例：
// 1. 帶有效 Cf-Access-Jwt-Assertion（member email）-> GET /api/auth/session 回 200 { authenticated: true, authMethod: "cf-access", email: "cs-alice@company.com", role: "member", agents: ["triage"], forbiddenEmail: null }
// 2. 帶有效 Cf-Access-Jwt-Assertion 但 email 唔喺 access.json（即使同時附帶有效 kw_session cookie！）-> GET /api/auth/session 同 /api/kilo/project 均回 403 { authenticated: false, forbiddenEmail: "stranger@company.com" }
// 3. 帶 cf-ray 或 cf-connecting-ip 但無 JWT（即使附帶有效 kw_session cookie！）-> /api/kilo/project 回 401，GET /api/auth/session 回 401 { authenticated: false, cfAccessRequired: true }，POST /api/auth/login 回 403
// 4. member 呼叫 GET /api/health 只得 { kilo: { ready: boolean } }（唔洩漏 url/mode/error）；cf-access admin 呼叫 GET /api/health 得完整 kilo status
// 5. member 呼叫 GET/PUT /api/settings、GET/POST /api/jev/*、PUT /api/favourites 全部回 403；GET /api/favourites 回 200 { favourites: [] }
// 6. 即時喺 access.json 將該 member 設為 enabled: false 後，下一個帶同一張有效 JWT 嘅請求即時回 403 forbiddenEmail
```

- [ ] **Step 2: 執行測試確認失敗**

Run: `npm run test -w server -- server/test/auth.test.ts`
Expected: FAIL on new Cloudflare Access / member route guard assertions

- [ ] **Step 3: 實作 `server/src/auth.ts`、`server/src/favourites.ts` 同 `server/src/app.ts` 掛載順序**

喺 `app.ts` 將 `app.use("/api", attachPrincipal)` 放喺 `app.get("/api/health", healthHandler)` 同 `/api/auth` 之前；喺 `/api/settings` 同 `/api/jev` 前加上 `requireAdmin`；喺 `favouritesRouter` 內對 `req.principal?.role === "member"` 於 `GET /` 回 `{ favourites: [] }`、於 `PUT /` 回 `403`。

- [ ] **Step 4: 執行全量後端測試確認無回歸**

Run: `npm run test -w server && npm run typecheck -w server`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add server/src/auth.ts server/src/favourites.ts server/src/app.ts server/test/auth.test.ts
git commit -m "feat(server): wire Cloudflare Access principal middleware and member route guards"
```

---

### Task 4: Proxy RBAC、真實 Session 目錄快取、檔案邊界與 SSE 順序過濾 (`proxy.ts`)

**Files:**
- Modify: `server/src/proxy.ts:1-437`
- Modify: `server/test/mock-kilo-server.ts:98-105,810-825,1010-1101`
- Modify: `server/test/proxy.test.ts:1-159`

**Interfaces:**
- Consumes: `Principal`, `SessionAccess`, `computeSessionAccess`, `getTriageSession`, `isPathInsideProject`, `isProjectAllowed`, `normalizeProjectPath`, `registerTriageSession`, `removeTriageSession` (`access.ts`)
- Produces:
  ```ts
  export function proxyHandler(req: Request, res: Response): void
  export function resolveSessionDirectory(
    target: KiloTarget,
    sessionID: string,
    env?: NodeJS.ProcessEnv,
  ): Promise<string | null>
  export function clearProxyCaches(): void
  ```
  Plus `mock-kilo-server.ts` test helpers on control server:
  - `"triage"` entry in `AGENTS`
  - `GET /file/content` resolves relative `?path=` against `?directory=` when looking up `state.planFiles`
  - `GET /cdn-cgi/access/certs` + `POST /__control/sign-cf-jwt` (`{ email: string, expOffsetSec?: number, aud?: string | string[] } -> { token: string }`)

- [ ] **Step 1: 喺 `server/test/proxy.test.ts` 新增 `member` 隔離、防偽造 `?directory=`、永久 triage 鎖同 SSE 順序過濾測試**

```ts
// 新增測試案例：
// 1. Project 隔離：member（只獲准 /tmp/kilo-e2e/project-a）呼叫 GET /api/kilo/project 同 GET /api/kilo/experimental/session 只見到 project-a；GET /api/kilo/session 無 ?directory= 或帶 project-b 回 403
// 2. View-all / Operate-own：
//    - member POST /api/kilo/session?directory=project-a 建立 ses_alice -> 寫入 triage-sessions.json 且回傳 access: { triage: true, createdBy: "cs-alice@company.com", canOperate: true }
//    - project-a 內嘅 developer session (ses_dev) 同另一同事 session (ses_bob) 喺 GET /session 同 GET /session/:id/message 均可讀取，access.canOperate === false
//    - member 對 ses_dev 或 ses_bob 呼叫 POST prompt_async、POST abort、DELETE /session/:id 一律回 403
// 3. 防偽造 ?directory=：project-b 內有 ses_other，member 呼叫 GET /api/kilo/session/ses_other/message?directory=/tmp/kilo-e2e/project-a -> proxy 反查真實 directory 為 project-b，回 403
// 4. Prompt 強制覆寫與永久鎖：
//    - member POST /session/ses_alice/prompt_async 傳入 { agent: "code", model: { providerID: "x", modelID: "y" }, parts: [...] } -> upstream 收到 { agent: "triage", parts: [...] }（model 被移除）
//    - admin POST /session/ses_alice/prompt_async 傳入 { agent: "code", parts: [...] } -> upstream 仍被強制為 agent: "triage"；admin 對普通 ses_dev 則保留原 agent
// 5. File content 邊界：member GET /api/kilo/file/content?directory=project-a&path=.kilo/plans/p.md 回 200；path=../project-b/secret.md 或 /etc/passwd 回 403
// 6. Question / Permission / 未列路由：
//    - member GET /api/kilo/permission 回 []（且 admin GET /api/kilo/permission 亦排除 triage session 嘅 permission）；member POST /permission/:id/reply 回 403
//    - member GET /api/kilo/question 只見 ses_alice 嘅問題；回覆 ses_dev 嘅 question 回 403；回覆 ses_alice 嘅 question 回 200
//    - member 呼叫未列入白名單嘅路由（例如 PATCH /api/kilo/session/:id 或 POST /api/kilo/config）回 403
// 7. SSE 過濾與順序保證：
//    - member 訂閱 /api/kilo/event?directory=project-a：收唔到 permission.asked、收唔到 project-b 嘅 message.*、收唔到 ses_dev 嘅 question.asked，但收到 ses_dev 同 ses_alice 嘅 message.updated -> message.part.delta（即使 ses_dev 首次出現觸發非同步 GET /session/:id 反查，message.updated 仍嚴格早於緊接嘅 message.part.delta 到達）
// 8. 即時撤銷項目：從 access.json 移除 project-a 後，member 對已建立嘅 ses_alice 發送 prompt_async 或讀 message 即時回 403
```

- [ ] **Step 2: 執行測試確認失敗**

Run: `npm run test -w server -- server/test/proxy.test.ts`
Expected: FAIL on member RBAC and SSE filtering cases

- [ ] **Step 3: 更新 `server/test/mock-kilo-server.ts` 並實作 `server/src/proxy.ts` 嘅完整策略表**

實作 spec §5.4 全部路由規則：
- 以 `sessionDirectories`（上限 10,000 筆 FIFO）快取 `sessionID -> normalizedDirectory`，miss 時經 `GET ${target.url}/session/${id}` 查詢真實目錄。
- 以 `questionSessions` 快取 `questionID -> sessionID`，miss 時先向所有 `readyTargets` 同步一次 `GET /question`。
- 對 `GET /session`、`GET /experimental/session`、`GET /session/:id`、`POST /session` 及 SSE `session.created`/`session.updated` 統一注入 `access: computeSessionAccess(principal, info.id, info.directory)`（同時適用於 `admin` 同 `member`）。
- 喺 `pipeSse` 內使用 per-connection promise 佇列（`deliverQueue = deliverQueue.then(...)`）串列處理每個 upstream frame，確保非同步目錄反查唔會打亂事件順序。

- [ ] **Step 4: 執行測試確認通過**

Run: `npm run test -w server && npm run typecheck -w server`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add server/src/proxy.ts server/test/mock-kilo-server.ts server/test/proxy.test.ts
git commit -m "feat(server): enforce member proxy allowlist, session directory verification, and SSE filtering"
```

---

### Task 5: 後端背景 Jev 唯讀權限閘門 (`triageGate.ts`, `jev.ts`, `index.ts`)

**Files:**
- Modify: `server/src/jev.ts:276-290,564-685`
- Create: `server/src/triageGate.ts`
- Modify: `server/src/index.ts:1-37`
- Test: `server/test/triageGate.test.ts`

**Interfaces:**
- Consumes: `BlockRule`, `JevScores`, `appendAudit`, `classifyForTriage`, `isJevMockEnabled`, `loadBlocklist`, `loadThresholds`, `redactSecrets`, `triageGatewayClassify` (`jev.ts`), `buildInlineScriptPayload`, `buildScriptPayload`, `enrichEnabled`, `extractScriptPath`, `isInlinePython`, `resolveCommandCwd` (`jev-enrich.ts`), `getProjectRules`, `getTriageSession`, `hasConfiguredMembers`, `isPathInsideProject`, `listTriageSessionDirectories`, `normalizeProjectPath` (`access.ts`), `readJevAnalysisSettings` (`settings.ts`), `kilo`, `KiloTarget` (`kilo.ts`)
- Produces:
  ```ts
  // server/src/jev.ts 新增匯出
  export function isJevMockEnabled(env?: NodeJS.ProcessEnv): boolean
  export function classifyForTriage(
    redactedCommand: string,
    env?: NodeJS.ProcessEnv,
  ): Promise<{ scores: JevScores; model: string; source: "jev" | "mock" }>
  export function triageGatewayClassify(
    payload: string,
    env?: NodeJS.ProcessEnv,
  ): Promise<{ explanation: string; risk: JevRisk | null; model: string }>

  // server/src/triageGate.ts
  export const TRIAGE_REJECT_MESSAGE =
    "Blocked by read-only triage mode: this session cannot modify files, services, or data, or run unclassified state-changing commands. Use read-only inspection commands only."

  export interface TriageGateDecision {
    decision: "once" | "reject" | null // null = 非 triage session，唔介入
    source?: "jev" | "mock" | "blocklist" | "gateway" | "project-allowlist" | "project-denylist" | "triage-policy"
    scores?: JevScores | null
    blockedBy?: string
    error?: string
  }

  export function triageBlocklistMatch(command: string, env?: NodeJS.ProcessEnv): BlockRule | null
  export function evaluateTriagePermission(
    request: {
      id: string
      sessionID: string
      permission: string
      patterns?: string[]
      metadata?: Record<string, unknown>
      tool?: { messageID?: string; callID?: string }
    },
    env?: NodeJS.ProcessEnv,
  ): Promise<TriageGateDecision>
  export function reconcileTriagePermissionsOnce(env?: NodeJS.ProcessEnv): Promise<void>
  export function startTriageGate(): void
  export function stopTriageGate(): void
  export function logTriageStartupWarning(
    env?: NodeJS.ProcessEnv,
    warn?: (msg: string) => void,
  ): boolean
  ```

- [ ] **Step 1: 喺 `server/test/triageGate.test.ts` 撰寫失敗單元與整合測試**

```ts
// 驗證：
// 1. 非 triage session（未登記喺 triage-sessions.json）-> evaluateTriagePermission 回 { decision: null }，reconcileTriagePermissionsOnce 完全唔回覆該 permission（保留俾 developer 自行處理）
// 2. 非 bash 權限：
//    - permission === "read" -> decision: "once"
//    - permission === "external_directory" 且關聯 tool 為 read/glob/grep/skill（由 metadata.tool 或 session transcript callID 查得）-> decision: "once"；關聯 tool 為 bash/edit/write 或未知 -> decision: "reject"
//    - permission === "edit" | "write" | "doom_loop" -> decision: "reject"
// 3. Triage Mutation Blocklist 與良性重導向：
//    - 攔截 SQL 寫入（INSERT INTO / UPDATE x SET / DELETE FROM / DROP TABLE / TRUNCATE TABLE / ALTER TABLE，大小寫無關）
//    - 攔截服務與容器變更（systemctl restart, service nginx stop, docker rm/stop/restart/exec ... rm, docker compose up/down/restart, pm2 restart/delete/flush, kubectl delete/apply/rollout restart, kill/pkill/killall/reboot/shutdown）
//    - 放行帶良性重導向嘅診斷命令（例如 `ssh prod "docker ps && journalctl -u app -n 50 2>&1"`、`find /var/log -name '*.log' 2>/dev/null`）進入 Jev 評分並獲批 `once`
// 4. projectRules 優先序：`denyCommands` 同 Triage Mutation Blocklist 優先於 `allowCommands`；未被 block 時命中 `allowCommands` 即使無 REQUESTY_JEV_KEY 亦回 `once`（source: "project-allowlist"）
// 5. Jev Read-Only Policy：
//    - reads_only >= 0.5 && destroys_data < 0.35 && changes_global_state < 0.35 -> 即使 leaks_secrets === 0.95（例如讀遠端 .env 設定）仍批核 `once`！
//    - changes_global_state >= 0.35 或 reads_only < 0.5 -> `reject`
//    - REQUESTY_JEV_KEY 未設且 JEV_MOCK=0 -> fail-closed `reject` 並附上 TRIAGE_REJECT_MESSAGE
// 6. Python 腳本與遠端 ssh python：
//    - 本機項目內 `./scripts/diag.py`：透過 mock kilo `GET /file/content` 讀取內容，無 mutation 且 triageGatewayClassify 回 low -> `once`；若腳本含 `DELETE FROM` 或超出目錄 `../outside.py` 或 `JEV_SCRIPT_MAX_BYTES` 截斷 -> `reject`
//    - 遠端 `ssh prod python3 /srv/app/diag.py` -> 無法本機驗檔，fail-closed `reject`（除非命中 projectRules.allowCommands）
// 7. 背景 SSE + 輪詢自動回覆與 Audit Log：
//    - startTriageGate() 啟動後，mock kilo 發出 triage session 嘅 permission.asked（目錄級 SSE）-> gate 自動向 mock kilo POST /permission/:id/reply 回 `once` 或 `{ reply: "reject", message: TRIAGE_REJECT_MESSAGE }`，並喺 data/jev-audit.jsonl 寫入 kind: "triage-gate", user: "cs-alice@company.com", directory, decision
// 8. logTriageStartupWarning：有 member 且無 REQUESTY_JEV_KEY（JEV_MOCK 關閉）時印出警告並回 true
```

- [ ] **Step 2: 執行測試確認失敗**

Run: `npm run test -w server -- server/test/triageGate.test.ts`
Expected: FAIL with `Cannot find module '../src/triageGate.js'`

- [ ] **Step 3: 擴充 `server/src/jev.ts`、實作 `server/src/triageGate.ts`，並喺 `server/src/index.ts` 啟動與優雅關閉**

喺 `jev.ts` 新增 `TRIAGE_CLASSIFY_SYSTEM_PROMPT`（明確規定：修改檔案／資料庫／服務／系統狀態評為「中」或「高」；純讀取診斷——包括讀取 `.env`、設定檔、log 或執行 `SELECT` 查詢——評為「低」）供 `triageGatewayClassify` 使用，並擴充 `AuditEntry` 支援 `kind: "triage-gate"`、`user`、`directory`、`decision`。

喺 `triageGate.ts` 將 `loadBlocklist(env)` 與以下 spec §5.6.2 鎖定嘅 `TRIAGE_MUTATION_RULES` 合併成 `triageBlocklistMatch`：
```ts
const TRIAGE_MUTATION_RULES: BlockRule[] = [
  {
    name: "triage-sql-mutation",
    re: /\b(INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM|DROP\s+(TABLE|DATABASE|INDEX|SCHEMA)|TRUNCATE\s+TABLE|ALTER\s+(TABLE|DATABASE|SYSTEM))\b/i,
  },
  {
    name: "triage-service-mutation",
    re: /\b(systemctl|service)\s+(start|stop|restart|reload|enable|disable|kill)\b/i,
  },
  {
    name: "triage-docker-mutation",
    re: /\bdocker\s+(rm|rmi|stop|restart|kill|pause|unpause|exec\s+[^\n]*\b(rm|kill))\b/i,
  },
  {
    name: "triage-compose-mutation",
    re: /\bdocker(?:\s+compose|-compose)\s+(down|stop|restart|rm|kill|up)\b/i,
  },
  {
    name: "triage-pm2-mutation",
    re: /\bpm2\s+(restart|reload|stop|delete|kill|flush)\b/i,
  },
  {
    name: "triage-kubectl-mutation",
    re: /\bkubectl\s+(delete|apply|patch|replace|scale|edit|rollout\s+restart)\b/i,
  },
  {
    name: "triage-process-host-mutation",
    re: /\b(kill|pkill|killall|reboot|shutdown|poweroff)\b/i,
  },
]
```
同時為每個 `(readyTarget.key, activeTriageDirectory)` 維護背景 `/event?directory=<dir>` 監聽，配合每 `2_500ms` 一次嘅 `GET /permission` 對帳與 `inFlight: Set<string>` 去重。喺 `index.ts` 啟動時呼叫 `logTriageStartupWarning()` 同 `startTriageGate()`，喺 `shutdown()` 呼叫 `stopTriageGate()`。

- [ ] **Step 4: 執行測試確認全部通過**

Run: `npm run test -w server && npm run typecheck -w server`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add server/src/jev.ts server/src/triageGate.ts server/src/index.ts server/test/triageGate.test.ts
git commit -m "feat(server): add background triage permission gate with Jev read-only policy"
```

---

### Task 6: 全域 `triage` Custom Agent、安裝腳本與文件 (`agents/triage.md`, `scripts/install-triage-agent.sh`)

**Files:**
- Create: `agents/triage.md`
- Create: `scripts/install-triage-agent.sh`
- Create: `server/test/triageAgent.test.ts`
- Modify: `.env.example:1-64`
- Modify: `README.md`

**Interfaces:**
- Consumes: Kilo CLI custom agent frontmatter schema (`~/.config/kilo/agent/triage.md`)
- Produces:
  - `agents/triage.md`: primary read-only custom agent definition (`mode: primary`, `permission:` singular map overriding `read` `*.env` / `*.env.*` to `allow`, `task` `{ "*": "deny", "explore": "allow" }`, all write/edit/plan/memory-save tools `deny`, and `bash: ask` as final bash rule so built-in `touch`/`mkdir`/`cp`/`mv` allowances are overridden to `ask`)
  - `scripts/install-triage-agent.sh`: executable idempotent installer supporting `KILO_CONFIG_DIR` override (default `${XDG_CONFIG_HOME:-$HOME/.config}/kilo`), copying `agents/triage.md` atomically to `$KILO_CONFIG_DIR/agent/triage.md` (chmod `0644`, avoiding macOS `~/Documents` TCC symlink restrictions)

- [ ] **Step 1: 喺 `server/test/triageAgent.test.ts` 撰寫失敗測試驗證 frontmatter 欄位、中文回覆規範同 installer 冪等性**

```ts
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"

// 驗證：
// 1. agents/triage.md frontmatter 使用正確單數 `permission:` key、`mode: primary`、`edit: deny`、`write: deny`、`bash: ask`、`*.env: allow`、`*.env.*: allow`、以及 `explore: allow`
// 2. System prompt 包含五步調查流程、嚴禁修改／重啟／INSERT/UPDATE/DELETE/DROP 規則、以及三段式繁體中文回覆結構（「結論（係咪系統 Bug）」、「查到嘅原因同證據」、「建議下一步／點覆客」）
// 3. 以 KILO_CONFIG_DIR=<tmpDir> 連續執行兩次 scripts/install-triage-agent.sh 均 exit 0，且 <tmpDir>/agent/triage.md 係一般檔案（非指向 ~/Documents 嘅 symlink）且內容與 agents/triage.md 完全一致
```

- [ ] **Step 2: 執行測試確認失敗**

Run: `npm run test -w server -- server/test/triageAgent.test.ts`
Expected: FAIL because `agents/triage.md` and `scripts/install-triage-agent.sh` do not exist

- [ ] **Step 3: 建立 `agents/triage.md`、`scripts/install-triage-agent.sh`（設 `chmod +x`），並更新 `.env.example` 同 `README.md`**

`agents/triage.md` frontmatter 必須使用已於 Kilo CLI 實測驗證嘅單數 `permission:` 結構：
```yaml
---
description: "Triage (Read-Only) — investigate client-reported issues via project docs, code, and read-only server diagnostics"
mode: primary
permission:
  edit: deny
  write: deny
  notebook_edit: deny
  notebook_execute: deny
  plan_enter: deny
  plan_exit: deny
  todowrite: deny
  repo_clone: deny
  agent_manager: deny
  board_post: deny
  kilo_memory_save: deny
  task:
    "*": deny
    explore: allow
  read:
    "*": allow
    "*.env": allow
    "*.env.*": allow
  glob: allow
  grep: allow
  lsp: allow
  skill: allow
  question: allow
  bash: ask
---
```
喺 `.env.example` 補上 `CF_ACCESS_TEAM_DOMAIN=` 同 `CF_ACCESS_AUD=` 註解說明；喺 `README.md` 新增「Member Triage Mode (Cloudflare Access)」章節說明 `scripts/install-triage-agent.sh`、`data/access.json` 設定同本地 `127.0.0.1:5050` 緊急密碼登入行為。

- [ ] **Step 4: 執行測試確認通過**

Run: `npm run test -w server -- server/test/triageAgent.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add agents/triage.md scripts/install-triage-agent.sh server/test/triageAgent.test.ts .env.example README.md
git commit -m "feat(agents): add read-only triage custom agent, host installer, and docs"
```

---

### Task 7: 前端 Principal 狀態、Member Header、Settings 選單與未授權畫面 (`types.ts`, `store.ts`, `App.tsx`, `SettingsMenu.tsx`)

**Files:**
- Modify: `web/src/lib/types.ts:20-41,235-253`
- Modify: `web/src/lib/api.ts:50-75`
- Modify: `web/src/store.ts:30-120,388-475,695-745`
- Modify: `web/src/App.tsx:1-120`
- Modify: `web/src/components/SettingsMenu.tsx:1-264`
- Modify: `e2e/mock-kilo-process.ts:110-163`
- Modify: `e2e/helpers.ts:1-85`
- Create: `e2e/member-auth.spec.ts`

**Interfaces:**
- Consumes: `GET /api/auth/session` response (`authenticated`, `authMethod`, `email`, `role`, `agents`, `forbiddenEmail`, `cfAccessRequired`), `POST /__control/sign-cf-jwt` (`mock-kilo-server.ts`)
- Produces:
  ```ts
  // web/src/lib/types.ts
  export interface SessionAccess {
    triage: boolean
    createdBy: string | null
    canOperate: boolean
  }

  export interface AuthPrincipal {
    authMethod: "cf-access" | "password"
    email: string | null
    role: "admin" | "member"
    agents: string[] | "*"
  }

  export interface AuthSessionResponse {
    authenticated: boolean
    authMethod?: "cf-access" | "password" | null
    email?: string | null
    role?: "admin" | "member" | null
    agents?: string[] | "*" | null
    forbiddenEmail?: string | null
    cfAccessRequired?: boolean
  }

  // SessionInfo 新增欄位：
  // access?: SessionAccess

  // web/src/lib/api.ts api.get 新增：
  // sessionInfo: (d: string | null, sessionID: string) => Promise<SessionInfo>

  // web/src/store.ts AppState 新增：
  // auth: AuthPrincipal | null
  // setAuth: (auth: AuthPrincipal | null) => void
  ```

- [ ] **Step 1: 喺 `e2e/mock-kilo-process.ts` 與 `e2e/helpers.ts` 接入測試 JWKS 環境變數同 helper，並撰寫 `e2e/member-auth.spec.ts` 失敗 E2E 測試**

```ts
// e2e/mock-kilo-process.ts startBackend() 加入：
//   CF_ACCESS_TEAM_DOMAIN: CONTROL_URL,
//   CF_ACCESS_AUD: "kilo-e2e-aud",
//   並啟動時清理 data/access.json 同 data/triage-sessions.json

// e2e/helpers.ts 新增：
//   writeAccessConfig(cfg: Record<string, unknown>): void
//   clearAccessConfig(): void
//   signCfJwt(email: string): Promise<string>

// e2e/member-auth.spec.ts 驗證：
// 1. 已授權 member（extraHTTPHeaders 帶 cf-access-jwt-assertion）直入 Dashboard（唔經 /login）：
//    - Header 顯示 `cs-alice@company.com · Read-only Triage`（data-testid="member-pill"）
//    - Header 唔渲染 PermissionInbox 同 JevAutoApprove shield
//    - SettingsMenu 只顯示 Notifications 同唯讀 Cloudflare Access 身份提示，隱藏 Models、Command analysis 同 Sign out
//    - 直接瀏覽 `/models` 自動導向 `/`
// 2. 未列入 access.json 嘅有效 Cloudflare JWT（stranger@company.com）：
//    - 顯示獨立提示畫面 `Account stranger@company.com is not authorized—ask an administrator to add your email`
//    - 唔顯示密碼輸入框 `#password`
// 3. 本地無 CF header 嘅瀏覽器仍照常走 `/login` 密碼登入為 admin，顯示 PermissionInbox、JevAutoApprove、Models、Command analysis 同 Sign out
```

- [ ] **Step 2: 執行 Playwright 測試確認失敗**

Run: `npx playwright test e2e/member-auth.spec.ts`
Expected: FAIL because `App.tsx` redirects `403` to `/login` and renders admin header controls

- [ ] **Step 3: 實作 `types.ts`、`api.ts`、`store.ts`、`App.tsx` 同 `SettingsMenu.tsx`**

要點：
- `App.tsx` 啟動時檢查 `/api/auth/session`：若 `forbiddenEmail` 存在則渲染未授權提示卡；若 `cfAccessRequired` 為真則渲染 `Cloudflare Access authentication required` 提示卡；若 `authenticated` 為真則呼叫 `setAuth(...)` 後觸發 `init()`。
- `store.ts` 當 `auth?.role === "member"` 時，喺 `init()`、`setDirectory()` 同 `gapFill()` 跳過 `refreshPermissions()`、`refreshFavourites()`、`refreshJevStatus()` 及 `refreshJevAnalysisSettings()`；喺 `refreshProjects()` 檢查現有 `directory` 是否仍屬於最新 `byActivity` 清單，若已被撤銷則回退至 `byActivity[0]?.worktree ?? null`。
- `store.ts` `openSession(id)` 若 `sessions` 內未有該 `id`（例如直接打開 URL），同步呼叫 `api.get.sessionInfo(directory, id)` 補入 `sessions`，確保 `session.access` 立即可用。

- [ ] **Step 4: 執行測試確認新舊 E2E 與型別檢查通過**

Run: `npm run typecheck && npx playwright test e2e/member-auth.spec.ts e2e/auth.spec.ts e2e/analysis-settings.spec.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add web/src/lib/types.ts web/src/lib/api.ts web/src/store.ts web/src/App.tsx web/src/components/SettingsMenu.tsx e2e/mock-kilo-process.ts e2e/helpers.ts e2e/member-auth.spec.ts
git commit -m "feat(web): add Cloudflare Access principal state, member header, and unauthorized screen"
```

---

### Task 8: Member Dashboard、Session 唯讀模式與端對端 Triage Gate E2E 驗證 (`Dashboard.tsx`, `ProjectSelect.tsx`, `Session.tsx`, `MessageList.tsx`, `PlanViewer.tsx`)

**Files:**
- Modify: `web/src/components/ProjectSelect.tsx:1-32`
- Modify: `web/src/pages/Dashboard.tsx:38-145`
- Modify: `web/src/pages/Session.tsx:1-310`
- Modify: `web/src/components/MessageList.tsx:266-465`
- Modify: `web/src/components/PlanViewer.tsx:12-35`
- Create: `e2e/member-triage.spec.ts`

**Interfaces:**
- Consumes: `auth` (`useStore((s) => s.auth)`), `SessionInfo.access` (`{ triage, createdBy, canOperate }`)
- Produces: Complete member dashboard & view-only / own-interactive session UI (no new public TS exports required)

- [ ] **Step 1: 撰寫 `e2e/member-triage.spec.ts` 失敗端對端測試（涵蓋項目隔離、View-All / Operate-Own、Deep-Link 預設唯讀、內嵌 Question/Suggest 鎖定、以及背景 `triageGate` 自動批核／攔截）**

```ts
// e2e/member-triage.spec.ts 驗證：
// 1. 項目選擇器狀態：
//    - member 有 0 個項目時顯示 empty state 提示且 New session 按鈕 disabled
//    - member 只得 1 個項目（PROJECT_A）時顯示靜態項目 badge（data-testid="project-badge"），唔見 PROJECT_B
//    - member 有 >1 個獲准項目時顯示 <select> 可切換
// 2. Dashboard 與 View-All / Operate-Own：
//    - PROJECT_A 同時存在 developer session (ses_dev)、同事 Bob 嘅 triage session (ses_bob) 同 Alice 自己建立嘅 session (ses_alice)
//    - Alice 喺 Dashboard 見晒三個 session（顯示 `dev`、`cs-bob@company.com`、自己嘅標記），但只有 `ses_alice` 有 Delete 按鈕
// 3. 他人／Developer Session 唯讀模式（含直接 URL deep-link `/session/${ses_dev}`）：
//    - 直接導向 `/session/${ses_dev}` 或 `/session/${ses_bob}` 時，即時顯示即時訊息串流及底部 `View-only · developer session` / `View-only · created by cs-bob@company.com`（data-testid="view-only-banner"）
//    - 全程唔出現 composer textarea、Send、Abort、ModeSelect、ModelSelect
//    - 若 ses_dev 內有 pending `question` tool 卡片或 `suggest` action 按鈕，Alice 畫面只顯示唯讀題目選項／disabled 按鈕，無 Submit/Dismiss 可點擊
//    - 若 ses_dev 內有 `+PLAN` 卡片，Alice 仍可打開 `<PlanViewer />` 檢視項目內 plan 內容
// 4. 自己建立嘅 Triage Session 互動與零權限彈窗：
//    - Alice 喺 `ses_alice` 見到 composer textarea 同 Send（隱藏 ModeSelect 同 ModelSelect），可回答自己 session 嘅 `+Q` 澄清問題
//    - 當 mock kilo 發出唯讀命令（`ssh prod "tail -n 50 /var/log/app.log"`）嘅 `permission.asked` 時，Alice 畫面零權限卡彈出，後端 `triageGate` 自動回 `once`
//    - 當 mock kilo 發出危險變更命令（`ssh prod "systemctl restart app"` 或 `+PERM` `rm -rf`）時，Alice 畫面同樣零彈窗，後端 `triageGate` 自動回 `reject` 並帶 `Blocked by read-only triage mode` 訊息
// 5. Admin 打開 `ses_alice` URL 時：可檢視完整對話並發送追問（自動鎖定 `triage` agent），同時隱藏 ModeSelect / ModelSelect
```

- [ ] **Step 2: 執行 Playwright 測試確認失敗**

Run: `npx playwright test e2e/member-triage.spec.ts`
Expected: FAIL on view-only composer/footer, dashboard delete button gating, and inline tool card locking

- [ ] **Step 3: 實作 `ProjectSelect.tsx`、`Dashboard.tsx`、`Session.tsx`、`MessageList.tsx` 同 `PlanViewer.tsx`**

要點：
- `ProjectSelect.tsx`：`auth?.role === "member"` 且 `projects.length === 1` 時渲染靜態項目名稱 badge（`data-testid="project-badge"`）；`admin` 維持原有渲染邏輯以免影響既有 `projects.spec.ts`。
- `Dashboard.tsx`：`isMember && projects.length === 0` 時渲染無項目提示並 disable `New session`；每列 session 顯示 `triage` 建立者或 `dev` 標籤，且僅當 `s.access?.canOperate !== false` 時渲染 `Delete` 按鈕。
- `Session.tsx`：
  - `const isMember = auth?.role === "member"`
  - `const isTriageSession = isMember || session?.access?.triage === true`
  - `const canOperate = isMember ? session?.access?.canOperate === true : session?.access?.canOperate !== false`（注意：`member` 喺 `session` 尚未載入完成前為 `false`，杜絕 deep-link 閃現 composer！）
  - `isTriageSession` 為真時隱藏 `<ModeSelect />`、`<ModelSelect />` 及 `sessionPermissions` 批核卡。
  - `canOperate` 為假時隱藏 `sessionQuestions`、composer `<textarea>`、`Send` 及 `Abort`，改為渲染底部唯讀狀態列（`data-testid="view-only-banner"`）：`session?.access?.triage && session.access.createdBy ? \`View-only · created by ${session.access.createdBy}\` : "View-only · developer session"`。
- `MessageList.tsx`：計算當前 `openSession` 嘅 `canOperate`；喺 `QuestionToolCard` 只有 `canOperate` 為真先渲染互動 `<QuestionForm />`（否則渲染唯讀選項列表）；喺 `SuggestToolCard` 當 `!canOperate` 時將 action button 設為 `disabled`。
- `PlanViewer.tsx`：取 `openSession?.directory ?? directory` 傳入 `api.get.fileContent`，確保直接 deep-link 打開他人 session 嘅 plan 檔案時必定附帶正確 `?directory=`。

- [ ] **Step 4: 執行完整單元測試、型別檢查、建置與全套 Playwright E2E 測試**

Run: `npm run typecheck && npm run build && npm test`
Expected: PASS (all `vitest` unit suites and all Playwright E2E specs green)

- [ ] **Step 5: Commit**

```bash
git add web/src/components/ProjectSelect.tsx web/src/pages/Dashboard.tsx web/src/pages/Session.tsx web/src/components/MessageList.tsx web/src/components/PlanViewer.tsx e2e/member-triage.spec.ts
git commit -m "feat(web): implement member dashboard, view-only session mode, and triage E2E suite"
```
