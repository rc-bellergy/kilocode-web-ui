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
import type { JevAnalysisSettingsPatch } from "../lib/types"

export default function SettingsMenu() {
  const auth = useStore((s) => s.auth)
  const isMember = auth?.role === "member"
  const isCfAccess = auth?.authMethod === "cf-access"
  const showToast = useStore((s) => s.showToast)
  const analysisSettings = useStore((s) => s.jevAnalysisSettings)
  const setJevAnalysisEnabled = useStore((s) => s.setJevAnalysisEnabled)
  const saveJevAnalysisSettings = useStore((s) => s.saveJevAnalysisSettings)
  const [open, setOpen] = useState(false)
  const [prefs, setPrefs] = useState<NotifyPrefs>(() => loadNotifyPrefs())
  const rootRef = useRef<HTMLDivElement>(null)

  // Analysis config form: local state, initialized when the menu opens (or
  // the settings finish loading while it is open); committed only on Save.
  const [gateway, setGateway] = useState("")
  const [model, setModel] = useState("")
  const [apiKey, setApiKey] = useState("")
  const [savingConfig, setSavingConfig] = useState(false)
  const settingsLoaded = analysisSettings !== null

  useEffect(() => {
    if (!open || !settingsLoaded || isMember) return
    const s = useStore.getState().jevAnalysisSettings
    setGateway(s?.gateway ?? "")
    setModel(s?.model ?? "")
    setApiKey("")
  }, [open, settingsLoaded, isMember])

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

  const analysisOn = analysisSettings?.enabled === true

  async function saveAnalysisConfig() {
    if (!analysisSettings || savingConfig) return
    const patch: JevAnalysisSettingsPatch = { gateway: gateway.trim(), model: model.trim() }
    if (apiKey.trim()) patch.apiKey = apiKey.trim()
    setSavingConfig(true)
    const ok = await saveJevAnalysisSettings(patch)
    setSavingConfig(false)
    if (ok) setApiKey("")
  }

  async function clearAnalysisKey() {
    if (savingConfig) return
    setSavingConfig(true)
    const ok = await saveJevAnalysisSettings({ clearApiKey: true })
    setSavingConfig(false)
    if (ok) setApiKey("")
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
          className="absolute right-0 top-full z-50 mt-2 w-72 rounded-xl border border-zinc-700 bg-zinc-900 p-1.5 shadow-2xl"
        >
          {!isMember && (
            <Link
              to="/models"
              role="menuitem"
              onClick={() => setOpen(false)}
              className="block rounded-lg px-3 py-2 text-sm text-zinc-300 transition hover:bg-zinc-800 hover:text-zinc-100"
            >
              Models
            </Link>
          )}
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
          {!isMember && (
            <>
              <div className="px-3 py-1.5">
                <button
                  role="menuitem"
                  aria-pressed={analysisOn}
                  disabled={!analysisSettings}
                  onClick={() => void setJevAnalysisEnabled(!analysisOn)}
                  className="flex w-full items-center justify-between gap-3 rounded-lg px-0 py-1 text-left text-sm text-zinc-300 transition hover:text-zinc-100 disabled:cursor-default"
                >
                  <span className="min-w-0">
                    <span className="block">Command analysis</span>
                    <span className="block text-xs text-zinc-500">
                      {analysisSettings ? "Model second opinion for held commands" : "Loading…"}
                    </span>
                  </span>
                  <span
                    className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition ${
                      analysisOn ? "bg-sky-500" : "bg-zinc-700"
                    }`}
                  >
                    <span
                      className={`size-3 rounded-full bg-zinc-100 transition ${
                        analysisOn ? "translate-x-3.5" : "translate-x-0.5"
                      }`}
                    />
                  </span>
                </button>
                {analysisSettings && (
                  <div className="mt-2 space-y-2">
                    <label className="block">
                      <span className="mb-1 block text-xs text-zinc-400">API gateway</span>
                      <input
                        type="text"
                        value={gateway}
                        onChange={(e) => setGateway(e.target.value)}
                        placeholder="http://host.docker.internal:11434"
                        maxLength={500}
                        aria-label="Analysis API gateway"
                        className="w-full rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-sky-500"
                      />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-xs text-zinc-400">Model</span>
                      <input
                        type="text"
                        value={model}
                        onChange={(e) => setModel(e.target.value)}
                        placeholder="qwen3.8:27b-mlx"
                        maxLength={200}
                        aria-label="Analysis model"
                        className="w-full rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-sky-500"
                      />
                    </label>
                    <div>
                      <span className="mb-1 block text-xs text-zinc-400">API key</span>
                      <div className="flex items-center gap-1.5">
                        <input
                          type="password"
                          value={apiKey}
                          onChange={(e) => setApiKey(e.target.value)}
                          placeholder={analysisSettings.apiKeySet ? `Saved ••••${analysisSettings.apiKeyHint}` : "Optional"}
                          maxLength={1000}
                          aria-label="Analysis API key"
                          autoComplete="off"
                          className="min-w-0 flex-1 rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-sky-500"
                        />
                        {analysisSettings.apiKeySet && (
                          <button
                            onClick={() => void clearAnalysisKey()}
                            disabled={savingConfig}
                            className="shrink-0 rounded-md border border-zinc-700 px-2 py-1 text-xs text-zinc-400 transition hover:border-zinc-500 hover:text-zinc-200 disabled:opacity-50"
                          >
                            Clear
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="flex justify-end">
                      <button
                        onClick={() => void saveAnalysisConfig()}
                        disabled={savingConfig}
                        className="rounded-md border border-sky-500/50 bg-sky-500/10 px-3 py-1 text-xs text-sky-300 transition hover:bg-sky-500/20 disabled:opacity-50"
                      >
                        {savingConfig ? "Saving…" : "Save"}
                      </button>
                    </div>
                  </div>
                )}
              </div>
              <div className="my-1 border-t border-zinc-800" />
            </>
          )}
          {isCfAccess && (
            <>
              <div className="px-3 py-2 text-xs text-zinc-400">
                <p className="font-medium text-zinc-200">Signed in via Cloudflare Access</p>
                <p className="mt-0.5 truncate">{auth?.email ?? "unknown"}</p>
                <p className="mt-0.5 text-zinc-500">{isMember ? "Read-only Triage" : "Admin"}</p>
              </div>
              <div className="my-1 border-t border-zinc-800" />
            </>
          )}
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
