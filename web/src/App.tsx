import { useEffect, useState } from "react"
import { Navigate, Route, Routes, useLocation } from "react-router-dom"
import JevAutoApprove from "./components/JevAutoApprove"
import PermissionInbox from "./components/PermissionInbox"
import SettingsMenu from "./components/SettingsMenu"
import Dashboard from "./pages/Dashboard"
import Login from "./pages/Login"
import Models from "./pages/Models"
import Session from "./pages/Session"
import { updateTitleBadge } from "./lib/notify"
import { useStore } from "./store"

export default function App() {
  const location = useLocation()
  const [authChecked, setAuthChecked] = useState(false)
  const [authenticated, setAuthenticated] = useState(false)
  const toast = useStore((s) => s.toast)
  const banner = useStore((s) => s.banner)
  const health = useStore((s) => s.health)
  const sseConnected = useStore((s) => s.sseConnected)
  const init = useStore((s) => s.init)
  const refreshHealth = useStore((s) => s.refreshHealth)
  const permissions = useStore((s) => s.permissions)
  const questions = useStore((s) => s.questions)
  const unreadCompleted = useStore((s) => s.unreadCompleted)
  const directory = useStore((s) => s.directory)
  const setPermissionInboxOpen = useStore((s) => s.setPermissionInboxOpen)

  useEffect(() => {
    void (async () => {
      try {
        const { authenticated } = await (await fetch("/api/auth/session")).json()
        setAuthenticated(Boolean(authenticated))
      } catch {
        setAuthenticated(false)
      }
      setAuthChecked(true)
    })()
  }, [])

  useEffect(() => {
    if (authenticated) void init()
  }, [authenticated, init])

  // Open the permission inbox when arriving via a notification link (?inbox=1).
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    if (params.get("inbox") === "1") {
      setPermissionInboxOpen(true)
      params.delete("inbox")
      const qs = params.toString()
      window.history.replaceState(null, "", window.location.pathname + (qs ? `?${qs}` : "") + window.location.hash)
    }
  }, [setPermissionInboxOpen])

  // Poll health while the banner is up, kilo is not ready, or the event
  // stream is down (the last known health may be stale-ready) — including
  // when health is null (backend fully unreachable) so recovery is automatic
  // (P1-6).
  useEffect(() => {
    if (!health || !health.kilo.ready || banner || !sseConnected) {
      const t = setInterval(() => void refreshHealth(), 5_000)
      return () => clearInterval(t)
    }
  }, [health, banner, sseConnected, refreshHealth])

  // Title badge: pending permissions + questions + unviewed completed sessions.
  useEffect(() => {
    updateTitleBadge(permissions.length + questions.length + unreadCompleted.length)
  }, [permissions.length, questions.length, unreadCompleted.length])

  if (location.pathname === "/login") {
    if (authenticated) return <Navigate to="/" replace />
    return <Login onLoggedIn={() => setAuthenticated(true)} />
  }
  if (!authChecked) return null
  if (!authenticated) return <Navigate to="/login" replace />

  return (
    <div className="flex h-full flex-col">
      <header
        data-sse-state={sseConnected ? "connected" : "disconnected"}
        className="flex items-center justify-end gap-2 border-b border-zinc-800 bg-zinc-900/80 px-4 py-2.5 backdrop-blur"
      >
        {!sseConnected && directory !== null && (
          <span className="rounded bg-amber-500/15 px-2 py-1 text-xs text-amber-400">
            events disconnected
          </span>
        )}
        <PermissionInbox />
        <JevAutoApprove />
        <SettingsMenu />
      </header>

      {banner && (
        <div className="border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-sm text-amber-300">
          {banner}
        </div>
      )}

      <main className="min-h-0 flex-1 overflow-y-auto">
        <Routes>
          <Route path="/" element={<Dashboard />} />
          <Route path="/session/:sessionID" element={<Session />} />
          <Route path="/models" element={<Models />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </main>

      {toast && (
        <div className="pointer-events-none fixed bottom-4 left-1/2 z-50 -translate-x-1/2 rounded-lg border border-zinc-700 bg-zinc-900 px-4 py-2 text-sm text-zinc-200 shadow-xl">
          {toast}
        </div>
      )}
      <span className="sr-only" aria-live="polite">
        {permissions.length + questions.length} pending approvals
      </span>
    </div>
  )
}
