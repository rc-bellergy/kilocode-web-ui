import { projectLabel } from "../lib/project"
import { useStore } from "../store"

interface ProjectSelectProps {
  onSelect?: (dir: string) => void
}

export default function ProjectSelect({ onSelect }: ProjectSelectProps) {
  const auth = useStore((s) => s.auth)
  const projects = useStore((s) => s.projects)
  const directory = useStore((s) => s.directory)
  const setDirectory = useStore((s) => s.setDirectory)

  if (auth?.role === "member" && projects.length === 1) {
    const project = projects[0]
    return (
      <span
        data-testid="project-badge"
        title={project.worktree}
        className="inline-flex max-w-64 items-center truncate rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-sm text-zinc-200"
      >
        {projectLabel(project)}
      </span>
    )
  }

  if (projects.length <= 1 && !directory) return null

  return (
    <select
      value={directory ?? ""}
      onChange={(e) => {
        const next = e.target.value
        if (onSelect) onSelect(next)
        else setDirectory(next)
      }}
      title="Active project"
      className="max-w-64 truncate rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-sm text-zinc-200 outline-none focus:border-sky-500"
    >
      {projects.length === 0 && <option value="">{directory ?? "no project"}</option>}
      {projects.map((p) => (
        <option key={`${p.id}:${p.worktree}`} value={p.worktree} title={p.worktree}>
          {projectLabel(p)}
        </option>
      ))}
    </select>
  )
}
