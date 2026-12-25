import crypto from "node:crypto"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import {
  clearJwksCache,
  isCloudflareTunnelRequest,
  normalizeTeamDomain,
  verifyCfAccessJwt,
} from "../src/cfAccess.js"

interface TestKey {
  kid: string
  alg: "RS256" | "ES256"
  privateKey: crypto.KeyObject
  jwk: crypto.JsonWebKey
}

function makeRsaKey(kid: string): TestKey {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 })
  const jwk = publicKey.export({ format: "jwk" }) as crypto.JsonWebKey
  return { kid, alg: "RS256", privateKey, jwk: { ...jwk, kid, use: "sig", alg: "RS256" } }
}

function makeEcKey(kid: string): TestKey {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" })
  const jwk = publicKey.export({ format: "jwk" }) as crypto.JsonWebKey
  return { kid, alg: "ES256", privateKey, jwk: { ...jwk, kid, use: "sig", alg: "ES256" } }
}

function b64url(input: string | Buffer): string {
  return Buffer.from(input).toString("base64url")
}

function signJwt(
  payload: Record<string, unknown>,
  key: TestKey,
  headerOverrides: Record<string, unknown> = {},
): string {
  const header = { alg: key.alg, typ: "JWT", kid: key.kid, ...headerOverrides }
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`
  let signature: Buffer
  if (header.alg === "RS256") {
    signature = crypto.sign("RSA-SHA256", Buffer.from(signingInput), key.privateKey)
  } else if (header.alg === "ES256") {
    signature = crypto.sign("sha256", Buffer.from(signingInput), {
      key: key.privateKey,
      dsaEncoding: "ieee-p1363",
    })
  } else {
    signature = Buffer.from("")
  }
  return `${signingInput}.${b64url(signature)}`
}

describe("cfAccess", () => {
  const key1 = makeRsaKey("k1")
  const key2 = makeRsaKey("k2")
  const ecKey = makeEcKey("ec-1")

  let server: http.Server
  let teamDomain: string
  let certsHits = 0
  let activeKeys: crypto.JsonWebKey[] = []
  let statusCode = 200

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === "/cdn-cgi/access/certs") {
        certsHits += 1
        res.writeHead(statusCode, { "content-type": "application/json" })
        if (statusCode === 200) {
          res.end(JSON.stringify({ keys: activeKeys }))
        } else {
          res.end(JSON.stringify({ error: "unavailable" }))
        }
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve())
    })
    const { port } = server.address() as AddressInfo
    teamDomain = `http://127.0.0.1:${port}`
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  beforeEach(() => {
    clearJwksCache()
    certsHits = 0
    activeKeys = [key1.jwk, ecKey.jwk]
    statusCode = 200
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  function baseEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    return {
      CF_ACCESS_TEAM_DOMAIN: teamDomain,
      CF_ACCESS_AUD: "aud-123",
      ...overrides,
    }
  }

  function basePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    const now = Math.floor(Date.now() / 1000)
    return {
      iss: teamDomain,
      aud: ["aud-123"],
      sub: "user-sub-1",
      email: "CS-Alice@Company.com",
      iat: now - 10,
      exp: now + 300,
      ...overrides,
    }
  }

  describe("verifyCfAccessJwt", () => {
    it("verifies a valid RS256 JWT with aud array and normalizes email", async () => {
      const payload = basePayload({ email: "  CS-Alice@Company.com  " })
      const token = signJwt(payload, key1)
      const identity = await verifyCfAccessJwt(token, baseEnv())
      expect(identity).toEqual({
        email: "cs-alice@company.com",
        sub: "user-sub-1",
        iss: teamDomain,
        aud: ["aud-123"],
        exp: payload.exp,
      })
      expect(certsHits).toBe(1)
    })

    it("accepts string aud matching a single trimmed CF_ACCESS_AUD value", async () => {
      const payload = basePayload({ aud: "aud-456" })
      const token = signJwt(payload, key1)
      const identity = await verifyCfAccessJwt(token, baseEnv({ CF_ACCESS_AUD: "  aud-456  " }))
      expect(identity?.email).toBe("cs-alice@company.com")
      expect(identity?.aud).toBe("aud-456")
      expect(await verifyCfAccessJwt(token, baseEnv({ CF_ACCESS_AUD: "aud-123, aud-456" }))).toBeNull()
    })

    it("normalizes trailing slashes when comparing iss against CF_ACCESS_TEAM_DOMAIN", async () => {
      const payload = basePayload({ iss: `${teamDomain}/` })
      const token = signJwt(payload, key1)
      const identity = await verifyCfAccessJwt(token, baseEnv({ CF_ACCESS_TEAM_DOMAIN: `${teamDomain}///` }))
      expect(identity?.email).toBe("cs-alice@company.com")
    })

    it("verifies a valid ES256 JWT with EC P-256 JWK", async () => {
      const payload = basePayload()
      const token = signJwt(payload, ecKey)
      const identity = await verifyCfAccessJwt(token, baseEnv())
      expect(identity?.email).toBe("cs-alice@company.com")
      expect(identity?.sub).toBe("user-sub-1")
    })

    it("accepts exp and nbf within the 30 second clock skew window", async () => {
      const now = Math.floor(Date.now() / 1000)
      const token = signJwt(basePayload({ exp: now - 15, nbf: now + 15 }), key1)
      const identity = await verifyCfAccessJwt(token, baseEnv())
      expect(identity?.email).toBe("cs-alice@company.com")
      expect(identity?.nbf).toBe(now + 15)
    })

    it("returns null when CF_ACCESS_TEAM_DOMAIN or CF_ACCESS_AUD is missing", async () => {
      const token = signJwt(basePayload(), key1)
      expect(await verifyCfAccessJwt(token, { CF_ACCESS_AUD: "aud-123" })).toBeNull()
      expect(await verifyCfAccessJwt(token, { CF_ACCESS_TEAM_DOMAIN: teamDomain })).toBeNull()
      expect(await verifyCfAccessJwt(token, baseEnv({ CF_ACCESS_AUD: "   " }))).toBeNull()
      expect(certsHits).toBe(0)
    })

    it("rejects tampered payload, expired exp, future nbf, wrong iss, wrong aud, alg:none, and missing email", async () => {
      const now = Math.floor(Date.now() / 1000)
      const valid = signJwt(basePayload(), key1)
      const [hdr, , sig] = valid.split(".")
      const tampered = `${hdr}.${b64url(JSON.stringify(basePayload({ email: "evil@company.com" })))}.${sig}`

      const expired = signJwt(basePayload({ exp: now - 31 }), key1)
      const futureNbf = signJwt(basePayload({ nbf: now + 31 }), key1)
      const wrongIss = signJwt(basePayload({ iss: "https://other.cloudflareaccess.com" }), key1)
      const wrongAudArr = signJwt(basePayload({ aud: ["other-aud"] }), key1)
      const wrongAudStr = signJwt(basePayload({ aud: "other-aud" }), key1)
      const algNone = signJwt(basePayload(), key1, { alg: "none" })
      const algHs256 = signJwt(basePayload(), key1, { alg: "HS256" })
      const noEmail = signJwt(basePayload({ email: undefined }), key1)
      const blankEmail = signJwt(basePayload({ email: "   " }), key1)
      const noSub = signJwt(basePayload({ sub: undefined }), key1)
      const noKid = signJwt(basePayload(), key1, { kid: undefined })
      const wrongAlgForEcKey = signJwt(basePayload(), ecKey, { alg: "RS256" })

      const env = baseEnv()
      for (const bad of [
        "",
        "not-a-jwt",
        "a.b",
        "a.b.c.d",
        "$$$.$$$.$$$",
        tampered,
        expired,
        futureNbf,
        wrongIss,
        wrongAudArr,
        wrongAudStr,
        algNone,
        algHs256,
        noEmail,
        blankEmail,
        noSub,
        noKid,
        wrongAlgForEcKey,
      ]) {
        expect(await verifyCfAccessJwt(bad, env)).toBeNull()
      }
    })

    it("refetches once on key rotation and enforces a 10s cooldown for unknown kids", async () => {
      const env = baseEnv()
      const baseNow = Date.now()
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow)

      // Initial fetch for k1
      expect((await verifyCfAccessJwt(signJwt(basePayload(), key1), env))?.email).toBe("cs-alice@company.com")
      expect(certsHits).toBe(1)

      // Cached hit for k1
      expect((await verifyCfAccessJwt(signJwt(basePayload(), key1), env))?.email).toBe("cs-alice@company.com")
      expect(certsHits).toBe(1)

      // Rotate to k2 — triggers single forced refetch and succeeds
      activeKeys = [key1.jwk, key2.jwk]
      nowSpy.mockReturnValue(baseNow + 1_000)
      expect((await verifyCfAccessJwt(signJwt(basePayload(), key2), env))?.email).toBe("cs-alice@company.com")
      expect(certsHits).toBe(2)

      // Unknown kids inside 10s cooldown must NOT hit certs endpoint again
      nowSpy.mockReturnValue(baseNow + 5_000)
      expect(await verifyCfAccessJwt(signJwt(basePayload(), makeRsaKey("k-random-1")), env)).toBeNull()
      expect(await verifyCfAccessJwt(signJwt(basePayload(), makeRsaKey("k-random-2")), env)).toBeNull()
      expect(certsHits).toBe(2)

      // After 10s cooldown expires, refetch is allowed again
      nowSpy.mockReturnValue(baseNow + 11_001)
      expect(await verifyCfAccessJwt(signJwt(basePayload(), makeRsaKey("k-random-3")), env)).toBeNull()
      expect(certsHits).toBe(3)
    })

    it("refetches JWKS after the 1 hour TTL expires", async () => {
      const env = baseEnv()
      const baseNow = Date.now()
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow)

      expect((await verifyCfAccessJwt(signJwt(basePayload(), key1), env))?.email).toBe("cs-alice@company.com")
      expect(certsHits).toBe(1)

      nowSpy.mockReturnValue(baseNow + 3_600_001)
      expect((await verifyCfAccessJwt(signJwt(basePayload(), key1), env))?.email).toBe("cs-alice@company.com")
      expect(certsHits).toBe(2)
    })

    it("returns null gracefully when the certs endpoint responds with an error", async () => {
      statusCode = 500
      expect(await verifyCfAccessJwt(signJwt(basePayload(), key1), baseEnv())).toBeNull()
      expect(certsHits).toBe(1)
    })
  })

  describe("isCloudflareTunnelRequest", () => {
    it("returns true if any Cloudflare tunnel header is present", () => {
      expect(isCloudflareTunnelRequest({ "cf-access-jwt-assertion": "tok" })).toBe(true)
      expect(isCloudflareTunnelRequest({ "cf-connecting-ip": "203.0.113.1" })).toBe(true)
      expect(isCloudflareTunnelRequest({ "cf-ray": "abc-HKG" })).toBe(true)
      expect(isCloudflareTunnelRequest({ "cf-visitor": '{"scheme":"https"}' })).toBe(true)
      expect(isCloudflareTunnelRequest({ "CF-Ray": ["abc-HKG"] })).toBe(true)
    })

    it("returns false for empty, unrelated, or blank headers", () => {
      expect(isCloudflareTunnelRequest({})).toBe(false)
      expect(isCloudflareTunnelRequest({ host: "localhost:8787", "x-forwarded-for": "1.2.3.4" })).toBe(false)
      expect(isCloudflareTunnelRequest({ "cf-ray": undefined, "cf-connecting-ip": "   " })).toBe(false)
      expect(isCloudflareTunnelRequest({ "cf-ray": [""] })).toBe(false)
    })
  })

  describe("normalizeTeamDomain", () => {
    it("normalizes bare domains with https and strips trailing slashes", () => {
      expect(normalizeTeamDomain("team.cloudflareaccess.com/")).toBe("https://team.cloudflareaccess.com")
      expect(normalizeTeamDomain("https://team.cloudflareaccess.com///")).toBe("https://team.cloudflareaccess.com")
      expect(normalizeTeamDomain("  TEAM.cloudflareaccess.com  ")).toBe("https://team.cloudflareaccess.com")
    })

    it("preserves http:// only for loopback hosts for local testing", () => {
      expect(normalizeTeamDomain("http://127.0.0.1:8787")).toBe("http://127.0.0.1:8787")
      expect(normalizeTeamDomain("http://127.0.0.1:8787/")).toBe("http://127.0.0.1:8787")
      expect(normalizeTeamDomain("http://localhost:8787")).toBe("http://localhost:8787")
      expect(normalizeTeamDomain("http://[::1]:8787/")).toBe("http://[::1]:8787")
      expect(normalizeTeamDomain("http://team.cloudflareaccess.com")).toBeNull()
      expect(normalizeTeamDomain("http://example.com:8787")).toBeNull()
    })

    it("returns null for empty or invalid values", () => {
      expect(normalizeTeamDomain(undefined)).toBeNull()
      expect(normalizeTeamDomain("")).toBeNull()
      expect(normalizeTeamDomain("   ")).toBeNull()
      expect(normalizeTeamDomain("ftp://team.cloudflareaccess.com")).toBeNull()
      expect(normalizeTeamDomain("https://team.cloudflareaccess.com/path")).toBeNull()
      expect(normalizeTeamDomain("not a domain")).toBeNull()
    })
  })
})
