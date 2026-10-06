import { useStore } from "../store"
import type { JevAnalysis, JevVerdict } from "../lib/types"

function jevBadgeNode(
  verdict: JevVerdict | "unavailable" | undefined,
  autoApprove: boolean,
  level: "low+medium" | "low",
) {
  if (verdict === undefined) {
    return <span className="mt-2 inline-block rounded bg-zinc-800 px-2 py-0.5 text-xs text-zinc-400">Jev assessing…</span>
  }
  if (verdict === "unavailable") {
    return (
      <span className="mt-2 inline-block rounded bg-zinc-800 px-2 py-0.5 text-xs text-zinc-400">
        Jev unavailable — manual approval needed
      </span>
    )
  }
  if (verdict.source === "blocklist") {
    return (
      <span className="mt-2 inline-block rounded bg-red-500/15 px-2 py-0.5 text-xs text-red-300">
        Blocked by safety list ({verdict.blockedBy}) — needs your approval
      </span>
    )
  }
  const auto = autoApprove && (verdict.risk === "low" || (level === "low+medium" && verdict.risk === "medium"))
  if (verdict.risk === "high" || !auto) {
    if (verdict.risk === "high") {
      return (
        <span className="mt-2 inline-block rounded bg-red-500/15 px-2 py-0.5 text-xs font-semibold text-red-300">
          AI categorised this request &ldquo;HIGH&rdquo; risk! Needs your approval
        </span>
      )
    }
    return (
      <span className="mt-2 inline-block rounded bg-amber-500/15 px-2 py-0.5 text-xs text-amber-300">
        Jev: {verdict.risk} risk — needs your approval
      </span>
    )
  }
  return (
    <span className="mt-2 inline-block rounded bg-emerald-500/15 px-2 py-0.5 text-xs text-emerald-300">
      Jev: {verdict.risk} risk — auto-approved
    </span>
  )
}

function jevAnalysisRiskChip(risk: "high" | "medium" | "low") {
  const cls =
    risk === "high"
      ? "bg-red-500/15 text-red-300"
      : risk === "medium"
        ? "bg-amber-500/15 text-amber-300"
        : "bg-emerald-500/15 text-emerald-300"
  const label = risk === "high" ? "高" : risk === "medium" ? "中" : "低"
  return <span className={`shrink-0 rounded px-1.5 py-0.5 text-xs font-semibold ${cls}`}>{label}</span>
}

/** Model second opinion under the Jev badge (undefined = not requested). */
function jevAnalysisNode(analysis: JevAnalysis | "analyzing" | "unavailable" | undefined) {
  if (analysis === undefined) return null
  if (analysis === "analyzing") {
    return <div className="mt-1.5 text-xs text-zinc-500">Analyzing with model…</div>
  }
  if (analysis === "unavailable") {
    return <div className="mt-1.5 text-xs text-zinc-500">Model analysis unavailable</div>
  }
  return (
    <div className="mt-1.5 rounded-lg bg-zinc-800/60 px-2 py-1.5">
      <div className="flex items-start gap-2">
        <p className="flex-1 text-xs leading-relaxed text-zinc-300">{analysis.explanation}</p>
        {analysis.risk && jevAnalysisRiskChip(analysis.risk)}
      </div>
      {analysis.model && <div className="mt-1 text-[10px] text-zinc-500">via {analysis.model}</div>}
    </div>
  )
}

/**
 * Jev verdict badge + model analysis block for a command permission
 * card; renders null while auto-approve is off or the classifier is marked
 * unavailable with no verdict yet. Shared by the permission inbox drawer and
 * the inline approval cards in the session view.
 */
export default function JevAssessment({ requestID }: { requestID: string }) {
  const autoApprove = useStore((s) => s.jevAutoApprove)
  const level = useStore((s) => s.jevAutoLevel)
  const available = useStore((s) => s.jevAvailable)
  const verdicts = useStore((s) => s.jevVerdicts)
  const analyses = useStore((s) => s.jevAnalyses)
  const analysisSettings = useStore((s) => s.jevAnalysisSettings)
  if (!autoApprove) return null
  if (verdicts[requestID] === undefined && available === false) return null
  // The analysis block follows the server-side switch immediately — including
  // results that land after the user disabled it (they are still stored and
  // pruned with the permission; only the UI hides). The Jev badge above is
  // classification, which the switch deliberately does not touch.
  const analysisEnabled = analysisSettings?.enabled === true
  return (
    <div>
      {jevBadgeNode(verdicts[requestID], autoApprove, level)}
      {analysisEnabled && jevAnalysisNode(analyses[requestID])}
    </div>
  )
}
