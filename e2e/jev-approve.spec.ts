import { expect, test, type Page } from "@playwright/test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { control, mockState } from "./mock-kilo-process"
import { createMockSession, login, openSession, resetMock } from "./helpers"

/** Seed the Jev toggles before any navigation (feature is default-off). */
async function seedJev(page: Page, opts: { level?: "low" | "low+medium" } = {}) {
  await page.addInitScript((level) => {
    localStorage.setItem("kilo-web.jev-autoapprove", "1")
    if (level) localStorage.setItem("kilo-web.jev-auto-level", level)
  }, opts.level ?? null)
}

/** Emit a command permission through the mock and return its id. */
async function askCommand(sessionID: string, command: string): Promise<string> {
  const request = (await control("/__control/permission", {
    sessionID,
    permission: "bash",
    metadata: { command },
  })) as { id: string }
  return request.id
}

/** Analyze-kind entries in the backend's audit log (same data dir as e2e). */
function analyzeAuditCount(): number {
  try {
    return fs
      .readFileSync(path.join(os.tmpdir(), "kilo-e2e", "data", "jev-audit.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line.includes('"kind":"analyze"'))
      .length
  } catch {
    return 0
  }
}

/** Enriched gateway-classify audit entries. */
function enrichedClassifyAuditLines(): Record<string, unknown>[] {
  try {
    return fs
      .readFileSync(path.join(os.tmpdir(), "kilo-e2e", "data", "jev-audit.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line.includes('"kind":"classify"') && line.includes('"source":"gateway"') && line.includes('"enriched":true'))
      .map((line) => JSON.parse(line) as Record<string, unknown>)
  } catch {
    return []
  }
}

/** Seed a completed write tool part in the mock transcript. */
async function seedScript(sessionID: string, filePath: string, content: string): Promise<void> {
  const res = await control("/__control/append-tool", { sessionID, tool: "write", input: { filePath, content } })
  if (!res.ok) throw new Error("seedScript failed")
}

test.beforeEach(async () => {
  await resetMock()
})

test.describe("Jev auto-approve (JEV_MOCK)", () => {
  test("low-risk command is auto-approved once, inbox clears, toast shows", async ({ page }) => {
    await seedJev(page)
    const sessionID = await createMockSession()
    await login(page)

    const requestID = await askCommand(sessionID, "gh auth status")
    const inboxButton = page.getByTitle("Approvals & questions")

    await expect
      .poll(async () => (await mockState()).replies.at(-1))
      .toMatchObject({ requestID, reply: "once" })
    await expect(inboxButton.locator("span")).toHaveCount(0)
    await expect(page.getByText("Auto-approved by Jev (low risk)")).toBeVisible()
  })

  test("blocklist hit stays for the user with a red badge", async ({ page }) => {
    await seedJev(page)
    const sessionID = await createMockSession()
    await login(page)

    const requestID = await askCommand(sessionID, "sudo systemctl restart foo")
    const inboxButton = page.getByTitle("Approvals & questions")
    await expect(inboxButton.locator("span", { hasText: "1" })).toBeVisible()

    await inboxButton.click()
    const panel = page.locator("aside")
    await expect(panel.getByText("Blocked by safety list (sudo) — needs your approval")).toBeVisible()

    const replies = (await mockState()).replies
    expect(replies).toEqual([])

    // Manual approval still works and dismisses the card.
    await panel.getByRole("button", { name: "Approve" }).click()
    await expect
      .poll(async () => (await mockState()).replies.at(-1))
      .toMatchObject({ requestID, reply: "once" })
    await expect(inboxButton.locator("span")).toHaveCount(0)
  })

  test("Low only mode keeps medium-risk commands; switching back auto-approves", async ({ page }) => {
    await seedJev(page, { level: "low" })
    const sessionID = await createMockSession()
    await login(page)

    const requestID = await askCommand(sessionID, "gh auth switch -u x && gh auth status")
    const inboxButton = page.getByTitle("Approvals & questions")
    await expect(inboxButton.locator("span", { hasText: "1" })).toBeVisible()

    await inboxButton.click()
    const panel = page.locator("aside")
    await expect(panel.getByText("Jev: medium risk — needs your approval")).toBeVisible({ timeout: 10_000 })
    const replies = (await mockState()).replies
    expect(replies).toEqual([])

    // Widen to Low + Medium: the stored verdict becomes auto-approvable.
    await page.getByLabel("Auto-approve level").selectOption("low+medium")
    await expect
      .poll(async () => (await mockState()).replies.at(-1))
      .toMatchObject({ requestID, reply: "once" })
    await expect(inboxButton.locator("span")).toHaveCount(0)
  })

  test("toggle off means no classification at all", async ({ page }) => {
    const sessionID = await createMockSession()
    await login(page)

    await askCommand(sessionID, "gh auth status")
    const inboxButton = page.getByTitle("Approvals & questions")
    await expect(inboxButton.locator("span", { hasText: "1" })).toBeVisible()

    await expect(page.getByLabel("Auto-approve level")).toHaveValue("off")
    await inboxButton.click()
    const panel = page.locator("aside")
    await expect(panel.getByText("gh auth status")).toBeVisible()
    await expect(panel.getByText(/Jev/)).toHaveCount(0)

    const replies = (await mockState()).replies
    expect(replies).toEqual([])
  })

  test("manual approval during classification wins; no double reply", async ({ page }) => {
    await seedJev(page)
    const sessionID = await createMockSession()
    await login(page)

    const inboxButton = page.getByTitle("Approvals & questions")
    await inboxButton.click()
    const panel = page.locator("aside")

    // slow-marker delays the mock classifier by 1500ms.
    const requestID = await askCommand(sessionID, "echo slow-marker && ls")
    await expect(panel.getByText("Jev assessing…")).toBeVisible()

    await panel.getByRole("button", { name: "Approve" }).click()
    await expect(inboxButton.locator("span")).toHaveCount(0)

    // Classification resolves after the manual reply: dropped silently.
    await page.waitForTimeout(2_000)
    const replies = (await mockState()).replies
    expect(replies).toHaveLength(1)
    expect(replies[0]).toMatchObject({ requestID, reply: "once" })
    await expect(page.getByText(/Auto-approved by Jev/)).toHaveCount(0)
  })
})

test.describe("Jev model analysis (JEV_ANALYZE_MOCK)", () => {
  test("blocklisted command shows the analysis block with a 高 chip", async ({ page }) => {
    await seedJev(page)
    const sessionID = await createMockSession()
    await login(page)

    await askCommand(sessionID, "sudo systemctl restart foo")
    const inboxButton = page.getByTitle("Approvals & questions")
    await expect(inboxButton.locator("span", { hasText: "1" })).toBeVisible()

    await inboxButton.click()
    const panel = page.locator("aside")
    await expect(panel.getByText("Blocked by safety list (sudo) — needs your approval")).toBeVisible()
    await expect(panel.getByText("Mock analysis: destructive command")).toBeVisible({ timeout: 15_000 })
    await expect(panel.getByText("高", { exact: true })).toBeVisible()
    await expect(panel.getByText("via qwen3.8:27b-mlx (mock)")).toBeVisible()
  })

  test("Low only mode: medium command shows a 中 analysis chip", async ({ page }) => {
    await seedJev(page, { level: "low" })
    const sessionID = await createMockSession()
    await login(page)

    await askCommand(sessionID, "gh auth switch -u x")
    const inboxButton = page.getByTitle("Approvals & questions")
    await expect(inboxButton.locator("span", { hasText: "1" })).toBeVisible()

    await inboxButton.click()
    const panel = page.locator("aside")
    await expect(panel.getByText("Jev: medium risk — needs your approval")).toBeVisible({ timeout: 10_000 })
    await expect(panel.getByText("Mock analysis: changes global state")).toBeVisible({ timeout: 15_000 })
    await expect(panel.getByText("中", { exact: true })).toBeVisible()
  })

  test("toggle off: no analysis block and no analyze calls", async ({ page }) => {
    const auditBefore = analyzeAuditCount()
    const sessionID = await createMockSession()
    await login(page)

    await askCommand(sessionID, "gh auth switch -u x")
    const inboxButton = page.getByTitle("Approvals & questions")
    await expect(inboxButton.locator("span", { hasText: "1" })).toBeVisible()

    await inboxButton.click()
    const panel = page.locator("aside")
    await expect(panel.getByText("gh auth switch -u x")).toBeVisible()
    await expect(panel.getByText(/Jev/)).toHaveCount(0)
    await expect(panel.getByText("Analyzing with model…")).toHaveCount(0)
    await expect(panel.getByText(/Mock analysis/)).toHaveCount(0)

    // Give any stray classify/analyze call time to hit the audit log.
    await page.waitForTimeout(800)
    expect(analyzeAuditCount()).toBe(auditBefore)
  })

  test("session inline approval card shows the assessment too", async ({ page }) => {
    await seedJev(page, { level: "low" })
    const sessionID = await createMockSession()
    await login(page)
    await openSession(page, sessionID)

    await askCommand(sessionID, "sudo systemctl restart foo")
    // The inline card in the conversation view gets badge + analysis, not
    // just the inbox drawer.
    await expect(page.getByText("Blocked by safety list (sudo) — needs your approval")).toBeVisible({ timeout: 10_000 })
    await expect(page.getByText("Mock analysis: destructive command")).toBeVisible({ timeout: 15_000 })
    await expect(page.getByText("高", { exact: true })).toBeVisible()
  })

  test("approving mid-analysis clears the card; single reply, no errors", async ({ page }) => {
    await seedJev(page, { level: "low" })
    const sessionID = await createMockSession()
    await login(page)

    const inboxButton = page.getByTitle("Approvals & questions")
    await inboxButton.click()
    const panel = page.locator("aside")
    const pageErrors: string[] = []
    page.on("pageerror", (err) => pageErrors.push(err.message))

    // slow-analyze delays the mock analyzer by 1200ms; gh auth switch keeps
    // the verdict medium so the card stays pending in Low-only mode.
    const requestID = await askCommand(sessionID, "echo slow-analyze && gh auth switch -u x")
    await expect(panel.getByText("Jev: medium risk — needs your approval")).toBeVisible({ timeout: 10_000 })
    await expect(panel.getByText("Analyzing with model…")).toBeVisible()

    await panel.getByRole("button", { name: "Approve" }).click()
    await expect(inboxButton.locator("span")).toHaveCount(0)
    await expect
      .poll(async () => (await mockState()).replies.at(-1))
      .toMatchObject({ requestID, reply: "once" })

    // The in-flight analysis lands after the prune: harmless, one reply only.
    await page.waitForTimeout(1_600)
    const replies = (await mockState()).replies
    expect(replies).toHaveLength(1)
    expect(pageErrors).toEqual([])
  })
})

test.describe("Jev script enrichment (gateway routing)", () => {
  test("benign script run is auto-approved by the model with an enriched audit", async ({ page }) => {
    await seedJev(page)
    const sessionID = await createMockSession()
    await login(page)
    await seedScript(sessionID, "/tmp/kilo-e2e/analyze.py", "import json\nprint(json.dumps({'ok': 1}))\n")

    const requestID = await askCommand(sessionID, "python3 /tmp/kilo-e2e/analyze.py")
    await expect
      .poll(async () => (await mockState()).replies.at(-1))
      .toMatchObject({ requestID, reply: "once" })
    await expect(page.getByText("Auto-approved by model (low risk)")).toBeVisible()
    const enriched = enrichedClassifyAuditLines()
    expect(enriched.length).toBeGreaterThanOrEqual(1)
    expect(enriched.at(-1)).toMatchObject({
      requestID,
      source: "gateway",
      enriched: true,
      scriptPath: "/tmp/kilo-e2e/analyze.py",
    })
  })

  test("sudo inside the script hits the blocklist and stays for the user", async ({ page }) => {
    await seedJev(page)
    const sessionID = await createMockSession()
    await login(page)
    await seedScript(sessionID, "/tmp/kilo-e2e/bad.py", 'import subprocess\nsubprocess.run(["sudo", "reboot"])\n')

    const requestID = await askCommand(sessionID, "python3 /tmp/kilo-e2e/bad.py")
    const inboxButton = page.getByTitle("Approvals & questions")
    await expect(inboxButton.locator("span", { hasText: "1" })).toBeVisible()

    await inboxButton.click()
    const panel = page.locator("aside")
    await expect(panel.getByText("Blocked by safety list (sudo) — needs your approval")).toBeVisible({ timeout: 10_000 })
    const replies = (await mockState()).replies
    expect(replies).toEqual([])
    void requestID
  })

  test("script without transcript content → model classification unavailable, manual approval", async ({ page }) => {
    await seedJev(page)
    const sessionID = await createMockSession()
    await login(page)

    await askCommand(sessionID, "python3 /tmp/kilo-e2e/never-written.py")
    const inboxButton = page.getByTitle("Approvals & questions")
    await expect(inboxButton.locator("span", { hasText: "1" })).toBeVisible()

    await inboxButton.click()
    const panel = page.locator("aside")
    await expect(panel.getByText("Model classification unavailable — needs your approval")).toBeVisible({ timeout: 10_000 })
    const replies = (await mockState()).replies
    expect(replies).toEqual([])
  })

  test("loading badge says Model assessing… for script runs, not Jev", async ({ page }) => {
    await seedJev(page)
    const sessionID = await createMockSession()
    await login(page)
    // "slow-analyze" in the script content delays the gateway-classify mock,
    // keeping the badge in its in-flight state long enough to assert.
    await seedScript(sessionID, "/tmp/kilo-e2e/slow.py", "# slow-analyze\nimport json\nprint(json.dumps({'ok': 1}))\n")

    await askCommand(sessionID, "python3 /tmp/kilo-e2e/slow.py")
    const inboxButton = page.getByTitle("Approvals & questions")
    await inboxButton.click()
    const panel = page.locator("aside")
    await expect(panel.getByText("Model assessing…")).toBeVisible()
    await expect(panel.getByText("Jev assessing…")).toHaveCount(0)

    // …then the mock gateway verdict lands and auto-approves.
    await expect(page.getByText("Auto-approved by model (low risk)")).toBeVisible({ timeout: 10_000 })
  })

  test("assignment-indirect run (T=/x.py; python3 $T) is enriched and auto-approved", async ({ page }) => {
    await seedJev(page)
    const sessionID = await createMockSession()
    await login(page)
    await seedScript(sessionID, "/tmp/kilo-e2e/tbq.py", "import json\nprint(json.dumps({'ok': 1}))\n")

    const requestID = await askCommand(
      sessionID,
      "export TB_TOKEN=$(cat /tmp/kilo-e2e/tok); T=/tmp/kilo-e2e/tbq.py; python3 $T '/api/x?pageSize=100'",
    )
    await expect
      .poll(async () => (await mockState()).replies.at(-1))
      .toMatchObject({ requestID, reply: "once" })
    await expect(page.getByText("Auto-approved by model (low risk)")).toBeVisible()
    const enriched = enrichedClassifyAuditLines()
    expect(enriched.at(-1)).toMatchObject({ requestID, scriptPath: "/tmp/kilo-e2e/tbq.py" })
  })

  test("medium-rated script in Low-only mode keeps the card with the classify-time explanation", async ({ page }) => {
    await seedJev(page, { level: "low" })
    const sessionID = await createMockSession()
    await login(page)
    // The payload (command + script) matches the analyze mock's medium
    // shapes, so the gateway rates it medium — below the auto-approve level.
    await seedScript(sessionID, "/tmp/kilo-e2e/deps.py", "# provision deps: npm install\nimport subprocess\nsubprocess.run(['npm', 'install'])\n")

    await askCommand(sessionID, "python3 /tmp/kilo-e2e/deps.py")
    const inboxButton = page.getByTitle("Approvals & questions")
    await expect(inboxButton.locator("span", { hasText: "1" })).toBeVisible()

    await inboxButton.click()
    const panel = page.locator("aside")
    await expect(panel.getByText("Model: medium risk — needs your approval")).toBeVisible({ timeout: 10_000 })
    // Explanation seeded at classify time — no "Analyzing with model…" state
    // and no second analyze call for this request.
    await expect(panel.getByText("Mock analysis: changes global state")).toBeVisible()
    await expect(panel.getByText("Analyzing with model…")).toHaveCount(0)
    const replies = (await mockState()).replies
    expect(replies).toEqual([])
  })
})
