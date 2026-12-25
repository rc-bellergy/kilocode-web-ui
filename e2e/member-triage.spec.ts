import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test"
import { BACKEND_URL, control, mockState } from "./mock-kilo-process"
import {
  PROJECT_A,
  PROJECT_B,
  clearAccessConfig,
  createMockSession,
  login,
  resetMock,
  signCfJwt,
  writeAccessConfig,
} from "./helpers"

const ALICE = "cs-alice@company.com"
const BOB = "cs-bob@company.com"

async function createCfContext(browser: Browser, baseURL: string | undefined, email: string) {
  const token = await signCfJwt(email)
  return browser.newContext({
    baseURL,
    extraHTTPHeaders: { "cf-access-jwt-assertion": token },
  })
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

async function adminLoginCookie(request: APIRequestContext): Promise<string> {
  const res = await request.post(`${BACKEND_URL}/api/auth/login`, {
    data: { password: "kilo" },
  })
  if (!res.ok()) throw new Error(`adminLoginCookie failed: ${res.status()}`)
  return res.headers()["set-cookie"].split(";")[0]
}

async function sendAdminPrompt(request: APIRequestContext, sessionID: string, text: string): Promise<void> {
  const cookie = await adminLoginCookie(request)
  const res = await request.post(`${BACKEND_URL}/api/kilo/session/${sessionID}/prompt_async`, {
    headers: { cookie },
    data: { parts: [{ type: "text", text }] },
  })
  if (!res.ok()) throw new Error(`sendAdminPrompt failed: ${res.status()} ${await res.text()}`)
}

async function installPermissionCardWatcher(page: Page): Promise<void> {
  await page.evaluate(() => {
    const win = window as unknown as { __sawPermissionCard?: boolean }
    win.__sawPermissionCard = document.body.innerText.includes("Agent needs approval")
    const obs = new MutationObserver(() => {
      if (document.body.innerText.includes("Agent needs approval")) {
        win.__sawPermissionCard = true
      }
    })
    obs.observe(document.body, { childList: true, subtree: true, characterData: true })
  })
}

test.beforeEach(async () => {
  await resetMock()
  clearAccessConfig()
})

test.afterEach(async () => {
  clearAccessConfig()
})

test.describe("Member dashboard, view-only session mode, and triage gate E2E", () => {
  test("project selector adapts for 0, 1, and multiple allowed projects", async ({ browser, baseURL }) => {
    // 0 projects -> empty state & disabled New session
    writeAccessConfig({
      defaultMemberAgent: "triage",
      users: {
        [ALICE]: { role: "member", projects: [], agents: ["triage"] },
      },
    })
    let ctx = await createCfContext(browser, baseURL, ALICE)
    let page = await ctx.newPage()
    try {
      await page.goto("/")
      await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible()
      await expect(page.getByText(/no projects assigned to your account/i)).toBeVisible()

      await page.goto("/sessions")
      await expect(page.getByRole("heading", { name: "Sessions" })).toBeVisible()
      await expect(page.getByTestId("project-badge")).toHaveCount(0)
      await expect(page.getByTitle("Active project")).toHaveCount(0)
      await expect(page.getByRole("button", { name: "New session" })).toBeDisabled()
      await expect(page.getByText(/no projects/i)).toBeVisible()
    } finally {
      await ctx.close()
    }

    // 1 project -> static project badge, no select dropdown, no PROJECT_B
    writeAccessConfig({
      defaultMemberAgent: "triage",
      users: {
        [ALICE]: { role: "member", projects: [PROJECT_A], agents: ["triage"] },
      },
    })
    ctx = await createCfContext(browser, baseURL, ALICE)
    page = await ctx.newPage()
    try {
      await page.goto("/")
      await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible()
      await expect(page.locator(`a[data-project-worktree="${PROJECT_A}"]`)).toBeVisible()
      await expect(page.getByText("project-b")).toHaveCount(0)
      await page.locator(`a[data-project-worktree="${PROJECT_A}"]`).click()

      await expect(page.getByRole("heading", { name: "Sessions" })).toBeVisible()
      await expect(page.getByTestId("project-badge")).toHaveText("project-a")
      await expect(page.getByTitle("Active project")).toHaveCount(0)
      await expect(page.getByRole("button", { name: "New session" })).toBeEnabled()
      await expect(page.getByText("project-b")).toHaveCount(0)
    } finally {
      await ctx.close()
    }

    // >1 projects -> interactive <select> switcher
    writeAccessConfig({
      defaultMemberAgent: "triage",
      users: {
        [ALICE]: { role: "member", projects: [PROJECT_A, PROJECT_B], agents: ["triage"] },
      },
    })
    ctx = await createCfContext(browser, baseURL, ALICE)
    page = await ctx.newPage()
    try {
      await page.goto("/")
      await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible()
      await page.locator(`a[data-project-worktree="${PROJECT_A}"]`).click()

      await expect(page.getByRole("heading", { name: "Sessions" })).toBeVisible()
      await expect(page.getByTestId("project-badge")).toHaveCount(0)
      const select = page.getByTitle("Active project")
      await expect(select).toBeVisible()
      await expect(select).toHaveValue(PROJECT_A)
      await select.selectOption(PROJECT_B)
      await expect(select).toHaveValue(PROJECT_B)
      await expect(page.getByText(PROJECT_B)).toBeVisible()
    } finally {
      await ctx.close()
    }
  })

  test("dashboard shows dev, colleague triage, and own sessions with operate-own Delete gating", async ({
    browser,
    baseURL,
  }) => {
    writeAccessConfig({
      defaultMemberAgent: "triage",
      users: {
        [ALICE]: { role: "member", projects: [PROJECT_A], agents: ["triage"] },
        [BOB]: { role: "member", projects: [PROJECT_A], agents: ["triage"] },
      },
    })

    const sesDev = await createMockSession(PROJECT_A)
    const sesBob = await createTriageSessionAs(BOB, PROJECT_A)
    const sesAlice = await createTriageSessionAs(ALICE, PROJECT_A)

    const ctx = await createCfContext(browser, baseURL, ALICE)
    const page = await ctx.newPage()
    try {
      await page.goto("/")
      await page.locator(`a[data-project-worktree="${PROJECT_A}"]`).click()
      await expect(page.getByRole("heading", { name: "Sessions" })).toBeVisible()

      const devRow = page.locator("li", { has: page.locator(`a[href="/session/${sesDev}"]`) })
      const bobRow = page.locator("li", { has: page.locator(`a[href="/session/${sesBob}"]`) })
      const aliceRow = page.locator("li", { has: page.locator(`a[href="/session/${sesAlice}"]`) })

      await expect(devRow).toBeVisible()
      await expect(bobRow).toBeVisible()
      await expect(aliceRow).toBeVisible()

      await expect(devRow.getByText("dev", { exact: true })).toBeVisible()
      await expect(bobRow.getByText(BOB, { exact: false })).toBeVisible()
      await expect(aliceRow.getByText(ALICE, { exact: false })).toBeVisible()
      await expect(aliceRow.getByText(/you/i)).toBeVisible()

      await expect(devRow.getByTitle("Delete session")).toHaveCount(0)
      await expect(bobRow.getByTitle("Delete session")).toHaveCount(0)
      await expect(aliceRow.getByTitle("Delete session")).toBeVisible()

      // Member owner filter labels own email with (you) and filters rows accurately.
      const ownerSelect = page.getByLabel("Filter by owner")
      await expect(ownerSelect.locator(`option[value="${ALICE}"]`)).toHaveText(`${ALICE} (you)`)
      await ownerSelect.selectOption(ALICE)
      await expect(aliceRow).toBeVisible()
      await expect(bobRow).toHaveCount(0)
      await expect(devRow).toHaveCount(0)
    } finally {
      await ctx.close()
    }
  })

  test("deep-linking dev and colleague sessions stays view-only, locks inline tools, streams live, and opens plans", async ({
    browser,
    baseURL,
    request,
  }) => {
    writeAccessConfig({
      defaultMemberAgent: "triage",
      users: {
        [ALICE]: { role: "member", projects: [PROJECT_A, PROJECT_B], agents: ["triage"] },
        [BOB]: { role: "member", projects: [PROJECT_A], agents: ["triage"] },
      },
    })

    const sesDev = await createMockSession(PROJECT_A)
    await sendAdminPrompt(request, sesDev, "+SUGGEST +PLAN +Q")
    await expect.poll(async () => (await mockState()).questions.length, { timeout: 15_000 }).toBe(1)

    const sesBob = await createTriageSessionAs(BOB, PROJECT_A)
    await control("/__control/append-message", { sessionID: sesBob, text: "Bob triage notes" })

    const ctx = await createCfContext(browser, baseURL, ALICE)
    const page = await ctx.newPage()
    try {
      // Delay sessionInfo to prove member deep-link defaults to view-only before access resolves.
      let releaseInfo!: () => void
      let markInfoContinued!: () => void
      const infoHold = new Promise<void>((resolve) => {
        releaseInfo = resolve
      })
      const infoContinued = new Promise<void>((resolve) => {
        markInfoContinued = resolve
      })
      const isDevSessionRoute = (url: URL) => url.pathname === `/api/kilo/session/${sesDev}`
      await page.route(isDevSessionRoute, async (route) => {
        await infoHold
        await route.continue()
        markInfoContinued()
      })

      await page.goto(`/session/${sesDev}`)
      await expect(page.getByTestId("view-only-banner")).toHaveText("View-only · developer session")
      await expect(page.locator("textarea")).toHaveCount(0)
      await expect(page.getByRole("button", { name: "Send" })).toHaveCount(0)
      await expect(page.getByRole("button", { name: "Abort" })).toHaveCount(0)
      await expect(page.getByTitle("Agent mode")).toHaveCount(0)
      await expect(page.getByTitle("Model")).toHaveCount(0)
      await expect(page.getByRole("button", { name: "Submit" })).toHaveCount(0)
      await expect(page.getByRole("button", { name: "Dismiss" })).toHaveCount(0)

      releaseInfo()
      await infoContinued
      await page.unroute(isDevSessionRoute)

      await expect(page.locator('header[data-sse-state="connected"]')).toBeVisible({ timeout: 15_000 })
      await expect(page.getByTestId("view-only-banner")).toHaveText("View-only · developer session")
      await expect(page.getByText("working")).toBeVisible()
      await expect(page.locator("textarea")).toHaveCount(0)
      await expect(page.getByRole("button", { name: "Send" })).toHaveCount(0)
      await expect(page.getByRole("button", { name: "Abort" })).toHaveCount(0)
      await expect(page.getByTitle("Agent mode")).toHaveCount(0)
      await expect(page.getByTitle("Model")).toHaveCount(0)

      // Pending question renders read-only options with no Submit/Dismiss buttons.
      const questionCard = page.getByTestId("question-tool-card")
      await expect(questionCard).toBeVisible()
      await expect(questionCard.getByText("PostgreSQL (Recommended)")).toBeVisible()
      await expect(questionCard.getByText("SQLite")).toBeVisible()
      await expect(page.getByRole("button", { name: "Submit" })).toHaveCount(0)
      await expect(page.getByRole("button", { name: "Dismiss" })).toHaveCount(0)

      // Suggest tool buttons render disabled.
      const suggestCard = page.getByTestId("suggest-tool-card")
      await expect(suggestCard).toBeVisible()
      const suggestButtons = suggestCard.getByTestId("suggest-action")
      await expect(suggestButtons).toHaveCount(2)
      await expect(suggestButtons.nth(0)).toBeDisabled()
      await expect(suggestButtons.nth(1)).toBeDisabled()

      // Live streaming updates appear in the view-only transcript.
      const msgID = "msg_zzzzzzzzzzzz_live01"
      await control("/__control/event", {
        directory: PROJECT_A,
        type: "message.updated",
        properties: {
          sessionID: sesDev,
          info: {
            id: msgID,
            sessionID: sesDev,
            role: "assistant",
            time: { created: Date.now() },
            parentID: "",
            modelID: "mock-tiny",
            providerID: "mock-provider",
            mode: "code",
            agent: "code",
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          },
        },
      })
      await control("/__control/event", {
        directory: PROJECT_A,
        type: "message.part.updated",
        properties: {
          sessionID: sesDev,
          part: {
            id: "prt_zzzzzzzzzzzz_live01",
            sessionID: sesDev,
            messageID: msgID,
            type: "text",
            text: "Live streamed update for Alice",
          },
        },
      })
      await expect(page.getByText("Live streamed update for Alice")).toBeVisible()

      // Plan viewer remains usable for members on developer sessions.
      await page.getByTestId("plan-card").getByRole("button", { name: "View plan" }).click()
      const viewer = page.getByTestId("plan-viewer")
      await expect(viewer).toBeVisible()
      await expect(viewer.getByText("Mock plan")).toBeVisible()
      await expect(viewer.getByText("First step")).toBeVisible()
      await page.keyboard.press("Escape")
      await expect(viewer).toHaveCount(0)

      // Deep-link colleague triage session shows creator email in view-only banner.
      await page.goto(`/session/${sesBob}`)
      await expect(page.getByTestId("view-only-banner")).toHaveText(`View-only · created by ${BOB}`)
      await expect(page.getByText("Bob triage notes")).toBeVisible()
      await expect(page.locator("textarea")).toHaveCount(0)
      await expect(page.getByRole("button", { name: "Send" })).toHaveCount(0)
      await expect(page.getByRole("button", { name: "Abort" })).toHaveCount(0)
      await expect(page.getByTitle("Agent mode")).toHaveCount(0)
      await expect(page.getByTitle("Model")).toHaveCount(0)

      // Deep-link into a session belonging to a non-default project (PROJECT_B)
      // still passes ?directory=PROJECT_B when opening the plan viewer.
      const sesDevB = await createMockSession(PROJECT_B)
      await sendAdminPrompt(request, sesDevB, "+PLAN")
      await expect.poll(async () => (await mockState()).statuses[sesDevB], { timeout: 15_000 }).toBeUndefined()

      await page.goto(`/session/${sesDevB}`)
      await expect(page.getByTestId("plan-card")).toBeVisible()
      const [fileReq] = await Promise.all([
        page.waitForRequest((req) => new URL(req.url()).pathname === "/api/kilo/file/content"),
        page.getByTestId("plan-card").getByRole("button", { name: "View plan" }).click(),
      ])
      expect(new URL(fileReq.url()).searchParams.get("directory")).toBe(PROJECT_B)
      await expect(page.getByTestId("plan-viewer").getByText("Mock plan")).toBeVisible()
    } finally {
      await ctx.close()
    }
  })

  test("own triage session supports composer and questions while triageGate auto-approves reads and rejects mutations without popups", async ({
    browser,
    baseURL,
  }) => {
    writeAccessConfig({
      defaultMemberAgent: "triage",
      users: {
        [ALICE]: { role: "member", projects: [PROJECT_A], agents: ["triage"] },
      },
    })

    const ctx = await createCfContext(browser, baseURL, ALICE)
    const page = await ctx.newPage()
    try {
      await page.goto("/")
      await page.locator(`a[data-project-worktree="${PROJECT_A}"]`).click()
      await expect(page.getByRole("heading", { name: "Sessions" })).toBeVisible()
      await page.getByRole("button", { name: "New session" }).click()
      await expect(page).toHaveURL(/\/session\/ses_/)
      const sesAlice = page.url().split("/").pop()!

      await expect(page.getByRole("button", { name: "Send" })).toBeVisible()
      await expect(page.locator("textarea")).toBeVisible()
      await expect(page.getByTitle("Agent mode")).toHaveCount(0)
      await expect(page.getByTitle("Model")).toHaveCount(0)
      await expect(page.getByTestId("view-only-banner")).toHaveCount(0)
      await expect(page.locator('header[data-sse-state="connected"]')).toBeVisible({ timeout: 15_000 })

      await installPermissionCardWatcher(page)

      // Alice answers her own session's +Q clarifying question.
      await page.fill("textarea", "check db +Q")
      await page.getByRole("button", { name: "Send" }).click()
      await expect(page.getByTestId("question-item")).toBeVisible({ timeout: 15_000 })
      await page.getByLabel("PostgreSQL (Recommended)").check()
      await page.getByRole("button", { name: "Submit" }).click()
      await expect(page.getByText("Mock reply: done.")).toBeVisible({ timeout: 20_000 })
      const afterQ = await mockState()
      expect(afterQ.questionReplies).toHaveLength(1)
      expect(afterQ.questionReplies[0].answers).toEqual([["PostgreSQL (Recommended)"]])

      // Read-only ssh command -> triageGate auto-replies once with zero popup.
      const roPerm = await control<{ id: string }>("/__control/permission", {
        sessionID: sesAlice,
        directory: PROJECT_A,
        permission: "bash",
        metadata: { command: 'ssh prod "tail -n 50 /var/log/app.log"' },
      })
      await expect
        .poll(async () => (await mockState()).replies.find((r) => r.requestID === roPerm.id), { timeout: 15_000 })
        .toMatchObject({ requestID: roPerm.id, reply: "once" })

      // Dangerous ssh restart command -> triageGate auto-rejects with zero popup.
      const restartPerm = await control<{ id: string }>("/__control/permission", {
        sessionID: sesAlice,
        directory: PROJECT_A,
        permission: "bash",
        metadata: { command: 'ssh prod "systemctl restart app"' },
      })
      await expect
        .poll(async () => (await mockState()).replies.find((r) => r.requestID === restartPerm.id), { timeout: 15_000 })
        .toMatchObject({
          requestID: restartPerm.id,
          reply: "reject",
          message: expect.stringContaining("Blocked by read-only triage mode"),
        })

      // +PERM (rm -rf) during live turn -> triageGate auto-rejects with zero popup and turn finishes.
      await page.fill("textarea", "try cleanup +PERM")
      await page.getByRole("button", { name: "Send" }).click()
      await expect
        .poll(
          async () =>
            (await mockState()).replies.find(
              (r) =>
                r.requestID !== roPerm.id &&
                r.requestID !== restartPerm.id &&
                r.reply === "reject" &&
                (r.message ?? "").includes("Blocked by read-only triage mode"),
            ),
          { timeout: 15_000 },
        )
        .toBeTruthy()
      await expect(page.getByText("Mock reply: done.")).toHaveCount(2, { timeout: 20_000 })

      const sawPopup = await page.evaluate(
        () => (window as unknown as { __sawPermissionCard?: boolean }).__sawPermissionCard ?? false,
      )
      expect(sawPopup).toBe(false)
      await expect(page.getByText("Agent needs approval")).toHaveCount(0)
    } finally {
      await ctx.close()
    }
  })

  test("admin opening a triage session sees transcript and can follow up locked to triage without mode/model selectors", async ({
    browser,
    baseURL,
    page,
  }) => {
    writeAccessConfig({
      defaultMemberAgent: "triage",
      users: {
        [ALICE]: { role: "member", projects: [PROJECT_A], agents: ["triage"] },
      },
    })

    // Alice creates and sends an initial message in ses_alice.
    const aliceCtx = await createCfContext(browser, baseURL, ALICE)
    const alicePage = await aliceCtx.newPage()
    let sesAlice = ""
    try {
      await alicePage.goto("/")
      await alicePage.locator(`a[data-project-worktree="${PROJECT_A}"]`).click()
      await alicePage.getByRole("button", { name: "New session" }).click()
      await expect(alicePage).toHaveURL(/\/session\/ses_/)
      sesAlice = alicePage.url().split("/").pop()!
      await expect(alicePage.locator('header[data-sse-state="connected"]')).toBeVisible({ timeout: 15_000 })
      await alicePage.fill("textarea", "hello from alice")
      await alicePage.getByRole("button", { name: "Send" }).click()
      await expect(alicePage.getByText("Mock reply: done.")).toBeVisible({ timeout: 20_000 })
    } finally {
      await aliceCtx.close()
    }

    // Admin opens ses_alice directly with a pre-existing "code" agent pick in localStorage.
    await login(page)
    await page.evaluate(() => localStorage.setItem("kilo-web.agent", "code"))
    await page.goto(`/session/${sesAlice}`)
    await expect(page.getByText("hello from alice")).toBeVisible()
    await expect(page.getByText("Mock reply: done.")).toBeVisible()
    await expect(page.locator("textarea")).toBeVisible()
    await expect(page.getByRole("button", { name: "Send" })).toBeVisible()
    await expect(page.getByTitle("Agent mode")).toHaveCount(0)
    await expect(page.getByTitle("Model")).toHaveCount(0)
    await expect(page.getByTestId("view-only-banner")).toHaveCount(0)

    await page.fill("textarea", "admin follow-up")
    await page.getByRole("button", { name: "Send" }).click()
    await expect(page.getByText("Mock reply: done.")).toHaveCount(2, { timeout: 20_000 })

    const { prompts } = await mockState()
    const last = prompts.at(-1)!
    expect(last.sessionID).toBe(sesAlice)
    expect(last.body.agent).toBe("triage")
  })
})
