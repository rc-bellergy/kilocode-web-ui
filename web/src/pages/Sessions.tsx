import { useEffect, useMemo, useState } from "react"
import { Link, useNavigate, useSearchParams } from "react-router-dom"
import ProjectSelect from "../components/ProjectSelect"
import {
  EMPTY_SESSION_FILTERS,
  collectSessionOwners,
  filterSessions,
  formatTimestamp,
  hasActiveSessionFilters,
  projectLabel,
  timeAgo,
  type DateFilterPreset,
  type SessionFilters,
} from "../lib/project"
import { useStore } from "../store"

function StatusChip({ status }: { status?: { type: string } }) {
  if (!status) return null
  if (status.type === "busy") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-sky-500/15 px-2 py-0.5 text-xs text-sky-300">
        <span className="size-2 animate-pulse rounded-full bg-sky-400" /> busy
      </span>
    )
  }
  if (status.type === "retry") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/15 px-2 py-0.5 text-xs text-amber-300">
        <span className="size-2 animate-pulse rounded-full bg-amber-400" /> retrying
      </span>
    )
  }
  if (status.type === "offline") {
    return <span className="rounded-full bg-zinc-700/50 px-2 py-0.5 text-xs text-zinc-300">offline</span>
  }
  return null
}

export default function Sessions() {
  const auth = useStore((s) => s.auth)
  const booted = useStore((s) => s.booted)
  const projects = useStore((s) => s.projects)
  const sessions = useStore((s) => s.sessions)
  const statuses = useStore((s) => s.statuses)
  const directory = useStore((s) => s.directory)
  const setDirectory = useStore((s) => s.setDirectory)
  const createSession = useStore((s) => s.createSession)
  const deleteSession = useStore((s) => s.deleteSession)
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const urlDir = searchParams.get("directory")

  const [busy, setBusy] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)
  const [filters, setFilters] = useState<SessionFilters>(EMPTY_SESSION_FILTERS)

  const isMember = auth?.role === "member"
  const noProjects = isMember && projects.length === 0

  // Sync URL ?directory=... with store directory.
  useEffect(() => {
    if (!urlDir) {
      if (directory) {
        setSearchParams({ directory }, { replace: true })
      }
      return
    }
    if (isMember && booted && projects.length > 0 && !projects.some((p) => p.worktree === urlDir)) {
      navigate("/", { replace: true })
      return
    }
    if (directory !== urlDir) {
      setDirectory(urlDir)
    }
  }, [urlDir, directory, isMember, booted, projects, setDirectory, setSearchParams, navigate])

  const activeDir = urlDir ?? directory

  // Reset filters and delete confirmation whenever the active project changes.
  useEffect(() => {
    setFilters(EMPTY_SESSION_FILTERS)
    setConfirmDelete(null)
  }, [activeDir])

  const activeProject = useMemo(
    () => (activeDir ? projects.find((p) => p.worktree === activeDir) ?? null : null),
    [projects, activeDir],
  )

  const ownerOptions = useMemo(
    () => collectSessionOwners(sessions, auth?.email, isMember),
    [sessions, auth?.email, isMember],
  )

  const filteredSessions = useMemo(() => filterSessions(sessions, filters), [sessions, filters])
  const filtersActive = hasActiveSessionFilters(filters)

  async function newSession() {
    if (busy || noProjects) return
    setBusy(true)
    const id = await createSession()
    setBusy(false)
    if (id) navigate(`/session/${id}`)
  }

  function switchProject(dir: string) {
    setDirectory(dir)
    setSearchParams({ directory: dir })
  }

  function updateDatePreset(preset: DateFilterPreset) {
    setFilters((prev) => ({
      ...prev,
      datePreset: preset,
      ...(preset !== "custom" ? { dateFrom: "", dateTo: "" } : {}),
    }))
  }

  function clearFilters() {
    setFilters(EMPTY_SESSION_FILTERS)
  }

  return (
    <div className="mx-auto max-w-4xl px-4 py-8">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <Link
          to="/"
          className="inline-flex items-center gap-1.5 text-sm text-zinc-400 transition hover:text-zinc-100"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M19 12H5m7-7-7 7 7 7" />
          </svg>
          Projects
        </Link>
        <ProjectSelect onSelect={switchProject} />
      </div>

      <div className="mb-5 flex items-center justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold">Sessions</h1>
          <p className="truncate text-sm text-zinc-500">
            {activeProject ? (
              <>
                <span className="text-zinc-300">{projectLabel(activeProject)}</span>
                {" · "}
                <span>{activeProject.worktree}</span>
              </>
            ) : (
              (activeDir ?? "no project")
            )}
          </p>
        </div>
        <button
          onClick={() => void newSession()}
          disabled={busy || noProjects}
          title="New session"
          aria-label="New session"
          className="shrink-0 rounded-lg bg-sky-500 p-2.5 text-zinc-950 transition hover:bg-sky-400 disabled:opacity-40"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <path d="M12 5v14M5 12h14" />
          </svg>
        </button>
      </div>

      {!noProjects && (
        <div className="mb-5 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="search"
              value={filters.name}
              onChange={(e) => setFilters((prev) => ({ ...prev, name: e.target.value }))}
              placeholder="Filter by session name…"
              aria-label="Filter sessions by name"
              className="min-w-48 flex-1 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-sm text-zinc-200 outline-none placeholder:text-zinc-600 focus:border-sky-500"
            />
            <select
              value={filters.owner}
              onChange={(e) => setFilters((prev) => ({ ...prev, owner: e.target.value }))}
              aria-label="Filter by owner"
              className="max-w-56 truncate rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-sm text-zinc-200 outline-none focus:border-sky-500"
            >
              <option value="">All owners</option>
              {ownerOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
              {filters.owner && !ownerOptions.some((opt) => opt.value === filters.owner) && (
                <option value={filters.owner}>{filters.owner}</option>
              )}
            </select>
            <select
              value={filters.datePreset}
              onChange={(e) => updateDatePreset(e.target.value as DateFilterPreset)}
              aria-label="Filter by date"
              className="rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-sm text-zinc-200 outline-none focus:border-sky-500"
            >
              <option value="all">All dates</option>
              <option value="today">Today</option>
              <option value="7d">Last 7 days</option>
              <option value="30d">Last 30 days</option>
              <option value="custom">Custom range…</option>
            </select>
          </div>

          {filters.datePreset === "custom" && (
            <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-400">
              <label className="flex items-center gap-1.5">
                <span>From</span>
                <input
                  type="date"
                  value={filters.dateFrom}
                  onChange={(e) => setFilters((prev) => ({ ...prev, dateFrom: e.target.value }))}
                  aria-label="From date"
                  className="rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-sm text-zinc-200 outline-none [color-scheme:dark] focus:border-sky-500"
                />
              </label>
              <label className="flex items-center gap-1.5">
                <span>To</span>
                <input
                  type="date"
                  value={filters.dateTo}
                  onChange={(e) => setFilters((prev) => ({ ...prev, dateTo: e.target.value }))}
                  aria-label="To date"
                  className="rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-sm text-zinc-200 outline-none [color-scheme:dark] focus:border-sky-500"
                />
              </label>
            </div>
          )}

          {filtersActive && (
            <div className="flex items-center justify-between text-xs text-zinc-500">
              <span>
                Showing {filteredSessions.length} of {sessions.length} session{sessions.length === 1 ? "" : "s"}
              </span>
              <button
                type="button"
                onClick={clearFilters}
                className="text-sky-400 transition hover:text-sky-300"
              >
                Clear filters
              </button>
            </div>
          )}
        </div>
      )}

      {noProjects ? (
        <div className="rounded-xl border border-dashed border-zinc-800 p-12 text-center text-zinc-500">
          No projects assigned to your account. Contact an administrator for access.
        </div>
      ) : sessions.length === 0 ? (
        <div className="rounded-xl border border-dashed border-zinc-800 p-12 text-center text-zinc-500">
          No sessions yet. Create one to start chatting with Kilo.
        </div>
      ) : filteredSessions.length === 0 ? (
        <div className="rounded-xl border border-dashed border-zinc-800 p-12 text-center text-zinc-500">
          <p>No sessions match the current filters.</p>
          <button
            type="button"
            onClick={clearFilters}
            className="mt-3 rounded-lg border border-zinc-700 px-3 py-1.5 text-xs text-zinc-300 transition hover:border-zinc-500 hover:text-zinc-100"
          >
            Clear filters
          </button>
        </div>
      ) : (
        <ul className="space-y-2">
          {filteredSessions.map((s) => {
            const status = statuses[s.id]
            const canDelete = isMember ? s.access?.canOperate === true : s.access?.canOperate !== false
            return (
              <li
                key={s.id}
                className="group flex items-center gap-4 rounded-xl border border-zinc-800 bg-zinc-900/60 p-4 transition hover:border-zinc-700"
              >
                <Link to={`/session/${s.id}`} className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate font-medium text-zinc-100">{s.title || "Untitled session"}</span>
                    {s.access?.triage ? (
                      <span className="shrink-0 rounded-full bg-sky-500/15 px-2 py-0.5 text-xs text-sky-300">
                        {s.access.createdBy ?? "triage"}
                        {isMember && s.access.canOperate ? " (you)" : ""}
                      </span>
                    ) : s.access ? (
                      <span className="shrink-0 rounded-full bg-zinc-700/50 px-2 py-0.5 text-xs text-zinc-300">
                        dev
                      </span>
                    ) : null}
                    <StatusChip status={status} />
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-500">
                    {s.agent && <span className="text-sky-400/80">{s.agent}</span>}
                    {s.model && (
                      <span>
                        {s.model.providerID}/{s.model.id}
                      </span>
                    )}
                    {typeof s.cost === "number" && s.cost > 0 && <span>${s.cost.toFixed(4)}</span>}
                    {s.tokens && (
                      <span>
                        {(s.tokens.input + s.tokens.output + s.tokens.cache.read).toLocaleString()} tok
                      </span>
                    )}
                    <span title={formatTimestamp(s.time.updated)}>{timeAgo(s.time.updated)}</span>
                  </div>
                </Link>
                {canDelete &&
                  (confirmDelete === s.id ? (
                    <div className="flex items-center gap-2 text-xs">
                      <button
                        onClick={() => {
                          void deleteSession(s.id)
                          setConfirmDelete(null)
                        }}
                        className="rounded bg-red-500/90 px-2.5 py-1.5 font-medium text-white hover:bg-red-500"
                      >
                        Delete
                      </button>
                      <button onClick={() => setConfirmDelete(null)} className="text-zinc-400 hover:text-zinc-200">
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      onClick={() => setConfirmDelete(s.id)}
                      title="Delete session"
                      className="rounded-lg p-2 text-zinc-600 opacity-0 transition hover:bg-zinc-800 hover:text-red-400 group-hover:opacity-100"
                    >
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
                      </svg>
                    </button>
                  ))}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
