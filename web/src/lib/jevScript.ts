/**
 * Client-side mirror of the server's script detection (server/src/jev-enrich.ts
 * `extractScriptPath`): does this command reference an external `.py` script?
 * Used only to pick the loading-badge wording — script runs are rated by the
 * analyze gateway ("Model assessing…"), plain commands by Jev. Keep the
 * token/segment logic in sync with the server; a drift only mislabels the
 * badge, never the routing.
 */

const PYTHON_TOKEN = /^python(?:3(?:\.\d+)?)?$/
/** Command-position prefixes whose following positional is the real command. */
const RUNNER_PREFIXES = ["uv", "uvx", "env", "exec", "nohup"]
const SEGMENT_SPLIT = /&&|\|\||[;|&\n]/
const HEREDOC = /<</

/** Shell-ish tokenizer: respects single/double quotes and backslash escapes. */
function tokenize(segment: string): string[] {
  const tokens: string[] = []
  let cur = ""
  let quote: string | null = null
  let has = false
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]
    if (quote) {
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

function scriptFromSegment(segment: string): boolean {
  const tokens = tokenize(segment)
  if (tokens.length === 0) return false
  const interpIdx = tokens.findIndex((t) => PYTHON_TOKEN.test(t))
  if (interpIdx !== -1) {
    let i = interpIdx + 1
    while (i < tokens.length) {
      const t = tokens[i]
      if (t === "-c") return true // inline Python routes to gateway too
      if (t === "-m") return false // module mode
      if (t.startsWith("-")) {
        i++
        continue
      }
      return t.endsWith(".py")
    }
    return false
  }
  // Direct shebang exec, possibly behind runner prefixes and leading shell
  // assignments; an assignment holding a .py path (T=/x.py; python3 $T)
  // counts too.
  let start = 0
  while (start < tokens.length && RUNNER_PREFIXES.includes(tokens[start]) && tokens[start + 1] !== undefined) {
    start++
    if (tokens[start] === "run") start++
  }
  let assignedScript = false
  while (start < tokens.length) {
    const m = tokens[start].match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/)
    if (!m) break
    if (m[2].endsWith(".py")) assignedScript = true
    start++
  }
  return (tokens[start] !== undefined && tokens[start].endsWith(".py")) || assignedScript
}

/** True when the server routes this command to the gateway script path. */
export function referencesPythonScript(command: string): boolean {
  if (HEREDOC.test(command)) {
    const firstLine = command.split("\n", 1)[0] ?? command
    for (const segment of firstLine.split(SEGMENT_SPLIT)) {
      if (tokenize(segment).some((t) => PYTHON_TOKEN.test(t))) return true
    }
    return false
  }
  for (const segment of command.split(SEGMENT_SPLIT)) {
    if (scriptFromSegment(segment)) return true
  }
  return false
}
