# OmniBrowse — Privacy Policy

**Last updated: 16 December 2026 · Version 0.3.0**

OmniBrowse is a local-first Chrome extension: an agent that drives your browser from a side-panel chat. This policy describes exactly what it stores, what leaves your machine, and how to get it all back.

## The short version

- **No account, no server, no tracking.** OmniBrowse collects nothing. There is no analytics, telemetry, crash reporting, or advertising of any kind — the code contacts only your model endpoint, MCP servers you add, and the pages or documents a task explicitly asks it to read (see [Network requests](#network-requests)).
- **Everything stays in this browser profile.** All data lives in your local IndexedDB and is readable only by this browser profile.
- **You can leave with all of it.** One button exports everything as a JSON file (excluding your API key); one button erases it. You can also forget a single site.

## Data we never have

Because there is no backend, the extension never has your browsing history, cookies, bookmarks, chat transcripts, or model API keys — unless you ask a tool to read them on this machine, in which case they stay on this machine.

## Data stored locally

All of the following is stored in the browser's IndexedDB, per browser profile:

| Data | Where | Notes |
|---|---|---|
| Chat transcripts, runs, jobs, detached tasks | `chats`, `messages`, `runs`, `jobs`, `tasks` | Your conversations and agent activity |
| Durable memories and learned skills | `memories`, `skills` | What the agent chose to remember; you save or dismiss each one |
| Site policies | `sites` | Per-host allow/ask/block rules you set |
| Oversized tool outputs | `artifacts` | Large results kept out of the transcript |
| Standing documents, plans, run checkpoints, page watches, triggers, audit trail, settings | `kv` | Agent's notes, run plans, redacted per-step checkpoints, watch definitions, event triggers, the redacted action log, and your provider settings |
| Provider settings | `kv` | Base URL, model name, and **API keys, stored only in this profile and never sent to anyone but the endpoint you configured** |

## Network requests

The extension initiates outbound requests to exactly three kinds of destination:

1. **Your model endpoint** (and optional fallback endpoints) — chat, completion, and embedding requests to your OpenAI-compatible provider. This includes your API key for that endpoint, in the form the provider's API expects.
2. **MCP servers you add** — their configured URLs, with the headers you supply.
3. **Pages and documents you ask the agent to read** — normal browser navigation, plus direct fetches made by the document tools (`web_search` queries `html.duckduckgo.com`, `document_fetch` / `http.fetch` download a URL the run asks for). These carry no API key and no conversation data beyond the query or URL itself.

If you have configured neither a model endpoint nor an MCP server, the agent does not run; no other destination is ever contacted.

The extension does **not** send page content, prompts, or results to any other destination.

## What the agent sees

When you ask the agent to use your browser, it reads the pages, tabs, cookies, history, or bookmarks **you point it at** and acts on them through your normal browser session. It treats page text as untrusted data, cannot enter credentials or payment details without an explicit instruction, and irreversible actions are gated by the approval policy you choose. What it reads stays in the conversation you own; nothing is retained by the extension after you export or erase it.

## Permissions (store build)

Each permission maps to a feature you can see; the store build requests the reduced set only:

- `tabs`, `activeTab`, `scripting`, `<all_urls>` — read and act on the pages you ask it to
- `storage`, `unlimitedStorage` — the local database above
- `sidePanel` — the chat panel
- `webNavigation` — know when a page navigates (element refs are invalidated by navigation)
- `alarms` — your scheduled jobs
- `notifications` — "run finished" alerts for unattended runs
- `contextMenus` — "ask the agent about this" on links and text
- `cookies` — the data tools can read cookies when you instruct them to
- `history`, `bookmarks` — search your own history and bookmarks when you ask
- `downloads` — save what a run produces
- `clipboardRead`, `clipboardWrite` — copy/paste as tool actions
- `offscreen` — the background host that keeps scheduled jobs and detached tasks running with the panel closed
- `idle` — detects browser idle state so idle-based event triggers can fire

## Your controls

- **Export everything** — Settings → Your data → Export data downloads all of the above as one JSON file.
- **Erase everything** — Settings → Your data → Erase all data wipes all of the above (your provider settings are kept so you are not logged out of your model provider).
- **Forget one site** — ask the agent to "forget everything about example.com". This removes that host's policy, scoped memories, pending suggestions and mentions in the standing documents. It does not touch chats or browser storage; ask for `site_clear` as well to erase cookies and site storage.
- **Deny a tool** — the Safety section lists per-site policies; any tool can be set to ask before it runs.

## Changes

We update this document when the extension's behaviour changes. The extension is distributed from the Chrome Web Store; the source of truth is this file in the release.

**Contact:** _[add your support address here]_
