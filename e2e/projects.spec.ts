import { expect, test } from "@playwright/test"
import { PROJECT_A, PROJECT_B, login, resetMock } from "./helpers"

test.beforeEach(async ({ page }) => {
  await resetMock()
  await login(page)
})

test.describe("E2E-2 projects index and multi-project switching", () => {
  test("projects index filters by project name/path and opens project sessions on click", async ({ page }) => {
    const projectLinks = page.locator("a[data-project-worktree]")
    await expect(projectLinks).toHaveCount(2)
    await expect(page.locator(`a[data-project-worktree="${PROJECT_A}"]`)).toBeVisible()
    await expect(page.locator(`a[data-project-worktree="${PROJECT_B}"]`)).toBeVisible()

    // Filter by project name (case-insensitive).
    const filter = page.getByLabel("Filter projects")
    await filter.fill("PROJECT-B")
    await expect(projectLinks).toHaveCount(1)
    await expect(page.locator(`a[data-project-worktree="${PROJECT_B}"]`)).toBeVisible()
    await expect(page.getByText("Showing 1 of 2 projects")).toBeVisible()

    // Non-matching query shows empty state with Clear filter button.
    await filter.fill("does-not-exist")
    await expect(projectLinks).toHaveCount(0)
    await expect(page.getByText(/No projects match/i)).toBeVisible()
    await page.getByRole("button", { name: "Clear filter" }).click()
    await expect(projectLinks).toHaveCount(2)

    // Clicking a project navigates to its sessions index page.
    await page.locator(`a[data-project-worktree="${PROJECT_B}"]`).click()
    await expect(page).toHaveURL(new RegExp(`/sessions\\?directory=${encodeURIComponent(PROJECT_B).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`))
    await expect(page.getByRole("heading", { name: "Sessions" })).toBeVisible()
    await expect(page.getByText(PROJECT_B)).toBeVisible()

    // Back link returns to Projects index.
    await page.getByRole("link", { name: "Projects" }).click()
    await expect(page).toHaveURL(/\/$/)
    await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible()
  })

  test("sessions are independent per project", async ({ page }) => {
    // Open project A by clicking its card on the Projects index page.
    await page.locator(`a[data-project-worktree="${PROJECT_A}"]`).click()
    await expect(page.getByRole("heading", { name: "Sessions" })).toBeVisible()
    const projectSelect = page.getByTitle("Active project")
    await expect(projectSelect).toHaveValue(PROJECT_A)

    // Create a session in project A through the UI.
    await page.getByRole("button", { name: "New session" }).click()
    await expect(page).toHaveURL(/\/session\//)
    const sessionA = page.url().split("/").pop()!

    // Back arrow from session returns to project A's sessions page.
    await page.getByTitle("Back to sessions").click()
    await expect(page.getByRole("heading", { name: "Sessions" })).toBeVisible()
    await expect(page.locator(`a[href='/session/${sessionA}']`)).toBeVisible()

    // Switch to project B via dropdown: A's session must not leak in.
    await projectSelect.selectOption(PROJECT_B)
    await expect(page).toHaveURL(new RegExp(`/sessions\\?directory=${encodeURIComponent(PROJECT_B).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`))
    await expect(page.getByRole("heading", { name: "Sessions" })).toBeVisible()
    await expect(page.getByText("New session -", { exact: false })).toHaveCount(0)
    await expect(page.getByText("No sessions yet")).toBeVisible()

    // Create a session in B.
    await page.getByRole("button", { name: "New session" }).click()
    await expect(page).toHaveURL(/\/session\//)
    const sessionB = page.url().split("/").pop()!
    await page.goto("/")

    // Verify project cards show updated session counts and clicking A shows only A's session.
    await expect(page.locator(`a[data-project-worktree="${PROJECT_A}"]`)).toContainText("1 session")
    await expect(page.locator(`a[data-project-worktree="${PROJECT_B}"]`)).toContainText("1 session")
    await page.locator(`a[data-project-worktree="${PROJECT_A}"]`).click()
    await expect(page.getByText("No sessions yet")).toHaveCount(0)
    expect(sessionA).not.toBe(sessionB)
    const links = page.locator("a[href^='/session/']")
    await expect(links).toHaveCount(1)
    await expect(links.first()).toHaveAttribute("href", `/session/${sessionA}`)
  })
})
