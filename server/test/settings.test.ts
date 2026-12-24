import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest"
import http from "node:http"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { AddressInfo } from "node:net"
import { createApp } from "../src/app.js"
import { resetLoginRateLimit } from "../src/auth.js"

/**
 * Settings storage (data/settings.json) + its integration with the jev
 * analyze route. Own harness (smaller than jev.test.ts): one app, one stub
 * gateway that records analyze requests, per-test tmp data dir + env reset.
 */

let server: http.Server
let base: string
let dataDir: string
let stubServer: http.Server
let stubUrl: string
let stubBodies: string[] = []
let stubAuths: (string | undefined)[] = []
let stubPaths: string[] = []

const ENV_KEYS = [
  "JEV_ANALYZE_URL",
  "JEV_ANALYZE_MODEL",
  "JEV_ANALYZE_TIMEOUT_MS",
  "JEV_ANALYZE_CONCURRENCY",
  "JEV_ANALYZE_MOCK",
] as const
let savedEnv: Record<string, string | undefined> = {}

const STUB_ANALYSIS = '{"explanation":"列出目錄內容","risk":"低"}'

function startStub(): Promise<string> {
  stubBodies = []
  stubAuths = []
  stubPaths = []
  stubServer = http.createServer((req, res) => {
    let body = ""
    req.on("data", (chunk: Buffer) => {
      body += chunk
    })
    req.on("end", () => {
      stubBodies.push(body)
      stubAuths.push(req.headers.authorization)
      stubPaths.push(req.url ?? "")
      res.writeHead(200, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          model: "stub-model",
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: STUB_ANALYSIS } }],
        }),
      )
    })
  })
  return new Promise((resolve) => {
    stubServer.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(stubServer.address() as AddressInfo).port}`))
  })
}

function startApp(): Promise<string> {
  return new Promise((resolve) => {
    server = http.createServer(createApp())
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`))
  })
}

async function loginCookie(): Promise<string> {
  const res = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: process.env.KILO_WEB_PASSWORD ?? "kilo" }),
  })
  return res.headers.get("set-cookie")!.split(";")[0]
}

async function getSettings(cookie: string): Promise<Response> {
  return fetch(`${base}/api/settings`, { headers: { cookie } })
}

async function putSettings(cookie: string, body: unknown): Promise<Response> {
  return fetch(`${base}/api/settings`, {
    method: "PUT",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify(body),
  })
}

async function analyze(cookie: string, body: unknown): Promise<Response> {
  return fetch(`${base}/api/jev/analyze`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify(body),
  })
}

beforeEach(async () => {
  resetLoginRateLimit()
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  for (const k of ENV_KEYS) delete process.env[k]
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "kilo-settings-"))
  process.env.KILO_WEB_DATA_DIR = dataDir
  if (stubServer) await new Promise<void>((r) => stubServer.close(() => r()))
  stubUrl = await startStub()
  if (server) await new Promise<void>((r) => server.close(() => r()))
  base = await startApp()
})

afterEach(async () => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

afterAll(async () => {
  delete process.env.KILO_WEB_DATA_DIR
  await new Promise<void>((r) => server.close(() => r()))
  await new Promise<void>((r) => stubServer.close(() => r()))
})

describe("GET /api/settings", () => {
  it("requires a session", async () => {
    expect((await getSettings("")).status).toBe(401)
  })

  it("returns defaults when no settings.json exists, without any apiKey field", async () => {
    const cookie = await loginCookie()
    const res = await getSettings(cookie)
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(JSON.parse(text)).toEqual({
      jevAnalysis: { enabled: true, gateway: "", model: "", apiKeySet: false, apiKeyHint: "" },
    })
    expect(text).not.toContain("apiKey\"")
  })

  it("treats a malformed settings.json as defaults", async () => {
    fs.writeFileSync(path.join(dataDir, "settings.json"), "{not json")
    const cookie = await loginCookie()
    const body = (await (await getSettings(cookie)).json()) as { jevAnalysis: { enabled: boolean } }
    expect(body.jevAnalysis).toMatchObject({ enabled: true, gateway: "", model: "" })
  })
})

describe("PUT /api/settings", () => {
  it("validates the patch", async () => {
    const cookie = await loginCookie()
    expect((await putSettings(cookie, { jevAnalysis: { gateway: "ftp://x.example" } })).status).toBe(400)
    expect((await putSettings(cookie, { jevAnalysis: { gateway: "not a url" } })).status).toBe(400)
    expect((await putSettings(cookie, { jevAnalysis: { gateway: "http://169.254.169.254/latest/meta-data" } })).status).toBe(400)
    expect((await putSettings(cookie, { jevAnalysis: { gateway: "http://metadata.google.internal" } })).status).toBe(400)
    expect((await putSettings(cookie, { jevAnalysis: { gateway: "http://user:pass@127.0.0.1:11434" } })).status).toBe(400)
    expect((await putSettings(cookie, { jevAnalysis: { gateway: `https://x.example/${"a".repeat(500)}` } })).status).toBe(400)
    expect((await putSettings(cookie, { jevAnalysis: { enabled: "yes" } })).status).toBe(400)
    expect((await putSettings(cookie, { jevAnalysis: { model: "x".repeat(201) } })).status).toBe(400)
    expect((await putSettings(cookie, { jevAnalysis: { apiKey: "x".repeat(1001) } })).status).toBe(400)
    expect((await putSettings(cookie, { jevAnalysis: { clearApiKey: 1 } })).status).toBe(400)
    expect((await putSettings(cookie, { somethingElse: {} })).status).toBe(400)
    expect((await putSettings(cookie, "nope")).status).toBe(400)
  })

  it("stores the key plaintext (chmod 600) but never returns it", async () => {
    const cookie = await loginCookie()
    const res = await putSettings(cookie, { jevAnalysis: { gateway: stubUrl, model: "m1", apiKey: "sk-test-abcd1234" } })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { jevAnalysis: Record<string, unknown> }
    expect(body.jevAnalysis).toMatchObject({ gateway: stubUrl, model: "m1", apiKeySet: true, apiKeyHint: "1234" })
    expect(body.jevAnalysis.apiKey).toBeUndefined()
    const file = path.join(dataDir, "settings.json")
    expect(fs.readFileSync(file, "utf8")).toContain("sk-test-abcd1234")
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    // GET shows the same view: hint only, no key.
    const text = await (await getSettings(cookie)).text()
    expect(text).toContain("1234")
    expect(text).not.toContain("sk-test-abcd1234")
  })

  it("merges partial patches without sweeping the stored key", async () => {
    const cookie = await loginCookie()
    await putSettings(cookie, { jevAnalysis: { apiKey: "sk-keepme-5678" } })
    // Changing the model keeps the key; an empty apiKey does NOT clear it.
    await putSettings(cookie, { jevAnalysis: { model: "other-model" } })
    await putSettings(cookie, { jevAnalysis: { apiKey: "" } })
    const body = (await (await getSettings(cookie)).json()) as { jevAnalysis: Record<string, unknown> }
    expect(body.jevAnalysis).toMatchObject({ model: "other-model", apiKeySet: true, apiKeyHint: "5678" })
    // clearApiKey is the only way to remove it.
    await putSettings(cookie, { jevAnalysis: { clearApiKey: true } })
    const cleared = (await (await getSettings(cookie)).json()) as { jevAnalysis: Record<string, unknown> }
    expect(cleared.jevAnalysis).toMatchObject({ apiKeySet: false, apiKeyHint: "" })
    expect(fs.readFileSync(path.join(dataDir, "settings.json"), "utf8")).not.toContain("sk-keepme")
  })

  it("clears the stored API key when the gateway URL changes without a new key", async () => {
    const cookie = await loginCookie()
    await putSettings(cookie, { jevAnalysis: { gateway: "https://original.example/v1", apiKey: "sk-original-1111" } })
    // Saving the same gateway preserves the key.
    const sameRes = await putSettings(cookie, { jevAnalysis: { gateway: "https://original.example/v1", model: "m-new" } })
    expect((await sameRes.json() as { jevAnalysis: Record<string, unknown> }).jevAnalysis).toMatchObject({
      apiKeySet: true,
      apiKeyHint: "1111",
    })
    // Changing the gateway without supplying a new apiKey clears the stored key
    // so it cannot be exfiltrated to a newly configured gateway.
    const changedRes = await putSettings(cookie, { jevAnalysis: { gateway: stubUrl } })
    expect((await changedRes.json() as { jevAnalysis: Record<string, unknown> }).jevAnalysis).toMatchObject({
      gateway: stubUrl,
      apiKeySet: false,
      apiKeyHint: "",
    })
    const analyzeRes = await analyze(cookie, { requestID: "per_exfil", command: "ls" })
    expect(analyzeRes.status).toBe(200)
    expect(stubAuths[0]).toBeUndefined()
    // Changing the gateway while supplying a new key stores the new key.
    const rotatedRes = await putSettings(cookie, {
      jevAnalysis: { gateway: `${stubUrl}/v1`, apiKey: "sk-rotated-2222" },
    })
    expect((await rotatedRes.json() as { jevAnalysis: Record<string, unknown> }).jevAnalysis).toMatchObject({
      gateway: `${stubUrl}/v1`,
      apiKeySet: true,
      apiKeyHint: "2222",
    })
  })

  it("trims a pasted key (trailing newline would break the Bearer header)", async () => {
    const cookie = await loginCookie()
    const res = await putSettings(cookie, { jevAnalysis: { apiKey: " sk-trim-9876\n" } })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { jevAnalysis: Record<string, unknown> }
    expect(body.jevAnalysis).toMatchObject({ apiKeySet: true, apiKeyHint: "9876" })
    expect(fs.readFileSync(path.join(dataDir, "settings.json"), "utf8")).toContain('"sk-trim-9876"')
  })

  it("preserves unknown sibling sections in the file", async () => {
    fs.writeFileSync(path.join(dataDir, "settings.json"), JSON.stringify({ futureSection: { a: 1 }, jevAnalysis: { enabled: true, gateway: "", apiKey: "", model: "" } }))
    const cookie = await loginCookie()
    expect((await putSettings(cookie, { jevAnalysis: { model: "m2" } })).status).toBe(200)
    const root = JSON.parse(fs.readFileSync(path.join(dataDir, "settings.json"), "utf8")) as Record<string, unknown>
    expect(root.futureSection).toEqual({ a: 1 })
  })
})

describe("analyze route × settings", () => {
  it("disabled settings → 503 even in mock mode, with no gateway call", async () => {
    process.env.JEV_ANALYZE_MOCK = "1"
    const cookie = await loginCookie()
    await putSettings(cookie, { jevAnalysis: { enabled: false } })
    const res = await analyze(cookie, { requestID: "per_s1", command: "ls" })
    expect(res.status).toBe(503)
    expect(await res.json()).toMatchObject({ error: "Command analysis is disabled in settings" })
    expect(stubBodies).toHaveLength(0)
  })

  it("settings gateway/model/apiKey override env", async () => {
    process.env.JEV_ANALYZE_URL = "http://127.0.0.1:1" // would fail if used
    process.env.JEV_ANALYZE_MODEL = "env-model"
    const cookie = await loginCookie()
    await putSettings(cookie, {
      jevAnalysis: { gateway: `${stubUrl}/v1`, model: "settings-model", apiKey: "sk-settings-key" },
    })
    const res = await analyze(cookie, { requestID: "per_s2", sessionID: "ses_1", command: "ls" })
    expect(res.status).toBe(200)
    // /v1-suffixed gateway is normalized (no double /v1).
    expect(stubPaths[0]).toBe("/v1/chat/completions")
    expect(stubBodies[0]).toContain('"model":"settings-model"')
    expect(stubAuths[0]).toBe("Bearer sk-settings-key")
  })

  it("any version-suffixed gateway (e.g. z.ai /v4) appends chat/completions directly", async () => {
    const cookie = await loginCookie()
    await putSettings(cookie, { jevAnalysis: { gateway: `${stubUrl}/api/paas/v4/`, model: "glm-5.3" } })
    const res = await analyze(cookie, { requestID: "per_s4", command: "ls" })
    expect(res.status).toBe(200)
    // Trailing slash stripped; /v4 kept as the version segment — no /v1 inserted.
    expect(stubPaths[0]).toBe("/api/paas/v4/chat/completions")
  })

  it("empty settings fall back to JEV_ANALYZE_URL/MODEL env", async () => {
    process.env.JEV_ANALYZE_URL = stubUrl
    process.env.JEV_ANALYZE_MODEL = "env-model"
    const cookie = await loginCookie()
    const res = await analyze(cookie, { requestID: "per_s3", command: "ls" })
    expect(res.status).toBe(200)
    expect(stubBodies[0]).toContain('"model":"env-model"')
    expect(stubAuths[0]).toBeUndefined()
  })
})
