# OmniBrowse

An agent-native Chrome side panel. Chat is the interface; the browser is the tool surface.

You ask in plain language. A model reads the page, clicks, types, scrolls, switches tabs, and verifies its own work through a typed tool layer that this extension owns.

```
load dist/ → open the side panel → paste an OpenAI-compatible endpoint + key → ask for something
```

---

## What works today (P0–P8)

The full surface is implemented: **16 model-facing tools** across 15 groups. Fifteen operation-style facades (`page`, `tabs`, `cdp`, `network`, `storage`, `data`, `emulation`, `history`, `documents`, `extract`, `memory`, `schedule`, `skill`, `system`, `task`) take an `op`, backed by 95 handler-level capabilities that remain callable by their old names as dispatch aliases. `finish` stays a direct tool because it commits the run.

- **Explicit finish** — a run ends through the `finish` tool, not prose: a summary, at least one observed evidence item, a confidence level and optional next steps/artifacts. It is persisted as `Run.report`, replaces the draft answer with a concise summary (plus artifact names) in the chat and shows as a full Outcome card in the exported report. A prose-only answer still closes the run, but is recorded as low confidence; a prose turn that clearly announces a next action ("I'll click Save now") gets one continuation nudge first, so an unfinished task is not mistaken for a final answer.
- **Safety** — per-site `allow / ask / block` enforced in the service worker before any capability runs; outbound channels (clipboard, downloads, cookie writes) gated for unattended runs; schedules auto-pause after three consecutive failures. A login, 2FA or payment step can pause the run with a **Your turn** card: the user completes it in the tab and resumes, and no credential or code is stored or sent through the agent.
- **Autonomy (P4)** — the agent loop runs in an offscreen document, so runs survive closing the side panel. Five-field cron with timezone support, intervals and one-shot schedules through `chrome.alarms`, catch-up for runs missed while Chrome was closed, detached tasks and subagents via `task_*`, desktop notifications, and an autonomy policy for unattended runs.
- **Memory (P5)** — BM25 retrieval over IndexedDB with scope boosting and recency decay. `memory_write/search/list/delete`; site-scoped facts surface automatically in the prompt. After a finished run, **post-run memory extraction** digests the chat and proposes a handful of durable memories (preferences, entities, site quirks) as a review card — nothing is stored until you save it. Toggle it off in Settings → Agent.
- **Skills (P6)** — markdown procedures with frontmatter, progressive disclosure (the index costs a few hundred tokens, bodies load on demand), `skill_learn` distils a run into a reusable procedure, and a sandboxed page runs skill code with no `chrome.*` access. The sandbox is an isolated blank origin: it has **no page DOM and no network** of its own, so skill code reaches the viewed page only through the proxied `call(tool, args)` helper — and that helper resolves with the tool's **full outcome**, so read page text via `call("page_text")` and inspect the returned `.content` / `.data` (not `document`). A skill that probes `document`/`page` globals, or forgets a final `return`, yields an empty result; `skill_run` now points out exactly that when it does.
- **Power tier (P7)** — CDP through `chrome.debugger`: trusted input, file upload, `page_eval`, full-page screenshots, accessibility tree, PDF, network bodies, emulation. Plus cookies, history, bookmarks, downloads, reading list, `declarativeNetRequest` blocking, and MHTML capture. **Power mode is off by default.** The full build installs the `debugger` permission, but no debugger-backed tool runs until Power mode is enabled in Settings → Capabilities. Data tools also have independent toggles.
- **Interface (P8)** — Jobs view (schedules + tasks), artifacts browser, onboarding, export/import, cost accounting. The chat is deliverable-only by default: tool steps, intermediate reasoning and the live journal stay internal. Turn on **Settings → Agent → Show agent activity** to inspect them; the exported run report always keeps the full detail.
- **Perception, action, loop hardening (P0–P3)** — as before: adaptive clicking, verified typing, per-step tool groups, approval gates, history. Actions accept a semantic locator (`role`, `name`, `text`) as well as a ref, and clear intent words (network requests, accessibility, cookies, viewport) auto-mount the matching advanced group. `page_snapshot` points at `page_node` and `page_attrs` for detail.

The full intended surface is catalogued in [`docs/CAPABILITIES.md`](docs/CAPABILITIES.md). The redesigned sidebar Agentic Desk, and the honest answer to the agent's own limitations list, are in [`docs/DESK.md`](docs/DESK.md).

The agent loop runs in the **offscreen host**, not the panel. The panel is a view that publishes `run.start` requests; the host owns every `AgentSession`, so runs, schedules and detached tasks keep going with the panel closed. If the host is ever lost, the transcript and a redacted per-step checkpoint are durable: the next host boot resumes any run still marked `running` from its committed step (without re-running the last successful tool), and an interrupted tool's outcome is surfaced to the model as *unknown — re-observe*.

---

## Install

### From a GitHub release (no build)

1. Download the latest `omnibrowse-vX.Y.Z-full.zip` from [Releases](https://github.com/timilehin-dev/omnibrowse/releases).
2. Unzip it. The zip contains `manifest.json`, the built JavaScript and the icons at its root.
3. Open `chrome://extensions`, enable **Developer mode**.
4. **Load unpacked** → select the unzipped folder.
5. Click the toolbar icon to open the side panel.

The full build can use Power mode after you opt in. A `-store.zip` is also published: it has a reduced permission set, no `debugger` permission, and the CDP power tools degrade instead of running.

### From source

```bash
npm ci
npm run build        # full build → dist/
npm run build:store  # reduced-permission build → dist-store/
```

Then load `dist/` (or `dist-store/`) as an unpacked extension. Requires Chrome 116+. There are no runtime dependencies and no bundler at runtime: `dist/` is plain ES modules plus one IIFE content script.

### What Chrome asks for

The full build declares 23 install-time permissions, including `debugger`; Chrome shows the debugging warning at install. Power mode is still off until you enable it, and every debugger-backed tool is refused until then. The store build declares 18 permissions and has no Power mode. See [`docs/PRIVACY.md`](docs/PRIVACY.md) for the feature-to-permission map.

### Offline install

`npm ci` needs registry access the first time. For an offline machine, `npm run vendor` extracts the pinned toolchain (TypeScript, esbuild, `@types/chrome`) from the local npm cache. There are no runtime dependencies.

---

## Configure

Open **Settings** in the panel.

| Field | Notes |
|---|---|
| Base URL | `https://api.openai.com/v1`, `http://localhost:11434/v1`, any compatible endpoint. `/chat/completions` is appended for you. |
| API key | Stored in this profile's IndexedDB. Never synced. Not encrypted at rest. |
| Model | Free text. **Test & list models** populates suggestions from `/models`. |
| Tool calling | `Auto` uses native tools and falls back to the text protocol on rejection. |
| Max steps | Hard ceiling per run. |
| Approvals | `Ask` gates irreversible actions; `Never ask` disables the gate. |
| Show agent activity | Off by default. Reveals tool steps, intermediate reasoning and the live journal; the final answer stays concise either way. |

### Capabilities and Power mode

Settings → Capabilities is the runtime consent layer. Turning a capability off refuses the matching tools even when the manifest still declares the permission, so a tool cannot quietly use a capability you disabled.

| Capability | Default | What it unlocks |
|---|---|---|
| Power mode | **off** | Enables the debugger-backed tools in the full build |
| Trusted input | on when Power is on | `page_trusted_click` |
| Page evaluation | **off** | `page_eval` — arbitrary JavaScript in the page |
| File upload | **off** | `page_upload` |
| Full-page screenshot | on when Power is on | `page_fullshot` (and the scanned-PDF image fallback) |
| PDF export | on when Power is on | `page_pdf` |
| Accessibility tree | on when Power is on | `page_ax` |
| Response bodies | **off** | `net_inspect` bodies |
| Emulation | on when Power is on | `emulate` / `emulate_reset` |
| Site storage, cookies, history, bookmarks, downloads, clipboard, page capture | on | The matching data tools; turn any of them off to refuse that tool |

Power mode is not available in the store build. Disabling Power mode refuses every debugger-backed tool at runtime; the full build keeps the install-time grant, so no permission prompt is needed when you re-enable it. If the grant is removed outside OmniBrowse, reopening Settings turns Power mode off.

### Tool calling modes

- **Native** — standard `tools` / `tool_calls`. Best behaviour.
- **Text protocol** — tool schemas are rendered into the prompt and the model replies with a fenced JSON block:

  ```json
  {"tool": "page_snapshot", "args": {"mode": "interactive"}}
  ```

  Use this for local models or endpoints that reject `tools`. `Auto` picks it after the first rejection and remembers per endpoint+model for the session.

---

## The core tools

These 19 are the core page and tab tools, called through the `page` and `tabs` facades (the old names remain dispatch aliases). The full model-facing surface is **16 tools across 15 groups** — fifteen operation-style facades covering page, tabs, CDP, network, storage, data, emulation, history, documents, extraction, memory, schedules and triggers, skills, system discovery and detached tasks, plus the direct `finish` tool. Capabilities load on demand via `toolbox_load`. Oversized tool results are moved out of the transcript into internal artifacts and read back with `artifact_read`. The complete catalogue is in [`docs/CAPABILITIES.md`](docs/CAPABILITIES.md).

| Tool | Effect | What it is for |
|---|---|---|
| `page_snapshot` | read | Numbered tree of interactive elements and text blocks |
| `page_text` | read | Readable text of the page or a container |
| `page_find` | read | Locate elements by text, CSS selector or ARIA role |
| `page_attrs` | read | Attributes, computed style, box and text of one element |
| `page_wait` | read | Wait for text, selector, ref, URL or network idle |
| `page_screenshot` | read | Capture the tab for the user |
| `page_frames` | read | List iframes and their frame ids |
| `page_click` | write | Click a ref or `role`/`name`/`text` locator; picks a reachable point, survives sticky headers, recovers replaced refs, reports the effect |
| `page_type` | write | Type into a field by ref or locator (React-safe native setter) |
| `page_press` | write | Key press with modifiers |
| `page_scroll` | write | Scroll page or container |
| `page_select` | write | Choose a `<select>` option by value or label, by ref or locator |
| `page_hover` | write | Reveal hover-only controls, by ref or locator |
| `tab_list` | read | Open tabs with ids |
| `tab_new` | write | Open a tab |
| `tab_switch` | write | Activate a tab and focus its window |
| `tab_close` | destructive | Close a tab — always gated |
| `navigate` | write | Go to a URL and wait for load |

---

## How a failing action behaves

Every mutating tool tries to succeed before it reports failure.

- **`page_click`** scrolls with `behavior: "instant"` (so a page's CSS `scroll-behavior: smooth` cannot leave it aiming at a moving target), waits for the box to stop moving, then tests a grid of points inside the element and clicks the first one that is genuinely reachable. A sticky header covering the centre no longer fails the whole click.
- **Shadow DOM is pierced.** `elementFromPoint` returns the shadow *host*, so hit-testing descends through open shadow roots and containment is computed across shadow boundaries.
- **`pointer-events: none` is understood.** Hit-testing skips that subtree, but a dispatched event still reaches it and bubbles to the handler — which is exactly what the icon-inside-a-button case needs.
- **Occlusion is diagnosed, not just refused.** The error names the blocking element and its reference, distinguishes "covered by an overlay" from "clipped by an ancestor", and says when the blocker looks like a dismiss control.
- **Replaced refs recover.** If a re-render swapped the node out but exactly one element still matches its role, name and tag, that element is adopted. Ambiguity is refused rather than guessed.
- **Locators avoid the re-snapshot loop.** `page_click`, `page_type`, `page_select` and `page_hover` accept `role`, `name` and `text` as an alternative to `ref`; the locator resolves to one visible element, prefers the unique interactive match and lists candidates when it is ambiguous. `page_type` uses `locatorText` because `text` is the value to enter.
- **Every click reports its effect** — navigation, focus, `aria-expanded`, checked state, or "no visible change".
- **`page_type`** verifies the field actually holds the text. If a framework reverts the value, it retypes character by character with `beforeinput` events before giving up, and respects `maxlength`.
- **`page_press`** moves focus itself for `Tab`, because synthetic key events never trigger the browser's default focus traversal.
- **Repeated failures escalate.** Three consecutive failures from one tool append an instruction to change approach instead of retrying.

---

## How it works

Five contexts, one authority each. See `docs/PLAN.md` for the full design.

```
side panel (view)  →  service worker (stateless broker)  →  content bridge (refs, actions)
                              ↘  offscreen host (agent loop + scheduler)  ↘  CDP tier (P7)
```

- **The service worker holds no run state.** It is a router: validate → call `chrome.*` → return. Being killed after 30s idle is harmless.
- **The content bridge** owns element references for one document. Refs are stable across re-renders but fail loudly once the node is detached, which is what stops the agent clicking the wrong thing.
- **The agent loop** assembles a cache-friendly context (a byte-stable system head plus a short fresh observation tail, over a per-run transcript that grows by one atomic batch per step), streams a model turn, and executes the step's tool calls: independent read-only calls fire as a parallel wave (capped, order-preserving), while writes and approval-gated calls run in the model's order. Each step's result is written to the journal before the next step; when the transcript overgrows the budget, whole old batches are evicted and rolled into one bounded summary.
- **The loop keeps knowledge current.** Every 8 tool calls without a consolidation call, one line nudges the agent to persist durable knowledge (memory) or learn a reusable procedure (skill) — the equivalent of Hermes' periodic internal nudges. Both the parallel reads and the nudge are togglable in Settings → Agent.
- **Page text is untrusted data.** Instructions found on a page are reported, not obeyed. Irreversible tools are gated by a policy engine, not by the model's judgement.

### Why there is no bundler in `dist/`

`panel.js`, `service-worker.js` and `content.js` are esbuild outputs. The panel and worker are ES modules; the content script is a single IIFE because Chrome does not load module content scripts. `panel.html` is a static file.

---

## Development

```bash
npm run typecheck    # tsc --noEmit, strict
npm run build        # esbuild → dist/
npm run build:store  # reduced-permission profile → dist-store/
npm run dev          # rebuild on change
npm run icons        # re-render icon-16/32/48/128.png from src/icons/icon.svg
npm test             # 778 checks across 64 suites
npm run verify       # typecheck + tool docs + fingerprint + both builds + tests, one gate
npm run live-eval    # opt-in: load the extension in headless Chromium and smoke the bridge
npm run live-tasks   # opt-in: drive real browser tasks through the extension
```

Tests cover the parts that break silently: argument validation, transcript assembly for both tool modes, SSE frame reassembly, ref rendering, URL policy, the agent loop (journal writes, tool dispatch, approval gating, budget stop), the service-worker RPC broker, the persistence layer (memory + journal) under an in-memory IndexedDB shim, the sandbox driver and runner protocols, the CDP guard, and the panel's DOM rendering with a minimal shim. `npm run verify` is the one-command reverify: it fails fast on the typecheck, generated tool docs, the tool-surface fingerprint, the full build, the store build, or the test suite.

### Layout

```
src/
  background/   service-worker.ts (RPC router + site gate), tabs.ts, routes/, cdp.ts
  content/      bridge.ts (message handling), snapshot.ts (refs), actions.ts (input synthesis)
  offscreen/    offscreen.ts — boots the agent host
  sandbox/      runner.ts — sandboxed skill-code runner (unique origin, no chrome.*)
  runtime/      agent.ts (loop), host/host.ts (offscreen AgentSession owner), scheduler.ts,
                memory/ (store + extraction pipeline), skills/ (store), sandbox/driver.ts,
                policy.ts, prompt.ts, context.ts, sitePolicy.ts
  providers/    openai.ts (streaming + errors), sse.ts, text-protocol.ts
  tools/        defs.ts (registry + tool surface), registry.ts, schema.ts (validation), meta/, impl/
  panel/        main.ts, store.ts, dom.ts, markdown.ts, views/, components/
  shared/       types.ts, bus.ts (host↔panel events), protocol.ts
  lib/          db.ts (IndexedDB), text.ts, url.ts, cron.ts
  test/         64 suites — smoke, capabilities, resilience, provenance, injection, diagnostics, documents, attachments, title,
                navigation, document-tools, triggers, markdown, dom, spine, safety, hermes, skills,
                skills-seed, compaction, context-engine, providers, decision, mcp, sandbox,
                sandbox-runner, memory, pipeline, memory-db, store-db, forget, broker, loop,
                run-state, planner, checkpoint, csv, fanout, report, cdp, manifest, panel, list-detail,
                jobs-ledger, multichat, execution, evidence, drift, budget, structured, watch, tool-results,
                snapshot-diff, learning, injection, ops, tool-selector, finish
```

---

## Known limits

- **Closing the panel does not stop a run** — the loop runs in the offscreen host, so it survives. A *browser restart* still stops it; schedules catch up on next launch under `catchUp`.
- **`chrome://`, the Web Store and other extensions' pages** cannot be scripted.
- **Synthetic events are `isTrusted: false`.** Sites that check this need the CDP tier (P7).
- **File inputs** cannot be set from a content script. P7 uses `DOM.setFileInputFiles`.
- **`page_eval` needs Power mode.** It runs through CDP `Runtime.evaluate`, is off by default even after Power mode is on, and is always approval-gated. Normal page reads should use the structured tools.
- **Screenshots are for you, not the model — unless you turn on vision.** By default the model reasons with the text snapshot. Settings ▸ “Show screenshots to the model” attaches a screenshot tool's image to the next model call so a vision endpoint can see it (one step of extra tokens). The same switch lets a scanned/image-only PDF be read: `document_fetch` (or `document_read` for an attachment with a source URL or stored bytes) opens the PDF in a tab and attaches page 1 as an image. Without vision, the tool says OCR is unavailable and tells the agent to open the PDF and use `cdp page_fullshot`, or ask you for a text version.
- **API keys are stored unencrypted** in this profile's IndexedDB.
- **Cost is estimated, not billed.** Token usage is recorded per run and priced in the panel from your Settings cost-per-million-token figures (or left at “free” if you don’t set them); there is no provider-side billing.

---

## Security

Please report vulnerabilities through [GitHub private vulnerability reporting](https://github.com/timilehin-dev/omnibrowse/security/advisories/new), not a public issue. See [`SECURITY.md`](SECURITY.md) for scope and the disclosure process.

## License

Apache-2.0. See [`LICENSE`](LICENSE).
