import { Readable } from "node:stream"
import type { Request, Response } from "express"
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

/**
 * requestID -> key of the target that last listed it (permission/question
 * fan-out). Replies are routed there first; a wrong/unknown id falls through
 * to every target until one answers with something other than 404.
 */
const requestSources = new Map<string, string>()

/** Short timeout for fan-out merges: these are small lists, never streams. */
const MERGE_TIMEOUT_MS = 10_000

export function proxyHandler(req: Request, res: Response) {
  // SSE first: when kilo is not ready the EventSource must be held open (a
  // non-200 response makes browsers close the stream permanently instead of
  // reconnecting). pipeSse waits for kilo to recover.
  // Phase 2 note: the event stream stays single-target (primary) for now;
  // cross-target permission.asked events arrive via the merged pending lists.
  if (req.url === "/event" || req.url.startsWith("/event?")) {
    void pipeSse(req, res)
    return
  }

  const targets = kilo.readyTargets()
  if (targets.length === 0) {
    res.status(503).json({ error: "kilo server is not ready" })
    return
  }

  const path = pathnameOf(req.url)

  // Per-process state (pending permissions/questions, busy statuses) lives in
  // EACH serve process, not the shared database: merge across all targets so
  // sessions owned by another VS Code window still surface here.
  if (req.method === "GET" && (path === "/permission" || path === "/question")) {
    void mergePendingLists(req, res, targets, path)
    return
  }
  if (req.method === "GET" && path === "/session/status") {
    void mergeStatuses(req, res, targets)
    return
  }

  // Per-request writes (permission/question replies) must reach the process
  // holding that request.
  const idMatch = /^\/(?:permission|question)\/([^/]+)/.exec(path)
  if (idMatch && req.method !== "GET") {
    void routeRequestById(req, res, targets, idMatch[1])
    return
  }

  // Everything else is database-backed (sessions, messages, projects,
  // agents, providers) and identical on every serve process: the primary
  // target suffices. ?directory= and all other query params pass straight
  // through in req.url.
  void proxyRequest(targets[0], req, res)
}

function pathnameOf(url: string | undefined): string {
  try {
    return new URL(url ?? "/", "http://kilo").pathname
  } catch {
    return url ?? "/"
  }
}

// ------------------------------------------------------------- fan-out merge

async function fetchJson(target: KiloTarget, req: Request): Promise<unknown | null> {
  try {
    const auth = target.authHeader()
    const upstream = await fetch(`${target.url}${req.url}`, {
      headers: auth ? { authorization: auth } : {},
      signal: AbortSignal.timeout(MERGE_TIMEOUT_MS),
    })
    if (!upstream.ok) return null
    return await upstream.json()
  } catch {
    return null
  }
}

async function mergePendingLists(req: Request, res: Response, targets: KiloTarget[], path: string) {
  const results = await Promise.all(targets.map(async (target) => ({ target, data: await fetchJson(target, req) })))
  const merged: unknown[] = []
  const live = new Set<string>()
  const answered = new Set<string>()
  for (const r of results) {
    if (!Array.isArray(r.data)) continue
    answered.add(r.target.key)
    for (const item of r.data) {
      merged.push(item)
      const id = (item as { id?: unknown }).id
      if (typeof id === "string" && id) {
        requestSources.set(id, r.target.key)
        live.add(id)
      }
    }
  }
  // Prune source mappings for ids a target no longer lists (replied/expired).
  // Only targets that actually answered count, so an unreachable target keeps
  // its ids instead of having them wrongly pruned.
  for (const [id, key] of requestSources) {
    if (answered.has(key) && !live.has(id)) requestSources.delete(id)
  }
  if (answered.size === 0) {
    res.status(502).json({ error: `all kilo targets failed for ${path}` })
    return
  }
  res.status(200).json(merged)
}

async function mergeStatuses(req: Request, res: Response, targets: KiloTarget[]) {
  const results = await Promise.all(targets.map(async (target) => ({ target, data: await fetchJson(target, req) })))
  // A session runs on exactly one serve process; first target to report a
  // session wins (primary-first order).
  const merged: Record<string, unknown> = {}
  let answered = 0
  for (const r of results) {
    if (!r.data || typeof r.data !== "object" || Array.isArray(r.data)) continue
    answered++
    for (const [sid, status] of Object.entries(r.data as Record<string, unknown>)) {
      if (merged[sid] === undefined) merged[sid] = status
    }
  }
  if (answered === 0) {
    res.status(502).json({ error: "all kilo targets failed for /session/status" })
    return
  }
  res.status(200).json(merged)
}

// ------------------------------------------------------------ routed writes

async function routeRequestById(req: Request, res: Response, targets: KiloTarget[], requestID: string) {
  const mapped = requestSources.get(requestID)
  const head = targets.find((t) => t.key === mapped)
  const ordered = head ? [head, ...targets.filter((t) => t !== head)] : targets

  let lastNotFound: { body: string; contentType: string } | null = null
  for (const target of ordered) {
    try {
      const upstream = await sendUpstream(target, req)
      if (upstream.status === 404) {
        // Not on this process — remember the body in case no target has it.
        lastNotFound = {
          body: await upstream.text(),
          contentType: upstream.headers.get("content-type") ?? "application/json",
        }
        continue
      }
      requestSources.delete(requestID)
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

async function proxyRequest(target: KiloTarget, req: Request, res: Response) {
  const dbg = debugLogger("px")
  dbg(`${req.method} ${req.url}${req.body && (req.body as Buffer).length ? ` body=${String((req.body as Buffer).toString("utf8")).slice(0, 300)}` : ""}`)
  try {
    const upstream = await sendUpstream(target, req)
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

async function sendUpstream(target: KiloTarget, req: Request): Promise<UpstreamResponse> {
  const headers: Record<string, string> = { accept: req.headers.accept ?? "*/*" }
  if (req.headers["content-type"]) headers["content-type"] = String(req.headers["content-type"])
  const auth = target.authHeader()
  if (auth) headers.authorization = auth

  let body: Buffer | undefined
  if (!["GET", "HEAD"].includes(req.method)) {
    body = Buffer.isBuffer(req.body)
      ? (req.body as Buffer)
      : req.body !== undefined && Object.keys(req.body).length > 0
        ? Buffer.from(JSON.stringify(req.body))
        : undefined
  }
  return await fetch(`${target.url}${req.url}`, {
    method: req.method,
    headers,
    body: body && body.length > 0 ? body : undefined,
    redirect: "manual",
    signal: AbortSignal.timeout(120_000),
  })
}

function sendUpstreamResponse(upstream: UpstreamResponse, res: Response) {
  res.status(upstream.status)
  upstream.headers.forEach((value, name) => {
    const lower = name.toLowerCase()
    if (HOP_HEADERS.has(lower) || lower === "content-encoding" || lower === "content-length") return
    if (lower === "set-cookie") return
    res.setHeader(name, value)
  })
  if (!upstream.body) {
    res.end()
    return
  }
  const stream = Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream)
  stream.pipe(res)
  stream.on("error", () => res.end())
}

async function pipeSse(req: Request, res: Response) {
  const dbg = debugLogger("sse")
  dbg(`request ${req.url}`)
  const abort = new AbortController()
  req.on("close", () => {
    dbg("req closed")
    abort.abort()
  })
  res.on("close", () => {
    dbg("res closed")
    abort.abort()
  })
  const stopped = () => abort.signal.aborted || res.writableEnded || res.destroyed

  // Open the client stream immediately: a non-200 (or non-event-stream)
  // response makes browsers close the EventSource permanently instead of
  // reconnecting. All failures — kilo down, probe lag, refused upstream —
  // are handled INSIDE this stream with keepalives and retries.
  sseHeaders(res)
  res.flushHeaders()
  res.write("retry: 2000\n\n")

  // Base headers only: the Basic auth header must be built per attempt —
  // spawn-mode kilo restarts rotate the password (P0-1 restart path).
  const headers: Record<string, string> = { accept: "text/event-stream" }
  const lastEventID = req.headers["last-event-id"]
  if (typeof lastEventID === "string" && lastEventID) headers["last-event-id"] = lastEventID

  const deadline = Date.now() + 120_000
  const keepAlive = setInterval(() => {
    if (!res.writableEnded) res.write(":ka\n\n")
  }, 10_000)

  const cleanup = () => {
    clearInterval(keepAlive)
    abort.abort()
    if (!res.writableEnded) res.end()
  }

  try {
    while (Date.now() < deadline && !stopped()) {
      // Wait for kilo readiness (the ready flag may lag a kill by one probe).
      if (!kilo.baseUrl() || !kilo.status.ready) {
        dbg("waiting for kilo ready")
        await waitFor(() => (kilo.baseUrl() && kilo.status.ready) || stopped(), deadline - Date.now())
        if (stopped()) return
        if (!kilo.baseUrl() || !kilo.status.ready) break // deadline hit
        dbg("kilo became ready")
      }

      try {
        // Connect timeout only (P1-3): the timer must not abort the body
        // stream once connected, or healthy long-lived SSE dies after 10s.
        const connectAbort = new AbortController()
        const connectTimer = setTimeout(() => connectAbort.abort(), 10_000)
        const signal =
          typeof AbortSignal.any === "function"
            ? AbortSignal.any([abort.signal, connectAbort.signal])
            : abort.signal
        const base = kilo.baseUrl()!
        const auth = kilo.authHeader()
        const upstream = await fetch(`${base}${req.url}`, {
          headers: auth ? { ...headers, authorization: auth } : headers,
          signal,
        })
        clearTimeout(connectTimer)
        if (upstream.ok && upstream.body) {
          dbg(`upstream connected ${base}`)
          const stream = Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream)
          stream.pipe(res)
          stream.on("error", (err) => {
            dbg(`stream error: ${err.message}`)
            cleanup()
          })
          stream.on("close", () => {
            dbg("stream closed")
            cleanup()
          })
          res.on("close", cleanup)
          return
        }
        // Non-ok upstream (e.g. rotated password pre-restart): fall through
        // and retry with fresh credentials below.
        dbg(`upstream non-ok status ${upstream.status}`)
      } catch (err) {
        // Upstream refused (ready flag stale, kilo dying/restarting): retry.
        dbg(`upstream attempt failed: ${err instanceof Error ? err.message : String(err)}`)
      }

      // Give the manager a moment to flip not-ready (probe) so the loop
      // cannot spin against a stale ready flag; bounded so a persistently
      // unhealthy upstream is still retried periodically.
      await waitFor(() => !kilo.status.ready || stopped(), 15_000)
    }
    // Deadline or gave up: end cleanly so the browser retries by itself.
    if (!res.writableEnded) res.end()
  } finally {
    clearInterval(keepAlive)
  }
}

function waitFor(probe: () => unknown, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const t0 = Date.now()
    const poll = setInterval(() => {
      if (probe()) {
        clearInterval(poll)
        resolve(true)
      } else if (Date.now() - t0 > Math.max(0, timeoutMs)) {
        clearInterval(poll)
        resolve(false)
      }
    }, 300)
  })
}

function sseHeaders(res: Response) {
  res.status(200)
  res.setHeader("Content-Type", "text/event-stream")
  res.setHeader("Cache-Control", "no-cache, no-transform")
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
