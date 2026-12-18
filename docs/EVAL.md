# Evaluation: fixtures, scoreboard and replay

The eval harness runs the real `AgentSession` loop under Node with a scripted
provider queue, a fake page broker and the in-memory IndexedDB shim. It never
opens Chrome, makes a network call or needs a new dependency.

- Fixtures: `src/test/eval-fixtures.ts`
- Harness: `src/test/eval-harness.ts`
- Runner: `scripts/eval.mjs`
- Tests: `src/test/eval.ts`

## Commands

```sh
node scripts/eval.mjs                    # all fixtures, JSON report on stdout
node scripts/eval.mjs --filter read      # only fixtures tagged "read"
node scripts/eval.mjs --write-baseline   # write .tmp/eval-baseline.json
node scripts/eval.mjs --compare          # diff against that baseline
node scripts/eval.mjs --replay run.json  # score a recorded event log
```

Exit codes: `0` ok, `1` harness error / missed expectation / baseline diff /
unreadable replay, `2` usage error or missing baseline. `--compare` ignores
`elapsedMs`; a baseline diff exits `1`. Baselines live in `.tmp/` and are never
committed.

## Fixture format

```ts
{
  name: "find-then-click",
  tags: ["read", "act", "write"],
  goal: "Find the More information link and open it",
  turns: [
    { calls: [{ name: "page_find", args: { query: "More information" } }] },
    { calls: [{ name: "page_click", args: { ref: "e2" } }] },
    { text: "Opened the link.", finish: "stop" }
  ],
  expectedStatus: "done",
  expectedTools: ["page_find", "page_click"],
  maxSteps: 3,
  settings: { parallelToolCalls: true },   // optional Settings override
  approve: false,                          // optional approval answer
  source: "panel",                         // optional RunSource
  driftVerdicts: ["on-track\nStill on goal."],
  page: {
    title: "Example Domain",
    url: "https://example.com/",
    text: "Example Domain",
    snapshot: [{ ref: "e1", role: "heading", name: "Example Domain", depth: 0, flags: [] }],
    find: { "More information": [/* SnapshotNode[] */] },
    screenshot: "data:image/png;base64,...",
    ops: { click: { clicked: "e2", domChanged: true, effect: "opened" } }
  },
  rpc: { "tabs.list": { tabs: [/* TabInfo[] */] } }
}
```

`turns` are consumed in order by the fake provider. A turn with `calls` emits
native tool calls (or text-protocol calls when `settings.toolMode` is `text`);
a turn with only `text` and no calls finishes the run.

`page` supplies what the content bridge would answer: title, URL, text,
snapshot nodes, `find` results, a screenshot data URL, and per-op result bodies.
`rpc` overrides a whole broker method (`tabs.list`, `tabs.create`, `page.info`,
`page.op`, …). Values may be a function of the RPC params. `rpc` wins over
`page.ops`.

`expectedStatus` is checked against the terminal `RunStatus`. `expectedTools`
must appear among the settled tool attempts (including denied/error attempts),
and `maxSteps` is the maximum `run.steps`. All three must pass for
`matchesExpectation`.

## Metrics and report

Each row reports `success`, `status`, `expectedStatus`, `matchesExpectation`,
`steps`, `promptTokens`, `completionTokens`, `toolCalls`, `toolErrors`,
`retries`, `approvals`, `elapsedMs`, plus the fixture expectations
(`expectedTools`, `missingTools`, `maxSteps`).

`buildReport` adds `totals` and per-tag `tags` aggregates (same metrics plus
`fixtures` and `mismatches`). Tag keys are sorted, so `formatReport` is stable
JSON suitable for diffing.

## Replay event log

`replayRun(eventLog)` reconstructs one scoreboard row from JSON without a
provider. The format:

```json
{
  "version": 1,
  "name": "snapshot-then-answer",
  "goal": "Read example.com",
  "run": {
    "status": "done",
    "steps": 2,
    "toolCalls": 1,
    "promptTokens": 20,
    "completionTokens": 10,
    "startedAt": 1700000000000,
    "endedAt": 1700000000120
  },
  "messages": [/* Message[] journal */],
  "toolCalls": [
    { "name": "page_snapshot", "args": { "mode": "interactive" }, "status": "ok", "approval": "not-required" }
  ],
  "approvals": 0,
  "expectedStatus": "done",
  "tags": ["read"],
  "expectedTools": ["page_snapshot"],
  "maxSteps": 2
}
```

Only `run.status` is required. When `toolCalls` is absent, attempts are derived
from settled (`status !== "running"`) tool parts in `messages`. `approvals` is
derived from `approved`/`denied` attempts when omitted. `elapsedMs` comes from
`run.startedAt`/`run.endedAt` and is ignored by `compareReports`.
`buildEventLog(capture, meta)` produces this shape from a live harness capture.

The log is trusted: replay scores the recorded outcome, it does not re-run the
loop. A malformed log is a harness error (non-zero exit).

## Limitations

- Fixtures script the model turns; they measure loop mechanics and tool
  surfaces, not live model quality.
- Live Chrome behaviour (real DOM, navigation timing, debugger paths) still
  needs the separate live suite. This harness is offline by design.
- `elapsedMs` is the only non-deterministic field and is excluded from diffs.
