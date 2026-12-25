import crypto from "node:crypto"

export interface CfAccessIdentity {
  email: string // trimmed + lowercased
  sub: string
  iss: string
  aud: string | string[]
  exp: number
  nbf?: number
}

const JWKS_TTL_MS = 3_600_000
const JWKS_FETCH_TIMEOUT_MS = 5_000
const JWKS_REFETCH_COOLDOWN_MS = 10_000
const CLOCK_SKEW_SECONDS = 30
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/

const CF_TUNNEL_HEADERS = new Set([
  "cf-access-jwt-assertion",
  "cf-connecting-ip",
  "cf-ray",
  "cf-visitor",
])

interface JwksCacheEntry {
  keysByKid: Map<string, crypto.JsonWebKey>
  fetchedAt: number
  lastForcedRefetchAt: number
  inFlight: Promise<Map<string, crypto.JsonWebKey> | null> | null
}

const jwksCache = new Map<string, JwksCacheEntry>()

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function hasHeaderValue(value: string | string[] | undefined): boolean {
  if (typeof value === "string") return value.trim().length > 0
  if (Array.isArray(value)) return value.some((item) => item.trim().length > 0)
  return false
}

export function isCloudflareTunnelRequest(
  headers: Record<string, string | string[] | undefined>,
): boolean {
  for (const [key, value] of Object.entries(headers)) {
    if (CF_TUNNEL_HEADERS.has(key.toLowerCase()) && hasHeaderValue(value)) {
      return true
    }
  }
  return false
}

export function normalizeTeamDomain(raw: string | undefined): string | null {
  if (!raw) return null
  const stripped = raw.trim().replace(/\/+$/, "")
  if (!stripped) return null
  if (stripped.includes("://") && !/^https?:\/\//i.test(stripped)) return null
  const candidate = /^https?:\/\//i.test(stripped) ? stripped : `https://${stripped}`
  let url: URL
  try {
    url = new URL(candidate)
  } catch {
    return null
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null
  if (url.username !== "" || url.password !== "") return null
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") return null
  return url.origin
}

export function clearJwksCache(): void {
  jwksCache.clear()
}

function parseExpectedAudiences(raw: string | undefined): Set<string> {
  if (!raw) return new Set()
  return new Set(
    raw
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0),
  )
}

function audienceMatches(aud: unknown, expected: Set<string>): aud is string | string[] {
  if (typeof aud === "string") {
    return aud.length > 0 && expected.has(aud)
  }
  if (Array.isArray(aud)) {
    return aud.every((entry) => typeof entry === "string") && aud.some((entry) => expected.has(entry))
  }
  return false
}

function decodeJsonSegment(segment: string): Record<string, unknown> | null {
  if (!BASE64URL_RE.test(segment)) return null
  try {
    const parsed: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"))
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function refreshJwks(
  teamDomain: string,
  entry: JwksCacheEntry,
): Promise<Map<string, crypto.JsonWebKey> | null> {
  const task = (async (): Promise<Map<string, crypto.JsonWebKey> | null> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), JWKS_FETCH_TIMEOUT_MS)
    try {
      const response = await fetch(`${teamDomain}/cdn-cgi/access/certs`, {
        signal: controller.signal,
        headers: { accept: "application/json" },
      })
      if (!response.ok) return null
      const body: unknown = await response.json()
      if (!isRecord(body) || !Array.isArray(body.keys)) return null
      const nextKeys = new Map<string, crypto.JsonWebKey>()
      for (const rawKey of body.keys) {
        if (!isRecord(rawKey)) continue
        if (typeof rawKey.kid !== "string" || rawKey.kid.length === 0) continue
        if (rawKey.use !== undefined && rawKey.use !== "sig") continue
        nextKeys.set(rawKey.kid, rawKey as unknown as crypto.JsonWebKey)
      }
      if (jwksCache.get(teamDomain) === entry) {
        entry.keysByKid = nextKeys
        entry.fetchedAt = Date.now()
      }
      return nextKeys
    } catch {
      return null
    } finally {
      clearTimeout(timer)
      if (jwksCache.get(teamDomain) === entry) {
        entry.inFlight = null
      }
    }
  })()
  entry.inFlight = task
  return task
}

async function getJwkForKid(teamDomain: string, kid: string): Promise<crypto.JsonWebKey | null> {
  const now = Date.now()
  let entry = jwksCache.get(teamDomain)
  if (!entry) {
    entry = {
      keysByKid: new Map(),
      fetchedAt: 0,
      lastForcedRefetchAt: 0,
      inFlight: null,
    }
    jwksCache.set(teamDomain, entry)
  }

  const isFresh = entry.fetchedAt > 0 && now - entry.fetchedAt < JWKS_TTL_MS
  if (isFresh) {
    const cached = entry.keysByKid.get(kid)
    if (cached) return cached
    if (entry.inFlight) {
      const awaited = await entry.inFlight
      return awaited?.get(kid) ?? null
    }
    if (now - entry.lastForcedRefetchAt < JWKS_REFETCH_COOLDOWN_MS) {
      return null
    }
    entry.lastForcedRefetchAt = now
    const refreshed = await refreshJwks(teamDomain, entry)
    return refreshed?.get(kid) ?? null
  }

  const refreshed = await (entry.inFlight ?? refreshJwks(teamDomain, entry))
  return refreshed?.get(kid) ?? null
}

function verifySignature(
  alg: "RS256" | "ES256",
  signingInput: Buffer,
  signature: Buffer,
  jwk: crypto.JsonWebKey,
): boolean {
  if (jwk.alg !== undefined && jwk.alg !== alg) return false
  try {
    if (alg === "RS256") {
      if (jwk.kty !== "RSA") return false
      const publicKey = crypto.createPublicKey({ key: jwk, format: "jwk" })
      if (publicKey.asymmetricKeyType !== "rsa") return false
      return crypto.verify("RSA-SHA256", signingInput, publicKey, signature)
    }
    if (jwk.kty !== "EC" || jwk.crv !== "P-256") return false
    const publicKey = crypto.createPublicKey({ key: jwk, format: "jwk" })
    if (publicKey.asymmetricKeyType !== "ec") return false
    return crypto.verify("sha256", signingInput, { key: publicKey, dsaEncoding: "ieee-p1363" }, signature)
  } catch {
    return false
  }
}

export async function verifyCfAccessJwt(
  token: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CfAccessIdentity | null> {
  const teamDomain = normalizeTeamDomain(env.CF_ACCESS_TEAM_DOMAIN)
  const expectedAudiences = parseExpectedAudiences(env.CF_ACCESS_AUD)
  if (!teamDomain || expectedAudiences.size === 0) return null
  if (typeof token !== "string" || token.length === 0) return null

  const parts = token.split(".")
  if (parts.length !== 3) return null
  const [headerB64, payloadB64, sigB64] = parts
  if (!headerB64 || !payloadB64 || !sigB64 || !BASE64URL_RE.test(sigB64)) return null

  const header = decodeJsonSegment(headerB64)
  if (!header) return null
  const alg = header.alg
  if (alg !== "RS256" && alg !== "ES256") return null
  const kid = header.kid
  if (typeof kid !== "string" || kid.length === 0) return null

  const payload = decodeJsonSegment(payloadB64)
  if (!payload) return null

  if (typeof payload.iss !== "string" || normalizeTeamDomain(payload.iss) !== teamDomain) return null
  if (!audienceMatches(payload.aud, expectedAudiences)) return null

  const nowSec = Math.floor(Date.now() / 1000)
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) return null
  if (payload.exp + CLOCK_SKEW_SECONDS <= nowSec) return null
  if (payload.nbf !== undefined) {
    if (typeof payload.nbf !== "number" || !Number.isFinite(payload.nbf)) return null
    if (payload.nbf - CLOCK_SKEW_SECONDS > nowSec) return null
  }

  if (typeof payload.email !== "string") return null
  const email = payload.email.trim().toLowerCase()
  if (email.length === 0) return null
  if (typeof payload.sub !== "string" || payload.sub.length === 0) return null

  const jwk = await getJwkForKid(teamDomain, kid)
  if (!jwk) return null

  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, "utf8")
  const signature = Buffer.from(sigB64, "base64url")
  if (!verifySignature(alg, signingInput, signature, jwk)) return null

  const identity: CfAccessIdentity = {
    email,
    sub: payload.sub,
    iss: payload.iss,
    aud: payload.aud,
    exp: payload.exp,
  }
  if (payload.nbf !== undefined) {
    identity.nbf = payload.nbf
  }
  return identity
}
