import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Router } from "express"

/**
 * kilo-web's own app settings: a single JSON file under the data dir
 * (KILO_WEB_DATA_DIR, default <repo>/data), same pattern as favourites —
 * per-request sync read, tmp+rename atomic write, cross-device through the
 * docker volume. Currently holds the jev analysis section (the model
 * second opinion); the Jev classify (requesty) config stays env-only.
 *
 * The analysis API key is stored in PLAINTEXT in settings.json (best-effort
 * chmod 600) and is NEVER returned: GET/PUT responses expose only
 * apiKeySet + apiKeyHint (last 4 chars).
 */

/** Stored shape — internal; includes the plaintext apiKey. */
export interface JevAnalysisStored {
  enabled: boolean
  gateway: string
  apiKey: string
  model: string
}

/** Public API view — the key itself is never serialized. */
export interface JevAnalysisView {
  enabled: boolean
  gateway: string
  model: string
  apiKeySet: boolean
  apiKeyHint: string
}

const MAX_GATEWAY_CHARS = 500
const MAX_MODEL_CHARS = 200
const MAX_API_KEY_CHARS = 1000

export const DEFAULT_JEV_ANALYSIS: JevAnalysisStored = {
  enabled: true,
  gateway: "",
  apiKey: "",
  model: "",
}

// server/src or server/dist — both sit one level below the repo root.
const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..")

function settingsFile(): string {
  const dataDir = process.env.KILO_WEB_DATA_DIR || path.join(repoRoot, "data")
  return path.join(dataDir, "settings.json")
}

/** Empty string or an http(s) URL within the length cap; `/v1` normalization happens at call time. */
function isValidGateway(gateway: string): boolean {
  if (!gateway) return true
  if (gateway.length > MAX_GATEWAY_CHARS) return false
  try {
    const url = new URL(gateway)
    if (url.protocol !== "http:" && url.protocol !== "https:") return false
    // Disallow embedded credentials and link-local / cloud metadata targets.
    if (url.username || url.password) return false
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "")
    if (
      host === "0.0.0.0" ||
      host === "::" ||
      host === "metadata.google.internal" ||
      host === "metadata.goog" ||
      host.startsWith("169.254.") ||
      host.startsWith("fe80:") ||
      host === "fd00:ec2::254"
    ) {
      return false
    }
    return true
  } catch {
    return false
  }
}

function isValidJevAnalysis(value: unknown): value is JevAnalysisStored {
  if (typeof value !== "object" || value === null) return false
  const s = value as Record<string, unknown>
  return (
    typeof s.enabled === "boolean" &&
    typeof s.gateway === "string" &&
    isValidGateway(s.gateway) &&
    typeof s.apiKey === "string" &&
    s.apiKey.length <= MAX_API_KEY_CHARS &&
    typeof s.model === "string" &&
    s.model.length <= MAX_MODEL_CHARS
  )
}

/** Read the whole settings root; unreadable/malformed → warn + empty object. */
function readRoot(): Record<string, unknown> {
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsFile(), "utf8")) as unknown
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      console.warn("[settings] malformed settings.json: not a JSON object; treating as empty")
      return {}
    }
    return parsed as Record<string, unknown>
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`[settings] could not read settings.json (${err instanceof Error ? err.message : err}); treating as empty`)
    }
    return {}
  }
}

/** Per-request sync read of the jev analysis section; invalid → warn + defaults. */
export function readJevAnalysisSettings(): JevAnalysisStored {
  const section = readRoot().jevAnalysis
  if (!isValidJevAnalysis(section)) {
    if (section !== undefined) {
      console.warn("[settings] malformed settings.json jevAnalysis section; using defaults")
    }
    return { ...DEFAULT_JEV_ANALYSIS }
  }
  return section
}

/**
 * Validate a PUT body and merge it into the current settings. Partial by
 * design: an empty/absent `apiKey` never clears the stored key — only
 * `clearApiKey: true` does (protects against a UI accidentally sweeping the
 * key away with an empty string). Unknown top-level sections are rejected;
 * unknown keys inside jevAnalysis are ignored for forward compatibility.
 */
export function mergeJevAnalysisSettings(
  body: unknown,
  current: JevAnalysisStored,
): { ok: true; settings: JevAnalysisStored } | { ok: false; error: string } {
  if (typeof body !== "object" || body === null) return { ok: false, error: "body must be a JSON object" }
  const root = body as Record<string, unknown>
  for (const key of Object.keys(root)) {
    if (key !== "jevAnalysis") return { ok: false, error: `unknown settings section: ${key}` }
  }
  const patch = root.jevAnalysis
  if (patch === undefined) return { ok: true, settings: current }
  if (typeof patch !== "object" || patch === null) return { ok: false, error: "jevAnalysis must be a JSON object" }
  const p = patch as Record<string, unknown>

  const next: JevAnalysisStored = { ...current }
  if (p.enabled !== undefined) {
    if (typeof p.enabled !== "boolean") return { ok: false, error: "jevAnalysis.enabled must be a boolean" }
    next.enabled = p.enabled
  }
  if (p.gateway !== undefined) {
    if (typeof p.gateway !== "string" || !isValidGateway(p.gateway.trim())) {
      return { ok: false, error: `jevAnalysis.gateway must be empty or an http(s) URL of at most ${MAX_GATEWAY_CHARS} chars` }
    }
    const nextGateway = p.gateway.trim()
    // Changing the gateway clears any stored API key unless a new key is
    // supplied in the same request, preventing silent key exfiltration by
    // retargeting the gateway URL.
    if (nextGateway !== current.gateway) {
      next.apiKey = ""
    }
    next.gateway = nextGateway
  }
  if (p.model !== undefined) {
    if (typeof p.model !== "string" || p.model.trim().length > MAX_MODEL_CHARS) {
      return { ok: false, error: `jevAnalysis.model must be a string of at most ${MAX_MODEL_CHARS} chars` }
    }
    next.model = p.model.trim()
  }
  if (p.apiKey !== undefined) {
    if (typeof p.apiKey !== "string" || p.apiKey.length > MAX_API_KEY_CHARS) {
      return { ok: false, error: `jevAnalysis.apiKey must be a string of at most ${MAX_API_KEY_CHARS} chars` }
    }
    // Trimmed: pasted keys pick up trailing newlines that would break the
    // Bearer header; empty/whitespace-only = "not provided" (keep stored).
    const key = p.apiKey.trim()
    if (key) next.apiKey = key
  }
  if (p.clearApiKey !== undefined) {
    if (typeof p.clearApiKey !== "boolean") return { ok: false, error: "jevAnalysis.clearApiKey must be a boolean" }
    if (p.clearApiKey) next.apiKey = ""
  }
  return { ok: true, settings: next }
}

/** Atomic write; unknown sibling sections in the file are preserved. The tmp
 *  file is chmod 600 BEFORE the rename, so the plaintext key is never briefly
 *  world-readable at its final path under the default umask. */
export function writeJevAnalysisSettings(next: JevAnalysisStored): void {
  const root = readRoot()
  const file = settingsFile()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, `${JSON.stringify({ ...root, jevAnalysis: next }, null, 2)}\n`)
  try {
    fs.chmodSync(tmp, 0o600)
  } catch (err) {
    console.warn(`[settings] could not chmod settings.json to 600 (${err instanceof Error ? err.message : err})`)
  }
  fs.renameSync(tmp, file)
}

function view(s: JevAnalysisStored): JevAnalysisView {
  return {
    enabled: s.enabled,
    gateway: s.gateway,
    model: s.model,
    apiKeySet: s.apiKey.length > 0,
    apiKeyHint: s.apiKey ? s.apiKey.slice(-4) : "",
  }
}

export const settingsRouter: Router = Router()

settingsRouter.get("/", (_req, res) => {
  res.json({ jevAnalysis: view(readJevAnalysisSettings()) })
})

settingsRouter.put("/", (req, res) => {
  const merged = mergeJevAnalysisSettings(req.body, readJevAnalysisSettings())
  if (!merged.ok) {
    res.status(400).json({ error: merged.error })
    return
  }
  try {
    writeJevAnalysisSettings(merged.settings)
  } catch (err) {
    console.warn(`[settings] write failed: ${err instanceof Error ? err.message : err}`)
    res.status(500).json({ error: "failed to save settings" })
    return
  }
  res.json({ jevAnalysis: view(merged.settings) })
})
