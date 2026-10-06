import { expect, test } from "@playwright/test"
import { control, mockState } from "./mock-kilo-process"
import { createMockSession, login, openSession, resetMock } from "./helpers"

test.beforeEach(async ({ page }) => {
  await resetMock()
  await login(page)
})

test.describe("E2E-6 permission inbox", () => {
  test("permission.asked badges the inbox; replies reach the mock with the right body", async ({ page }) => {
    const sessionID = await createMockSession()
    const inboxButton = page.getByTitle("Approvals & questions")

    const request = (await control("/__control/permission", {
      sessionID,
      permission: "bash",
      patterns: ["rm -rf /tmp/**"],
      metadata: { command: "rm -rf /tmp/kilo-e2e/scratch" },
    })) as { id: string }

    // Badge count appears.
    await expect(inboxButton.locator("span", { hasText: "1" })).toBeVisible()

    // Open the inbox: request details shown.
    await inboxButton.click()
    const panel = page.locator("aside")
    await expect(panel.getByText("bash").first()).toBeVisible()
    await expect(panel.getByText("rm -rf /tmp/kilo-e2e/scratch")).toBeVisible()

    // Allow once (panel stays open and live-updates with new requests).
    await panel.getByRole("button", { name: "Approve" }).click()
    await expect(inboxButton.locator("span", { hasText: "1" })).toHaveCount(0)
    await expect
      .poll(async () => (await mockState()).replies.at(-1))
      .toMatchObject({ requestID: request.id, reply: "once" })
    await expect(panel.getByText("Nothing pending")).toBeVisible()

    // Always allow on a fresh request rendered into the same panel.
    const request2 = (await control("/__control/permission", { sessionID, permission: "bash" })) as { id: string }
    const alwaysBtn = panel.getByRole("button", { name: "Always allow" })
    await expect(alwaysBtn).toBeVisible({ timeout: 10_000 })
    await alwaysBtn.click()
    // The reply POST lands asynchronously; poll instead of racing it.
    await expect
      .poll(async () => (await mockState()).replies.at(-1))
      .toMatchObject({ requestID: request2.id, reply: "always" })
    await expect(panel.getByText("Nothing pending")).toBeVisible()

    // Reject with feedback.
    const request3 = (await control("/__control/permission", { sessionID, permission: "bash" })) as { id: string }
    const rejectBtn = panel.getByRole("button", { name: "Reject", exact: true })
    await expect(rejectBtn).toBeVisible({ timeout: 10_000 })
    await rejectBtn.click()
    await panel.getByPlaceholder(/Optional feedback/).fill("use a safer command")
    await panel.getByRole("button", { name: "Send rejection" }).click()
    await expect(inboxButton.locator("span", { hasText: "1" })).toHaveCount(0)
    await expect
      .poll(async () => (await mockState()).replies.at(-1))
      .toMatchObject({ requestID: request3.id, reply: "reject", message: "use a safer command" })
  })

  test("session approval card shows the agent description instead of repeating the command", async ({ page }) => {
    const sessionID = await createMockSession()
    await openSession(page, sessionID)
    await control("/__control/permission", {
      sessionID,
      permission: "bash",
      patterns: ["rm -rf /tmp/**"],
      metadata: { command: "rm -rf /tmp/kilo-e2e/scratch", description: "Remove the e2e scratch directory" },
    })

    await expect(page.getByText("Remove the e2e scratch directory")).toBeVisible()
    // The command is already visible in the transcript tool card and the
    // pattern chips — the approval box must not repeat it (VS Code parity).
    await expect(page.getByText("rm -rf /tmp/kilo-e2e/scratch")).toHaveCount(0)

    // The card stays actionable.
    await page.getByRole("button", { name: "Approve", exact: true }).click()
    await expect
      .poll(async () => (await mockState()).replies.at(-1))
      .toMatchObject({ reply: "once" })
  })

  test("drawer open refetches pending permissions when the permission.asked event was lost", async ({ page }) => {
    const sessionID = await createMockSession()
    await expect(page.locator('header[data-sse-state="connected"]')).toBeVisible()

    // Wedge the browser's SSE stream: frames emitted now (including
    // permission.asked) never arrive — the event is lost.
    await control("/__control/sse-silence", { on: true })
    const request = (await control("/__control/permission", { sessionID, permission: "bash" })) as { id: string }

    // No badge: the event was dropped and nothing else refreshes permissions.
    const inboxButton = page.getByTitle("Approvals & questions")
    await expect(inboxButton.locator("span")).toHaveCount(0)

    // Opening the drawer refetches from the server — the lost card appears
    // and is fully actionable.
    await inboxButton.click()
    const panel = page.locator("aside")
    await expect(panel.getByRole("button", { name: "Approve" })).toBeVisible()
    await panel.getByRole("button", { name: "Approve" }).click()
    await expect
      .poll(async () => (await mockState()).replies.at(-1))
      .toMatchObject({ requestID: request.id, reply: "once" })
  })

  test("drawer overlays the full viewport and closes via the close button", async ({ page }) => {
    const sessionID = await createMockSession()
    await control("/__control/permission", { sessionID, permission: "bash" })
    const inboxButton = page.getByTitle("Approvals & questions")
    await expect(inboxButton.locator("span", { hasText: "1" })).toBeVisible()

    await inboxButton.click()
    const panel = page.locator("aside")
    await expect(panel.getByRole("button", { name: "Approve" })).toBeVisible()

    // Regression (backdrop-blur containing block): the overlay must be a
    // body-level portal covering the viewport, not a fixed child squeezed
    // into the blurred header strip.
    const overlay = page.locator("body > div.fixed")
    await expect(overlay).toHaveCount(1)
    const viewport = page.viewportSize()!
    const box = await overlay.boundingBox()
    expect(box).toEqual({ x: 0, y: 0, width: viewport.width, height: viewport.height })
    const approveBox = await panel.getByRole("button", { name: "Approve" }).boundingBox()
    expect(approveBox!.y).toBeGreaterThan(0)
    expect(approveBox!.y + approveBox!.height).toBeLessThanOrEqual(viewport.height)

    // Close button dismisses the drawer.
    await panel.getByRole("button", { name: "Close permission requests" }).click()
    await expect(page.locator("aside")).toHaveCount(0)
  })
})
