# OmniBrowse v2 — Architecture Plan

**Goal.** A general-purpose Chrome side-panel extension that is *the infrastructure*: it exposes the whole browser as a typed tool surface that an LLM operates. Chat is the only control surface. Everything else — tasks, schedules, memory, skills — is a tool the model calls, not a screen the user visits.

**Non-goals.** No Playwright, Puppeteer, Selenium, CDP driver libraries, or remote code. No separate UI for tasks/schedules/memory/skills. No native messaging host in v1 (optional later). No cloud backend.

---

## Status

The full intended surface, with the Chrome API behind each capability and its status, lives in [`CAPABILITIES.md`](CAPABILITIES.md). The table below tracks delivery phases.

Alignment with Hermes Agent (skills standard, layered memory, closed learning loop) is tracked in [`HERMES-ALIGNMENT.md`](HERMES-ALIGNMENT.md).

The next five builds, in need order with deliverables and tests, are scoped in [`PHASES.md`](PHASES.md).

| Phase | State | Notes |
|---|---|---|
| P0 Spine | **done** | Build, manifest, panel, SW router, IndexedDB, provider streaming, chat |
| P1 Perception | **done** | Refs, snapshot, text, find, attrs, frames, screenshot, tabs |
| P2 Action | **done** | click/type/press/scroll/select/hover/wait/navigate, post-action observation |
| P3 Loop hardening | **done** | Journal, budget, repeat detection, approvals, cancellation, History tab |
| P4 Async substrate | **done** | Offscreen host, cron, alarms, catch-up, task tree, notifications, autonomy policy |
| P5 Memory | **done** | BM25 retrieval, dedupe, scopes, prompt integration |
| P6 Skills | **done** | Markdown format, progressive disclosure, learn, sandbox runner |
| P7 Power tier | **done** | CDP (trusted input, upload, eval, PDF, AX, bodies, emulation) + breadth APIs |
| P8 Polish | **done** | Jobs view, artifacts, onboarding, export/import, cost accounting |

### Deviations from the plan above

1. **The loop runs in the offscreen document, not the side panel.** P4 built the offscreen host that owns every `AgentSession`; closing the panel does not stop a run. The panel is a view that publishes `run.start` requests; the host relays events back over the bus. The transcript is still durable, so a follow-up message resumes from the recorded state, and an interrupted tool is reported to the model as *outcome unknown — re-observe*.
2. **No React.** The npm registry was unreachable and `@types/react` was absent from the local cache. The UI is plain DOM with a 60-line helper and zero runtime dependencies. This is a net win for an extension: no framework, 56 KB panel bundle, no build needed to run.
3. **`page_eval` is deferred to P7.** MV3 forbids `eval` in extension pages, and both MAIN-world and isolated-world injection are subject to CSP, so arbitrary page JS requires CDP `Runtime.evaluate`. `page_attrs` covers structured reading in the meantime.
4. **Screenshots are user-facing only.** The tool tells the model it cannot see the image. Attaching images to tool results requires a synthetic user turn, which costs tokens on every subsequent step; deferred until a vision setting exists.
5. **Tool exposure is flat (18 tools), not grouped.** At 18 tools the schema cost is ~2.5k tokens, so lazy groups are unnecessary. The three-tier disclosure in §4.2 becomes relevant at ~40 tools (P7).

### Robustness pass (after P3)

Triggered by `page_click` failing repeatedly on real pages. The click path was rebuilt rather than patched, because the failures were structural:

| Symptom | Actual cause | Fix |
|---|---|---|
| "covered by X" on most clicks | One candidate point (the centre) and a 2-frame wait that a page's `scroll-behavior: smooth` outran | Instant scroll, wait for the box to settle, then test a grid of points and click the first reachable one |
| Clicks that "succeeded" but did nothing | `top.contains(el)` was treated as success, so a clipped element reported OK | Containment direction corrected; a blocker is now a diagnosed error, not a pass |
| Every web-component button failed | `elementFromPoint` returns the shadow host; `contains` is false both ways | Shadow-piercing hit test and composed containment |
| Icon buttons inside larger controls failed | `pointer-events: none` on the subtree made hit-testing return an ancestor | Suppressed subtrees dispatch directly and bubble |
| No way to tell a dead click from a real one | No verification | Mutation observer + state diff; the tool reports navigation, focus, ARIA state, or "no visible change" |
| "ref no longer in the document" after an SPA update | Refs were identity-only | Descriptor-based recovery, but only when the replacement match is unique |

Also changed: content-script injection is now lazy (inject on a missing receiver, retry once) instead of a pre-ping on every call; `page_type` verifies its result and falls back to per-character `beforeinput`; `Tab` moves focus manually because synthetic keys never trigger default traversal; and three consecutive failures from one tool append a "change approach" instruction to the tool result.

---

## 1. Hard constraints that shape the design

These are not preferences; they are MV3 physics. Every design decision below follows from them.

| Constraint | Consequence |
|---|---|
| Service worker has no DOM and is killed after ~30s idle | The agent loop **cannot** live in the SW. It must run in a document, with all state persisted so it can resume. |
| Only one offscreen document, with restricted `chrome.*` access | Offscreen doc is the default **loop host**, but it reaches the browser only via SW messaging. |
| Content scripts are not ES modules | Content bridge must be a single-file IIFE bundle. |
| Extension pages forbid `eval` / remote scripts | Agent-authored code needs a declared **sandbox page** (separate origin, no `chrome.*`). |
| MV3 removed blocking `webRequest` | Request blocking/redirect goes through `declarativeNetRequest`; bodies require CDP. |
| Synthetic DOM events have `isTrusted === false` | A **CDP tier** is mandatory for sites that check trust, file uploads, and drag-and-drop. |
| `chrome.alarms` minimum period is 30s | Sub-minute scheduling uses host timers; durable scheduling uses alarms + a cron engine. |
| Side panel is a normal page, user can close it | Panel is a *view*, never the owner of run state. |

---

## 2. Process topology

Five contexts, one authority each:

```
                    ┌──────────────────────────────┐
   user  ──────────▶│  SIDE PANEL (view only)      │
                    │  Chat · History · Settings   │
                    │  no run ownership            │
                    └───────────┬──────────────────┘
                                │ chrome.runtime port (streaming events)
                    ┌───────────▼──────────────────┐
                    │  SERVICE WORKER (broker)     │
                    │  stateless · capability API  │
                    │  tabs/cookies/history/net/…  │
                    │  wakes on alarms + messages  │
                    └───┬───────────┬──────────┬───┘
                        │           │          │
        ┌───────────────▼──┐  ┌─────▼──────┐  ┌▼─────────────────┐
        │ OFFSCREEN (host) │  │ CONTENT    │  │ DEBUGGER (CDP)   │
        │ agent loop       │  │ BRIDGE     │  │ trusted input,   │
        │ context assembly │  │ snapshot   │  │ file upload,     │
        │ scheduler ticks  │  │ refs, act  │  │ net bodies, pdf  │
        │ IDB persistence  │  │ per frame  │  └──────────────────┘
        └────────┬─────────┘  └────────────┘
                 │ postMessage (no chrome.*)
        ┌────────▼─────────┐
        │ SANDBOX RUNNER   │  skill scripts, unique origin, proxied tools
        └──────────────────┘
```

**Rule of one authority**

- **Panel** owns nothing durable. It renders events and sends intents. Closing it never stops a run.
- **SW** owns browser capabilities and nothing else. It is a router: validate → check policy → call `chrome.*` → return. It holds no run state, so being killed is harmless.
- **Offscreen** owns the agent loop, the scheduler tick, and writes to IndexedDB. Single writer, so no locking or leader election.
- **Content bridge** owns element references for one frame of one document.
- **Sandbox** owns untrusted agent-authored code.

**Host failover.** The loop is a pure state machine over a durable step journal. On every SW wake (alarm, message, `onStartup`), it calls `ensureHost()`: if the offscreen document is gone it is recreated and any run with `status=running` is resumed from its last committed step. If the panel is open it can serve as a fallback host. Because state lives in IndexedDB, host identity is an implementation detail.

---

## 3. The agent loop

One run = one goal. A run is a sequence of *steps*, each committed to the journal before its effect is observed.

```
assemble context ─▶ call model (stream) ─▶ parse tool calls
        ▲                                        │
        │                                        ▼
   commit step ◀── record result ◀── policy gate ─▶ execute tool
        │                                        │
        └──── until: final answer · budget · cancelled · needs_user
```

Properties that matter:

- **Streaming.** SSE parse of `delta.content` and `delta.tool_calls` fragments; UI renders tokens as they arrive.
- **Journal-first.** `step` rows are written before execution (`pending`) and after (`ok|error`). Crash mid-tool = an `unknown` step, which is surfaced to the model as "state unknown, re-observe" — never replayed blindly.
- **Budget guards.** Max steps (default 40), max wall clock, max tokens, max tool calls per tool name, and a repeat detector: identical `(tool,args)` three times injects a corrective system note.
- **Cancellation.** `AbortController` per run, propagated to fetch and to tool execution. Already-dispatched browser actions are allowed to finish; the journal records them.
- **Parallel tool calls.** Read-only tools in one model turn run concurrently; mutating tools run strictly in order.
- **Multi-run coordination.** A run may spawn child runs (`task_create` with `parentRunId`). Children get fresh, narrow context and report a structured result back through the shared journal. This is how "long-running coordination" works without context explosion.

---

## 4. Tool system

### 4.1 Registry

A tool is a declarative record:

```ts
type Tool = {
  name: string;                    // page_click
  group: ToolGroup;                // core | page | tabs | net | storage | ...
  description: string;             // when to use, not what it does
  schema: ZodType;                 // single source of truth
  effects: "read" | "write" | "destructive" | "external";
  approval: "never" | "sensitive" | "always";
  timeoutMs: number;
  handler: (args, ctx) => Promise<ToolResult>;
};
```

`ZodType → JSON Schema` is generated at build/run time and emitted in OpenAI `tools` format. One definition feeds three consumers: the model schema, the runtime validator, and the approval classifier.

`ToolResult` is always `{ ok, summary, data?, artifacts?, error?, retryable? }`. Errors are written for a model to act on ("ref e12 is stale — the DOM changed; call page_snapshot"), not for a stack trace.

### 4.2 Exposure strategy — the context budget problem

A full surface is ~60 tools ≈ 7k tokens of schema on every request. That destroys small models and wastes money on large ones. Three-tier disclosure:

1. **Core (always mounted, ~18 tools).** snapshot, text, find, click, type, press, scroll, wait, navigate, tab_list, tab_switch, tab_new, task, ask_user, memory_search, memory_write, skill_get, done.
2. **Groups (mounted on demand).** `net`, `storage`, `cookies`, `history`, `bookmarks`, `downloads`, `emulation`, `cdp`, `artifacts`, `workspace`. The system prompt lists group names + one line each. The agent calls `toolbox_load("net")` and the group's schemas are appended for the rest of the run.
3. **Search.** `tool_search("pdf")` returns matching tool schemas and mounts them. Handles "I don't know what exists" without paying for everything.

Baseline stays ~2.5k tokens.

### 4.3 Capability coverage matrix

The point of "automate everything possible" is coverage. Chrome API → tool:

| Chrome surface | Tools | Tier |
|---|---|---|
| `tabs`, `windows`, `tabGroups`, `sessions` | `tab_list/new/close/activate/move/group/pin/mute/reload/duplicate`, `window_list/new`, `tab_recently_closed` | core |
| `scripting`, `webNavigation` | `page_snapshot/text/find/eval`, `wait_for(nav,idle,text,element)` | core |
| DOM + AOM | `page_snapshot` (refs), `page_text` (readable markdown), `page_attrs` | core |
| `debugger` (CDP) | `input_trusted` (real mouse/key), `upload_file`, `page_pdf`, `net_bodies`, `ax_tree`, `full_page_screenshot`, `grant_permissions` | lazy `cdp` |
| `webRequest` (obs) / `declarativeNetRequest` | `net_log`, `net_block`, `net_redirect`, `net_mock` | lazy `net` |
| `cookies` | `cookie_get/set/clear` | lazy `cookies` |
| page storage | `storage_local/session/indexeddb` get/set | lazy `storage` |
| `history`, `bookmarks`, `downloads`, `readingList` | `history_search/delete`, `bookmark_*`, `download`, `downloads_list`, `reading_list_*` | lazy `history` |
| `captureVisibleTab`, CDP | `screenshot(viewport|element|full)` | core (viewport) |
| `clipboard`, `notifications`, `contextMenus`, `commands` | `clipboard_read/write`, `notify`, plus action/command entry points | lazy |
| Emulation via CDP | `emulate(viewport,ua,tz,geo,dark,offline,throttle)` | lazy `emulation` |
| `identity` | `oauth_connect` (optional) | lazy |
| Agent meta | `task_*`, `schedule_*`, `memory_*`, `skill_*`, `chat_*`, `artifact_*`, `todo_write`, `ask_user` | core |

### 4.4 Perception: the ref system

Automation quality is decided here. The content bridge:

1. Walks the DOM, discards `display:none`, `visibility:hidden`, zero-area, `aria-hidden`, and off-screen-clipped nodes.
2. Occlusion-checks interactive nodes with `elementFromPoint` sampling.
3. Computes role and accessible name heuristically (tag + `role` + `aria-*` + label/placeholder/alt/text), matching the ARIA mapping closely enough for a model.
4. Emits a compact indented tree: `[e12] button "Sign in" disabled` — capped at ~1200 nodes or a token budget, with overflow signalled.
5. Stores `e12 → WeakRef<Element>` in a generation-scoped map. A `MutationObserver` bumps the generation; stale refs fail with an actionable error rather than silently clicking the wrong node.
6. On the CDP tier, `ax_tree` replaces the heuristic with the authoritative accessibility tree.

Refs are **per frame**, addressed as `{tabId, frameId, ref}`. Cross-origin iframes are enumerated and addressable.

---

## 5. Async substrate: tasks, schedules, coordination

**Jobs.** A job is `{ prompt, schedule, policy, timezone, catchUp }`. Three kinds:

- `once` — alarm at an absolute time.
- `interval` — re-armed alarm every N minutes.
- `cron` — 5-field expression compiled to the next absolute time.

There is no cron runtime in MV3. `cron.ts` parses the expression and computes `nextRunAt` using `Intl.DateTimeFormat` for timezone math (no dependency). Each job holds exactly one alarm; on fire the SW wakes, `ensureHost()`, the host starts a run with the job prompt, and re-arms the next alarm.

**Missed runs.** Browser closed at fire time → on `onStartup`, compare `lastRunAt` to `nextRunAt`. `catchUp: "once"` runs it late if within a grace window; `"skip"` logs a miss. Both are visible in the chat as a job card.

**Task tree.** `task_create` returns an id immediately and runs detached. The parent can `task_wait` (blocking with timeout) or poll `task_status`. Results land in the journal, so a parent that was itself killed can resume and still read its children's outputs. `task_cancel` cascades.

**Notifications.** A finished detached run raises `chrome.notifications` and posts a card into the originating chat, so the user sees results without holding the panel open.

---

## 6. Memory

Long-term memory is a store the model reads and writes explicitly, plus optional automatic extraction.

```ts
type Memory = {
  id: string;
  kind: "fact" | "preference" | "entity" | "episode" | "procedure";
  text: string;                       // one atomic statement
  tags: string[];
  scope: "global" | `site:${host}` | `project:${id}`;
  embedding?: Float32Array;
  strength: number;                   // reinforced on use
  createdAt, lastUsedAt: number;
  sourceRunId?: string;
};
```

**Retrieval** is hybrid and cheap by default: BM25 over tokenized text, boosted by tag match, scope match (current host gets a large boost), and recency×strength decay, then MMR for diversity, sliced to a token budget. If the provider exposes `/embeddings`, cosine similarity is blended in (0.6 lexical / 0.4 vector). No vector DB, no external service — an IDB index and a linear scan over a bounded set is enough at this scale.

**Writes.** `memory_write` is explicit and preferred. Optional post-run extraction (a cheap model call) proposes atomic facts; they are stored with `sourceRunId` and shown as a card the user can delete. Nothing is written silently without the card.

**Consolidation.** A built-in maintenance job dedupes near-identical memories, decays unused ones, and rewrites long episodes into summaries.

**Site scoping is the high-value part.** "On github.com the merge button is under 'Merge pull request'" is worth more than any generic fact.

---

## 7. Skills

Skills are reusable procedures — the difference between an agent that re-derives a workflow every time and one that compounds.

```markdown
---
name: invoice-download
description: Download monthly invoices from a billing portal
whenToUse: user asks for invoices, billing history, or receipts
params: [{ name: month, required: true }]
tools: [navigate, page_snapshot, page_click, wait_for, download]
---
1. Navigate to /billing/invoices
2. Snapshot; find the row whose label matches {{month}}
3. Click "Download PDF"; wait_for download event
4. Verify the file appears in downloads_list
```

- **Progressive disclosure.** Only `name + description + whenToUse` enters the system prompt (capped, ranked by relevance to the current goal). The body loads via `skill_get`. A 50-skill library costs ~400 tokens.
- **Learning.** `skill_learn(runId)` distils a successful trace into a draft skill. The user approves it in chat. `skill_patch` records fixes after a failure, with success/failure counters driving ranking.
- **Code skills (optional).** A skill may carry a `code` body executed in the **sandbox page** — a separate origin with no `chrome.*` access — communicating by `postMessage` through a capability-limited proxy (`page.query/click/type`, `fetch`). This gives real scripting without giving agent-written code extension privileges. `eval` in extension pages is forbidden by CSP; the sandbox is the only legitimate route.

---

## 8. Context engineering

The single biggest determinant of agent quality after perception.

**Assembly order** (each section has a hard token budget):

1. System: identity, rules, trust boundary, tool protocol, current date/locale.
2. Tool schemas (mounted only).
3. Skill index (top-k by relevance).
4. Memory (hybrid retrieval, budgeted).
5. Site notes for the active host.
6. Task/todo state, if a plan is active.
7. Conversation: rolling summary + last N turns verbatim.
8. Current page context: refs tree or text, truncated with head/tail + explicit "…truncated, use page_find".

**Compaction.** When the transcript exceeds a threshold, the oldest turns are summarized by the model into a structured digest (decisions, artifacts, open questions, IDs) and replaced. Full tool outputs are never kept in context — they live in `artifacts` and the model gets a summary plus an `artifact_get` handle.

**Truncation policy.** Per-tool result caps (bytes and tokens) with deterministic head/tail elision and a note telling the model how to fetch more. Silent truncation is a bug.

---

## 9. Model layer

One canonical adapter, two fallbacks, because "any model" is a real requirement.

**`openai-chat`** — `/v1/chat/completions` with `stream: true`, native `tools` / `tool_choice`, and `tool_calls` assembly across deltas. Handles `content: null`, parallel calls, and `finish_reason`.

**`openai-responses`** — optional adapter for `/v1/responses` where available.

**`text-protocol`** — for models without native tool calling (many local models). The tool schemas are rendered into the prompt and the model replies with a fenced JSON block:

```json
{"tool":"page_click","args":{"ref":"e12"}}
```

A tolerant parser handles markdown fences, trailing prose, and multiple calls. The loop is identical; only parsing differs.

**Capability auto-detection.** On first use of a provider, probe: send a trivial request with one dummy tool. Cache `supportsTools`, `supportsStreaming`, `supportsVision`, `supportsSystemRole`. Reasoning models that reject `system` get it merged into the first user turn. This is what makes "any OpenAI-compatible endpoint" actually true instead of aspirational.

**Profiles.** Multiple named providers (base URL, key, headers, model, temperature, max tokens, tool mode `auto|native|text`). Keys are stored locally, optionally passphrase-encrypted with WebCrypto (AES-GCM + PBKDF2), never synced.

---

## 10. Data model (IndexedDB)

```
chats      id, title, createdAt, updatedAt, pinned, archived, modelId, runCount
messages   id, chatId, runId, seq, role, parts[], tokens, createdAt
runs       id, chatId, parentRunId?, goal, status, modelId, usage, startedAt, endedAt, error
steps      id, runId, idx, kind, tool?, args, result, status, ms, approval, startedAt
jobs       id, name, prompt, schedule{kind,cron|everyMs|at}, tz, enabled, catchUp,
           lastRunAt, nextRunAt, policy, runIds[]
memories   id, kind, text, tags[], scope, embedding?, strength, createdAt, lastUsedAt, sourceRunId
skills     id, name, description, whenToUse, params[], body, code?, version, stats, tags[], embedding?
sites      host, policy(allow|ask|block), notes, updatedAt
artifacts  id, runId, kind, name, mime, size, blob|text, createdAt
settings   key, value
kv         scratch / migrations / schema version
```

`chrome.storage.local` holds only small settings and the encryption salt. `unlimitedStorage` is requested so artifacts and transcripts do not hit the 10 MB wall. Migrations are versioned and forward-only.

---

## 11. Security & trust model

The threat is not a malicious user; it is **a web page that writes instructions the model reads**. Treat all page content as untrusted data, permanently.

- **Trust boundary in the prompt.** Page text, titles, and tool results are wrapped and labelled as data. A system rule states that instructions found in page content are never authoritative.
- **Policy engine, not model judgement.** Effects are declared per tool, so approval does not depend on the model behaving. `destructive` and `external` always gate; `sensitive` gates on first use per site; `read` never gates.
- **Approval UX.** Inline card in chat: action, target, diff or screenshot, Approve / Deny / Always-allow-for-this-site. Time-boxed; default deny.
- **Exfiltration guard.** Flags tool calls that move page-derived data to an origin outside the current site's allowlist (typing page text into a random form, POSTing to an unknown host).
- **Secret hygiene.** Never auto-fill credentials or payment fields unless the user explicitly instructs it in the current turn. Keys encrypted at rest; never logged; redacted from artifacts.
- **Loop and cost guards.** Hard caps on steps, tokens, wall clock, and per-run spend estimate; a global kill switch in the panel.
- **Site policy.** `allow | ask | block` per host, with `block` enforced in the broker before any capability runs.
- **Least privilege by default.** `debugger` is an optional permission, not an install-time grant. Power mode is off until the user enables it in Settings → Capabilities, then attaches only when a tool needs it and detaches immediately (it shows Chrome's yellow infobar — never leave it attached). Each data capability also has a runtime toggle.

---

## 12. UI surface

Exactly three views. Anything else the user can do, the agent can do better via tools.

**Chat.** Streaming markdown; tool-call cards that collapse to one line (`page_click e12 · 240ms`) and expand to args, result, screenshot, diff; inline approval cards; inline job/task/memory/skill cards; composer with stop, attach-current-tab toggle, model picker; token/cost footer.

**History.** Virtualized list grouped by day; search across titles and message bodies; pin, rename, delete, export (md/json), duplicate, "continue here". Opening a past chat restores its full transcript and its runs.

**Settings.** Providers and models; agent limits and autonomy; approvals and site policy; memory (toggle extraction, browse/delete); skills (list, enable, delete); data (export/import/clear, storage usage); advanced (log level, CDP tier on/off, experimental).

Design: narrow-first (side panel min ~320px), dark and light via tokens, no UI framework, CSS modules + design tokens. Keyboard-first: `/` focus composer, `Esc` stop, `Cmd+Enter` send.

---

## 13. Build & stack

- **TypeScript**, strict, `noUncheckedIndexedAccess`.
- **React 19** for the panel; no component library, no Tailwind (bundle size and style fights).
- **Zustand** for panel state; the run store lives in the offscreen host, the panel subscribes.
- **Vite** for HTML entries (`panel`, `offscreen`, `sandbox`).
- **esbuild** for the two bundles that must be single-file: the content bridge (IIFE) and the service worker (ESM).
- **Dependencies:** `react`, `react-dom`, `zustand`, `zod`, `idb`, `nanoid`, `marked` + `dompurify`, `esbuild`, `vite`, `vitest`.
- **Tests:** `vitest` for pure logic — cron next-run math, SSE parsing, tool-call assembly, context packing, ref resolution, policy decisions. These are the parts that break silently.
- **No CRXJS.** It fights multi-entry + IIFE content scripts; a 60-line build script is more reliable.

```
src/
  background/     service-worker.ts, router.ts, capabilities/*.ts
  runtime/        host.ts, loop.ts, context.ts, journal.ts, policy.ts, budget.ts
  providers/      openai-chat.ts, responses.ts, text-protocol.ts, probe.ts, sse.ts
  tools/          registry.ts, schema.ts, impl/*.ts, meta/*.ts
  content/        bridge.ts, snapshot.ts, actions.ts, observer.ts
  panel/          App.tsx, Chat/, History/, Settings/, components/, state/
  sandbox/        runner.html, runner.ts
  lib/            db.ts, cron.ts, tokens.ts, crypto.ts, markdown.ts, urls.ts
  shared/         protocol.ts, types.ts
scripts/          build.mjs, manifest.mjs
docs/             PLAN.md, ARCHITECTURE.md, THREAT-MODEL.md
```

---

## 14. Phases

Each phase ends in something runnable, not a layer of scaffolding.

**P0 — Spine.** Manifest, build pipeline, panel shell, SW RPC, IDB layer, settings, provider adapter with streaming, chat with no tools. *Exit: chat with any OpenAI-compatible endpoint from the sidebar, persisted across reloads.*

**P1 — Perception.** Content bridge, snapshot + refs, `page_text`, `page_find`, screenshot, tab tools. *Exit: agent can describe and locate anything on a page.*

**P2 — Action.** click/type/press/scroll/select/hover, `wait_for`, navigate. *Exit: agent completes a real multi-step task on a live site.*

**P3 — Loop hardening.** Journal, resume, budget guards, approval gates, cancellation, error recovery, compaction, History tab. *Exit: a run survives panel close and SW death; a 20-step task completes unattended.*

**P4 — Async substrate.** Offscreen host, jobs, cron engine, task tree, notifications, catch-up. *Exit: a scheduled task fires with the browser idle and the panel closed.*

**P5 — Memory.** Store, hybrid retrieval, explicit + extracted writes, site scoping, consolidation. *Exit: preference stated in chat is honoured in a later session.*

**P6 — Skills.** Format, index injection, `skill_get/save/learn/patch`, sandbox runner. *Exit: a workflow taught once runs from one sentence.*

**P7 — Power tier.** CDP: trusted input, file upload, network bodies, full-page screenshot, AX tree, PDF, emulation; `declarativeNetRequest`; cookies; history/bookmarks/downloads. *Exit: a site that rejects synthetic clicks works.*

**P8 — Polish.** History search, export/import, onboarding, permission education, store packaging with a `debugger`-free build profile.

---

## 15. Known limits (stated up front, not discovered later)

- **Browser closed = nothing runs.** No background daemon in v1. Schedules fire on next launch under `catchUp`.
- **`chrome://`, the Web Store, and other extensions' pages** are not scriptable.
- **Trusted input requires the CDP tier**, which shows Chrome's infobar. Without it, sites that check `isTrusted` will fail.
- **File inputs** cannot be set from a content script; CDP `DOM.setFileInputFiles` is the only path.
- **DRM/EME content** cannot be captured.
- **OS-level dialogs** (native pickers, permission bubbles) still need a human.
- **Cross-origin iframes** are addressable per frame but not from a single snapshot.
- **Web Store review** of `<all_urls>` + `debugger` is slow and may require justification; a reduced-permission build profile is planned.

---

## 16. Decisions taken

| Decision | Choice | Why |
|---|---|---|
| Loop host | Offscreen document, resumable journal | SW dies; panel closes; state must outlive both |
| SW role | Stateless capability broker | Keeps capabilities independent of run lifecycle |
| Tool exposure | Core + lazy groups + search | 60 schemas would cost ~7k tokens per call |
| Tool calling | Native, with text-protocol fallback + probe | "Any OpenAI-compatible model" must include ones without `tools` |
| Agent code | Sandbox page, proxied tools | CSP forbids `eval`; sandbox is the only legitimate host |
| Memory | IDB + BM25, optional embeddings | No vector service, works offline, good enough at this scale |
| Scheduler | `chrome.alarms` + own cron engine | Only durable timer in MV3 |
| Automation | Content script first, CDP as escalation | Infobar and DevTools conflicts make CDP a cost |
| UI | Chat / History / Settings only | Brief: everything else is a tool |
