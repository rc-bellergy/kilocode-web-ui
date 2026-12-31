import { useEffect, useState } from "react"
import { Navigate, Route, Routes, useLocation } from "react-router-dom"
import JevAutoApprove from "./components/JevAutoApprove"
import PermissionInbox from "./components/PermissionInbox"
import SettingsMenu from "./components/SettingsMenu"
import Login from "./pages/Login"
import Models from "./pages/Models"
import Projects from "./pages/Projects"
import Session from "./pages/Session"
import Sessions from "./pages/Sessions"
import { updateTitleBadge } from "./lib/notify"
import type { AuthSessionResponse } from "./lib/types"
import { useStore } from "./store"

export default function App() {
  const location = useLocation()
  const [authChecked, setAuthChecked] = useState(false)
  const [authenticated, setAuthenticated] = useState(false)
  const [forbiddenEmail, setForbiddenEmail] = useState<string | null>(null)
  const [cfAccessRequired, setCfAccessRequired] = useState(false)
  const auth = useStore((s) => s.auth)
  const setAuth = useStore((s) => s.setAuth)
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
        const res = await fetch("/api/auth/session", { credentials: "same-origin" })
        const body = (await res.json()) as AuthSessionResponse
        if (body.forbiddenEmail) {
          setAuth(null)
          setAuthenticated(false)
          setForbiddenEmail(body.forbiddenEmail)
          setCfAccessRequired(false)
        } else if (body.cfAccessRequired) {
          setAuth(null)
          setAuthenticated(false)
          setForbiddenEmail(null)
          setCfAccessRequired(true)
        } else if (body.authenticated) {
          setAuth({
            authMethod: body.authMethod === "cf-access" ? "cf-access" : "password",
            email: body.email ?? null,
            role: body.role === "member" ? "member" : "admin",
            agents: body.agents ?? "*",
          })
          setForbiddenEmail(null)
          setCfAccessRequired(false)
          setAuthenticated(true)
        } else {
          setAuth(null)
          setAuthenticated(false)
          setForbiddenEmail(null)
          setCfAccessRequired(false)
        }
      } catch {
        setAuth(null)
        setAuthenticated(false)
        setForbiddenEmail(null)
        setCfAccessRequired(false)
      }
      setAuthChecked(true)
    })()
  }, [setAuth])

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

  if (!authChecked) return null
  if (forbiddenEmail) {
    return (
      <div className="grid h-full place-items-center px-4">
        <div className="w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-900 p-8 shadow-2xl">
          <div className="mb-4 flex items-center gap-3">
            <span className="grid size-10 place-items-center rounded-xl bg-gradient-to-br from-sky-400 to-indigo-500 text-lg font-bold text-zinc-950">
              K
            </span>
            <div>
              <h1 className="text-lg font-semibold">Kilo Code Web UI</h1>
              <p className="text-sm text-amber-400">Access denied</p>
            </div>
          </div>
          <p className="text-sm text-zinc-300">
            Account {forbiddenEmail} is not authorized—ask an administrator to add your email
          </p>
          <div className="mt-6">
            <a
              href="/cdn-cgi/access/logout"
              className="inline-flex items-center justify-center rounded-lg border border-zinc-700 bg-zinc-800 px-4 py-2 text-sm font-medium text-zinc-200 transition hover:border-zinc-500 hover:bg-zinc-700 hover:text-white"
            >
              Sign out
            </a>
          </div>
        </div>
      </div>
    )
  }
  if (cfAccessRequired) {
    return (
      <div className="grid h-full place-items-center px-4">
        <div className="w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-900 p-8 shadow-2xl">
          <div className="mb-4 flex items-center gap-3">
            <span className="grid size-10 place-items-center rounded-xl bg-gradient-to-br from-sky-400 to-indigo-500 text-lg font-bold text-zinc-950">
              K
            </span>
            <div>
              <h1 className="text-lg font-semibold">Kilo Code Web UI</h1>
              <p className="text-sm text-amber-400">Authentication required</p>
            </div>
          </div>
          <p className="text-sm text-zinc-300">Cloudflare Access authentication required</p>
          <div className="mt-6">
            <a
              href="/cdn-cgi/access/logout"
              className="inline-flex items-center justify-center rounded-lg border border-zinc-700 bg-zinc-800 px-4 py-2 text-sm font-medium text-zinc-200 transition hover:border-zinc-500 hover:bg-zinc-700 hover:text-white"
            >
              Sign out
            </a>
          </div>
        </div>
      </div>
    )
  }
  if (location.pathname === "/login") {
    if (authenticated) return <Navigate to="/" replace />
    return (
      <Login
        onLoggedIn={() => {
          setAuth({ authMethod: "password", email: null, role: "admin", agents: "*" })
          setAuthenticated(true)
        }}
      />
    )
  }
  if (!authenticated) return <Navigate to="/login" replace />

  const isMember = auth?.role === "member"

  return (
    <div className="flex h-full flex-col">
      <header
        data-sse-state={sseConnected ? "connected" : "disconnected"}
        className="flex items-center justify-end gap-2 border-b border-zinc-800 bg-zinc-900/80 px-4 py-2.5 backdrop-blur"
      >
        {isMember && (
          <span
            data-testid="member-pill"
            className="mr-auto rounded-full border border-sky-500/30 bg-sky-500/10 px-3 py-1 text-xs font-medium text-sky-300"
          >
            {auth.email ?? "member"} · Read-only Triage
          </span>
        )}
        {!sseConnected && directory !== null && (
          <span className="rounded bg-amber-500/15 px-2 py-1 text-xs text-amber-400">
            events disconnected
          </span>
        )}
        {!isMember && (
          <>
            <PermissionInbox />
            <JevAutoApprove />
          </>
        )}
        <SettingsMenu />
      </header>

      {banner && (
        <div className="border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-sm text-amber-300">
          {banner}
        </div>
      )}

      <main className="min-h-0 flex-1 overflow-y-auto">
        <Routes>
          <Route path="/" element={<Projects />} />
          <Route path="/sessions" element={<Sessions />} />
          <Route path="/session/:sessionID" element={<Session />} />
          <Route path="/models" element={isMember ? <Navigate to="/" replace /> : <Models />} />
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
