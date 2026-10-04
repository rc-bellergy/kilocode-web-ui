import { useStore } from "../store"

export default function JevAutoApprove() {
  const jevAutoApprove = useStore((s) => s.jevAutoApprove)
  const jevAutoLevel = useStore((s) => s.jevAutoLevel)
  const jevAvailable = useStore((s) => s.jevAvailable)
  const jevUnavailableReason = useStore((s) => s.jevUnavailableReason)
  const setJevAutoApprove = useStore((s) => s.setJevAutoApprove)
  const setJevAutoLevel = useStore((s) => s.setJevAutoLevel)

  const value = !jevAutoApprove ? "off" : jevAutoLevel

  function onChange(next: string) {
    if (next === "off") {
      setJevAutoApprove(false)
      return
    }
    const level = next as "low+medium" | "low"
    setJevAutoLevel(level)
    if (!jevAutoApprove) setJevAutoApprove(true)
  }

  return (
    <label
      title={
        jevAvailable === false
          ? (jevUnavailableReason ?? "Jev unavailable")
          : "Auto-approve commands Jev classifies as low-risk"
      }
      className={`flex items-center gap-1.5 ${jevAvailable === false ? "opacity-40" : ""}`}
    >
      <span className="hidden text-xs text-zinc-500 sm:inline">Auto-approve</span>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={jevAvailable === false}
        aria-label="Auto-approve level"
        className="rounded-lg border border-zinc-700 bg-zinc-900 px-1.5 py-1.5 text-xs text-zinc-300 outline-none transition hover:border-zinc-500 disabled:cursor-not-allowed"
      >
        <option value="off">Off</option>
        <option value="low">Low only</option>
        <option value="low+medium">Low + Medium</option>
      </select>
    </label>
  )
}
