import assert from "node:assert/strict";

import { EVAL_FIXTURES, FIXTURE_NAMES, type EvalFixture } from "./eval-fixtures";
import {
  EVAL_SCENARIOS,
  buildEventLog,
  buildReport,
  compareReports,
  formatReport,
  replayRun,
  runEvalSuite,
  runFixture,
  runScenario,
  type EvalReport,
  type RunScenarioOptions,
  type ScenarioMetrics
} from "./eval-harness";
import type { RunStatus } from "../shared/types";

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`FAIL  ${name}`);
    console.error(error);
    process.exitCode = 1;
  }
}

const STATUSES: RunStatus[] = ["running", "done", "error", "cancelled", "budget", "over-budget", "drift"];

function scenarioOptions(fixture: EvalFixture, chatId: string): RunScenarioOptions {
  return {
    chatId,
    text: fixture.goal,
    turns: fixture.turns,
    settings: fixture.settings,
    approve: fixture.approve,
    screenshot: fixture.page?.screenshot !== undefined,
    driftVerdicts: fixture.driftVerdicts,
    source: fixture.source,
    page: fixture.page,
    rpc: fixture.rpc
  };
}

function cloneReport(report: EvalReport): EvalReport {
  return JSON.parse(JSON.stringify(report)) as EvalReport;
}

let suiteRun: ReturnType<typeof runEvalSuite> | undefined;
function runSuiteOnce(): ReturnType<typeof runEvalSuite> {
  suiteRun ??= runEvalSuite(EVAL_FIXTURES);
  return suiteRun;
}

console.log("\neval fixtures");

await check("there are at least 10 fixtures with unique names", () => {
  assert.ok(EVAL_FIXTURES.length >= 10, `only ${EVAL_FIXTURES.length} fixtures`);
  assert.equal(new Set(FIXTURE_NAMES).size, FIXTURE_NAMES.length, "fixture names must be unique");
});

await check("every fixture has a goal, tags, turns and a valid expected status", () => {
  for (const fixture of EVAL_FIXTURES) {
    assert.ok(fixture.name.trim().length > 0, "name is empty");
    assert.ok(fixture.goal.trim().length > 0, `${fixture.name}: goal is empty`);
    assert.ok(fixture.tags.length > 0, `${fixture.name}: no tags`);
    assert.equal(new Set(fixture.tags).size, fixture.tags.length, `${fixture.name}: duplicate tags`);
    assert.ok(fixture.turns.length > 0, `${fixture.name}: no turns`);
    assert.ok(STATUSES.includes(fixture.expectedStatus), `${fixture.name}: bad expectedStatus`);
    if (fixture.maxSteps !== undefined) {
      assert.ok(Number.isInteger(fixture.maxSteps) && fixture.maxSteps > 0, `${fixture.name}: bad maxSteps`);
    }
    for (const tool of fixture.expectedTools ?? []) {
      assert.ok(typeof tool === "string" && tool.trim().length > 0, `${fixture.name}: bad expected tool`);
    }
    for (const turn of fixture.turns) {
      assert.ok(
        (turn.text ?? "").trim().length > 0 || (turn.calls?.length ?? 0) > 0,
        `${fixture.name}: a turn has neither text nor calls`
      );
    }
  }
});

await check("page fixtures have unique snapshot refs and no duplicate find entries", () => {
  for (const fixture of EVAL_FIXTURES) {
    const nodes = fixture.page?.snapshot ?? [];
    assert.equal(new Set(nodes.map((node) => node.ref)).size, nodes.length, `${fixture.name}: duplicate snapshot ref`);
    for (const node of nodes) {
      assert.ok(node.ref && node.role, `${fixture.name}: snapshot node without ref/role`);
      assert.ok(Array.isArray(node.flags), `${fixture.name}: snapshot node without flags`);
    }
    for (const [query, results] of Object.entries(fixture.page?.find ?? {})) {
      assert.ok(query.length > 0, `${fixture.name}: empty find query`);
      assert.ok(Array.isArray(results), `${fixture.name}: find result is not an array`);
    }
  }
});

await check("EVAL_SCENARIOS is the legacy view of the same fixture names", () => {
  assert.deepEqual(
    EVAL_SCENARIOS.map((scenario) => scenario.name),
    FIXTURE_NAMES
  );
});

console.log("eval fixtures: run");

await check("the whole fixture suite matches every expectation without harness errors", async () => {
  const run = await runSuiteOnce();
  assert.equal(run.harnessError, false, "a fixture threw");
  assert.equal(run.mismatch, false, "a fixture missed its expectation");
  for (const row of run.report.scenarios) {
    assert.equal(row.matchesExpectation, true, `${row.name}: ${row.status} / missing ${row.missingTools.join(",")}`);
  }
  assert.equal(run.report.scenarios.length, EVAL_FIXTURES.length);
  assert.equal(run.report.totals.scenarios, EVAL_FIXTURES.length);
  assert.equal(run.report.totals.mismatches, 0);
});

await check("per-tag aggregates cover every fixture and sum to the totals", async () => {
  const run = await runSuiteOnce();
  const tags = Object.values(run.report.tags);
  assert.ok(tags.length > 0, "no tag aggregates");
  assert.equal(
    tags.reduce((sum, tag) => sum + tag.fixtures, 0),
    EVAL_FIXTURES.reduce((sum, fixture) => sum + fixture.tags.length, 0)
  );
  for (const tag of tags) {
    assert.equal(tag.tag, tag.tag.trim());
    assert.ok(tag.fixtures > 0);
    assert.ok(tag.success <= tag.fixtures);
  }
});

await check("a single fixture row carries its tags, expectations and metrics", async () => {
  const fixture = EVAL_FIXTURES.find((entry) => entry.name === "find-then-click");
  assert.ok(fixture);
  const row = await runFixture(fixture);
  assert.equal(row.status, "done");
  assert.equal(row.success, true);
  assert.equal(row.matchesExpectation, true);
  assert.deepEqual(row.tags, fixture.tags);
  assert.deepEqual(row.expectedTools, fixture.expectedTools);
  assert.deepEqual(row.missingTools, []);
  assert.ok(row.steps <= (fixture.maxSteps ?? Infinity));
  assert.ok(row.toolCalls >= 2);
});

console.log("eval fixtures: replay");

await check("buildEventLog + replayRun round-trips a fixture's metrics", async () => {
  const fixture = EVAL_FIXTURES.find((entry) => entry.name === "snapshot-then-answer");
  assert.ok(fixture);
  const capture = await runScenario(scenarioOptions(fixture, "eval-replay-roundtrip"));
  const log = buildEventLog(capture, {
    name: fixture.name,
    goal: fixture.goal,
    expectedStatus: fixture.expectedStatus,
    tags: fixture.tags,
    expectedTools: fixture.expectedTools,
    maxSteps: fixture.maxSteps
  });
  const replayed = replayRun(log);
  const original = await runFixture(fixture);

  for (const field of [
    "name",
    "status",
    "success",
    "steps",
    "promptTokens",
    "completionTokens",
    "toolCalls",
    "toolErrors",
    "retries",
    "approvals",
    "matchesExpectation"
  ] as const) {
    assert.equal(replayed[field], original[field], `replay ${field} differs`);
  }
  assert.deepEqual(replayed.tags, original.tags);
  assert.deepEqual(replayed.expectedTools, original.expectedTools);
  assert.deepEqual(replayed.missingTools, original.missingTools);
  assert.equal(replayed.maxSteps, original.maxSteps);
});

await check("replay derives attempts from messages when toolCalls is absent", async () => {
  const fixture = EVAL_FIXTURES.find((entry) => entry.name === "approval-denied");
  assert.ok(fixture);
  const capture = await runScenario(scenarioOptions(fixture, "eval-replay-messages"));
  const log = buildEventLog(capture, {
    name: fixture.name,
    expectedStatus: fixture.expectedStatus,
    expectedTools: fixture.expectedTools
  });
  delete log.toolCalls;
  delete log.approvals;
  delete log.run.toolCalls;
  const replayed = replayRun(log);
  assert.equal(replayed.toolCalls, 1, "one denied attempt is still a tool call");
  assert.equal(replayed.approvals, 1, "the denied approval is derived from the journal");
  assert.deepEqual(replayed.missingTools, []);
  assert.equal(replayed.matchesExpectation, true);
});

await check("replay flags a status mismatch instead of throwing", () => {
  const replayed = replayRun({
    version: 1,
    name: "mismatch",
    run: { status: "done", steps: 1, toolCalls: 0 },
    expectedStatus: "budget"
  });
  assert.equal(replayed.success, true);
  assert.equal(replayed.matchesExpectation, false);
});

await check("replay rejects a log without a terminal run row", () => {
  assert.throws(() => replayRun({ version: 1 } as never), /run\.status/);
});

console.log("eval fixtures: report");

await check("formatReport is stable JSON with sorted tag keys", async () => {
  const fixture = EVAL_FIXTURES.find((entry) => entry.name === "tab-list");
  assert.ok(fixture);
  const report = buildReport([await runFixture(fixture)]);
  const text = formatReport(report);
  assert.equal(text.endsWith("\n"), true);
  const parsed = JSON.parse(text) as EvalReport;
  assert.deepEqual(Object.keys(parsed.tags), Object.keys(parsed.tags).sort());
  assert.equal(parsed.version, 2);
});

await check("compareReports ignores elapsedMs but catches token and tag changes", async () => {
  const fixture = EVAL_FIXTURES.find((entry) => entry.name === "text-summary");
  assert.ok(fixture);
  const row: ScenarioMetrics = await runFixture(fixture);
  const baseline = buildReport([row]);

  const shifted = cloneReport(baseline);
  shifted.scenarios[0].elapsedMs += 5000;
  shifted.totals.elapsedMs += 5000;
  for (const tag of Object.values(shifted.tags)) tag.elapsedMs += 5000;
  assert.equal(compareReports(baseline, shifted).equal, true, "elapsedMs must not diff");

  const changed = cloneReport(baseline);
  changed.scenarios[0].promptTokens += 1;
  changed.totals.promptTokens += 1;
  for (const tag of Object.values(changed.tags)) tag.promptTokens += 1;
  const diff = compareReports(baseline, changed);
  assert.equal(diff.equal, false);
  assert.ok(diff.lines.some((line) => line.includes("promptTokens")), "no promptTokens diff line");
});

await check("compareReports reports new and removed fixtures", async () => {
  const fixture = EVAL_FIXTURES.find((entry) => entry.name === "select-option");
  assert.ok(fixture);
  const row = await runFixture(fixture);
  const baseline = buildReport([row]);
  const current = buildReport([]);
  const diff = compareReports(baseline, current);
  assert.equal(diff.equal, false);
  assert.ok(diff.lines.some((line) => line.startsWith("- ")), "removed fixture not reported");
});

console.log(`\n${passed} eval checks passed${process.exitCode ? " (with failures)" : ""}\n`);
