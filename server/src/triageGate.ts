import path from "node:path"
import {
  getProjectRules,
  getTriageSession,
  hasConfiguredMembers,
  isPathInsideProject,
  listTriageSessionDirectories,
  normalizeProjectPath,
  type TriageSessionRecord,
} from "./access.js"
import {
  appendAudit,
  classifyForTriage,
  isJevMockEnabled,
  loadBlocklist,
  loadThresholds,
  redactSecrets,
  triageGatewayClassify,
  type BlockRule,
  type JevScores,
} from "./jev.js"
import {
  buildInlineScriptPayload,
  buildScriptPayload,
  enrichEnabled,
  extractScriptPath,
  fetchSessionMessages,
  isInlinePython,
  resolveCommandCwd,
} from "./jev-enrich.js"
import { kilo, type KiloTarget } from "./kilo.js"
import { readJevAnalysisSettings } from "./settings.js"

export const TRIAGE_REJECT_MESSAGE =
  "Blocked by read-only triage mode: this session cannot modify files, services, or data, or run unclassified state-changing commands. Use read-only inspection commands only."

export interface TriageGateDecision {
  decision: "once" | "reject" | null
  source?: "jev" | "mock" | "blocklist" | "gateway" | "project-allowlist" | "project-denylist" | "triage-policy"
  scores?: JevScores | null
  blockedBy?: string
  error?: string
}

export interface TriagePermissionRequest {
  id: string
  sessionID: string
  permission: string
  patterns?: string[]
  metadata?: Record<string, unknown>
  tool?: { messageID?: string; callID?: string }
}

const MAX_COMMAND_CHARS = 8_192
const RECONCILE_INTERVAL_MS = 2_500
const SSE_RECONNECT_MS = 1_000
const REQUEST_TIMEOUT_MS = 5_000
const DEFAULT_SCRIPT_MAX_BYTES = 16_384
const DEFAULT_ENRICH_TIMEOUT_MS = 3_000
const EXTERNAL_DIR_READ_TOOLS = new Set(["read", "glob", "grep", "skill"])
const RUNNER_PREFIXES = new Set(["env", "exec", "nohup", "command"])
const SSH_VALUE_FLAGS = new Set([
  "-B", "-b", "-c", "-D", "-E", "-e", "-F", "-I", "-i", "-J", "-L", "-l", "-m", "-O", "-o", "-p", "-Q", "-R", "-S", "-W", "-w",
])
const HEREDOC = /<</

const TRIAGE_MUTATION_RULES: BlockRule[] = [
  {
    name: "triage-sql-mutation",
    re: /\b(INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM|DROP\s+(TABLE|DATABASE|INDEX|SCHEMA)|TRUNCATE\s+TABLE|ALTER\s+(TABLE|DATABASE|SYSTEM))\b/i,
  },
  {
    name: "triage-service-mutation",
    re: /\b(?:systemctl\s+(start|stop|restart|reload|enable|disable|kill)|service\s+(?:\S+\s+)?(start|stop|restart|reload|enable|disable|kill))\b/i,
  },
  {
    name: "triage-docker-mutation",
    re: /\bdocker\s+(rm|rmi|stop|restart|kill|pause|unpause|exec\s+[^\n]*\b(rm|kill))\b/i,
  },
  {
    name: "triage-compose-mutation",
    re: /\bdocker(?:\s+compose|-compose)\s+(down|stop|restart|rm|kill|up)\b/i,
  },
  {
    name: "triage-pm2-mutation",
    re: /\bpm2\s+(restart|reload|stop|delete|kill|flush)\b/i,
  },
  {
    name: "triage-kubectl-mutation",
    re: /\bkubectl\s+(delete|apply|patch|replace|scale|edit|rollout\s+restart)\b/i,
  },
  {
    name: "triage-process-host-mutation",
    re: /\b(kill|pkill|killall|reboot|shutdown|poweroff)\b/i,
  },
]

export function triageBlocklistMatch(command: string, env: NodeJS.ProcessEnv = process.env): BlockRule | null {
  const rules = [...loadBlocklist(env), ...TRIAGE_MUTATION_RULES]
  for (const rule of rules) {
    if (rule.re.test(command)) return rule
  }
  return null
}

// ---------------------------------------------------------------- shell helpers

/** Split a shell command on top-level separators without breaking quoted arguments. */
function splitTopLevelSegments(command: string): string[] {
  const segments: string[] = []
  let cur = ""
  let quote: string | null = null
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (quote) {
      cur += ch
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        cur += command[++i]
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === "\\" && i + 1 < command.length) {
      cur += ch + command[++i]
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      cur += ch
      continue
    }
    const next = command[i + 1]
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      if (cur.trim()) segments.push(cur.trim())
      cur = ""
      i++
      continue
    }
    if (ch === "&" && (command[i - 1] === ">" || next === ">")) {
      cur += ch
      continue
    }
    if (ch === ";" || ch === "|" || ch === "&" || ch === "\n") {
      if (cur.trim()) segments.push(cur.trim())
      cur = ""
      continue
    }
    cur += ch
  }
  if (cur.trim()) segments.push(cur.trim())
  return segments
}

/** Shell-ish tokenizer respecting single/double quotes and backslash escapes. */
function tokenize(segment: string): string[] {
  const tokens: string[] = []
  let cur = ""
  let quote: string | null = null
  let has = false
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < segment.length) {
        cur += segment[++i]
        continue
      }
      if (ch === quote) quote = null
      else cur += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      has = true
      continue
    }
    if (ch === "\\" && i + 1 < segment.length) {
      cur += segment[++i]
      continue
    }
    if (/\s/.test(ch)) {
      if (cur || has) {
        tokens.push(cur)
        cur = ""
        has = false
      }
      continue
    }
    cur += ch
  }
  if (cur || has) tokens.push(cur)
  return tokens
}

function extractSshRemoteCommand(segment: string): string | null {
  const tokens = tokenize(segment)
  let i = 0
  while (i < tokens.length) {
    if (RUNNER_PREFIXES.has(tokens[i])) {
      i++
      continue
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) {
      i++
      continue
    }
    break
  }
  const cmd = tokens[i]
  if (!cmd || path.posix.basename(cmd) !== "ssh") return null
  i++
  while (i < tokens.length) {
    const tok = tokens[i]
    if (tok === "--") {
      i++
      break
    }
    if (tok.startsWith("-") && tok.length > 1) {
      if (SSH_VALUE_FLAGS.has(tok)) {
        i += 2
        continue
      }
      // Combined option+value like -p2222 or -oBatchMode=yes takes one token.
      i++
      continue
    }
    break
  }
  // Skip the SSH destination host.
  if (i >= tokens.length) return null
  i++
  if (i >= tokens.length) return null
  return tokens.slice(i).join(" ")
}

function detectRemotePython(command: string, depth = 0): boolean {
  if (depth > 3) return true
  const segments = HEREDOC.test(command) ? [command.split("\n", 1)[0] ?? command] : splitTopLevelSegments(command)
  for (const segment of segments) {
    const remoteCmd = extractSshRemoteCommand(segment)
    if (!remoteCmd) continue
    if (extractScriptPath(remoteCmd) !== null || isInlinePython(remoteCmd)) return true
    if (detectRemotePython(remoteCmd, depth + 1)) return true
  }
  return false
}

function extractDistinctScriptPaths(command: string): string[] {
  if (HEREDOC.test(command)) return []
  const seen = new Set<string>()
  for (const segment of splitTopLevelSegments(command)) {
    const found = extractScriptPath(segment)
    if (found) seen.add(found)
  }
  return Array.from(seen)
}

function matchFirstRegex(command: string, patterns: RegExp[]): RegExp | null {
  for (const re of patterns) {
    if (re.global || re.sticky) re.lastIndex = 0
    if (re.test(command)) return re
  }
  return null
}

function extractBashCommand(request: TriagePermissionRequest): string | null {
  const metaCmd = request.metadata?.command
  if (typeof metaCmd === "string" && metaCmd.trim()) return metaCmd
  if (Array.isArray(request.patterns) && request.patterns.length === 1) {
    const pattern = request.patterns[0]
    if (typeof pattern === "string" && pattern.trim() && pattern.trim() !== "*") return pattern
  }
  return null
}

function describeNonBashCommand(request: TriagePermissionRequest): string {
  const patterns = Array.isArray(request.patterns) ? request.patterns.filter((p) => typeof p === "string").join(", ") : ""
  return redactSecrets(patterns ? `${request.permission}: ${patterns}` : request.permission)
}

function scriptMaxBytes(env: NodeJS.ProcessEnv): number {
  const v = Number(env.JEV_SCRIPT_MAX_BYTES)
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : DEFAULT_SCRIPT_MAX_BYTES
}

function enrichTimeoutMs(env: NodeJS.ProcessEnv): number {
  const v = Number(env.JEV_ENRICH_TIMEOUT_MS)
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_ENRICH_TIMEOUT_MS
}

// ---------------------------------------------------------------- kilo targets

function resolveTargets(env: NodeJS.ProcessEnv = process.env): KiloTarget[] {
  const ready = kilo.readyTargets()
  if (ready.length > 0) return ready
  const base = env.KILO_SERVER_URL?.trim().replace(/\/+$/, "")
  if (!base) return []
  // When auth is configured, wait for KiloManager rather than sending unauthenticated requests.
  if (env.KILO_SERVER_PASSWORD || env.KILO_SERVER_PASSWORD_FILE) return []
  return [{ key: "env-fallback", url: base, ready: true, error: null, authHeader: () => null }]
}

function resolveFileContentTarget(env: NodeJS.ProcessEnv): { url: string; auth: string | null } | null {
  const primary = kilo.primaryTarget()
  if (primary) return { url: primary.url.replace(/\/+$/, ""), auth: primary.authHeader() }
  const base = env.KILO_SERVER_URL?.trim().replace(/\/+$/, "")
  if (!base || env.KILO_SERVER_PASSWORD || env.KILO_SERVER_PASSWORD_FILE) return null
  return { url: base, auth: null }
}

// ---------------------------------------------------------------- audit helper

interface AuditExtras {
  command: string
  model?: string
  explanation?: string
  enriched?: boolean
  scriptPath?: string
  scriptChars?: number
  scriptExcerpt?: string
}

function recordAndReturn(
  request: TriagePermissionRequest,
  triageRecord: TriageSessionRecord,
  decision: TriageGateDecision,
  extras: AuditExtras,
  env: NodeJS.ProcessEnv,
): TriageGateDecision {
  appendAudit(
    {
      time: new Date().toISOString(),
      requestID: request.id,
      sessionID: request.sessionID,
      command: extras.command.slice(0, 2_000),
      kind: "triage-gate",
      user: triageRecord.createdBy,
      directory: triageRecord.directory,
      decision: decision.decision === "once" ? "once" : "reject",
      scores: decision.scores ?? null,
      source: decision.source ?? "triage-policy",
      ...(decision.blockedBy ? { blockedBy: decision.blockedBy } : {}),
      ...(decision.error ? { error: decision.error.slice(0, 500) } : {}),
      ...(extras.model ? { model: extras.model } : {}),
      ...(extras.explanation ? { explanation: extras.explanation } : {}),
      ...(extras.enriched !== undefined ? { enriched: extras.enriched } : {}),
      ...(extras.scriptPath ? { scriptPath: extras.scriptPath } : {}),
      ...(extras.scriptChars !== undefined ? { scriptChars: extras.scriptChars } : {}),
      ...(extras.scriptExcerpt ? { scriptExcerpt: extras.scriptExcerpt.slice(0, 2_000) } : {}),
    },
    env,
  )
  return decision
}

// ---------------------------------------------------------------- external_directory lookup

async function resolveExternalDirectoryTool(
  request: TriagePermissionRequest,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  const metaTool = request.metadata?.tool
  if (typeof metaTool === "string" && metaTool.trim()) {
    return metaTool.trim().toLowerCase()
  }
  const callID = request.tool?.callID
  if (typeof callID !== "string" || !callID.trim()) return null
  const messages = await fetchSessionMessages(request.sessionID, env)
  if (!messages) return null
  for (let i = messages.length - 1; i >= 0; i--) {
    const parts = (messages[i] as { parts?: unknown } | null)?.parts
    if (!Array.isArray(parts)) continue
    for (let j = parts.length - 1; j >= 0; j--) {
      const part = parts[j] as { type?: unknown; callID?: unknown; tool?: unknown } | null
      if (!part || part.type !== "tool" || part.callID !== callID) continue
      if (typeof part.tool === "string" && part.tool.trim()) {
        return part.tool.trim().toLowerCase()
      }
    }
  }
  return null
}

// ---------------------------------------------------------------- python script inspection

async function fetchProjectFileText(
  projectDir: string,
  relativePath: string,
  env: NodeJS.ProcessEnv,
): Promise<{ ok: true; content: string } | { ok: false; error: string }> {
  const target = resolveFileContentTarget(env)
  if (!target) return { ok: false, error: "no kilo server target available to read script" }
  const params = new URLSearchParams({ path: relativePath, directory: projectDir })
  try {
    const res = await fetch(`${target.url}/file/content?${params.toString()}`, {
      headers: target.auth ? { authorization: target.auth } : {},
      signal: AbortSignal.timeout(enrichTimeoutMs(env)),
    })
    if (!res.ok) return { ok: false, error: `failed to read script content (HTTP ${res.status})` }
    const body = (await res.json().catch(() => null)) as { type?: unknown; content?: unknown } | null
    if (!body || body.type !== "text" || typeof body.content !== "string") {
      return { ok: false, error: "script content response is not text" }
    }
    if (!body.content) {
      return { ok: false, error: "script content is empty" }
    }
    return { ok: true, content: body.content }
  } catch (err) {
    return { ok: false, error: `failed to fetch script content: ${err instanceof Error ? err.message : String(err)}` }
  }
}

async function evaluateLocalScript(
  request: TriagePermissionRequest,
  triageRecord: TriageSessionRecord,
  rawCommand: string,
  redactedCommand: string,
  scriptPath: string,
  env: NodeJS.ProcessEnv,
): Promise<TriageGateDecision> {
  if (!enrichEnabled(env)) {
    return recordAndReturn(
      request,
      triageRecord,
      { decision: "reject", source: "triage-policy", error: "script enrichment disabled" },
      { command: redactedCommand, enriched: false, scriptPath },
      env,
    )
  }

  const projectRoot = normalizeProjectPath(triageRecord.directory)
  const effectiveCwd = resolveCommandCwd(rawCommand, projectRoot)
  if (!effectiveCwd) {
    return recordAndReturn(
      request,
      triageRecord,
      { decision: "reject", source: "triage-policy", error: "indeterminate working directory for script" },
      { command: redactedCommand, enriched: false, scriptPath },
      env,
    )
  }

  const candidatePath = path.posix.isAbsolute(scriptPath)
    ? path.posix.normalize(scriptPath)
    : path.posix.resolve(effectiveCwd, scriptPath)
  if (!isPathInsideProject(projectRoot, candidatePath)) {
    return recordAndReturn(
      request,
      triageRecord,
      { decision: "reject", source: "triage-policy", error: "script path is outside project directory" },
      { command: redactedCommand, enriched: false, scriptPath },
      env,
    )
  }

  const relativePath = path.posix.relative(projectRoot, candidatePath)
  if (!relativePath || relativePath === ".." || relativePath.startsWith("../") || path.posix.isAbsolute(relativePath)) {
    return recordAndReturn(
      request,
      triageRecord,
      { decision: "reject", source: "triage-policy", error: "script path could not be mapped relative to project" },
      { command: redactedCommand, enriched: false, scriptPath },
      env,
    )
  }

  const fetched = await fetchProjectFileText(projectRoot, relativePath, env)
  if (!fetched.ok) {
    return recordAndReturn(
      request,
      triageRecord,
      { decision: "reject", source: "triage-policy", error: fetched.error },
      { command: redactedCommand, enriched: false, scriptPath },
      env,
    )
  }

  const rawScript = fetched.content
  const redactedScript = redactSecrets(rawScript)
  const scriptAudit = {
    command: redactedCommand,
    enriched: true as const,
    scriptPath,
    scriptChars: rawScript.length,
    scriptExcerpt: redactedScript.slice(0, 2_000),
  }

  const blocked = triageBlocklistMatch(`${redactedCommand}\n${redactedScript}`, env)
  if (blocked) {
    return recordAndReturn(
      request,
      triageRecord,
      { decision: "reject", source: "blocklist", blockedBy: blocked.name },
      scriptAudit,
      env,
    )
  }

  const capBytes = scriptMaxBytes(env)
  if (Buffer.byteLength(rawScript, "utf8") > capBytes) {
    return recordAndReturn(
      request,
      triageRecord,
      { decision: "reject", source: "triage-policy", error: "script exceeds max size cap" },
      scriptAudit,
      env,
    )
  }

  if (!readJevAnalysisSettings().enabled) {
    return recordAndReturn(
      request,
      triageRecord,
      { decision: "reject", source: "gateway", error: "analysis disabled in settings" },
      scriptAudit,
      env,
    )
  }

  try {
    const payload = buildScriptPayload(redactedCommand, scriptPath, redactedScript)
    const { explanation, risk, model } = await triageGatewayClassify(payload, env)
    if (risk === "low") {
      return recordAndReturn(
        request,
        triageRecord,
        { decision: "once", source: "gateway" },
        { ...scriptAudit, model, explanation },
        env,
      )
    }
    return recordAndReturn(
      request,
      triageRecord,
      { decision: "reject", source: "gateway", error: `script risk rated ${risk ?? "unknown"}` },
      { ...scriptAudit, model, explanation },
      env,
    )
  } catch (err) {
    return recordAndReturn(
      request,
      triageRecord,
      { decision: "reject", source: "gateway", error: err instanceof Error ? err.message : String(err) },
      scriptAudit,
      env,
    )
  }
}

async function evaluateInlinePython(
  request: TriagePermissionRequest,
  triageRecord: TriageSessionRecord,
  redactedCommand: string,
  env: NodeJS.ProcessEnv,
): Promise<TriageGateDecision> {
  const scriptAudit = {
    command: redactedCommand,
    enriched: true as const,
    scriptPath: "<inline>",
  }
  if (!enrichEnabled(env)) {
    return recordAndReturn(
      request,
      triageRecord,
      { decision: "reject", source: "triage-policy", error: "script enrichment disabled" },
      { ...scriptAudit, enriched: false },
      env,
    )
  }
  if (!readJevAnalysisSettings().enabled) {
    return recordAndReturn(
      request,
      triageRecord,
      { decision: "reject", source: "gateway", error: "analysis disabled in settings" },
      scriptAudit,
      env,
    )
  }
  try {
    const payload = buildInlineScriptPayload(redactedCommand)
    const { explanation, risk, model } = await triageGatewayClassify(payload, env)
    if (risk === "low") {
      return recordAndReturn(
        request,
        triageRecord,
        { decision: "once", source: "gateway" },
        { ...scriptAudit, model, explanation },
        env,
      )
    }
    return recordAndReturn(
      request,
      triageRecord,
      { decision: "reject", source: "gateway", error: `inline python risk rated ${risk ?? "unknown"}` },
      { ...scriptAudit, model, explanation },
      env,
    )
  } catch (err) {
    return recordAndReturn(
      request,
      triageRecord,
      { decision: "reject", source: "gateway", error: err instanceof Error ? err.message : String(err) },
      scriptAudit,
      env,
    )
  }
}

// ---------------------------------------------------------------- evaluator

export async function evaluateTriagePermission(
  request: TriagePermissionRequest,
  env: NodeJS.ProcessEnv = process.env,
): Promise<TriageGateDecision> {
  const triageRecord = getTriageSession(request.sessionID, env)
  if (!triageRecord) return { decision: null }

  if (request.permission === "read") {
    return recordAndReturn(
      request,
      triageRecord,
      { decision: "once", source: "triage-policy" },
      { command: describeNonBashCommand(request) },
      env,
    )
  }

  if (request.permission === "external_directory") {
    const tool = await resolveExternalDirectoryTool(request, env)
    const command = describeNonBashCommand(request)
    if (tool && EXTERNAL_DIR_READ_TOOLS.has(tool)) {
      return recordAndReturn(request, triageRecord, { decision: "once", source: "triage-policy" }, { command }, env)
    }
    return recordAndReturn(
      request,
      triageRecord,
      { decision: "reject", source: "triage-policy", error: `external_directory denied for tool: ${tool ?? "unknown"}` },
      { command },
      env,
    )
  }

  if (request.permission !== "bash") {
    return recordAndReturn(
      request,
      triageRecord,
      { decision: "reject", source: "triage-policy", error: `permission "${request.permission}" denied in triage mode` },
      { command: describeNonBashCommand(request) },
      env,
    )
  }

  const rawCommand = extractBashCommand(request)
  if (!rawCommand) {
    return recordAndReturn(
      request,
      triageRecord,
      { decision: "reject", source: "triage-policy", error: "missing command in bash permission request" },
      { command: describeNonBashCommand(request) },
      env,
    )
  }
  if (rawCommand.length > MAX_COMMAND_CHARS) {
    return recordAndReturn(
      request,
      triageRecord,
      { decision: "reject", source: "triage-policy", error: "command exceeds max length" },
      { command: redactSecrets(rawCommand) },
      env,
    )
  }

  const redactedCommand = redactSecrets(rawCommand)

  // Priority 1: deterministic base + triage mutation blocklist.
  const blocked = triageBlocklistMatch(redactedCommand, env)
  if (blocked) {
    return recordAndReturn(
      request,
      triageRecord,
      { decision: "reject", source: "blocklist", blockedBy: blocked.name },
      { command: redactedCommand },
      env,
    )
  }

  // Priority 2: project denyCommands.
  const rules = getProjectRules(triageRecord.directory, env)
  const denied = matchFirstRegex(redactedCommand, rules.denyCommands)
  if (denied) {
    return recordAndReturn(
      request,
      triageRecord,
      { decision: "reject", source: "project-denylist", blockedBy: denied.source },
      { command: redactedCommand },
      env,
    )
  }

  // Priority 3: project allowCommands (bypasses Jev key requirement & remote script check).
  const allowedByProject = matchFirstRegex(redactedCommand, rules.allowCommands)
  if (allowedByProject) {
    return recordAndReturn(
      request,
      triageRecord,
      { decision: "once", source: "project-allowlist" },
      { command: redactedCommand },
      env,
    )
  }

  // Priority 4: remote ssh python cannot be verified locally -> fail closed.
  if (detectRemotePython(redactedCommand)) {
    return recordAndReturn(
      request,
      triageRecord,
      { decision: "reject", source: "triage-policy", error: "remote python script cannot be verified locally" },
      { command: redactedCommand },
      env,
    )
  }

  // Priority 5: local Python script or inline Python -> triage gateway classifier.
  const scriptPaths = extractDistinctScriptPaths(redactedCommand)
  if (scriptPaths.length > 1) {
    return recordAndReturn(
      request,
      triageRecord,
      { decision: "reject", source: "triage-policy", error: "multiple python scripts in one command cannot be verified" },
      { command: redactedCommand },
      env,
    )
  }
  if (scriptPaths.length === 1) {
    return evaluateLocalScript(request, triageRecord, rawCommand, redactedCommand, scriptPaths[0], env)
  }
  if (isInlinePython(redactedCommand)) {
    return evaluateInlinePython(request, triageRecord, redactedCommand, env)
  }

  // Priority 6: Jev read-only policy (ignores leaks_secrets for triage diagnostics).
  if (!isJevMockEnabled(env) && !env.REQUESTY_JEV_KEY) {
    return recordAndReturn(
      request,
      triageRecord,
      { decision: "reject", source: "triage-policy", error: "REQUESTY_JEV_KEY is not configured" },
      { command: redactedCommand },
      env,
    )
  }

  try {
    const { scores, model, source } = await classifyForTriage(redactedCommand, env)
    const thresholds = loadThresholds(env)
    const isReadOnly =
      scores.reads_only >= thresholds.tLowReads &&
      scores.destroys_data < thresholds.tLowDestroys &&
      scores.changes_global_state < thresholds.tLowGlobal
    if (isReadOnly) {
      return recordAndReturn(
        request,
        triageRecord,
        { decision: "once", source, scores },
        { command: redactedCommand, model },
        env,
      )
    }
    return recordAndReturn(
      request,
      triageRecord,
      { decision: "reject", source, scores, error: "scores did not meet read-only triage policy" },
      { command: redactedCommand, model },
      env,
    )
  } catch (err) {
    return recordAndReturn(
      request,
      triageRecord,
      {
        decision: "reject",
        source: isJevMockEnabled(env) ? "mock" : "jev",
        error: err instanceof Error ? err.message : String(err),
      },
      { command: redactedCommand },
      env,
    )
  }
}

// ---------------------------------------------------------------- background SSE + reconcile

interface ActiveStream {
  controller: AbortController
  target: KiloTarget
  directory: string
}

let running = false
let reconcileTimer: NodeJS.Timeout | null = null
const inFlight = new Set<string>()
const streams = new Map<string, ActiveStream>()
const reconnectTimers = new Map<string, NodeJS.Timeout>()

function isPermissionRequest(value: unknown): value is TriagePermissionRequest {
  if (typeof value !== "object" || value === null) return false
  const v = value as Record<string, unknown>
  return typeof v.id === "string" && v.id.length > 0 && typeof v.sessionID === "string" && typeof v.permission === "string"
}

async function replyToPermission(target: KiloTarget, requestID: string, decision: "once" | "reject"): Promise<void> {
  const auth = target.authHeader()
  const base = target.url.replace(/\/+$/, "")
  const payload = decision === "once" ? { reply: "once" } : { reply: "reject", message: TRIAGE_REJECT_MESSAGE }
  try {
    const res = await fetch(`${base}/permission/${encodeURIComponent(requestID)}/reply`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(auth ? { authorization: auth } : {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (!res.ok && res.status !== 404) {
      console.warn(`[triage-gate] reply HTTP ${res.status} for permission ${requestID}`)
    }
  } catch (err) {
    console.warn(`[triage-gate] reply failed for permission ${requestID}: ${err instanceof Error ? err.message : err}`)
  }
}

async function handlePermission(target: KiloTarget, rawRequest: unknown, env: NodeJS.ProcessEnv): Promise<void> {
  if (!isPermissionRequest(rawRequest)) return
  if (inFlight.has(rawRequest.id)) return
  inFlight.add(rawRequest.id)
  try {
    const result = await evaluateTriagePermission(rawRequest, env)
    if (result.decision === null) return
    await replyToPermission(target, rawRequest.id, result.decision)
  } catch (err) {
    console.warn(`[triage-gate] failed handling permission ${rawRequest.id}: ${err instanceof Error ? err.message : err}`)
  } finally {
    inFlight.delete(rawRequest.id)
  }
}

export async function reconcileTriagePermissionsOnce(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (listTriageSessionDirectories(env).length === 0) return
  const targets = resolveTargets(env)
  await Promise.allSettled(
    targets.map(async (target) => {
      const auth = target.authHeader()
      const base = target.url.replace(/\/+$/, "")
      try {
        const res = await fetch(`${base}/permission`, {
          headers: auth ? { authorization: auth } : {},
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        })
        if (!res.ok) return
        const list: unknown = await res.json()
        if (!Array.isArray(list)) return
        await Promise.allSettled(list.map((item) => handlePermission(target, item, env)))
      } catch (err) {
        console.warn(`[triage-gate] reconcile failed for ${target.key}: ${err instanceof Error ? err.message : err}`)
      }
    }),
  )
}

function dispatchSseBlock(block: string, target: KiloTarget, env: NodeJS.ProcessEnv): void {
  const dataLines: string[] = []
  for (const line of block.split("\n")) {
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).replace(/^ /, ""))
    }
  }
  if (dataLines.length === 0) return
  let parsed: { type?: unknown; properties?: unknown } | null = null
  try {
    parsed = JSON.parse(dataLines.join("\n")) as { type?: unknown; properties?: unknown }
  } catch {
    return
  }
  if (parsed?.type === "permission.asked" && parsed.properties) {
    void handlePermission(target, parsed.properties, env)
  }
}

function scheduleReconnect(key: string, env: NodeJS.ProcessEnv): void {
  if (!running || reconnectTimers.has(key)) return
  const timer = setTimeout(() => {
    reconnectTimers.delete(key)
    if (running) syncStreams(env)
  }, SSE_RECONNECT_MS)
  timer.unref()
  reconnectTimers.set(key, timer)
}

function openStream(key: string, target: KiloTarget, directory: string, env: NodeJS.ProcessEnv): void {
  const controller = new AbortController()
  streams.set(key, { controller, target, directory })
  const auth = target.authHeader()
  const base = target.url.replace(/\/+$/, "")
  const params = new URLSearchParams({ directory })

  void (async () => {
    try {
      const res = await fetch(`${base}/event?${params.toString()}`, {
        headers: {
          accept: "text/event-stream",
          ...(auth ? { authorization: auth } : {}),
        },
        signal: controller.signal,
      })
      if (!res.ok || !res.body) return
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ""
      while (!controller.signal.aborted) {
        const { value, done } = await reader.read()
        if (done) break
        buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, "\n")
        let sep = buffer.indexOf("\n\n")
        while (sep !== -1) {
          const block = buffer.slice(0, sep)
          buffer = buffer.slice(sep + 2)
          dispatchSseBlock(block, target, env)
          sep = buffer.indexOf("\n\n")
        }
      }
    } catch {
      // Aborted on stop/sync or transient network drop; reconnect below if still active.
    } finally {
      if (streams.get(key)?.controller === controller) {
        streams.delete(key)
      }
      if (running && !controller.signal.aborted) {
        scheduleReconnect(key, env)
      }
    }
  })()
}

function syncStreams(env: NodeJS.ProcessEnv): void {
  const targets = resolveTargets(env)
  const directories = listTriageSessionDirectories(env)
  const desired = new Map<string, { target: KiloTarget; directory: string }>()
  for (const target of targets) {
    for (const directory of directories) {
      desired.set(`${target.key}\0${directory}`, { target, directory })
    }
  }

  for (const [key, stream] of streams.entries()) {
    const want = desired.get(key)
    if (!want || want.target.url !== stream.target.url) {
      stream.controller.abort()
      streams.delete(key)
    }
  }
  for (const [key, timer] of reconnectTimers.entries()) {
    if (!desired.has(key)) {
      clearTimeout(timer)
      reconnectTimers.delete(key)
    }
  }
  for (const [key, { target, directory }] of desired.entries()) {
    if (!streams.has(key) && !reconnectTimers.has(key)) {
      openStream(key, target, directory, env)
    }
  }
}

export function startTriageGate(): void {
  if (running) {
    syncStreams(process.env)
    return
  }
  running = true
  syncStreams(process.env)
  void reconcileTriagePermissionsOnce(process.env)
  reconcileTimer = setInterval(() => {
    if (!running) return
    syncStreams(process.env)
    void reconcileTriagePermissionsOnce(process.env)
  }, RECONCILE_INTERVAL_MS)
  reconcileTimer.unref()
}

export function stopTriageGate(): void {
  running = false
  if (reconcileTimer) {
    clearInterval(reconcileTimer)
    reconcileTimer = null
  }
  for (const timer of reconnectTimers.values()) clearTimeout(timer)
  reconnectTimers.clear()
  for (const stream of streams.values()) stream.controller.abort()
  streams.clear()
  inFlight.clear()
}

export function logTriageStartupWarning(
  env: NodeJS.ProcessEnv = process.env,
  warn: (msg: string) => void = console.warn,
): boolean {
  if (hasConfiguredMembers(env) && !isJevMockEnabled(env) && !env.REQUESTY_JEV_KEY?.trim()) {
    warn(
      "[triage-gate] WARNING: member users are configured in access.json, but REQUESTY_JEV_KEY is not set and JEV_MOCK is disabled; triage bash commands will fail closed unless matched by projectRules.allowCommands.",
    )
    return true
  }
  return false
}
