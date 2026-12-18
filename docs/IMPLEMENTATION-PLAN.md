# Implementation plan — suggestions 1–6

Scope: artifact-backed results, operation-style tools, explicit run state, unified
learning, plan state machine, and a two-stage tool selector. The decision-model
provider is included because suggestion 6 uses it and it is useful for several
gates.

This is a product/architecture plan, not a behaviour-preserving refactor. It
intentionally changes tool names, storage shapes and prompts where that buys a
smaller, more reliable system. Each phase must keep the gate green and ship with
its own tests and metrics.

## Guiding principles

- The model should choose *what* to do, not carry the whole page and transcript
  in its head.
- Raw observations belong in artifacts; context gets digests and references.
- State is explicit and reducer-owned. The transcript is an event log, not the
  source of truth.
- One capability should have one implementation. Memory and skill learning are
  the same pipeline with different candidate types.
- External classifiers are advisory. Policy, provenance and approval rules stay
  deterministic and local.
- Every phase is measured against a fixed task suite before it is kept.

## Decision-model layer

### What it is good for

The Vaaya-style decisions endpoint is a constrained classifier: it takes a
state string and a set of questions, and returns a choice with probabilities
and confidence. It is not a replacement for the main reasoning model. It is a
cheap, fast router and gate.

Observed behaviour from a live probe (no key is stored in this repo):

- Endpoint: `POST {baseUrl}/decisions`
- Request: `{ model, state, questions }`
- `choice` question: `{ type: "choice", instructions, criteria: { label: description } }`
- Response: `answers[id] = { type: "choice", choice, probabilities, confidence }`
- Also accepts `score` (`criteria` is a list) and `noul`; support them as
  pass-through but build the first integrations on `choice`.
- Response includes `usage` with token counts and cost.
- A 15-choice request took roughly 0.5 s and a few hundred tokens in the probe.
- The free model can return a different backing model name; never pin the
  response model.

### Configuration

Add a separate, optional provider block. Do not hard-code Vaaya or any URL.

```ts
type DecisionSettings = {
  enabled: boolean;
  baseUrl: string;      // e.g. https://vaaya.ai/api/llm/v1
  model: string;        // e.g. vaaya/free
  apiKey: string;
  timeoutMs: number;    // default 2500
};
```

The client appends `/decisions` to `baseUrl`, or accepts a full `endpoint`
override for providers with a different path. Empty config means disabled.

### Privacy and safety

- Build the `state` from an allowlisted summary: goal, current plan step, last
  tool names and outcomes, active host, and a short progress note.
- Never send page text, snapshots, cookies, storage values, user profile,
  memories, credentials, or tool payloads. Add a unit test that asserts this.
- The API key lives in settings, is masked in the UI, is never logged, and is
  not part of the export (the export already excludes settings).
- The decision call is best-effort. Timeout, 4xx, malformed response, or low
  confidence falls back to local heuristics. It never blocks a run.
- Treat the decision result as advice. Approval, provenance and site policy
  remain deterministic.

### Where it is used

1. Tool-family selection for suggestion 6.
2. Boolean/choice gates: needs a fresh snapshot, task looks done, should replan,
   candidate kind (memory/skill/preference/entity), risk hint for a write.
3. Model routing hints: cheap vs strong model for a step, subject to budget.

Do not use it to generate tool arguments or to reason about page content.

## Phase 0 — baseline and eval harness (1–2 days)

Build the scoreboard before changing behaviour.

- Add `scripts/eval.mjs` with a deterministic replay harness: recorded run
  events + mocked RPC/provider responses, so the loop can run under Node.
- Add a small live-Chrome suite for the paths that need a real DOM.
- Metrics: task success, steps, prompt/completion tokens, tool errors, retries,
  approval interruptions, wall time.
- Store a baseline JSON in `.tmp/` (not committed) and print a diff per phase.

Acceptance: the current branch can be replayed and produces a stable baseline.

## Phase 1 — decision provider (2–3 days)

- `src/providers/decision.ts`: request/response types, timeout, error mapping.
- `src/runtime/decisions.ts`: redacted state builder, cache, confidence policy,
  fallback, usage accounting.
- `src/shared/types.ts`: `DecisionSettings`.
- Settings UI: base URL, model, API key, timeout, enabled, test button.
- Tests with a local HTTP server: choice parse, timeout, 4xx, malformed JSON,
  cache hit, redaction, disabled path.

Acceptance: with the provider disabled the system is byte-identical in
behaviour; with it enabled a choice question returns a typed answer and a
low-confidence answer falls back.

## Phase 2 — suggestion 1: artifacts and delta snapshots (5–7 days)

- Extend the tool outcome with an artifact reference:
  `{ artifactId, kind, bytes, digest }`.
- Add `src/runtime/artifacts.ts`: content-addressed store, retention, read
  slices, text search.
- Add one `artifact_read` tool (`id`, optional query/range).
- Change page tools to return a compact digest plus the artifact reference.
  Keep `data` for small structured results.
- Content snapshot: track a DOM version/hash; return unchanged/diff/full.
- Panel: artifact inspector already exists; add the new references.

Acceptance: a snapshot-heavy run sends materially fewer transcript tokens; a
large result can be read back exactly; diff and full-snapshot paths are tested.

## Phase 3 — suggestions 3 and 5: run state and plan state machine (7–10 days)

These ship together because the plan is the main part of the state.

- `src/runtime/agent/run-state.ts`: typed state and reducer events.
  Fields: goal, plan, facts, entities, decisions, open questions, last actions,
  evidence/artifact ids, budget and drift counters.
- Replace the scattered loop notes (`summary`, `nudge`, `progressNote`,
  `driftNote`, `budgetNote`, `planNote`, `pendingVision`) with state fields and
  selectors.
- Build the model context from state; keep the transcript as an event log.
- Plan step shape: `{ id, text, status, precondition, evidence, blocker }`.
  The executor refuses completion without evidence.
- Version and migrate checkpoints; resume rebuilds state from the event log.
- Panel: plan timeline with evidence and blockers.

Acceptance: resume, drift, plan, budget and checkpoint suites pass; long-run
token use drops; a completed step always has evidence.

## Phase 4 — suggestion 4: unified learning pipeline (4–5 days)

- `src/runtime/learning.ts`: one digest builder, one provider call, one parser,
  one pending-review store.
- Candidate types: memory, skill/procedure, preference, entity.
- Add confidence, provenance (`runId`, `sourceUrl`), scope and supersession.
- Migrate the two pending-review keys into one versioned key.
- One review card with sections per candidate type.

Acceptance: memory and skill suites pass against the new pipeline; one provider
call per finished run; contradictions mark the old candidate superseded.

## Phase 5 — suggestion 2: operation-style tool families (7–10 days)

- Add `tools/ops/` with one dispatcher per domain:
  `page`, `tabs`, `cdp`, `storage`, `network`, `history`, `data`, `schedule`,
  `memory`, `skill`, `task`, `documents`.
- Each tool takes `op` plus a discriminated payload; validate and dispatch in
  one place.
- Migrate one domain per commit. Keep old tool names as thin aliases for one
  release, then remove them.
- Update the registry, prompt index, tests, docs and tool counts.

Acceptance: every capability remains reachable; approval, provenance and site
policy are applied once per family; the live tool count drops sharply; eval
success does not regress.

## Phase 6 — suggestion 6: two-stage tool selector (4–5 days)

- `src/runtime/tool-selector.ts`:
  - Stage 1: decision model chooses a tool family from a compact catalog.
  - Stage 2: local lexical/BM25 ranking picks the top K tools in that family.
  - Cache by hash(goal prefix + state + catalog version).
  - Gate: skip the external call when the mounted set is small or lexical
    confidence is high.
  - Fallback: existing `searchTools` plus default groups.
- Mount only the selected families for the next request; keep `toolbox_load`
  as the escape hatch.
- Log selection accuracy and latency.

Acceptance: selection accuracy beats the lexical baseline on the eval suite;
p95 added latency is within budget; disabled/offline paths behave exactly as
before.

## Phase 7 — final evaluation and docs (2–3 days)

- Re-run the eval suite and compare with Phase 0.
- Tune confidence thresholds, retention and tool K.
- Update `README.md`, `docs/CAPABILITIES.md`, settings help and this plan.
- Record the final tool count, token/step deltas and known risks.

## Expected code effect

| Change | Rough line effect |
| --- | ---: |
| Operation tool families | −2,000 to −2,500 |
| Artifact/digest path | −300, plus ~300 new |
| Run state + plan | −300 to −500 |
| Unified learning | −150 to −250 |
| Decision provider + selector | +200 to +300 |
| Generic list/detail views (follow-up) | −300 to −500 |

A realistic landing zone is 16–18k production lines with more capability, not
less.

## Risks

- Decision-model calibration may be poor on some questions. Use confidence
  thresholds, fall back locally, and measure per question type.
- Sending state to an external service is a privacy boundary. Redact, opt in,
  and never send page text or secrets.
- Tool consolidation can confuse models trained on the old names. Migrate
  gradually, keep aliases, and compare on the eval suite.
- Artifacts can grow without bound. Use content addressing, retention and
  explicit pins for evidence.
- Run-state migration can break resume. Version checkpoints and keep a
  read path for the old shape.

## Open questions

- Which decision model should ship as the documented example? Leave the field
  empty by default; document Vaaya as one option, not a dependency.
- Keep the text-protocol fallback as an optional adapter, or drop it?
- Artifact retention: per run, per chat, or a global cap?
- Tool alias deprecation window: one release or immediate removal?

## Immediate next step

Rotate the API key that was pasted into chat, then start Phase 0 and Phase 1.
The key must be entered through settings or a local environment variable, never
committed or written to a file in the repo.
