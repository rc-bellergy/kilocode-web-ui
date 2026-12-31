import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { resetAccessCaches } from "../src/access.js"
import { createApp } from "../src/app.js"
import {
  assertAuthConfig,
  clearActiveSessions,
  makeToken,
  passwordMatches,
  resetLoginRateLimit,
  revokeToken,
  verifyToken,
} from "../src/auth.js"
import { clearJwksCache } from "../src/cfAccess.js"

const expectedPassword = process.env.KILO_WEB_PASSWORD ?? "kilo"

let server: http.Server
let base: string

function startApp(): Promise<string> {
  return new Promise((resolve) => {
    server = http.createServer(createApp())
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`))
  })
}

beforeEach(async () => {
  resetLoginRateLimit()
  clearActiveSessions()
  if (server) await new Promise<void>((r) => server.close(() => r()))
  base = await startApp()
})

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()))
})

async function login(password: string): Promise<Response> {
  return fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password }),
  })
}

describe("token sign/verify", () => {
  it("accepts a freshly signed token", () => {
    expect(verifyToken(makeToken())).toBe(true)
  })

  it("rejects an expired token", () => {
    expect(verifyToken(makeToken(8 * 24 * 3600 * 1000))).toBe(false)
  })

  it("rejects a tampered signature", () => {
    const token = makeToken()
    expect(verifyToken(`${token}x`)).toBe(false)
    expect(verifyToken(`x${token}`)).toBe(false)
  })

  it("revokes an active token on revokeToken()", () => {
    const token = makeToken()
    expect(verifyToken(token)).toBe(true)
    expect(revokeToken(token)).toBe(true)
    expect(verifyToken(token)).toBe(false)
    expect(revokeToken(token)).toBe(false)
  })

  it("rejects malformed tokens (lastIndexOf boundary)", () => {
    expect(verifyToken(undefined)).toBe(false)
    expect(verifyToken("")).toBe(false)
    expect(verifyToken("nodot")).toBe(false)
    expect(verifyToken(".")).toBe(false)
    expect(verifyToken(".signatureonly")).toBe(false)
    // payload is not valid base64url json
    expect(verifyToken("!!!!.abc")).toBe(false)
  })
})

describe("passwordMatches", () => {
  it("accepts the configured password", () => {
    expect(passwordMatches(expectedPassword)).toBe(true)
  })
  it("rejects wrong passwords", () => {
    expect(passwordMatches("wrong")).toBe(false)
    expect(passwordMatches("")).toBe(false)
  })
  it("rejects non-string input", () => {
    expect(passwordMatches(undefined)).toBe(false)
    expect(passwordMatches(123)).toBe(false)
    expect(passwordMatches(null)).toBe(false)
  })
  it("rejects length-mismatched input without throwing", () => {
    expect(passwordMatches(`${expectedPassword}extra`)).toBe(false)
    expect(passwordMatches(expectedPassword.slice(0, -1))).toBe(false)
  })
  it("fails closed in production when KILO_WEB_PASSWORD is unset", () => {
    const prodEnv = { NODE_ENV: "production" } as NodeJS.ProcessEnv
    expect(() => assertAuthConfig(prodEnv)).toThrow(/KILO_WEB_PASSWORD/)
    expect(passwordMatches("kilo", prodEnv)).toBe(false)
    expect(() => assertAuthConfig({ NODE_ENV: "production", KILO_WEB_PASSWORD: "secret" })).not.toThrow()
    expect(passwordMatches("secret", { NODE_ENV: "production", KILO_WEB_PASSWORD: "secret" })).toBe(true)
  })
})

describe("login endpoint", () => {
  it("returns 401 for wrong password", async () => {
    const res = await login("definitely-wrong")
    expect(res.status).toBe(401)
    expect(((await res.json()) as { error: string }).error).toBe("Invalid password")
  })

  it("sets an httpOnly lax session cookie on success", async () => {
    const res = await login(expectedPassword)
    expect(res.status).toBe(200)
    const setCookie = res.headers.get("set-cookie") ?? ""
    expect(setCookie).toContain("kw_session=")
    expect(setCookie).toContain("HttpOnly")
    expect(setCookie).toContain("SameSite=Lax")
    expect(setCookie).toContain("Path=/")
    if (process.env.COOKIE_SECURE === "1") expect(setCookie).toContain("Secure")
  })

  it("sets Secure automatically when behind an HTTPS proxy (X-Forwarded-Proto)", async () => {
    const res = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-proto": "https",
      },
      body: JSON.stringify({ password: expectedPassword }),
    })
    expect(res.status).toBe(200)
    expect(res.headers.get("set-cookie") ?? "").toContain("Secure")
  })

  it("rate limits after repeated failures (429)", async () => {
    for (let i = 0; i < 10; i++) await login("wrong")
    const blocked = await login("wrong")
    expect(blocked.status).toBe(429)
    // Even the correct password is blocked while the bucket is hot.
    const blockedCorrect = await login(expectedPassword)
    expect(blockedCorrect.status).toBe(429)
    resetLoginRateLimit()
    const ok = await login(expectedPassword)
    expect(ok.status).toBe(200)
  })
})

describe("session/health endpoints", () => {
  it("reports authenticated state", async () => {
    const anon = await fetch(`${base}/api/auth/session`)
    expect(await anon.json()).toEqual({ authenticated: false })
    const res = await login(expectedPassword)
    const cookie = res.headers.get("set-cookie")!.split(";")[0]
    const authed = await fetch(`${base}/api/auth/session`, { headers: { cookie } })
    expect(await authed.json()).toEqual({
      authenticated: true,
      authMethod: "password",
      email: null,
      role: "admin",
      agents: "*",
      forbiddenEmail: null,
    })
  })

  it("health is anonymous-minimal: only kilo.ready (P1-2)", async () => {
    const anon = (await (await fetch(`${base}/api/health`)).json()) as Record<string, unknown>
    const kilo = anon.kilo as Record<string, unknown>
    expect(Object.keys(kilo)).toEqual(["ready"])
    expect(typeof kilo.ready).toBe("boolean")
  })

  it("health shows full kilo details when authenticated", async () => {
    const res = await login(expectedPassword)
    const cookie = res.headers.get("set-cookie")!.split(";")[0]
    const health = (await (await fetch(`${base}/api/health`, { headers: { cookie } })).json()) as {
      kilo: Record<string, unknown>
    }
    expect(Object.keys(health.kilo).sort()).toEqual(["error", "mode", "ready", "url"])
  })
})

describe("requireAuth", () => {
  it("blocks /api/kilo without a session", async () => {
    const res = await fetch(`${base}/api/kilo/project`)
    expect(res.status).toBe(401)
  })

  it("allows /api/auth/* without a session", async () => {
    const res = await fetch(`${base}/api/auth/session`)
    expect(res.status).toBe(200)
  })

  it("logout revokes the session token server-side so cookie replay fails", async () => {
    const res = await login(expectedPassword)
    const cookie = res.headers.get("set-cookie")!.split(";")[0]
    const before = await fetch(`${base}/api/auth/session`, { headers: { cookie } })
    expect(await before.json()).toEqual({
      authenticated: true,
      authMethod: "password",
      email: null,
      role: "admin",
      agents: "*",
      forbiddenEmail: null,
    })

    const out = await fetch(`${base}/api/auth/logout`, { method: "POST", headers: { cookie } })
    expect(out.status).toBe(200)
    expect(await out.json()).toEqual({ ok: true })

    // Replaying the captured cookie after logout must fail immediately.
    const after = await fetch(`${base}/api/auth/session`, { headers: { cookie } })
    expect(await after.json()).toEqual({ authenticated: false })
    const apiRes = await fetch(`${base}/api/kilo/project`, { headers: { cookie } })
    expect(apiRes.status).toBe(401)
  })
})

describe("security headers", () => {
  it("sets CSP, anti-clickjacking, nosniff, referrer-policy, and API no-store", async () => {
    const res = await fetch(`${base}/api/health`)
    expect(res.headers.get("x-frame-options")).toBe("DENY")
    expect(res.headers.get("x-content-type-options")).toBe("nosniff")
    expect(res.headers.get("referrer-policy")).toBe("no-referrer")
    expect(res.headers.get("cache-control")).toBe("no-store")
    const csp = res.headers.get("content-security-policy") ?? ""
    expect(csp).toContain("default-src 'self'")
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).toContain("form-action 'none'")
    expect(csp).toContain("img-src 'self' data:")
    expect(res.headers.get("strict-transport-security")).toBeNull()

    const httpsRes = await fetch(`${base}/api/health`, { headers: { "x-forwarded-proto": "https" } })
    expect(httpsRes.headers.get("strict-transport-security")).toContain("max-age=")
  })
})

describe("requireSameOrigin (CSRF / Origin check)", () => {
  it("allows same-origin POST requests", async () => {
    const res = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: base,
      },
      body: JSON.stringify({ password: expectedPassword }),
    })
    expect(res.status).toBe(200)
  })

  it("allows proxied POST when Origin matches X-Forwarded-Host", async () => {
    const res = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://kilo.example.com",
        "x-forwarded-host": "kilo.example.com",
        "x-forwarded-proto": "https",
      },
      body: JSON.stringify({ password: expectedPassword }),
    })
    expect(res.status).toBe(200)
  })

  it("blocks cross-origin POST requests (including sibling subdomains and null Origin)", async () => {
    const loginRes = await login(expectedPassword)
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]

    for (const badOrigin of ["https://evil.example", "http://other.orb.local", "null"]) {
      const res = await fetch(`${base}/api/kilo/session`, {
        method: "POST",
        headers: {
          cookie,
          origin: badOrigin,
          "content-type": "text/plain",
        },
        body: "{}",
      })
      expect(res.status).toBe(403)
    }
  })

  it("blocks browser Sec-Fetch-Site cross-site / same-site writes when Origin is omitted", async () => {
    const loginRes = await login(expectedPassword)
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]

    for (const site of ["cross-site", "same-site"]) {
      const res = await fetch(`${base}/api/auth/logout`, {
        method: "POST",
        headers: { cookie, "sec-fetch-site": site },
      })
      expect(res.status).toBe(403)
    }
  })
})

describe("Cloudflare Access principal & member route guards", () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 })
  const jwk = {
    ...(publicKey.export({ format: "jwk" }) as crypto.JsonWebKey),
    kid: "auth-test-k1",
    use: "sig",
    alg: "RS256",
  }

  let jwksServer: http.Server
  let teamDomain: string
  let dataDir: string
  let savedEnv: Record<string, string | undefined> = {}
  const ENV_KEYS = ["KILO_WEB_DATA_DIR", "CF_ACCESS_TEAM_DOMAIN", "CF_ACCESS_AUD"] as const

  function signCfJwt(email: string): string {
    const now = Math.floor(Date.now() / 1000)
    const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: jwk.kid })).toString("base64url")
    const payload = Buffer.from(
      JSON.stringify({
        iss: teamDomain,
        aud: ["test-aud"],
        sub: `sub-${email}`,
        email,
        iat: now - 10,
        exp: now + 300,
      }),
    ).toString("base64url")
    const signingInput = `${header}.${payload}`
    const sig = crypto.sign("RSA-SHA256", Buffer.from(signingInput), privateKey).toString("base64url")
    return `${signingInput}.${sig}`
  }

  function writeAccessConfig(config: Record<string, unknown>): void {
    fs.writeFileSync(path.join(dataDir, "access.json"), JSON.stringify(config, null, 2))
  }

  beforeAll(async () => {
    jwksServer = http.createServer((req, res) => {
      if (req.url === "/cdn-cgi/access/certs") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ keys: [jwk] }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => jwksServer.listen(0, "127.0.0.1", () => resolve()))
    teamDomain = `http://127.0.0.1:${(jwksServer.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => jwksServer.close(() => resolve()))
  })

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "kilo-auth-cf-"))
    process.env.KILO_WEB_DATA_DIR = dataDir
    process.env.CF_ACCESS_TEAM_DOMAIN = teamDomain
    process.env.CF_ACCESS_AUD = "test-aud"
    clearJwksCache()
    resetAccessCaches()
    writeAccessConfig({
      defaultMemberAgent: "triage",
      users: {
        "cs-alice@company.com": {
          role: "member",
          enabled: true,
          projects: ["/srv/app-a"],
          agents: ["triage"],
        },
        "admin@company.com": {
          role: "admin",
          enabled: true,
        },
      },
    })
  })

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    clearJwksCache()
    resetAccessCaches()
    fs.rmSync(dataDir, { recursive: true, force: true })
  })

  it("returns member principal metadata for a valid Cf-Access-Jwt-Assertion", async () => {
    const res = await fetch(`${base}/api/auth/session`, {
      headers: { "cf-access-jwt-assertion": signCfJwt("CS-Alice@Company.com") },
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      authenticated: true,
      authMethod: "cf-access",
      email: "cs-alice@company.com",
      role: "member",
      agents: ["triage"],
      forbiddenEmail: null,
    })
  })

  it("returns 403 forbiddenEmail for an unlisted CF Access email even with a valid kw_session cookie", async () => {
    const loginRes = await login(expectedPassword)
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]
    const headers = {
      cookie,
      "cf-access-jwt-assertion": signCfJwt("stranger@company.com"),
    }

    const sessionRes = await fetch(`${base}/api/auth/session`, { headers })
    expect(sessionRes.status).toBe(403)
    expect(await sessionRes.json()).toEqual({
      authenticated: false,
      forbiddenEmail: "stranger@company.com",
    })

    const kiloRes = await fetch(`${base}/api/kilo/project`, { headers })
    expect(kiloRes.status).toBe(403)
    expect(await kiloRes.json()).toEqual({
      authenticated: false,
      forbiddenEmail: "stranger@company.com",
    })
  })

  it("rejects Cloudflare tunnel requests without a JWT even with a valid kw_session cookie", async () => {
    const loginRes = await login(expectedPassword)
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]

    for (const tunnelHeader of [{ "cf-ray": "abc123-HKG" }, { "cf-connecting-ip": "203.0.113.10" }]) {
      const headers = { cookie, ...tunnelHeader }

      const kiloRes = await fetch(`${base}/api/kilo/project`, { headers })
      expect(kiloRes.status).toBe(401)

      const sessionRes = await fetch(`${base}/api/auth/session`, { headers })
      expect(sessionRes.status).toBe(401)
      expect(await sessionRes.json()).toEqual({
        authenticated: false,
        cfAccessRequired: true,
      })

      const loginViaTunnel = await fetch(`${base}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ password: expectedPassword }),
      })
      expect(loginViaTunnel.status).toBe(403)
    }
  })

  it("limits GET /api/health to kilo.ready for members while returning full status for cf-access admins", async () => {
    const memberHealth = await fetch(`${base}/api/health`, {
      headers: { "cf-access-jwt-assertion": signCfJwt("cs-alice@company.com") },
    })
    expect(memberHealth.status).toBe(200)
    const memberBody = (await memberHealth.json()) as { kilo: Record<string, unknown> }
    expect(Object.keys(memberBody.kilo)).toEqual(["ready"])
    expect(typeof memberBody.kilo.ready).toBe("boolean")

    const adminHealth = await fetch(`${base}/api/health`, {
      headers: { "cf-access-jwt-assertion": signCfJwt("admin@company.com") },
    })
    expect(adminHealth.status).toBe(200)
    const adminBody = (await adminHealth.json()) as { kilo: Record<string, unknown> }
    expect(Object.keys(adminBody.kilo).sort()).toEqual(["error", "mode", "ready", "url"])
  })

  it("blocks members from /api/settings, /api/jev/*, and PUT /api/favourites while returning empty GET /api/favourites", async () => {
    const storedFavourites = {
      favourites: [{ providerID: "p1", modelID: "m1", name: "Secret Model", addedAt: 1 }],
    }
    fs.writeFileSync(path.join(dataDir, "favourites.json"), JSON.stringify(storedFavourites))
    const memberHeaders = { "cf-access-jwt-assertion": signCfJwt("cs-alice@company.com") }

    expect((await fetch(`${base}/api/settings`, { headers: memberHeaders })).status).toBe(403)
    expect(
      (
        await fetch(`${base}/api/settings`, {
          method: "PUT",
          headers: { ...memberHeaders, "content-type": "application/json" },
          body: JSON.stringify({ jevAnalysis: { enabled: false } }),
        })
      ).status,
    ).toBe(403)

    expect((await fetch(`${base}/api/jev/status`, { headers: memberHeaders })).status).toBe(403)
    expect(
      (
        await fetch(`${base}/api/jev/classify`, {
          method: "POST",
          headers: { ...memberHeaders, "content-type": "application/json" },
          body: JSON.stringify({ requestID: "per_1", command: "ls" }),
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await fetch(`${base}/api/jev/analyze`, {
          method: "POST",
          headers: { ...memberHeaders, "content-type": "application/json" },
          body: JSON.stringify({ requestID: "per_1", command: "ls" }),
        })
      ).status,
    ).toBe(403)

    const favPut = await fetch(`${base}/api/favourites`, {
      method: "PUT",
      headers: { ...memberHeaders, "content-type": "application/json" },
      body: JSON.stringify({ favourites: [] }),
    })
    expect(favPut.status).toBe(403)
    expect(JSON.parse(fs.readFileSync(path.join(dataDir, "favourites.json"), "utf8"))).toEqual(storedFavourites)

    const favGet = await fetch(`${base}/api/favourites`, { headers: memberHeaders })
    expect(favGet.status).toBe(200)
    expect(await favGet.json()).toEqual({ favourites: [] })
  })

  it("immediately returns 403 forbiddenEmail when a member is disabled in access.json", async () => {
    const token = signCfJwt("cs-alice@company.com")
    const headers = { "cf-access-jwt-assertion": token }

    const before = await fetch(`${base}/api/auth/session`, { headers })
    expect(before.status).toBe(200)

    writeAccessConfig({
      defaultMemberAgent: "triage",
      users: {
        "cs-alice@company.com": {
          role: "member",
          enabled: false,
          projects: ["/srv/app-a"],
          agents: ["triage"],
        },
      },
    })

    const afterSession = await fetch(`${base}/api/auth/session`, { headers })
    expect(afterSession.status).toBe(403)
    expect(await afterSession.json()).toEqual({
      authenticated: false,
      forbiddenEmail: "cs-alice@company.com",
    })

    const afterKilo = await fetch(`${base}/api/kilo/project`, { headers })
    expect(afterKilo.status).toBe(403)
    expect(await afterKilo.json()).toEqual({
      authenticated: false,
      forbiddenEmail: "cs-alice@company.com",
    })
  })

  it("returns Cloudflare Access logoutUrl from POST /api/auth/logout on CF Access and tunnel requests", async () => {
    const cfJwtRes = await fetch(`${base}/api/auth/logout`, {
      method: "POST",
      headers: { "cf-access-jwt-assertion": signCfJwt("cs-alice@company.com") },
    })
    expect(cfJwtRes.status).toBe(200)
    expect(await cfJwtRes.json()).toEqual({ ok: true, logoutUrl: "/cdn-cgi/access/logout" })

    const tunnelOnlyRes = await fetch(`${base}/api/auth/logout`, {
      method: "POST",
      headers: { "cf-ray": "logout-test-HKG" },
    })
    expect(tunnelOnlyRes.status).toBe(200)
    expect(await tunnelOnlyRes.json()).toEqual({ ok: true, logoutUrl: "/cdn-cgi/access/logout" })
  })
})
