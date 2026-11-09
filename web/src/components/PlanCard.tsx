import type { Part, ToolState } from "../lib/types"
import { useStore } from "../store"

function DocIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <path d="M14 2v6h6" />
      <path d="M16 13H8" />
      <path d="M16 17H8" />
      <path d="M10 9H8" />
    </svg>
  )
}

function baseName(path: string): string {
  return path.split(/[\\/]/).pop() || path
}

function RawJson({ value }: { value: unknown }) {
  let text: string
  if (typeof value === "string") text = value
  else {
    try {
      text = JSON.stringify(value, null, 2)
    } catch {
      text = String(value)
    }
  }
  return (
    <pre className="mt-1 max-h-80 overflow-auto rounded-lg border border-zinc-800 bg-zinc-950 p-3 text-xs leading-relaxed text-zinc-300">
      {text}
    </pre>
  )
}

/**
 * The agent's `open_plan` / `plan_exit` tool call: a compact plan card whose
 * View button opens the plan markdown in the in-page viewer overlay. The
 * resolved path prefers the completed state's `metadata.plan` (the real tool
 * resolves to an absolute path server-side); `input.path` is the fallback and
 * is prefixed with the session directory when relative.
 */
export default function PlanCard({ part }: { part: Extract<Part, { type: "tool" }> }) {
  const state: ToolState = part.state
  const sessionDirectory = useStore((s) => s.sessions.find((x) => x.id === part.sessionID)?.directory)
  const openPlanViewer = useStore((s) => s.openPlanViewer)

  let path: string | null = null
  if (state.status === "completed") {
    const meta = typeof state.metadata?.plan === "string" ? state.metadata.plan : null
    const inputPath = typeof state.input.path === "string" ? state.input.path : null
    const raw = meta ?? inputPath
    if (raw) {
      path = raw.startsWith("/") || /^[A-Za-z]:[\\/]/.test(raw)
        ? raw
        : sessionDirectory
          ? `${sessionDirectory.replace(/\/+$/, "")}/${raw}`
          : null
    }
  }

  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-3" data-testid="plan-card">
      {state.status === "pending" || state.status === "running" ? (
        <div className="flex items-center gap-2">
          {state.status === "running" ? (
            <span className="size-3.5 shrink-0 animate-spin rounded-full border-2 border-sky-400 border-t-transparent" />
          ) : (
            <span className="shrink-0 text-zinc-600">
              <DocIcon />
            </span>
          )}
          <span className="text-sm font-medium text-zinc-200">Plan</span>
          <span className="text-zinc-600">·</span>
          <span className="text-sm text-zinc-500">opening plan…</span>
        </div>
      ) : state.status === "error" ? (
        <>
          <div className="flex items-center gap-2">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="shrink-0 text-red-400">
              <circle cx="12" cy="12" r="10" />
              <path d="m15 9-6 6M9 9l6 6" />
            </svg>
            <span className="text-sm font-medium text-red-300">Plan</span>
          </div>
          <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap rounded-lg bg-red-950/40 p-2 text-xs text-red-300">
            {state.error}
          </pre>
        </>
      ) : path ? (
        <>
          <div className="flex items-center gap-2">
            <span className="shrink-0 text-zinc-400">
              <DocIcon />
            </span>
            <span className="text-sm font-medium text-zinc-200">Plan</span>
            <span className="text-zinc-600">·</span>
            <span className="truncate text-sm text-zinc-500" title={path}>
              {baseName(path)}
            </span>
            <button
              onClick={() => openPlanViewer(path!)}
              className="ml-auto shrink-0 rounded-lg border border-sky-500/40 px-2.5 py-1 text-xs font-medium text-sky-300 transition hover:bg-sky-500/10"
            >
              View plan
            </button>
          </div>
          <div className="mt-1 truncate text-xs text-zinc-500" title={path}>
            {path}
          </div>
        </>
      ) : (
        <>
          <div className="flex items-center gap-2">
            <span className="shrink-0 text-zinc-400">
              <DocIcon />
            </span>
            <span className="text-sm font-medium text-zinc-200">Plan</span>
          </div>
          <RawJson value={state.input} />
          {state.output && <RawJson value={state.output} />}
        </>
      )}
    </div>
  )
}
