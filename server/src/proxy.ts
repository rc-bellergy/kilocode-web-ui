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

const STRIPPED_UPSTREAM_HEADERS = new Set([
  "set-cookie",
  "cache-control",
  "content-security-policy",
  "x-frame-options",
  "x-content-type-options",
  "referrer-policy",
  "strict-transport-security",
])

function sendUpstreamResponse(upstream: UpstreamResponse, res: Response) {
  res.status(upstream.status)
  upstream.headers.forEach((value, name) => {
    const lower = name.toLowerCase()
    if (HOP_HEADERS.has(lower) || lower === "content-encoding" || lower === "content-length") return
    if (STRIPPED_UPSTREAM_HEADERS.has(lower) || lower.startsWith("access-control-")) return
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

// ---------------------------------------------------------------- SSE mux

/**
 * Phase 2: one upstream SSE per kilo serve target, multiplexed into the
 * single client stream. Windows opening/closing converge within one sync
 * tick; frames are forwarded verbatim except each upstream's
 * server.connected, which is re-emitted throttled so N targets connecting
 * at once trigger one client-side gap-fill instead of a burst (a target
 * (re)connecting >2s later still emits, so recovery gap-fills fire).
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

async function pipeSse(req: Request, res: Response) {
  const dbg = debugLogger("sse")
  dbg(`request ${req.url}`)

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
    // Nothing left to multiplex: end the client stream so the browser
    // reconnects into a fresh mux cycle (single-target behavior parity).
    if (upstreams.size === 0 && !stopped()) res.end()
  }

  /** Forward one complete upstream frame (\n\n-delimited block). */
  const deliver = (frame: string) => {
    if (frame.startsWith("data:")) {
      try {
        const parsed = JSON.parse(frame.slice(5).trimStart()) as { type?: string }
        if (parsed?.type === "server.connected") {
          maybeEmitConnected()
          return
        }
      } catch {
        /* not a JSON data frame: forward verbatim */
      }
    }
    writeFrame(`${frame}\n\n`)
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
        const upstream = await fetch(`${url}${req.url}`, {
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
            if (frame.trim()) deliver(frame)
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
