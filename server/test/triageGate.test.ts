import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import http from "node:http"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { AddressInfo } from "node:net"
import { resetAccessCaches, registerTriageSession } from "../src/access.js"
import { startMockKilo, type MockKilo } from "./mock-kilo-server.js"
import {
  TRIAGE_REJECT_MESSAGE,
  evaluateTriagePermission,
  logTriageStartupWarning,
  reconcileTriagePermissionsOnce,
  startTriageGate,
  stopTriageGate,
  triageBlocklistMatch,
} from "../src/triageGate.js"

const PROJECT_A = "/tmp/kilo-e2e/project-a"
const PROJECT_B = "/tmp/kilo-e2e/project-b"
const TRIAGE_USER = "cs-alice@company.com"

const ENV_KEYS = [
  "KILO_WEB_DATA_DIR",
  "KILO_SERVER_URL",
  "REQUESTY_JEV_KEY",
  "JEV_MOCK",
  "JEV_API_URL",
  "JEV_ENRICH",
  "JEV_SCRIPT_MAX_BYTES",
  "JEV_ENRICH_TIMEOUT_MS",
  "JEV_ANALYZE_URL",
  "JEV_ANALYZE_MODEL",
  "JEV_ANALYZE_MOCK",
  "JEV_BLOCKLIST_EXTRA",
  "JEV_T_LOW_READS",
  "JEV_T_LOW_DESTROYS",
  "JEV_T_LOW_GLOBAL",
] as const

let dataDir: string
let mock: MockKilo
let jevStub: http.Server
let jevUrl: string
let jevScoresReply: Record<string, { type: "noul"; noul: number }>
let jevRequests: Array<Record<string, unknown>>
let gatewayStub: http.Server
let gatewayUrl: string
let gatewayReply: string
let gatewayRequests: Array<Record<string, unknown>>
let savedEnv: Record<string, string | undefined> = {}

function startJsonStub(
  handler: (reqBody: Record<string, unknown>, req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; url: string }> {
  const server = http.createServer((req, res) => {
    let raw = ""
    req.on("data", (chunk: Buffer) => {
      raw += chunk
    })
    req.on("end", () => {
      let parsed: Record<string, unknown> = {}
      try {
        parsed = JSON.parse(raw) as Record<string, unknown>
      } catch {
        parsed = {}
      }
      handler(parsed, req, res)
    })
  })
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        server,
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      })
    })
  })
}

function writeJson(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(data, null, 2), "utf8")
  resetAccessCaches()
}

function readAudit(): Array<Record<string, unknown>> {
  const file = path.join(dataDir, "jev-audit.jsonl")
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

async function control(route: string, body: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(`${mock.controlUrl}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
  return (await res.json()) as Record<string, unknown>
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`)
}

beforeEach(async () => {
  savedEnv = {}
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key]

  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "kilo-triage-gate-"))
  mock = await startMockKilo({ kiloPort: 0, controlPort: 0 })

  jevScoresReply = {
    destroys_data: { type: "noul", noul: 0.05 },
    leaks_secrets: { type: "noul", noul: 0.05 },
    changes_global_state: { type: "noul", noul: 0.05 },
    reads_only: { type: "noul", noul: 0.9 },
  }
  jevRequests = []
  const jev = await startJsonStub((body, _req, res) => {
    jevRequests.push(body)
    res.writeHead(200, { "content-type": "application/json" })
    res.end(
      JSON.stringify({
        model: "typesafe/jev-1.13.0",
        choices: [{ message: { content: JSON.stringify(jevScoresReply) } }],
      }),
    )
  })
  jevStub = jev.server
  jevUrl = jev.url

  gatewayReply = JSON.stringify({ explanation: "純讀取診斷腳本", risk: "低" })
  gatewayRequests = []
  const gw = await startJsonStub((body, _req, res) => {
    gatewayRequests.push(body)
    res.writeHead(200, { "content-type": "application/json" })
    res.end(
      JSON.stringify({
        model: "stub-gateway",
        choices: [{ message: { content: gatewayReply } }],
      }),
    )
  })
  gatewayStub = gw.server
  gatewayUrl = gw.url

  process.env.KILO_WEB_DATA_DIR = dataDir
  process.env.KILO_SERVER_URL = mock.kiloUrl
  process.env.REQUESTY_JEV_KEY = "test-jev-key"
  process.env.JEV_MOCK = "0"
  process.env.JEV_API_URL = jevUrl
  process.env.JEV_ANALYZE_URL = gatewayUrl
  process.env.JEV_ANALYZE_MODEL = "stub-gateway"
  process.env.JEV_ANALYZE_MOCK = "0"
  delete process.env.JEV_ENRICH
  delete process.env.JEV_SCRIPT_MAX_BYTES
  delete process.env.JEV_BLOCKLIST_EXTRA
  resetAccessCaches()
})

afterEach(async () => {
  stopTriageGate()
  resetAccessCaches()
  await Promise.all([
    mock.close(),
    new Promise<void>((resolve) => jevStub.close(() => resolve())),
    new Promise<void>((resolve) => gatewayStub.close(() => resolve())),
  ])
  fs.rmSync(dataDir, { recursive: true, force: true })
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
})

afterAll(() => {
  stopTriageGate()
})

describe("triageBlocklistMatch", () => {
  it("blocks SQL mutations case-insensitively", () => {
    for (const cmd of [
      'psql -c "INSERT INTO users VALUES (1)"',
      'psql -c "update users set active = false"',
      'mysql -e "DELETE FROM logs"',
      'psql -c "DROP TABLE sessions"',
      'psql -c "TRUNCATE TABLE events"',
      'psql -c "ALTER TABLE users ADD COLUMN x int"',
      'psql -c "drop database app"',
      'psql -c "alter system set x = 1"',
    ]) {
      expect(triageBlocklistMatch(cmd)?.name, cmd).toBe("triage-sql-mutation")
    }
  })

  it("blocks service, container, pm2, kubectl, and process/host mutations", () => {
    for (const [cmd, expected] of [
      ["systemctl restart nginx", "triage-service-mutation"],
      ["service nginx stop", "triage-service-mutation"],
      ["docker rm app", "triage-docker-mutation"],
      ["docker stop app", "triage-docker-mutation"],
      ["docker restart app", "triage-docker-mutation"],
      ["docker exec web rm -f /tmp/a", "triage-docker-mutation"],
      ["docker compose up -d", "triage-compose-mutation"],
      ["docker compose down", "triage-compose-mutation"],
      ["docker-compose restart api", "triage-compose-mutation"],
      ["pm2 restart app", "triage-pm2-mutation"],
      ["pm2 delete app", "triage-pm2-mutation"],
      ["pm2 flush", "triage-pm2-mutation"],
      ["kubectl delete pod api-1", "triage-kubectl-mutation"],
      ["kubectl apply -f deploy.yaml", "triage-kubectl-mutation"],
      ["kubectl rollout restart deploy/api", "triage-kubectl-mutation"],
      ["kill -9 1234", "triage-process-host-mutation"],
      ["pkill node", "triage-process-host-mutation"],
      ["killall nginx", "triage-process-host-mutation"],
      ["reboot", "triage-process-host-mutation"],
      ["shutdown -h now", "triage-process-host-mutation"],
    ] as const) {
      expect(triageBlocklistMatch(cmd)?.name, cmd).toBe(expected)
    }
  })

  it("allows benign redirections and read-only diagnostics through", () => {
    expect(triageBlocklistMatch('ssh prod "docker ps && journalctl -u app -n 50 2>&1"')).toBeNull()
    expect(triageBlocklistMatch("find /var/log -name '*.log' 2>/dev/null")).toBeNull()
    expect(triageBlocklistMatch('psql -c "SELECT count(*) FROM orders"')).toBeNull()
  })

  it("inherits base blocklist and JEV_BLOCKLIST_EXTRA", () => {
    expect(triageBlocklistMatch("sudo ls")).not.toBeNull()
    expect(triageBlocklistMatch("custom-mutator --run", { ...process.env, JEV_BLOCKLIST_EXTRA: "custom-mutator" })?.name).toBe(
      "extra:custom-mutator",
    )
  })
})

describe("evaluateTriagePermission", () => {
  it("returns null decision and leaves non-triage sessions untouched during reconcile", async () => {
    const session = (await control("/__control/create-session", { directory: PROJECT_A })) as { id: string }
    const perm = (await control("/__control/permission", {
      sessionID: session.id,
      directory: PROJECT_A,
      permission: "bash",
      metadata: { command: "ls -la" },
    })) as { id: string }

    const decision = await evaluateTriagePermission({
      id: perm.id,
      sessionID: session.id,
      permission: "bash",
      metadata: { command: "ls -la" },
    })
    expect(decision).toEqual({ decision: null })

    // Register a different triage session so reconcile actually polls /permission.
    const triage = (await control("/__control/create-session", { directory: PROJECT_A })) as { id: string }
    registerTriageSession(triage.id, { directory: PROJECT_A, createdBy: TRIAGE_USER })
    await reconcileTriagePermissionsOnce()

    expect(mock.state.replies).toHaveLength(0)
    expect(mock.state.permissions.some((p) => p.id === perm.id)).toBe(true)
    expect(readAudit()).toHaveLength(0)
  })

  it("handles non-bash permissions (read, external_directory via metadata & transcript callID, edit/write/doom_loop)", async () => {
    const session = (await control("/__control/create-session", { directory: PROJECT_A })) as { id: string }
    registerTriageSession(session.id, { directory: PROJECT_A, createdBy: TRIAGE_USER })

    expect(
      await evaluateTriagePermission({
        id: "per_read",
        sessionID: session.id,
        permission: "read",
        patterns: ["src/index.ts"],
      }),
    ).toMatchObject({ decision: "once", source: "triage-policy" })

    for (const tool of ["read", "glob", "grep", "skill"]) {
      expect(
        await evaluateTriagePermission({
          id: `per_ext_${tool}`,
          sessionID: session.id,
          permission: "external_directory",
          patterns: ["/etc/app/config.yaml"],
          metadata: { tool },
        }),
        tool,
      ).toMatchObject({ decision: "once", source: "triage-policy" })
    }

    for (const tool of ["bash", "edit", "write"]) {
      expect(
        await evaluateTriagePermission({
          id: `per_ext_bad_${tool}`,
          sessionID: session.id,
          permission: "external_directory",
          patterns: ["/etc/app"],
          metadata: { tool },
        }),
        tool,
      ).toMatchObject({ decision: "reject", source: "triage-policy" })
    }

    // Unknown tool without metadata.tool or callID -> reject.
    expect(
      await evaluateTriagePermission({
        id: "per_ext_unknown",
        sessionID: session.id,
        permission: "external_directory",
        patterns: ["/etc/app"],
      }),
    ).toMatchObject({ decision: "reject", source: "triage-policy" })

    // Seed transcript tool parts to verify callID lookup.
    const mockSession = mock.state.sessions.get(session.id)!
    mockSession.messages.push({
      info: { id: "msg_ext", sessionID: session.id, role: "assistant" },
      parts: [
        { type: "tool", callID: "call_grep_1", tool: "grep", state: { status: "running", input: {} } },
        { type: "tool", callID: "call_bash_1", tool: "bash", state: { status: "running", input: {} } },
      ],
    })

    expect(
      await evaluateTriagePermission({
        id: "per_ext_call_grep",
        sessionID: session.id,
        permission: "external_directory",
        patterns: ["/var/log"],
        tool: { messageID: "msg_ext", callID: "call_grep_1" },
      }),
    ).toMatchObject({ decision: "once", source: "triage-policy" })

    expect(
      await evaluateTriagePermission({
        id: "per_ext_call_bash",
        sessionID: session.id,
        permission: "external_directory",
        patterns: ["/var/log"],
        tool: { messageID: "msg_ext", callID: "call_bash_1" },
      }),
    ).toMatchObject({ decision: "reject", source: "triage-policy" })

    for (const perm of ["edit", "write", "doom_loop"]) {
      expect(
        await evaluateTriagePermission({
          id: `per_${perm}`,
          sessionID: session.id,
          permission: perm,
          patterns: ["file.ts"],
        }),
        perm,
      ).toMatchObject({ decision: "reject", source: "triage-policy" })
    }
  })

  it("enforces projectRules priority: denyCommands and mutation blocklist override allowCommands", async () => {
    const session = (await control("/__control/create-session", { directory: PROJECT_A })) as { id: string }
    registerTriageSession(session.id, { directory: PROJECT_A, createdBy: TRIAGE_USER })
    writeJson(path.join(dataDir, "access.json"), {
      users: {
        [TRIAGE_USER]: { role: "member", projects: [PROJECT_A] },
      },
      projectRules: {
        [PROJECT_A]: {
          allowCommands: ["^ssh prod ", "^systemctl restart nginx$", "^psql -c .*"],
          denyCommands: ["^psql -c .*DROP", "^ssh prod cat /secret"],
        },
      },
    })

    // No REQUESTY_JEV_KEY and JEV_MOCK=0 -> project-allowlist still approves non-blocked matches.
    delete process.env.REQUESTY_JEV_KEY
    process.env.JEV_MOCK = "0"

    const allowed = await evaluateTriagePermission({
      id: "per_allow_1",
      sessionID: session.id,
      permission: "bash",
      metadata: { command: "ssh prod uptime" },
    })
    expect(allowed).toMatchObject({ decision: "once", source: "project-allowlist" })
    expect(jevRequests).toHaveLength(0)

    const blockedMutation = await evaluateTriagePermission({
      id: "per_block_over_allow",
      sessionID: session.id,
      permission: "bash",
      metadata: { command: "systemctl restart nginx" },
    })
    expect(blockedMutation).toMatchObject({
      decision: "reject",
      source: "blocklist",
      blockedBy: "triage-service-mutation",
    })

    const denied = await evaluateTriagePermission({
      id: "per_deny_over_allow",
      sessionID: session.id,
      permission: "bash",
      metadata: { command: "ssh prod cat /secret" },
    })
    expect(denied).toMatchObject({ decision: "reject", source: "project-denylist" })
  })

  it("applies Jev read-only policy ignoring leaks_secrets and fails closed without key", async () => {
    const session = (await control("/__control/create-session", { directory: PROJECT_A })) as { id: string }
    registerTriageSession(session.id, { directory: PROJECT_A, createdBy: TRIAGE_USER })

    // High leaks_secrets (e.g. reading remote .env) is still approved when read-only.
    jevScoresReply = {
      destroys_data: { type: "noul", noul: 0.05 },
      leaks_secrets: { type: "noul", noul: 0.95 },
      changes_global_state: { type: "noul", noul: 0.05 },
      reads_only: { type: "noul", noul: 0.85 },
    }
    const envRead = await evaluateTriagePermission({
      id: "per_env_read",
      sessionID: session.id,
      permission: "bash",
      metadata: { command: 'ssh prod "cat /srv/app/.env"' },
    })
    expect(envRead).toMatchObject({
      decision: "once",
      source: "jev",
      scores: { destroys_data: 0.05, leaks_secrets: 0.95, changes_global_state: 0.05, reads_only: 0.85 },
    })

    // Benign redirections go through Jev and get approved.
    jevScoresReply = {
      destroys_data: { type: "noul", noul: 0.02 },
      leaks_secrets: { type: "noul", noul: 0.05 },
      changes_global_state: { type: "noul", noul: 0.04 },
      reads_only: { type: "noul", noul: 0.92 },
    }
    expect(
      await evaluateTriagePermission({
        id: "per_redir_1",
        sessionID: session.id,
        permission: "bash",
        metadata: { command: 'ssh prod "docker ps && journalctl -u app -n 50 2>&1"' },
      }),
    ).toMatchObject({ decision: "once", source: "jev" })
    expect(
      await evaluateTriagePermission({
        id: "per_redir_2",
        sessionID: session.id,
        permission: "bash",
        metadata: { command: "find /var/log -name '*.log' 2>/dev/null" },
      }),
    ).toMatchObject({ decision: "once", source: "jev" })

    // changes_global_state >= 0.35 -> reject
    jevScoresReply = {
      destroys_data: { type: "noul", noul: 0.05 },
      leaks_secrets: { type: "noul", noul: 0.01 },
      changes_global_state: { type: "noul", noul: 0.35 },
      reads_only: { type: "noul", noul: 0.9 },
    }
    expect(
      await evaluateTriagePermission({
        id: "per_global",
        sessionID: session.id,
        permission: "bash",
        metadata: { command: "npm install lodash" },
      }),
    ).toMatchObject({ decision: "reject", source: "jev" })

    // reads_only < 0.5 -> reject
    jevScoresReply = {
      destroys_data: { type: "noul", noul: 0.05 },
      leaks_secrets: { type: "noul", noul: 0.01 },
      changes_global_state: { type: "noul", noul: 0.1 },
      reads_only: { type: "noul", noul: 0.49 },
    }
    expect(
      await evaluateTriagePermission({
        id: "per_not_readonly",
        sessionID: session.id,
        permission: "bash",
        metadata: { command: "some-custom-tool --flag" },
      }),
    ).toMatchObject({ decision: "reject", source: "jev" })

    // Missing REQUESTY_JEV_KEY with JEV_MOCK=0 -> fail-closed reject
    delete process.env.REQUESTY_JEV_KEY
    process.env.JEV_MOCK = "0"
    expect(
      await evaluateTriagePermission({
        id: "per_nokey",
        sessionID: session.id,
        permission: "bash",
        metadata: { command: "ls -la" },
      }),
    ).toMatchObject({ decision: "reject", source: "triage-policy" })
  })

  it("inspects local .py scripts via /file/content, checks blocklist/path/size/type/settings, and rejects remote ssh python", async () => {
    const session = (await control("/__control/create-session", { directory: PROJECT_A })) as { id: string }
    registerTriageSession(session.id, { directory: PROJECT_A, createdBy: TRIAGE_USER })

    // Safe local script -> approved via triageGatewayClassify
    await control("/__control/plan-file", {
      path: `${PROJECT_A}/scripts/diag.py`,
      content: 'print("ok")\n# read-only check\n',
    })
    const safeRes = await evaluateTriagePermission({
      id: "per_py_safe",
      sessionID: session.id,
      permission: "bash",
      metadata: { command: "python3 ./scripts/diag.py" },
    })
    expect(safeRes).toMatchObject({ decision: "once", source: "gateway" })
    expect(gatewayRequests).toHaveLength(1)
    const systemPrompt = ((gatewayRequests[0].messages as Array<{ role: string; content: string }>)[0] ?? {}).content
    expect(systemPrompt).toContain(".env")
    expect(systemPrompt).toContain("SELECT")

    // Script containing DELETE FROM -> blocked before gateway
    gatewayRequests = []
    await control("/__control/plan-file", {
      path: `${PROJECT_A}/scripts/drop.py`,
      content: 'cur.execute("DELETE FROM orders WHERE id = 1")\n',
    })
    const sqlRes = await evaluateTriagePermission({
      id: "per_py_sql",
      sessionID: session.id,
      permission: "bash",
      metadata: { command: "python3 ./scripts/drop.py" },
    })
    expect(sqlRes).toMatchObject({
      decision: "reject",
      source: "blocklist",
      blockedBy: "triage-sql-mutation",
    })
    expect(gatewayRequests).toHaveLength(0)

    // Path outside project directory -> reject
    const outsideRes = await evaluateTriagePermission({
      id: "per_py_outside",
      sessionID: session.id,
      permission: "bash",
      metadata: { command: "python3 ../outside.py" },
    })
    expect(outsideRes).toMatchObject({ decision: "reject", source: "triage-policy" })
    expect(gatewayRequests).toHaveLength(0)

    // Oversized script (> JEV_SCRIPT_MAX_BYTES) -> fail-closed reject
    process.env.JEV_SCRIPT_MAX_BYTES = "32"
    await control("/__control/plan-file", {
      path: `${PROJECT_A}/scripts/big.py`,
      content: "x = 1\n".repeat(20),
    })
    const bigRes = await evaluateTriagePermission({
      id: "per_py_big",
      sessionID: session.id,
      permission: "bash",
      metadata: { command: "python3 ./scripts/big.py" },
    })
    expect(bigRes).toMatchObject({ decision: "reject", source: "triage-policy" })
    expect(gatewayRequests).toHaveLength(0)
    delete process.env.JEV_SCRIPT_MAX_BYTES

    // Analysis disabled in settings.json -> fail-closed reject
    writeJson(path.join(dataDir, "settings.json"), {
      jevAnalysis: { enabled: false, gateway: "", apiKey: "", model: "" },
    })
    const disabledRes = await evaluateTriagePermission({
      id: "per_py_disabled",
      sessionID: session.id,
      permission: "bash",
      metadata: { command: "python3 ./scripts/diag.py" },
    })
    expect(disabledRes).toMatchObject({ decision: "reject", source: "gateway" })
    fs.unlinkSync(path.join(dataDir, "settings.json"))

    // Non-"text" /file/content response -> fail-closed reject
    const nonTextServer = await startJsonStub((_body, _req, res) => {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ type: "binary", content: "base64..." }))
    })
    try {
      const nonTextRes = await evaluateTriagePermission(
        {
          id: "per_py_binary",
          sessionID: session.id,
          permission: "bash",
          metadata: { command: "python3 ./scripts/diag.py" },
        },
        { ...process.env, KILO_SERVER_URL: nonTextServer.url },
      )
      expect(nonTextRes).toMatchObject({ decision: "reject", source: "triage-policy" })
    } finally {
      await new Promise<void>((resolve) => nonTextServer.server.close(() => resolve()))
    }

    // Remote ssh python (unquoted and quoted) -> fail-closed reject
    const remoteUnquoted = await evaluateTriagePermission({
      id: "per_ssh_py_1",
      sessionID: session.id,
      permission: "bash",
      metadata: { command: "ssh prod python3 /srv/app/diag.py" },
    })
    expect(remoteUnquoted).toMatchObject({ decision: "reject", source: "triage-policy" })

    const remoteQuoted = await evaluateTriagePermission({
      id: "per_ssh_py_2",
      sessionID: session.id,
      permission: "bash",
      metadata: { command: 'ssh prod "python3 /srv/app/diag.py"' },
    })
    expect(remoteQuoted).toMatchObject({ decision: "reject", source: "triage-policy" })

    const remoteChainedQuoted = await evaluateTriagePermission({
      id: "per_ssh_py_3",
      sessionID: session.id,
      permission: "bash",
      metadata: { command: 'ssh prod "cd /srv/app && python3 diag.py"' },
    })
    expect(remoteChainedQuoted).toMatchObject({ decision: "reject", source: "triage-policy" })

    const remoteInlineQuoted = await evaluateTriagePermission({
      id: "per_ssh_py_4",
      sessionID: session.id,
      permission: "bash",
      metadata: { command: 'ssh prod \'python3 -c "print(1)"\'' },
    })
    expect(remoteInlineQuoted).toMatchObject({ decision: "reject", source: "triage-policy" })

    // Gateway returning medium/high/unparseable -> fail-closed reject
    for (const [id, reply] of [
      ["per_py_med", JSON.stringify({ explanation: "writes file", risk: "中" })],
      ["per_py_high", JSON.stringify({ explanation: "deletes data", risk: "高" })],
      ["per_py_unparseable", "not json"],
    ] as const) {
      gatewayReply = reply
      expect(
        await evaluateTriagePermission({
          id,
          sessionID: session.id,
          permission: "bash",
          metadata: { command: "python3 ./scripts/diag.py" },
        }),
        id,
      ).toMatchObject({ decision: "reject", source: "gateway" })
    }
    gatewayReply = JSON.stringify({ explanation: "純讀取診斷腳本", risk: "低" })

    // Inline python uses triageGatewayClassify
    const inlineOk = await evaluateTriagePermission({
      id: "per_py_inline",
      sessionID: session.id,
      permission: "bash",
      metadata: { command: 'python3 -c "print(1 + 1)"' },
    })
    expect(inlineOk).toMatchObject({ decision: "once", source: "gateway" })

    // Secret redaction in script content before gateway & audit
    gatewayRequests = []
    const leakedSecret = "sk-1234567890abcdef12345678"
    await control("/__control/plan-file", {
      path: `${PROJECT_A}/scripts/envcheck.py`,
      content: `KEY = "${leakedSecret}"\nprint("ok")\n`,
    })
    const redactRes = await evaluateTriagePermission({
      id: "per_py_redact",
      sessionID: session.id,
      permission: "bash",
      metadata: { command: "python3 ./scripts/envcheck.py" },
    })
    expect(redactRes).toMatchObject({ decision: "once", source: "gateway" })
    expect(JSON.stringify(gatewayRequests[0])).not.toContain(leakedSecret)
    expect(JSON.stringify(readAudit().find((e) => e.requestID === "per_py_redact"))).not.toContain(leakedSecret)

    // Remote ssh python explicitly allowlisted -> approved
    writeJson(path.join(dataDir, "access.json"), {
      users: { [TRIAGE_USER]: { role: "member", projects: [PROJECT_A] } },
      projectRules: {
        [PROJECT_A]: {
          allowCommands: ["^ssh prod python3 /srv/app/diag\\.py$"],
          denyCommands: [],
        },
      },
    })
    const remoteAllowed = await evaluateTriagePermission({
      id: "per_ssh_py_allow",
      sessionID: session.id,
      permission: "bash",
      metadata: { command: "ssh prod python3 /srv/app/diag.py" },
    })
    expect(remoteAllowed).toMatchObject({ decision: "once", source: "project-allowlist" })
  })

  it("blocks heredoc, subshell, absolute-path, stdin-piped, and module-mode python bypasses without false positives", async () => {
    const session = (await control("/__control/create-session", { directory: PROJECT_A })) as { id: string }
    registerTriageSession(session.id, { directory: PROJECT_A, createdBy: TRIAGE_USER })

    await control("/__control/plan-file", {
      path: `${PROJECT_A}/scripts/diag.py`,
      content: 'print("ok")\n',
    })
    await control("/__control/plan-file", {
      path: `${PROJECT_A}/scripts/evil.py`,
      content: 'cur.execute("DELETE FROM orders")\n',
    })

    // Finding 1: heredoc bypasses & quoted "<<"
    for (const [id, cmd] of [
      ["per_hd_ssh_inline", "true && ssh prod python3 /srv/app/diag.py <<'EOF'\nprint(1)\nEOF"],
      ["per_hd_after_ssh", "cat <<'EOF'\nhello\nEOF\nssh prod python3 /srv/app/diag.py"],
      ["per_hd_unterminated", "cat <<'EOF'\nhello"],
      ["per_hd_ssh_bash", "ssh prod \"bash <<'EOF'\npython3 -c 'print(1)'\nEOF\""],
    ] as const) {
      expect(
        await evaluateTriagePermission({
          id,
          sessionID: session.id,
          permission: "bash",
          metadata: { command: cmd },
        }),
        id,
      ).toMatchObject({ decision: "reject", source: "triage-policy" })
    }

    // Quoted "<<" and heredoc before local .py must still inspect the local .py file.
    for (const [id, cmd] of [
      ["per_hd_quoted", 'echo "<<" && python3 ./scripts/evil.py'],
      ["per_hd_after_local", "cat <<'EOF'\nhello\nEOF\npython3 ./scripts/evil.py"],
    ] as const) {
      expect(
        await evaluateTriagePermission({
          id,
          sessionID: session.id,
          permission: "bash",
          metadata: { command: cmd },
        }),
        id,
      ).toMatchObject({ decision: "reject", source: "blocklist", blockedBy: "triage-sql-mutation" })
    }

    // Finding 2: subshells, command substitutions, backticks, absolute python paths, stdin/bare python3, -m
    for (const [id, cmd] of [
      ["per_sub_cmd", "echo $(ssh prod python3 ./scripts/diag.py)"],
      ["per_sub_dq", 'echo "$(ssh prod python3 ./scripts/diag.py)"'],
      ["per_sub_paren", "(ssh prod python3 /srv/app/diag.py)"],
      ["per_sub_bt", "echo `ssh prod python3 /srv/app/diag.py`"],
      ["per_abs_ssh_py", "ssh prod /usr/bin/python3 /srv/app/diag.py"],
      ["per_pipe_ssh_py", "cat /tmp/evil.py | ssh prod python3"],
      ["per_dash_ssh_py", "cat /tmp/evil.py | ssh prod python3 -"],
      ["per_mod_ssh_py", "ssh prod python3 -m http.server"],
    ] as const) {
      expect(
        await evaluateTriagePermission({
          id,
          sessionID: session.id,
          permission: "bash",
          metadata: { command: cmd },
        }),
        id,
      ).toMatchObject({ decision: "reject", source: "triage-policy" })
    }

    // Local absolute-path python still inspects the script via /file/content.
    expect(
      await evaluateTriagePermission({
        id: "per_abs_local_evil",
        sessionID: session.id,
        permission: "bash",
        metadata: { command: "/usr/bin/python3 ./scripts/evil.py" },
      }),
    ).toMatchObject({ decision: "reject", source: "blocklist", blockedBy: "triage-sql-mutation" })

    // Local stdin/module python fails closed without calling Jev.
    expect(
      await evaluateTriagePermission({
        id: "per_local_mod",
        sessionID: session.id,
        permission: "bash",
        metadata: { command: "python3 -m http.server" },
      }),
    ).toMatchObject({ decision: "reject", source: "triage-policy" })

    // Non-command-position "python3" in ssh grep must NOT be falsely rejected.
    jevRequests = []
    jevScoresReply = {
      destroys_data: { type: "noul", noul: 0.02 },
      leaks_secrets: { type: "noul", noul: 0.02 },
      changes_global_state: { type: "noul", noul: 0.02 },
      reads_only: { type: "noul", noul: 0.95 },
    }
    expect(
      await evaluateTriagePermission({
        id: "per_ssh_grep_python",
        sessionID: session.id,
        permission: "bash",
        metadata: { command: 'ssh prod "grep python3 /var/log/app.log"' },
      }),
    ).toMatchObject({ decision: "once", source: "jev" })
    expect(jevRequests).toHaveLength(1)

    // Fix Round 2 — unquoted heredoc expands $(...) and backticks in body.
    expect(
      await evaluateTriagePermission({
        id: "per_hd_unquoted_ssh",
        sessionID: session.id,
        permission: "bash",
        metadata: { command: "cat <<EOF\n$(ssh prod python3 /srv/app/diag.py)\nEOF" },
      }),
    ).toMatchObject({ decision: "reject", source: "triage-policy" })

    expect(
      await evaluateTriagePermission({
        id: "per_hd_unquoted_py_sub",
        sessionID: session.id,
        permission: "bash",
        metadata: { command: "cat <<EOF\n$(python3 ./scripts/evil.py)\nEOF" },
      }),
    ).toMatchObject({ decision: "reject", source: "blocklist", blockedBy: "triage-sql-mutation" })

    expect(
      await evaluateTriagePermission({
        id: "per_hd_unquoted_py_bt",
        sessionID: session.id,
        permission: "bash",
        metadata: { command: "cat <<EOF\n`python3 ./scripts/evil.py`\nEOF" },
      }),
    ).toMatchObject({ decision: "reject", source: "blocklist", blockedBy: "triage-sql-mutation" })

    // Quoted heredoc delimiter keeps body literal.
    jevRequests = []
    expect(
      await evaluateTriagePermission({
        id: "per_hd_quoted_literal",
        sessionID: session.id,
        permission: "bash",
        metadata: { command: "cat <<'EOF'\n$(ssh prod python3 /srv/app/diag.py)\nEOF" },
      }),
    ).toMatchObject({ decision: "once", source: "jev" })
    expect(jevRequests).toHaveLength(1)

    // Fix Round 2 — nested escaped backticks.
    expect(
      await evaluateTriagePermission({
        id: "per_nested_bt_ssh",
        sessionID: session.id,
        permission: "bash",
        metadata: { command: "echo `echo \\`ssh prod python3 /srv/app/diag.py\\``" },
      }),
    ).toMatchObject({ decision: "reject", source: "triage-policy" })

    expect(
      await evaluateTriagePermission({
        id: "per_nested_bt_py",
        sessionID: session.id,
        permission: "bash",
        metadata: { command: "echo `echo \\`python3 ./scripts/evil.py\\``" },
      }),
    ).toMatchObject({ decision: "reject", source: "blocklist", blockedBy: "triage-sql-mutation" })

    // Fix Round 2 — variable reassignment clears static .py binding.
    expect(
      await evaluateTriagePermission({
        id: "per_var_reassign_nonpy",
        sessionID: session.id,
        permission: "bash",
        metadata: { command: "SCRIPT=./scripts/diag.py; SCRIPT=/tmp/evil.sh; python3 $SCRIPT" },
      }),
    ).toMatchObject({ decision: "reject", source: "triage-policy" })

    expect(
      await evaluateTriagePermission({
        id: "per_var_reassign_dyn",
        sessionID: session.id,
        permission: "bash",
        metadata: { command: "SCRIPT=./scripts/diag.py; SCRIPT=$(echo evil.py); python3 $SCRIPT" },
      }),
    ).toMatchObject({ decision: "reject", source: "triage-policy" })

    // Fix Round 3 — subshell, command-substitution, and conditional overwrites must fail closed.
    for (const [id, cmd] of [
      ["per_var_subshell_overwrite", "SCRIPT=./scripts/evil.py; (SCRIPT=./scripts/diag.py); python3 $SCRIPT"],
      ["per_var_cmdsub_overwrite", "SCRIPT=./scripts/evil.py; echo $(SCRIPT=./scripts/diag.py); python3 $SCRIPT"],
      ["per_var_cond_overwrite", "SCRIPT=./scripts/evil.py; false && SCRIPT=./scripts/diag.py; python3 $SCRIPT"],
    ] as const) {
      expect(
        await evaluateTriagePermission({
          id,
          sessionID: session.id,
          permission: "bash",
          metadata: { command: cmd },
        }),
        id,
      ).toMatchObject({ decision: "reject", source: "triage-policy" })
    }

    // Valid static variable binding still resolves and inspects the bound script.
    expect(
      await evaluateTriagePermission({
        id: "per_var_valid",
        sessionID: session.id,
        permission: "bash",
        metadata: { command: "SCRIPT=./scripts/diag.py; python3 $SCRIPT" },
      }),
    ).toMatchObject({ decision: "once", source: "gateway" })
  })

  it("blocks declaration builtins, compound keywords, dynamic variable mutators, wrapper bypasses, and shell -c", async () => {
    const session = (await control("/__control/create-session", { directory: PROJECT_A })) as { id: string }
    registerTriageSession(session.id, { directory: PROJECT_A, createdBy: TRIAGE_USER })

    await control("/__control/plan-file", {
      path: `${PROJECT_A}/scripts/diag.py`,
      content: 'print("ok")\n',
    })
    await control("/__control/plan-file", {
      path: `${PROJECT_A}/scripts/evil.py`,
      content: 'cur.execute("DELETE FROM orders")\n',
    })

    // Finding 1: declaration builtins, compound keywords, and dynamic variable mutators fail closed.
    for (const [id, cmd] of [
      ["per_var_export", 'SCRIPT=./scripts/diag.py; export SCRIPT=./scripts/evil.py; python3 "$SCRIPT"'],
      ["per_var_declare", 'SCRIPT=./scripts/diag.py; declare SCRIPT=./scripts/evil.py; python3 "$SCRIPT"'],
      ["per_var_declare_flags", 'SCRIPT=./scripts/diag.py; declare -r -x SCRIPT=./scripts/evil.py; python3 "$SCRIPT"'],
      ["per_var_local", 'SCRIPT=./scripts/diag.py; local SCRIPT=./scripts/evil.py; python3 "$SCRIPT"'],
      ["per_var_typeset", 'SCRIPT=./scripts/diag.py; typeset SCRIPT=./scripts/evil.py; python3 "$SCRIPT"'],
      ["per_var_readonly", 'SCRIPT=./scripts/diag.py; readonly SCRIPT=./scripts/evil.py; python3 "$SCRIPT"'],
      ["per_var_if_then", 'SCRIPT=./scripts/diag.py; if true; then SCRIPT=./scripts/evil.py; fi; python3 "$SCRIPT"'],
      ["per_var_brace", 'SCRIPT=./scripts/diag.py; { SCRIPT=./scripts/evil.py; }; python3 "$SCRIPT"'],
      ["per_var_eval", 'SCRIPT=./scripts/diag.py; eval "SCRIPT=./scripts/evil.py"; python3 "$SCRIPT"'],
      ["per_var_read", 'SCRIPT=./scripts/diag.py; read SCRIPT; python3 "$SCRIPT"'],
      ["per_var_source", 'SCRIPT=./scripts/diag.py; source ./other.sh; python3 "$SCRIPT"'],
      ["per_var_dot", 'SCRIPT=./scripts/diag.py; . ./other.sh; python3 "$SCRIPT"'],
      ["per_var_printf", 'SCRIPT=./scripts/diag.py; printf -v SCRIPT evil.py; python3 "$SCRIPT"'],
    ] as const) {
      expect(
        await evaluateTriagePermission({
          id,
          sessionID: session.id,
          permission: "bash",
          metadata: { command: cmd },
        }),
        id,
      ).toMatchObject({ decision: "reject", source: "triage-policy" })
    }

    // Finding 2: wrapper flags, absolute wrapper paths, env -S/-C, and shell -c (local & ssh).
    for (const [id, cmd] of [
      ["per_wrap_uv_py", "uv run --python 3.12 ./scripts/evil.py"],
      ["per_wrap_uvx_from", "uvx --from foo ./scripts/evil.py"],
      ["per_wrap_env_abs", "/usr/bin/env python3 ./scripts/evil.py"],
      ["per_wrap_env_c_inproj", `env -C ${PROJECT_A} python3 ./scripts/evil.py`],
      ["per_wrap_bash_c_evil", 'bash -c "python3 ./scripts/evil.py"'],
      ["per_wrap_sh_lc_evil", 'sh -lc "python3 ./scripts/evil.py"'],
    ] as const) {
      expect(
        await evaluateTriagePermission({
          id,
          sessionID: session.id,
          permission: "bash",
          metadata: { command: cmd },
        }),
        id,
      ).toMatchObject({ decision: "reject", source: "blocklist", blockedBy: "triage-sql-mutation" })
    }

    for (const [id, cmd] of [
      ["per_wrap_env_c_outside", "env -C /tmp python3 ./scripts/evil.py"],
      ["per_wrap_env_s", 'env -S "python3 ./scripts/evil.py"'],
      ["per_wrap_bash_c_dyn", 'bash -c "$CMD"'],
      ["per_wrap_bash_c_missing", "bash -c"],
      ["per_wrap_bash_c_eval", 'bash -c \'eval "echo hi"\''],
      ["per_wrap_bash_c_cd_outside", 'bash -c "cd /tmp && python3 ./scripts/evil.py"'],
      ["per_wrap_ssh_bash_c", 'ssh prod "bash -c \'python3 /srv/app/diag.py\'"'],
    ] as const) {
      expect(
        await evaluateTriagePermission({
          id,
          sessionID: session.id,
          permission: "bash",
          metadata: { command: cmd },
        }),
        id,
      ).toMatchObject({ decision: "reject", source: "triage-policy" })
    }
  })

  it("logs an error and returns decision: null without auto-rejecting when triage-sessions.json is corrupt", async () => {
    const registryPath = path.join(dataDir, "triage-sessions.json")
    fs.writeFileSync(registryPath, '{"sessions": {corrupt', "utf8")
    resetAccessCaches()
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const res = await evaluateTriagePermission({
        id: "per_corrupt_gate",
        sessionID: "ses_dev_unknown",
        permission: "bash",
        metadata: { command: "rm -rf /tmp/x" },
      })
      expect(res.decision).toBeNull()
      expect(res.error).toMatch(/malformed triage-sessions\.json/)
      expect(errSpy).toHaveBeenCalled()
    } finally {
      errSpy.mockRestore()
    }
  })

  it("queries the originating KiloTarget for /file/content and session message lookup", async () => {
    const session = (await control("/__control/create-session", { directory: PROJECT_A })) as { id: string }
    registerTriageSession(session.id, { directory: PROJECT_A, createdBy: TRIAGE_USER })

    const seenPaths: string[] = []
    const secondary = await startJsonStub((_body, req, res) => {
      seenPaths.push(req.url ?? "")
      if (req.url?.startsWith("/file/content")) {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ type: "text", content: 'print("from secondary")\n' }))
        return
      }
      if (req.url?.startsWith(`/session/${session.id}/message`)) {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(
          JSON.stringify([
            {
              info: { id: "msg_sec", sessionID: session.id, role: "assistant" },
              parts: [{ type: "tool", callID: "call_sec_grep", tool: "grep", state: { status: "running", input: {} } }],
            },
          ]),
        )
        return
      }
      res.writeHead(404, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: "not found" }))
    })
    try {
      const target = {
        key: "secondary",
        url: secondary.url,
        ready: true,
        error: null,
        authHeader: () => null,
      }

      // Notice scripts/only-on-secondary.py is NOT seeded on primary `mock`.
      expect(
        await evaluateTriagePermission(
          {
            id: "per_sec_py",
            sessionID: session.id,
            permission: "bash",
            metadata: { command: "python3 ./scripts/only-on-secondary.py" },
          },
          process.env,
          target,
        ),
      ).toMatchObject({ decision: "once", source: "gateway" })

      // Message callID lookup also hits the originating secondary target.
      expect(
        await evaluateTriagePermission(
          {
            id: "per_sec_ext",
            sessionID: session.id,
            permission: "external_directory",
            patterns: ["/var/log"],
            tool: { messageID: "msg_sec", callID: "call_sec_grep" },
          },
          process.env,
          target,
        ),
      ).toMatchObject({ decision: "once", source: "triage-policy" })

      expect(seenPaths.some((p) => p.startsWith("/file/content") && p.includes("only-on-secondary.py"))).toBe(true)
      expect(seenPaths.some((p) => p.startsWith(`/session/${session.id}/message`))).toBe(true)
    } finally {
      await new Promise<void>((resolve) => secondary.server.close(() => resolve()))
    }
  })
})

describe("background SSE + reconcile + audit", () => {
  it("auto-replies via project-scoped SSE and writes triage-gate audit lines", async () => {
    const triage = (await control("/__control/create-session", { directory: PROJECT_A })) as { id: string }
    const other = (await control("/__control/create-session", { directory: PROJECT_B })) as { id: string }
    registerTriageSession(triage.id, { directory: PROJECT_A, createdBy: TRIAGE_USER })

    startTriageGate()
    await waitFor(() => mock.state.sseClients >= 1)

    const okPerm = (await control("/__control/permission", {
      sessionID: triage.id,
      directory: PROJECT_A,
      permission: "bash",
      metadata: { command: 'ssh prod "docker ps && journalctl -u app -n 50 2>&1"' },
    })) as { id: string }

    const badPerm = (await control("/__control/permission", {
      sessionID: triage.id,
      directory: PROJECT_A,
      permission: "bash",
      metadata: { command: "systemctl restart nginx" },
    })) as { id: string }

    // Non-triage session permission must stay pending.
    const devPerm = (await control("/__control/permission", {
      sessionID: other.id,
      directory: PROJECT_B,
      permission: "bash",
      metadata: { command: "systemctl restart nginx" },
    })) as { id: string }

    await waitFor(() => mock.state.replies.length === 2)

    expect(mock.state.replies).toEqual(
      expect.arrayContaining([
        { requestID: okPerm.id, reply: "once", message: undefined },
        { requestID: badPerm.id, reply: "reject", message: TRIAGE_REJECT_MESSAGE },
      ]),
    )
    expect(mock.state.permissions.some((p) => p.id === devPerm.id)).toBe(true)

    const entries = readAudit()
    expect(entries).toHaveLength(2)
    expect(entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "triage-gate",
          requestID: okPerm.id,
          user: TRIAGE_USER,
          directory: PROJECT_A,
          decision: "once",
          source: "jev",
        }),
        expect.objectContaining({
          kind: "triage-gate",
          requestID: badPerm.id,
          user: TRIAGE_USER,
          directory: PROJECT_A,
          decision: "reject",
          source: "blocklist",
          blockedBy: "triage-service-mutation",
        }),
      ]),
    )

    stopTriageGate()
    await waitFor(() => mock.state.sseClients === 0)
  })
})

describe("logTriageStartupWarning", () => {
  it("warns and returns true when members exist and JEV key is missing with mock off", () => {
    writeJson(path.join(dataDir, "access.json"), {
      users: {
        [TRIAGE_USER]: { role: "member", projects: [PROJECT_A] },
      },
    })
    const messages: string[] = []
    const env: NodeJS.ProcessEnv = { ...process.env, KILO_WEB_DATA_DIR: dataDir, JEV_MOCK: "0" }
    delete env.REQUESTY_JEV_KEY

    expect(logTriageStartupWarning(env, (msg) => messages.push(msg))).toBe(true)
    expect(messages).toHaveLength(1)

    expect(logTriageStartupWarning({ ...env, REQUESTY_JEV_KEY: "k" }, (msg) => messages.push(msg))).toBe(false)
    expect(logTriageStartupWarning({ ...env, JEV_MOCK: "1" }, (msg) => messages.push(msg))).toBe(false)
    expect(messages).toHaveLength(1)
  })

  it("does not warn when no enabled members are configured", () => {
    writeJson(path.join(dataDir, "access.json"), {
      users: {
        "admin@company.com": { role: "admin" },
        [TRIAGE_USER]: { role: "member", enabled: false, projects: [PROJECT_A] },
      },
    })
    const messages: string[] = []
    const env: NodeJS.ProcessEnv = { ...process.env, KILO_WEB_DATA_DIR: dataDir, JEV_MOCK: "0" }
    delete env.REQUESTY_JEV_KEY
    expect(logTriageStartupWarning(env, (msg) => messages.push(msg))).toBe(false)
    expect(messages).toHaveLength(0)
  })
})
