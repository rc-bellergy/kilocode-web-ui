import type { Project, SessionInfo } from "./types"

export type DateFilterPreset = "all" | "today" | "7d" | "30d" | "custom"

export interface SessionFilters {
  name: string
  owner: string
  datePreset: DateFilterPreset
  dateFrom: string
  dateTo: string
}

export interface OwnerOption {
  value: string
  label: string
}

export const EMPTY_SESSION_FILTERS: SessionFilters = {
  name: "",
  owner: "",
  datePreset: "all",
  dateFrom: "",
  dateTo: "",
}

const DAY_MS = 86_400_000

export function normalizeDir(dir: string): string {
  const trimmed = dir.trim()
  if (!trimmed) return ""
  const stripped = trimmed.replace(/\/+$/, "")
  return stripped || "/"
}

export function projectLabel(p: { name?: string; worktree: string }): string {
  if (p.name) return p.name
  if (p.worktree === "/") return "global"
  const parts = p.worktree.split("/").filter(Boolean)
  return parts[parts.length - 1] ?? p.worktree
}

export function sessionsPath(directory: string | null | undefined): string {
  return directory ? `/sessions?directory=${encodeURIComponent(directory)}` : "/"
}

export function timeAgo(ts: number): string {
  if (!ts) return ""
  const s = Math.max(1, Math.floor((Date.now() - ts) / 1000))
  if (s < 60) return `${s}s ago`
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  return `${Math.floor(s / 86400)}d ago`
}

export function formatTimestamp(ts: number): string {
  if (!ts) return ""
  try {
    return new Date(ts).toLocaleString()
  } catch {
    return ""
  }
}

export function filterProjects(projects: Project[], query: string): Project[] {
  const q = query.trim().toLowerCase()
  if (!q) return projects
  return projects.filter((p) => {
    const label = projectLabel(p).toLowerCase()
    return label.includes(q) || p.worktree.toLowerCase().includes(q)
  })
}

export function getSessionOwnerKey(session: SessionInfo): string {
  if (session.access?.triage) {
    return session.access.createdBy ?? "triage"
  }
  return "dev"
}

export function collectSessionOwners(
  sessions: SessionInfo[],
  currentEmail?: string | null,
  isMember?: boolean,
): OwnerOption[] {
  let hasDev = false
  const triageOwners = new Set<string>()
  for (const s of sessions) {
    const key = getSessionOwnerKey(s)
    if (key === "dev") hasDev = true
    else triageOwners.add(key)
  }

  const options: OwnerOption[] = []
  if (hasDev) {
    options.push({ value: "dev", label: "dev" })
  }
  const normalizedSelf = isMember && currentEmail ? currentEmail.trim().toLowerCase() : null
  const sortedTriage = [...triageOwners].sort((a, b) => a.localeCompare(b))
  for (const owner of sortedTriage) {
    const isSelf = normalizedSelf !== null && owner.toLowerCase() === normalizedSelf
    options.push({
      value: owner,
      label: isSelf ? `${owner} (you)` : owner,
    })
  }
  return options
}

function parseLocalDateStart(ymd: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd.trim())
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const dt = new Date(year, month - 1, day, 0, 0, 0, 0)
  return Number.isNaN(dt.getTime()) ? null : dt.getTime()
}

function parseLocalDateEnd(ymd: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd.trim())
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const dt = new Date(year, month - 1, day, 23, 59, 59, 999)
  return Number.isNaN(dt.getTime()) ? null : dt.getTime()
}

export function hasActiveSessionFilters(filters: SessionFilters): boolean {
  return (
    filters.name.trim() !== "" ||
    filters.owner !== "" ||
    filters.datePreset !== "all"
  )
}

export function filterSessions(
  sessions: SessionInfo[],
  filters: SessionFilters,
  nowMs: number = Date.now(),
): SessionInfo[] {
  const q = filters.name.trim().toLowerCase()
  const owner = filters.owner
  const preset = filters.datePreset

  let minTs: number | null = null
  let maxTs: number | null = null

  if (preset === "today") {
    const now = new Date(nowMs)
    minTs = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).getTime()
  } else if (preset === "7d") {
    minTs = nowMs - 7 * DAY_MS
  } else if (preset === "30d") {
    minTs = nowMs - 30 * DAY_MS
  } else if (preset === "custom") {
    if (filters.dateFrom) minTs = parseLocalDateStart(filters.dateFrom)
    if (filters.dateTo) maxTs = parseLocalDateEnd(filters.dateTo)
  }

  return sessions.filter((s) => {
    if (q) {
      const title = (s.title || "Untitled session").toLowerCase()
      if (!title.includes(q)) return false
    }
    if (owner) {
      if (getSessionOwnerKey(s) !== owner) return false
    }
    if (minTs !== null || maxTs !== null) {
      const ts = s.time?.updated ?? 0
      if (minTs !== null && ts < minTs) return false
      if (maxTs !== null && ts > maxTs) return false
    }
    return true
  })
}
