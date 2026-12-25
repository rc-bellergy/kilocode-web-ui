import { useEffect, useState } from "react"
import { createPortal } from "react-dom"
import { api } from "../lib/api"
import type { FileContent } from "../lib/types"
import { useStore } from "../store"
import Markdown from "./Markdown"

/**
 * Full-viewport plan viewer overlay: fetches the plan file through the
 * auth-gated kilo file route and renders it as sanitized markdown. Esc and
 * the ✕ button close it; the transcript stays mounted underneath.
 */
export default function PlanViewer({ path, onClose }: { path: string; onClose: () => void }) {
  const directory = useStore((s) => s.directory)
  const openSessionDirectory = useStore((s) =>
    s.openSessionID ? s.sessions.find((x) => x.id === s.openSessionID)?.directory : undefined,
  )
  const targetDirectory = openSessionDirectory ?? directory
  const [content, setContent] = useState<FileContent | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    setContent(null)
    setError(null)
    api.get.fileContent(targetDirectory, path).then(
      (file) => {
        if (alive) setContent(file)
      },
      (err) => {
        if (alive) setError(err instanceof Error ? err.message : String(err))
      },
    )
    return () => {
      alive = false
    }
  }, [targetDirectory, path])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [onClose])

  const name = path.split(/[\\/]/).pop() || path

  return createPortal(
    <div className="fixed inset-0 z-40 flex flex-col bg-zinc-950/95 backdrop-blur" data-testid="plan-viewer">
      <header className="flex items-center gap-3 border-b border-zinc-800 px-4 py-3">
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-semibold">{name}</h2>
          <p className="truncate text-xs text-zinc-500" title={path}>
            {path}
          </p>
        </div>
        <button
          onClick={onClose}
          title="Close"
          aria-label="Close plan viewer"
          className="rounded-lg p-1.5 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M18 6 6 18M6 6l12 12" />
          </svg>
        </button>
      </header>
      <div className="flex-1 overflow-y-auto p-6">
        <div className="mx-auto max-w-3xl">
          {error ? (
            <div className="rounded-lg border border-red-500/30 bg-red-950/40 px-4 py-3 text-sm text-red-300">
              Could not load plan: {error}
            </div>
          ) : !content ? (
            <p className="pt-16 text-center text-sm text-zinc-500">Loading plan…</p>
          ) : content.type === "binary" ? (
            <p className="pt-16 text-center text-sm text-zinc-500">Binary file — not renderable</p>
          ) : (
            <Markdown text={content.content} />
          )}
        </div>
      </div>
    </div>,
    document.body,
  )
}
