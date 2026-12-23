# Capability inventory

Everything this extension should eventually be able to do, so features are chosen deliberately rather than accumulated.

**Status** — ✅ built · 🟡 partial · ⬜ planned
**Mechanism** — the Chrome API or technique that makes it possible. This column is the "how": if a capability has no mechanism here, it is not buildable inside MV3.

Today the extension exposes **16 tools** (model-facing) — fifteen operation-style facades (`page`, `tabs`, `cdp`, `network`, `storage`, `data`, `emulation`, `history`, `documents`, `extract`, `memory`, `schedule`, `skill`, `system`, `task`) plus the direct `finish` tool. The 95 handler-level capabilities below remain callable by their old names as dispatch aliases. This document lists roughly **110 capabilities**; the large majority are implemented, with the remaining gaps marked below.

Capabilities are not all equally available at runtime. The full build installs `debugger`, but no debugger-backed tool runs until Settings → Capabilities turns on Power mode; each debugger-backed tool also has its own toggle. The store build has no `debugger` permission. Data tools (storage, cookies, history, bookmarks, downloads, clipboard, page capture) have independent toggles. The refusal is enforced in the tool registry and again in the agent loop and sandbox, not only in the UI.

---

## 1. Perception — what the agent can know

| Capability | Mechanism | Tool | Status |
|---|---|---|---|
| Structured page snapshot with stable refs | Content-script DOM walk + ARIA heuristics | `page_snapshot` | ✅ |
| Cheap on-demand deep-dive into one element's interior | Subtree expand under a ref | `page_node` | ✅ |
| Shadow DOM traversal | Content script, open roots | `page_snapshot` | ✅ |
| Readable text extraction | Content script, block-aware | `page_text` | ✅ |
| Targeted search by text / selector / role | Content script | `page_find` | ✅ |
| Element inspection: attrs, style, box, occlusion, shadow host | Content script | `page_attrs` | ✅ |
| Viewport screenshot | `tabs.captureVisibleTab` | `page_screenshot` | ✅ |
| Iframe enumeration | `webNavigation.getAllFrames` | `page_frames` | ✅ |
| Full-page screenshot | CDP `Page.captureScreenshot{captureBeyondViewport}` | `page_fullshot` | ✅ |
| Element-clipped screenshot | CDP `Page.captureScreenshot{clip}` | — | ⬜ |
| Authoritative accessibility tree | CDP `Accessibility.getFullAXTree` | `page_ax` | ⬜ |
| Page metadata, OpenGraph, JSON-LD | Content script | `page_meta` | ⬜ |
| Table → rows/columns | Content script | `page_table` | ⬜ |
| Link inventory with text and href | Content script | `page_links` | ⬜ |
| Form inventory: labels, types, required, validation | Content script | `form_inspect` | 🟡 |
| Overlay / modal / cookie-banner detection | Content script heuristics | — | 🟡 |
| Auth wall, captcha, rate-limit detection | Heuristics + text | — | ⬜ |
| Console errors and warnings | CDP `Log.entryAdded`, `Runtime.consoleAPICalled` | `console_log` | ⬜ |
| Network waterfall for the current page | `PerformanceResourceTiming` | `page_perf` | ⬜ |
| Watch the DOM and report changes | Content-script `MutationObserver` + debounced diff | `watch_create` / `watch_update` | ✅ |
| Visual diff between two screenshots | Canvas pixel compare | — | ⬜ |

## 2. Action — what the agent can do

| Capability | Mechanism | Tool | Status |
|---|---|---|---|
| Click, adaptive point selection, verified | Content script | `page_click` | ✅ |
| Type with value verification and fallback | Content script | `page_type` | ✅ |
| Key press with modifiers | Content script | `page_press` | ✅ |
| Scroll page or container | Content script | `page_scroll` | ✅ |
| Select an option | Content script | `page_select` | ✅ |
| Hover | Content script | `page_hover` | ✅ |
| Semantic locator (`role` / `name` / `text`) instead of a ref | Content script | `page_click` / `page_type` / `page_select` / `page_hover` | ✅ |
| Pause for user login, 2FA or payment; no credential storage | Host handoff card | `system` (`handoff`) | ✅ |
| Double click, right click | Content script | `page_click` | ✅ |
| Drag and drop | CDP `Input.dispatchDragEvent` | `page_drag` | ⬜ |
| File upload | CDP `DOM.setFileInputFiles` | `page_upload` | ⬜ |
| Touch and gesture | CDP `Input.dispatchTouchEvent` | `page_touch` | ⬜ |
| Trusted input (`isTrusted: true`) | CDP `Input.dispatch*` | `page_click` | ⬜ |
| Evaluate JavaScript in the page | CDP `Runtime.evaluate` | `page_eval` | ⬜ |
| Persistent script injection | `scripting.registerContentScripts` | `page_inject` | ⬜ |
| Inject CSS (hide overlays, freeze animation) | `scripting.insertCSS` | `page_css` | ⬜ |
| Fill an entire form from a map | Composite over `page_type`/`page_select` | `form_fill` | ⬜ |
| Paste into a field | Clipboard + `beforeinput` | — | ⬜ |
| Navigate | `tabs.update` | `navigate` | ✅ |
| Back / forward | `tabs.goBack` / `goForward` | `navigate` | ⬜ |
| Reload | `tabs.reload` | `tab_*` | ✅ |
| Zoom | `tabs.setZoom` | `page_zoom` | ⬜ |
| Print page to PDF | CDP `Page.printToPDF` | `page_pdf` | ⬜ |
| Wait for text / selector / ref / URL / idle | Content script polling | `page_wait` | ✅ |

## 3. Tabs, windows, sessions

| Capability | Mechanism | Tool | Status |
|---|---|---|---|
| List, create, close, activate, reload, navigate | `tabs` | `tab_list` / `tab_new` / `tab_close` / `tab_switch` / `navigate` | ✅ |
| Pin, mute, duplicate, move, discard | `tabs.update` / `move` / `discard` | `tab_update` | ⬜ |
| Tab groups | `tabGroups` | `tab_group` | ⬜ |
| Windows: create, close, focus, resize | `windows` | `window_*` | ⬜ |
| Recently closed, restore | `sessions` | `tab_recently_closed` | ⬜ |
| Find a tab by URL, title or content | `tabs.query` + content search | `tab_find` | ⬜ |
| React to tab activation and navigation | `tabs.onActivated`, `webNavigation` | — | ⬜ |
| Read the tab's favicon, audio state, discard state | `tabs.Tab` fields | `tab_list` | 🟡 |

## 4. History, bookmarks, reading list

| Capability | Mechanism | Tool | Status |
|---|---|---|---|
| Search browsing history | `history.search` | `history_search` | ⬜ |
| Delete history entries | `history.deleteUrl` | `history_delete` | ⬜ |
| Bookmarks: list, add, move, remove | `bookmarks` | `bookmark_*` | ⬜ |
| Reading list | `readingList` (Chrome 120+) | `reading_list` | ⬜ |

## 5. Network

| Capability | Mechanism | Tool | Status |
|---|---|---|---|
| Observe requests and responses (metadata) | `webRequest` (observational only in MV3) | `net_log` | ⬜ |
| Read response bodies | CDP `Network.getResponseBody` | `net_body` | ⬜ |
| Block, redirect or mock a URL | `declarativeNetRequest` | `net_block` | ⬜ |
| Throttle or go offline | CDP `Network.emulateNetworkConditions` | `net_throttle` | ⬜ |
| Export a HAR | CDP `Network` events | `net_har` | ⬜ |
| Detect failed requests | `webRequest.onErrorOccurred` | `net_log` | ⬜ |
| Wait for a specific request to finish | `webRequest` + promise | `net_wait` | ⬜ |

## 6. Storage, cookies, identity

| Capability | Mechanism | Tool | Status |
|---|---|---|---|
| Read, set, delete cookies | `cookies` | `cookie_*` | ✅ |
| localStorage / sessionStorage | Content script | `storage_local` | ✅ |
| IndexedDB read | Content script | `storage_idb` | ⬜ |
| Clear site data | `browsingData` | `site_clear` | ✅ |
| "Am I logged in?" | Cookies + page heuristics | — | ⬜ |
| OAuth for third-party APIs | `identity.launchWebAuthFlow` | `oauth_connect` | ⬜ |

## 7. Data in and out

| Capability | Mechanism | Tool | Status |
|---|---|---|---|
| List, start, cancel downloads | `downloads` | `download_*` | ✅ |
| Save page as MHTML | `pageCapture.saveAsMHTML` | `page_save` | ✅ |
| Save agent data as a file | UTF-8 → data-URL → `downloads.start` | `data_save` | ✅ |
| Read and write the clipboard | `clipboardRead` / `clipboardWrite` + offscreen | `clipboard_*` | 🟡 |
| Local workspace files | File System Access API in the panel | `workspace_*` | 🟡 |
| Attach a document to the conversation | User-gesture file input + IndexedDB artifact | panel Attach | ✅ |
| Ingest txt, md, csv, json, docx, xlsx, pdf | Dependency-free parsers + ZIP/DEFLATE + bounded PDF text extraction; image-only PDFs fall back to up to three stitched page screenshots when vision is on | `document_read` | ✅ |
| Structured extraction to validated JSON | RFC-4180 reader + schema-aware row mapping, type coercion, rejected rows explained; spreadsheet and page text share one path | `structured_extract` + `runtime/structured` | ✅ |
| Find documents on the open web | Public search endpoint, parsed results | `web_search` | ✅ |
| Download and read a document from a URL | Bounded service-worker fetch + site policy + artifact store | `document_fetch` | ✅ |
| Artifact store for oversized tool output | IndexedDB | `artifact_get` | ✅ |
| Read back an oversized tool result | Content-addressed internal artifacts + offset/limit/query reader | `artifact_read` | ✅ |
| Export transcript or artifacts | Blob download | `export` | ✅ |
| Share a run as a standalone HTML report | Pure report builder + Blob download | panel “Export report” | ✅ |

## 8. Time and autonomy

This is the group that turns a chat panel into an agent.

| Capability | Mechanism | Tool | Status |
|---|---|---|---|
| One-off scheduled task | `alarms.create({when})` | `schedule_create` | ✅ |
| Recurring cron schedule | `alarms` + own 5-field cron engine | `schedule_create` | ✅ |
| Fixed interval | `alarms.create({periodInMinutes})` | `schedule_create` | ✅ |
| Catch up on runs missed while the browser was closed | `onStartup` + last-run comparison | — | ✅ |
| Long-running run that survives closing the panel | Offscreen document hosts the loop | `task_create` | ✅ |
| Task tree, subagents, parent/child results | Journal + `parentRunId` | `task_*` | ✅ |
| Parallel sub-goal split, results merged | N durable queued detached runs, concurrency from settings (default 2, ceiling 8), no sub-goal dropped | `task_fanout` | ✅ |
| Pause, resume, cancel a task | Journal + `AbortController` | `task_cancel` | ✅ |
| Resume an interrupted run after a host restart | Redacted per-step checkpoint + transcript re-seed + plan revision | host `resumePendingRuns` | ✅ |
| Multi-step task with a resumable sub-goal checklist | `kv` plan store + fresh-context injection + one-time plan nudge | `plan` | ✅ |
| Event triggers: navigation, bookmark, idle | `webNavigation`, `bookmarks`, `idle` | `trigger_*` | ✅ |
| Watch a page and act on change | Content observer + debounced diff + kv store/cooldown; a real text change starts one run | `watch_*` + `runtime/watches` + `content/observer` | ✅ |
| Conditional trigger: wait for a selector, then act | Content script + job | `trigger_*` | ⬜ |
| Desktop notification on completion | `notifications` | `notify` | ✅ |

## 9. Memory

| Capability | Mechanism | Tool | Status |
|---|---|---|---|
| Write and search long-term facts | IndexedDB + BM25 | `memory_write` / `memory_search` | ✅ |
| Site-scoped memory | Scope key = hostname | `memory_write` | ✅ |
| Automatic extraction after a run | Cheap model call + review card | — | ✅ |
| Consolidation and decay | Scheduled maintenance job | — | ⬜ |
| Semantic retrieval | `/embeddings` + cosine | `memory_search` | 🟡 |
| Review and delete memories | Chat cards | `memory_list` | ✅ |

## 10. Skills

| Capability | Mechanism | Tool | Status |
|---|---|---|---|
| Save a named procedure | Markdown + frontmatter | `skill_save` | ✅ |
| Load a procedure into context | Progressive disclosure | `skill_get` | ✅ |
| Distil a skill from a successful run | Trace summarisation | `skill_learn` | ✅ |
| Parameterised skills | Frontmatter `params` | `skill_run` | ✅ |
| Starter skill kit on first run | 7 built-in procedures, idempotent kv-marker seed | host boot | ✅ |
| Sandboxed skill code | `sandbox` page + proxied tools | — | ✅ |
| Versioning and success statistics | IndexedDB | — | ✅ |

## 11. Model layer

| Capability | Mechanism | Status |
|---|---|---|
| OpenAI-compatible chat completions with streaming | `fetch` + SSE | ✅ |
| Native tool calling | `tools` / `tool_calls` | ✅ |
| Text-protocol fallback for models without tools | Prompt + fenced JSON | ✅ |
| Automatic capability detection | Lazy fallback on rejection | 🟡 |
| Multiple provider profiles | Settings | ⬜ — fallbacks exist, named profiles do not |
| Model routing: cheap model for extraction, compaction, drift check | `settings.routing.{extraction, compaction, drift}`, each falling back to the primary | ✅ |
| Vision input for screenshots and scanned PDF pages | `image_url` content parts + token cost note | `settings.vision` | ✅ |
| Evidence-backed claims: audit factual claims against page evidence gathered this run; a fact is citable only while fresh (10 min), re-gathering refreshes it | `runtime/evidence` ring (with expiry) + final-answer audit | ✅ |
| Goal-drift detector: a cheap model re-checks the run still solves its goal every N steps; repeated drift stops the run | `runtime/drift` + extraction routing; `driftEvery` (default 8) | ✅ |
| Budget awareness: the prompt knows its remaining steps and spend, so it can finish or checkpoint | `runtime/budget` line | ✅ |
| Embeddings | `/embeddings` | 🟡 |
| Reasoning-model adaptation (no `system`, no `tools`) | Request reshaping | 🟡 |
| Token and cost accounting | Usage + price table | 🟡 |
| Prompt caching | Provider-specific headers | ✅ |
| Structured output / JSON mode | `response_format` | ⬜ |

## 12. Interface

| Capability | Mechanism | Status |
|---|---|---|
| Chat with streaming, markdown, code | Panel | ✅ |
| Tool calls grouped per step, folded when done | Panel | ✅ |
| Approval cards | Panel | ✅ |
| History: browse, search, rename, pin, delete | Panel + IndexedDB | ✅ |
| Settings | Panel | ✅ |
| Artifact viewer | Panel | ✅ |
| Job and schedule cards | Panel | ✅ |
| Memory and skill inspector | Panel | ✅ |
| Onboarding and permission education | Panel | ✅ |
| Keyboard shortcuts | `commands` | ✅ |
| Omnibox entry point | `omnibox` | ✅ |
| Context-menu entry | `contextMenus` | 🟡 |

## 13. Safety and governance

| Capability | Mechanism | Status |
|---|---|---|
| Approval gate for irreversible actions | Policy engine | ✅ |
| Per-site allow / ask / block | Site policy store + service-worker gate before every capability | ✅ |
| Exfiltration guard for page-derived data | Per-run normalised fingerprints of page text; same-host reuse allowed, cross-host/outbound blocked or approved, sandbox parity | ✅ |
| Prompt-injection delimiting | System prompt + data framing | 🟡 |
| Secret redaction in logs and artifacts | Pattern scrubber | ✅ |
| Kill switch | Stop button | ✅ |
| Step budget | Loop guard | ✅ |
| Cost budget | Token pricing | ✅ |
| Audit log of every action | Journal | ✅ |
| Explicit finish contract with observed evidence and confidence | `finish` tool → `FinishReport` on the run, rendered as the final message | ✅ |
| Circuit breaker for failing schedules | Consecutive-failure limit → auto-pause + notification | ✅ |

## 14. Operations

| Capability | Mechanism | Status |
|---|---|---|
| Build, typecheck, test | esbuild + tsc + Node suites | ✅ |
| Watch mode | esbuild context | ✅ |
| Crash-safe resume across host restart | Redacted per-step checkpoint + transcript re-seed + plan revision | ✅ |
| Schema migrations | IndexedDB versioning | ✅ |
| Import / export all data | JSON blob (includes standing docs and plans, excludes the API key) | ✅ |
| Forget one site | Scoped deletion of policies, memories, pending suggestions and document mentions | `site_forget` | ✅ |
| Erase all data, keeping provider settings | `db.clear` per store + restore settings row | settings “Your data” | ✅ |
| Opt-in telemetry | — | ⬜ — deliberately absent; local-first product decision |
| Store build with reduced permissions | Second manifest | ✅ |

---

## 15. Deliberately out of scope

Not "not yet" — these cannot be done, or should not be.

| Thing | Why not |
|---|---|
| `chrome://` pages, the Web Store, other extensions' pages | Chrome blocks scripting on them. No workaround. |
| DRM / EME video | Protected content cannot be captured. |
| OS-native dialogs, permission bubbles | Require a human. |
| CAPTCHA and 2FA | Must hand off to the user; automating them is hostile and brittle. |
| Incognito windows | Requires the user to enable "Allow in Incognito" manually. |
| Browser chrome (address bar, bookmarks bar) | Not scriptable. `commands` and `omnibox` are the only entry points. |
| Closed shadow roots | Partially reachable via CDP `DOM.*`, never via content script. |
| Running while Chrome is closed | No daemon. Schedules catch up on next launch. |
| Bypassing Chrome's own permission model | By design. |

---

## 16. What this implies for the build order

- **P4 (async substrate)** delivers the entire §8 block — schedules, detached runs, task trees, notifications. It is the largest gap between "clever panel" and "agent".
- **P5 (memory)** and **P6 (skills)** are §9 and §10. Both depend on P4's journal to have something worth remembering.
- **P7 (CDP tier)** unlocks eight ⬜ rows in §1 and §2 at once — trusted input, uploads, drag, bodies, AX tree, full-page capture, PDF, `page_eval`. It also pushes the tool count past 40, at which point grouped tool disclosure stops being optional.
- **§3–§7** are mostly mechanical breadth: each row is a thin wrapper over a well-documented API. Best done in one pass after P7, when the registry and approval model are stable.
- **§13** should not wait. Site policy and the exfiltration guard are cheap now and expensive to retrofit once schedules can act unattended.
