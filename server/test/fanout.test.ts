import { afterAll, beforeAll, describe, expect, it } from "vitest"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import type { AddressInfo } from "node:net"
import { startMockKilo, type MockKilo } from "./mock-kilo-server.js"

// Phase 1 fan-out: the backend must aggregate per-process state across
// EVERY running kilo serve (one per VS Code window). mockA is the env
// target (KILO_SERVER_URL); mockB is discovered via the watcher manifest
// (KILO_SERVERS_FILE) with its own password.
const mockA: MockKilo = await startMockKilo()
const mockB: MockKilo = await startMockKilo({ password: "b-secret" })
const manifestFile = path.join(os.tmpdir(), `kilo-servers-${process.pid}-${Date.now()}.json`)

function writeManifest(entries: unknown[]): void {
  fs.writeFileSync(manifestFile, JSON.stringify(entries))
}

writeManifest([{ pid: 4242, port: mockB.kiloPort, password: "b-secret" }])

process.env.KILO_SERVER_URL = mockA.kiloUrl
process.env.KILO_SERVERS_FILE = manifestFile
process.env.KILO_WEB_PASSWORD = "fanout-test"

const { createApp } = await import("../src/app.js")
const { kilo } = await import("../src/kilo.js")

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
    body: JSON.stringify({ password: "fanout-test" }),
  })
  cookie = login.headers.get("set-cookie")!.split(";")[0]
  await kilo.init()
  await new Promise<void>((resolve, reject) => {
    const t0 = Date.now()
    const tick = () => {
      if (kilo.readyTargets().length === 2) return resolve()
      if (Date.now() - t0 > 5_000) return reject(new Error("both targets never became ready"))
      setTimeout(tick, 20)
    }
    tick()
  })
})

afterAll(async () => {
  kilo.stop()
  await new Promise<void>((r) => server.close(() => r()))
  await mockA.close()
  await mockB.close()
  fs.rmSync(manifestFile, { force: true })
})

const DIR = encodeURIComponent("/tmp/kilo-e2e/project-a")

async function control(mock: MockKilo, route: string, body: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const res = await fetch(`${mock.controlUrl}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
  return (await res.json()) as Record<string, unknown>
}

async function createSession(mock: MockKilo): Promise<string> {
  const info = await control(mock, "/__control/create-session", { directory: "/tmp/kilo-e2e/project-a" })
  return info.id as string
}

describe("multi-target fan-out (Phase 1)", () => {
  it("attaches to the env target and the manifest target", () => {
    const keys = kilo.targets().map((t) => t.key)
    expect(keys).toContain("env")
    expect(keys).toContain(`manifest:${mockB.kiloPort}`)
    expect(kilo.status.ready).toBe(true)
  })

  it("merges pending permissions from every target", async () => {
    const sidA = await createSession(mockA)
    const sidB = await createSession(mockB)
    const permA = await control(mockA, "/__control/permission", { sessionID: sidA })
    const permB = await control(mockB, "/__control/permission", { sessionID: sidB })

    const res = await fetch(`${base}/api/kilo/permission?directory=${DIR}`, { headers: { cookie } })
    expect(res.status).toBe(200)
    const list = (await res.json()) as { id: string }[]
    const ids = list.map((p) => p.id)
    expect(ids).toContain(permA.id)
    expect(ids).toContain(permB.id)
  })

  it("routes a permission reply to the target that owns the request", async () => {
    const sidB = await createSession(mockB)
    const permB = await control(mockB, "/__control/permission", { sessionID: sidB })

    const res = await fetch(`${base}/api/kilo/permission/${permB.id}/reply?directory=${DIR}`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ reply: "once" }),
    })
    expect(res.status).toBe(200)

    expect(mockB.state.replies.some((r) => r.requestID === permB.id)).toBe(true)
    expect(mockA.state.replies.some((r) => r.requestID === permB.id)).toBe(false)

    // Replied request disappears from the merged list.
    const list = (await (await fetch(`${base}/api/kilo/permission?directory=${DIR}`, { headers: { cookie } })).json()) as {
      id: string
    }[]
    expect(list.map((p) => p.id)).not.toContain(permB.id)
  })

  it("answers 404 for a requestID no target holds", async () => {
    const res = await fetch(`${base}/api/kilo/permission/per_doesnotexist/reply?directory=${DIR}`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ reply: "once" }),
    })
    expect(res.status).toBe(404)
  })

  it("merges question lists and routes question replies", async () => {
    const sidB = await createSession(mockB)
    const qB = await control(mockB, "/__control/question", { sessionID: sidB })

    const list = (await (await fetch(`${base}/api/kilo/question?directory=${DIR}`, { headers: { cookie } })).json()) as {
      id: string
    }[]
    expect(list.map((q) => q.id)).toContain(qB.id)

    const res = await fetch(`${base}/api/kilo/question/${qB.id}/reject?directory=${DIR}`, {
      method: "POST",
      headers: { cookie },
    })
    expect(res.status).toBe(200)
    expect(mockB.state.questionReplies.some((q) => q.requestID === qB.id && q.rejected)).toBe(true)
    expect(mockA.state.questionReplies.some((q) => q.requestID === qB.id)).toBe(false)
  })

  it("merges busy statuses from every target", async () => {
    const sidA = await createSession(mockA)
    const sidB = await createSession(mockB)
    await control(mockA, "/__control/status", { sessionID: sidA, status: { type: "busy" } })
    await control(mockB, "/__control/status", { sessionID: sidB, status: { type: "retry" } })

    const statuses = (await (
      await fetch(`${base}/api/kilo/session/status?directory=${DIR}`, { headers: { cookie } })
    ).json()) as Record<string, { type: string }>
    expect(statuses[sidA]?.type).toBe("busy")
    expect(statuses[sidB]?.type).toBe("retry")
  })

  it("serves DB-backed reads from the primary target", async () => {
    const res = await fetch(`${base}/api/kilo/project`, { headers: { cookie } })
    expect(res.status).toBe(200)
    const projects = (await res.json()) as { worktree: string }[]
    expect(projects.length).toBeGreaterThan(0)
  })
})
