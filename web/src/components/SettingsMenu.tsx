import { useEffect, useRef, useState } from "react"
import { Link } from "react-router-dom"
import {
  ensurePermission,
  loadNotifyPrefs,
  notificationPermission,
  primeAudio,
  saveNotifyPrefs,
  type NotifyPrefs,
} from "../lib/notify"
import { useStore } from "../store"

export default function SettingsMenu() {
  const showToast = useStore((s) => s.showToast)
  const [open, setOpen] = useState(false)
  const [prefs, setPrefs] = useState<NotifyPrefs>(() => loadNotifyPrefs())
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false)
    }
    document.addEventListener("mousedown", onPointerDown)
    window.addEventListener("keydown", onKey)
    return () => {
      document.removeEventListener("mousedown", onPointerDown)
      window.removeEventListener("keydown", onKey)
    }
  }, [open])

  function persist(next: NotifyPrefs) {
    setPrefs(next)
    saveNotifyPrefs(next)
  }

  async function toggleNotifications() {
    if (!prefs.enabled) {
      persist({ ...prefs, enabled: true })
      primeAudio()
      const result = await ensurePermission()
      if (result === "denied") {
        showToast("Notifications blocked — allow them in the browser site settings, then re-enable")
      } else if (result === "unsupported") {
        showToast("This browser does not support notifications; title badge only")
      }
      return
    }
    persist({ ...prefs, enabled: false })
  }

  function signOut() {
    setOpen(false)
    void useStore.getState().logout()
  }

  const perm = notificationPermission()
  const granted = perm === "granted"
  const on = prefs.enabled && granted
  const pending = prefs.enabled && !granted

  return (
    <div ref={rootRef} className="relative">
      <button
        onClick={() => setOpen(!open)}
        title="Settings"
        aria-label="Settings"
        aria-haspopup="menu"
        aria-expanded={open}
        className={`rounded-lg border p-2 transition hover:border-zinc-500 ${
          open ? "border-sky-500/50 text-sky-300" : "border-zinc-700 text-zinc-400"
        }`}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
          <circle cx="12" cy="12" r="3" />
        </svg>
      </button>

      {open && (
        <div
          role="menu"
          aria-label="Settings"
          className="absolute right-0 top-full z-50 mt-2 w-60 rounded-xl border border-zinc-700 bg-zinc-900 p-1.5 shadow-2xl"
        >
          <Link
            to="/models"
            role="menuitem"
            onClick={() => setOpen(false)}
            className="block rounded-lg px-3 py-2 text-sm text-zinc-300 transition hover:bg-zinc-800 hover:text-zinc-100"
          >
            Models
          </Link>
          <button
            role="menuitem"
            aria-pressed={prefs.enabled}
            onClick={() => void toggleNotifications()}
            className="flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left text-sm text-zinc-300 transition hover:bg-zinc-800 hover:text-zinc-100"
          >
            <span className="min-w-0">
              <span className="block">Notifications</span>
              {pending && (
                <span className="block text-xs text-amber-400">
                  {perm === "unsupported" ? "Not supported by this browser" : "Browser permission blocked"}
                </span>
              )}
            </span>
            <span
              className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition ${
                on ? "bg-sky-500" : pending ? "bg-amber-500" : "bg-zinc-700"
              }`}
            >
              <span
                className={`size-3 rounded-full bg-zinc-100 transition ${
                  prefs.enabled ? "translate-x-3.5" : "translate-x-0.5"
                }`}
              />
            </span>
          </button>
          <div className="my-1 border-t border-zinc-800" />
          <button
            role="menuitem"
            onClick={signOut}
            className="flex w-full items-center rounded-lg px-3 py-2 text-left text-sm text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-200"
          >
            Sign out
          </button>
        </div>
      )}
    </div>
  )
}
