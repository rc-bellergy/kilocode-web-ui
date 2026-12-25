import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import type { AddressInfo } from "node:net"
import { startMockKilo, type MockKilo } from "./mock-kilo-server.js"

// The proxy reads the `kilo` singleton, whose mode is decided at module load
// from KILO_SERVER_URL — so the mock must be up before importing app code.
const mock: MockKilo = await startMockKilo()
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "kilo-proxy-test-"))
process.env.KILO_SERVER_URL = mock.kiloUrl
process.env.KILO_WEB_PASSWORD = "proxy-test"
process.env.KILO_WEB_DATA_DIR = dataDir
process.env.CF_ACCESS_TEAM_DOMAIN = mock.controlUrl
process.env.CF_ACCESS_AUD = "mock-cf-aud"

const PROJECT_A = "/tmp/kilo-e2e/project-a"
const PROJECT_B = "/tmp/kilo-e2e/project-b"
const ALICE = "cs-alice@company.com"
const BOB = "cs-bob@company.com"

function writeAccessConfig(aliceProjects: string[], aliceEnabled = true) {
  fs.writeFileSync(
    path.join(dataDir, "access.json"),
    JSON.stringify({
      users: {
        [ALICE]: { role: "member", enabled: aliceEnabled, projects: aliceProjects, agents: ["triage"] },
        [BOB]: { role: "member", projects: [PROJECT_A], agents: ["triage"] },
      },
    }),
  )
}

writeAccessConfig([PROJECT_A])

const { createApp } = await import("../src/app.js")
const { kilo } = await import("../src/kilo.js")
const { clearJwksCache } = await import("../src/cfAccess.js")
const { resetAccessCaches } = await import("../src/access.js")
const { clearProxyCaches } = await import("../src/proxy.js")

let server: http.Server
let base: string
let cookie: string

beforeAll(async () => {
  server = http.createServer(createApp())
  base = await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`))
  })
  const login = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "proxy-test" }),
  })
  cookie = login.headers.get("set-cookie")!.split(";")[0]
})

afterAll(async () => {
  kilo.stop()
  clearJwksCache()
  resetAccessCaches()
  await new Promise<void>((r) => server.close(() => r()))
  await mock.close()
  fs.rmSync(dataDir, { recursive: true, force: true })
})

describe("proxy", () => {
  it("returns 503 when kilo is not ready", async () => {
    const res = await fetch(`${base}/api/kilo/project`, { headers: { cookie } })
    expect(res.status).toBe(503)
    expect(((await res.json()) as { error: string }).error).toContain("not ready")
  })

  it("proxies REST after kilo becomes ready, filtering hop-by-hop/set-cookie headers", async () => {
    await kilo.init()
    await waitForReady()
    const res = await fetch(`${base}/api/kilo/project`, { headers: { cookie } })
    expect(res.status).toBe(200)
    const projects = (await res.json()) as { worktree: string }[]
    expect(projects.length).toBeGreaterThan(0)
    expect(res.headers.get("x-mock-header")).toBe("yes")
    expect(res.headers.get("set-cookie")).toBeNull()
  })

  it("forwards the request body (create session) and query params", async () => {
    const dir = encodeURIComponent("/tmp/kilo-e2e/project-a")
    const res = await fetch(`${base}/api/kilo/session?directory=${dir}`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: "{}",
    })
    expect(res.status).toBe(200)
    const session = (await res.json()) as { id: string; directory: string }
    expect(session.id).toMatch(/^ses_/)
    expect(session.directory).toBe("/tmp/kilo-e2e/project-a")
  })

  it("requires auth on the proxy path", async () => {
    const res = await fetch(`${base}/api/kilo/project`)
    expect(res.status).toBe(401)
  })

  it("pipes SSE events through and propagates client abort", async () => {
    const ac = new AbortController()
    const res = await fetch(`${base}/api/kilo/event`, {
      headers: { cookie, accept: "text/event-stream" },
      signal: ac.signal,
    })
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("text/event-stream")

    const reader = res.body!.getReader()
    const connected = await readUntil(reader, "server.connected")
    expect(connected).toBe(true)

    // Upstream should now have exactly this one SSE client.
    expect(mock.state.sseClients).toBe(1)

    // Emit an event from the mock; it must arrive through the proxy.
    mock.emit("session.status", { sessionID: "ses_proxytest", status: { type: "busy" } }, null)
    let buf = ""
    let sawBusy = false
    for (let i = 0; i < 20 && !sawBusy; i++) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<undefined>((r) => setTimeout(() => r(undefined), 500)),
      ])
      if (!chunk?.value) break
      buf += new TextDecoder().decode(chunk.value)
      if (buf.includes("ses_proxytest")) sawBusy = true
    }
    expect(sawBusy).toBe(true)

    // Abort the client; the upstream client count must drop.
    ac.abort()
    await waitFor(() => mock.state.sseClients === 0)
  }, 20_000)

  it("does not forward Last-Event-ID upstream (per-target id spaces, gap-fill covers reconnects)", async () => {
    const ac = new AbortController()
    const res = await fetch(`${base}/api/kilo/event`, {
      headers: { cookie, accept: "text/event-stream", "Last-Event-ID": "evt_forwarded_123" },
      signal: ac.signal,
    })
    expect(res.status).toBe(200)
    await readUntil(res.body!.getReader(), "server.connected")
    ac.abort()
    expect(mock.state.lastEventIDs.at(-1)).toBeUndefined()
  })
})

describe("member RBAC, triage lock, file boundary, and SSE filtering", () => {
  let aliceHeaders: Record<string, string>
  let bobHeaders: Record<string, string>
  let sesAlice = ""
  let sesBob = ""
  let sesDev = ""
  let sesOther = ""

  async function control(route: string, body: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const res = await fetch(`${mock.controlUrl}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
    return (await res.json()) as Record<string, unknown>
  }

  async function signCfJwt(email: string): Promise<string> {
    const data = await control("/__control/sign-cf-jwt", { email })
    return String(data.token)
  }

  beforeAll(async () => {
    const [aliceToken, bobToken] = await Promise.all([signCfJwt(ALICE), signCfJwt(BOB)])
    aliceHeaders = { "cf-access-jwt-assertion": aliceToken, "cf-connecting-ip": "203.0.113.10" }
    bobHeaders = { "cf-access-jwt-assertion": bobToken, "cf-connecting-ip": "203.0.113.11" }

    sesDev = String((await control("/__control/create-session", { directory: PROJECT_A })).id)
    sesOther = String((await control("/__control/create-session", { directory: PROJECT_B })).id)
    await control("/__control/plan-file", { path: `${PROJECT_A}/.kilo/plans/p.md`, content: "# Plan A" })
    await control("/__control/plan-file", { path: `${PROJECT_B}/secret.md`, content: "TOP SECRET" })
  })

  it("isolates projects, experimental sessions, session listing, agent, provider, and statuses", async () => {
    const projRes = await fetch(`${base}/api/kilo/project`, { headers: aliceHeaders })
    expect(projRes.status).toBe(200)
    const projects = (await projRes.json()) as { worktree: string }[]
    expect(projects.map((p) => p.worktree)).toEqual([PROJECT_A])

    const expRes = await fetch(`${base}/api/kilo/experimental/session`, { headers: aliceHeaders })
    expect(expRes.status).toBe(200)
    const expSessions = (await expRes.json()) as { id: string; directory: string; access: { triage: boolean; canOperate: boolean } }[]
    expect(expSessions.some((s) => s.id === sesDev)).toBe(true)
    expect(expSessions.some((s) => s.id === sesOther)).toBe(false)
    expect(expSessions.find((s) => s.id === sesDev)?.access).toEqual({
      triage: false,
      createdBy: null,
      canOperate: false,
    })

    const noDirRes = await fetch(`${base}/api/kilo/session`, { headers: aliceHeaders })
    expect(noDirRes.status).toBe(403)

    const projBRes = await fetch(`${base}/api/kilo/session?directory=${encodeURIComponent(PROJECT_B)}`, {
      headers: aliceHeaders,
    })
    expect(projBRes.status).toBe(403)

    const agentsRes = await fetch(`${base}/api/kilo/agent`, { headers: aliceHeaders })
    expect(agentsRes.status).toBe(200)
    const agents = (await agentsRes.json()) as { name: string }[]
    expect(agents.map((a) => a.name)).toEqual(["triage"])

    const agentBRes = await fetch(`${base}/api/kilo/agent?directory=${encodeURIComponent(PROJECT_B)}`, {
      headers: aliceHeaders,
    })
    expect(agentBRes.status).toBe(403)

    const provBRes = await fetch(`${base}/api/kilo/provider?directory=${encodeURIComponent(PROJECT_B)}`, {
      headers: aliceHeaders,
    })
    expect(provBRes.status).toBe(403)

    await control("/__control/status", { sessionID: sesDev, status: { type: "busy" } })
    await control("/__control/status", { sessionID: sesOther, status: { type: "busy" } })
    const statusRes = await fetch(`${base}/api/kilo/session/status`, { headers: aliceHeaders })
    expect(statusRes.status).toBe(200)
    const statuses = (await statusRes.json()) as Record<string, { type: string }>
    expect(statuses[sesDev]?.type).toBe("busy")
    expect(statuses[sesOther]).toBeUndefined()
  })

  it("supports view-all and operate-own within allowed projects and persists triage sessions", async () => {
    const createAlice = await fetch(`${base}/api/kilo/session?directory=${encodeURIComponent(PROJECT_A)}`, {
      method: "POST",
      headers: { ...aliceHeaders, "content-type": "application/json" },
      body: "{}",
    })
    expect(createAlice.status).toBe(200)
    const aliceSession = (await createAlice.json()) as {
      id: string
      access: { triage: boolean; createdBy: string | null; canOperate: boolean }
    }
    sesAlice = aliceSession.id
    expect(aliceSession.access).toEqual({ triage: true, createdBy: ALICE, canOperate: true })

    const triageStore = JSON.parse(fs.readFileSync(path.join(dataDir, "triage-sessions.json"), "utf8")) as {
      sessions: Record<string, { directory: string; createdBy: string; createdAt: number }>
    }
    expect(triageStore.sessions[sesAlice]?.directory).toBe(PROJECT_A)
    expect(triageStore.sessions[sesAlice]?.createdBy).toBe(ALICE)

    const createBob = await fetch(`${base}/api/kilo/session?directory=${encodeURIComponent(PROJECT_A)}`, {
      method: "POST",
      headers: { ...bobHeaders, "content-type": "application/json" },
      body: "{}",
    })
    expect(createBob.status).toBe(200)
    sesBob = ((await createBob.json()) as { id: string }).id

    const listRes = await fetch(`${base}/api/kilo/session?directory=${encodeURIComponent(PROJECT_A)}`, {
      headers: aliceHeaders,
    })
    expect(listRes.status).toBe(200)
    const list = (await listRes.json()) as {
      id: string
      access: { triage: boolean; createdBy: string | null; canOperate: boolean }
    }[]
    expect(list.find((s) => s.id === sesAlice)?.access).toEqual({ triage: true, createdBy: ALICE, canOperate: true })
    expect(list.find((s) => s.id === sesBob)?.access).toEqual({ triage: true, createdBy: BOB, canOperate: false })
    expect(list.find((s) => s.id === sesDev)?.access).toEqual({ triage: false, createdBy: null, canOperate: false })

    // Alice can read dev and bob sessions and messages in project-a.
    expect((await fetch(`${base}/api/kilo/session/${sesDev}`, { headers: aliceHeaders })).status).toBe(200)
    expect((await fetch(`${base}/api/kilo/session/${sesDev}/message`, { headers: aliceHeaders })).status).toBe(200)
    expect((await fetch(`${base}/api/kilo/session/${sesBob}/message`, { headers: aliceHeaders })).status).toBe(200)

    // Alice cannot operate dev or bob sessions.
    for (const targetId of [sesDev, sesBob]) {
      expect(
        (
          await fetch(`${base}/api/kilo/session/${targetId}/prompt_async`, {
            method: "POST",
            headers: { ...aliceHeaders, "content-type": "application/json" },
            body: JSON.stringify({ parts: [{ type: "text", text: "nope" }] }),
          })
        ).status,
      ).toBe(403)
      expect(
        (await fetch(`${base}/api/kilo/session/${targetId}/abort`, { method: "POST", headers: aliceHeaders })).status,
      ).toBe(403)
      expect((await fetch(`${base}/api/kilo/session/${targetId}`, { method: "DELETE", headers: aliceHeaders })).status).toBe(
        403,
      )
    }

    // Alice can abort and delete her own triage session (create a disposable one for delete check).
    expect((await fetch(`${base}/api/kilo/session/${sesAlice}/abort`, { method: "POST", headers: aliceHeaders })).status).toBe(
      200,
    )
    const tempCreate = await fetch(`${base}/api/kilo/session?directory=${encodeURIComponent(PROJECT_A)}`, {
      method: "POST",
      headers: { ...aliceHeaders, "content-type": "application/json" },
      body: "{}",
    })
    const tempId = ((await tempCreate.json()) as { id: string }).id
    expect((await fetch(`${base}/api/kilo/session/${tempId}`, { method: "DELETE", headers: aliceHeaders })).status).toBe(200)
    const afterDeleteStore = JSON.parse(fs.readFileSync(path.join(dataDir, "triage-sessions.json"), "utf8")) as {
      sessions: Record<string, unknown>
    }
    expect(afterDeleteStore.sessions[tempId]).toBeUndefined()
  })

  it("blocks forged ?directory= by resolving the real session directory", async () => {
    const dirA = encodeURIComponent(PROJECT_A)
    expect(
      (await fetch(`${base}/api/kilo/session/${sesOther}/message?directory=${dirA}`, { headers: aliceHeaders })).status,
    ).toBe(403)
    expect((await fetch(`${base}/api/kilo/session/${sesOther}?directory=${dirA}`, { headers: aliceHeaders })).status).toBe(
      403,
    )
  })

  it("forces triage agent and strips model for members, and enforces permanent triage lock for admins", async () => {
    const beforePrompts = mock.state.prompts.length
    const alicePrompt = await fetch(`${base}/api/kilo/session/${sesAlice}/prompt_async`, {
      method: "POST",
      headers: { ...aliceHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        agent: "code",
        model: { providerID: "x", modelID: "y" },
        parts: [{ type: "text", text: "hello from alice" }],
      }),
    })
    expect(alicePrompt.status).toBe(204)
    const recAlice = mock.state.prompts[beforePrompts]
    expect(recAlice?.sessionID).toBe(sesAlice)
    expect(recAlice?.body.agent).toBe("triage")
    expect(recAlice?.body.model).toBeUndefined()
    expect(recAlice?.body.parts).toEqual([{ type: "text", text: "hello from alice" }])

    const adminTriagePrompt = await fetch(`${base}/api/kilo/session/${sesAlice}/prompt_async`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        agent: "code",
        parts: [{ type: "text", text: "hello from admin on triage" }],
      }),
    })
    expect(adminTriagePrompt.status).toBe(204)
    expect(mock.state.prompts[beforePrompts + 1]?.body.agent).toBe("triage")

    const adminDevPrompt = await fetch(`${base}/api/kilo/session/${sesDev}/prompt_async`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        agent: "code",
        parts: [{ type: "text", text: "hello from admin on dev" }],
      }),
    })
    expect(adminDevPrompt.status).toBe(204)
    expect(mock.state.prompts[beforePrompts + 2]?.body.agent).toBe("code")
  })

  it("enforces file content project boundaries and preserves relative paths", async () => {
    const dirA = encodeURIComponent(PROJECT_A)
    const realFetch = globalThis.fetch
    let capturedFileUrl: string | null = null
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (urlStr.startsWith(`${mock.kiloUrl}/file/content`)) capturedFileUrl = urlStr
      return realFetch(input, init)
    }) as typeof fetch
    try {
      const okRes = await fetch(
        `${base}/api/kilo/file/content?directory=${dirA}&path=${encodeURIComponent(".kilo/plans/p.md")}`,
        { headers: aliceHeaders },
      )
      expect(okRes.status).toBe(200)
      expect(((await okRes.json()) as { content: string }).content).toBe("# Plan A")
      expect(capturedFileUrl).not.toBeNull()
      const forwarded = new URL(capturedFileUrl!)
      expect(forwarded.searchParams.get("directory")).toBe(PROJECT_A)
      expect(forwarded.searchParams.get("path")).toBe(".kilo/plans/p.md")
    } finally {
      globalThis.fetch = realFetch
    }

    const traversalRes = await fetch(
      `${base}/api/kilo/file/content?directory=${dirA}&path=${encodeURIComponent("../project-b/secret.md")}`,
      { headers: aliceHeaders },
    )
    expect(traversalRes.status).toBe(403)

    const absRes = await fetch(`${base}/api/kilo/file/content?directory=${dirA}&path=${encodeURIComponent("/etc/passwd")}`, {
      headers: aliceHeaders,
    })
    expect(absRes.status).toBe(403)

    const missingPathRes = await fetch(`${base}/api/kilo/file/content?directory=${dirA}`, { headers: aliceHeaders })
    expect(missingPathRes.status).toBe(403)
  })

  it("filters permissions, scopes questions to owned triage sessions, and denies unlisted routes", async () => {
    const permDev = await control("/__control/permission", { sessionID: sesDev, directory: PROJECT_A })
    const permAlice = await control("/__control/permission", { sessionID: sesAlice, directory: PROJECT_A })

    const memberPerms = await fetch(`${base}/api/kilo/permission`, { headers: aliceHeaders })
    expect(memberPerms.status).toBe(200)
    expect(await memberPerms.json()).toEqual([])

    const adminPerms = await fetch(`${base}/api/kilo/permission`, { headers: { cookie } })
    expect(adminPerms.status).toBe(200)
    const adminPermIds = ((await adminPerms.json()) as { id: string }[]).map((p) => p.id)
    expect(adminPermIds).toContain(permDev.id)
    expect(adminPermIds).not.toContain(permAlice.id)

    expect(
      (
        await fetch(`${base}/api/kilo/permission/${permDev.id}/reply`, {
          method: "POST",
          headers: { ...aliceHeaders, "content-type": "application/json" },
          body: JSON.stringify({ reply: "once" }),
        })
      ).status,
    ).toBe(403)

    const qDev = await control("/__control/question", { sessionID: sesDev, directory: PROJECT_A })
    const qAlice = await control("/__control/question", { sessionID: sesAlice, directory: PROJECT_A })

    const memberQuestions = await fetch(`${base}/api/kilo/question`, { headers: aliceHeaders })
    expect(memberQuestions.status).toBe(200)
    const qIds = ((await memberQuestions.json()) as { id: string }[]).map((q) => q.id)
    expect(qIds).toEqual([qAlice.id])

    expect(
      (
        await fetch(`${base}/api/kilo/question/${qDev.id}/reply`, {
          method: "POST",
          headers: { ...aliceHeaders, "content-type": "application/json" },
          body: JSON.stringify({ answers: [["SQLite"]] }),
        })
      ).status,
    ).toBe(403)
    expect(
      (await fetch(`${base}/api/kilo/question/${qDev.id}/reject`, { method: "POST", headers: aliceHeaders })).status,
    ).toBe(403)
    expect(
      (
        await fetch(`${base}/api/kilo/question/${qAlice.id}/reply?directory=${encodeURIComponent(PROJECT_B)}`, {
          method: "POST",
          headers: { ...aliceHeaders, "content-type": "application/json" },
          body: JSON.stringify({ answers: [["PostgreSQL (Recommended)"]] }),
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await fetch(
          `${base}/api/kilo/question/${qAlice.id}/reject?directory=${encodeURIComponent(PROJECT_A)}&directory=${encodeURIComponent(PROJECT_B)}`,
          { method: "POST", headers: aliceHeaders },
        )
      ).status,
    ).toBe(403)
    expect(
      (
        await fetch(`${base}/api/kilo/question/${qAlice.id}/reply`, {
          method: "POST",
          headers: { ...aliceHeaders, "content-type": "application/json" },
          body: JSON.stringify({ answers: [["PostgreSQL (Recommended)"]] }),
        })
      ).status,
    ).toBe(200)

    expect(
      (
        await fetch(`${base}/api/kilo/session/${sesAlice}`, {
          method: "PATCH",
          headers: { ...aliceHeaders, "content-type": "application/json" },
          body: JSON.stringify({ title: "hack" }),
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await fetch(`${base}/api/kilo/config`, {
          method: "POST",
          headers: { ...aliceHeaders, "content-type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(403)
  })

  it("filters member SSE events and preserves strict sequential frame ordering across async lookups", async () => {
    const badSse = await fetch(`${base}/api/kilo/event?directory=${encodeURIComponent(PROJECT_B)}`, {
      headers: { ...aliceHeaders, accept: "text/event-stream" },
    })
    expect(badSse.status).toBe(403)

    // Create a fresh session in project-a without querying it via proxy so its
    // first SSE frame triggers an async GET /session/:id directory lookup.
    const sesSseDev = String((await control("/__control/create-session", { directory: PROJECT_A })).id)

    const ac = new AbortController()
    const res = await fetch(`${base}/api/kilo/event?directory=${encodeURIComponent(PROJECT_A)}`, {
      headers: { ...aliceHeaders, accept: "text/event-stream" },
      signal: ac.signal,
    })
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    expect(await readUntil(reader, "server.connected")).toBe(true)

    const adminAc = new AbortController()
    const adminRes = await fetch(`${base}/api/kilo/event?directory=${encodeURIComponent(PROJECT_A)}`, {
      headers: { cookie, accept: "text/event-stream" },
      signal: adminAc.signal,
    })
    expect(adminRes.status).toBe(200)
    const adminReader = adminRes.body!.getReader()
    expect(await readUntil(adminReader, "server.connected")).toBe(true)

    // Force delivery to project-a subscriber scope so the proxy itself must filter.
    mock.emit("permission.asked", { id: "per_sse_drop_alice", sessionID: sesAlice, permission: "bash" }, PROJECT_A)
    mock.emit("permission.asked", { id: "per_sse_dev_keep_admin", sessionID: sesSseDev, permission: "bash" }, PROJECT_A)
    mock.emit("message.updated", { sessionID: sesOther, info: { id: "msg_proj_b_secret", sessionID: sesOther } }, PROJECT_A)
    mock.emit("question.asked", { id: "que_sse_dev_drop", sessionID: sesSseDev, questions: [] }, PROJECT_A)
    mock.emit("question.asked", { id: "que_sse_alice_keep", sessionID: sesAlice, questions: [] }, PROJECT_A)
    mock.emit("custom.unknown", { marker: "evt_unknown_drop" }, PROJECT_A)
    mock.emit("message.updated", { sessionID: sesSseDev, info: { id: "msg_seq_1", sessionID: sesSseDev } }, PROJECT_A)
    mock.emit(
      "message.part.delta",
      { sessionID: sesSseDev, messageID: "msg_seq_1", partID: "prt_seq_1", field: "text", delta: "DELTA_SEQ_2" },
      PROJECT_A,
    )
    mock.emit(
      "session.updated",
      { sessionID: sesAlice, info: { id: sesAlice, directory: PROJECT_A } },
      PROJECT_A,
    )
    mock.emit("message.updated", { sessionID: sesAlice, info: { id: "msg_alice_sentinel", sessionID: sesAlice } }, PROJECT_A)

    const memberText = await readUntilText(reader, "msg_alice_sentinel")
    const adminText = await readUntilText(adminReader, "msg_alice_sentinel")
    ac.abort()
    adminAc.abort()

    expect(memberText).not.toContain("per_sse_drop_alice")
    expect(memberText).not.toContain("per_sse_dev_keep_admin")
    expect(memberText).not.toContain("msg_proj_b_secret")
    expect(memberText).not.toContain("que_sse_dev_drop")
    expect(memberText).not.toContain("evt_unknown_drop")
    expect(memberText).toContain("que_sse_alice_keep")
    expect(memberText).toContain("msg_seq_1")
    expect(memberText).toContain("DELTA_SEQ_2")
    expect(memberText.indexOf("msg_seq_1")).toBeLessThan(memberText.indexOf("DELTA_SEQ_2"))
    expect(memberText).toContain('"canOperate":true')
    expect(memberText).toContain(`"createdBy":"${ALICE}"`)

    expect(adminText).not.toContain("per_sse_drop_alice")
    expect(adminText).toContain("per_sse_dev_keep_admin")
    expect(adminText).toContain('"triage":true')
    expect(adminText).toContain('"canOperate":true')
  }, 20_000)

  it("revokes access immediately when project is removed from access.json and preserves triage locks on revoke or 5xx", async () => {
    const readTriageStore = () =>
      JSON.parse(fs.readFileSync(path.join(dataDir, "triage-sessions.json"), "utf8")) as {
        sessions: Record<string, { directory: string; createdBy: string }>
      }

    try {
      writeAccessConfig([])
      const promptRes = await fetch(`${base}/api/kilo/session/${sesAlice}/prompt_async`, {
        method: "POST",
        headers: { ...aliceHeaders, "content-type": "application/json" },
        body: JSON.stringify({ parts: [{ type: "text", text: "after revoke" }] }),
      })
      expect(promptRes.status).toBe(403)

      const msgRes = await fetch(`${base}/api/kilo/session/${sesAlice}/message`, { headers: aliceHeaders })
      expect(msgRes.status).toBe(403)

      const delRevokedRes = await fetch(`${base}/api/kilo/session/${sesAlice}`, {
        method: "DELETE",
        headers: aliceHeaders,
      })
      expect(delRevokedRes.status).toBe(403)
      expect(readTriageStore().sessions[sesAlice]?.createdBy).toBe(ALICE)
    } finally {
      writeAccessConfig([PROJECT_A])
    }

    // Transient upstream 500 on GET /session/:id must return 502 and keep the triage lock.
    clearProxyCaches()
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (urlStr === `${mock.kiloUrl}/session/${sesAlice}` && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify({ error: "transient upstream error" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        })
      }
      return realFetch(input, init)
    }) as typeof fetch
    try {
      const delErrRes = await fetch(`${base}/api/kilo/session/${sesAlice}`, {
        method: "DELETE",
        headers: aliceHeaders,
      })
      expect(delErrRes.status).toBe(502)
      expect(readTriageStore().sessions[sesAlice]?.createdBy).toBe(ALICE)
    } finally {
      globalThis.fetch = realFetch
    }
  })

  it("terminates already-open member SSE streams on project revocation or user disable", async () => {
    // 1. Project revocation closes open pinned stream without delivering post-revoke events.
    const ac1 = new AbortController()
    try {
      const res1 = await fetch(`${base}/api/kilo/event?directory=${encodeURIComponent(PROJECT_A)}`, {
        headers: { ...aliceHeaders, accept: "text/event-stream" },
        signal: ac1.signal,
      })
      expect(res1.status).toBe(200)
      const reader1 = res1.body!.getReader()
      expect(await readUntil(reader1, "server.connected")).toBe(true)

      writeAccessConfig([])
      mock.emit("message.updated", { sessionID: sesAlice, info: { id: "msg_after_revoke", sessionID: sesAlice } }, PROJECT_A)
      const tail1 = await readUntilStreamEnd(reader1)
      expect(tail1.text).not.toContain("msg_after_revoke")
      expect(tail1.ended).toBe(true)
    } finally {
      ac1.abort()
      writeAccessConfig([PROJECT_A])
    }

    // 2. Disabling member in access.json closes open stream without delivering post-disable events.
    const ac2 = new AbortController()
    try {
      const res2 = await fetch(`${base}/api/kilo/event?directory=${encodeURIComponent(PROJECT_A)}`, {
        headers: { ...aliceHeaders, accept: "text/event-stream" },
        signal: ac2.signal,
      })
      expect(res2.status).toBe(200)
      const reader2 = res2.body!.getReader()
      expect(await readUntil(reader2, "server.connected")).toBe(true)

      writeAccessConfig([PROJECT_A], false)
      mock.emit("message.updated", { sessionID: sesAlice, info: { id: "msg_after_disable", sessionID: sesAlice } }, PROJECT_A)
      const tail2 = await readUntilStreamEnd(reader2)
      expect(tail2.text).not.toContain("msg_after_disable")
      expect(tail2.ended).toBe(true)
    } finally {
      ac2.abort()
      writeAccessConfig([PROJECT_A], true)
    }
  }, 20_000)

  it("fails closed when triage-sessions.json is corrupt on admin prompt_async, GET /permission, and admin SSE permission.*", async () => {
    const registryPath = path.join(dataDir, "triage-sessions.json")
    const originalRegistry = fs.readFileSync(registryPath, "utf8")
    const permDev = await control("/__control/permission", { sessionID: sesDev, directory: PROJECT_A })
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const adminAc = new AbortController()
    try {
      fs.writeFileSync(registryPath, '{"sessions": {corrupt', "utf8")
      resetAccessCaches()

      const beforePrompts = mock.state.prompts.length
      const promptRes = await fetch(`${base}/api/kilo/session/${sesAlice}/prompt_async`, {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ agent: "code", parts: [{ type: "text", text: "should fail closed" }] }),
      })
      expect(promptRes.status).toBe(500)
      expect(await promptRes.json()).toEqual({ error: "Triage session registry unavailable" })
      expect(mock.state.prompts).toHaveLength(beforePrompts)

      const permsRes = await fetch(`${base}/api/kilo/permission`, { headers: { cookie } })
      expect(permsRes.status).toBe(200)
      const perms = (await permsRes.json()) as { id: string }[]
      expect(perms.some((p) => p.id === permDev.id)).toBe(false)

      const adminRes = await fetch(`${base}/api/kilo/event?directory=${encodeURIComponent(PROJECT_A)}`, {
        headers: { cookie, accept: "text/event-stream" },
        signal: adminAc.signal,
      })
      expect(adminRes.status).toBe(200)
      const adminReader = adminRes.body!.getReader()
      expect(await readUntil(adminReader, "server.connected")).toBe(true)

      mock.emit("permission.asked", { id: "per_corrupt_sse", sessionID: sesAlice, permission: "bash" }, PROJECT_A)
      mock.emit("message.updated", { sessionID: sesDev, info: { id: "msg_corrupt_sentinel", sessionID: sesDev } }, PROJECT_A)
      const adminText = await readUntilText(adminReader, "msg_corrupt_sentinel")
      expect(adminText).not.toContain("per_corrupt_sse")
      expect(adminText).toContain("msg_corrupt_sentinel")

      expect(errSpy).toHaveBeenCalled()
    } finally {
      adminAc.abort()
      errSpy.mockRestore()
      fs.writeFileSync(registryPath, originalRegistry, "utf8")
      resetAccessCaches()
    }
  }, 20_000)
})

async function readUntilStreamEnd(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  tries = 20,
): Promise<{ text: string; ended: boolean }> {
  const decoder = new TextDecoder()
  let text = ""
  for (let i = 0; i < tries; i++) {
    const chunk = await Promise.race([
      reader.read(),
      new Promise<undefined>((r) => setTimeout(() => r(undefined), 500)),
    ])
    if (!chunk) return { text, ended: false }
    if (chunk.done) return { text, ended: true }
    if (chunk.value) text += decoder.decode(chunk.value)
  }
  return { text, ended: false }
}

async function readUntilText(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  needle: string,
  tries = 40,
): Promise<string> {
  const decoder = new TextDecoder()
  let buf = ""
  for (let i = 0; i < tries; i++) {
    const chunk = await Promise.race([
      reader.read(),
      new Promise<undefined>((r) => setTimeout(() => r(undefined), 500)),
    ])
    if (!chunk?.value) break
    buf += decoder.decode(chunk.value)
    if (buf.includes(needle)) return buf
  }
  return buf
}

async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, needle: string, tries = 30): Promise<boolean> {
  const decoder = new TextDecoder()
  let buf = ""
  for (let i = 0; i < tries; i++) {
    const chunk = await Promise.race([
      reader.read(),
      new Promise<undefined>((r) => setTimeout(() => r(undefined), 500)),
    ])
    if (!chunk?.value) break
    buf += decoder.decode(chunk.value)
    if (buf.includes(needle)) return true
  }
  return false
}

function waitFor(probe: () => boolean, timeoutMs = 5_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const t0 = Date.now()
    const tick = () => {
      if (probe()) return resolve()
      if (Date.now() - t0 > timeoutMs) return reject(new Error("waitFor timeout"))
      setTimeout(tick, 20)
    }
    tick()
  })
}

function waitForReady(): Promise<void> {
  return new Promise((resolve, reject) => {
    const t0 = Date.now()
    const tick = () => {
      if (kilo.status.ready) return resolve()
      if (Date.now() - t0 > 5_000) return reject(new Error("kilo never became ready"))
      setTimeout(tick, 20)
    }
    tick()
  })
}
