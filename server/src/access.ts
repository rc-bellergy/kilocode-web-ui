import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

export interface Principal {
  authMethod: "cf-access" | "password"
  email: string | null
  role: "admin" | "member"
  projects: string[] | "*"
  agents: string[] | "*"
}

export interface ProjectRule {
  allowCommands: RegExp[]
  denyCommands: RegExp[]
}

export interface TriageSessionRecord {
  directory: string
  createdBy: string
  createdAt: number
}

export interface SessionAccess {
  triage: boolean
  createdBy: string | null
  canOperate: boolean
}

interface StoredUserEntry {
  role: "admin" | "member"
  enabled: boolean
  projects: string[] | "*"
  agents: string[] | "*"
}

interface ParsedAccessConfig {
  defaultMemberAgent: string
  users: Map<string, StoredUserEntry>
  projectRules: Map<string, ProjectRule>
}

interface FileCacheEntry<T> {
  mtimeMs: number
  size: number
  data: T
}

const DEFAULT_MEMBER_AGENT = "triage"

// server/src or server/dist — both sit one level below the repo root.
const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..")

type TriageLoadResult =
  | { ok: true; sessions: Map<string, TriageSessionRecord> }
  | { ok: false; error: string }

const accessCache = new Map<string, FileCacheEntry<ParsedAccessConfig>>()
const triageCache = new Map<string, FileCacheEntry<TriageLoadResult>>()

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function resolveDataFile(filename: string, env: NodeJS.ProcessEnv = process.env): string {
  const dataDir = env.KILO_WEB_DATA_DIR || path.join(repoRoot, "data")
  return path.resolve(dataDir, filename)
}

function emptyAccessConfig(): ParsedAccessConfig {
  return {
    defaultMemberAgent: DEFAULT_MEMBER_AGENT,
    users: new Map(),
    projectRules: new Map(),
  }
}

export function normalizeProjectPath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) return ""
  const collapsed = path.posix.normalize(trimmed).replace(/\/+$/, "")
  return collapsed || "/"
}

export function isPathInsideProject(projectDir: string, candidatePath: string): boolean {
  if (
    !projectDir.trim() ||
    !candidatePath.trim() ||
    projectDir.includes("\0") ||
    candidatePath.includes("\0")
  ) {
    return false
  }
  const normalizedProject = normalizeProjectPath(projectDir)
  if (!normalizedProject) return false
  const root = path.resolve(normalizedProject)
  const target = path.resolve(root, candidatePath)
  const rel = path.relative(root, target)
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

export function isProjectAllowed(
  principal: Principal,
  directory: string | null | undefined,
): boolean {
  if (principal.projects === "*") return true
  if (typeof directory !== "string") return false
  const normalized = normalizeProjectPath(directory)
  if (!normalized) return false
  return principal.projects.some((project) => normalizeProjectPath(project) === normalized)
}

function parseUniqueStringList(
  value: unknown,
  label: string,
  normalize: (item: string) => string,
): string[] {
  if (!Array.isArray(value)) {
    console.warn(`[access] invalid ${label}: expected an array`)
    return []
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (const rawItem of value) {
    if (typeof rawItem !== "string") {
      console.warn(`[access] dropped non-string entry in ${label}`)
      continue
    }
    const normalized = normalize(rawItem)
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    out.push(normalized)
  }
  return out
}

function compileRegexList(value: unknown, label: string): RegExp[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    console.warn(`[access] invalid ${label}: expected an array of regex strings`)
    return []
  }
  const out: RegExp[] = []
  for (const rawPattern of value) {
    if (typeof rawPattern !== "string" || rawPattern.length === 0) {
      console.warn(`[access] ignored invalid empty/non-string regex in ${label}`)
      continue
    }
    try {
      out.push(new RegExp(rawPattern))
    } catch (err) {
      console.warn(
        `[access] ignored invalid regex "${rawPattern}" in ${label}: ${err instanceof Error ? err.message : err}`,
      )
    }
  }
  return out
}

function parseAccessConfig(rawContent: string): ParsedAccessConfig {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawContent)
  } catch (err) {
    console.warn(
      `[access] malformed access.json (${err instanceof Error ? err.message : err}); treating as empty`,
    )
    return emptyAccessConfig()
  }
  if (!isRecord(parsed)) {
    console.warn("[access] malformed access.json: not a JSON object; treating as empty")
    return emptyAccessConfig()
  }

  let defaultMemberAgent = DEFAULT_MEMBER_AGENT
  if (parsed.defaultMemberAgent !== undefined) {
    if (typeof parsed.defaultMemberAgent === "string" && parsed.defaultMemberAgent.trim().length > 0) {
      defaultMemberAgent = parsed.defaultMemberAgent.trim()
    } else {
      console.warn(
        `[access] invalid defaultMemberAgent in access.json; falling back to "${DEFAULT_MEMBER_AGENT}"`,
      )
    }
  }

  const users = new Map<string, StoredUserEntry>()
  if (parsed.users !== undefined) {
    if (!isRecord(parsed.users)) {
      console.warn("[access] malformed access.json users section; treating as empty")
    } else {
      for (const [rawEmail, rawEntry] of Object.entries(parsed.users)) {
        const email = rawEmail.trim().toLowerCase()
        if (!email || !isRecord(rawEntry)) {
          console.warn(`[access] skipped invalid user entry "${rawEmail}" in access.json`)
          continue
        }
        if (rawEntry.enabled !== undefined && typeof rawEntry.enabled !== "boolean") {
          console.warn(`[access] skipped user "${email}": enabled must be a boolean`)
          continue
        }
        const enabled = rawEntry.enabled !== false
        if (rawEntry.role !== "admin" && rawEntry.role !== "member") {
          console.warn(`[access] skipped user "${email}": role must be "admin" or "member"`)
          continue
        }
        if (users.has(email)) {
          console.warn(`[access] duplicate user "${email}" in access.json (case-insensitive); later entry wins`)
        }
        if (rawEntry.role === "admin") {
          users.set(email, { role: "admin", enabled, projects: "*", agents: "*" })
          continue
        }
        const projects =
          rawEntry.projects === undefined
            ? []
            : parseUniqueStringList(rawEntry.projects, `users.${email}.projects`, normalizeProjectPath)
        let agents: string[]
        if (rawEntry.agents === undefined) {
          agents = [defaultMemberAgent]
        } else if (Array.isArray(rawEntry.agents)) {
          agents = parseUniqueStringList(rawEntry.agents, `users.${email}.agents`, (item) =>
            item.trim(),
          )
        } else {
          console.warn(
            `[access] invalid users.${email}.agents: expected an array; falling back to ["${defaultMemberAgent}"]`,
          )
          agents = [defaultMemberAgent]
        }
        users.set(email, { role: "member", enabled, projects, agents })
      }
    }
  }

  const projectRules = new Map<string, ProjectRule>()
  if (parsed.projectRules !== undefined) {
    if (!isRecord(parsed.projectRules)) {
      console.warn("[access] malformed access.json projectRules section; ignoring")
    } else {
      for (const [rawDir, rawRule] of Object.entries(parsed.projectRules)) {
        const dir = normalizeProjectPath(rawDir)
        if (!dir || !isRecord(rawRule)) {
          console.warn(`[access] skipped invalid projectRules entry "${rawDir}" in access.json`)
          continue
        }
        if (projectRules.has(dir)) {
          console.warn(`[access] duplicate projectRules entry "${dir}" in access.json; later entry wins`)
        }
        projectRules.set(dir, {
          allowCommands: compileRegexList(rawRule.allowCommands, `projectRules.${dir}.allowCommands`),
          denyCommands: compileRegexList(rawRule.denyCommands, `projectRules.${dir}.denyCommands`),
        })
      }
    }
  }

  return { defaultMemberAgent, users, projectRules }
}

function loadAccessConfig(env: NodeJS.ProcessEnv = process.env): ParsedAccessConfig {
  const file = resolveDataFile("access.json", env)
  let stat: fs.Stats
  try {
    stat = fs.statSync(file)
  } catch (err) {
    accessCache.delete(file)
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(
        `[access] could not stat access.json (${err instanceof Error ? err.message : err}); treating as empty`,
      )
    }
    return emptyAccessConfig()
  }

  const cached = accessCache.get(file)
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.data
  }

  let rawContent: string
  try {
    rawContent = fs.readFileSync(file, "utf8")
  } catch (err) {
    accessCache.delete(file)
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(
        `[access] could not read access.json (${err instanceof Error ? err.message : err}); treating as empty`,
      )
    }
    return emptyAccessConfig()
  }

  const parsed = parseAccessConfig(rawContent)
  accessCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, data: parsed })
  return parsed
}

export function resolveEmailPrincipal(
  email: string,
  env: NodeJS.ProcessEnv = process.env,
): Principal | null {
  const normalizedEmail = email.trim().toLowerCase()
  if (!normalizedEmail) return null
  const config = loadAccessConfig(env)
  const entry = config.users.get(normalizedEmail)
  if (!entry || !entry.enabled) return null
  return {
    authMethod: "cf-access",
    email: normalizedEmail,
    role: entry.role,
    projects: entry.projects === "*" ? "*" : [...entry.projects],
    agents: entry.agents === "*" ? "*" : [...entry.agents],
  }
}

export function getProjectRules(
  directory: string,
  env: NodeJS.ProcessEnv = process.env,
): ProjectRule {
  const normalized = normalizeProjectPath(directory)
  if (!normalized) return { allowCommands: [], denyCommands: [] }
  const rule = loadAccessConfig(env).projectRules.get(normalized)
  if (!rule) return { allowCommands: [], denyCommands: [] }
  return {
    allowCommands: [...rule.allowCommands],
    denyCommands: [...rule.denyCommands],
  }
}

export function hasConfiguredMembers(env: NodeJS.ProcessEnv = process.env): boolean {
  const config = loadAccessConfig(env)
  for (const entry of config.users.values()) {
    if (entry.role === "member" && entry.enabled) return true
  }
  return false
}

function parseTriageSessions(rawContent: string): TriageLoadResult {
  const map = new Map<string, TriageSessionRecord>()
  let parsed: unknown
  try {
    parsed = JSON.parse(rawContent)
  } catch (err) {
    const error = `malformed triage-sessions.json (${err instanceof Error ? err.message : err})`
    console.warn(`[access] ${error}`)
    return { ok: false, error }
  }
  if (!isRecord(parsed) || !isRecord(parsed.sessions)) {
    const error = "malformed triage-sessions.json: sessions must be a JSON object"
    console.warn(`[access] ${error}`)
    return { ok: false, error }
  }
  for (const [sessionID, rawEntry] of Object.entries(parsed.sessions)) {
    if (!sessionID || !isRecord(rawEntry)) {
      console.warn(`[access] skipped invalid triage session entry "${sessionID}"`)
      continue
    }
    if (
      typeof rawEntry.directory !== "string" ||
      typeof rawEntry.createdBy !== "string" ||
      typeof rawEntry.createdAt !== "number" ||
      !Number.isFinite(rawEntry.createdAt)
    ) {
      console.warn(`[access] skipped invalid triage session record "${sessionID}"`)
      continue
    }
    const directory = normalizeProjectPath(rawEntry.directory)
    const createdBy = rawEntry.createdBy.trim().toLowerCase()
    if (!directory || !createdBy) {
      console.warn(`[access] skipped triage session "${sessionID}" with empty directory or createdBy`)
      continue
    }
    map.set(sessionID, { directory, createdBy, createdAt: rawEntry.createdAt })
  }
  return { ok: true, sessions: map }
}

function loadTriageSessions(env: NodeJS.ProcessEnv = process.env): TriageLoadResult {
  const file = resolveDataFile("triage-sessions.json", env)
  let stat: fs.Stats
  try {
    stat = fs.statSync(file)
  } catch (err) {
    triageCache.delete(file)
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: true, sessions: new Map() }
    }
    const error = `could not stat triage-sessions.json (${err instanceof Error ? err.message : err})`
    console.warn(`[access] ${error}`)
    return { ok: false, error }
  }

  const cached = triageCache.get(file)
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.data
  }

  let rawContent: string
  try {
    rawContent = fs.readFileSync(file, "utf8")
  } catch (err) {
    triageCache.delete(file)
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: true, sessions: new Map() }
    }
    const error = `could not read triage-sessions.json (${err instanceof Error ? err.message : err})`
    console.warn(`[access] ${error}`)
    return { ok: false, error }
  }

  const parsed = parseTriageSessions(rawContent)
  triageCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, data: parsed })
  return parsed
}

function writeTriageSessions(
  sessions: Map<string, TriageSessionRecord>,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const file = resolveDataFile("triage-sessions.json", env)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const sessionsObj: Record<string, TriageSessionRecord> = Object.create(null)
  for (const [sessionID, record] of sessions.entries()) {
    sessionsObj[sessionID] = { ...record }
  }
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  try {
    fs.writeFileSync(tmp, `${JSON.stringify({ sessions: sessionsObj }, null, 2)}\n`, "utf8")
    try {
      fs.chmodSync(tmp, 0o600)
    } catch (err) {
      console.warn(
        `[access] could not chmod triage-sessions.json to 600 (${err instanceof Error ? err.message : err})`,
      )
    }
    fs.renameSync(tmp, file)
  } catch (err) {
    try {
      fs.unlinkSync(tmp)
    } catch {
      // Ignore cleanup failure when surfacing the primary write error.
    }
    throw err
  }
  try {
    const stat = fs.statSync(file)
    triageCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, data: { ok: true, sessions } })
  } catch {
    triageCache.delete(file)
  }
}

export function registerTriageSession(
  sessionID: string,
  record: { directory: string; createdBy: string; createdAt?: number },
  env: NodeJS.ProcessEnv = process.env,
): TriageSessionRecord {
  const normalizedDirectory = normalizeProjectPath(record.directory)
  const normalizedCreatedBy = record.createdBy.trim().toLowerCase()
  if (!sessionID || !normalizedDirectory || !normalizedCreatedBy) {
    throw new Error("sessionID, directory, and createdBy must be non-empty")
  }
  const loaded = loadTriageSessions(env)
  if (!loaded.ok) {
    throw new Error(`refusing to overwrite unreadable triage-sessions.json: ${loaded.error}`)
  }
  const stored: TriageSessionRecord = {
    directory: normalizedDirectory,
    createdBy: normalizedCreatedBy,
    createdAt: record.createdAt ?? Date.now(),
  }
  const next = new Map(loaded.sessions)
  next.set(sessionID, stored)
  writeTriageSessions(next, env)
  return { ...stored }
}

export type TriageSessionLookup =
  | { status: "found"; record: TriageSessionRecord }
  | { status: "not_found" }
  | { status: "error"; error: string }

export function lookupTriageSession(
  sessionID: string,
  env: NodeJS.ProcessEnv = process.env,
): TriageSessionLookup {
  const loaded = loadTriageSessions(env)
  if (!loaded.ok) return { status: "error", error: loaded.error }
  const record = loaded.sessions.get(sessionID)
  return record ? { status: "found", record: { ...record } } : { status: "not_found" }
}

export function getTriageSession(
  sessionID: string,
  env: NodeJS.ProcessEnv = process.env,
): TriageSessionRecord | null {
  const loaded = loadTriageSessions(env)
  if (!loaded.ok) return null
  const record = loaded.sessions.get(sessionID)
  return record ? { ...record } : null
}

export function removeTriageSession(
  sessionID: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const loaded = loadTriageSessions(env)
  if (!loaded.ok) {
    throw new Error(`refusing to modify unreadable triage-sessions.json: ${loaded.error}`)
  }
  if (!loaded.sessions.has(sessionID)) return false
  const next = new Map(loaded.sessions)
  next.delete(sessionID)
  writeTriageSessions(next, env)
  return true
}

export function listTriageSessionDirectories(env: NodeJS.ProcessEnv = process.env): string[] {
  const loaded = loadTriageSessions(env)
  if (!loaded.ok) return []
  const seen = new Set<string>()
  for (const record of loaded.sessions.values()) {
    seen.add(record.directory)
  }
  return Array.from(seen)
}

export function computeSessionAccess(
  principal: Principal,
  sessionID: string,
  sessionDirectory?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): SessionAccess {
  const record = getTriageSession(sessionID, env)
  if (principal.role === "admin") {
    return {
      triage: record !== null,
      createdBy: record?.createdBy ?? null,
      canOperate: true,
    }
  }
  if (!record) {
    return {
      triage: false,
      createdBy: null,
      canOperate: false,
    }
  }
  const matchesCreator =
    principal.email !== null && record.createdBy === principal.email.trim().toLowerCase()
  const matchesDirectory =
    sessionDirectory == null || normalizeProjectPath(sessionDirectory) === record.directory
  return {
    triage: true,
    createdBy: record.createdBy,
    canOperate: matchesCreator && matchesDirectory && isProjectAllowed(principal, record.directory),
  }
}

export function resetAccessCaches(): void {
  accessCache.clear()
  triageCache.clear()
}
