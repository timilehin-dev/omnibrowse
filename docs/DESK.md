# Agentic Desk — the sidebar redesign

The extension has **one surface**: the Chrome side panel. There is no second page, no new tab and no `chrome.tabs.create` entry point. Everything from the supplied three-pane concept is adapted to a ~400px column.

## How the concept maps to the sidebar

| Concept | Sidebar implementation |
|---|---|
| Header | One 38px row: mark, name, status dot, view dropdown, `+` new task, `⋯` menu (pause, theme, report) |
| View switching | A single dropdown with Desk, History, Runs, Ledger, Clippings, Rules and Settings, each with a live count — no overflowing tab strip |
| Centre workspace | `.view-host` — one active view at a time, including the deliverable-only chat desk with a compact composer |
| Right agent journal | `.journal` — collapsible tool log, hidden unless **Show agent activity** is on |
| Bottom tool console | `.console` — last tool call with its outcome, always visible |
| Task-flow progress | Internal only. The plan remains durable and is injected into the agent context; it is not pinned in the sidebar. |
| Memory & skills visible | **Ledger** notebook: compact grouped lists — Memories (scope chips), Skills, Schedules (status dots), Recent actions — five rows per group with Show more |
| Page clippings | **Clippings** notebook: attached and downloaded files with type badges, re-download and a two-step delete |
| Desk rules | **Rules** notebook: per-site policy and the standing human-sign-off rule |
| Capability visibility | Notebook counts plus the tool catalogue inside chat; nothing hidden behind a separate window |

History is a grouped, overflow-free list: a header with the live chat count, a search field with a clear button, sections for Pinned / Today / Yesterday / Previous 7 days / Older, single-line titles that ellipsize, and three compact glyph actions per row (rename ✎, pin ☆/★, two-step delete 🗑→✓). Chat titles are named automatically: a deterministic provisional title is set from the first message (stripping attachment ids and filler), then once the first reply finishes the host asks the extraction model for a 2–5 word Title Case title and publishes a `chat` refresh. A manual rename sets `titleLocked` and is never overwritten.

Every view is real: the ledger reads IndexedDB, rules and tab counts come from broker RPC, the journal is built from actual tool parts, and the note box calls the same `actions.send` as before. The transcript is deliverable-only by default: the user turn, one quiet working line, and the run's final summary. Tool steps, intermediate prose and the journal are internal; **Settings → Agent → Show agent activity** restores the grouped step view and journal for inspection. The composer is one row: a `+` attachment button inside the input, a shrink-to-fit textarea and a compact Send/Stop button. Attachments appear as removable draft chips with a type badge (PDF, DOCX, XLSX, CSV, TXT, MD) rather than raw @artifact text; nothing is written to Clippings until the message is sent, and a failed send rolls the commit back; Clippings lists every file with its badge, size, source and a Download button that rebuilds the original bytes. Token counts and the keyboard hint row were removed. Run state is per chat, so a second chat can start while another chat is still working; switching chats restores that chat's status, run and transcript. Stop cancels the active chat and abort-aware tools return immediately.

## Theme

The mockup HTML used paper/cream with terracotta, sage and rose; the accompanying table described a dark `#0b0c10` surface with indigo `#6366f1`. Both are in `styles.css` as variable sets. **Dark ink** in the nameplate toggles `body.ink`; the default is paper. All colours are tokens — no palette literals in the views.

## Redesigned settings

Settings is now part of the same notebook system, not a separate form:

- section titles become accented card headers;
- fields, checkboxes and textareas share one card-and-divider rhythm;
- site policy, export/erase, model, toolbox, autonomy, cost and data controls keep their existing behavior;
- the appearance control lives in the nameplate so it is reachable from any notebook.

## Response to the limitations list

Three claims need correcting: `page_eval` **does** exist (CDP group, load with `toolbox_load`, stripped from the store build); chats, plans, memories and skills **do** persist across sessions (only refs and tab positions die); and offscreen host, schedules, detached tasks, queued fan-out and compaction already cover much of "unattended" work. The real limit there is the 45s tool-executor cap for normal tools (the handoff tool gets five minutes), not the absence of background runs.

The rest is fair. The missing capabilities are mostly **native or credentialed** — OS files/apps, credential storage, PDF/OCR, media capture — and cannot be added inside MV3 alone. Logins and 2FA are now handled by a **user handoff**: the agent pauses, the user completes the step in the tab, and the run resumes; no credential or code is stored or sent through the agent. A developer *can* add a general HTTP tool with an allowlist, File System Access with user gestures, PDF.js/OCR workers, workspace snapshots and checkpointed long runs.

## Where to look

- `src/panel/app.ts` — nameplate, notebooks, view host and journal.
- `src/panel/styles.css` — both palettes and every component style.
- `src/panel/views/ledger.ts`, `rules.ts` — the two new notebooks.
- `src/panel/components/journal.ts` — collapsible tool log and console.
- `src/panel/views/chat/index.ts` — deliverable-only chat with optional grouped tool steps and the working line.
