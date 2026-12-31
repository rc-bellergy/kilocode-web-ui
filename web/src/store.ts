import { create } from "zustand"
import { api, ApiError } from "./lib/api"
import { connectEvents, disconnectEvents } from "./lib/events"
import { loadNotifyPrefs, systemNotify } from "./lib/notify"
import { normalizeDir } from "./lib/project"
import type {
  Agent,
  AuthPrincipal,
  AuthSessionResponse,
  Favourite,
  Health,
  JevAnalysis,
  JevAnalysisSettings,
  JevAnalysisSettingsPatch,
  JevVerdict,
  KiloEvent,
  Message,
  MessageInfo,
  Part,
  PermissionRequest,
  Project,
  ProviderInfo,
  QuestionRequest,
  SessionInfo,
  SessionStatus,
} from "./lib/types"

export interface ComposerSelection {
  agent: string | null
  model: { providerID: string; modelID: string } | null
}

interface AppState {
  // bootstrap
  booted: boolean
  health: Health | null
  sseConnected: boolean
  auth: AuthPrincipal | null

  // project scope
  projects: Project[]
  projectSessionCounts: Record<string, number>
  directory: string | null

  // reference data
  agents: Agent[]
  providers: ProviderInfo[]
  defaultModelIDs: Record<string, string>
  favourites: Favourite[]

  // live data
  sessions: SessionInfo[]
  statuses: Record<string, SessionStatus>
  permissions: PermissionRequest[]
  questions: QuestionRequest[]

  // open session
  openSessionID: string | null
  messages: Message[]
  messagesLoading: boolean

  // composer selection (persisted)
  composer: ComposerSelection

  // transient ui state
  banner: string | null
  toast: string | null
  permissionInboxOpen: boolean
  unreadCompleted: string[]
  planViewer: { path: string } | null

  // jev auto-approve (persisted toggles + live classification state)
  jevAutoApprove: boolean
  jevAutoLevel: "low+medium" | "low"
  jevAvailable: boolean | null
  jevUnavailableReason: string | null
  jevVerdicts: Record<string, JevVerdict | "unavailable">
  // model second opinions for commands Jev did NOT auto-approve
  jevAnalyses: Record<string, JevAnalysis | "analyzing" | "unavailable">
  // server-side analysis settings (null = not loaded → analysis stays off)
  jevAnalysisSettings: JevAnalysisSettings | null

  // permission cards hidden from the inbox drawer (in-memory; the underlying
  // request stays pending and the card returns on page reload)
  dismissedPermissions: Record<string, true>

  // actions
  setAuth: (auth: AuthPrincipal | null) => void
  init: () => Promise<void>
  refreshHealth: () => Promise<void>
  refreshProjects: () => Promise<void>
  setDirectory: (dir: string | null) => void
  refreshSessions: () => Promise<void>
  refreshPermissions: () => Promise<void>
  refreshStatuses: () => Promise<void>
  refreshAgentsAndProviders: () => Promise<void>
  refreshFavourites: () => Promise<void>
  saveFavourites: (next: Favourite[]) => Promise<void>
  toggleFavourite: (providerID: string, modelID: string, name?: string) => Promise<void>
  openSession: (id: string) => Promise<void>
  closeSession: () => void
  createSession: () => Promise<string | null>
  deleteSession: (id: string) => Promise<void>
  sendPrompt: (text: string, selection: ComposerSelection) => Promise<void>
  abort: () => Promise<void>
  replyPermission: (requestID: string, reply: "once" | "always" | "reject", message?: string) => Promise<void>
  refreshQuestions: () => Promise<void>
  replyQuestion: (requestID: string, answers: string[][]) => Promise<void>
  rejectQuestion: (requestID: string) => Promise<void>
  setComposer: (selection: ComposerSelection) => void
  setJevAutoApprove: (on: boolean) => void
  setJevAutoLevel: (level: "low+medium" | "low") => void
  refreshJevStatus: () => Promise<void>
  refreshJevAnalysisSettings: () => Promise<void>
  setJevAnalysisEnabled: (on: boolean) => Promise<void>
  saveJevAnalysisSettings: (patch: JevAnalysisSettingsPatch) => Promise<boolean>
  maybeClassifyPending: () => void
  dismissPermission: (id: string) => void
  logout: () => Promise<void>
  showToast: (msg: string) => void
  setPermissionInboxOpen: (open: boolean) => void
  openPlanViewer: (path: string) => void
  closePlanViewer: () => void
  handleEvent: (event: KiloEvent) => void
}

const AGENT_KEY = "kilo-web.agent"
const MODEL_KEY = "kilo-web.model"
const JEV_AUTO_KEY = "kilo-web.jev-autoapprove"
const JEV_LEVEL_KEY = "kilo-web.jev-auto-level"

function loadStoredSelection(): ComposerSelection {
  try {
    const agent = localStorage.getItem(AGENT_KEY) || null
    const rawModel = localStorage.getItem(MODEL_KEY)
    const model = rawModel ? (JSON.parse(rawModel) as { providerID: string; modelID: string }) : null
    return { agent, model }
  } catch {
    return { agent: null, model: null }
  }
}

function saveStoredSelection(selection: ComposerSelection) {
  try {
    if (selection.agent) localStorage.setItem(AGENT_KEY, selection.agent)
    else localStorage.removeItem(AGENT_KEY)
    if (selection.model) localStorage.setItem(MODEL_KEY, JSON.stringify(selection.model))
    else localStorage.removeItem(MODEL_KEY)
  } catch {
    /* storage unavailable */
  }
}

function loadJevAutoApprove(): boolean {
  try {
    return localStorage.getItem(JEV_AUTO_KEY) === "1"
  } catch {
    return false
  }
}

function loadJevAutoLevel(): "low+medium" | "low" {
  try {
    return localStorage.getItem(JEV_LEVEL_KEY) === "low" ? "low" : "low+medium"
  } catch {
    return "low+medium"
  }
}

/** Drop verdict/analysis entries whose permission is no longer pending. */
function pruneJevVerdicts(
  s: Pick<AppState, "jevVerdicts" | "jevAnalyses">,
  permissions: PermissionRequest[],
): Partial<AppState> | null {
  const live = new Set(permissions.map((p) => p.id))
  const staleVerdicts = Object.keys(s.jevVerdicts).filter((id) => !live.has(id))
  const staleAnalyses = Object.keys(s.jevAnalyses).filter((id) => !live.has(id))
  if (staleVerdicts.length === 0 && staleAnalyses.length === 0) return null
  const nextVerdicts = { ...s.jevVerdicts }
  for (const id of staleVerdicts) delete nextVerdicts[id]
  const nextAnalyses = { ...s.jevAnalyses }
  for (const id of staleAnalyses) delete nextAnalyses[id]
  return { jevVerdicts: nextVerdicts, jevAnalyses: nextAnalyses }
}

/** Drop dismissed entries whose permission is no longer pending. */
function pruneDismissed(
  s: Pick<AppState, "dismissedPermissions">,
  permissions: PermissionRequest[],
): Partial<AppState> | null {
  const live = new Set(permissions.map((p) => p.id))
  const stale = Object.keys(s.dismissedPermissions).filter((id) => !live.has(id))
  if (stale.length === 0) return null
  const next = { ...s.dismissedPermissions }
  for (const id of stale) delete next[id]
  return { dismissedPermissions: next }
}

function upsertMessage(messages: Message[], info: MessageInfo): Message[] {
  const idx = messages.findIndex((m) => m.info.id === info.id)
  if (idx === -1) {
    return [...messages, { info, parts: [] }].sort((a, b) => a.info.id.localeCompare(b.info.id))
  }
  const next = messages.slice()
  next[idx] = { ...next[idx], info }
  return next
}

function upsertPart(messages: Message[], part: Part): Message[] {
  const idx = messages.findIndex((m) => m.info.id === part.messageID)
  if (idx === -1) {
    // Part arrived before message.updated: create a shell to fill in later.
    const shell: Message = {
      info: {
        id: part.messageID,
        sessionID: part.sessionID,
        role: "assistant",
        time: { created: 0 },
        parentID: "",
        modelID: "",
        providerID: "",
        mode: "",
        agent: "",
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      parts: [part],
    }
    return [...messages, shell].sort((a, b) => a.info.id.localeCompare(b.info.id))
  }
  const msg = messages[idx]
  const pIdx = msg.parts.findIndex((p) => p.id === part.id)
  const parts = pIdx === -1 ? [...msg.parts, part] : msg.parts.map((p) => (p.id === part.id ? part : p))
  parts.sort((a, b) => a.id.localeCompare(b.id))
  const next = messages.slice()
  next[idx] = { ...msg, parts }
  return next
}

function removePart(messages: Message[], messageID: string, partID: string): Message[] {
  return messages.map((m) =>
    m.info.id === messageID ? { ...m, parts: m.parts.filter((p) => p.id !== partID) } : m,
  )
}

/**
 * Merge kilo's git-project registry with directories that only have sessions.
 * Directories without a git repo never register a project (their sessions are
 * filed under the "global" catch-all), so synthesize a project entry per
 * orphan session directory from the cross-project session listing. Also
 * dedupes registry rows that share a worktree.
 */
function mergeProjects(projects: Project[], orphanSessions: SessionInfo[]): Project[] {
  const byWorktree = new Map<string, Project>()
  for (const p of projects) {
    const existing = byWorktree.get(p.worktree)
    if (!existing || (p.time?.updated ?? 0) > (existing.time?.updated ?? 0)) byWorktree.set(p.worktree, p)
  }
  const orphans = new Map<string, Project>()
  for (const s of orphanSessions) {
    const dir = s.directory
    if (!dir || byWorktree.has(dir)) continue
    const created = s.time?.created ?? 0
    const updated = s.time?.updated ?? 0
    const existing = orphans.get(dir)
    if (existing && (existing.time?.updated ?? 0) >= updated) continue
    orphans.set(dir, {
      id: `orphan:${dir}`,
      worktree: dir,
      time: { created, updated },
      sandboxes: [],
    })
  }
  return [...byWorktree.values(), ...orphans.values()]
}

/** Append a streaming delta to a part's text field (message.part.delta). */
function applyPartDelta(messages: Message[], messageID: string, partID: string, field: string, delta: string): Message[] {
  let touched = false
  const next = messages.map((m) => {
    if (m.info.id !== messageID) return m
    const pIdx = m.parts.findIndex((p) => p.id === partID)
    if (pIdx === -1) {
      // Delta before the part snapshot: create a minimal text part shell.
      touched = true
      const shell = { id: partID, sessionID: m.info.sessionID, messageID, type: "text", text: field === "text" ? delta : "" } as Part
      return { ...m, parts: [...m.parts, shell] }
    }
    touched = true
    const parts = m.parts.slice()
    const part = parts[pIdx] as Record<string, unknown>
    parts[pIdx] = { ...part, [field]: String(part[field] ?? "") + delta } as Part
    return { ...m, parts }
  })
  return touched ? next : messages
}

export const useStore = create<AppState>((set, get) => ({
  booted: false,
  health: null,
  sseConnected: false,
  auth: null,
  projects: [],
  projectSessionCounts: {},
  directory: null,
  agents: [],
  providers: [],
  defaultModelIDs: {},
  favourites: [],
  sessions: [],
  statuses: {},
  permissions: [],
  questions: [],
  openSessionID: null,
  messages: [],
  messagesLoading: false,
  composer: loadStoredSelection(),
  banner: null,
  toast: null,
  permissionInboxOpen: false,
  unreadCompleted: [],
  planViewer: null,
  jevAutoApprove: loadJevAutoApprove(),
  jevAutoLevel: loadJevAutoLevel(),
  jevAvailable: null,
  jevUnavailableReason: null,
  jevVerdicts: {},
  jevAnalyses: {},
  jevAnalysisSettings: null,
  dismissedPermissions: {},

  setAuth(auth) {
    set({ auth })
  },

  async init() {
    const isMember = get().auth?.role === "member"
    startBusyMessagePoll(set, get)
    await get().refreshHealth()
    await get().refreshProjects()
    await Promise.all(
      isMember
        ? [get().refreshSessions(), get().refreshQuestions(), get().refreshAgentsAndProviders()]
        : [
            get().refreshSessions(),
            get().refreshPermissions(),
            get().refreshQuestions(),
            get().refreshAgentsAndProviders(),
            get().refreshFavourites(),
            get().refreshJevStatus(),
            get().refreshJevAnalysisSettings(),
          ],
    )
    get().setDirectory(get().directory)
    set({ booted: true })
  },

  async refreshHealth() {
    try {
      const health = await api.get.health()
      set({ health, banner: health.kilo.ready ? null : (health.kilo.error ?? "kilo server is starting…") })
    } catch (err) {
      set({ banner: `Backend unreachable: ${errText(err)}` })
    }
  },

  async refreshProjects() {
    try {
      // The /project registry only contains git-resolvable directories. The
      // cross-project session listing covers every directory that has ever
      // had a session — including non-git projects (pms-monitor & co), which
      // are filed under the "global" project and never appear in /project.
      // (A directory-less /session call is NOT global: it resolves to the
      // kilo serve cwd's project and only lists that project's sessions.)
      const [projects, allSessions] = await Promise.all([
        api.get.projects(),
        api.get.allSessions().catch(() => [] as SessionInfo[]),
      ])
      // Default to the most recently active project; stale entries (deleted
      // directories) sit at the top of the raw list and fail server-side.
      const byActivity = mergeProjects(projects, allSessions).sort(
        (a, b) => (b.time?.updated ?? 0) - (a.time?.updated ?? 0),
      )
      const counts: Record<string, number> = {}
      for (const p of byActivity) {
        counts[normalizeDir(p.worktree)] = 0
      }
      for (const s of allSessions) {
        if (!s.directory) continue
        const key = normalizeDir(s.directory)
        counts[key] = (counts[key] ?? 0) + 1
      }
      const currentDir = get().directory
      const stillValid = currentDir !== null && byActivity.some((p) => p.worktree === currentDir)
      const nextDir = stillValid ? currentDir : (byActivity[0]?.worktree ?? null)
      set({ projects: byActivity, projectSessionCounts: counts })
      if (nextDir !== currentDir) {
        // Late-learned or revoked directory: the event stream is connected
        // to the wrong (or missing) scope — re-point it. A plain set() would
        // leave the stream scoped wrong until a manual reload.
        get().setDirectory(nextDir)
      }
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) get().showToast(errText(err))
    }
  },

  setDirectory(dir: string | null) {
    const prevDir = get().directory
    const isMember = get().auth?.role === "member"
    if (prevDir !== dir) {
      set((s) => ({
        directory: dir,
        sessions: dir ? s.sessions.filter((x) => normalizeDir(x.directory) === normalizeDir(dir)) : [],
        statuses: {},
      }))
    } else {
      set({ directory: dir })
    }
    if (isMember && dir === null) {
      disconnectEvents()
      set({ sessions: [], statuses: {}, questions: [], sseConnected: false })
      return
    }
    void get().refreshSessions()
    if (!isMember) void get().refreshPermissions()
    void get().refreshQuestions()
    void get().refreshStatuses()
    // Per-worktree agents/models can differ; refetch on switch (P1-5).
    void get().refreshAgentsAndProviders()
    connectEvents(dir, {
      onOpen: () => {
        // Transport-level open only: the proxy may be holding this
        // connection open while kilo is down. sseConnected flips true only
        // when the real upstream sends server.connected.
        sseErrorCount = 0
      },
      onError: () => {
        set({ sseConnected: false })
        // P1-4: a dead session cookie makes SSE retry forever; after a few
        // consecutive failures probe auth and redirect to /login if expired.
        sseErrorCount++
        if (sseErrorCount >= 3) {
          sseErrorCount = 0
          void (async () => {
            try {
              const res = await fetch("/api/auth/session", { credentials: "same-origin" })
              const body = (await res.json()) as AuthSessionResponse
              if (!body.authenticated) {
                if (body.forbiddenEmail || body.cfAccessRequired) {
                  window.location.reload()
                } else if (!window.location.pathname.startsWith("/login")) {
                  window.location.href = "/login"
                }
              }
            } catch {
              /* backend unreachable, not an auth problem */
            }
          })()
        }
      },
      onEvent: (event) => get().handleEvent(event),
    })
  },

  async refreshSessions() {
    const { directory, auth } = get()
    if (auth?.role === "member" && !directory) {
      set({ sessions: [] })
      return
    }
    try {
      const sessions = await api.get.sessions(directory)
      if (get().directory !== directory) return
      const sorted = sessions.sort((a, b) => b.time.updated - a.time.updated)
      set((s) => ({
        sessions: sorted,
        ...(directory
          ? { projectSessionCounts: { ...s.projectSessionCounts, [normalizeDir(directory)]: sorted.length } }
          : {}),
      }))
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) get().showToast(errText(err))
    }
  },

  async refreshStatuses() {
    const { directory } = get()
    try {
      const statuses = await api.get.statuses(directory)
      set({ statuses })
    } catch {
      /* transient */
    }
  },

  async refreshPermissions() {
    const { directory } = get()
    try {
      const permissions = await api.get.permissions(directory)
      set((s) => ({ permissions, ...pruneJevVerdicts(s, permissions), ...pruneDismissed(s, permissions) }))
      // Single hook point for jev classification: covers boot, gap-fill and
      // permission.asked (its handler routes through this refresh).
      get().maybeClassifyPending()
    } catch {
      /* transient */
    }
  },

  async refreshQuestions() {
    const { directory } = get()
    try {
      const questions = await api.get.questions(directory)
      set({ questions })
    } catch {
      /* transient */
    }
  },

  async refreshAgentsAndProviders() {
    const { directory } = get()
    try {
      const [agents, providers] = await Promise.all([api.get.agents(directory), api.get.providers(directory)])
      set({ agents, providers: providers.all, defaultModelIDs: providers.default })
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) get().showToast(errText(err))
    }
  },

  async refreshFavourites() {
    try {
      const { favourites } = await api.get.favourites()
      set({ favourites })
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) get().showToast(errText(err))
    }
  },

  async saveFavourites(next) {
    const prev = get().favourites
    set({ favourites: next })
    try {
      await api.put.favourites(next)
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return
      set({ favourites: prev })
      get().showToast(`Could not save favourites: ${errText(err)}`)
    }
  },

  async toggleFavourite(providerID, modelID, name) {
    const { favourites } = get()
    const isFav = favourites.some((f) => f.providerID === providerID && f.modelID === modelID)
    const next = isFav
      ? favourites.filter((f) => !(f.providerID === providerID && f.modelID === modelID))
      : [...favourites, { providerID, modelID, name, addedAt: Date.now() }]
    await get().saveFavourites(next)
  },

  async openSession(id) {
    lastOpenSessionEventAt = Date.now()
    // Only a genuine switch to a different session drops the pick; a fresh
    // boot (openSessionID null, e.g. page reload) keeps the stored selection.
    const switching = get().openSessionID !== null && get().openSessionID !== id
    set({
      openSessionID: id,
      messages: [],
      messagesLoading: true,
      unreadCompleted: get().unreadCompleted.filter((x) => x !== id),
      // Opening a different session drops any pick made in the previous one so
      // the mode/model menus follow this session's own agent/model.
      ...(switching ? { composer: { agent: null, model: null } } : {}),
    })
    if (switching) saveStoredSelection({ agent: null, model: null })
    // Ensure session metadata (including access) is available when opening a
    // session URL directly before the list has loaded.
    const { directory, sessions } = get()
    const infoPromise = sessions.some((s) => s.id === id)
      ? null
      : api.get
          .sessionInfo(directory, id)
          .then((info) => {
            set((s) => {
              if (s.openSessionID !== info.id) return {}
              const rest = s.sessions.filter((x) => x.id !== info.id)
              return { sessions: [info, ...rest].sort((a, b) => b.time.updated - a.time.updated) }
            })
            if (info.directory && info.directory !== get().directory && get().openSessionID === info.id) {
              get().setDirectory(info.directory)
            }
          })
          .catch(() => {
            /* message fetch below surfaces real errors */
          })
    // P1-7: session defaults are NOT written into the composer; the effective
    // agent/model is computed at send/render time from the stored selection.
    await Promise.all([infoPromise, refreshOpenMessages(set, get)])
    set({ messagesLoading: false })
  },

  closeSession() {
    set({ openSessionID: null, messages: [] })
  },

  async createSession() {
    const { directory } = get()
    try {
      const session = await api.post.createSession(directory)
      set((s) => {
        const nextSessions = [session, ...s.sessions.filter((x) => x.id !== session.id)]
        const key = directory ? normalizeDir(directory) : null
        return {
          sessions: nextSessions,
          ...(key ? { projectSessionCounts: { ...s.projectSessionCounts, [key]: nextSessions.length } } : {}),
        }
      })
      return session.id
    } catch (err) {
      get().showToast(errText(err))
      return null
    }
  },

  async deleteSession(id) {
    const { directory } = get()
    try {
      await api.del.session(directory, id)
      set((s) => {
        const nextSessions = s.sessions.filter((x) => x.id !== id)
        const key = directory ? normalizeDir(directory) : null
        return {
          sessions: nextSessions,
          statuses: Object.fromEntries(Object.entries(s.statuses).filter(([k]) => k !== id)),
          ...(key ? { projectSessionCounts: { ...s.projectSessionCounts, [key]: nextSessions.length } } : {}),
        }
      })
      if (get().openSessionID === id) get().closeSession()
    } catch (err) {
      get().showToast(errText(err))
    }
  },

  async sendPrompt(text, selection) {
    const { directory, openSessionID } = get()
    if (!openSessionID || !text.trim()) return
    try {
      await api.post.promptAsync(directory, openSessionID, {
        agent: selection.agent ?? undefined,
        model: selection.model ?? undefined,
        parts: [{ type: "text", text }],
      })
    } catch (err) {
      get().showToast(errText(err))
    }
  },

  async abort() {
    const { directory, openSessionID } = get()
    if (!openSessionID) return
    try {
      await api.post.abort(directory, openSessionID)
    } catch (err) {
      get().showToast(errText(err))
    }
  },

  async replyPermission(requestID, reply, message) {
    const { directory } = get()
    set((s) => ({ permissions: s.permissions.filter((p) => p.id !== requestID) }))
    try {
      await api.post.permissionReply(directory, requestID, reply, message)
    } catch (err) {
      get().showToast(errText(err))
      await get().refreshPermissions()
    }
  },

  async replyQuestion(requestID, answers) {
    const { directory } = get()
    set((s) => ({ questions: s.questions.filter((q) => q.id !== requestID) }))
    try {
      await api.post.questionReply(directory, requestID, answers)
    } catch (err) {
      get().showToast(errText(err))
      await get().refreshQuestions()
    }
  },

  async rejectQuestion(requestID) {
    const { directory } = get()
    set((s) => ({ questions: s.questions.filter((q) => q.id !== requestID) }))
    try {
      await api.post.questionReject(directory, requestID)
    } catch (err) {
      get().showToast(errText(err))
      await get().refreshQuestions()
    }
  },

  setComposer(selection) {
    saveStoredSelection(selection)
    set({ composer: selection })
  },

  setJevAutoApprove(on) {
    try {
      if (on) localStorage.setItem(JEV_AUTO_KEY, "1")
      else localStorage.removeItem(JEV_AUTO_KEY)
    } catch {
      /* storage unavailable */
    }
    set({ jevAutoApprove: on })
    if (on) jevReevaluate(get)
  },

  setJevAutoLevel(level) {
    try {
      localStorage.setItem(JEV_LEVEL_KEY, level)
    } catch {
      /* storage unavailable */
    }
    set({ jevAutoLevel: level })
    if (get().jevAutoApprove) jevReevaluate(get)
  },

  async refreshJevStatus() {
    try {
      const status = await api.get.jevStatus()
      set({
        jevAvailable: status.available,
        jevUnavailableReason: status.available ? null : "REQUESTY_JEV_KEY not configured",
      })
    } catch {
      /* leave as-is; per-request failures surface through verdicts */
    }
  },

  async refreshJevAnalysisSettings() {
    try {
      const { jevAnalysis } = await api.get.jevSettings()
      set({ jevAnalysisSettings: jevAnalysis })
    } catch {
      /* silent: stays null → analysis off until reload; classify unaffected */
    }
  },

  async setJevAnalysisEnabled(on) {
    const prev = get().jevAnalysisSettings
    if (!prev || prev.enabled === on) return
    set({ jevAnalysisSettings: { ...prev, enabled: on } })
    try {
      const { jevAnalysis } = await api.put.jevSettings({ enabled: on })
      set({ jevAnalysisSettings: jevAnalysis })
      // Re-enabling fills in held commands that never got a second opinion.
      if (on) jevReevaluate(get)
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return
      set({ jevAnalysisSettings: prev })
      get().showToast(`Could not save analysis settings: ${errText(err)}`)
    }
  },

  async saveJevAnalysisSettings(patch) {
    try {
      const { jevAnalysis } = await api.put.jevSettings(patch)
      set({ jevAnalysisSettings: jevAnalysis })
      get().showToast("Analysis settings saved")
      return true
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return false
      get().showToast(`Could not save analysis settings: ${errText(err)}`)
      return false
    }
  },

  maybeClassifyPending() {
    const { jevAutoApprove, jevAvailable, permissions, jevVerdicts } = get()
    if (!jevAutoApprove || jevAvailable === false) return
    for (const p of permissions) {
      const command = p.metadata?.command
      if (typeof command !== "string" || !command.trim()) continue
      if (jevVerdicts[p.id] !== undefined || jevClassifying.has(p.id)) continue
      void classifyJevPermission(get, p.id, p.sessionID, command)
    }
  },

  dismissPermission(id) {
    set((s) => ({ dismissedPermissions: { ...s.dismissedPermissions, [id]: true } }))
  },

  async logout() {
    const isCfAccess = get().auth?.authMethod === "cf-access"
    disconnectEvents()
    let logoutUrl: string | undefined
    try {
      const res = await api.post.logout()
      logoutUrl = res.logoutUrl
    } catch {
      /* ignore */
    }
    window.location.href = logoutUrl ?? (isCfAccess ? "/cdn-cgi/access/logout" : "/login")
  },

  showToast(msg) {
    set({ toast: msg })
    setTimeout(() => {
      if (get().toast === msg) set({ toast: null })
    }, 4000)
  },

  setPermissionInboxOpen(open) {
    set({ permissionInboxOpen: open })
  },

  openPlanViewer(path) {
    set({ planViewer: { path } })
  },

  closePlanViewer() {
    set({ planViewer: null })
  },

  handleEvent(event) {
    const { openSessionID } = get()
    const p = event.properties
    // Liveness of the open session's event stream (message.*/session.status
    // all carry sessionID); the busy-poll fallback backs off while fresh.
    if (openSessionID && p.sessionID === openSessionID) lastOpenSessionEventAt = Date.now()
    switch (event.type) {
      case "server.connected":
        set({ sseConnected: true })
        // The upstream stream is really established: refetch live data in
        // case the connection was held open across a kilo restart.
        gapFill(set, get)
        break
      case "server.heartbeat":
        break
      case "session.created":
      case "session.updated": {
        const info = p.info as SessionInfo
        if (!info) break
        set((s) => {
          const rest = s.sessions.filter((x) => x.id !== info.id)
          const nextSessions = [info, ...rest].sort((a, b) => b.time.updated - a.time.updated)
          const key = s.directory ? normalizeDir(s.directory) : null
          return {
            sessions: nextSessions,
            ...(key ? { projectSessionCounts: { ...s.projectSessionCounts, [key]: nextSessions.length } } : {}),
          }
        })
        break
      }
      case "session.deleted": {
        const id = (p.sessionID ?? (p.info as SessionInfo | undefined)?.id) as string | undefined
        if (!id) break
        set((s) => {
          const nextSessions = s.sessions.filter((x) => x.id !== id)
          const key = s.directory ? normalizeDir(s.directory) : null
          return {
            sessions: nextSessions,
            unreadCompleted: s.unreadCompleted.filter((x) => x !== id),
            ...(key ? { projectSessionCounts: { ...s.projectSessionCounts, [key]: nextSessions.length } } : {}),
          }
        })
        notifiedBusyCycles.delete(id)
        if (get().openSessionID === id) get().closeSession()
        break
      }
      case "session.status": {
        const id = p.sessionID as string
        const status = p.status as SessionStatus
        if (!id || !status) break
        const prev = get().statuses[id]
        // Completion notification (feature F): busy/retry → idle fires once
        // per busy cycle. Initial idle (no previous busy state) stays silent.
        if ((prev?.type === "busy" || prev?.type === "retry") && status.type === "idle") {
          if (notifiedBusyCycles.has(id)) {
            notifiedBusyCycles.delete(id)
            const title = get().sessions.find((s) => s.id === id)?.title ?? "session"
            if (get().openSessionID !== id) {
              set((s) => ({ unreadCompleted: [...s.unreadCompleted, id] }))
            }
            systemNotify(`Agent done: ${title}`, { tag: `kilo-done-${id}`, onClick: () => window.location.assign(`/session/${id}`) }, loadNotifyPrefs())
          }
        }
        if (status.type === "busy" || status.type === "retry") notifiedBusyCycles.add(id)
        set((s) => ({ statuses: { ...s.statuses, [id]: status } }))
        break
      }
      case "message.updated": {
        const info = p.info as MessageInfo
        if (info && info.sessionID === openSessionID) {
          set((s) => ({ messages: upsertMessage(s.messages, info) }))
        }
        break
      }
      case "message.removed": {
        const messageID = p.messageID as string
        if (p.sessionID === openSessionID && messageID) {
          set((s) => ({ messages: s.messages.filter((m) => m.info.id !== messageID) }))
        }
        break
      }
      case "message.part.updated": {
        const part = p.part as Part
        if (part && part.sessionID === openSessionID) {
          set((s) => ({ messages: upsertPart(s.messages, part) }))
        }
        break
      }
      case "message.part.delta": {
        // Real-time streaming (P0-V3): append incremental text to the part.
        if (p.sessionID === openSessionID) {
          const messageID = p.messageID as string
          const partID = p.partID as string
          const field = (p.field as string) ?? "text"
          const delta = (p.delta as string) ?? ""
          if (messageID && partID && delta) {
            set((s) => ({ messages: applyPartDelta(s.messages, messageID, partID, field, delta) }))
          }
        }
        break
      }
      case "message.part.removed": {
        if (p.sessionID === openSessionID) {
          set((s) => ({ messages: removePart(s.messages, p.messageID as string, p.partID as string) }))
        }
        break
      }
      case "permission.asked": {
        const request = p as unknown as PermissionRequest
        const title = get().sessions.find((s) => s.id === request.sessionID)?.title ?? "session"
        get().showToast(`Permission needed: ${request.permission ?? "unknown"}`)
        systemNotify(
          `Agent needs approval`,
          {
            body: `${request.permission ?? "unknown"} — ${title}${
              typeof request.metadata?.command === "string" ? `\n${String(request.metadata.command).split("\n")[0]}` : ""
            }`,
            tag: `kilo-perm-${request.id ?? ""}`,
            onClick: () => window.location.assign("/?inbox=1"),
          },
          loadNotifyPrefs(),
        )
        void get().refreshPermissions()
        break
      }
      case "permission.replied":
        void get().refreshPermissions()
        break
      // Real kilo emits question.asked/replied/rejected (@/question); older
      // core builds emit question.v2.* — listen for both shapes.
      case "question.asked":
      case "question.v2.asked": {
        const request = p as unknown as QuestionRequest
        const title = get().sessions.find((s) => s.id === request.sessionID)?.title ?? "session"
        const first = request.questions?.[0]
        get().showToast(`Agent asks: ${first?.header ?? "question"}`)
        systemNotify(
          `Agent asks a question`,
          {
            body: `${first?.header ?? first?.question ?? title} — ${title}`,
            tag: `kilo-question-${request.id ?? ""}`,
            onClick: () => window.location.assign(`/session/${request.sessionID}`),
          },
          loadNotifyPrefs(),
        )
        if (request.id && !get().questions.some((q) => q.id === request.id)) {
          set((s) => ({ questions: [...s.questions, request] }))
        }
        break
      }
      case "question.replied":
      case "question.v2.replied":
      case "question.rejected":
      case "question.v2.rejected": {
        const requestID = p.requestID as string | undefined
        if (requestID) set((s) => ({ questions: s.questions.filter((q) => q.id !== requestID) }))
        break
      }
      default:
        break
    }
  },
}))

/** Busy cycles that already qualified for a completion notification. */
const notifiedBusyCycles = new Set<string>()
let sseErrorCount = 0

// ---------------------------------------------------------------- jev helpers

/** requestIDs with a classification in flight (dedupe across triggers). */
const jevClassifying = new Set<string>()
/** Consecutive classification failures; >= 3 circuit-breaks until reload. */
let jevFailStreak = 0
/** requestIDs with a model analysis in flight (dedupe across triggers). */
const jevAnalyzing = new Set<string>()

function jevAutoApprovable(risk: JevVerdict["risk"], level: "low+medium" | "low"): boolean {
  // Gateway script fallbacks carry a null risk — they never auto-approve.
  if (risk === null) return false
  return risk === "low" || (level === "low+medium" && risk === "medium")
}

/** After a settings change: classify whatever is pending, then re-reply
 *  permissions whose stored verdicts have become auto-approvable. */
function jevReevaluate(get: () => AppState): void {
  get().maybeClassifyPending()
  const { jevAutoApprove, jevAutoLevel, permissions, jevVerdicts } = get()
  if (!jevAutoApprove) return
  for (const p of permissions) {
    const verdict = jevVerdicts[p.id]
    if (!verdict || verdict === "unavailable") continue
    const command = typeof p.metadata?.command === "string" ? p.metadata.command : ""
    if (jevAutoApprovable(verdict.risk, jevAutoLevel)) {
      void autoReplyJev(get, p.id, verdict.risk, command, verdict.source)
    } else if (command.trim() && verdict.source !== "gateway") {
      // e.g. Low + Medium → Low only: the mediums that stayed behind never
      // got a second opinion at classify time — fill them in now. Gateway
      // script verdicts already carry their classify-time explanation.
      void analyzeJevPermission(get, p.id, p.sessionID, command)
    }
  }
}

async function classifyJevPermission(
  get: () => AppState,
  requestID: string,
  sessionID: string,
  command: string,
): Promise<void> {
  jevClassifying.add(requestID)
  try {
    const verdict = await api.post.jevClassify({ requestID, sessionID, command })
    jevFailStreak = 0
    // Gateway script verdicts double as the analysis card content — seed it
    // so no second /analyze call fires for this permission.
    if (verdict.source === "gateway" && verdict.explanation) {
      useStore.setState((s) => ({
        jevAnalyses: {
          ...s.jevAnalyses,
          [requestID]: { explanation: verdict.explanation!, risk: verdict.risk, model: verdict.model },
        },
      }))
    }
    const { jevAutoApprove, jevAutoLevel } = get()
    if (jevAutoApprove && jevAutoApprovable(verdict.risk, jevAutoLevel)) {
      // Store the verdict first so the badge renders even if the reply races.
      useStore.setState((s) => ({ jevVerdicts: { ...s.jevVerdicts, [requestID]: verdict } }))
      await autoReplyJev(get, requestID, verdict.risk, command, verdict.source)
      return
    }
    useStore.setState((s) => ({ jevVerdicts: { ...s.jevVerdicts, [requestID]: verdict } }))
    // Not auto-approvable: fire the model second opinion (advisory
    // only; never blocks or affects the reply path). If the permission is
    // answered while the analysis is in flight, pruneJevVerdicts cleans up.
    // Gateway script cases already have their explanation seeded above.
    if (jevAutoApprove && verdict.source !== "gateway") {
      void analyzeJevPermission(get, requestID, sessionID, command)
    }
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return
    useStore.setState((s) => ({ jevVerdicts: { ...s.jevVerdicts, [requestID]: "unavailable" } }))
    jevFailStreak++
    if (jevFailStreak >= 3) {
      useStore.setState({ jevAvailable: false, jevUnavailableReason: "Jev unreachable" })
    }
  } finally {
    jevClassifying.delete(requestID)
  }
}

/**
 * Ask the configured analysis model (via the backend) for a plain-Chinese
 * explanation + risk chip shown on the approval card. Cosmetic on failure —
 * the card shows "unavailable" and the approval flow is untouched; there is
 * deliberately no fail-streak circuit-breaker (unlike classification).
 */
async function analyzeJevPermission(
  get: () => AppState,
  requestID: string,
  sessionID: string | undefined,
  command: string,
): Promise<void> {
  // Server-side feature switch: settings not loaded (null) or off → no calls.
  if (get().jevAnalysisSettings?.enabled !== true) return
  if (jevAnalyzing.has(requestID) || get().jevAnalyses[requestID] !== undefined) return
  jevAnalyzing.add(requestID)
  useStore.setState((s) => ({ jevAnalyses: { ...s.jevAnalyses, [requestID]: "analyzing" } }))
  try {
    const analysis = await api.post.jevAnalyze({ requestID, sessionID, command })
    useStore.setState((s) => ({ jevAnalyses: { ...s.jevAnalyses, [requestID]: analysis } }))
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return
    useStore.setState((s) => ({ jevAnalyses: { ...s.jevAnalyses, [requestID]: "unavailable" } }))
  } finally {
    jevAnalyzing.delete(requestID)
  }
}

async function autoReplyJev(
  get: () => AppState,
  requestID: string,
  risk: JevVerdict["risk"],
  command: string,
  source: JevVerdict["source"],
): Promise<void> {
  // Race guard: the user may have answered manually while classification
  // was in flight — only the first reply wins, so drop ours silently.
  if (!get().permissions.some((p) => p.id === requestID)) return
  await get().replyPermission(requestID, "once")
  const who = source === "gateway" ? "model" : "Jev"
  get().showToast(`Auto-approved by ${who} (${risk} risk): ${command.split("\n")[0].slice(0, 120)}`)
}

/** Timestamp of the last SSE event that touched the open session. */
let lastOpenSessionEventAt = 0
let busyPollStarted = false

/**
 * Fallback while the open session is busy: if its events stop arriving (lost
 * upstream events with the SSE stream still heartbeating, or a reconnect in
 * flight), poll the transcript so the view catches up without a reload.
 * Skipped while the stream is delivering (avoids racing live deltas) and
 * while the tab is hidden.
 */
function startBusyMessagePoll(set: (partial: Partial<AppState>) => void, get: () => AppState): void {
  if (busyPollStarted) return
  busyPollStarted = true
  setInterval(() => {
    const { openSessionID, statuses } = get()
    if (!openSessionID || document.visibilityState !== "visible") return
    const type = statuses[openSessionID]?.type
    if (type !== "busy" && type !== "retry") return
    if (Date.now() - lastOpenSessionEventAt < 5_000) return
    void refreshOpenMessages(set, get, { silent: true })
  }, 10_000)
}

/** Refetch everything live after a (re)connect; includes the P0-3 projects refill. */
function gapFill(set: (partial: Partial<AppState>) => void, get: () => AppState): void {
  const isMember = get().auth?.role === "member"
  void get().refreshSessions()
  void get().refreshStatuses()
  if (!isMember) void get().refreshPermissions()
  void get().refreshQuestions()
  void get().refreshAgentsAndProviders()
  if (!isMember) void get().refreshFavourites()
  if (get().openSessionID) void refreshOpenMessages(set, get)
  // P0-3: projects missed while kilo was warming up never load —refetch
  // them; refreshProjects applies the directory fallback and re-points the
  // event stream when the scope changes.
  if (get().projects.length === 0) {
    void get().refreshProjects()
  }
}

async function refreshOpenMessages(
  set: (partial: Partial<AppState>) => void,
  get: () => AppState,
  opts?: { silent?: boolean },
) {
  const { directory, openSessionID } = get()
  if (!openSessionID) return
  try {
    const messages = await api.get.messages(directory, openSessionID)
    if (get().openSessionID === openSessionID) set({ messages })
  } catch (err) {
    if (!opts?.silent && !(err instanceof ApiError && err.status === 401)) get().showToast(errText(err))
  }
}

function errText(err: unknown): string {
  if (err instanceof ApiError) return err.message
  return err instanceof Error ? err.message : String(err)
}
