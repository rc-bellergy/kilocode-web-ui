import { expect, test, type Page } from "@playwright/test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { control } from "./mock-kilo-process"
import {
  createMockSession,
  getJevAnalysisSettings,
  login,
  openSettingsMenu,
  resetJevAnalysisSettings,
  resetMock,
} from "./helpers"

/** Settings-menu integration for the model analysis feature. The
 * backend runs with JEV_ANALYZE_MOCK=1; default settings are enabled=true so
 * jev-approve.spec.ts is unaffected — this spec always restores them. */

async function seedJev(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem("kilo-web.jev-autoapprove", "1")
  })
}

async function askCommand(sessionID: string, command: string): Promise<string> {
  const request = (await control("/__control/permission", {
    sessionID,
    permission: "bash",
    metadata: { command },
  })) as { id: string }
  return request.id
}

async function toggleAnalysis(page: Page) {
  await page.getByRole("menuitem", { name: /Command analysis/ }).click()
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

test.beforeEach(async () => {
  await resetMock()
  await resetJevAnalysisSettings()
})

test.afterEach(async () => {
  await resetJevAnalysisSettings()
})

test.describe("Command analysis settings", () => {
  test("off: badge stays, analysis block and analyze calls are gone; on: held command gets analysed", async ({ page }) => {
    await seedJev(page)
    const sessionID = await createMockSession()
    await login(page)

    const auditBefore = analyzeAuditCount()

    // Switch the feature off through the settings menu.
    await openSettingsMenu(page)
    const toggle = page.getByRole("menuitem", { name: /Command analysis/ })
    await expect(toggle).toHaveAttribute("aria-pressed", "true")
    await toggleAnalysis(page)
    await expect(toggle).toHaveAttribute("aria-pressed", "false")
    await page.keyboard.press("Escape")

    // Blocklist command: held for the user, classified (badge) but not analysed.
    await askCommand(sessionID, "sudo systemctl restart foo")
    const inboxButton = page.getByTitle("Approvals & questions")
    await expect(inboxButton.locator("span", { hasText: "1" })).toBeVisible()

    await inboxButton.click()
    const panel = page.locator("aside")
    await expect(panel.getByText("Blocked by safety list (sudo) — needs your approval")).toBeVisible()
    await expect(panel.getByText(/Mock analysis/)).toHaveCount(0)
    await expect(panel.getByText("Analyzing with model…")).toHaveCount(0)

    await page.waitForTimeout(800)
    expect(analyzeAuditCount()).toBe(auditBefore)

    // Re-enable (close the drawer first: it is a full-screen overlay).
    await panel.getByTitle("Close").click()
    await expect(panel).toBeHidden()
    await openSettingsMenu(page)
    await toggleAnalysis(page)
    await expect(toggle).toHaveAttribute("aria-pressed", "true")
    await page.keyboard.press("Escape")
    await inboxButton.click()
    await expect(panel.getByText("Mock analysis: destructive command")).toBeVisible({ timeout: 15_000 })
    await expect(panel.getByText("高", { exact: true })).toBeVisible()
  })

  test("config form saves and persists; the API key is write-only", async ({ page }) => {
    await createMockSession()
    await login(page)

    await openSettingsMenu(page)
    const key = page.getByLabel("Analysis API key")

    // No key stored yet: no mask placeholder, no Clear button.
    await expect(key).toHaveAttribute("placeholder", "Optional")
    await expect(page.getByRole("button", { name: "Clear" })).toHaveCount(0)

    await page.getByLabel("Analysis API gateway").fill("http://127.0.0.1:11434")
    await page.getByLabel("Analysis model").fill("test-model-x")
    await page.getByRole("button", { name: "Save" }).click()
    await expect(page.getByText("Analysis settings saved")).toBeVisible()

    // Persisted server-side: survives a reload and matches the REST view.
    await page.reload()
    await openSettingsMenu(page)
    await expect(page.getByLabel("Analysis API gateway")).toHaveValue("http://127.0.0.1:11434")
    await expect(page.getByLabel("Analysis model")).toHaveValue("test-model-x")

    // The key is never echoed back: only a last-4 hint placeholder appears.
    await key.fill("sk-playwright-9999")
    await page.getByRole("button", { name: "Save" }).click()
    await expect(page.getByText("Analysis settings saved")).toBeVisible()
    await expect(key).toHaveValue("")
    await expect(key).toHaveAttribute("placeholder", "Saved ••••9999")
    await expect(page.getByRole("button", { name: "Clear" })).toBeVisible()

    const view = await getJevAnalysisSettings()
    expect(view).toMatchObject({
      enabled: true,
      gateway: "http://127.0.0.1:11434",
      model: "test-model-x",
      apiKeySet: true,
      apiKeyHint: "9999",
    })
    expect(JSON.stringify(view)).not.toContain("sk-playwright-9999")
  })
})
