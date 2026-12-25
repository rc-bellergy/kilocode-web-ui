import path from "node:path"
import { fileURLToPath } from "node:url"
import cookieParser from "cookie-parser"
import express from "express"
import type { Express } from "express"
import {
  attachPrincipal,
  authRoutes,
  healthHandler,
  isSecureRequest,
  requireAdmin,
  requireAuth,
  requireSameOrigin,
} from "./auth.js"
import { favouritesRouter } from "./favourites.js"
import { ipAllowlist, parseAllowlist } from "./ipAllowlist.js"
import { jevRouter } from "./jev.js"
import { proxyHandler } from "./proxy.js"
import { settingsRouter } from "./settings.js"

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "object-src 'none'",
].join("; ")

export function createApp(): Express {
  const app = express()
  app.disable("x-powered-by")

  // Baseline security headers on every response (SPA + API).
  app.use((req, res, next) => {
    res.setHeader("X-Frame-Options", "DENY")
    res.setHeader("X-Content-Type-Options", "nosniff")
    res.setHeader("Referrer-Policy", "no-referrer")
    res.setHeader("Content-Security-Policy", CONTENT_SECURITY_POLICY)
    if (isSecureRequest(req)) {
      res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
    }
    next()
  })

  // IP allowlist first, before everything (health, auth, proxy, SPA included).
  // Parsed here so tests can rebuild the app with a different ALLOWED_IPS.
  const allow = parseAllowlist(process.env.ALLOWED_IPS)
  if (allow) app.use(ipAllowlist(allow))

  app.use(cookieParser())
  app.use("/api", (_req, res, next) => {
    res.setHeader("Cache-Control", "no-store")
    next()
  })
  app.use("/api", requireSameOrigin)
  app.use("/api", attachPrincipal)

  // Health + auth (JSON bodies); everything else under /api needs a session.
  app.get("/api/health", healthHandler)
  const authRouter = express.Router()
  authRoutes(authRouter)
  app.use("/api/auth", express.json({ limit: "1mb" }), authRouter)
  app.use("/api", requireAuth)

  // kilo-web's own JSON storage (model favourites); auth-gated like /api/kilo.
  app.use("/api/favourites", express.json({ limit: "256kb" }), favouritesRouter)

  // kilo-web's own JSON storage (app settings incl. the jev analysis config);
  // admin-only, next to favourites and before the raw-proxy catch-all.
  app.use("/api/settings", requireAdmin, express.json({ limit: "256kb" }), settingsRouter)

  // Jev risk classification for command permissions (JSON bodies, admin-only,
  // before the raw-proxy catch-all).
  app.use("/api/jev", requireAdmin, express.json({ limit: "64kb" }), jevRouter)

  // Proxy to kilo serve. Raw body parser so any content type passes through untouched.
  app.use("/api/kilo", express.raw({ type: "*/*", limit: "25mb" }), proxyHandler)

  // Static SPA (production). In dev, Vite serves the frontend itself.
  const webDist = path.join(__dirname, "..", "..", "web", "dist")
  app.use(express.static(webDist))
  app.use((req, res, next) => {
    if (req.method !== "GET" || req.path.startsWith("/api")) return next()
    res.sendFile(path.join(webDist, "index.html"), (err) => {
      if (err) next()
    })
  })
  return app
}
