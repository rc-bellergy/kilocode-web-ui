// Types mirroring the kilo serve REST/SSE payloads (v1 message shapes).

export interface Project {
  id: string
  worktree: string
  vcs?: "git"
  name?: string
  time: { created: number; updated: number; initialized?: number }
  sandboxes: string[]
}

export interface SessionTokens {
  input: number
  output: number
  reasoning: number
  cache: { read: number; write: number }
}

export interface SessionAccess {
  triage: boolean
  createdBy: string | null
  canOperate: boolean
}

export interface AuthPrincipal {
  authMethod: "cf-access" | "password"
  email: string | null
  role: "admin" | "member"
  agents: string[] | "*"
}

export interface AuthSessionResponse {
  authenticated: boolean
  authMethod?: "cf-access" | "password" | null
  email?: string | null
  role?: "admin" | "member" | null
  agents?: string[] | "*" | null
  forbiddenEmail?: string | null
  cfAccessRequired?: boolean
}

export interface SessionInfo {
  id: string
  slug: string
  projectID: string
  workspaceID?: string
  directory: string
  path?: string
  parentID?: string
  title: string
  agent?: string
  model?: { id: string; providerID: string; variant?: string }
  version: string
  cost?: number
  tokens?: SessionTokens
  summary?: { additions: number; deletions: number; files: number }
  time: { created: number; updated: number; compacting?: number; archived?: number }
  metadata?: Record<string, unknown>
  access?: SessionAccess
}

export type SessionStatus =
  | { type: "idle" }
  | { type: "busy" }
  | { type: "retry"; attempt: number; message: string; next: number }
  | { type: "offline"; requestID: string; message: string }

export type ToolState =
  | { status: "pending"; input: Record<string, unknown>; raw: string }
  | { status: "running"; input: Record<string, unknown>; title?: string; time: { start: number } }
  | { status: "completed"; input: Record<string, unknown>; output: string; title: string; time: { start: number; end: number }; metadata?: Record<string, unknown> }
  | { status: "error"; input: Record<string, unknown>; error: string; time: { start: number; end: number } }

/** GET /file/content (kilo experimental file route). */
export interface FileContent {
  type: "text" | "binary"
  content: string
  mimeType?: string
}

export type Part =
  | { id: string; sessionID: string; messageID: string; type: "text"; text: string; time?: { start: number; end?: number } }
  | { id: string; sessionID: string; messageID: string; type: "reasoning"; text: string; time: { start: number; end?: number } }
  | { id: string; sessionID: string; messageID: string; type: "tool"; callID: string; tool: string; state: ToolState }
  | { id: string; sessionID: string; messageID: string; type: "file"; mime: string; filename?: string; url: string }
  | { id: string; sessionID: string; messageID: string; type: "step-start" }
  | { id: string; sessionID: string; messageID: string; type: "step-finish"; reason: string; cost: number; tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } } }
  | { id: string; sessionID: string; messageID: string; type: "agent"; name: string }
  | { id: string; sessionID: string; messageID: string; type: "subtask"; prompt: string; description: string; agent: string }
  | { id: string; sessionID: string; messageID: string; type: "retry"; attempt: number; error: { name?: string; message?: string }; time: { created: number } }
  | { id: string; sessionID: string; messageID: string; type: "snapshot"; snapshot: string }
  | { id: string; sessionID: string; messageID: string; type: "patch"; hash: string; files: string[] }
  | { id: string; sessionID: string; messageID: string; type: "compaction"; auto: boolean }

/** Any unrecognized part shape; rendered as raw JSON by the UI. */
export interface UnknownPart {
  id: string
  sessionID: string
  messageID: string
  type: string
  [key: string]: unknown
}

export interface MessageError {
  name: string
  message?: string
}

export interface UserMessageInfo {
  id: string
  sessionID: string
  role: "user"
  time: { created: number }
  agent: string
  model: { providerID: string; modelID: string; variant?: string }
}

export interface AssistantMessageInfo {
  id: string
  sessionID: string
  role: "assistant"
  time: { created: number; completed?: number }
  error?: MessageError
  parentID: string
  modelID: string
  providerID: string
  mode: string
  agent: string
  cost: number
  tokens: SessionTokens
}

export type MessageInfo = UserMessageInfo | AssistantMessageInfo

export interface Message {
  info: MessageInfo
  parts: Part[]
}

export interface PermissionRequest {
  id: string
  sessionID: string
  permission: string
  patterns: string[]
  metadata: Record<string, unknown>
  always: string[]
  tool?: { messageID: string; callID: string }
}

/** question.v2 payloads (kilo QuestionV2 contract). */
export interface QuestionOption {
  label: string
  description?: string
}

export interface QuestionItem {
  question: string
  header: string
  options: QuestionOption[]
  multiple?: boolean
  custom?: boolean
}

export interface QuestionRequest {
  id: string
  sessionID: string
  questions: QuestionItem[]
  tool?: { messageID: string; callID: string }
}

export interface Agent {
  name: string
  displayName?: string
  description?: string
  mode: "subagent" | "primary" | "all"
  hidden?: boolean
  deprecated?: boolean
  model?: { modelID: string; providerID: string }
}

export interface ModelInfo {
  id: string
  providerID: string
  name: string
  status?: string
  limit?: { context?: number }
}

export interface ProviderInfo {
  id: string
  name: string
  source: string
  models: Record<string, ModelInfo>
}

export interface ProviderList {
  all: ProviderInfo[]
  default: Record<string, string>
  connected: string[]
}

/** kilo-web's own model favourites (server-side JSON storage, one global list). */
export interface Favourite {
  providerID: string
  modelID: string
  name?: string
  addedAt: number
}

export interface Health {
  kilo: { mode: "spawned" | "attached"; ready: boolean; url: string | null; error: string | null }
}

/** Jev risk classification (server/src/jev.ts contract). */
export interface JevScores {
  destroys_data: number
  leaks_secrets: number
  changes_global_state: number
  reads_only: number
}

export interface JevVerdict {
  /** Null only for source:"gateway" script fallbacks — never auto-approves. */
  risk: "low" | "medium" | "high" | null
  scores: JevScores | null
  source: "jev" | "blocklist" | "mock" | "gateway"
  model?: string
  blockedBy?: string
  /** Gateway script verdicts carry their classify-time explanation. */
  explanation?: string
}

export interface JevStatus {
  available: boolean
  model: string
  mock: boolean
}

/** Model second opinion (server/src/jev.ts analyze contract). */
export interface JevAnalysis {
  explanation: string
  risk: "high" | "medium" | "low" | null
  model?: string
}

/**
 * Server-side analysis settings (GET /api/settings view). The API key is
 * never returned — only apiKeySet + apiKeyHint (last 4 chars).
 */
export interface JevAnalysisSettings {
  enabled: boolean
  gateway: string
  model: string
  apiKeySet: boolean
  apiKeyHint: string
}

/** Partial PUT body for /api/settings; empty apiKey keeps the stored key. */
export interface JevAnalysisSettingsPatch {
  enabled?: boolean
  gateway?: string
  model?: string
  apiKey?: string
  clearApiKey?: boolean
}

export interface KiloEvent {
  id: string
  type: string
  properties: Record<string, unknown>
}

export type PromptPayload = {
  agent?: string
  model?: { providerID: string; modelID: string; variant?: string }
  parts: { type: "text"; text: string }[]
}
