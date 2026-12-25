import path from "node:path"
import {
  getProjectRules,
  hasConfiguredMembers,
  isPathInsideProject,
  listTriageSessionDirectories,
  lookupTriageSession,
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
  fetchSessionMessages,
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
const MAX_PARSE_DEPTH = 6
const RECONCILE_INTERVAL_MS = 2_500
const SSE_RECONNECT_MS = 1_000
const REQUEST_TIMEOUT_MS = 5_000
const DEFAULT_SCRIPT_MAX_BYTES = 16_384
const DEFAULT_ENRICH_TIMEOUT_MS = 3_000
const EXTERNAL_DIR_READ_TOOLS = new Set(["read", "glob", "grep", "skill"])
const RUNNER_PREFIXES = new Set(["env", "exec", "nohup", "command", "uv", "uvx"])
const SHELL_LEADING_KEYWORDS = new Set(["then", "do", "else", "elif", "if", "while", "until", "time", "{", "!"])
const DECLARATION_BUILTINS = new Set(["export", "declare", "local", "typeset", "readonly"])
const DYNAMIC_VAR_MUTATORS = new Set([
  "eval",
  "source",
  ".",
  "read",
  "printf",
  "unset",
  "mapfile",
  "readarray",
  "getopts",
  "let",
  "for",
  "select",
  "builtin",
])
const SHELL_BASENAMES = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash"])
const UV_VALUE_FLAGS = new Set([
  "--python",
  "-p",
  "--project",
  "--directory",
  "--with",
  "--with-requirements",
  "--from",
  "-C",
  "--env-file",
])
const UV_SHORT_VALUE_FLAGS = new Set(["-p", "-C"])
const SHELL_VALUE_FLAGS = new Set(["-o", "+o", "-O", "+O", "--rcfile", "--init-file"])
const PYTHON_BASENAME_RE = /^python(?:[23](?:\.\d+)?)?$/
const SSH_VALUE_FLAGS = new Set([
  "-B", "-b", "-c", "-D", "-E", "-e", "-F", "-I", "-i", "-J", "-L", "-l", "-m", "-O", "-o", "-p", "-Q", "-R", "-S", "-W", "-w",
])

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

interface HeredocStripResult {
  text: string
  hasHeredoc: boolean
  unterminated: boolean
  expandedBodies: string[]
}

function parseHeredocDelimiter(
  line: string,
  startIndex: number,
): { delimiter: string; stripTabs: boolean; quoted: boolean } | null {
  let i = startIndex
  let stripTabs = false
  if (line[i] === "-") {
    stripTabs = true
    i++
  }
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i++
  if (i >= line.length) return null

  let delimiter = ""
  let quote: string | null = null
  let quoted = false
  let hasContent = false
  while (i < line.length) {
    const ch = line[i]
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < line.length) {
        delimiter += line[++i]
        hasContent = true
        i++
        continue
      }
      if (ch === quote) {
        quote = null
        i++
        continue
      }
      delimiter += ch
      hasContent = true
      i++
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      quoted = true
      hasContent = true
      i++
      continue
    }
    if (ch === "\\" && i + 1 < line.length) {
      quoted = true
      delimiter += line[++i]
      hasContent = true
      i++
      continue
    }
    if (/[\s;|&<>()]/.test(ch)) break
    delimiter += ch
    hasContent = true
    i++
  }
  if (quote !== null || !hasContent || !delimiter) return null
  return { delimiter, stripTabs, quoted }
}

/**
 * Strip heredoc bodies while preserving non-heredoc command lines.
 * Quoted delimiters (`<<'EOF'`, `<<"EOF"`, `<<\EOF`) are literal bodies;
 * unquoted heredoc bodies are returned in `expandedBodies` so command
 * substitutions (`$(...)`, backticks) inside them are still inspected.
 * Quoted `"<<"`, here-strings (`<<<`), and multiline quoted strings are ignored.
 */
function stripUnquotedHeredocs(command: string): HeredocStripResult {
  const lines = command.split("\n")
  const out: string[] = []
  const expandedBodies: string[] = []
  const queue: Array<{ delimiter: string; stripTabs: boolean; quoted: boolean }> = []
  let quote: string | null = null
  let hasHeredoc = false
  let unterminated = false
  let idx = 0
  while (idx < lines.length) {
    const line = lines[idx++]
    out.push(line)
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]
      if (quote) {
        if (ch === "\\" && quote === '"' && i + 1 < line.length) {
          i++
          continue
        }
        if (ch === quote) quote = null
        continue
      }
      if (ch === "\\" && i + 1 < line.length) {
        i++
        continue
      }
      if (ch === "'" || ch === '"') {
        quote = ch
        continue
      }
      if (ch === "<" && line[i + 1] === "<" && line[i + 2] !== "<") {
        hasHeredoc = true
        const parsed = parseHeredocDelimiter(line, i + 2)
        if (!parsed) {
          unterminated = true
          return { text: out.join("\n"), hasHeredoc, unterminated, expandedBodies }
        }
        queue.push(parsed)
        i++
      }
    }
    while (quote === null && queue.length > 0) {
      const current = queue.shift()!
      const bodyLines: string[] = []
      let closed = false
      while (idx < lines.length) {
        const bodyLine = lines[idx++]
        const candidate = current.stripTabs ? bodyLine.replace(/^\t+/, "") : bodyLine
        if (candidate === current.delimiter) {
          closed = true
          break
        }
        if (!current.quoted) bodyLines.push(bodyLine)
      }
      if (!closed) {
        unterminated = true
        return { text: out.join("\n"), hasHeredoc, unterminated, expandedBodies }
      }
      if (!current.quoted && bodyLines.length > 0) {
        expandedBodies.push(bodyLines.join("\n"))
      }
    }
  }

  return { text: out.join("\n"), hasHeredoc, unterminated, expandedBodies }
}

/** Find matching `)` index starting right after `(`, respecting quotes and nested parens. */
function findMatchingParen(text: string, openIndex: number): number {
  let depth = 1
  let quote: string | null = null
  for (let i = openIndex + 1; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < text.length) {
        i++
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === "\\" && i + 1 < text.length) {
      i++
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === "`") {
      const end = findClosingBacktick(text, i)
      if (end === -1) return -1
      i = end
      continue
    }
    if (ch === "(") depth++
    else if (ch === ")") {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function findClosingBacktick(text: string, openIndex: number): number {
  for (let i = openIndex + 1; i < text.length; i++) {
    const ch = text[i]
    if (ch === "\\" && i + 1 < text.length) {
      i++
      continue
    }
    if (ch === "`") return i
  }
  return -1
}

/** Unescape POSIX backtick escapes (`\` before `` ` ``, `$`, or `\`). */
function unescapeBacktickBody(raw: string): string {
  let out = ""
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1]
      if (next === "`" || next === "$" || next === "\\") {
        out += next
        i++
        continue
      }
    }
    out += raw[i]
  }
  return out
}

/** Extract `$(...)` and backtick substitutions from an unquoted heredoc body (quotes do not suppress expansion). */
function extractHeredocSubstitutions(body: string): { subcommands: string[]; overflow: boolean } {
  const subcommands: string[] = []
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]
    if (ch === "\\" && i + 1 < body.length) {
      const next = body[i + 1]
      if (next === "$" || next === "`" || next === "\\") {
        i++
        continue
      }
    }
    if (ch === "$" && body[i + 1] === "(") {
      const close = findMatchingParen(body, i + 1)
      if (close === -1) return { subcommands, overflow: true }
      subcommands.push(body.slice(i + 2, close))
      i = close
      continue
    }
    if (ch === "`") {
      const close = findClosingBacktick(body, i)
      if (close === -1) return { subcommands, overflow: true }
      subcommands.push(unescapeBacktickBody(body.slice(i + 1, close)))
      i = close
    }
  }
  return { subcommands, overflow: false }
}

/** Extract `(...)` subshells, `$(...)` command substitutions, and backtick commands. */
function extractEmbeddedSubcommands(text: string): { subcommands: string[]; overflow: boolean } {
  const subcommands: string[] = []
  let quote: string | null = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote === "'") {
      if (ch === "'") quote = null
      continue
    }
    if (ch === "\\" && i + 1 < text.length) {
      i++
      continue
    }
    if (ch === "'" && quote === null) {
      quote = "'"
      continue
    }
    if (ch === '"') {
      quote = quote === '"' ? null : '"'
      continue
    }
    if (ch === "$" && text[i + 1] === "(") {
      const close = findMatchingParen(text, i + 1)
      if (close === -1) return { subcommands, overflow: true }
      subcommands.push(text.slice(i + 2, close))
      i = close
      continue
    }
    if (ch === "`") {
      const close = findClosingBacktick(text, i)
      if (close === -1) return { subcommands, overflow: true }
      subcommands.push(unescapeBacktickBody(text.slice(i + 1, close)))
      i = close
      continue
    }
    if (quote === null && ch === "(") {
      const close = findMatchingParen(text, i)
      if (close === -1) return { subcommands, overflow: true }
      subcommands.push(text.slice(i + 1, close))
      i = close
    }
  }
  return { subcommands, overflow: false }
}

/** Split a shell command on top-level separators without breaking quotes or subshells. */
function splitTopLevelSegments(command: string): string[] {
  const segments: string[] = []
  let cur = ""
  let quote: string | null = null
  let parenDepth = 0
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
    if (ch === "`") {
      const close = findClosingBacktick(command, i)
      if (close === -1) {
        cur += command.slice(i)
        break
      }
      cur += command.slice(i, close + 1)
      i = close
      continue
    }
    if (ch === "(") {
      parenDepth++
      cur += ch
      continue
    }
    if (ch === ")") {
      if (parenDepth > 0) parenDepth--
      cur += ch
      continue
    }
    if (parenDepth > 0) {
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

interface ScriptCwdHint {
  cwdOverride: string | null
  dynamicCwd: boolean
  cwdCommand: string | null
}

interface CollectedSegment {
  text: string
  embedded: boolean
  cwdHint: ScriptCwdHint | null
}

function mergeCwdHints(outer: ScriptCwdHint | null, inner: ScriptCwdHint | null): ScriptCwdHint | null {
  if (!outer) return inner
  if (!inner) return outer
  return {
    cwdOverride: inner.cwdOverride ?? outer.cwdOverride,
    dynamicCwd: outer.dynamicCwd || inner.dynamicCwd,
    cwdCommand: inner.cwdCommand ?? outer.cwdCommand,
  }
}

/** Collect all top-level segments plus recursively extracted subshell/command-sub and shell -c segments. */
function collectAllCommandSegments(
  text: string,
  depth = 0,
  inheritedCwd: ScriptCwdHint | null = null,
): { segments: CollectedSegment[]; overflow: boolean; unverifiableReason: string | null } {
  if (depth > MAX_PARSE_DEPTH) return { segments: [], overflow: true, unverifiableReason: null }
  const segments: CollectedSegment[] = []
  for (const segment of splitTopLevelSegments(text)) {
    const tokens = tokenize(segment)
    const prefix = skipLeadingPrefixes(tokens)
    if (prefix.unverifiableReason) {
      return { segments, overflow: false, unverifiableReason: prefix.unverifiableReason }
    }
    const localCwd: ScriptCwdHint | null =
      prefix.cwdOverride || prefix.dynamicCwd
        ? { cwdOverride: prefix.cwdOverride, dynamicCwd: prefix.dynamicCwd, cwdCommand: null }
        : null
    const segmentCwd = mergeCwdHints(inheritedCwd, localCwd)
    segments.push({ text: segment, embedded: depth > 0, cwdHint: segmentCwd })

    const embedded = extractEmbeddedSubcommands(segment)
    if (embedded.overflow) return { segments, overflow: true, unverifiableReason: null }
    for (const sub of embedded.subcommands) {
      const nested = collectAllCommandSegments(sub, depth + 1, segmentCwd)
      if (nested.overflow || nested.unverifiableReason) {
        return { segments, overflow: nested.overflow, unverifiableReason: nested.unverifiableReason }
      }
      segments.push(...nested.segments)
    }

    const ssh = extractSshRemoteCommandFromPrefix(tokens, prefix.index)
    if (!ssh.isSsh) {
      const shellCmd = extractShellDashC(tokens, prefix.index)
      if (shellCmd.isShellDashC) {
        if (shellCmd.unverifiableReason !== null) {
          return { segments, overflow: false, unverifiableReason: shellCmd.unverifiableReason }
        }
        const innerCwd = mergeCwdHints(segmentCwd, {
          cwdOverride: null,
          dynamicCwd: false,
          cwdCommand: shellCmd.command,
        })
        const nested = collectAllCommandSegments(shellCmd.command, depth + 1, innerCwd)
        if (nested.overflow || nested.unverifiableReason) {
          return { segments, overflow: nested.overflow, unverifiableReason: nested.unverifiableReason }
        }
        segments.push(...nested.segments)
      }
    }
  }
  return { segments, overflow: false, unverifiableReason: null }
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
    if (ch === "$" && segment[i + 1] === "(") {
      const close = findMatchingParen(segment, i + 1)
      if (close !== -1) {
        cur += segment.slice(i, close + 1)
        has = true
        i = close
        continue
      }
    }
    if (ch === "`") {
      const close = findClosingBacktick(segment, i)
      if (close !== -1) {
        cur += segment.slice(i, close + 1)
        has = true
        i = close
        continue
      }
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

function parseAssignment(tok: string): { name: string; staticPyPath: string | null } | null {
  const match = tok.match(/^([A-Za-z_][A-Za-z0-9_]*)(\+?)=(.*)$/)
  if (!match) return null
  const [, name, plus, val] = match
  const staticPyPath = !plus && val.endsWith(".py") && !/[$`]/.test(val) ? val : null
  return { name, staticPyPath }
}

function consumeEnvFlags(
  tokens: string[],
  startIndex: number,
): { nextIndex: number; unverifiableReason: string | null; cwdOverride: string | null; dynamicCwd: boolean } {
  let i = startIndex
  let cwdOverride: string | null = null
  let dynamicCwd = false

  while (i < tokens.length && tokens[i].startsWith("-") && tokens[i] !== "-") {
    const tok = tokens[i]
    if (tok === "--") {
      i++
      break
    }
    if (tok === "-S" || tok.startsWith("-S") || tok === "--split-string" || tok.startsWith("--split-string=")) {
      return {
        nextIndex: i,
        unverifiableReason: "env -S/--split-string cannot be verified",
        cwdOverride: null,
        dynamicCwd: false,
      }
    }
    if (tok === "-u" || tok === "--unset") {
      i += 2
      continue
    }
    if (tok.startsWith("--unset=") || (tok.startsWith("-u") && tok.length > 2)) {
      i++
      continue
    }
    if (tok === "-C" || tok === "--chdir") {
      const dir = tokens[i + 1]
      if (!dir || /[$`~]/.test(dir)) dynamicCwd = true
      else cwdOverride = dir
      i += 2
      continue
    }
    if (tok.startsWith("--chdir=")) {
      const dir = tok.slice("--chdir=".length)
      if (!dir || /[$`~]/.test(dir)) dynamicCwd = true
      else cwdOverride = dir
      i++
      continue
    }
    if (tok.startsWith("-C") && tok.length > 2) {
      const dir = tok.slice(2)
      if (/[$`~]/.test(dir)) dynamicCwd = true
      else cwdOverride = dir
      i++
      continue
    }
    if (!tok.startsWith("--")) {
      let handled = false
      for (let k = 1; k < tok.length; k++) {
        const flag = tok[k]
        if (flag === "S") {
          return {
            nextIndex: i,
            unverifiableReason: "env -S/--split-string cannot be verified",
            cwdOverride: null,
            dynamicCwd: false,
          }
        }
        if (flag === "u") {
          i += k + 1 < tok.length ? 1 : 2
          handled = true
          break
        }
        if (flag === "C") {
          const rest = k + 1 < tok.length ? tok.slice(k + 1) : tokens[i + 1]
          if (!rest || /[$`~]/.test(rest)) dynamicCwd = true
          else cwdOverride = rest
          i += k + 1 < tok.length ? 1 : 2
          handled = true
          break
        }
      }
      if (handled) continue
    }
    if (tok === "--argv0") {
      i += 2
      continue
    }
    i++
  }

  return { nextIndex: i, unverifiableReason: null, cwdOverride, dynamicCwd }
}

function consumeUvFlags(
  tokens: string[],
  startIndex: number,
  allowRunSubcommand: boolean,
): { nextIndex: number; cwdOverride: string | null; dynamicCwd: boolean } {
  let i = startIndex
  let canConsumeRun = allowRunSubcommand
  let cwdOverride: string | null = null
  let dynamicCwd = false

  while (i < tokens.length) {
    const tok = tokens[i]
    if (tok === "--") {
      i++
      break
    }
    if (tok.startsWith("-") && tok !== "-") {
      if (tok === "--directory") {
        const dir = tokens[i + 1]
        if (!dir || /[$`~]/.test(dir)) dynamicCwd = true
        else cwdOverride = dir
        i += 2
        continue
      }
      if (tok.startsWith("--directory=")) {
        const dir = tok.slice("--directory=".length)
        if (!dir || /[$`~]/.test(dir)) dynamicCwd = true
        else cwdOverride = dir
        i++
        continue
      }
      if (tok.includes("=")) {
        i++
        continue
      }
      if (UV_VALUE_FLAGS.has(tok)) {
        i += 2
        continue
      }
      if (tok.length > 2 && UV_SHORT_VALUE_FLAGS.has(tok.slice(0, 2))) {
        i++
        continue
      }
      i++
      continue
    }
    if (canConsumeRun && tok === "run") {
      i++
      canConsumeRun = false
      continue
    }
    break
  }

  return { nextIndex: i, cwdOverride, dynamicCwd }
}

interface LeadingPrefixResult {
  index: number
  assignments: Array<{ name: string; staticPyPath: string | null }>
  mayMutateVars: boolean
  unverifiableReason: string | null
  cwdOverride: string | null
  dynamicCwd: boolean
}

function skipLeadingPrefixes(tokens: string[]): LeadingPrefixResult {
  const assignments: Array<{ name: string; staticPyPath: string | null }> = []
  let mayMutateVars = false
  let cwdOverride: string | null = null
  let dynamicCwd = false

  let i = 0
  while (i < tokens.length) {
    const tok = tokens[i]
    if (SHELL_LEADING_KEYWORDS.has(tok)) {
      if (tok !== "time") mayMutateVars = true
      i++
      continue
    }
    const base = path.posix.basename(tok)
    if (RUNNER_PREFIXES.has(base)) {
      i++
      if (base === "env") {
        const res = consumeEnvFlags(tokens, i)
        if (res.unverifiableReason) {
          return {
            index: res.nextIndex,
            assignments,
            mayMutateVars,
            unverifiableReason: res.unverifiableReason,
            cwdOverride,
            dynamicCwd,
          }
        }
        if (res.dynamicCwd) dynamicCwd = true
        else if (res.cwdOverride) cwdOverride = res.cwdOverride
        i = res.nextIndex
      } else if (base === "uv" || base === "uvx") {
        const res = consumeUvFlags(tokens, i, base === "uv")
        if (res.dynamicCwd) dynamicCwd = true
        else if (res.cwdOverride) cwdOverride = res.cwdOverride
        i = res.nextIndex
      } else if (base === "exec") {
        while (i < tokens.length && tokens[i].startsWith("-") && tokens[i] !== "-") {
          const flag = tokens[i]
          if (flag === "--") {
            i++
            break
          }
          i += flag === "-a" ? 2 : 1
        }
      } else if (base === "command") {
        while (i < tokens.length && tokens[i].startsWith("-") && tokens[i] !== "-") {
          const flag = tokens[i]
          if (flag === "--") {
            i++
            break
          }
          if (flag === "-p") {
            i++
            continue
          }
          break
        }
      }
      continue
    }
    if (DECLARATION_BUILTINS.has(tok)) {
      mayMutateVars = true
      i++
      while (i < tokens.length) {
        const arg = tokens[i]
        if (arg === "--" || /^[-+][A-Za-z]+$/.test(arg)) {
          i++
          continue
        }
        const assign = parseAssignment(arg)
        if (assign) assignments.push(assign)
        i++
      }
      break
    }
    const assign = parseAssignment(tok)
    if (assign) {
      assignments.push(assign)
      i++
      continue
    }
    break
  }

  return { index: i, assignments, mayMutateVars, unverifiableReason: null, cwdOverride, dynamicCwd }
}

type ShellDashCResult =
  | { isShellDashC: false }
  | { isShellDashC: true; command: string; unverifiableReason: null }
  | { isShellDashC: true; command: null; unverifiableReason: string }

function extractShellDashC(tokens: string[], startIndex: number): ShellDashCResult {
  const exe = tokens[startIndex]
  if (!exe || !SHELL_BASENAMES.has(path.posix.basename(exe))) return { isShellDashC: false }
  let i = startIndex + 1
  let sawDashC = false
  while (i < tokens.length) {
    const tok = tokens[i]
    if (tok === "--") {
      i++
      break
    }
    if (SHELL_VALUE_FLAGS.has(tok)) {
      i += 2
      continue
    }
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(tok)) {
      sawDashC = true
      i++
      continue
    }
    if (tok.startsWith("-") && tok.length > 1) {
      i++
      continue
    }
    break
  }
  if (!sawDashC) return { isShellDashC: false }
  const command = tokens[i]
  if (typeof command !== "string" || !command.trim()) {
    return { isShellDashC: true, command: null, unverifiableReason: "shell -c command string is missing" }
  }
  if (/[$`]/.test(command) || /\beval\b/.test(command)) {
    return {
      isShellDashC: true,
      command: null,
      unverifiableReason: "shell -c command contains dynamic expansion or eval",
    }
  }
  return { isShellDashC: true, command, unverifiableReason: null }
}

function isPythonExecutable(token: string): boolean {
  return PYTHON_BASENAME_RE.test(path.posix.basename(token))
}

interface SegmentPythonInfo {
  isPythonCommand: boolean
  hasExecutable: boolean
  scriptPath: string | null
  assignments: Array<{ name: string; staticPyPath: string | null }>
  usesVarScript: string | null
  isInline: boolean
  mayMutateVars: boolean
  cwdHint: ScriptCwdHint | null
}

function inspectSegmentPython(segment: string, inheritedCwd: ScriptCwdHint | null = null): SegmentPythonInfo {
  const tokens = tokenize(segment)
  if (tokens.length === 0) {
    return {
      isPythonCommand: false,
      hasExecutable: false,
      scriptPath: null,
      assignments: [],
      usesVarScript: null,
      isInline: false,
      mayMutateVars: false,
      cwdHint: inheritedCwd,
    }
  }

  const prefix = skipLeadingPrefixes(tokens)
  const { assignments } = prefix
  let { mayMutateVars } = prefix
  const localCwd: ScriptCwdHint | null =
    prefix.cwdOverride || prefix.dynamicCwd
      ? { cwdOverride: prefix.cwdOverride, dynamicCwd: prefix.dynamicCwd, cwdCommand: null }
      : null
  const cwdHint = mergeCwdHints(inheritedCwd, localCwd)
  const empty: SegmentPythonInfo = {
    isPythonCommand: false,
    hasExecutable: false,
    scriptPath: null,
    assignments,
    usesVarScript: null,
    isInline: false,
    mayMutateVars,
    cwdHint,
  }

  const i = prefix.index
  const exe = tokens[i]
  if (!exe) {
    return empty
  }
  if (DYNAMIC_VAR_MUTATORS.has(exe)) {
    mayMutateVars = true
  }
  if (isPythonExecutable(exe)) {
    let j = i + 1
    while (j < tokens.length) {
      const arg = tokens[j]
      if (arg === "-c" || arg === "-") {
        return { isPythonCommand: true, hasExecutable: true, scriptPath: null, assignments, usesVarScript: null, isInline: true, mayMutateVars, cwdHint }
      }
      if (arg === "-m") {
        return { isPythonCommand: true, hasExecutable: true, scriptPath: null, assignments, usesVarScript: null, isInline: false, mayMutateVars, cwdHint }
      }
      if (arg === "-W" || arg === "-X") {
        j += 2
        continue
      }
      if (arg.startsWith("-")) {
        j++
        continue
      }
      if (arg.endsWith(".py")) {
        return { isPythonCommand: true, hasExecutable: true, scriptPath: arg, assignments, usesVarScript: null, isInline: false, mayMutateVars, cwdHint }
      }
      const varMatch = arg.match(/^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/)
      if (varMatch) {
        return {
          isPythonCommand: true,
          hasExecutable: true,
          scriptPath: null,
          assignments,
          usesVarScript: varMatch[1],
          isInline: false,
          mayMutateVars,
          cwdHint,
        }
      }
      return { isPythonCommand: true, hasExecutable: true, scriptPath: null, assignments, usesVarScript: null, isInline: false, mayMutateVars, cwdHint }
    }
    return { isPythonCommand: true, hasExecutable: true, scriptPath: null, assignments, usesVarScript: null, isInline: false, mayMutateVars, cwdHint }
  }

  if (exe.endsWith(".py")) {
    return { ...empty, hasExecutable: true, scriptPath: exe, mayMutateVars }
  }
  return { ...empty, hasExecutable: true, mayMutateVars }
}

function extractSshRemoteCommandFromPrefix(
  tokens: string[],
  startIndex: number,
): { isSsh: boolean; remoteCmd: string | null } {
  let i = startIndex
  const cmd = tokens[i]
  if (!cmd || path.posix.basename(cmd) !== "ssh") return { isSsh: false, remoteCmd: null }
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
  if (i >= tokens.length) return { isSsh: true, remoteCmd: null }
  i++
  if (i >= tokens.length) return { isSsh: true, remoteCmd: null }
  return { isSsh: true, remoteCmd: tokens.slice(i).join(" ") }
}

function extractSshRemoteCommand(segment: string): { isSsh: boolean; remoteCmd: string | null } {
  const tokens = tokenize(segment)
  const prefix = skipLeadingPrefixes(tokens)
  return extractSshRemoteCommandFromPrefix(tokens, prefix.index)
}

function hasAnySshOrPythonInRemote(command: string, depth: number): boolean {
  if (depth > MAX_PARSE_DEPTH) return true
  const stripped = stripUnquotedHeredocs(command)
  if (stripped.unterminated || stripped.hasHeredoc) return true
  const collected = collectAllCommandSegments(stripped.text, depth)
  if (collected.overflow || collected.unverifiableReason) return true
  for (const segment of collected.segments) {
    const ssh = extractSshRemoteCommand(segment.text)
    if (ssh.isSsh) {
      if (ssh.remoteCmd && hasAnySshOrPythonInRemote(ssh.remoteCmd, depth + 1)) return true
      continue
    }
    const info = inspectSegmentPython(segment.text, segment.cwdHint)
    if (
      info.isPythonCommand ||
      info.scriptPath !== null ||
      info.assignments.some((a) => a.staticPyPath !== null) ||
      info.isInline
    ) {
      return true
    }
  }
  return false
}

interface CommandAnalysis {
  unverifiableReason: string | null
  remotePython: boolean
  scriptPaths: string[]
  scriptCwdHint: ScriptCwdHint | null
  hasInlinePython: boolean
  hasUnverifiableLocalPython: boolean
}

function analyzeTriageCommand(command: string): CommandAnalysis {
  const stripped = stripUnquotedHeredocs(command)
  if (stripped.unterminated) {
    return {
      unverifiableReason: "unterminated or unparseable heredoc cannot be verified",
      remotePython: false,
      scriptPaths: [],
      scriptCwdHint: null,
      hasInlinePython: false,
      hasUnverifiableLocalPython: false,
    }
  }

  const collected = collectAllCommandSegments(stripped.text)
  if (collected.overflow || collected.unverifiableReason) {
    return {
      unverifiableReason: collected.unverifiableReason ?? "nested or unclosed subshell syntax cannot be verified",
      remotePython: false,
      scriptPaths: [],
      scriptCwdHint: null,
      hasInlinePython: false,
      hasUnverifiableLocalPython: false,
    }
  }

  for (const body of stripped.expandedBodies) {
    const subs = extractHeredocSubstitutions(body)
    if (subs.overflow) {
      return {
        unverifiableReason: "unclosed command substitution in unquoted heredoc cannot be verified",
        remotePython: false,
        scriptPaths: [],
        scriptCwdHint: null,
        hasInlinePython: false,
        hasUnverifiableLocalPython: false,
      }
    }
    for (const sub of subs.subcommands) {
      const nested = collectAllCommandSegments(sub, 1)
      if (nested.overflow || nested.unverifiableReason) {
        return {
          unverifiableReason:
            nested.unverifiableReason ?? "nested or unclosed subshell syntax in heredoc cannot be verified",
          remotePython: false,
          scriptPaths: [],
          scriptCwdHint: null,
          hasInlinePython: false,
          hasUnverifiableLocalPython: false,
        }
      }
      collected.segments.push(...nested.segments)
    }
  }

  const scriptSet = new Set<string>()
  const scriptCwdHints = new Map<string, ScriptCwdHint | null>()
  const assignmentCounts = new Map<string, number>()
  const embeddedAssigned = new Set<string>()
  let hasDynamicVarMutator = false
  const analyzedSegments = collected.segments.map((segment) => {
    const ssh = extractSshRemoteCommand(segment.text)
    const info = ssh.isSsh ? null : inspectSegmentPython(segment.text, segment.cwdHint)
    if (info) {
      if (info.mayMutateVars) hasDynamicVarMutator = true
      for (const assignment of info.assignments) {
        assignmentCounts.set(assignment.name, (assignmentCounts.get(assignment.name) ?? 0) + 1)
        if (segment.embedded) embeddedAssigned.add(assignment.name)
      }
    }
    return { segment, ssh, info }
  })

  const canBindStatically = (name: string, embedded: boolean): boolean =>
    !embedded && !embeddedAssigned.has(name) && assignmentCounts.get(name) === 1

  const varBindings = new Map<string, string | null>()
  let hasSsh = false
  let remotePython = false
  let hasInline = false
  let hasUnverifiableLocalPython = false

  for (const { segment, ssh, info } of analyzedSegments) {
    if (ssh.isSsh) {
      hasSsh = true
      if (ssh.remoteCmd && hasAnySshOrPythonInRemote(ssh.remoteCmd, 1)) {
        remotePython = true
      }
      continue
    }
    if (!info) continue
    if (!info.hasExecutable) {
      for (const assignment of info.assignments) {
        varBindings.set(
          assignment.name,
          canBindStatically(assignment.name, segment.embedded) ? assignment.staticPyPath : null,
        )
      }
      continue
    }
    const effectiveBindings =
      info.assignments.length > 0 ? new Map(varBindings) : varBindings
    if (info.assignments.length > 0) {
      for (const assignment of info.assignments) {
        effectiveBindings.set(
          assignment.name,
          canBindStatically(assignment.name, segment.embedded) ? assignment.staticPyPath : null,
        )
      }
    }
    if (info.scriptPath) {
      scriptSet.add(info.scriptPath)
      scriptCwdHints.set(info.scriptPath, info.cwdHint)
    } else if (info.isInline) {
      hasInline = true
    } else if (info.usesVarScript) {
      if (hasDynamicVarMutator) {
        hasUnverifiableLocalPython = true
      } else {
        const bound = effectiveBindings.get(info.usesVarScript) ?? null
        if (bound) {
          scriptSet.add(bound)
          scriptCwdHints.set(bound, info.cwdHint)
        } else {
          hasUnverifiableLocalPython = true
        }
      }
    } else if (info.isPythonCommand) {
      hasUnverifiableLocalPython = true
    }
  }

  const scriptPaths = Array.from(scriptSet)
  const scriptCwdHint = scriptPaths.length === 1 ? (scriptCwdHints.get(scriptPaths[0]) ?? null) : null

  if (stripped.hasHeredoc && hasSsh) {
    return {
      unverifiableReason: "command combining heredoc with ssh cannot be verified",
      remotePython: true,
      scriptPaths,
      scriptCwdHint,
      hasInlinePython: hasInline,
      hasUnverifiableLocalPython,
    }
  }

  return {
    unverifiableReason: null,
    remotePython,
    scriptPaths,
    scriptCwdHint,
    hasInlinePython: hasInline,
    hasUnverifiableLocalPython,
  }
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

function resolveTargetOrPrimary(
  explicitTarget: KiloTarget | undefined,
  env: NodeJS.ProcessEnv,
): { url: string; auth: string | null } | null {
  if (explicitTarget) return { url: explicitTarget.url.replace(/\/+$/, ""), auth: explicitTarget.authHeader() }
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

async function fetchMessagesForTarget(
  sessionID: string,
  env: NodeJS.ProcessEnv,
  explicitTarget?: KiloTarget,
): Promise<unknown[] | null> {
  if (!explicitTarget) {
    if (!kilo.primaryTarget() && (env.KILO_SERVER_PASSWORD || env.KILO_SERVER_PASSWORD_FILE)) {
      return null
    }
    return fetchSessionMessages(sessionID, env)
  }
  const target = resolveTargetOrPrimary(explicitTarget, env)
  if (!target) return null
  try {
    const res = await fetch(`${target.url}/session/${encodeURIComponent(sessionID)}/message`, {
      headers: target.auth ? { authorization: target.auth } : {},
      signal: AbortSignal.timeout(enrichTimeoutMs(env)),
    })
    if (!res.ok) return null
    const body: unknown = await res.json()
    return Array.isArray(body) ? body : null
  } catch {
    return null
  }
}

async function resolveExternalDirectoryTool(
  request: TriagePermissionRequest,
  env: NodeJS.ProcessEnv,
  explicitTarget?: KiloTarget,
): Promise<string | null> {
  const metaTool = request.metadata?.tool
  if (typeof metaTool === "string" && metaTool.trim()) {
    return metaTool.trim().toLowerCase()
  }
  const callID = request.tool?.callID
  if (typeof callID !== "string" || !callID.trim()) return null
  const messages = await fetchMessagesForTarget(request.sessionID, env, explicitTarget)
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
  explicitTarget?: KiloTarget,
): Promise<{ ok: true; content: string } | { ok: false; error: string }> {
  const target = resolveTargetOrPrimary(explicitTarget, env)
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
  scriptCwdHint: ScriptCwdHint | null,
  env: NodeJS.ProcessEnv,
  explicitTarget?: KiloTarget,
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
  let effectiveCwd = resolveCommandCwd(rawCommand, projectRoot)
  if (!effectiveCwd || scriptCwdHint?.dynamicCwd) {
    return recordAndReturn(
      request,
      triageRecord,
      { decision: "reject", source: "triage-policy", error: "indeterminate working directory for script" },
      { command: redactedCommand, enriched: false, scriptPath },
      env,
    )
  }
  if (scriptCwdHint?.cwdOverride) {
    effectiveCwd = path.posix.isAbsolute(scriptCwdHint.cwdOverride)
      ? path.posix.normalize(scriptCwdHint.cwdOverride)
      : path.posix.resolve(effectiveCwd, scriptCwdHint.cwdOverride)
  }
  if (scriptCwdHint?.cwdCommand) {
    effectiveCwd = resolveCommandCwd(scriptCwdHint.cwdCommand, effectiveCwd)
    if (!effectiveCwd) {
      return recordAndReturn(
        request,
        triageRecord,
        { decision: "reject", source: "triage-policy", error: "indeterminate working directory for script" },
        { command: redactedCommand, enriched: false, scriptPath },
        env,
      )
    }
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

  const fetched = await fetchProjectFileText(projectRoot, relativePath, env, explicitTarget)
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
  target?: KiloTarget,
): Promise<TriageGateDecision> {
  const triageLookup = lookupTriageSession(request.sessionID, env)
  if (triageLookup.status === "error") {
    console.error(
      `[triage-gate] ERROR: triage-sessions.json unreadable while evaluating permission ${request.id} for session ${request.sessionID}: ${triageLookup.error}`,
    )
    return { decision: null, error: triageLookup.error }
  }
  if (triageLookup.status === "not_found") return { decision: null }
  const triageRecord = triageLookup.record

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
    const tool = await resolveExternalDirectoryTool(request, env, target)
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

  // Priority 4: parse heredocs/subshells/ssh/python fail-closed.
  const analysis = analyzeTriageCommand(redactedCommand)
  if (analysis.unverifiableReason) {
    return recordAndReturn(
      request,
      triageRecord,
      { decision: "reject", source: "triage-policy", error: analysis.unverifiableReason },
      { command: redactedCommand },
      env,
    )
  }
  if (analysis.remotePython) {
    return recordAndReturn(
      request,
      triageRecord,
      { decision: "reject", source: "triage-policy", error: "remote python script cannot be verified locally" },
      { command: redactedCommand },
      env,
    )
  }

  // Priority 5: local Python script or inline Python -> triage gateway classifier.
  if (analysis.scriptPaths.length > 1) {
    return recordAndReturn(
      request,
      triageRecord,
      { decision: "reject", source: "triage-policy", error: "multiple python scripts in one command cannot be verified" },
      { command: redactedCommand },
      env,
    )
  }
  if (analysis.hasUnverifiableLocalPython) {
    return recordAndReturn(
      request,
      triageRecord,
      { decision: "reject", source: "triage-policy", error: "unverifiable python invocation cannot be approved" },
      { command: redactedCommand },
      env,
    )
  }
  if (analysis.scriptPaths.length === 1) {
    return evaluateLocalScript(
      request,
      triageRecord,
      rawCommand,
      redactedCommand,
      analysis.scriptPaths[0],
      analysis.scriptCwdHint,
      env,
      target,
    )
  }
  if (analysis.hasInlinePython) {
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
    const result = await evaluateTriagePermission(rawRequest, env, target)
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
