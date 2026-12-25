import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  computeSessionAccess,
  getProjectRules,
  getTriageSession,
  hasConfiguredMembers,
  isPathInsideProject,
  isProjectAllowed,
  listTriageSessionDirectories,
  lookupTriageSession,
  normalizeProjectPath,
  registerTriageSession,
  removeTriageSession,
  resetAccessCaches,
  resolveEmailPrincipal,
} from "../src/access.js"

let dataDir: string
let env: NodeJS.ProcessEnv

function writeJson(filename: string, data: unknown, mtimeOffsetSec = 0): string {
  const filePath = path.join(dataDir, filename)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8")
  if (mtimeOffsetSec !== 0) {
    const target = Date.now() / 1000 + mtimeOffsetSec
    fs.utimesSync(filePath, target, target)
  }
  return filePath
}

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "kilo-access-"))
  env = { KILO_WEB_DATA_DIR: dataDir }
  resetAccessCaches()
})

afterEach(() => {
  vi.restoreAllMocks()
  resetAccessCaches()
  fs.rmSync(dataDir, { recursive: true, force: true })
})

describe("path helpers", () => {
  it("normalizes trailing slashes while preserving root", () => {
    expect(normalizeProjectPath("/Users/x/proj/")).toBe("/Users/x/proj")
    expect(normalizeProjectPath("/Users/x/proj///")).toBe("/Users/x/proj")
    expect(normalizeProjectPath("/")).toBe("/")
    expect(normalizeProjectPath("///")).toBe("/")
    expect(normalizeProjectPath("/Users/x/a/../proj/")).toBe("/Users/x/proj")
    expect(normalizeProjectPath("   ")).toBe("")
  })

  it("checks whether candidate paths stay strictly inside the project directory", () => {
    expect(isPathInsideProject("/Users/x/app", ".kilo/plans/p.md")).toBe(true)
    expect(isPathInsideProject("/Users/x/app/", "/Users/x/app/src/index.ts")).toBe(true)
    expect(isPathInsideProject("/Users/x/app", "..notes.md")).toBe(true)
    expect(isPathInsideProject("/Users/x/app", "../app-secret/p.md")).toBe(false)
    expect(isPathInsideProject("/Users/x/app", "..")).toBe(false)
    expect(isPathInsideProject("/Users/x/app", "/Users/x/app-secret/p.md")).toBe(false)
    expect(isPathInsideProject("", ".kilo/plans/p.md")).toBe(false)
    expect(isPathInsideProject("/Users/x/app", "")).toBe(false)
    expect(isPathInsideProject("/Users/x/app", "bad\0path")).toBe(false)
  })

  it("checks project membership using normalized exact equality", () => {
    const admin = {
      authMethod: "password" as const,
      email: null,
      role: "admin" as const,
      projects: "*" as const,
      agents: "*" as const,
    }
    const member = {
      authMethod: "cf-access" as const,
      email: "cs-alice@company.com",
      role: "member" as const,
      projects: ["/Users/x/app"],
      agents: ["triage"],
    }

    expect(isProjectAllowed(admin, "/Users/x/anything")).toBe(true)
    expect(isProjectAllowed(admin, null)).toBe(true)
    expect(isProjectAllowed(member, "/Users/x/app")).toBe(true)
    expect(isProjectAllowed(member, "/Users/x/app/")).toBe(true)
    expect(isProjectAllowed(member, "/Users/x/app-secret")).toBe(false)
    expect(isProjectAllowed(member, null)).toBe(false)
    expect(isProjectAllowed(member, undefined)).toBe(false)
    expect(isProjectAllowed(member, "")).toBe(false)
  })
})

describe("access.json resolution and hot reload", () => {
  it("returns null and reports no configured members when access.json is missing", () => {
    expect(resolveEmailPrincipal("cs-alice@company.com", env)).toBeNull()
    expect(hasConfiguredMembers(env)).toBe(false)
    expect(getProjectRules("/Users/x/app", env)).toEqual({
      allowCommands: [],
      denyCommands: [],
    })
  })

  it("resolves admin and member principals case-insensitively with defaults and overrides", () => {
    writeJson("access.json", {
      defaultMemberAgent: "triage",
      users: {
        "Dev@Company.com": { role: "admin" },
        "CS-Alice@Company.com": {
          role: "member",
          projects: ["/Users/x/project-a/", "/Users/x/project-b", "/Users/x/project-a"],
        },
        "custom@company.com": {
          role: "member",
          projects: ["/Users/x/project-c"],
          agents: ["triage", "audit"],
        },
        "disabled@company.com": {
          role: "member",
          enabled: false,
          projects: ["/Users/x/project-a"],
        },
      },
    })

    expect(resolveEmailPrincipal("  dev@company.com  ", env)).toEqual({
      authMethod: "cf-access",
      email: "dev@company.com",
      role: "admin",
      projects: "*",
      agents: "*",
    })

    const alice = resolveEmailPrincipal("cs-alice@COMPANY.com", env)
    expect(alice).toEqual({
      authMethod: "cf-access",
      email: "cs-alice@company.com",
      role: "member",
      projects: ["/Users/x/project-a", "/Users/x/project-b"],
      agents: ["triage"],
    })

    // Defensive copies prevent callers from mutating cached principals.
    if (alice && alice.projects !== "*" && alice.agents !== "*") {
      alice.projects.push("/Users/x/tampered")
      alice.agents.push("build")
    }
    expect(resolveEmailPrincipal("cs-alice@company.com", env)).toEqual({
      authMethod: "cf-access",
      email: "cs-alice@company.com",
      role: "member",
      projects: ["/Users/x/project-a", "/Users/x/project-b"],
      agents: ["triage"],
    })

    expect(resolveEmailPrincipal("custom@company.com", env)).toEqual({
      authMethod: "cf-access",
      email: "custom@company.com",
      role: "member",
      projects: ["/Users/x/project-c"],
      agents: ["triage", "audit"],
    })

    expect(resolveEmailPrincipal("disabled@company.com", env)).toBeNull()
    expect(resolveEmailPrincipal("unknown@company.com", env)).toBeNull()
    expect(hasConfiguredMembers(env)).toBe(true)
  })

  it("reports hasConfiguredMembers false when only admins or disabled members exist", () => {
    writeJson("access.json", {
      users: {
        "dev@company.com": { role: "admin" },
        "former@company.com": {
          role: "member",
          enabled: false,
          projects: ["/Users/x/project-a"],
        },
      },
    })

    expect(hasConfiguredMembers(env)).toBe(false)
  })

  it("hot-reloads access.json when content and mtime change and ignores invalid regex rules", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})

    writeJson("access.json", {
      users: {
        "alice@company.com": {
          role: "member",
          projects: ["/Users/x/project-a/"],
        },
      },
      projectRules: {
        "/Users/x/project-a/": {
          allowCommands: ["^\\./scripts/check-status\\.sh(\\s|$)", "[unclosed"],
          denyCommands: ["\\bdanger\\b", "(invalid"],
        },
      },
    })

    const initialRules = getProjectRules("/Users/x/project-a", env)
    expect(initialRules.allowCommands).toHaveLength(1)
    expect(initialRules.allowCommands[0].test("./scripts/check-status.sh --short")).toBe(true)
    expect(initialRules.denyCommands).toHaveLength(1)
    expect(initialRules.denyCommands[0].test("run danger now")).toBe(true)
    expect(warnSpy).toHaveBeenCalled()
    expect(resolveEmailPrincipal("alice@company.com", env)?.projects).toEqual(["/Users/x/project-a"])

    // Update content with a bumped mtime so cache refreshes without restart or manual cache reset.
    writeJson(
      "access.json",
      {
        users: {
          "alice@company.com": {
            role: "member",
            projects: ["/Users/x/project-b"],
          },
          "bob@company.com": {
            role: "admin",
          },
        },
        projectRules: {
          "/Users/x/project-b": {
            allowCommands: ["^git status$"],
            denyCommands: [],
          },
        },
      },
      5,
    )

    expect(resolveEmailPrincipal("alice@company.com", env)?.projects).toEqual(["/Users/x/project-b"])
    expect(resolveEmailPrincipal("bob@company.com", env)?.role).toBe("admin")
    expect(getProjectRules("/Users/x/project-a", env)).toEqual({
      allowCommands: [],
      denyCommands: [],
    })
    expect(getProjectRules("/Users/x/project-b", env).allowCommands[0].test("git status")).toBe(true)

    // Removing the file clears cached entries immediately.
    fs.unlinkSync(path.join(dataDir, "access.json"))
    expect(resolveEmailPrincipal("alice@company.com", env)).toBeNull()
    expect(hasConfiguredMembers(env)).toBe(false)
  })

  it("handles malformed access.json gracefully without throwing", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const filePath = path.join(dataDir, "access.json")
    fs.writeFileSync(filePath, "{not valid json", "utf8")

    expect(resolveEmailPrincipal("alice@company.com", env)).toBeNull()
    expect(hasConfiguredMembers(env)).toBe(false)
    expect(warnSpy).toHaveBeenCalled()
  })

  it("falls back to default triage agent and skips invalid user entries", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    writeJson("access.json", {
      users: {
        "bad-role@company.com": { role: "superadmin" },
        "bad-enabled@company.com": { role: "member", enabled: "false" },
        "ok@company.com": { role: "member", projects: ["/Users/x/a"] },
      },
    })

    expect(resolveEmailPrincipal("bad-role@company.com", env)).toBeNull()
    expect(resolveEmailPrincipal("bad-enabled@company.com", env)).toBeNull()
    expect(resolveEmailPrincipal("ok@company.com", env)?.agents).toEqual(["triage"])
    expect(warnSpy).toHaveBeenCalled()
  })
})

describe("triage session registry and computeSessionAccess", () => {
  it("atomically writes, reads, lists, and removes triage sessions", () => {
    const created = registerTriageSession(
      "ses_01abc",
      {
        directory: "/Users/x/project-a/",
        createdBy: "CS-Alice@Company.com",
        createdAt: 1798123456789,
      },
      env,
    )
    expect(created).toEqual({
      directory: "/Users/x/project-a",
      createdBy: "cs-alice@company.com",
      createdAt: 1798123456789,
    })

    registerTriageSession(
      "ses_02def",
      {
        directory: "/Users/x/project-a",
        createdBy: "cs-bob@company.com",
        createdAt: 1798123456790,
      },
      env,
    )
    registerTriageSession(
      "ses_03ghi",
      {
        directory: "/Users/x/project-b/",
        createdBy: "cs-alice@company.com",
      },
      env,
    )

    const registryPath = path.join(dataDir, "triage-sessions.json")
    const raw = JSON.parse(fs.readFileSync(registryPath, "utf8")) as {
      sessions: Record<string, { directory: string; createdBy: string; createdAt: number }>
    }
    expect(raw.sessions.ses_01abc).toEqual({
      directory: "/Users/x/project-a",
      createdBy: "cs-alice@company.com",
      createdAt: 1798123456789,
    })
    expect(typeof raw.sessions.ses_03ghi.createdAt).toBe("number")

    // Verify no leftover temp files and 0600 permissions on POSIX.
    expect(fs.readdirSync(dataDir)).toEqual(["triage-sessions.json"])
    if (process.platform !== "win32") {
      expect(fs.statSync(registryPath).mode & 0o777).toBe(0o600)
    }

    expect(getTriageSession("ses_01abc", env)).toEqual(created)
    expect(getTriageSession("ses_missing", env)).toBeNull()
    expect(lookupTriageSession("ses_01abc", env)).toEqual({ status: "found", record: created })
    expect(lookupTriageSession("ses_missing", env)).toEqual({ status: "not_found" })
    expect(listTriageSessionDirectories(env)).toEqual(["/Users/x/project-a", "/Users/x/project-b"])

    expect(removeTriageSession("ses_01abc", env)).toBe(true)
    expect(removeTriageSession("ses_01abc", env)).toBe(false)
    expect(getTriageSession("ses_01abc", env)).toBeNull()
    expect(listTriageSessionDirectories(env)).toEqual(["/Users/x/project-a", "/Users/x/project-b"])
  })

  it("computes session access for creator, peer member, revoked creator, and admin", () => {
    registerTriageSession(
      "ses_01abc",
      {
        directory: "/Users/x/project-a/",
        createdBy: "cs-alice@company.com",
        createdAt: 1798123456789,
      },
      env,
    )

    const alice = {
      authMethod: "cf-access" as const,
      email: "cs-alice@company.com",
      role: "member" as const,
      projects: ["/Users/x/project-a"],
      agents: ["triage"],
    }
    const bob = {
      authMethod: "cf-access" as const,
      email: "cs-bob@company.com",
      role: "member" as const,
      projects: ["/Users/x/project-a"],
      agents: ["triage"],
    }
    const aliceRevoked = {
      ...alice,
      projects: ["/Users/x/other"],
    }
    const admin = {
      authMethod: "cf-access" as const,
      email: "dev@company.com",
      role: "admin" as const,
      projects: "*" as const,
      agents: "*" as const,
    }

    expect(computeSessionAccess(alice, "ses_01abc", "/Users/x/project-a", env)).toEqual({
      triage: true,
      createdBy: "cs-alice@company.com",
      canOperate: true,
    })
    expect(computeSessionAccess(bob, "ses_01abc", "/Users/x/project-a", env)).toEqual({
      triage: true,
      createdBy: "cs-alice@company.com",
      canOperate: false,
    })
    expect(computeSessionAccess(aliceRevoked, "ses_01abc", "/Users/x/project-a", env)).toEqual({
      triage: true,
      createdBy: "cs-alice@company.com",
      canOperate: false,
    })
    expect(computeSessionAccess(alice, "ses_01abc", "/Users/x/other", env)).toEqual({
      triage: true,
      createdBy: "cs-alice@company.com",
      canOperate: false,
    })
    expect(computeSessionAccess(alice, "ses_dev", "/Users/x/project-a", env)).toEqual({
      triage: false,
      createdBy: null,
      canOperate: false,
    })
    expect(computeSessionAccess(admin, "ses_01abc", "/Users/x/project-a", env)).toEqual({
      triage: true,
      createdBy: "cs-alice@company.com",
      canOperate: true,
    })
    expect(computeSessionAccess(admin, "ses_dev", "/Users/x/project-a", env)).toEqual({
      triage: false,
      createdBy: null,
      canOperate: true,
    })
  })

  it("hot-reloads triage-sessions.json when externally modified", () => {
    registerTriageSession(
      "ses_01abc",
      { directory: "/Users/x/project-a", createdBy: "alice@company.com", createdAt: 100 },
      env,
    )
    expect(getTriageSession("ses_01abc", env)?.createdBy).toBe("alice@company.com")

    writeJson(
      "triage-sessions.json",
      {
        sessions: {
          ses_external: {
            directory: "/Users/x/project-b/",
            createdBy: "Bob@Company.com",
            createdAt: 200,
          },
        },
      },
      5,
    )

    expect(getTriageSession("ses_01abc", env)).toBeNull()
    expect(getTriageSession("ses_external", env)).toEqual({
      directory: "/Users/x/project-b",
      createdBy: "bob@company.com",
      createdAt: 200,
    })
  })

  it("refuses to overwrite malformed or unreadable triage-sessions.json while reads fail closed", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const registryPath = path.join(dataDir, "triage-sessions.json")
    const member = {
      authMethod: "cf-access" as const,
      email: "cs-alice@company.com",
      role: "member" as const,
      projects: ["/Users/x/project-a"],
      agents: ["triage"],
    }

    // 1. Malformed JSON
    const malformedRaw = '{"sessions": {"ses_01abc": {broken'
    fs.writeFileSync(registryPath, malformedRaw, "utf8")

    expect(getTriageSession("ses_01abc", env)).toBeNull()
    expect(lookupTriageSession("ses_01abc", env)).toMatchObject({
      status: "error",
      error: expect.stringMatching(/malformed triage-sessions\.json/),
    })
    expect(listTriageSessionDirectories(env)).toEqual([])
    expect(computeSessionAccess(member, "ses_01abc", "/Users/x/project-a", env)).toEqual({
      triage: false,
      createdBy: null,
      canOperate: false,
    })
    expect(() =>
      registerTriageSession(
        "ses_new",
        { directory: "/Users/x/project-a", createdBy: "cs-alice@company.com" },
        env,
      ),
    ).toThrow(/unreadable triage-sessions\.json/)
    expect(() => removeTriageSession("ses_01abc", env)).toThrow(/unreadable triage-sessions\.json/)
    expect(fs.readFileSync(registryPath, "utf8")).toBe(malformedRaw)
    expect(warnSpy).toHaveBeenCalled()

    // 2. Invalid schema (sessions is an array, not a plain object)
    const invalidSchemaRaw = '{"sessions": []}\n'
    fs.writeFileSync(registryPath, invalidSchemaRaw, "utf8")
    const bumped = Date.now() / 1000 + 5
    fs.utimesSync(registryPath, bumped, bumped)

    expect(getTriageSession("ses_01abc", env)).toBeNull()
    expect(lookupTriageSession("ses_01abc", env)).toMatchObject({
      status: "error",
      error: expect.stringMatching(/malformed triage-sessions\.json/),
    })
    expect(listTriageSessionDirectories(env)).toEqual([])
    expect(() =>
      registerTriageSession(
        "ses_new",
        { directory: "/Users/x/project-a", createdBy: "cs-alice@company.com" },
        env,
      ),
    ).toThrow(/unreadable triage-sessions\.json/)
    expect(() => removeTriageSession("ses_01abc", env)).toThrow(/unreadable triage-sessions\.json/)
    expect(fs.readFileSync(registryPath, "utf8")).toBe(invalidSchemaRaw)

    // 3. Non-ENOENT I/O error (directory in place of registry file triggers EISDIR)
    fs.unlinkSync(registryPath)
    fs.mkdirSync(registryPath)

    expect(getTriageSession("ses_01abc", env)).toBeNull()
    expect(lookupTriageSession("ses_01abc", env)).toMatchObject({
      status: "error",
      error: expect.stringMatching(/could not read triage-sessions\.json/),
    })
    expect(listTriageSessionDirectories(env)).toEqual([])
    expect(() =>
      registerTriageSession(
        "ses_new",
        { directory: "/Users/x/project-a", createdBy: "cs-alice@company.com" },
        env,
      ),
    ).toThrow(/unreadable triage-sessions\.json/)
    expect(() => removeTriageSession("ses_01abc", env)).toThrow(/unreadable triage-sessions\.json/)
  })

  it("honors explicit env argument instead of process.env.KILO_WEB_DATA_DIR", () => {
    const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), "kilo-access-other-"))
    const prev = process.env.KILO_WEB_DATA_DIR
    process.env.KILO_WEB_DATA_DIR = otherDir
    try {
      writeJson("access.json", {
        users: { "alice@company.com": { role: "member", projects: ["/Users/x/a"] } },
      })
      expect(resolveEmailPrincipal("alice@company.com", env)?.projects).toEqual(["/Users/x/a"])
      expect(resolveEmailPrincipal("alice@company.com")).toBeNull()
    } finally {
      if (prev === undefined) delete process.env.KILO_WEB_DATA_DIR
      else process.env.KILO_WEB_DATA_DIR = prev
      fs.rmSync(otherDir, { recursive: true, force: true })
    }
  })
})
