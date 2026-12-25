import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, "../..")
const AGENT_PATH = path.join(REPO_ROOT, "agents/triage.md")
const INSTALLER_PATH = path.join(REPO_ROOT, "scripts/install-triage-agent.sh")

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  }
})

function splitFrontmatter(markdown: string): { frontmatter: string; body: string } {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/)
  if (!match) {
    throw new Error("agents/triage.md is missing valid YAML frontmatter delimited by ---")
  }
  return { frontmatter: match[1], body: match[2] }
}

describe("agents/triage.md", () => {
  it("defines primary mode and singular permission map with read-only rules", () => {
    const content = fs.readFileSync(AGENT_PATH, "utf8")
    const { frontmatter } = splitFrontmatter(content)

    expect(frontmatter).toMatch(/^description:\s*\S+/m)
    expect(frontmatter).toMatch(/^mode:\s*primary\s*$/m)
    expect(frontmatter).toMatch(/^permission:\s*$/m)
    expect(frontmatter).not.toMatch(/^permissions:\s*$/m)

    // Write/edit/plan/memory-save tools hard-denied
    for (const deniedTool of [
      "edit",
      "write",
      "notebook_edit",
      "notebook_execute",
      "plan_enter",
      "plan_exit",
      "todowrite",
      "repo_clone",
      "agent_manager",
      "board_post",
      "kilo_memory_save",
    ]) {
      expect(frontmatter).toMatch(new RegExp(`^  ${deniedTool}:\\s*deny\\s*$`, "m"))
    }

    // Subagent spawning restricted to explore only
    expect(frontmatter).toMatch(/^  task:\s*\n    "\*":\s*deny\s*\n    explore:\s*allow\s*$/m)

    // Read overrides *.env and *.env.* to allow so config inspection never stalls
    expect(frontmatter).toMatch(
      /^  read:\s*\n    "\*":\s*allow\s*\n    "\*\.env":\s*allow\s*\n    "\*\.env\.\*":\s*allow\s*$/m,
    )

    // Non-mutating tools allowed, bash gated via ask as final bash rule
    for (const allowedTool of ["glob", "grep", "lsp", "skill", "question"]) {
      expect(frontmatter).toMatch(new RegExp(`^  ${allowedTool}:\\s*allow\\s*$`, "m"))
    }
    expect(frontmatter).toMatch(/^  bash:\s*ask\s*$/m)
    // Ensure bash: ask is not followed by any other bash rule
    const bashIndex = frontmatter.indexOf("  bash: ask")
    expect(bashIndex).toBeGreaterThan(-1)
    expect(frontmatter.slice(bashIndex + "  bash: ask".length)).not.toMatch(/\bbash\b/)
  })

  it("includes 5-step investigation workflow, mutation prohibitions, and 3-section Traditional Chinese format", () => {
    const content = fs.readFileSync(AGENT_PATH, "utf8")
    const { body } = splitFrontmatter(content)

    // 5-step investigation flow markers
    expect(body).toContain("AGENTS.md")
    expect(body).toContain("CLAUDE.md")
    expect(body).toContain("README.md")
    expect(body).toContain("question")
    expect(body).toMatch(/1\./)
    expect(body).toMatch(/2\./)
    expect(body).toMatch(/3\./)
    expect(body).toMatch(/4\./)
    expect(body).toMatch(/5\./)

    // Strict read-only prohibitions
    expect(body).toContain("SELECT")
    expect(body).toContain("INSERT")
    expect(body).toContain("UPDATE")
    expect(body).toContain("DELETE")
    expect(body).toContain("DROP")
    expect(body).toMatch(/修改|編輯/)
    expect(body).toMatch(/重啟/)

    // 3-section Traditional Chinese response format
    expect(body).toContain("結論（係咪系統 Bug）")
    expect(body).toContain("查到嘅原因同證據")
    expect(body).toContain("建議下一步／點覆客")

    // Four conclusion classifications
    expect(body).toContain("正常系統邏輯／設定")
    expect(body).toContain("客戶操作／資料問題")
    expect(body).toContain("外部服務問題")
    expect(body).toContain("懷疑係系統 Bug（需轉交 Developer）")
  })
})

describe("scripts/install-triage-agent.sh", () => {
  it("is executable and uses strict bash error handling", () => {
    const stat = fs.statSync(INSTALLER_PATH)
    expect(stat.mode & 0o111).not.toBe(0)

    const script = fs.readFileSync(INSTALLER_PATH, "utf8")
    expect(script).toMatch(/^#!\/usr\/bin\/env bash\b/)
    expect(script).toContain("set -euo pipefail")
  })

  it("installs atomically and idempotently as a regular file under KILO_CONFIG_DIR", () => {
    const configDir = makeTempDir("kilo-config-")
    const targetPath = path.join(configDir, "agent", "triage.md")
    const expectedContent = fs.readFileSync(AGENT_PATH, "utf8")

    // Run twice consecutively to verify idempotency
    execFileSync(INSTALLER_PATH, [], {
      env: { ...process.env, KILO_CONFIG_DIR: configDir },
      encoding: "utf8",
    })
    execFileSync(INSTALLER_PATH, [], {
      env: { ...process.env, KILO_CONFIG_DIR: configDir },
      encoding: "utf8",
    })

    const lstat = fs.lstatSync(targetPath)
    expect(lstat.isFile()).toBe(true)
    expect(lstat.isSymbolicLink()).toBe(false)
    expect(lstat.mode & 0o777).toBe(0o644)
    expect(fs.readFileSync(targetPath, "utf8")).toBe(expectedContent)
  })

  it("replaces an existing symlink cleanly instead of following or keeping it", () => {
    const configDir = makeTempDir("kilo-config-symlink-")
    const agentDir = path.join(configDir, "agent")
    const targetPath = path.join(agentDir, "triage.md")
    const staleFile = path.join(makeTempDir("kilo-stale-"), "old.md")
    fs.writeFileSync(staleFile, "stale content", "utf8")
    fs.mkdirSync(agentDir, { recursive: true })
    fs.symlinkSync(staleFile, targetPath)

    execFileSync(INSTALLER_PATH, [], {
      env: { ...process.env, KILO_CONFIG_DIR: configDir },
      encoding: "utf8",
    })

    const lstat = fs.lstatSync(targetPath)
    expect(lstat.isFile()).toBe(true)
    expect(lstat.isSymbolicLink()).toBe(false)
    expect(fs.readFileSync(targetPath, "utf8")).toBe(fs.readFileSync(AGENT_PATH, "utf8"))
    // Original symlink target must remain untouched
    expect(fs.readFileSync(staleFile, "utf8")).toBe("stale content")
  })

  it("falls back to XDG_CONFIG_HOME/kilo when KILO_CONFIG_DIR is unset", () => {
    const xdgDir = makeTempDir("kilo-xdg-")
    const env: NodeJS.ProcessEnv = { ...process.env, XDG_CONFIG_HOME: xdgDir }
    delete env.KILO_CONFIG_DIR

    execFileSync(INSTALLER_PATH, [], { env, encoding: "utf8" })

    const targetPath = path.join(xdgDir, "kilo", "agent", "triage.md")
    expect(fs.lstatSync(targetPath).isFile()).toBe(true)
    expect(fs.readFileSync(targetPath, "utf8")).toBe(fs.readFileSync(AGENT_PATH, "utf8"))
  })
})
