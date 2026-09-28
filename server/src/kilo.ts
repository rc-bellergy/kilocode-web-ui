import { spawn, type ChildProcess } from "node:child_process"
import crypto from "node:crypto"
import { EventEmitter } from "node:events"
import { readFileSync } from "node:fs"

export interface KiloStatus {
  mode: "spawned" | "attached"
  ready: boolean
  url: string | null
  error: string | null
  /** Attached mode: how many kilo serve targets are tracked. */
  targets?: number
}

/**
 * One kilo serve instance the backend can talk to. The VS Code extension
 * spawns a separate `kilo serve` per window; sessions/messages live in the
 * shared database (any target serves them), but per-process state (pending
 * permissions/questions, busy statuses, SSE events) only exists on the
 * process that runs the session — hence the fan-out in proxy.ts.
 */
export interface KiloTarget {
  key: string
  url: string
  ready: boolean
  error: string | null
  authHeader(): string | null
}

export interface KiloManagerOptions {
  /** How long a spawned kilo CLI has to print its ready line. */
  startupTimeoutMs?: number
  /** Spawn budget: give up after this many consecutive start attempts. */
  maxStartAttempts?: number
  /** A ready (spawn) episode only counts as healthy (and resets the budget) after this long. */
  healthyResetMs?: number
  /** Attached mode: probe every target on this cadence. */
  attachProbeMs?: number
  /** Timeout for a single attach/probe fetch. */
  attachTimeoutMs?: number
  /** Base delay for spawn restart backoff. */
  restartBaseDelayMs?: number
}

const READY_RE = /kilo server listening on (\S+)/
const DEFAULTS = {
  startupTimeoutMs: 10_000,
  maxStartAttempts: 5,
  healthyResetMs: 5 * 60_000,
  attachProbeMs: 5_000,
  attachTimeoutMs: 5_000,
  restartBaseDelayMs: 1_000,
}

interface ManifestEntry {
  pid?: number
  port: number
  password: string | null
}

interface AttachTarget {
  key: string
  url: string
  password: string | null
  pid?: number
  ready: boolean
  error: string | null
  readyAt: number | null
  attempts: number
}

export class KiloManager extends EventEmitter {
  private child: ChildProcess | null = null
  private password: string | null = null
  private username: string
  private url: string | null = null
  private mode: "spawned" | "attached"
  private ready = false
  private error: string | null = null
  private stderrTail: string[] = []
  private stopped = false
  private killChild: (() => void) | null = null

  /** Consecutive spawn attempts since the last healthy episode. */
  startAttempts = 0
  /** Timestamp of the current ready episode (null while not ready). */
  private readyAt: number | null = null
  private healthyTimer: NodeJS.Timeout | null = null
  private reconcileTimer: NodeJS.Timeout | null = null
  private restartTimer: NodeJS.Timeout | null = null
  private reconcileRunning = false
  /** Attach-mode targets, insertion-ordered: env target first, then manifest (pid-ascending). */
  private attachTargets = new Map<string, AttachTarget>()

  private readonly opts: Required<KiloManagerOptions>

  constructor(options: KiloManagerOptions = {}) {
    super()
    this.opts = { ...DEFAULTS, ...options }
    this.mode = process.env.KILO_SERVER_URL || process.env.KILO_SERVERS_FILE ? "attached" : "spawned"
    this.username = process.env.KILO_SERVER_USERNAME || "kilo"
  }

  get status(): KiloStatus {
    if (this.mode === "spawned") {
      return { mode: this.mode, ready: this.ready, url: this.url, error: this.error }
    }
    const list = [...this.attachTargets.values()]
    const readyList = list.filter((t) => t.ready)
    const error =
      readyList.length > 0
        ? null
        : [...new Set(list.map((t) => t.error).filter((e): e is string => !!e))].join("; ") ||
          "no kilo serve targets discovered"
    return { mode: this.mode, ready: readyList.length > 0, url: readyList[0]?.url ?? null, error, targets: list.length }
  }

  /** Basic auth header for kilo serve, or null when the target has no auth. */
  authHeader(): string | null {
    return this.primaryTarget()?.authHeader() ?? null
  }

  baseUrl(): string | null {
    return this.primaryTarget()?.url ?? null
  }

  /** All tracked targets (attach mode); spawn mode exposes a single one once ready. */
  targets(): KiloTarget[] {
    return this.snapshotTargets(false)
  }

  readyTargets(): KiloTarget[] {
    return this.snapshotTargets(true)
  }

  /** Stable primary: first ready target (env target before manifest targets). */
  primaryTarget(): KiloTarget | null {
    return this.readyTargets()[0] ?? null
  }

  async init(): Promise<void> {
    this.stopped = false
    if (this.mode === "attached") {
      void this.reconcile()
      this.reconcileTimer = setInterval(() => void this.reconcile(), this.opts.attachProbeMs)
      this.reconcileTimer.unref()
    } else {
      this.spawnServer()
    }
  }

  /**
   * Health-poll hook (P0-1): force an immediate probe cycle — the watcher may
   * have just refreshed passwords or discovered a new serve process.
   */
  retryNow(): void {
    if (this.stopped) return
    if (this.mode === "attached") {
      void this.reconcile()
      return
    }
    if (!this.child && this.startAttempts < this.opts.maxStartAttempts) this.spawnServer()
  }

  private emitState() {
    this.emit("state", this.status)
  }

  // ------------------------------------------------------------- attach mode

  /**
   * One discovery+probe cycle: sync the target set from KILO_SERVER_URL plus
   * the watcher-written manifest (KILO_SERVERS_FILE), then probe every target
   * (readiness, rotated passwords, dead processes). Windows opening/closing
   * converge within one cycle each way.
   */
  private async reconcile(): Promise<void> {
    if (this.stopped || this.reconcileRunning) return
    this.reconcileRunning = true
    try {
      const desired = this.readDesiredTargets()
      let changed = false
      for (const key of [...this.attachTargets.keys()]) {
        if (!desired.has(key)) {
          this.attachTargets.delete(key)
          changed = true
        }
      }
      for (const d of desired.values()) {
        const cur = this.attachTargets.get(d.key)
        if (!cur) {
          this.attachTargets.set(d.key, { ...d, ready: false, error: null, readyAt: null, attempts: 0 })
          changed = true
        } else if (cur.url !== d.url || cur.password !== d.password || cur.pid !== d.pid) {
          cur.url = d.url
          cur.password = d.password
          cur.pid = d.pid
          changed = true
        }
      }
      await Promise.all([...this.attachTargets.values()].map((t) => this.probe(t)))
      if (changed) this.emitState()
    } finally {
      this.reconcileRunning = false
    }
  }

  /** env target (KILO_SERVER_URL + password file/env) plus one target per manifest entry. */
  private readDesiredTargets(): Map<string, Omit<AttachTarget, "ready" | "error" | "readyAt" | "attempts">> {
    const out = new Map<string, Omit<AttachTarget, "ready" | "error" | "readyAt" | "attempts">>()
    let envPort: number | undefined
    const envUrl = process.env.KILO_SERVER_URL?.trim()
    if (envUrl) {
      const url = envUrl.endsWith("/") ? envUrl.slice(0, -1) : envUrl
      try {
        const parsed = new URL(url)
        envPort = parsed.port ? Number(parsed.port) : undefined
      } catch {
        /* malformed env URL: still track it so the error is visible */
      }
      out.set("env", { key: "env", url, password: this.readPassword() })
    }
    // Manifest targets reuse the env URL's scheme/host (host.docker.internal
    // from inside the container) with each serve process's own port.
    const origin = originOf(envUrl)
    for (const entry of this.readManifest()) {
      if (entry.port === envPort) continue // the env target already covers this port
      out.set(`manifest:${entry.port}`, {
        key: `manifest:${entry.port}`,
        url: `${origin}:${entry.port}`,
        password: entry.password,
        pid: entry.pid,
      })
    }
    return out
  }

  /**
   * Password for the env target, re-read on every cycle: the VS Code
   * extension's kilo serve rotates its password on every restart, and
   * scripts/kilo-password-watch.sh mirrors the live value into
   * KILO_SERVER_PASSWORD_FILE (bind-mounted read-only into the container),
   * so a rotation recovers via the next probe without recreating the
   * container. Precedence: password file (empty content = unsecured target)
   * wins over the KILO_SERVER_PASSWORD env var.
   */
  private readPassword(): string | null {
    const file = process.env.KILO_SERVER_PASSWORD_FILE
    if (file) {
      try {
        return readFileSync(file, "utf8").trim() || null
      } catch {
        /* missing/unreadable file: fall back to the env var */
      }
    }
    return process.env.KILO_SERVER_PASSWORD || null
  }

  /** Watcher-written manifest of every running kilo serve (see scripts/kilo-password-watch.sh). */
  private readManifest(): ManifestEntry[] {
    const file = process.env.KILO_SERVERS_FILE
    if (!file) return []
    try {
      const raw: unknown = JSON.parse(readFileSync(file, "utf8"))
      if (!Array.isArray(raw)) return []
      const out: ManifestEntry[] = []
      for (const entry of raw) {
        if (!entry || typeof entry !== "object") continue
        const e = entry as { pid?: unknown; port?: unknown; password?: unknown }
        const port = Number(e.port)
        if (!Number.isInteger(port) || port <= 0 || port > 65_535) continue
        const password = typeof e.password === "string" && e.password ? e.password : null
        const pid = Number.isInteger(e.pid) ? (e.pid as number) : undefined
        out.push({ pid, port, password })
      }
      // Oldest process first: a stable primary for DB-backed requests.
      out.sort((a, b) => (a.pid ?? 0) - (b.pid ?? 0))
      return out
    } catch {
      /* missing/unparsable manifest (watcher not installed / mid-rotation): keep [] */
      return []
    }
  }

  private async probe(target: AttachTarget): Promise<void> {
    const before = `${target.ready}|${target.error}`
    try {
      const res = await fetch(`${target.url}/project`, {
        headers: target.password ? { Authorization: this.basicAuth(target.password) } : {},
        signal: AbortSignal.timeout(this.opts.attachTimeoutMs),
      })
      if (res.status === 401) {
        target.ready = false
        target.readyAt = null
        target.error = `kilo server at ${target.url} rejected credentials (401)`
      } else if (!res.ok) {
        target.ready = false
        target.readyAt = null
        target.error = `kilo server at ${target.url} returned ${res.status}`
      } else {
        target.ready = true
        target.error = null
        target.attempts = 0
        if (target.readyAt === null) target.readyAt = Date.now()
      }
    } catch (err) {
      target.ready = false
      target.readyAt = null
      target.attempts++
      const msg = err instanceof Error ? err.message : String(err)
      target.error =
        target.key === "env"
          ? `${target.attempts <= 1 ? "Cannot attach" : "Re-attaching"} to KILO_SERVER_URL (${target.url}): ${msg}`
          : `manifest target ${target.url} unreachable (${msg})`
    }
    if (`${target.ready}|${target.error}` !== before) this.emitState()
  }

  private basicAuth(password: string): string {
    return `Basic ${Buffer.from(`${this.username}:${password}`).toString("base64")}`
  }

  private snapshotTargets(readyOnly: boolean): KiloTarget[] {
    if (this.mode === "spawned") {
      if (!this.url || !this.ready) return []
      const url = this.url
      const password = this.password
      return [
        {
          key: "spawned",
          url,
          ready: true,
          error: null,
          authHeader: () => (password ? `Basic ${Buffer.from(`${this.username}:${password}`).toString("base64")}` : null),
        },
      ]
    }
    return [...this.attachTargets.values()]
      .filter((t) => !readyOnly || t.ready)
      .map((t) => ({
        key: t.key,
        url: t.url,
        ready: t.ready,
        error: t.error,
        authHeader: () => (t.password ? this.basicAuth(t.password) : null),
      }))
  }

  // ------------------------------------------------------------- spawn mode

  private spawnServer() {
    if (this.stopped) return
    if (this.startAttempts >= this.opts.maxStartAttempts) {
      this.setDown(
        `kilo serve failed to start after ${this.opts.maxStartAttempts} attempts: ${
          this.stderrTail.join("\n").trim() || "unknown error"
        }`,
      )
      this.emitState()
      return
    }
    this.startAttempts++

    const cli = process.env.KILO_CLI_PATH || "kilo"
    this.password = crypto.randomBytes(32).toString("hex")
    this.stderrTail = []

    let settled = false
    let child: ChildProcess
    try {
      child = spawn(cli, ["serve", "--port=0"], {
        env: {
          ...process.env,
          KILO_SERVER_PASSWORD: this.password,
          KILO_PARENT_PID: String(process.pid),
        },
        stdio: ["ignore", "pipe", "pipe"],
      })
    } catch (err) {
      this.fail(`Failed to spawn kilo CLI (${cli}): ${message(err)}`)
      return
    }
    this.child = child

    const timeout = setTimeout(() => {
      if (!settled) {
        this.fail(`kilo serve did not become ready within ${this.opts.startupTimeoutMs / 1000}s`)
        this.kill()
      }
    }, this.opts.startupTimeoutMs)

    let stdoutBuf = ""
    child.stdout?.setEncoding("utf8")
    child.stdout?.on("data", (chunk: string) => {
      stdoutBuf += chunk
      const m = READY_RE.exec(stdoutBuf)
      if (m && !settled) {
        settled = true
        clearTimeout(timeout)
        this.url = m[1]
        this.markReady()
        this.emitState()
      }
    })

    child.stderr?.setEncoding("utf8")
    child.stderr?.on("data", (chunk: string) => {
      this.stderrTail.push(chunk)
      if (this.stderrTail.length > 40) this.stderrTail.shift()
    })

    child.on("error", (err) => {
      clearTimeout(timeout)
      if (!settled) {
        settled = true
        this.fail(`kilo CLI error: ${message(err)}`)
      }
    })

    child.on("exit", (code, signal) => {
      clearTimeout(timeout)
      this.child = null
      if (this.stopped) return
      if (!settled) {
        settled = true
        // fail() emits state and schedules the restart (kill() below removed
        // the exit listeners, so this path runs exactly once per child).
        this.fail(`kilo serve exited before becoming ready (code=${code} signal=${signal})`)
      } else {
        this.setDown(`kilo serve exited unexpectedly (code=${code} signal=${signal}); restarting…`)
        this.emitState()
        this.scheduleRestart()
      }
    })

    this.killChild = () => {
      clearTimeout(timeout)
      this.kill()
    }
  }

  private kill() {
    const child = this.child
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    child.removeAllListeners("exit")
    child.on("exit", () => {})
    try {
      child.kill("SIGTERM")
      setTimeout(() => {
        try {
          child.kill("SIGKILL")
        } catch {
          /* already gone */
        }
      }, 3_000).unref()
    } catch {
      /* already gone */
    }
  }

  // ------------------------------------------------------------- lifecycle

  /** Enter the ready state; the spawn budget resets only after a healthy episode. */
  private markReady() {
    this.ready = true
    this.error = null
    this.readyAt = Date.now()
    this.scheduleHealthyReset()
  }

  private scheduleHealthyReset() {
    if (this.healthyTimer) clearTimeout(this.healthyTimer)
    const episodeAt = this.readyAt
    this.healthyTimer = setTimeout(() => {
      // Same ready episode that survived >= healthyResetMs: reset the budget (P0-2).
      if (this.readyAt === episodeAt && this.ready) this.startAttempts = 0
    }, this.opts.healthyResetMs)
    this.healthyTimer.unref()
  }

  private setDown(error: string) {
    this.ready = false
    this.readyAt = null
    if (this.healthyTimer) clearTimeout(this.healthyTimer)
    this.healthyTimer = null
    this.error = error
  }

  private fail(msg: string) {
    this.setDown(msg)
    this.emitState()
    this.scheduleRestart()
  }

  private scheduleRestart() {
    if (this.stopped) return
    const delay = Math.min(this.opts.restartBaseDelayMs * 2 ** Math.min(this.startAttempts - 1, 4), 15_000)
    this.restartTimer = setTimeout(() => this.spawnServer(), delay)
    this.restartTimer.unref()
  }

  stop() {
    this.stopped = true
    if (this.reconcileTimer) clearInterval(this.reconcileTimer)
    this.reconcileTimer = null
    if (this.healthyTimer) clearTimeout(this.healthyTimer)
    this.healthyTimer = null
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.killChild?.()
    for (const t of this.attachTargets.values()) {
      t.ready = false
      t.readyAt = null
    }
    this.setDown("stopped")
  }
}

function originOf(raw: string | undefined): string {
  if (!raw) return "http://127.0.0.1"
  try {
    const u = new URL(raw)
    return `${u.protocol}//${u.hostname}`
  } catch {
    return "http://127.0.0.1"
  }
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export const kilo = new KiloManager()
