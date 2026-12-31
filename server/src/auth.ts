import crypto from "node:crypto"
import type { NextFunction, Request, Response } from "express"
import { resolveEmailPrincipal } from "./access.js"
import type { Principal } from "./access.js"
import { isCloudflareTunnelRequest, verifyCfAccessJwt } from "./cfAccess.js"
import { kilo } from "./kilo.js"

declare global {
  namespace Express {
    interface Request {
      principal?: Principal
      forbiddenEmail?: string
      cfTunnelRequest?: boolean
    }
  }
}

const COOKIE_NAME = "kw_session"
const CF_ACCESS_LOGOUT_PATH = "/cdn-cgi/access/logout"
const DEFAULT_SESSION_TTL_MS = 24 * 60 * 60 * 1000 // 24 hours
const MAX_ACTIVE_SESSIONS = 1_000

/**
 * Resolve the configured web password. In production (`NODE_ENV=production`),
 * KILO_WEB_PASSWORD must be explicitly configured — fail closed instead of
 * falling back to the dev default `"kilo"`.
 */
export function resolveWebPassword(env: NodeJS.ProcessEnv = process.env): string | null {
  const configured = env.KILO_WEB_PASSWORD
  if (configured && configured.length > 0) return configured
  if (env.NODE_ENV === "production") return null
  return "kilo"
}

/** Fail-closed startup guard: refuse to boot in production without KILO_WEB_PASSWORD. */
export function assertAuthConfig(env: NodeJS.ProcessEnv = process.env): void {
  if (!resolveWebPassword(env)) {
    throw new Error("KILO_WEB_PASSWORD must be set when NODE_ENV=production")
  }
}

function sessionTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const hours = Number(env.SESSION_TTL_HOURS)
  if (Number.isFinite(hours) && hours > 0) return Math.floor(hours * 60 * 60 * 1000)
  return DEFAULT_SESSION_TTL_MS
}

if (!process.env.KILO_WEB_PASSWORD && process.env.NODE_ENV !== "production") {
  console.warn('[auth] KILO_WEB_PASSWORD is not set; using default password "kilo". Set it in production!')
}

// Random per-start signing key: restarting the backend invalidates sessions (by design).
const hmacKey = crypto.randomBytes(32)

// In-memory active session registry (sid -> expiry timestamp) so logout can
// revoke tokens server-side immediately instead of waiting for expiry.
const activeSessions = new Map<string, number>()

function pruneExpiredSessions(now = Date.now()): void {
  for (const [sid, exp] of activeSessions) {
    if (exp <= now) activeSessions.delete(sid)
  }
}

function sign(payload: string): string {
  return crypto.createHmac("sha256", hmacKey).update(payload).digest("base64url")
}

interface VerifiedPayload {
  sid: string
  exp: number
}

function parseVerifiedToken(token: string | undefined): VerifiedPayload | null {
  if (!token) return null
  const dot = token.lastIndexOf(".")
  if (dot <= 0) return null
  const payload = token.slice(0, dot)
  const sig = token.slice(dot + 1)
  const expected = sign(payload)
  const a = Buffer.from(sig)
  const b = Buffer.from(expected)
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { sid?: unknown; exp?: unknown }
    if (typeof data.sid !== "string" || !data.sid || typeof data.exp !== "number") return null
    return { sid: data.sid, exp: data.exp }
  } catch {
    return null
  }
}

export function makeToken(expiredMsAgo = 0): string {
  const now = Date.now()
  const exp = now + sessionTtlMs() - expiredMsAgo
  const sid = crypto.randomBytes(16).toString("base64url")
  if (exp > now) {
    pruneExpiredSessions(now)
    while (activeSessions.size >= MAX_ACTIVE_SESSIONS) {
      const oldest = activeSessions.keys().next().value
      if (oldest === undefined) break
      activeSessions.delete(oldest)
    }
    activeSessions.set(sid, exp)
  }
  const payload = Buffer.from(JSON.stringify({ sid, exp })).toString("base64url")
  return `${payload}.${sign(payload)}`
}

export function verifyToken(token: string | undefined): boolean {
  const data = parseVerifiedToken(token)
  if (!data) return false
  const now = Date.now()
  if (data.exp <= now) {
    activeSessions.delete(data.sid)
    return false
  }
  const storedExp = activeSessions.get(data.sid)
  if (storedExp === undefined) return false
  if (storedExp <= now) {
    activeSessions.delete(data.sid)
    return false
  }
  return true
}

/** Revoke a session token server-side so replays fail immediately. */
export function revokeToken(token: string | undefined): boolean {
  const data = parseVerifiedToken(token)
  if (!data) return false
  return activeSessions.delete(data.sid)
}

/** Test hook: clear all server-side active sessions. */
export function clearActiveSessions(): void {
  activeSessions.clear()
}

export function passwordMatches(input: unknown, env: NodeJS.ProcessEnv = process.env): boolean {
  if (typeof input !== "string") return false
  const expected = resolveWebPassword(env)
  if (!expected) return false
  const a = Buffer.from(input)
  const b = Buffer.from(expected)
  if (a.length !== b.length) {
    // still compare to keep timing roughly constant
    crypto.timingSafeEqual(b, b)
    return false
  }
  return crypto.timingSafeEqual(a, b)
}

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value
  return raw?.split(",")[0]?.trim() || undefined
}

export function isSecureRequest(req: Request): boolean {
  if (process.env.COOKIE_SECURE === "1") return true
  if (process.env.COOKIE_SECURE === "0") return false
  const proto = firstHeaderValue(req.headers["x-forwarded-proto"])?.toLowerCase()
  return Boolean(req.secure || proto === "https")
}

function cookieOptsFor(req: Request) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: isSecureRequest(req),
    path: "/",
    maxAge: sessionTtlMs(),
  }
}

function parseExtraAllowedHosts(raw: string | undefined): Set<string> {
  const hosts = new Set<string>()
  if (!raw) return hosts
  for (const item of raw.split(",")) {
    const trimmed = item.trim()
    if (!trimmed) continue
    try {
      hosts.add(trimmed.includes("://") ? new URL(trimmed).host.toLowerCase() : trimmed.toLowerCase())
    } catch {
      /* ignore malformed entry */
    }
  }
  return hosts
}

// In-memory login rate limit (P1-1): per IP + global buckets of failures.
// A single backend instance per process by design; resets on restart.
const RATE_WINDOW_MS = 60_000
const RATE_MAX_FAILURES = 10

interface Bucket {
  failures: number
  windowStart: number
}

const ipBuckets = new Map<string, Bucket>()
const globalBucket: Bucket = { failures: 0, windowStart: 0 }

function bucketHit(bucket: Bucket): boolean {
  const now = Date.now()
  if (now - bucket.windowStart > RATE_WINDOW_MS) {
    bucket.failures = 0
    bucket.windowStart = now
  }
  return bucket.failures >= RATE_MAX_FAILURES
}

function bucketFail(bucket: Bucket): void {
  bucket.failures++
  if (!bucket.windowStart) bucket.windowStart = Date.now()
}

function clientKey(req: Request): string {
  return req.ip ?? req.socket?.remoteAddress ?? "unknown"
}

/** Test hook: clear the in-memory login rate-limit buckets. */
export function resetLoginRateLimit(): void {
  ipBuckets.clear()
  globalBucket.failures = 0
  globalBucket.windowStart = 0
}

function extractCfAccessJwt(req: Request): string {
  const raw = req.headers["cf-access-jwt-assertion"]
  if (typeof raw === "string") return raw.trim()
  if (Array.isArray(raw) && raw.length === 1) return raw[0].trim()
  return ""
}

export async function attachPrincipal(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const isTunnel = isCloudflareTunnelRequest(req.headers)
  req.cfTunnelRequest = isTunnel

  const cfJwt = extractCfAccessJwt(req)
  if (cfJwt) {
    const identity = await verifyCfAccessJwt(cfJwt)
    if (identity) {
      const principal = resolveEmailPrincipal(identity.email)
      if (principal) {
        req.principal = principal
      } else {
        req.forbiddenEmail = identity.email
      }
    }
    next()
    return
  }

  // Never fall back to local password cookies for Cloudflare tunnel traffic.
  if (isTunnel) {
    next()
    return
  }

  if (verifyToken(req.cookies?.[COOKIE_NAME])) {
    req.principal = {
      authMethod: "password",
      email: null,
      role: "admin",
      projects: "*",
      agents: "*",
    }
  }
  next()
}

export function authRoutes(app: import("express-serve-static-core").Router) {
  app.post("/login", (req: Request, res: Response) => {
    if (req.cfTunnelRequest) {
      res.status(403).json({ error: "Password login is disabled for Cloudflare Access requests" })
      return
    }
    const ip = clientKey(req)
    const ipBucket = ipBuckets.get(ip) ?? { failures: 0, windowStart: 0 }
    if (bucketHit(ipBucket) || bucketHit(globalBucket)) {
      ipBuckets.set(ip, ipBucket)
      res.status(429).json({ error: "Too many attempts; try again in a minute" })
      return
    }
    if (!passwordMatches((req.body as { password?: unknown } | undefined)?.password)) {
      bucketFail(ipBucket)
      ipBuckets.set(ip, ipBucket)
      bucketFail(globalBucket)
      res.status(401).json({ error: "Invalid password" })
      return
    }
    ipBuckets.delete(ip)
    res.cookie(COOKIE_NAME, makeToken(), cookieOptsFor(req))
    res.json({ ok: true })
  })

  app.post("/logout", (req: Request, res: Response) => {
    revokeToken(req.cookies?.[COOKIE_NAME])
    res.clearCookie(COOKIE_NAME, {
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      secure: isSecureRequest(req),
    })
    if (req.principal?.authMethod === "cf-access" || req.cfTunnelRequest) {
      res.json({ ok: true, logoutUrl: CF_ACCESS_LOGOUT_PATH })
      return
    }
    res.json({ ok: true })
  })

  app.get("/session", (req: Request, res: Response) => {
    if (req.forbiddenEmail) {
      res.status(403).json({ authenticated: false, forbiddenEmail: req.forbiddenEmail })
      return
    }
    if (req.principal) {
      res.json({
        authenticated: true,
        authMethod: req.principal.authMethod,
        email: req.principal.email,
        role: req.principal.role,
        agents: req.principal.agents,
        forbiddenEmail: null,
      })
      return
    }
    if (req.cfTunnelRequest) {
      res.status(401).json({ authenticated: false, cfAccessRequired: true })
      return
    }
    res.json({ authenticated: false })
  })
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"])

/**
 * Block cross-origin browser writes (CSRF / DNS rebinding / sibling-subdomain
 * SameSite=Lax requests). Non-browser CLI clients without Origin/Sec-Fetch-Site
 * continue to work when bound to loopback.
 */
export function requireSameOrigin(req: Request, res: Response, next: NextFunction) {
  if (SAFE_METHODS.has(req.method.toUpperCase())) return next()

  const origin = firstHeaderValue(req.headers.origin)
  if (origin) {
    let originHost: string
    try {
      originHost = new URL(origin).host.toLowerCase()
    } catch {
      res.status(403).json({ error: "Cross-origin request blocked" })
      return
    }
    const allowed = parseExtraAllowedHosts(process.env.ALLOWED_ORIGINS)
    const host = firstHeaderValue(req.headers.host)?.toLowerCase()
    const fwdHost = firstHeaderValue(req.headers["x-forwarded-host"])?.toLowerCase()
    if (host) allowed.add(host)
    if (fwdHost) allowed.add(fwdHost)
    if (!originHost || !allowed.has(originHost)) {
      res.status(403).json({ error: "Cross-origin request blocked" })
      return
    }
    return next()
  }

  const fetchSite = firstHeaderValue(req.headers["sec-fetch-site"])?.toLowerCase()
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    res.status(403).json({ error: "Cross-origin request blocked" })
    return
  }

  next()
}

/** Require a valid principal for everything under /api (auth and health are handled before this). */
export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  if (req.path === "/auth/login" || req.path === "/health") return next()
  if (req.forbiddenEmail) {
    res.status(403).json({ authenticated: false, forbiddenEmail: req.forbiddenEmail })
    return
  }
  if (req.principal) return next()
  res.status(401).json({ error: "Not authenticated" })
}

/** Require an admin principal. */
export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (req.principal?.role === "admin") return next()
  res.status(403).json({ error: "Admin access required" })
}

export function healthHandler(req: Request, res: Response) {
  // Anonymous and non-admin callers only learn whether kilo is ready (P1-2);
  // internal URL and error details stay behind an admin principal. Also re-kick a stalled attach.
  if (req.principal?.role !== "admin") {
    res.json({ kilo: { ready: kilo.status.ready } })
    return
  }
  kilo.retryNow()
  res.json({ kilo: kilo.status })
}
