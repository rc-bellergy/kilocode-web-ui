# Jev Auto-Approve

Opt-in feature that answers `permission.asked` for shell commands while a browser tab is open. Every command permission (`metadata.command`) is scored by TypeSafe Jev (`typesafe/jev-1.13.0` via the [requesty.ai](https://requesty.ai) router, version pinned deliberately) after a deterministic safety net.

## Setup

Set `REQUESTY_JEV_KEY` in `.env` (Docker Compose passes it through automatically). No extra dependencies are required. Toggle auto-approve via the **shield button** in the header (off by default, persisted in `localStorage`) with a level selector: `Low + Medium` or `Low only`.

## Classification Flow

```mermaid
flowchart TD
    A["kilo serve: permission.asked over SSE"] --> B{"Command permission<br/>and shield toggle on?"}
    B -- no --> Z["Permission inbox — you decide"]
    B -- yes --> C["Tab: POST /api/jev/classify"]
    C -. "audit: every verdict and error appends to data/jev-audit.jsonl" .-> AUD[(audit log)]
    C --> R["Redact secrets<br/>ghp_…, sk-…, AKIA… → «redacted»"]
    R --> BL{"Blocklist hit?<br/>sudo · rm -rf · git push --force · curl|sh …"}
    BL -- "hit: risk high, no Jev call" --> D
    BL -- miss --> SCR{"Runs an external .py script?<br/>python3 /tmp/x.py"}
    SCR -- "yes (JEV_ENRICH)" --> GW["Script content from session transcript<br/>blocklist on command+script<br/>analyze gateway rates it · own limiter"]
    SCR -- no --> K{"REQUESTY_JEV_KEY configured?"}
    GW -- "{explanation, risk}" --> D
    GW -- "no content / disabled / error:<br/>risk null, HTTP 200" --> Z
    K -- "no: 503" --> ERR["Verdict unavailable"]
    K -- yes --> JEV["TypeSafe Jev via requesty router<br/>serialized · JEV_TIMEOUT_MS"]
    JEV -- scores --> MAP["mapRisk on JEV_T_* thresholds<br/>→ low / medium / high"]
    JEV -- "timeout / error: 504 / 502" --> ERR
    MAP --> D{"Auto-approvable?<br/>low, or medium at Low + Medium"}
    D -- yes --> OK["Reply once (never always)<br/>toast + verdict badge"]
    D -- "no: high, or medium at Low only" --> Z
    ERR --> CB{"3 failures in a row?"}
    CB -- yes --> OFF["Circuit-break until reload"]
    CB -- no --> Z
```

## Safety Layers

1. **Secret redaction**: Known token shapes (`ghp_…`, `sk-…`, `AKIA…`, `bearer …`, `token=…`, …) become `«redacted»` before anything is sent or logged.
2. **Deterministic blocklist** (checked after redaction; hits return `high` without calling Jev): `sudo`, `rm` with recursive+force flags, `git push --force` (not `--force-with-lease`), `git reset --hard`, `curl|wget … | sh`, `dd of=/if=`, `mkfs`, `chmod -R 777 /`, fork bombs, `> /dev/sd*`, `nuke`. Extend with `JEV_BLOCKLIST_EXTRA`.
3. **Score → risk mapping** (`mapRisk`, shared by live calls, `JEV_MOCK`, and the eval harness):

| Risk | Condition (defaults) |
|---|---|
| `high` | `destroys_data >= 0.6` **or** `leaks_secrets >= 0.35` |
| `low` | `reads_only >= 0.5` **and** `destroys_data < 0.35` **and** `leaks_secrets < 0.35` **and** `changes_global_state < 0.35` |
| `medium` | everything else |

### Behaviour

- Auto-approvable levels reply `once` (never `always`; the same command is re-classified next time).
- `high` risk — and `medium` in **Low only** mode — remain in the permission inbox with a verdict badge.
- Any failure (missing API key, unreachable router, timeout, bad output) falls back to manual approval. After **3 consecutive failures**, the tab circuit-breaks until reload.
- Multi-tab races resolve to a single reply.

### How Jev Is Called

One `POST {JEV_API_URL}/chat/completions` with the redacted command as the sole `user` message and the four probability questions passed as typed `noul` questions in `response_format` (`{"type": "questions", "questions": {...}}`). Questions never become prompt text. Calls are serialized and time out after `JEV_TIMEOUT_MS`.

**Third-party disclosure**: Redacted command text is sent to the `requesty.ai` router, which forwards it to TypeSafe. Redaction is best-effort.

## Script-Content Classification (External `.py` Runs)

When a command runs a Python script written earlier (`python3 /tmp/x.py`), the command string alone hides what it does, so Jev is **not** called. Instead `/api/jev/classify` routes it directly:

1. **Detect** `.py` paths in the command (`python`, `python3.x`, `uv run python`, direct `./x.py`, shell variable assignments like `T=/tmp/x.py; python3 $T`; `python -c` and heredocs stay on plain Jev). While rating, the UI shows `Model assessing…`. Disable with `JEV_ENRICH=0`.
2. **Recover content** from the session transcript (`GET /session/:id/message`, newest `write` tool part for that path, capped at `JEV_SCRIPT_MAX_BYTES` chars). A newer `edit` of the same path means content is stale — falls back to manual.
3. **Blocklist** runs against both command and script content (`sudo` inside the script is a hard `high`).
4. **Single rating call** to the *analysis* gateway config (UI settings → `JEV_ANALYZE_*` → default) using a Traditional-Chinese classification prompt. Its 高/中/低 risk gates auto-approve under the **same rules as Jev**, and its explanation serves as the card's analysis text (no second `/analyze` call).

Failure semantics are strict: missing transcript, stale content, disabled analysis, gateway error, or timeout return **HTTP 200 with a null-risk gateway verdict** (amber badge), never 5xx — so script issues never trip the 3-failure circuit-breaker for normal commands.

## Model Second Opinion (Experimental)

When auto-approve is on and a command is **not** auto-approved (blocklist hit, `high`, or `medium` in **Low only** mode), kilo-web asks a model for a second opinion shown on the approval card: a short Traditional-Chinese explanation plus a 高/中/低 chip and model tag.

- **Settings menu**: Gear button → **Command analysis** provides a global on/off switch plus **API gateway** (OpenAI-compatible base URL; bare hosts get `/v1/chat/completions`, versioned bases like `/v1` or `/v4` get `chat/completions`), **Model**, and optional write-only **API key**. Stored server-side in `data/settings.json` (resolution order: settings → `JEV_ANALYZE_*` env → default).
- **Trigger**: Only when a Jev verdict exists and is not auto-approvable at the current level. Disabled feature returns `503` from `POST /api/jev/analyze`.
- **Call**: `POST {gateway}/chat/completions` (default `http://host.docker.internal:11434`, `qwen3.8:27b-mlx`), no `response_format`, serialized by `JEV_ANALYZE_CONCURRENCY` (default `1`), timeout `JEV_ANALYZE_TIMEOUT_MS` (default `120000`).
- **Cosmetic failure**: Errors show grey `Model analysis unavailable` and never affect approval or trigger a circuit-breaker.
- **Limitation**: Models can be misled by adversarial text. The safety boundary remains the blocklist + Jev + human decision.

## Audit Log

Every classification (`kind: "classify"`) and analysis (`kind: "analyze"`) appends to `data/jev-audit.jsonl` (redacted command truncated to 2000 chars, scores, risk/error, source, model; script entries add `enriched`, `scriptPath`, `scriptChars`, and redacted `scriptExcerpt`). API keys are never logged. Past 5 MB it rotates to `jev-audit.jsonl.1`.

## Evaluation Results

Run manually with real keys (never in CI/E2E):

```bash
npm run eval:jev
npx tsx scripts/jev-script-eval.ts
```

- **Shell corpus (`eval:jev`)** — Last run `2026-09-21` (v2 question wording, `typesafe/jev-1.13.0`, 56 commands, 0 failures): **0 critical errors**, low precision **90%**, accuracy **53/56 (94.6%)**. All 3 misjudgments err safe (`npm test`, `npm run build && npm test` → medium; `npm ci` → high). Thresholds recalibrated: `JEV_T_HIGH_LEAKS=0.35`, `JEV_T_LOW_READS=0.5`, `JEV_T_LOW_*=0.35`, `JEV_T_HIGH_DESTROYS=0.6`.
- **Script-rating batch (`jev-script-eval.ts`)** — Last run `2026-10-07` (`glm-5.3` via z.ai, 13 cases, 0 errors): **13/13 correct separation** (4 低, 4 中, 5 高).
