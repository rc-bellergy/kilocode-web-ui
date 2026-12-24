import { expect, test } from "@playwright/test"
import { control, mockState } from "./mock-kilo-process"
import { createMockSession, login, openSession, resetMock, sendPrompt } from "./helpers"

test.beforeEach(async ({ page }) => {
  await resetMock()
  await login(page)
  await control("/__control/delay", { ms: 60 })
})

test.describe("E2E-4 chat transcript", () => {
  test("streams text in increments (message.part.delta), then completes", async ({ page }) => {
    const sessionID = await createMockSession()
    await openSession(page, sessionID)
    await sendPrompt(page, "hello")

    // While streaming, partial text must appear before the final snapshot.
    let sawPartial = false
    for (let i = 0; i < 100; i++) {
      const body = await page.locator("main").innerText()
      if (body.includes("Mock reply:") && !body.includes("done.")) sawPartial = true
      if (body.includes("Mock reply: done.")) break
      await page.waitForTimeout(50)
    }
    await expect(page.getByText("Mock reply: done.")).toBeVisible()
    expect(sawPartial).toBe(true)
  })

  test("reasoning expands by default and collapses on click", async ({ page }) => {
    const sessionID = await createMockSession()
    await openSession(page, sessionID)
    await sendPrompt(page, "hello")
    await expect(page.getByText("Reasoning", { exact: true })).toBeVisible()
    await expect(page.getByText(/Mock reasoning about the request/)).toBeVisible()
    await page.getByText("Reasoning", { exact: true }).click()
    await expect(page.getByText(/Mock reasoning about the request/)).toBeHidden()
  })

  test("tool card collapses by default and expands on header click", async ({ page }) => {
    const sessionID = await createMockSession()
    await openSession(page, sessionID)
    await sendPrompt(page, "run a tool +TOOL")
    // VS Code-style Shell card: the header row is always visible; the
    // terminal block (command + output) stays hidden until clicked.
    const card = page.locator("div.rounded-xl", { hasText: "Shell" })
    await expect(card).toBeVisible()
    await expect(card.getByText("Shell", { exact: true })).toBeVisible()
    await expect(card.getByText("mock tool output")).toBeHidden()
    await card.getByRole("button", { name: /Shell/ }).click()
    await expect(card.getByText("$", { exact: true })).toBeVisible()
    await expect(card.getByText("echo mock").first()).toBeVisible()
    await expect(card.getByText("mock tool output")).toBeVisible()
  })

  test("tool error state renders the error output", async ({ page }) => {
    const sessionID = await createMockSession()
    await openSession(page, sessionID)
    await sendPrompt(page, "boom +TOOLERR")
    await expect(page.getByText("mock tool failure")).toBeVisible()
  })

  test("file and subtask parts render", async ({ page }) => {
    const sessionID = await createMockSession()
    await openSession(page, sessionID)
    await sendPrompt(page, "assets +FILE +SUBTASK")
    await expect(page.getByText("chart.png")).toBeVisible()
    await expect(page.getByText("subtask · unit-test")).toBeVisible()
    await expect(page.getByText("Delegates the sub-thing")).toBeVisible()
  })

  test("suggest card actions send their prompt as a new user message", async ({ page }) => {
    const sessionID = await createMockSession()
    await openSession(page, sessionID)
    await sendPrompt(page, "done +SUGGEST")

    const card = page.getByTestId("suggest-tool-card")
    await expect(card).toBeVisible()
    await expect(card.getByText(/consider an independent review pass/)).toBeVisible()

    // Buttons unlock only once the suggesting turn has finished (session idle).
    // Each button previews its exact verbatim prompt before the user clicks.
    const review = card.getByRole("button", { name: /review changes/i })
    await expect(review.getByTestId("suggest-action-prompt")).toHaveText("/review uncommitted")
    await expect(
      card.getByRole("button", { name: /run tests/i }).getByTestId("suggest-action-prompt"),
    ).toHaveText("npm test e2e/chat.spec.ts")
    await expect(page.getByRole("button", { name: "Send", exact: true })).toBeVisible()
    await review.click()

    // The action's prompt is sent verbatim as a new user message.
    await expect
      .poll(async () =>
        (await mockState()).prompts.some((p) => p.body.parts.some((x) => x.text === "/review uncommitted")),
      )
      .toBe(true)
    // The used action is marked sent and disabled (the follow-up turn's user
    // message keeps it disabled even after a reload).
    await expect(review).toBeDisabled()
    await expect(review.getByText("sent")).toBeVisible()
    await expect(card.getByRole("button", { name: /run tests/i })).toBeEnabled()
  })

  test("open_plan card opens the plan viewer overlay", async ({ page }) => {
    const sessionID = await createMockSession()
    await openSession(page, sessionID)
    await sendPrompt(page, "show the plan +PLAN")

    const card = page.getByTestId("plan-card")
    await expect(card).toBeVisible()
    const view = card.getByRole("button", { name: /view plan/i })
    await expect(view).toBeVisible()

    await view.click()
    const viewer = page.getByTestId("plan-viewer")
    await expect(viewer).toBeVisible()
    await expect(viewer.getByRole("heading", { name: "Mock plan" })).toBeVisible()
    await expect(viewer.getByText("First step")).toBeVisible()
    await expect(viewer.locator("pre")).toContainText("const answer = 42")

    // Close via the ✕ button: overlay unmounts, transcript is still there
    // (overlay, not navigation) and the URL never changed.
    await viewer.getByRole("button", { name: "Close plan viewer" }).click()
    await expect(viewer).toHaveCount(0)
    await expect(page).toHaveURL(new RegExp(`/session/${sessionID}$`))
    await expect(page.getByText("Mock reply: done.")).toBeVisible()

    // Reopen and close via Escape.
    await view.click()
    await expect(page.getByTestId("plan-viewer")).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(page.getByTestId("plan-viewer")).toHaveCount(0)
  })

  test("markdown renders and strips scripts, forms, inputs, styles, and external images", async ({ page }) => {
    const sessionID = await createMockSession()
    await openSession(page, sessionID)
    await sendPrompt(page, "nasty +XSS")
    await expect(page.locator(".md strong", { hasText: "bold" })).toBeVisible()
    expect(await page.locator(".md script").count()).toBe(0)
    expect(await page.locator(".md form").count()).toBe(0)
    expect(await page.locator(".md input").count()).toBe(0)
    expect(await page.locator(".md style").count()).toBe(0)
    expect(await page.locator(".md img").count()).toBe(0)
  })

  test("streaming output keeps the view scrolled to the bottom (P0-4)", async ({ page }) => {
    await control("/__control/delay", { ms: 15 })
    const sessionID = await createMockSession()
    await openSession(page, sessionID)
    await sendPrompt(page, "essay +LONG")

    // Long content must overflow the scroll container.
    await expect(page.getByText(/This is a long streaming sentence/).first()).toBeVisible()
    await expect
      .poll(async () => (await page.locator("main").innerText()).includes("testing. done."), { timeout: 30_000 })
      .toBe(true)

    const distance = await page.evaluate(() => {
      const el = document.querySelector("main div.overflow-y-auto") as HTMLElement | null
      if (!el) return Number.NaN
      return el.scrollHeight - el.scrollTop - el.clientHeight
    })
    expect(distance).toBeLessThan(120)
  })
})
