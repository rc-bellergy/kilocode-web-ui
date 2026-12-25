import { expect, test } from "@playwright/test"
import { BACKEND_URL, control } from "./mock-kilo-process"
import {
  PROJECT_A,
  PROJECT_B,
  clearAccessConfig,
  createMockSession,
  login,
  openProject,
  resetMock,
  signCfJwt,
  writeAccessConfig,
} from "./helpers"

const ALICE = "cs-alice@company.com"
const BOB = "cs-bob@company.com"

function formatLocalYmd(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, "0")
  const d = String(date.getDate()).padStart(2, "0")
  return `${y}-${m}-${d}`
}

async function createTriageSessionAs(email: string, directory = PROJECT_A): Promise<string> {
  const token = await signCfJwt(email)
  const params = new URLSearchParams({ directory })
  const res = await fetch(`${BACKEND_URL}/api/kilo/session?${params.toString()}`, {
    method: "POST",
    headers: { "cf-access-jwt-assertion": token },
  })
  if (!res.ok) throw new Error(`createTriageSessionAs(${email}) failed: ${res.status} ${await res.text()}`)
  const body = (await res.json()) as { id: string }
  return body.id
}

test.beforeEach(async ({ page }) => {
  await resetMock()
  clearAccessConfig()
  await login(page)
  await openProject(page, PROJECT_A)
})

test.afterEach(() => {
  clearAccessConfig()
})

test.describe("E2E-3 session dashboard & filters", () => {
  test("create → auto-enter, delete → removed from list", async ({ page }) => {
    await page.getByRole("button", { name: "New session" }).click()
    await expect(page).toHaveURL(/\/session\/ses_/)
    await openProject(page, PROJECT_A)

    const item = page.locator("li", { hasText: "New session -" })
    await expect(item).toHaveCount(1)

    // Delete with confirmation.
    await item.hover()
    await item.getByTitle("Delete session").click()
    await item.getByRole("button", { name: "Delete", exact: true }).click()
    await expect(page.getByText("No sessions yet")).toBeVisible()
  })

  test("busy / retrying / offline chips update live via SSE", async ({ page }) => {
    const sessionID = await createMockSession()
    await expect(page.getByText("New session -", { exact: false })).toBeVisible()

    await control("/__control/status", { sessionID, status: { type: "busy" } })
    await expect(page.locator("li", { hasText: "New session" }).getByText("busy")).toBeVisible()

    await control("/__control/status", { sessionID, status: { type: "retry", attempt: 1, message: "x", next: Date.now() + 5000 } })
    await expect(page.locator("li", { hasText: "New session" }).getByText("retrying")).toBeVisible()

    await control("/__control/status", { sessionID, status: { type: "offline", requestID: "req_1", message: "waiting" } })
    await expect(page.locator("li", { hasText: "New session" }).getByText("offline")).toBeVisible()

    await control("/__control/status", { sessionID, status: { type: "idle" } })
    await expect(page.locator("li", { hasText: "New session" }).getByText("busy")).toHaveCount(0)
  })

  test("filters sessions by name, owner, and date presets + custom range", async ({ page }) => {
    writeAccessConfig({
      defaultMemberAgent: "triage",
      users: {
        [ALICE]: { role: "member", projects: [PROJECT_A], agents: ["triage"] },
        [BOB]: { role: "member", projects: [PROJECT_A], agents: ["triage"] },
      },
    })

    const now = Date.now()
    const DAY = 86_400_000
    const sesToday = await createMockSession(PROJECT_A, {
      title: "Fix payment webhook",
      updated: now - 60_000,
    })
    const sesWeek = await createMockSession(PROJECT_A, {
      title: "Refactor auth middleware",
      updated: now - 4 * DAY,
    })
    const sesMonth = await createMockSession(PROJECT_A, {
      title: "Upgrade database driver",
      updated: now - 15 * DAY,
    })
    const sesOld = await createMockSession(PROJECT_A, {
      title: "Legacy migration audit",
      updated: now - 45 * DAY,
    })
    const sesAlice = await createTriageSessionAs(ALICE, PROJECT_A)
    const sesBob = await createTriageSessionAs(BOB, PROJECT_A)

    await openProject(page, PROJECT_A)
    const rows = page.locator("a[href^='/session/']")
    await expect(rows).toHaveCount(6)

    // 1. Name filter (case-insensitive)
    const nameInput = page.getByLabel("Filter sessions by name")
    await nameInput.fill("WEBHOOK")
    await expect(rows).toHaveCount(1)
    await expect(page.locator(`a[href='/session/${sesToday}']`)).toBeVisible()
    await expect(page.getByText("Showing 1 of 6 sessions")).toBeVisible()

    await page.getByRole("button", { name: "Clear filters" }).click()
    await expect(rows).toHaveCount(6)

    // 2. Owner filter
    const ownerSelect = page.getByLabel("Filter by owner")
    await ownerSelect.selectOption(ALICE)
    await expect(rows).toHaveCount(1)
    await expect(page.locator(`a[href='/session/${sesAlice}']`)).toBeVisible()

    await ownerSelect.selectOption(BOB)
    await expect(rows).toHaveCount(1)
    await expect(page.locator(`a[href='/session/${sesBob}']`)).toBeVisible()

    await ownerSelect.selectOption("dev")
    await expect(rows).toHaveCount(4)

    await ownerSelect.selectOption("")
    await expect(rows).toHaveCount(6)

    // 3. Date filter presets
    const dateSelect = page.getByLabel("Filter by date")
    await dateSelect.selectOption("today")
    await expect(page.locator(`a[href='/session/${sesToday}']`)).toBeVisible()
    await expect(page.locator(`a[href='/session/${sesAlice}']`)).toBeVisible()
    await expect(page.locator(`a[href='/session/${sesBob}']`)).toBeVisible()
    await expect(page.locator(`a[href='/session/${sesWeek}']`)).toHaveCount(0)

    await dateSelect.selectOption("7d")
    await expect(page.locator(`a[href='/session/${sesWeek}']`)).toBeVisible()
    await expect(page.locator(`a[href='/session/${sesMonth}']`)).toHaveCount(0)

    await dateSelect.selectOption("30d")
    await expect(page.locator(`a[href='/session/${sesMonth}']`)).toBeVisible()
    await expect(page.locator(`a[href='/session/${sesOld}']`)).toHaveCount(0)

    // 4. Custom date range (isolate the 15-day-old session)
    await dateSelect.selectOption("custom")
    const fromDate = formatLocalYmd(new Date(now - 20 * DAY))
    const toDate = formatLocalYmd(new Date(now - 10 * DAY))
    await page.getByLabel("From date").fill(fromDate)
    await page.getByLabel("To date").fill(toDate)
    await expect(rows).toHaveCount(1)
    await expect(page.locator(`a[href='/session/${sesMonth}']`)).toBeVisible()

    // 5. Combined filter yielding 0 results -> empty state + clear button
    await ownerSelect.selectOption(ALICE)
    await expect(rows).toHaveCount(0)
    await expect(page.getByText("No sessions match the current filters.")).toBeVisible()
    await page.getByRole("button", { name: "Clear filters" }).first().click()
    await expect(rows).toHaveCount(6)

    // 6. Switching projects resets active filters
    await nameInput.fill("webhook")
    await expect(rows).toHaveCount(1)
    await page.getByTitle("Active project").selectOption(PROJECT_B)
    await expect(nameInput).toHaveValue("")
  })
})
