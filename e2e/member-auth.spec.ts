import { expect, test } from "@playwright/test"
import {
  PASSWORD,
  PROJECT_A,
  clearAccessConfig,
  openSettingsMenu,
  resetMock,
  signCfJwt,
  writeAccessConfig,
} from "./helpers"

test.beforeEach(async () => {
  await resetMock()
  clearAccessConfig()
})

test.afterEach(async () => {
  clearAccessConfig()
})

test.describe("Cloudflare Access principal state and member chrome", () => {
  test("authorized member enters dashboard directly with read-only triage chrome", async ({ browser, baseURL }) => {
    writeAccessConfig({
      defaultMemberAgent: "triage",
      users: {
        "cs-alice@company.com": {
          role: "member",
          projects: [PROJECT_A],
          agents: ["triage"],
        },
      },
    })
    const token = await signCfJwt("cs-alice@company.com")
    const context = await browser.newContext({
      baseURL,
      extraHTTPHeaders: { "cf-access-jwt-assertion": token },
    })
    const page = await context.newPage()
    const adminRequests: string[] = []
    page.on("request", (req) => {
      const url = new URL(req.url())
      if (
        url.pathname === "/api/kilo/permission" ||
        url.pathname === "/api/favourites" ||
        url.pathname === "/api/jev/status" ||
        url.pathname === "/api/settings"
      ) {
        adminRequests.push(url.pathname)
      }
    })

    try {
      await page.goto("/")
      await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible()
      await expect(page).toHaveURL(/localhost:\d+\/$|127\.0\.0\.1:\d+\/$/)

      await expect(page.getByTestId("member-pill")).toHaveText("cs-alice@company.com · Read-only Triage")
      await expect(page.getByTitle("Approvals & questions")).toHaveCount(0)
      await expect(page.getByLabel("Auto-approve level")).toHaveCount(0)

      await openSettingsMenu(page)
      const menu = page.getByRole("menu", { name: "Settings" })
      await expect(menu.getByRole("menuitem", { name: /Notifications/ })).toBeVisible()
      await expect(menu.getByText("Signed in via Cloudflare Access")).toBeVisible()
      await expect(menu.getByText("cs-alice@company.com")).toBeVisible()
      await expect(menu.getByText("Read-only Triage")).toBeVisible()
      await expect(menu.getByRole("menuitem", { name: "Models" })).toHaveCount(0)
      await expect(menu.getByRole("menuitem", { name: /Command analysis/ })).toHaveCount(0)
      await expect(menu.getByRole("menuitem", { name: "Sign out" })).toBeVisible()
      await page.keyboard.press("Escape")

      await page.goto("/models")
      await expect(page).toHaveURL(/localhost:\d+\/$|127\.0\.0\.1:\d+\/$/)
      await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible()
      expect(adminRequests).toEqual([])

      let cfLogoutHit = false
      await page.route("**/cdn-cgi/access/logout", async (route) => {
        cfLogoutHit = true
        await route.fulfill({ status: 200, contentType: "text/html", body: "<h1>Logged out</h1>" })
      })
      await openSettingsMenu(page)
      await page.getByRole("menuitem", { name: "Sign out" }).click()
      await expect(page).toHaveURL(/\/cdn-cgi\/access\/logout$/)
      await expect(page.getByRole("heading", { name: "Logged out" })).toBeVisible()
      expect(cfLogoutHit).toBe(true)
    } finally {
      await context.close()
    }
  })

  test("Cloudflare Access admin sees admin controls, identity notice, and Sign out", async ({
    browser,
    baseURL,
  }) => {
    writeAccessConfig({
      users: {
        "admin@company.com": {
          role: "admin",
        },
      },
    })
    const token = await signCfJwt("admin@company.com")
    const context = await browser.newContext({
      baseURL,
      extraHTTPHeaders: { "cf-access-jwt-assertion": token },
    })
    const page = await context.newPage()

    try {
      await page.goto("/")
      await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible()
      await expect(page).toHaveURL(/localhost:\d+\/$|127\.0\.0\.1:\d+\/$/)

      await expect(page.getByTestId("member-pill")).toHaveCount(0)
      await expect(page.getByTitle("Approvals & questions")).toBeVisible()
      await expect(page.getByLabel("Auto-approve level")).toBeVisible()

      await openSettingsMenu(page)
      const menu = page.getByRole("menu", { name: "Settings" })
      await expect(menu.getByRole("menuitem", { name: "Models" })).toBeVisible()
      await expect(menu.getByRole("menuitem", { name: /Command analysis/ })).toBeVisible()
      await expect(menu.getByText("Signed in via Cloudflare Access")).toBeVisible()
      await expect(menu.getByText("admin@company.com")).toBeVisible()
      await expect(menu.getByText("Admin", { exact: true })).toBeVisible()
      await expect(menu.getByText("Read-only Triage")).toHaveCount(0)
      await expect(menu.getByRole("menuitem", { name: "Sign out" })).toBeVisible()

      await page.route("**/cdn-cgi/access/logout", async (route) => {
        await route.fulfill({ status: 200, contentType: "text/html", body: "<h1>Logged out</h1>" })
      })
      await menu.getByRole("menuitem", { name: "Sign out" }).click()
      await expect(page).toHaveURL(/\/cdn-cgi\/access\/logout$/)
    } finally {
      await context.close()
    }
  })

  test("unauthorized Cloudflare Access email shows notice card with Sign out and no password input", async ({
    browser,
    baseURL,
  }) => {
    const token = await signCfJwt("stranger@company.com")
    const context = await browser.newContext({
      baseURL,
      extraHTTPHeaders: { "cf-access-jwt-assertion": token },
    })
    const page = await context.newPage()

    try {
      await page.goto("/")
      await expect(
        page.getByText("Account stranger@company.com is not authorized—ask an administrator to add your email"),
      ).toBeVisible()
      await expect(page.getByRole("link", { name: "Sign out" })).toHaveAttribute("href", "/cdn-cgi/access/logout")
      await expect(page.locator("#password")).toHaveCount(0)
      await expect(page).not.toHaveURL(/\/login$/)
    } finally {
      await context.close()
    }
  })

  test("missing Cloudflare Access JWT on tunnel request shows auth required notice with Sign out", async ({
    browser,
    baseURL,
  }) => {
    const context = await browser.newContext({
      baseURL,
      extraHTTPHeaders: { "cf-ray": "e2e-missing-jwt" },
    })
    const page = await context.newPage()

    try {
      await page.goto("/")
      await expect(page.getByText("Cloudflare Access authentication required")).toBeVisible()
      await expect(page.getByRole("link", { name: "Sign out" })).toHaveAttribute("href", "/cdn-cgi/access/logout")
      await expect(page.locator("#password")).toHaveCount(0)
      await expect(page).not.toHaveURL(/\/login$/)
    } finally {
      await context.close()
    }
  })

  test("local browser without CF headers still logs in via password as admin", async ({ page }) => {
    await page.goto("/")
    await expect(page).toHaveURL(/\/login$/)
    await page.fill("#password", PASSWORD)
    await page.getByRole("button", { name: /sign in/i }).click()
    await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible()

    await expect(page.getByTestId("member-pill")).toHaveCount(0)
    await expect(page.getByTitle("Approvals & questions")).toBeVisible()
    await expect(page.getByLabel("Auto-approve level")).toBeVisible()

    await openSettingsMenu(page)
    const menu = page.getByRole("menu", { name: "Settings" })
    await expect(menu.getByRole("menuitem", { name: "Models" })).toBeVisible()
    await expect(menu.getByRole("menuitem", { name: /Command analysis/ })).toBeVisible()
    await expect(menu.getByRole("menuitem", { name: "Sign out" })).toBeVisible()
  })
})
