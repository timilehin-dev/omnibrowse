# OmniBrowse audit

Baseline commit `3211f5f` (branch `main`). Every number below was produced by a
command on that commit; commands are quoted so the claim can be re-checked.

## 1. Baseline and gate

```
$ node scripts/verify.mjs
0 typecheck errors
ok: build full
ok: build store
ok: tests
verify: all gates passed (typecheck, full build, store build, tests)
```

The test runner printed 45 `N checks passed` lines and 468 `ok` assertions.

```
$ find src -type f \( -name "*.ts" -o -name "*.css" -o -name "*.html" -o -name "*.json" \) ! -path "src/test/*" -print0 | xargs -0 cat | wc -l
25515
$ find src/test -type f \( -name "*.ts" -o -name "*.css" -o -name "*.html" -o -name "*.json" \) -print0 | xargs -0 cat | wc -l
8903
```

Line mix in production files: 20,331 code, 2,425 blank, 1,701 comment,
848 CSS, 177 JSON, 33 HTML.

## 2. Context and entry map

Five esbuild bundles, one manifest per distribution profile:

| Entry | Output | Runtime | Chrome surface |
| --- | --- | --- | --- |
| `src/panel/main.ts` | `panel.js` | side panel (DOM) | side-panel APIs, IndexedDB, bus |
| `src/background/service-worker.ts` | `service-worker.js` | MV3 worker | `cookies`, `browsingData`, `declarativeNetRequest`, `pageCapture`, `tabs`, `scripting`, `debugger`; debugger-backed tools stay refused until Power mode is enabled |
| `src/content/bridge.ts` | `content.js` | page content script | DOM + runtime messaging |
| `src/offscreen/offscreen.ts` | `offscreen.js` | offscreen document | bus, IndexedDB, providers |
| `src/sandbox/runner.ts` | `sandbox.js` | sandboxed iframe | no `chrome.*` |

`src/offscreen/offscreen.ts` is a 3-line boot file; the real host is
`src/runtime/host/host.ts`. `src/panel/main.ts` is a 37-line boot file; the app
is `src/panel/app.ts`.

## 3. Per-area inventory

```
$ for d in shared lib providers tools runtime background content panel offscreen sandbox; do
    find src/$d -type f \( -name '*.ts' -o -name '*.css' -o -name '*.html' -o -name '*.json' \) ! -path 'src/test/*' -print0 | xargs -0 cat | wc -l
  done
```

| Area | Lines | Responsibility |
| --- | --- | --- |
| `src/shared` | 569 | Types, RPC/bus envelopes, snapshot rendering and subtree math. |
| `src/lib` | 1,282 | Pure utilities: IndexedDB, text/url/csv/cost/redact/cron/vision, document decoders. |
| `src/providers` | 516 | OpenAI-compatible streaming, SSE, fallback chain, text protocol. |
| `src/tools` | 5,939 | Tool types, schemas, registry and all tool definitions/handlers. |
| `src/runtime` | 7,230 | Agent loop, host, memory/skills/sandbox/MCP, scheduling, quality gates. |
| `src/background` | 2,114 | Service worker, RPC routes, tabs, CDP, site gate, HTTP fetch. |
| `src/content` | 1,881 | DOM snapshot, element actions, page observer, bridge. |
| `src/panel` | 5,595 | Side-panel app, store, views, markdown, report, CSS. |
| `src/offscreen` | 13 | Host boot document. |
| `src/sandbox` | 199 | Sandbox runner and document. |

## 4. Dependency direction

Intended direction from the brief:
`shared → lib → providers → tools → runtime → background/panel/content`.

Observed edges:

* `shared` imports nothing outside itself. Good.
* `lib/providers-text.ts:1` imports `FallbackProvider` from `providers/fallback` — a backwards type edge (lib → providers).
* `providers/openai.ts:3` and `providers/fallback.ts:9` import `OpenAITool` from `tools/registry` — backwards (providers → tools).
* `tools/**` imports `runtime/**` in 11 places (`tools/impl/breadth.ts`, `tools/impl/extract.ts`, `tools/meta/{memory,plan,skill,system,trigger,watch}.ts`). This is the largest boundary leak: tool handlers call memory/skills/document services directly.
* `runtime/**` imports `tools/**` in 6 files (`runtime/agent.ts`, `runtime/policy.ts`, `runtime/sitePolicy.ts`, `runtime/host/host.ts`, `runtime/mcp/manager.ts`, `runtime/sandbox/driver.ts`). Together with the previous bullet this is a real `tools ↔ runtime` cycle.
* No runtime, tool, or shared module imports `background`, `panel`, or `content`. Good.
* `content` and `background` do not import the agent runtime; they meet through the RPC/bus contracts.

No module imports `background` from a lower layer, so the five-bundle boundary
is intact; the cycle is between two TypeScript layers inside the offscreen
bundle.

## 5. Hotspots

### Files over 300 lines

```
1226 runtime/agent.ts             1200 background/routes/breadth.ts
 949 runtime/host/host.ts          941 tools/impl/breadth.ts
 898 tools/defs.ts                 848 panel/styles.css
 810 content/actions.ts            587 panel/views/settings.ts
 570 tools/meta/skill.ts           560 content/snapshot.ts
 525 tools/meta/schedule.ts        495 panel/views/chat.ts
 489 tools/meta/task.ts            461 tools/impl/cdp.ts
 451 panel/markdown.ts             420 panel/store.ts
 418 runtime/skills/store.ts       406 shared/types.ts
 369 lib/cron.ts                   333 background/service-worker.ts
 333 panel/views/artifacts.ts      320 panel/views/history.ts
 318 tools/meta/memory.ts          315 runtime/memory/store.ts
 304 runtime/sandbox/driver.ts     285 providers/openai.ts
```

### Functions over 80 lines

```
runtime/agent.ts:336        AgentSession.loop               890
panel/views/settings.ts:104 SettingsView constructor        366
providers/openai.ts:77      streamCompletion               125
panel/markdown.ts:239       parseBlocks                    117
panel/report.ts:84          buildRunReport                 101
panel/views/chat.ts:392     ChatView.update                 99
panel/views/history.ts:230  HistoryView.row                 90
panel/app.ts:54             App constructor                 88
content/snapshot.ts:459     findNodes                       87
content/observer.ts:78      install                         83
content/snapshot.ts:167     implicitRole                    81
```

`AgentSession.loop` owns context seeding, prompt assembly, provider calls,
tool execution, checkpointing, compaction, drift and budget in one function.
`SettingsView`'s constructor builds every control and the whole form inline.

### Switch / if ladders

* `content/snapshot.ts:167` `implicitRole`: long tag/role ladder.
* `content/actions.ts:663` `waitFor`: eight-branch condition ladder.
* `background/routes/breadth.ts:556` `cdp.emulate`: per-parameter override ladder.
* `runtime/host/host.ts:861` `handleRequest`: seven-case bus switch.
* `tools/impl/cdp.ts` / `tools/meta/skill.ts`: repeated argument-shape branches.

## 6. Duplication candidates

Confirmed by grep; locations name both copies.

1. **Model completion closure.** The same abort-controller + `streamCompletion`
   + timeout + `return turn.text` block appears six times:
   `runtime/agent.ts:298`, `:818`, `:845`, `runtime/host/host.ts:503`, `:538`,
   `:579`. Only the model, token cap and timeout differ.
2. **`describeError` copies.** `shared/protocol.ts:62` already exports it, but
   `background/cdp.ts:3` and `background/routes/breadth.ts:34` re-implement it
   as `textOf`.
3. **RPC sender.** `panel/rpc.ts:1` and `runtime/host/host.ts:83` are the same
   `chrome.runtime.sendMessage` promise wrapper.
4. **Blob download.** `panel/exportImport.ts:83`, `panel/report.ts:169`,
   `panel/diagnostics.ts:116`, `panel/views/artifacts.ts:50` each build a link,
   click it and revoke the URL.
5. **UTF-8 base64.** `lib/documents/index.ts:26` and `tools/impl/breadth.ts:10`
   have the same chunked `TextEncoder`/`btoa` implementation.
6. **Parameter validation.** `background/routes/breadth.ts:20-90` defines
   `num/reqNum/str/reqStr/bool/strList/absoluteUrl`; `background/service-worker.ts:27`
   defines its own `num/str`; tool handlers re-check types by hand. One shared
   `lib/params.ts` can serve all three.
7. **Tool definition boilerplate.** Every one of the 95 handler-level tools repeats
   `group/effects/approval` and the
   `parameters: { type: "object", properties: { ... } }` wrapper. 36 tools in
   `tools/defs.ts` alone share the exact five-line prefix.
8. **Tool outcome literals.** 154 `ok: true` and 121 `ok: false` object literals
   repeat the same `{ok, summary, content, data, error}` shape.
9. **Ref-op failure block.** `tools/defs.ts` repeats the
   `if (guard.failure) return { ok:false, summary, content, error, data }` block
   for `page_click`, `page_type`, `page_press`, `page_select` (four copies).
10. **`observeAfter` call shape.** The same tab/frame argument extraction and
    observation return appears after every mutating page tool.
11. **Review card.** `panel/components/memoryCard.ts` and
    `panel/components/skillCard.ts` share checkbox map, change handler, save
    button and dismiss button logic.
12. **View refresh guard.** `panel/views/{history,jobs,ledger,artifacts,rules,settings}.ts`
    repeat signature comparison and `lastState` handling.
13. **Store helpers.** `runtime/memory/store.ts:100` and
    `runtime/skills/store.ts:100` each define `newId`, `cleanTags`; both have
    the same `db.byIndex`/`db.put` list-and-save shape.
14. **Settings checkboxes.** `panel/views/settings.ts:180-250` repeats the same
    `input type=checkbox` + `change` listener eight times.
15. **`clip` helper.** `tools/meta/memory.ts:22` and `tools/meta/skill.ts:18`
    are identical.
16. **CSS duplicate bodies.** 20 rule bodies are duplicated with different
    selectors (for example `.btn.primary` and `.icon-send.primary`); merging
    them keeps the cascade identical only where the selectors have equal
    specificity, so this is done case by case.

## 7. Dead code and unused exports

Confirmed by a whole-tree symbol count and `tsc` (no unused-export errors are
enabled, so the list is from grep):

| Symbol | File |
| --- | --- |
| `isVisibleNow` | `content/snapshot.ts` |
| `truncateTail`, `countWords`, `approxTokensFromWords` | `lib/text.ts` |
| `formatTokens` | `panel/cost.ts` |
| `summarizeForTitle` | `runtime/context.ts` |
| `ApprovalDecision`, `describeApproval` | `runtime/policy.ts` |
| `buildSystemPrompt` | `runtime/prompt.ts` |
| `Role`, `SnapshotPayload`, `ModelProfile` | `shared/types.ts` |
| `errorOf` | `tools/errors.ts` |
| `isKnownTool` | `tools/registry.ts` |

`buildSystemPrompt` is documented as a backward-compatible wrapper but has no
caller in `src`. `SnapshotPayload` and `ModelProfile` are unused contract
types; removing them does not change any runtime shape because they are types
only.

## 8. Latent bugs (reported, not fixed)

1. **Resumed scheduled runs never record their job result.**
   `runtime/host/host.ts:626` calls
   `recordJobResult(run.taskId, status)` when `source === "schedule"`, but
   `run.taskId` is a task id, not a job id; `Run` has no `jobId` field.
   A scheduled run that is resumed after a host restart therefore reports its
   result against a non-existent job. Suggested fix: persist `jobId` on `Run`
   at start and pass `run.jobId` here.
2. **Duplicate Appearance block in Settings.**
   `panel/views/settings.ts:382` and `:392` render the same "Appearance"
   section twice. This is user-visible. Suggested fix: delete the second copy.
   Left in place because it is a UX change.
3. **`streamCompletion` can resolve without a usable body.**
   `providers/openai.ts:77` reads the response body through `readSse`; an
   empty 200 response resolves with empty text rather than a provider error.
   The loop then commits an empty assistant message. Suggested fix: treat an
   empty text + no tool calls as a provider error with the same retry path.
4. **`readingList` is a Chrome 120+ API behind a cast.**
   `background/routes/breadth.ts:1195` casts `chrome` to reach
   `chrome.readingList`. On Chrome 116 (the build target) the call throws a
   `TypeError`, which the route surfaces as an unhelpful error. Suggested fix:
   return a clear "reading list needs Chrome 120+" message when the API is
   absent.
5. **Drift check skips the final-step guard twice.**
   `runtime/agent.ts:1170` uses `step < settings.maxSteps - 1` for the drift
   check, and `continue` on an inconclusive report skips the natural-exit
   bookkeeping only because the check is the last statement in the loop. It is
   correct today but fragile: any statement added after it is skipped when a
   drift check is inconclusive.

## 9. Proposed target tree and move map

```
src/shared/        types/ (split by domain, index.ts barrel), protocol.ts, bus.ts
src/lib/           db, text, url, redact, cron, csv, cost, vision, params,
                   download, bytes, documents/
src/providers/     openai, sse, fallback, text-protocol
src/tools/         defs/ (types, helpers, page, tabs, index), registry,
                   schema, errors, outcome, refop, settle,
                   impl/{data,storage,history,cdp,documents,extract},
                   meta/{memory,schedule,task,skill,plan,system,watch,trigger,code}
src/runtime/       agent/{session,loop,calls,prompt-notes},
                   host/{host,runs,tasks,extraction,titles,approvals},
                   memory/ skills/ sandbox/ mcp/, plus the flat quality modules
src/background/    service-worker, routes/{cdp,cookies,history,downloads,
                   storage,blocking,capture,misc,index}
src/content/       bridge, dom, snapshot/, actions/, observer
src/panel/         app, store/, dom, markdown/, views/, components/,
                   styles/ (concatenated back to panel.css by the build)
```

| Current file | Target | Reason |
| --- | --- | --- |
| `runtime/agent.ts` | `runtime/agent/session.ts` + `loop.ts` + `calls.ts` | 1,226 lines and one 890-line function |
| `runtime/host/host.ts` | `host/host.ts` + `runs.ts` + `tasks.ts` + `extraction.ts` + `titles.ts` | 949 lines, four responsibilities |
| `background/routes/breadth.ts` | `routes/{cdp,cookies,history,downloads,storage,blocking,capture}.ts` + `index.ts` | 1,200 lines, nine domains |
| `tools/impl/breadth.ts` | `tools/impl/{data,storage,history,capture}.ts` | 941 lines, 22 tools |
| `tools/defs.ts` | `tools/defs/{types,helpers,page,tabs,index}.ts` | 898 lines |
| `content/actions.ts` | `content/actions/{click,input,keys,scroll,wait,index}.ts` | 810 lines |
| `panel/views/settings.ts` | `views/settings/{index,fields,sitePolicies}.ts` | 587 lines |
| `tools/meta/skill.ts` | `meta/skill/{index,code}.ts` | 570 lines |
| `content/snapshot.ts` | `content/snapshot/{index,roles,walk}.ts` | 560 lines |
| `tools/meta/schedule.ts` | `meta/schedule/{index,cronTools}.ts` | 525 lines |
| `panel/views/chat.ts` | `views/chat/{index,composer,timeline}.ts` | 495 lines |
| `tools/meta/task.ts` | `meta/task/{index,fanout}.ts` | 489 lines |
| `tools/impl/cdp.ts` | `tools/impl/cdp/{index,input,emulation}.ts` | 461 lines |
| `panel/markdown.ts` | `panel/markdown/{index,math,blocks}.ts` | 451 lines |
| `panel/store.ts` | `panel/store/{state,actions,selectors}.ts` | 420 lines |
| `runtime/skills/store.ts` | `skills/store/{index,markdown,search}.ts` | 418 lines |
| `shared/types.ts` | `shared/types/*.ts` + barrel | 406 lines |
| `panel/styles.css` | `panel/styles/*.css` concatenated by `scripts/build.mjs` | 848 lines; build must keep emitting one `panel.css` |

No logic changes are made in the move/split commits; imports are updated and
the gate is run before each commit.
