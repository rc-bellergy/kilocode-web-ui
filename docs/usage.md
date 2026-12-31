# Usage Guide

## Signing In

- **Local / Admin**: Open `http://127.0.0.1:5050` (Docker) or `http://127.0.0.1:5173` (dev) and enter `KILO_WEB_PASSWORD`.
- **Team Members (Cloudflare Access)**: Open the Cloudflare Tunnel URL. Access is governed by `data/access.json` — see [Member Triage Mode](member-triage-mode.md).

## Dashboard & Projects

- **Multi-project switcher**: Switch between projects (worktrees) in the top bar. Each project shows its own session list.
- **Session status**: Real-time badges for `busy`, `retry`, and `offline` states across all connected `kilo serve` instances.
- **Create / delete sessions**: Start a new session in the selected project or delete existing sessions (members can only delete triage sessions they created).

## Chat & Composer

- **Streaming output**: Displays assistant text, reasoning blocks, tool call cards, attached files, subtasks, retries, and compaction markers.
- **Markdown rendering**: Rendered with `marked` and sanitized with `DOMPurify` against XSS.
- **Plan viewer**: Inline plan cards open in a dedicated viewer modal.
- **Agent & model selectors**: Pick agent mode and model in the composer; choices are remembered per browser.
- **Abort**: Stop a running agent at any time from the session view.

## Models & Favourites (`/models`)

Admins can open the **Models** page to browse providers and models and star favourites. Favourites are stored server-side in `data/favourites.json`, so they sync across devices. This page is hidden for `role: "member"`.

## Permissions & Questions

- **Permission inbox**: Pending requests from *any* connected VS Code window appear in the header inbox. Choose **Allow once**, **Always allow**, or **Reject** (with optional feedback).
- **Interactive questions**: When an agent asks clarifying questions (`question.asked`), the session displays a structured form supporting single/multi-select options and custom answers.
- **Jev auto-approve (optional)**: Admins can toggle the header shield button (`Low + Medium` / `Low only`) to auto-approve low-risk shell commands and `.py` scripts while the tab is open. See [Jev auto-approve](jev-auto-approve.md).

## Browser Notifications

While the tab is open, kilo-web provides:

- System notifications for permission requests, questions, and completed sessions (`?inbox=1` deep-link opens the permission inbox)
- Unread count badge in the document title
- Optional notification beep

## Settings Menu (Gear Icon)

- **Notifications**: Manage browser notification preferences.
- **Command analysis (Admin only)**: Toggle the model second opinion globally and configure the OpenAI-compatible **API gateway**, **Model**, and write-only **API key** (stored in `data/settings.json`). Only **Clear** removes a saved API key.
- **Session / Auth status**: Shows the Cloudflare Access identity notice for `cf-access` sessions and **Sign out** (redirects to `/cdn-cgi/access/logout` for Cloudflare Access sessions, or `/login` for password sessions).
