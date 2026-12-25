# Testing

The repository has three test tiers plus manual Jev evaluation harnesses.

## 1. Unit Tests (Vitest)

Runs all unit tests under `server/test/` without needing a running `kilo serve` or network access:

```bash
npm run test:unit
```

Coverage includes:

- `access.test.ts` — `data/access.json` hot-reload, project path normalization, triage session registry & corruption handling
- `auth.test.ts` — password login, session cookies, rate limiting, `authMethod` and principal guards
- `cfAccess.test.ts` — Cloudflare Access JWKS verification, audience/issuer checks, tunnel header detection
- `fanout.test.ts` — multi-window manifest fan-out and SSE multiplexing
- `favourites.test.ts` — model favourites persistence
- `ipAllowlist.test.ts` — CIDR / IP allowlist parsing and enforcement
- `jev.test.ts` / `jev-enrich.test.ts` — secret redaction, blocklist, `mapRisk` thresholds, `.py` script enrichment, gateway fallback semantics
- `kilo.test.ts` — spawn/attach lifecycle and auto-recovery
- `proxy.test.ts` — proxy routing, member allowlists, directory verification, SSE filtering
- `settings.test.ts` — server-side settings & write-only API key handling
- `triageAgent.test.ts` — validates `agents/triage.md` frontmatter and permissions
- `triageGate.test.ts` — shell/wrapper/heredoc/variable parsing, mutation blocklist, project rules, Jev read-only gate

## 2. E2E Tests — Mocked `kilo` (Playwright)

Uses `e2e/mock-kilo-process.ts` with `playwright.config.ts` (mobile-sized viewport: `iPhone 13`, single worker, no retries).

```bash
npm run test:e2e
```

If `npm run dev` is already listening on port `3100`, run Playwright on a separate port to avoid collisions:

```bash
E2E_BACKEND_PORT=3200 E2E_BASE_URL=http://127.0.0.1:3200 npx playwright test
```

Run a single spec:

```bash
E2E_BACKEND_PORT=3200 E2E_BASE_URL=http://127.0.0.1:3200 npx playwright test e2e/member-triage.spec.ts
```

Specs in `e2e/`:

- `auth.spec.ts`, `member-auth.spec.ts` — password login, CF Access JWT auth, unauthorized & CF-required screens
- `dashboard.spec.ts`, `projects.spec.ts`, `chat.spec.ts`, `composer.spec.ts`, `abort.spec.ts` — core workflows
- `models.spec.ts` — model catalog and favourites
- `permissions.spec.ts`, `questions.spec.ts` — interactive approval and question flows
- `realtime.spec.ts`, `recovery.spec.ts`, `notify.spec.ts` — SSE reconnect, crash recovery, notifications
- `jev-approve.spec.ts`, `analysis-settings.spec.ts` — Jev auto-approve (with `JEV_MOCK` / `JEV_ANALYZE_MOCK`) and settings menu
- `member-triage.spec.ts` — member dashboard, view-only session mode, triage creation, permission gating

## 3. E2E Tests — Real `kilo serve` (Playwright)

Smoke suite under `e2e-real/` using `playwright.real.config.ts` (port `3210`). Runs against a **real** `kilo serve` spawned by the backend, consumes small amounts of model quota, and restarts real `kilo` processes.

> **Never part of `npm test`.** Run explicitly when verifying real CLI integration:

```bash
npm run test:real
```

## 4. Typecheck & Build Verification

```bash
npm run typecheck
npm run build
```

## 5. Jev Evaluation Harnesses (Manual, Live API)

Never run in CI or E2E. Requires real keys and network access.

- **Shell command corpus** (`scripts/jev-eval-corpus.jsonl`):

  ```bash
  npm run eval:jev
  ```

  Runs `scripts/jev-eval-run.ts` followed by `scripts/jev-eval-report.ts`. Acceptance gates: **0 critical errors** (expected high but auto-approved) and low precision ≥ 85%.

- **External `.py` script rating**:

  ```bash
  npx tsx scripts/jev-script-eval.ts
  ```

  Validates the analysis gateway prompt on command+script pairs (no requesty/Jev key required).

See [Jev auto-approve](jev-auto-approve.md#evaluation-results) for the latest recorded results.
