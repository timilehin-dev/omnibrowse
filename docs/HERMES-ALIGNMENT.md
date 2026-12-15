# Hermes alignment

How OmniBrowse compares to [Hermes Agent](https://github.com/NousResearch/hermes-agent) (Nous Research, Feb 2026, MIT) and what we adopt from its architecture.

Hermes is a terminal-native Python agent. We are a browser-native TypeScript extension. The loop, memory layering, skill standard and delegation model transfer cleanly; the terminal backends, messaging gateway and training pipeline do not.

---

## Side by side

| Hermes | OmniBrowse | State |
|---|---|---|
| ReAct loop (observe → reason → act) | `runtime/agent.ts` loop: observe → act → verify | **aligned** |
| `SKILL.md` per agentskills.io (frontmatter + body, progressive disclosure) | Skills store + `skillIndex` + `skill_get` | **aligned this pass** — import/export, `requires_toolsets`, `fallback_for_toolsets` |
| Skill auto-creation after qualifying tasks (≥5 tool calls, error recovery, user correction) | `skills/extraction.ts` — post-run review card, user confirms | **aligned** |
| `SOUL.md` global personality | Standing document `soul` (1,500 char budget) | **added** |
| `MEMORY.md` durable notes (~2,200 chars, consolidated) | Standing document `memory` (2,200 chars) | **added** |
| `USER.md` user model (~1,375 chars) | Standing document `user` (1,400 chars) | **added** |
| FTS5 transcript search ("what did I do last Tuesday") | `conversation_search` over an in-memory inverted posting-list index | **added** — token postings, not a linear scan |
| Honcho dialectic user modeling (external service) | Local `USER.md` conclusions; no external dependency | **adapted** |
| BM25-free fact memory | BM25 fact store with scopes + decay | **already ahead** |
| Subagents with their own iteration budget | `task_*` — each task gets its own `AgentSession` and run budget | **aligned** |
| Programmatic tool calling (`execute_code`) | `execute_code` tool — sandbox with `call(tool, args)` | **aligned** |
| MCP client (Streamable HTTP) | `runtime/mcp/*` — configured servers appear as `mcp_<server>_<tool>` | **client aligned** (no server mode) |
| Ordered provider fallback chains | `providers/fallback.ts` — Settings ▸ Fallback providers | **aligned** |
| LLM context compression | `runtime/compaction.ts` + `runtime/run-context.ts` — a per-run wire transcript that is seeded once and grows by one atomic batch per step; whole old batches are evicted and rolled into a single bounded summary | **aligned, now cache-friendly** |
| Stable context prefix (prompt caching) | `runtime/prompt.ts` split into `buildStablePrompt` (head) + `buildFreshContext` (tail), so the cacheable prefix stays byte-identical across a run | **added this pass** |
| Independent tool calls in one step | `AgentSession.splitCalls` — read-only, approval-free, allow-policy calls group into a parallel wave (cap 4); writes/approvals run ordered, never racing | **added this pass** |
| Periodic internal nudges to persist knowledge | `AgentSession` knowledge nudge — after 8 tool calls without a consolidation call, one line prompts the agent to record durable knowledge or learn a skill | **added this pass** |
| Cron scheduler with catch-up | `schedule_*` + `scheduler.ts` | **aligned** |
| Six terminal backends (local/Docker/SSH/…) | Browser is the environment | **not applicable** |
| Multi-platform gateway (Telegram, Slack, …) | Side panel is the surface | **not applicable** |
| Atropos RL / trajectory capture | none | **not applicable** |

---

## What this pass changed

### 1. agentskills.io protocol compatibility

The skill format now round-trips with Hermes, Claude Code, Cursor and the rest of the agentskills.io ecosystem.

- `parseSkillMarkdown` reads `requires_toolsets` and `fallback_for_toolsets`.
- `toSkillMarkdown(skill)` serialises back to `SKILL.md` (YAML frontmatter + body, code lifted back into a fenced `js` block).
- `skill_import` ingests a pasted `SKILL.md`; `skill_export` produces one.
- `isSkillActive(skill, mountedToolsets)` implements conditional activation: a skill with `requires_toolsets` is offered only when every listed group is mounted; one with `fallback_for_toolsets` disappears once a listed group is available. `skillIndex` now filters on this against the run's mounted groups.

This maps naturally onto our tool groups: a skill that needs CDP says `requires_toolsets: [cdp]` and stays hidden until the agent mounts that group.

### 2. Standing documents (the always-on memory layer)

Three bounded documents, injected into every system prompt:

| Document | Budget | Purpose |
|---|---|---|
| `soul` — SOUL.md | 1,500 chars | How the agent talks: tone, directness |
| `memory` — MEMORY.md | 2,200 chars | Durable notes about the work |
| `user` — USER.md | 1,400 chars | Stable conclusions about the user |

- Stored in the `kv` store as `doc:soul`, `doc:memory`, `doc:user`.
- `appendDocument` evicts the oldest bullets once a budget is exceeded, and reports what fell out so the agent can consolidate.
- `documentsBlock()` clamps for injection so the prompt never overflows; `writeDocument` reports `overBudget` rather than silently truncating.
- Managed by the `memory_document` tool (`read` / `append` / `replace`).

### 3. Transcript recall

`conversation_search` is backed by an in-memory **inverted posting-list index** (token → message ids), built lazily from the message store and reused across repeated calls in a session. The index is invalidated on any mutation of the `messages` store (a hook in `lib/db`), so a freshly written or deleted message is always visible on the next call — including writes that bypass `chatStore`. Scoring is coverage-based and matches the old linear scan exactly: a message's score is the number of *distinct* query tokens it contains, with recency as the tiebreak, so ranking is unchanged and only the mechanism is faster. The index still caps at the most recent 8,000 messages, adequate for a personal browser agent; the posting lists make the per-query pass O(query tokens + candidates) rather than O(every message × every token).

---

## Performance pass: cache-friendly loop and parallel reads

The loop was redesigned so long runs cost far fewer tokens and finish faster. Three changes, all in `runtime/`:

- **Cache-friendly context (`run-context.ts` + split `prompt.ts`).** The old loop re-read, re-trimmed and re-rendered the whole transcript on every step, and its single system message interleaved volatile bits (current tab, memory recall, skill index) with the expensive stable bits (catalog, standing docs), so no provider prefix could ever stay byte-identical between steps. Now: the prompt is a **byte-stable head** (`buildStablePrompt`: identity, standing docs, catalog, environment, protocol) plus a short **fresh tail** (`buildFreshContext`: current tab + memory + skills) sent as separate system messages. The transcript is a per-run `RunContext` seeded once and grown by one **atomic batch** per step (an assistant turn with `tool_calls` stays bound to its tool results; a text-protocol TOOL-RESULT stays bound to the turn that issued it). When it overgrows the budget, a two-rung **compaction ladder** runs: first, **result pruning** (`pruneResults`) collapses large tool results in older batches to a bounded head + tail for free — the model already saw the full output, and pruning is idempotent so the pruned bytes stay stable for the prefix cache; only if the wire is still over does it **evict** whole old batches and roll them into one bounded summary via `summarizeWire` / `summariseRollingSummary` — summarised, never stacked. Eviction only happens **after** the summary succeeds, so a provider failure loses nothing and retries next step. `planEviction` is deliberately pure (peek, don't shift) so the plan can't double-drop unsummarised batches — a regression the new `context-engine` test suite pins down.
- **Parallel reads (`splitCalls`).** A step's tool calls are grouped into execution segments in the model's order: consecutive independent read-only calls (read effect, no approval, allow-policy site) fire as a parallel wave capped at `PARALLEL_WAVE` (4); anything that writes, needs approval, or runs on an `ask` site runs alone and in order. A failing wave member degrades to a per-part error and the wave continues. Two settings gate it: `parallelToolCalls` (default on) and it never applies to unattended-gated or ask-site calls.
- **Knowledge nudge.** After `NUDGE_EVERY` (8) tool calls with no consolidation call (`memory_document`, `memory_write`, `conversation_search`, `skill_learn`, `skill_save`), the loop injects one line nudging the agent to persist durable knowledge or learn a skill. It fires once and the meter restarts. Toggled by the `knowledgeNudge` setting (default on).

All three are exposed in Settings (▸ Agent): “Run independent reads in parallel” and “Consolidation nudges”. The agent's public API (`AgentSession`, `AgentEvents`) is unchanged, so the panel, host and the loop tests work as before.

---

## Deliberately not adopted

- **Terminal backends.** Docker/SSH/Modal isolation has no meaning here; our sandbox is a `sandbox` page with no `chrome.*` access.
- **Multi-platform gateway.** The side panel is the interface. A gateway would be a separate product.
- **Honcho.** It is an external service and its task-performance claims are unverified. `USER.md` captures the same idea ("store conclusions, not transcripts") without the dependency.
- **Atropos / trajectory capture.** Training infrastructure, out of scope.
- **Auto-skill creation without review.** Hermes writes `SKILL.md` autonomously. We have a review-card pattern for memory extraction; skills should use the same gate before this is enabled.

---

## Implemented since the mapping was written

- **Closed learning loop**: `runtime/skills/extraction.ts` gates on the Hermes criteria (≥5 tool calls, error recovery, user correction — a goal phrase like "no, I meant…"), distils a candidate with one model call and surfaces a review card. Nothing is saved until the user confirms.
- **`execute_code`**: first-class tool in the `skill` group; runs in the sandbox with `call(tool, args)`, `params`, captured console and a shared budget with the driver.
- **Context compression**: `runtime/compaction.ts` summarises the turns that no longer fit, cached per dropped-count so long runs do not re-summarise every step. Falls back to the old trimmed note when the model call fails.
- **Provider fallback chains**: `providers/fallback.ts` — ordered chain, retried only for errors a different provider could fix (429/5xx/404/408, network); never restarts once text has streamed.
- **MCP client**: `runtime/mcp/*` — Streamable HTTP JSON-RPC, initialize handshake with `Mcp-Session-Id`, SSE responses, tools registered dynamically into the registry as `mcp_<server>_<tool>`. Server mode (exposing OmniBrowse to other MCP clients) is still out.

## What the sandbox review changed

The sandbox claimed approval and policy gates it did not enforce. Fixed and probed:

- Sandbox `call()` now refuses tools that need approval, tools from unmounted groups, and calls to `block`/`ask` sites.
- The driver no longer posts into a void when `sandbox.html` fails to load — it fails in ~3s with a clear error.
- The runner honours the driver's budget instead of its own fixed 20s (a skill doing several slow tool calls was being killed early).
- `destroy()` no longer leaks the window listener; the run slot is reserved before the async iframe wait, closing a two-caller race.

New probes: 11 checks execute the real runner module against a simulated sandbox page (code execution, `call()` round-trip, refusal, timeout, serialisation, busy rejection, foreign-source rejection), and 4 more cover the driver gates.
