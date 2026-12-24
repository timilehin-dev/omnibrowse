# OmniBrowse

An agent-native Chrome side-panel extension. Chat is the interface; your browser is the tool surface.

Ask in plain language. OmniBrowse reads the page, clicks, types, scrolls, switches tabs, and verifies the result through a typed tool layer. The agent loop runs in an offscreen document, so a run keeps going after you close the side panel.

## Features

- **Browser control** — semantic page snapshots, adaptive clicking, verified typing, scrolling, tab management, and post-action checks.
- **Durable runs** — the offscreen host owns the run, not the panel. Interrupted runs resume from a per-step checkpoint, and a run stopped at its step or spend budget continues from that checkpoint instead of restarting. Detached tasks that stop at budget get a Continue button too.
- **Memory and skills** — site-scoped memories with BM25 retrieval, plus reusable markdown skills. Automatic extraction is review-only: proposals are not saved until you approve them.
- **Schedules and tasks** — cron, intervals, one-shot jobs, optional catch-up after browser restart, and detached sub-tasks.
- **Safety** — per-site `allow / ask / block` policy, approval gates, an exfiltration guard, and a **Your turn** card for login, 2FA, or payment steps.
- **Power mode** — optional CDP tools for trusted input, uploads, `page_eval`, full-page screenshots, PDF, accessibility, response bodies, and emulation. Off by default; uploads, page evaluation, and response bodies have separate opt-in switches.
- **16 tools** — fifteen operation-style facades plus `finish`, covering page, tabs, CDP, network, storage, data, emulation, history, documents, extraction, memory, schedules, skills, system, and tasks. See [`docs/CAPABILITIES.md`](docs/CAPABILITIES.md).

## Install

### From a release zip

1. Download `omnibrowse-vX.Y.Z-full.zip` from [Releases](https://github.com/timilehin-dev/omnibrowse/releases/latest).
2. Unzip it. `manifest.json` must be at the folder root.
3. Open `chrome://extensions` and enable **Developer mode**.
4. Choose **Load unpacked** and select the unzipped folder.
5. Open the side panel from the toolbar.

The `-store.zip` is a reduced-permission build. It has no `debugger` permission and no Power mode.

### From source

```bash
npm ci
npm run build        # full build -> dist/
npm run build:store  # reduced-permission build -> dist-store/
```

Load `dist/` or `dist-store/` as an unpacked extension. Requires Chrome 116+.

## Configure

Open **Settings** in the side panel and add any OpenAI-compatible endpoint:

| Field | Notes |
|---|---|
| Base URL | For example `https://api.openai.com/v1` or `http://localhost:11434/v1` |
| API key | Stored in this browser profile's IndexedDB; never synced |
| Model | Free text; **Test & list models** queries `/models` |
| Tool calling | `Auto` uses native tools and falls back to the text protocol |
| Approvals | `Ask` gates irreversible actions; `Never ask` disables the gate |

API keys are not encrypted at rest. Use a dedicated key with a spending limit.

## Permissions and security

The full build installs 23 permissions, including `debugger`. The store build installs 18 and omits `debugger`.

Power mode is still a runtime gate: it is off by default, and every debugger-backed tool is refused until you enable it in **Settings → Capabilities**. Individual data tools (cookies, history, bookmarks, downloads, clipboard, page capture, storage) also have their own switches.

Page content is treated as untrusted data. The prompt tells the agent to report instructions found on a page rather than obey them, and risky actions stay behind policy gates. See [`docs/PRIVACY.md`](docs/PRIVACY.md) for the permission map.

Report vulnerabilities through [GitHub private vulnerability reporting](https://github.com/timilehin-dev/omnibrowse/security/advisories/new), not a public issue. See [`SECURITY.md`](SECURITY.md).

## Development

```bash
npm run typecheck    # strict TypeScript
npm run build        # full build
npm run build:store  # store build
npm run dev          # rebuild on change
npm test             # Node test suite
npm run verify       # typecheck + tool docs + fingerprint + builds + tests
npm run live-eval    # opt-in: load the extension in headless Chromium
npm run live-tasks   # opt-in: run real browser task fixtures
```

`npm run verify` is the release gate. It also checks that [`docs/TOOLS.md`](docs/TOOLS.md) matches the live tool registry and that the tool-surface fingerprint matches [`docs/fingerprint.json`](docs/fingerprint.json).

## Project layout

```
src/
  background/   service worker, tabs, RPC routes, CDP bridge
  content/      page bridge, snapshots, actions
  offscreen/    background host and agent loop
  runtime/      agent, scheduler, memory, skills, policy, prompts
  providers/    OpenAI-compatible streaming and text protocol
  tools/        tool registry, facades, schemas, handlers
  panel/        side-panel UI and views
  shared/       types, events, protocol
  lib/          IndexedDB, text, URL, cron helpers
```

## Known limits

- `chrome://` pages, the Chrome Web Store, and other extensions' pages cannot be scripted.
- Synthetic events are `isTrusted: false`; sites that reject them need Power mode.
- File inputs need Power mode (`DOM.setFileInputFiles`).
- A browser restart stops a run; schedules catch up on the next launch only when `catchUp: once` is set.
- Cost is estimated from your configured token prices, not billed by the provider.

## License

Apache-2.0. See [`LICENSE`](LICENSE).
