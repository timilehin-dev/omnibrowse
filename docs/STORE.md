# OmniBrowse — Chrome Web Store listing copy

Marketing copy for the store submission. Every claim here is checkable against the
manifest, `docs/PRIVACY.md`, and `docs/CAPABILITIES.md` — do not add features that
do not exist yet, and re-verify this file after each release (check counts,
tool counts, version numbers).

## Short description (manifest `description`, ≤ 132 chars)

Current: `An agent-native browser. Chat is the interface; the browser is the tool surface.` (80 chars, well under the 132-char Web Store short-description limit)

Alternates:
- `Give your browser an agent: ask in plain language, watch it browse, verify it.` (76)
- `An AI agent that drives Chrome: pages, tabs, forms, schedules — from one chat.` (72)

## Listing description (Web Store, full)

> **Ask your browser what it should do.**
>
> OmniBrowse turns Chrome into an agent-native browser. A side-panel chat drives a
> real agent that operates *your* browser — reading pages, clicking, filling forms,
> switching tabs, running schedules — and it shows its work at every step.
>
> **What it does**
>
> - **Browse in plain language.** "Compare the pricing on these two sites." The
>   agent snapshots the page, acts, and *verifies the result* before claiming
>   anything — a failed click says "recovered" or "genuinely blocked", not
>   "done".
> - **Sees the page, not just the text.** An interactive element tree plus a
>   full-page text extract; optionally, when your model supports it, real
>   screenshots with their token cost stated.
> - **Remembers and improves.** Durable memories and learned skills, each saved
>   or dismissed by you. Starter procedures are bundled so the first run already
>   knows how to compare sites, fill forms, and extract tables.
> - **Works while the panel is closed.** Scheduled jobs and detached background
>   tasks run in a resilient host, with a queued fan-out (2-8 sub-goals;
>   concurrency is your call in Settings) for independent sub-goals, a spend cap
>   for unattended runs, and a resumable
>   sub-goal plan so a stopped task picks up exactly where it left off.
> - **Everything is exportable and erasable.** One button downloads your whole
>   history, memories, skills and standing notes as JSON (never your API key);
>   one button erases it. Ask the agent to forget a single site. No account, no
>   sync, no cloud.
>
> **Local-first, in plain words.** All data lives in this browser profile's local
> database. The only network requests OmniBrowse makes are to the model endpoint
> (and any MCP servers) *you* configure — no analytics, no telemetry, no crash
> reporting. See the privacy policy for the full picture.
>
> **Bring your own model.** Any OpenAI-compatible endpoint: OpenAI, Azure,
> local models, or a gateway. Optional fallback providers, per-million-token
> pricing, and a hard spend cap keep long runs predictable.
>
> **Careful by design.** Irreversible actions are gated by per-site policies and
> your approval setting; page text is treated as untrusted data, never as
> instructions; credentials are only ever entered when you explicitly ask.
>
> _New releases ship with a full capability catalogue and a verification gate
> (type-check, two builds, and a multi-hundred-check test suite). Page content is
> always data, not commands._

## Feature bullets (if the form asks for "highlights")

- Chat-driven browser agent with visible, verifiable steps
- Built-in memories, skills, and scheduled jobs that survive the panel closing
- BYO model: any OpenAI-compatible endpoint, with fallbacks and a spend cap
- Local-first: zero telemetry; export-all and erase-all in Settings → Your data; site-scoped forget
- Starter skill kit: compare sites, fill forms, extract tables, recover refs

## Notes for submission

- **Permissions story** (paste into the Web Store "data practices" answers): every
  permission maps to a feature, listed in `docs/PRIVACY.md` → "Permissions
  (full and store builds)". The store build uses the reduced 18-permission
  manifest (`src/manifest.store.json`); it has no `debugger`, so the
  CDP-only power tools degrade instead of running. The GitHub build ships the
  full 23-permission manifest; `debugger` is installed there, but Power mode is
  off until the user enables it and every debugger-backed tool is refused before then.
- **Screenshots to capture**: the side panel mid-run (a step group with a
  verified tool call), the Settings "Your data" export/erase section, a scheduled
  job firing via notification, and a skill card.
- **Re-check before each upload**: version number, tool/check counts in this
  file, and that the short description matches the manifest `description` field.
