import { useEffect, useMemo, useState } from "react"
import { Link } from "react-router-dom"
import {
  filterProjects,
  formatTimestamp,
  normalizeDir,
  projectLabel,
  sessionsPath,
  timeAgo,
} from "../lib/project"
import { useStore } from "../store"

export default function Projects() {
  const auth = useStore((s) => s.auth)
  const booted = useStore((s) => s.booted)
  const projects = useStore((s) => s.projects)
  const projectSessionCounts = useStore((s) => s.projectSessionCounts)
  const refreshProjects = useStore((s) => s.refreshProjects)
  const [query, setQuery] = useState("")

  useEffect(() => {
    if (booted) void refreshProjects()
  }, [booted, refreshProjects])

  const isMember = auth?.role === "member"
  const noProjects = isMember && projects.length === 0
  const filtered = useMemo(() => filterProjects(projects, query), [projects, query])
  const hasFilter = query.trim().length > 0

  const subtitle = noProjects
    ? "No projects assigned"
    : hasFilter
      ? `Showing ${filtered.length} of ${projects.length} project${projects.length === 1 ? "" : "s"}`
      : `${projects.length} project${projects.length === 1 ? "" : "s"}`

  return (
    <div className="mx-auto max-w-4xl px-4 py-8">
      <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold">Projects</h1>
          <p className="text-sm text-zinc-500">{subtitle}</p>
        </div>
        {!noProjects && (
          <div className="flex items-center gap-2">
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter projects…"
              aria-label="Filter projects"
              className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-sm text-zinc-200 outline-none placeholder:text-zinc-600 focus:border-sky-500 sm:w-64"
            />
          </div>
        )}
      </div>

      {noProjects ? (
        <div className="rounded-xl border border-dashed border-zinc-800 p-12 text-center text-zinc-500">
          No projects assigned to your account. Contact an administrator for access.
        </div>
      ) : projects.length === 0 ? (
        <div className="rounded-xl border border-dashed border-zinc-800 p-12 text-center text-zinc-500">
          No projects yet.
        </div>
      ) : filtered.length === 0 ? (
        <div className="rounded-xl border border-dashed border-zinc-800 p-12 text-center text-zinc-500">
          <p>No projects match &ldquo;{query.trim()}&rdquo;.</p>
          <button
            type="button"
            onClick={() => setQuery("")}
            className="mt-3 rounded-lg border border-zinc-700 px-3 py-1.5 text-xs text-zinc-300 transition hover:border-zinc-500 hover:text-zinc-100"
          >
            Clear filter
          </button>
        </div>
      ) : (
        <ul className="space-y-2">
          {filtered.map((p) => {
            const label = projectLabel(p)
            const count = projectSessionCounts[normalizeDir(p.worktree)]
            const updatedAt = p.time?.updated ?? 0
            return (
              <li key={`${p.id}:${p.worktree}`}>
                <Link
                  to={sessionsPath(p.worktree)}
                  data-project-worktree={p.worktree}
                  className="group flex items-center gap-4 rounded-xl border border-zinc-800 bg-zinc-900/60 p-4 transition hover:border-zinc-700 hover:bg-zinc-900"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-medium text-zinc-100">{label}</span>
                      {typeof count === "number" && (
                        <span className="shrink-0 rounded-full bg-zinc-800 px-2 py-0.5 text-xs text-zinc-400">
                          {count} {count === 1 ? "session" : "sessions"}
                        </span>
                      )}
                      {p.vcs === "git" && (
                        <span className="shrink-0 rounded-full bg-zinc-800/80 px-2 py-0.5 text-xs text-zinc-500">
                          git
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-500">
                      <span className="truncate">{p.worktree}</span>
                      {updatedAt > 0 && (
                        <span className="shrink-0" title={formatTimestamp(updatedAt)}>
                          {timeAgo(updatedAt)}
                        </span>
                      )}
                    </div>
                  </div>
                  <svg
                    width="16"
                    height="16"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    className="shrink-0 text-zinc-600 transition group-hover:translate-x-0.5 group-hover:text-zinc-300"
                  >
                    <path d="m9 18 6-6-6-6" />
                  </svg>
                </Link>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
