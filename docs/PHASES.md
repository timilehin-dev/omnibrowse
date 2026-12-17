# Five-phase build plan

Order is deliberate: **prove what exists → make unattended action safe → make long runs resumable → make the agent judge its own work → then add new perception**. No phase starts until the previous phase's gate is green.

Each phase ends with `node scripts/verify.mjs` (typecheck, full build, store build, all Node tests) plus the browser checks named in that phase. Node tests prove logic; browser checks prove the extension actually works. Neither replaces the other.

---

## Phase 1 — Real-browser verification and diagnostics

**Need:** every capability so far is verified by type and unit test only. A single broken offscreen document or manifest detail outranks any new feature.

### Scope

- Turn `docs/VERIFY.md` into a deterministic pass/fail protocol covering the **redesigned sidebar** (dropdown navigation, compact composer, plus-button attachment, journal toggle), provider setup, perception/action, memory/skills, autonomy, CDP, guardrails, triggers, omnibox/shortcuts, document ingestion, export/erase and the circuit breaker.
- Add a **sanitised diagnostic export** in the `⋯` menu: extension version, manifest permissions, settings with all keys redacted, run summary counts, recent redacted audit entries, host status, and failed tool summaries. It must never contain an API key, a bearer token or full page text.
- Fix only defects found during the browser pass. No feature work in this phase.

### Deliverables

| File | Change |
|---|---|
| `docs/VERIFY.md` | Rewritten protocol; each check has expected result, failure signature and the exact step to paste into chat |
| `src/panel/diagnostics.ts` | `buildDiagnostics(): Promise<string>` and a Blob download trigger |
| `src/panel/app.ts` | `⋯` menu gains "Download diagnostics" |
| `src/test/diagnostics.ts` | Redaction and shape tests |
| `docs/VERIFY.md` §J | Recorded results of the manual pass |

### Acceptance criteria

- Load `dist/` unpacked with no manifest error.
- Sidebar dropdown switches all seven views; the journal opens/closes; the composer is one row.
- A run continues after closing the panel; a schedule fires; a debugger-attached CDP call detaches cleanly.
- Diagnostic export contains `"apiKey": "[redacted]"`, never `sk-`.
- Every VERIFY check is marked pass or recorded with a pasted failure signature.

### Tests

- **Unit:** `src/test/diagnostics.ts` — key/token/query redaction, no raw transcript text, bounded size, valid JSON.
- **Build:** manifest audit confirms `commands`, `omnibox`, `idle` and both manifest variants.
- **Manual:** full `docs/VERIFY.md` pass in Chrome, including Alt+Shift+O/N, `ob <task>`, a bookmark trigger and an attached `.docx`.

### Exit gate

`verify.mjs` green **and** no unresolved P0/P1 failure from the browser pass.

---

## Phase 2 — Provenance-tagged exfiltration guard

**Need:** triggers, schedules and fan-out can now act unattended. The current outbound guard knows *which channel* is used, not *where the text came from*. "Read this page, then type its contents into a form on another host" is still undetected.

### Scope

- Track page-derived excerpts for the duration of a run: a normalised fingerprint (case/punctuation/whitespace folded) of text returned by page-reading tools, capped and ring-buffered.
- Before an outbound or cross-origin action, compare argument strings against those fingerprints. If a match is being sent to a different host, block it under `standard`/`strict` autonomy and ask under attended runs. `full` autonomy opts out with an explicit notice.
- Apply the same check inside the sandbox driver, which already has its own approval gate.

### Deliverables

| File | Change |
|---|---|
| `src/runtime/provenance.ts` | `tagPageText(runId, text)`, `checkExfiltration(runId, args, targetHost)` |
| `src/runtime/agent.ts` | Call the guard before `executeTool`; tag outcomes of read tools |
| `src/runtime/sandbox/driver.ts` | Call the guard in `checkCall` |
| `src/shared/types.ts` | `Settings.exfiltrationGuard: boolean` (default `true`) |
| `src/panel/views/settings.ts` | Toggle and explanation under Safety |
| `src/tools/meta/system.ts` | Optional `provenance_status` for debugging |

### Acceptance criteria

- Same-host typing of quoted page text is allowed.
- A page excerpt typed into a form on a different host is refused with a clear reason.
- Whitespace/case changes do not evade detection; a coincidental short phrase does not trigger a false positive.
- Attended run shows an approval card; unattended `standard` denies; `full` proceeds and records a notice.
- Sandboxed `call()` cannot bypass the guard.

### Tests

- **Unit:** `src/test/provenance.ts` — normalisation, ring buffer cap, same-host allow, cross-host deny, false-positive guard, autonomy modes, sandbox parity.
- **Integration:** `src/test/loop.ts` — guard refusal appears as a tool outcome with actionable `content`.
- **Manual:** VERIFY §G expanded with a two-tab page-to-form transfer.

### Exit gate

`verify.mjs` green, no false positives in the 20-phrase fixture set, manual cross-host test behaves as specified.

---

## Phase 3 — Checkpoint and resume across host restart

**Need:** the plan survives an interruption, but an in-flight run does not. A browser restart loses the step position, the last tool result and the provider stream state.

### Scope

- Persist a small checkpoint after each committed step: run id, chat id, step index, plan item id, last tool outcome digest, transcript offset and provider usage.
- On service-worker wake (`onStartup`, alarm, message) and offscreen document creation, detect runs with `status=running` and resume from the last checkpoint instead of restarting the goal.
- Support **plan revision** as part of resume: the agent can mark an item obsolete, split it or reorder it; stale items are not blindly retried.
- Keep checkpoints bounded and redacted; erase-all and export include them.

### Deliverables

| File | Change |
|---|---|
| `src/runtime/checkpoint.ts` | `saveCheckpoint`, `loadCheckpoint`, `clearCheckpoint`, redacted digest |
| `src/runtime/agent.ts` | Write checkpoint after each step; accept a resume seed |
| `src/runtime/host/host.ts` | `resumePendingRuns()` on start |
| `src/background/service-worker.ts` | Wake hooks call resume; no duplicate run per chat |
| `src/runtime/planner.ts` | `revisePlan` action + tests |
| `src/panel/exportImport.ts` | Include checkpoints; erase them |

### Acceptance criteria

- Kill the offscreen document mid-run; the next wake resumes at the same step and does not re-execute the last successful tool.
- A browser restart resumes a queued/running task once, not twice.
- A plan item marked obsolete is skipped on resume.
- Checkpoint export contains no API key or full page text.

### Tests

- **Unit:** `src/test/checkpoint.ts` — round-trip, redaction, cap, corrupt-row tolerance; `src/test/planner.ts` — revision operations.
- **Integration:** `src/test/loop.ts` — fake host restart between steps, assert no duplicate tool call.
- **Manual:** VERIFY §E extended — close panel, kill offscreen, restart Chrome, confirm same-step resume.

### Exit gate

`verify.mjs` green, no duplicate side effects in the restart fixture, manual resume demonstrated once.

---

## Phase 4 — Agency hardening: verification, drift and budget awareness

**Need:** the agent can run long and parallel, but it does not yet judge whether its own claims are grounded or whether it has wandered from the goal.

### Scope

- **Verification gate:** require evidence records (source URL + exact excerpt + timestamp) for factual claims. Before the final answer, check that claims have evidence; otherwise downgrade them to "unverified" with a reason.
- **Goal-drift detector:** every N steps, compare recent actions to the original goal using a cheap model call. Inject a one-line correction into context, or stop after repeated drift.
- **Budget awareness:** inject remaining steps, estimated tokens and remaining spend into the system prompt so the model can choose a cheaper path before a hard cap fires.
- Reuse `settings.routing` for all three internal calls.

### Deliverables

| File | Change |
|---|---|
| `src/runtime/evidence.ts` | Evidence store, claim checker, bounded prompt block |
| `src/runtime/drift.ts` | Drift digest and decision (`continue` / `nudge` / `stop`) |
| `src/runtime/agent.ts` | Wire evidence, drift and budget line into the loop |
| `src/runtime/prompt.ts` | Evidence and budget sections |
| `src/test/{evidence,drift,budget}.ts` | New suites |

### Acceptance criteria

- A factual answer about a page carries at least one evidence record; an unsupported claim is labelled unverified.
- A forced drift scenario (agent starts booking a hotel during a flight task) produces a nudge or stop within three steps.
- The model sees remaining budget before the cap, not only after it.
- All three internal checks use the configured cheap model.

### Tests

- **Unit:** evidence matching, expiry, bounded size; drift detection with fake provider; budget formatting and routing selection.
- **Integration:** `src/test/loop.ts` — long-run fixture asserts nudge and no final claim without evidence.
- **Manual:** VERIFY new §K — run the travel dossier prompt and inspect evidence, drift and budget behavior.

### Exit gate

`verify.mjs` green, no verified claim without evidence in the fixture, drift stop demonstrable.

---

## Phase 5 — Perception expansion: page watch and structured extraction

**Need:** with trust and resume in place, add the two perception capabilities that unlock genuinely new workflows without a native host.

### Scope

- **Page watch:** register a watch on a selector/text pattern; a content observer detects changes, debounces, diffs, and starts a run with the diff. Cooldown per watch; store in `kv`; list/pause/delete from the Ledger notebook.
- **Structured extraction:** given a declared schema (field names, types, required flags), extract rows from page text or an attached CSV/XLSX, validate them, and return clean JSON plus explicit rejects.

### Deliverables

| File | Change |
|---|---|
| `src/tools/meta/watch.ts` | `watch_create/list/update/delete` |
| `src/content/observer.ts` | DOM mutation observer, debounce and diff |
| `src/runtime/watches.ts` | Watch store, cooldown, bus dispatch |
| `src/tools/impl/extract.ts` | `structured_extract` tool |
| `src/panel/views/ledger.ts` | Watch list with enable/disable |
| `src/test/{watch,structured}.ts` | New suites |

### Acceptance criteria

- A watch fires once when a selector's text changes, not on every mutation burst.
- Cooldown suppresses repeats; disabling a watch stops future runs.
- Extraction returns valid JSON matching the schema, with rejected rows explained.
- Extracting from an attached `.xlsx` works through the same path as page text.

### Tests

- **Unit:** watch store, cooldown, diff threshold, debounce; schema validation, required fields, type coercion, reject handling.
- **Integration:** `src/test/loop.ts` — watch diff starts exactly one run.
- **Manual:** VERIFY new §L — watch a live changing element and extract a table to validated JSON.

### Exit gate

`verify.mjs` green, no duplicate watch fires, schema output validates against the declared schema.

---

## Cross-phase rules

- No phase adds a capability before its browser checks pass.
- Every new tool follows the existing contract: `{ name, group, description, parameters, effects, approval, handler }` and returns `{ ok, summary, content, data, error? }`.
- Every new store row is included in export and erase.
- Every new outbound path is checked against site policy and unattended autonomy.
- Every phase updates `docs/CAPABILITIES.md`, `docs/VERIFY.md` and `README.md` in the same commit as the code.

## Explicitly outside these five phases

OAuth/email/Slack/Drive connectors, MCP server mode, PDF OCR, File System Access write-back, provenance beyond page text, and native OS automation. They remain in `docs/SCOPE.md` as excluded or connector-bound, not forgotten.
