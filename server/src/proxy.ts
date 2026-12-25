import { Readable } from "node:stream"
import type { Request, Response } from "express"
import {
  computeSessionAccess,
  getTriageSession,
  isPathInsideProject,
  isProjectAllowed,
  lookupTriageSession,
  normalizeProjectPath,
  registerTriageSession,
  removeTriageSession,
  resolveEmailPrincipal,
  type Principal,
} from "./access.js"
import { kilo, type KiloTarget } from "./kilo.js"

const HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
])

const STRIPPED_UPSTREAM_HEADERS = new Set([
  "set-cookie",
  "cache-control",
  "content-security-policy",
  "x-frame-options",
  "x-content-type-options",
  "referrer-policy",
  "strict-transport-security",
])

/**
 * requestID -> key of the target that last listed it (permission/question
 * fan-out). Replies are routed there first; a wrong/unknown id falls through
 * to every target until one answers with something other than 404.
 */
const requestSources = new Map<string, string>()
const requestPaths = new Map<string, "/permission" | "/question">()

/** FIFO cache of sessionID -> normalized directory (max 10,000 entries). */
const MAX_SESSION_CACHE = 10_000
const sessionDirectories = new Map<string, string>()

/** FIFO cache of questionID -> sessionID (max 10,000 entries). */
const questionSessions = new Map<string, string>()

/** Short timeout for fan-out merges and directory lookups: never streams. */
const MERGE_TIMEOUT_MS = 10_000

const SESSION_MESSAGES_RE = /^\/session\/([^/]+)\/message$/
const SESSION_PROMPT_RE = /^\/session\/([^/]+)\/prompt_async$/
const SESSION_ABORT_RE = /^\/session\/([^/]+)\/abort$/
const SESSION_ID_RE = /^\/session\/([^/]+)$/
const QUESTION_ACTION_RE = /^\/question\/([^/]+)\/(reply|reject)$/
const PERMISSION_REPLY_RE = /^\/permission\/([^/]+)\/reply$/
const REQUEST_ID_RE = /^\/(permission|question)\/([^/]+)/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function setBoundedFifo(map: Map<string, string>, key: string, value: string): void {
  if (!key || !value) return
  if (!map.has(key)) {
    while (map.size >= MAX_SESSION_CACHE) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
    }
  }
  map.set(key, value)
}

function cacheSessionDirectory(sessionID: string, directory: unknown): void {
  if (!sessionID || typeof directory !== "string") return
  const normalized = normalizeProjectPath(directory)
  if (!normalized) return
  setBoundedFifo(sessionDirectories, sessionID, normalized)
}

export function clearProxyCaches(): void {
  requestSources.clear()
  requestPaths.clear()
  sessionDirectories.clear()
  questionSessions.clear()
}

type SessionDirectoryLookup =
  | { status: "ok"; directory: string }
  | { status: "not_found" }
  | { status: "error" }

async function lookupSessionDirectory(
  target: KiloTarget,
  sessionID: string,
  _env: NodeJS.ProcessEnv = process.env,
): Promise<SessionDirectoryLookup> {
  if (!sessionID) return { status: "not_found" }
  const cached = sessionDirectories.get(sessionID)
  if (cached) return { status: "ok", directory: cached }

  try {
    const auth = target.authHeader()
    const upstream = await fetch(`${target.url}/session/${encodeURIComponent(sessionID)}`, {
      headers: auth ? { authorization: auth } : {},
      signal: AbortSignal.timeout(MERGE_TIMEOUT_MS),
    })
    if (upstream.status === 404) return { status: "not_found" }
    if (!upstream.ok) return { status: "error" }
    const data: unknown = await upstream.json()
    if (!isRecord(data) || typeof data.directory !== "string") return { status: "error" }
    const normalized = normalizeProjectPath(data.directory)
    if (!normalized) return { status: "error" }
    cacheSessionDirectory(sessionID, normalized)
    return { status: "ok", directory: normalized }
  } catch {
    return { status: "error" }
  }
}

export async function resolveSessionDirectory(
  target: KiloTarget,
  sessionID: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const result = await lookupSessionDirectory(target, sessionID, env)
  return result.status === "ok" ? result.directory : null
}

export function proxyHandler(req: Request, res: Response): void {
  const principal = req.principal
  if (!principal) {
    res.status(401).json({ error: "Not authenticated" })
    return
  }

  const parsedUrl = parseUrl(req.url)
  const pathname = parsedUrl.pathname
  const method = req.method.toUpperCase()

  // SSE first: when kilo is not ready the EventSource must be held open (a
  // non-200 response makes browsers close the stream permanently instead of
  // reconnecting). pipeSse waits for kilo to recover — except member requests
  // with disallowed ?directory=, which are rejected immediately with 403.
  if (pathname === "/event") {
    if (method !== "GET") {
      res.status(403).json({ error: "Forbidden" })
      return
    }
    let upstreamUrl = req.url
    let pinnedDirectory: string | null = null
    if (principal.role === "member") {
      const dirParam = singleQueryParam(parsedUrl, "directory")
      if (dirParam.multiple || (dirParam.present && !isProjectAllowed(principal, dirParam.value))) {
        res.status(403).json({ error: "Forbidden" })
        return
      }
      if (dirParam.present && dirParam.value !== null) {
        pinnedDirectory = normalizeProjectPath(dirParam.value)
        upstreamUrl = withQueryParams(parsedUrl, { directory: pinnedDirectory })
      }
    }
    void pipeSse(req, res, principal, upstreamUrl, pinnedDirectory)
    return
  }

  // Member permission shortcuts and allowlist check happen before touching upstream.
  if (principal.role === "member") {
    if (method === "GET" && pathname === "/permission") {
      res.status(200).json([])
      return
    }
    if (method === "POST" && PERMISSION_REPLY_RE.test(pathname)) {
      res.status(403).json({ error: "Forbidden" })
      return
    }
    if (!isMemberAllowedRoute(method, pathname)) {
      res.status(403).json({ error: "Forbidden" })
      return
    }
  }

  const targets = kilo.readyTargets()
  if (targets.length === 0) {
    res.status(503).json({ error: "kilo server is not ready" })
    return
  }

  if (method === "GET" && pathname === "/project") {
    if (principal.role === "member") {
      void handleMemberProjects(targets[0], req, res, principal)
    } else {
      void proxyRequest(targets[0], req, res)
    }
    return
  }

  if (method === "GET" && pathname === "/experimental/session") {
    void handleSessionList(targets[0], req, res, principal, parsedUrl, false)
    return
  }

  if (method === "GET" && pathname === "/session") {
    void handleSessionList(targets[0], req, res, principal, parsedUrl, true)
    return
  }

  if (method === "POST" && pathname === "/session") {
    void handleCreateSession(targets[0], req, res, principal, parsedUrl)
    return
  }

  if (method === "GET" && pathname === "/session/status") {
    void mergeStatuses(req, res, targets, principal, parsedUrl)
    return
  }

  let match = SESSION_MESSAGES_RE.exec(pathname)
  if (match && method === "GET") {
    const sessionID = decodePathSegment(match[1])
    if (!sessionID) {
      res.status(400).json({ error: "invalid session id" })
      return
    }
    void handleSessionMessages(targets[0], req, res, principal, sessionID, parsedUrl)
    return
  }

  match = SESSION_PROMPT_RE.exec(pathname)
  if (match && method === "POST") {
    const sessionID = decodePathSegment(match[1])
    if (!sessionID) {
      res.status(400).json({ error: "invalid session id" })
      return
    }
    void handlePromptAsync(targets[0], req, res, principal, sessionID, parsedUrl)
    return
  }

  match = SESSION_ABORT_RE.exec(pathname)
  if (match && method === "POST") {
    const sessionID = decodePathSegment(match[1])
    if (!sessionID) {
      res.status(400).json({ error: "invalid session id" })
      return
    }
    void handleAbortSession(targets[0], req, res, principal, sessionID, parsedUrl)
    return
  }

  match = SESSION_ID_RE.exec(pathname)
  if (match && method === "GET") {
    const sessionID = decodePathSegment(match[1])
    if (!sessionID) {
      res.status(400).json({ error: "invalid session id" })
      return
    }
    void handleGetSession(targets[0], req, res, principal, sessionID, parsedUrl)
    return
  }

  if (match && method === "DELETE") {
    const sessionID = decodePathSegment(match[1])
    if (!sessionID) {
      res.status(400).json({ error: "invalid session id" })
      return
    }
    void handleDeleteSession(targets[0], req, res, principal, sessionID, parsedUrl)
    return
  }

  if (method === "GET" && pathname === "/file/content") {
    void handleFileContent(targets[0], req, res, principal, parsedUrl)
    return
  }

  if (method === "GET" && pathname === "/agent") {
    void handleAgentList(targets[0], req, res, principal, parsedUrl)
    return
  }

  if (method === "GET" && pathname === "/provider") {
    void handleProviderList(targets[0], req, res, principal, parsedUrl)
    return
  }

  // Per-process state (pending permissions/questions, busy statuses) lives in
  // EACH serve process, not the shared database: merge across all targets so
  // sessions owned by another VS Code window still surface here.
  if (method === "GET" && (pathname === "/permission" || pathname === "/question")) {
    void mergePendingLists(req, res, targets, pathname, principal, parsedUrl)
    return
  }

  match = QUESTION_ACTION_RE.exec(pathname)
  if (match && method === "POST") {
    const questionID = decodePathSegment(match[1])
    if (!questionID) {
      res.status(400).json({ error: "invalid question id" })
      return
    }
    void handleQuestionAction(req, res, targets, questionID, principal, parsedUrl)
    return
  }

  // Admin-only fallback for remaining non-GET permission/question routes.
  const idMatch = REQUEST_ID_RE.exec(pathname)
  if (idMatch && method !== "GET") {
    if (principal.role === "member") {
      res.status(403).json({ error: "Forbidden" })
      return
    }
    void routeRequestById(req, res, targets, idMatch[2])
    return
  }

  if (principal.role === "member") {
    res.status(403).json({ error: "Forbidden" })
    return
  }

  void proxyRequest(targets[0], req, res)
}

function isMemberAllowedRoute(method: string, pathname: string): boolean {
  if (method === "GET") {
    return (
      pathname === "/project" ||
      pathname === "/experimental/session" ||
      pathname === "/session" ||
      pathname === "/session/status" ||
      pathname === "/file/content" ||
      pathname === "/agent" ||
      pathname === "/provider" ||
      pathname === "/question" ||
      SESSION_MESSAGES_RE.test(pathname) ||
      SESSION_ID_RE.test(pathname)
    )
  }
  if (method === "POST") {
    return (
      pathname === "/session" ||
      SESSION_PROMPT_RE.test(pathname) ||
      SESSION_ABORT_RE.test(pathname) ||
      QUESTION_ACTION_RE.test(pathname)
    )
  }
  if (method === "DELETE") {
    return SESSION_ID_RE.test(pathname)
  }
  return false
}

// ------------------------------------------------------------------ URL utils

function parseUrl(url: string | undefined): URL {
  try {
    return new URL(url ?? "/", "http://kilo")
  } catch {
    return new URL("/", "http://kilo")
  }
}

function decodePathSegment(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw)
    if (!decoded || decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\") || decoded.includes("\0")) {
      return null
    }
    return decoded
  } catch {
    return null
  }
}

function singleQueryParam(
  url: URL,
  name: string,
): { present: boolean; value: string | null; multiple: boolean } {
  const all = url.searchParams.getAll(name)
  if (all.length === 0) return { present: false, value: null, multiple: false }
  if (all.length > 1) return { present: true, value: null, multiple: true }
  return { present: true, value: all[0], multiple: false }
}

function withQueryParams(url: URL, updates: Record<string, string | null>, pathnameOverride?: string): string {
  const params = new URLSearchParams(url.searchParams)
  for (const [key, value] of Object.entries(updates)) {
    if (value === null) params.delete(key)
    else params.set(key, value)
  }
  const search = params.toString()
  return `${pathnameOverride ?? url.pathname}${search ? `?${search}` : ""}`
}

function parseJsonBody(req: Request): Record<string, unknown> | null {
  if (Buffer.isBuffer(req.body)) {
    if (req.body.length === 0) return {}
    try {
      const parsed: unknown = JSON.parse(req.body.toString("utf8"))
      return isRecord(parsed) ? parsed : null
    } catch {
      return null
    }
  }
  if (isRecord(req.body)) return { ...req.body }
  return null
}

type OwnedTriageCheck =
  | { ok: true; directory: string }
  | { ok: false; reason: "forbidden" | "not_found" | "error" }

async function isOwnedTriageSession(
  principal: Principal,
  sessionID: string,
  target: KiloTarget,
): Promise<OwnedTriageCheck> {
  const record = getTriageSession(sessionID)
  if (
    !record ||
    !principal.email ||
    record.createdBy !== principal.email.trim().toLowerCase() ||
    !isProjectAllowed(principal, record.directory)
  ) {
    return { ok: false, reason: "forbidden" }
  }
  const lookup = await lookupSessionDirectory(target, sessionID)
  if (lookup.status === "not_found") return { ok: false, reason: "not_found" }
  if (lookup.status === "error") return { ok: false, reason: "error" }
  if (!computeSessionAccess(principal, sessionID, lookup.directory).canOperate) {
    return { ok: false, reason: "forbidden" }
  }
  return { ok: true, directory: lookup.directory }
}

function cleanupTriageSession(sessionID: string): void {
  sessionDirectories.delete(sessionID)
  try {
    removeTriageSession(sessionID)
  } catch (err) {
    console.warn(`[proxy] failed to remove triage session ${sessionID}: ${message(err)}`)
  }
}

function checkOptionalMemberDirectory(
  principal: Principal,
  parsedUrl: URL,
): { ok: true; url: string } | { ok: false } {
  if (principal.role !== "member") return { ok: true, url: `${parsedUrl.pathname}${parsedUrl.search}` }
  const dirParam = singleQueryParam(parsedUrl, "directory")
  if (dirParam.multiple) return { ok: false }
  if (!dirParam.present) return { ok: true, url: `${parsedUrl.pathname}${parsedUrl.search}` }
  if (!dirParam.value || !isProjectAllowed(principal, dirParam.value)) return { ok: false }
  return {
    ok: true,
    url: withQueryParams(parsedUrl, { directory: normalizeProjectPath(dirParam.value) }),
  }
}

// ------------------------------------------------------------ route handlers

async function handleMemberProjects(target: KiloTarget, req: Request, res: Response, principal: Principal) {
  try {
    const upstream = await sendUpstream(target, req)
    if (!upstream.ok) {
      sendUpstreamResponse(upstream, res)
      return
    }
    const data: unknown = await upstream.json()
    if (!Array.isArray(data)) {
      res.status(502).json({ error: "invalid /project response from kilo server" })
      return
    }
    const filtered = data.filter((item) => isRecord(item) && isProjectAllowed(principal, item.worktree as string | null | undefined))
    sendJsonResponse(upstream, res, filtered)
  } catch (err) {
    if (!res.headersSent) res.status(502).json({ error: `kilo server request failed: ${message(err)}` })
    else res.end()
  }
}

async function handleSessionList(
  target: KiloTarget,
  req: Request,
  res: Response,
  principal: Principal,
  parsedUrl: URL,
  requireDirectoryForMember: boolean,
) {
  let upstreamUrl = `${parsedUrl.pathname}${parsedUrl.search}`
  if (principal.role === "member") {
    const dirParam = singleQueryParam(parsedUrl, "directory")
    if (dirParam.multiple) {
      res.status(403).json({ error: "Forbidden" })
      return
    }
    if (requireDirectoryForMember) {
      if (!dirParam.present || !dirParam.value || !isProjectAllowed(principal, dirParam.value)) {
        res.status(403).json({ error: "Forbidden" })
        return
      }
      upstreamUrl = withQueryParams(parsedUrl, { directory: normalizeProjectPath(dirParam.value) })
    } else if (dirParam.present) {
      if (!dirParam.value || !isProjectAllowed(principal, dirParam.value)) {
        res.status(403).json({ error: "Forbidden" })
        return
      }
      upstreamUrl = withQueryParams(parsedUrl, { directory: normalizeProjectPath(dirParam.value) })
    }
  }

  try {
    const upstream = await sendUpstream(target, req, { url: upstreamUrl })
    if (!upstream.ok) {
      sendUpstreamResponse(upstream, res)
      return
    }
    const data: unknown = await upstream.json()
    if (!Array.isArray(data)) {
      if (principal.role === "member") {
        res.status(502).json({ error: `invalid ${parsedUrl.pathname} response from kilo server` })
      } else {
        sendJsonResponse(upstream, res, data)
      }
      return
    }
    const out: unknown[] = []
    for (const item of data) {
      if (!isRecord(item)) continue
      const id = typeof item.id === "string" ? item.id : ""
      const dir = typeof item.directory === "string" ? item.directory : null
      if (id && dir) cacheSessionDirectory(id, dir)
      if (principal.role === "member" && !isProjectAllowed(principal, dir)) continue
      out.push({
        ...item,
        access: computeSessionAccess(principal, id, dir),
      })
    }
    sendJsonResponse(upstream, res, out)
  } catch (err) {
    if (!res.headersSent) res.status(502).json({ error: `kilo server request failed: ${message(err)}` })
    else res.end()
  }
}

async function handleCreateSession(
  target: KiloTarget,
  req: Request,
  res: Response,
  principal: Principal,
  parsedUrl: URL,
) {
  let upstreamUrl = `${parsedUrl.pathname}${parsedUrl.search}`
  let normalizedDir: string | null = null

  if (principal.role === "member") {
    const dirParam = singleQueryParam(parsedUrl, "directory")
    if (
      !dirParam.present ||
      dirParam.multiple ||
      !dirParam.value ||
      !isProjectAllowed(principal, dirParam.value) ||
      !principal.email
    ) {
      res.status(403).json({ error: "Forbidden" })
      return
    }
    normalizedDir = normalizeProjectPath(dirParam.value)
    upstreamUrl = withQueryParams(parsedUrl, { directory: normalizedDir })
  }

  try {
    const upstream = await sendUpstream(target, req, { url: upstreamUrl })
    if (!upstream.ok) {
      sendUpstreamResponse(upstream, res)
      return
    }
    const data: unknown = await upstream.json()
    if (!isRecord(data) || typeof data.id !== "string" || !data.id) {
      res.status(502).json({ error: "invalid /session response from kilo server" })
      return
    }
    const sessionID = data.id
    const rawDir = typeof data.directory === "string" ? data.directory : normalizedDir
    const sessionDir = rawDir ? normalizeProjectPath(rawDir) : null

    if (principal.role === "member") {
      if (!sessionDir || !isProjectAllowed(principal, sessionDir)) {
        await bestEffortDeleteSession(target, sessionID)
        res.status(403).json({ error: "Forbidden" })
        return
      }
      try {
        registerTriageSession(sessionID, { directory: sessionDir, createdBy: principal.email! })
      } catch (err) {
        await bestEffortDeleteSession(target, sessionID)
        console.warn(`[proxy] failed to register triage session ${sessionID}: ${message(err)}`)
        res.status(500).json({ error: "failed to record triage session" })
        return
      }
    }

    if (sessionDir) cacheSessionDirectory(sessionID, sessionDir)
    sendJsonResponse(upstream, res, {
      ...data,
      access: computeSessionAccess(principal, sessionID, sessionDir),
    })
  } catch (err) {
    if (!res.headersSent) res.status(502).json({ error: `kilo server request failed: ${message(err)}` })
    else res.end()
  }
}

async function bestEffortDeleteSession(target: KiloTarget, sessionID: string): Promise<void> {
  try {
    const auth = target.authHeader()
    await fetch(`${target.url}/session/${encodeURIComponent(sessionID)}`, {
      method: "DELETE",
      headers: auth ? { authorization: auth } : {},
      signal: AbortSignal.timeout(MERGE_TIMEOUT_MS),
    })
  } catch {
    /* best-effort cleanup */
  }
}

async function handleGetSession(
  target: KiloTarget,
  req: Request,
  res: Response,
  principal: Principal,
  sessionID: string,
  parsedUrl: URL,
) {
  let upstreamUrl = withQueryParams(parsedUrl, {}, `/session/${encodeURIComponent(sessionID)}`)
  if (principal.role === "member") {
    const lookup = await lookupSessionDirectory(target, sessionID)
    if (lookup.status === "not_found") {
      res.status(404).json({ error: "session not found" })
      return
    }
    if (lookup.status === "error") {
      res.status(502).json({ error: "failed to verify session directory" })
      return
    }
    if (!isProjectAllowed(principal, lookup.directory)) {
      res.status(403).json({ error: "Forbidden" })
      return
    }
    upstreamUrl = withQueryParams(
      parsedUrl,
      { directory: parsedUrl.searchParams.has("directory") ? lookup.directory : null },
      `/session/${encodeURIComponent(sessionID)}`,
    )
  }

  try {
    const upstream = await sendUpstream(target, req, { url: upstreamUrl })
    if (!upstream.ok) {
      sendUpstreamResponse(upstream, res)
      return
    }
    const data: unknown = await upstream.json()
    if (!isRecord(data)) {
      sendJsonResponse(upstream, res, data)
      return
    }
    const id = typeof data.id === "string" ? data.id : sessionID
    const dir = typeof data.directory === "string" ? data.directory : null
    if (id && dir) cacheSessionDirectory(id, dir)
    sendJsonResponse(upstream, res, {
      ...data,
      access: computeSessionAccess(principal, id, dir),
    })
  } catch (err) {
    if (!res.headersSent) res.status(502).json({ error: `kilo server request failed: ${message(err)}` })
    else res.end()
  }
}

async function handleSessionMessages(
  target: KiloTarget,
  req: Request,
  res: Response,
  principal: Principal,
  sessionID: string,
  parsedUrl: URL,
) {
  if (principal.role !== "member") {
    await proxyRequest(target, req, res)
    return
  }

  const lookup = await lookupSessionDirectory(target, sessionID)
  if (lookup.status === "not_found") {
    res.status(404).json({ error: "session not found" })
    return
  }
  if (lookup.status === "error") {
    res.status(502).json({ error: "failed to verify session directory" })
    return
  }
  if (!isProjectAllowed(principal, lookup.directory)) {
    res.status(403).json({ error: "Forbidden" })
    return
  }
  const upstreamUrl = withQueryParams(
    parsedUrl,
    { directory: parsedUrl.searchParams.has("directory") ? lookup.directory : null },
    `/session/${encodeURIComponent(sessionID)}/message`,
  )
  await proxyRequest(target, req, res, { url: upstreamUrl })
}

async function handlePromptAsync(
  target: KiloTarget,
  req: Request,
  res: Response,
  principal: Principal,
  sessionID: string,
  parsedUrl: URL,
) {
  if (principal.role === "member") {
    const owned = await isOwnedTriageSession(principal, sessionID, target)
    if (!owned.ok) {
      if (owned.reason === "not_found") res.status(404).json({ error: "session not found" })
      else if (owned.reason === "error") res.status(502).json({ error: "failed to verify session directory" })
      else res.status(403).json({ error: "Forbidden" })
      return
    }
    const parsed = parseJsonBody(req)
    if (parsed === null) {
      res.status(400).json({ error: "invalid JSON body" })
      return
    }
    const requestedAgent = typeof parsed.agent === "string" ? parsed.agent : ""
    parsed.agent =
      principal.agents === "*"
        ? requestedAgent || "triage"
        : principal.agents.includes(requestedAgent)
          ? requestedAgent
          : (principal.agents[0] ?? "triage")
    delete parsed.model
    const upstreamUrl = withQueryParams(
      parsedUrl,
      { directory: parsedUrl.searchParams.has("directory") ? owned.directory : null },
      `/session/${encodeURIComponent(sessionID)}/prompt_async`,
    )
    await proxyRequest(target, req, res, {
      url: upstreamUrl,
      body: Buffer.from(JSON.stringify(parsed)),
      contentType: "application/json",
    })
    return
  }

  // Permanent triage lock: even admins cannot switch a triage session off "triage".
  const triageLookup = lookupTriageSession(sessionID)
  if (triageLookup.status === "error") {
    console.error(`[proxy] triage session registry unavailable for prompt_async on ${sessionID}: ${triageLookup.error}`)
    res.status(500).json({ error: "Triage session registry unavailable" })
    return
  }
  if (triageLookup.status === "found") {
    const parsed = parseJsonBody(req)
    if (parsed === null) {
      res.status(400).json({ error: "invalid JSON body" })
      return
    }
    parsed.agent = "triage"
    await proxyRequest(target, req, res, {
      body: Buffer.from(JSON.stringify(parsed)),
      contentType: "application/json",
    })
    return
  }

  await proxyRequest(target, req, res)
}

async function handleAbortSession(
  target: KiloTarget,
  req: Request,
  res: Response,
  principal: Principal,
  sessionID: string,
  parsedUrl: URL,
) {
  if (principal.role !== "member") {
    await proxyRequest(target, req, res)
    return
  }

  const owned = await isOwnedTriageSession(principal, sessionID, target)
  if (!owned.ok) {
    if (owned.reason === "not_found") res.status(404).json({ error: "session not found" })
    else if (owned.reason === "error") res.status(502).json({ error: "failed to verify session directory" })
    else res.status(403).json({ error: "Forbidden" })
    return
  }
  const upstreamUrl = withQueryParams(
    parsedUrl,
    { directory: parsedUrl.searchParams.has("directory") ? owned.directory : null },
    `/session/${encodeURIComponent(sessionID)}/abort`,
  )
  await proxyRequest(target, req, res, { url: upstreamUrl })
}

async function handleDeleteSession(
  target: KiloTarget,
  req: Request,
  res: Response,
  principal: Principal,
  sessionID: string,
  parsedUrl: URL,
) {
  let upstreamUrl = withQueryParams(parsedUrl, {}, `/session/${encodeURIComponent(sessionID)}`)
  if (principal.role === "member") {
    const owned = await isOwnedTriageSession(principal, sessionID, target)
    if (!owned.ok) {
      if (owned.reason === "not_found") {
        cleanupTriageSession(sessionID)
        res.status(404).json({ error: "session not found" })
      } else if (owned.reason === "error") {
        res.status(502).json({ error: "failed to verify session directory" })
      } else {
        res.status(403).json({ error: "Forbidden" })
      }
      return
    }
    upstreamUrl = withQueryParams(
      parsedUrl,
      { directory: parsedUrl.searchParams.has("directory") ? owned.directory : null },
      `/session/${encodeURIComponent(sessionID)}`,
    )
  }

  try {
    const upstream = await sendUpstream(target, req, { url: upstreamUrl })
    if (upstream.ok || upstream.status === 404) {
      cleanupTriageSession(sessionID)
    }
    sendUpstreamResponse(upstream, res)
  } catch (err) {
    if (!res.headersSent) res.status(502).json({ error: `kilo server request failed: ${message(err)}` })
    else res.end()
  }
}

async function handleFileContent(
  target: KiloTarget,
  req: Request,
  res: Response,
  principal: Principal,
  parsedUrl: URL,
) {
  if (principal.role !== "member") {
    await proxyRequest(target, req, res)
    return
  }

  const dirParam = singleQueryParam(parsedUrl, "directory")
  const pathParam = singleQueryParam(parsedUrl, "path")
  if (
    !dirParam.present ||
    dirParam.multiple ||
    !dirParam.value ||
    !isProjectAllowed(principal, dirParam.value) ||
    !pathParam.present ||
    pathParam.multiple ||
    !pathParam.value ||
    !pathParam.value.trim() ||
    !isPathInsideProject(dirParam.value, pathParam.value)
  ) {
    res.status(403).json({ error: "Forbidden" })
    return
  }

  const normalizedDir = normalizeProjectPath(dirParam.value)
  if (!isPathInsideProject(normalizedDir, pathParam.value)) {
    res.status(403).json({ error: "Forbidden" })
    return
  }

  const upstreamUrl = withQueryParams(parsedUrl, { directory: normalizedDir, path: pathParam.value })
  await proxyRequest(target, req, res, { url: upstreamUrl })
}

async function handleAgentList(
  target: KiloTarget,
  req: Request,
  res: Response,
  principal: Principal,
  parsedUrl: URL,
) {
  if (principal.role !== "member") {
    await proxyRequest(target, req, res)
    return
  }

  const dirCheck = checkOptionalMemberDirectory(principal, parsedUrl)
  if (!dirCheck.ok) {
    res.status(403).json({ error: "Forbidden" })
    return
  }

  try {
    const upstream = await sendUpstream(target, req, { url: dirCheck.url })
    if (!upstream.ok) {
      sendUpstreamResponse(upstream, res)
      return
    }
    const data: unknown = await upstream.json()
    if (!Array.isArray(data)) {
      res.status(502).json({ error: "invalid /agent response from kilo server" })
      return
    }
    const filtered = data.filter((item) => {
      if (!isRecord(item)) return false
      if (principal.agents === "*") return true
      return typeof item.name === "string" && principal.agents.includes(item.name)
    })
    sendJsonResponse(upstream, res, filtered)
  } catch (err) {
    if (!res.headersSent) res.status(502).json({ error: `kilo server request failed: ${message(err)}` })
    else res.end()
  }
}

async function handleProviderList(
  target: KiloTarget,
  req: Request,
  res: Response,
  principal: Principal,
  parsedUrl: URL,
) {
  const dirCheck = checkOptionalMemberDirectory(principal, parsedUrl)
  if (!dirCheck.ok) {
    res.status(403).json({ error: "Forbidden" })
    return
  }
  await proxyRequest(target, req, res, { url: dirCheck.url })
}

// ------------------------------------------------------------- fan-out merge

async function fetchJson(target: KiloTarget, url: string): Promise<unknown | null> {
  try {
    const auth = target.authHeader()
    const upstream = await fetch(`${target.url}${url}`, {
      headers: auth ? { authorization: auth } : {},
      signal: AbortSignal.timeout(MERGE_TIMEOUT_MS),
    })
    if (!upstream.ok) return null
    return await upstream.json()
  } catch {
    return null
  }
}

async function syncPendingLists(
  targets: KiloTarget[],
  pathname: "/permission" | "/question",
  url: string,
  allowPrune: boolean,
): Promise<{ answeredCount: number; items: Record<string, unknown>[] }> {
  const results = await Promise.all(targets.map(async (target) => ({ target, data: await fetchJson(target, url) })))
  const items: Record<string, unknown>[] = []
  const live = new Set<string>()
  const answered = new Set<string>()

  for (const r of results) {
    if (!Array.isArray(r.data)) continue
    answered.add(r.target.key)
    for (const rawItem of r.data) {
      if (!isRecord(rawItem)) continue
      const id = typeof rawItem.id === "string" && rawItem.id ? rawItem.id : null
      const sessionID = typeof rawItem.sessionID === "string" && rawItem.sessionID ? rawItem.sessionID : null
      let isTriagePermission = false
      if (pathname === "/permission" && sessionID !== null) {
        const triageLookup = lookupTriageSession(sessionID)
        if (triageLookup.status === "error") {
          console.error(
            `[proxy] suppressing permission ${id ?? "(unknown)"} for ${sessionID}: triage session registry unavailable (${triageLookup.error})`,
          )
          isTriagePermission = true
        } else {
          isTriagePermission = triageLookup.status === "found"
        }
      }
      if (id && !isTriagePermission) {
        requestSources.set(id, r.target.key)
        requestPaths.set(id, pathname)
        live.add(id)
      }
      if (pathname === "/question" && id && sessionID) {
        setBoundedFifo(questionSessions, id, sessionID)
      }
      if (!isTriagePermission) {
        items.push(rawItem)
      }
    }
  }

  // Prune source mappings for ids a target no longer lists (replied/expired).
  // Only targets that actually answered count, and only for the list being
  // queried without a ?directory= filter.
  if (allowPrune) {
    for (const [id, key] of requestSources) {
      if (requestPaths.get(id) !== pathname) continue
      if (answered.has(key) && !live.has(id)) {
        requestSources.delete(id)
        requestPaths.delete(id)
        if (pathname === "/question") questionSessions.delete(id)
      }
    }
  }

  return { answeredCount: answered.size, items }
}

async function mergePendingLists(
  _req: Request,
  res: Response,
  targets: KiloTarget[],
  pathname: "/permission" | "/question",
  principal: Principal,
  parsedUrl: URL,
) {
  const dirCheck = checkOptionalMemberDirectory(principal, parsedUrl)
  if (!dirCheck.ok) {
    res.status(403).json({ error: "Forbidden" })
    return
  }

  const allowPrune = !parsedUrl.searchParams.has("directory")
  const { answeredCount, items } = await syncPendingLists(targets, pathname, dirCheck.url, allowPrune)
  if (answeredCount === 0) {
    res.status(502).json({ error: `all kilo targets failed for ${pathname}` })
    return
  }

  if (pathname === "/question" && principal.role === "member") {
    const filtered: Record<string, unknown>[] = []
    for (const item of items) {
      const sessionID = typeof item.sessionID === "string" ? item.sessionID : null
      if (!sessionID) continue
      const owned = await isOwnedTriageSession(principal, sessionID, targets[0])
      if (owned.ok) filtered.push(item)
    }
    res.status(200).json(filtered)
    return
  }

  res.status(200).json(items)
}

async function mergeStatuses(
  _req: Request,
  res: Response,
  targets: KiloTarget[],
  principal: Principal,
  parsedUrl: URL,
) {
  const dirCheck = checkOptionalMemberDirectory(principal, parsedUrl)
  if (!dirCheck.ok) {
    res.status(403).json({ error: "Forbidden" })
    return
  }

  const results = await Promise.all(
    targets.map(async (target) => ({ target, data: await fetchJson(target, dirCheck.url) })),
  )
  // A session runs on exactly one serve process; first target to report a
  // session wins (primary-first order).
  const merged: Record<string, unknown> = {}
  let answered = 0
  for (const r of results) {
    if (!isRecord(r.data)) continue
    answered++
    for (const [sid, status] of Object.entries(r.data)) {
      if (merged[sid] === undefined) merged[sid] = status
    }
  }
  if (answered === 0) {
    res.status(502).json({ error: "all kilo targets failed for /session/status" })
    return
  }

  if (principal.role === "member") {
    const filtered: Record<string, unknown> = {}
    for (const [sid, status] of Object.entries(merged)) {
      const actualDir = await resolveSessionDirectory(targets[0], sid)
      if (actualDir !== null && isProjectAllowed(principal, actualDir)) {
        filtered[sid] = status
      }
    }
    res.status(200).json(filtered)
    return
  }

  res.status(200).json(merged)
}

// ------------------------------------------------------------ routed writes

async function handleQuestionAction(
  req: Request,
  res: Response,
  targets: KiloTarget[],
  questionID: string,
  principal: Principal,
  parsedUrl: URL,
) {
  const dirCheck = checkOptionalMemberDirectory(principal, parsedUrl)
  if (!dirCheck.ok) {
    res.status(403).json({ error: "Forbidden" })
    return
  }

  if (principal.role === "member") {
    let sessionID = questionSessions.get(questionID)
    if (!sessionID) {
      await syncPendingLists(targets, "/question", "/question", true)
      sessionID = questionSessions.get(questionID)
    }
    if (!sessionID) {
      res.status(403).json({ error: "Forbidden" })
      return
    }
    const owned = await isOwnedTriageSession(principal, sessionID, targets[0])
    if (!owned.ok) {
      if (owned.reason === "error") res.status(502).json({ error: "failed to verify session directory" })
      else res.status(403).json({ error: "Forbidden" })
      return
    }
  }

  await routeRequestById(req, res, targets, questionID, { url: dirCheck.url })
}

async function routeRequestById(
  req: Request,
  res: Response,
  targets: KiloTarget[],
  requestID: string,
  options: SendUpstreamOptions = {},
) {
  const mapped = requestSources.get(requestID)
  const head = targets.find((t) => t.key === mapped)
  const ordered = head ? [head, ...targets.filter((t) => t !== head)] : targets

  let lastNotFound: { body: string; contentType: string } | null = null
  for (const target of ordered) {
    try {
      const upstream = await sendUpstream(target, req, options)
      if (upstream.status === 404) {
        // Not on this process — remember the body in case no target has it.
        lastNotFound = {
          body: await upstream.text(),
          contentType: upstream.headers.get("content-type") ?? "application/json",
        }
        continue
      }
      requestSources.delete(requestID)
      requestPaths.delete(requestID)
      questionSessions.delete(requestID)
      sendUpstreamResponse(upstream, res)
      return
    } catch {
      /* network failure on this target: try the next one */
    }
  }
  if (lastNotFound) {
    res.status(404).set("content-type", lastNotFound.contentType).send(lastNotFound.body)
    return
  }
  res.status(502).json({ error: `kilo server request failed on all targets for ${requestID}` })
}

// ------------------------------------------------------------- single target

interface SendUpstreamOptions {
  url?: string
  body?: Buffer
  contentType?: string
}

async function proxyRequest(target: KiloTarget, req: Request, res: Response, options: SendUpstreamOptions = {}) {
  const dbg = debugLogger("px")
  const targetUrl = options.url ?? req.url
  dbg(
    `${req.method} ${targetUrl}${
      req.body && (req.body as Buffer).length ? ` body=${String((req.body as Buffer).toString("utf8")).slice(0, 300)}` : ""
    }`,
  )
  try {
    const upstream = await sendUpstream(target, req, options)
    sendUpstreamResponse(upstream, res)
  } catch (err) {
    if (!res.headersSent) {
      res.status(502).json({ error: `kilo server request failed: ${message(err)}` })
    } else {
      res.end()
    }
  }
}

type UpstreamResponse = Awaited<ReturnType<typeof fetch>>

async function sendUpstream(
  target: KiloTarget,
  req: Request,
  options: SendUpstreamOptions = {},
): Promise<UpstreamResponse> {
  const headers: Record<string, string> = { accept: req.headers.accept ?? "*/*" }
  if (options.contentType) {
    headers["content-type"] = options.contentType
  } else if (req.headers["content-type"]) {
    headers["content-type"] = String(req.headers["content-type"])
  }
  const auth = target.authHeader()
  if (auth) headers.authorization = auth

  let body: Buffer | undefined
  if (!["GET", "HEAD"].includes(req.method)) {
    if (options.body !== undefined) {
      body = options.body
    } else {
      body = Buffer.isBuffer(req.body)
        ? (req.body as Buffer)
        : req.body !== undefined && Object.keys(req.body).length > 0
          ? Buffer.from(JSON.stringify(req.body))
          : undefined
    }
  }
  return await fetch(`${target.url}${options.url ?? req.url}`, {
    method: req.method,
    headers,
    body: body && body.length > 0 ? body : undefined,
    redirect: "manual",
    signal: AbortSignal.timeout(120_000),
  })
}

function copySafeUpstreamHeaders(upstream: UpstreamResponse, res: Response, skipContentType = false): void {
  upstream.headers.forEach((value, name) => {
    const lower = name.toLowerCase()
    if (HOP_HEADERS.has(lower) || lower === "content-encoding" || lower === "content-length") return
    if (skipContentType && lower === "content-type") return
    if (STRIPPED_UPSTREAM_HEADERS.has(lower) || lower.startsWith("access-control-")) return
    res.setHeader(name, value)
  })
}

function sendJsonResponse(upstream: UpstreamResponse, res: Response, payload: unknown): void {
  res.status(upstream.status)
  copySafeUpstreamHeaders(upstream, res, true)
  res.json(payload)
}

function sendUpstreamResponse(upstream: UpstreamResponse, res: Response): void {
  res.status(upstream.status)
  copySafeUpstreamHeaders(upstream, res)
  if (!upstream.body) {
    res.end()
    return
  }
  const stream = Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream)
  stream.pipe(res)
  stream.on("error", () => res.end())
}

// ---------------------------------------------------------------- SSE mux

/**
 * Phase 2: one upstream SSE per kilo serve target, multiplexed into the
 * single client stream. Windows opening/closing converge within one sync
 * tick; frames are processed strictly sequentially per client connection so
 * async session directory lookups never reorder events.
 *
 * Last-Event-ID is deliberately NOT forwarded: every target has its own
 * event-id space, so a replay cursor from one would be meaningless on the
 * others — the client's server.connected gap-fill covers reconnect gaps.
 */
interface MuxUpstream {
  key: string
  abort: AbortController
}

const SYNC_TICK_MS = 2_000
/** Reconnect backoff after an upstream drop (dies/probe-lag churn guard). */
const UPSTREAM_BACKOFF_MS = 3_000
/** Minimum spacing between mux-emitted server.connected frames. */
const CONNECTED_EMIT_MS = 2_000

function extractSseSessionId(type: string, props: Record<string, unknown>, info: Record<string, unknown> | null): string | null {
  if (typeof props.sessionID === "string" && props.sessionID) return props.sessionID
  if (info && typeof info.sessionID === "string" && info.sessionID) return info.sessionID
  if (type.startsWith("session.") && info && typeof info.id === "string" && info.id) return info.id
  if (isRecord(props.part) && typeof props.part.sessionID === "string" && props.part.sessionID) return props.part.sessionID
  return null
}

async function pipeSse(
  req: Request,
  res: Response,
  principal: Principal,
  upstreamUrl: string,
  pinnedDirectory: string | null,
) {
  const dbg = debugLogger("sse")
  dbg(`request ${upstreamUrl}`)

  // Open the client stream immediately: a non-200 (or non-event-stream)
  // response makes browsers close the EventSource permanently instead of
  // reconnecting. While no upstream exists the stream is held open with
  // keepalives until a target becomes ready.
  sseHeaders(res)
  res.flushHeaders()
  res.write("retry: 2000\n\n")

  const keepAlive = setInterval(() => {
    if (!res.writableEnded) res.write(":ka\n\n")
  }, 10_000)

  const upstreams = new Map<string, MuxUpstream>()
  const blockedUntil = new Map<string, number>()
  let lastConnectedEmit = 0
  let deliverQueue: Promise<void> = Promise.resolve()
  let done: () => void = () => {}
  const doneP = new Promise<void>((resolve) => {
    done = resolve
  })
  const stopped = () => res.writableEnded || res.destroyed

  const writeFrame = (frame: string) => {
    if (!stopped()) res.write(frame)
  }

  const maybeEmitConnected = () => {
    const now = Date.now()
    if (now - lastConnectedEmit < CONNECTED_EMIT_MS) return
    lastConnectedEmit = now
    writeFrame(`data: ${JSON.stringify({ id: `evt_mux_${now}`, type: "server.connected", properties: {} })}\n\n`)
  }

  const disconnect = (key: string) => {
    const up = upstreams.get(key)
    if (!up) return
    upstreams.delete(key)
    up.abort.abort()
    blockedUntil.set(key, Date.now() + UPSTREAM_BACKOFF_MS)
    dbg(`upstream ${key} disconnected (${upstreams.size} left)`)
    // Nothing left to multiplex: flush queued frames, then end the client
    // stream so the browser reconnects into a fresh mux cycle.
    if (upstreams.size === 0 && !stopped()) {
      void deliverQueue.finally(() => {
        if (!stopped()) res.end()
      })
    }
  }

  const enqueueFrame = (frame: string, sourceKey: string) => {
    deliverQueue = deliverQueue
      .then(() => deliver(frame, sourceKey))
      .catch(() => {
        /* never stall the sequential queue on a single malformed frame */
      })
  }

  /** Filter and forward one complete upstream frame (\n\n-delimited block). */
  const deliver = async (frame: string, sourceKey: string): Promise<void> => {
    if (stopped()) return

    let effectivePrincipal = principal
    if (principal.authMethod === "cf-access" && principal.email) {
      const fresh = resolveEmailPrincipal(principal.email)
      if (!fresh || (pinnedDirectory !== null && !isProjectAllowed(fresh, pinnedDirectory))) {
        if (!stopped()) res.end()
        finish()
        return
      }
      effectivePrincipal = fresh
    }

    if (!frame.startsWith("data:")) {
      if (effectivePrincipal.role !== "member" || frame.startsWith(":")) {
        writeFrame(`${frame}\n\n`)
      }
      return
    }

    let parsed: { id?: unknown; type?: unknown; properties?: unknown }
    try {
      parsed = JSON.parse(frame.slice(5).trimStart()) as { id?: unknown; type?: unknown; properties?: unknown }
    } catch {
      if (effectivePrincipal.role !== "member") writeFrame(`${frame}\n\n`)
      return
    }

    const type = typeof parsed?.type === "string" ? parsed.type : ""
    const props = isRecord(parsed?.properties) ? parsed.properties : {}
    const info = isRecord(props.info) ? props.info : null

    if (type === "server.connected") {
      maybeEmitConnected()
      return
    }
    if (type === "server.heartbeat") {
      writeFrame(`${frame}\n\n`)
      return
    }

    const ready = kilo.readyTargets()
    const sourceTarget = ready.find((t) => t.key === sourceKey) ?? ready[0]

    if (effectivePrincipal.role === "admin") {
      if (type.startsWith("permission.")) {
        const sid = typeof props.sessionID === "string" ? props.sessionID : null
        if (sid) {
          const triageLookup = lookupTriageSession(sid)
          if (triageLookup.status === "error") {
            console.error(
              `[proxy] suppressing admin SSE ${type} for ${sid}: triage session registry unavailable (${triageLookup.error})`,
            )
            return
          }
          if (triageLookup.status === "found") return
        }
        writeFrame(`${frame}\n\n`)
        return
      }
      if ((type === "session.created" || type === "session.updated") && info) {
        const sid = extractSseSessionId(type, props, info) ?? ""
        const dir = typeof info.directory === "string" ? info.directory : null
        if (sid && dir) cacheSessionDirectory(sid, dir)
        const annotated = {
          ...parsed,
          properties: {
            ...props,
            info: {
              ...info,
              access: computeSessionAccess(effectivePrincipal, sid, dir),
            },
          },
        }
        writeFrame(`data: ${JSON.stringify(annotated)}\n\n`)
        return
      }
      if (type === "session.deleted") {
        const sid = extractSseSessionId(type, props, info)
        if (sid) sessionDirectories.delete(sid)
      }
      writeFrame(`${frame}\n\n`)
      return
    }

    // Member SSE filtering (fail-closed for unknown event types).
    if (type.startsWith("permission.")) return

    if (type.startsWith("question.") || type.startsWith("question.v2.")) {
      const sid = typeof props.sessionID === "string" ? props.sessionID : null
      if (!sid || !sourceTarget) return
      const owned = await isOwnedTriageSession(effectivePrincipal, sid, sourceTarget)
      if (!owned.ok) return
      writeFrame(`data: ${JSON.stringify(parsed)}\n\n`)
      return
    }

    if (type.startsWith("session.") || type.startsWith("message.")) {
      const sid = extractSseSessionId(type, props, info)
      if (!sid) return
      let actualDir: string | null = null
      if ((type === "session.created" || type === "session.updated" || type === "session.deleted") && info && typeof info.directory === "string") {
        actualDir = normalizeProjectPath(info.directory)
        if (type !== "session.deleted" && actualDir) cacheSessionDirectory(sid, actualDir)
      } else if (sourceTarget) {
        actualDir = await resolveSessionDirectory(sourceTarget, sid)
      }
      if (type === "session.deleted") sessionDirectories.delete(sid)
      if (!actualDir || !isProjectAllowed(effectivePrincipal, actualDir)) return
      if ((type === "session.created" || type === "session.updated") && info) {
        const annotated = {
          ...parsed,
          properties: {
            ...props,
            info: {
              ...info,
              access: computeSessionAccess(effectivePrincipal, sid, actualDir),
            },
          },
        }
        writeFrame(`data: ${JSON.stringify(annotated)}\n\n`)
        return
      }
      writeFrame(`${frame}\n\n`)
      return
    }

    // Drop any unknown event type for members.
  }

  const connect = (key: string, url: string, auth: string | null) => {
    if (upstreams.has(key)) return
    const up: MuxUpstream = { key, abort: new AbortController() }
    upstreams.set(key, up)
    dbg(`connecting ${key} ${url}`)
    void (async () => {
      try {
        // Connect timeout only: the timer must not abort the body stream
        // once connected, or healthy long-lived SSE dies after 10s (P1-3).
        const connectAbort = new AbortController()
        const connectTimer = setTimeout(() => connectAbort.abort(), 10_000)
        const signal =
          typeof AbortSignal.any === "function"
            ? AbortSignal.any([up.abort.signal, connectAbort.signal])
            : up.abort.signal
        const upstream = await fetch(`${url}${upstreamUrl}`, {
          headers: { accept: "text/event-stream", ...(auth ? { authorization: auth } : {}) },
          signal,
        })
        clearTimeout(connectTimer)
        if (!upstream.ok || !upstream.body) {
          dbg(`upstream ${key} non-ok status ${upstream.status}`)
          disconnect(key)
          return
        }
        dbg(`upstream ${key} connected`)
        const reader = upstream.body.getReader()
        const decoder = new TextDecoder()
        let buf = ""
        while (true) {
          if (up.abort.signal.aborted) {
            await reader.cancel().catch(() => {})
            return
          }
          const { done: readerDone, value } = await reader.read()
          if (readerDone) break
          buf += decoder.decode(value, { stream: true })
          let idx: number
          while ((idx = buf.indexOf("\n\n")) !== -1) {
            const frame = buf.slice(0, idx)
            buf = buf.slice(idx + 2)
            if (frame.trim()) enqueueFrame(frame, key)
          }
        }
      } catch {
        /* aborted / network error: fall through to disconnect */
      }
      disconnect(key)
    })()
  }

  /** Reconcile the upstream set with the manager's ready targets. */
  const sync = () => {
    if (stopped()) return
    const ready = kilo.readyTargets()
    const readyKeys = new Set(ready.map((t) => t.key))
    for (const key of [...upstreams.keys()]) if (!readyKeys.has(key)) disconnect(key)
    const now = Date.now()
    for (const target of ready) {
      if (upstreams.has(target.key)) continue
      if ((blockedUntil.get(target.key) ?? 0) > now) continue
      connect(target.key, target.url, target.authHeader())
    }
  }
  const syncTimer = setInterval(sync, SYNC_TICK_MS)
  sync()

  const finish = () => {
    clearInterval(keepAlive)
    clearInterval(syncTimer)
    for (const up of [...upstreams.values()]) up.abort.abort()
    upstreams.clear()
    done()
  }
  res.on("close", () => {
    dbg("res closed")
    finish()
  })
  req.on("close", () => {
    dbg("req closed")
    finish()
  })

  await doneP
}

function sseHeaders(res: Response) {
  res.status(200)
  res.setHeader("Content-Type", "text/event-stream")
  res.setHeader("Cache-Control", "no-store, no-cache, no-transform")
  res.setHeader("Connection", "keep-alive")
  res.setHeader("X-Accel-Buffering", "no")
}

function debugLogger(prefix: string): (m: string) => void {
  return process.env.KILO_SSE_DEBUG === "1"
    ? (m: string) => console.log(`[${prefix} ${Date.now()}] ${m}`)
    : () => {}
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
