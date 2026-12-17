import assert from "node:assert/strict";
import {
  driftUserPrompt,
  parseDriftReport,
  recentDigest
} from "../runtime/drift";
import { budgetLine } from "../runtime/budget";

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

console.log("\ndrift: the prompt");

await check("the drift prompt carries the goal, the plan and the recent turns", () => {
  const prompt = driftUserPrompt({
    goal: "Compare the two carts",
    plan: "1. open site A\n2. open site B\n3. compare",
    recent: "step 1 | said: opening | ran: page_snapshot | result: ok",
    stepsSoFar: 4
  });
  assert.match(prompt, /Compare the two carts/);
  assert.match(prompt, /open site A/);
  assert.match(prompt, /page_snapshot/);
});

await check("a missing plan and empty recent are labelled, not omitted", () => {
  const prompt = driftUserPrompt({ goal: "g", plan: "", recent: "", stepsSoFar: 1 });
  assert.match(prompt, /\(no sub-goal plan\)/);
  assert.match(prompt, /\(no recent activity\)/);
});

console.log("drift: the verdict parser");

await check("parses on-track, drifting and goal-unclear with a reason line", () => {
  assert.equal(parseDriftReport("on-track\nStill reading the pricing page.").status, "on-track");
  assert.equal(parseDriftReport("drifting\nStarted summarising unrelated content.").status, "drifting");
  assert.equal(parseDriftReport("goal-unclear\nThe goal is too vague to judge.").status, "goal-unclear");
});

await check("tolerates a stray bullet or marker before the status word", () => {
  assert.equal(parseDriftReport("- on track\nfine.").status, "on-track");
});

await check("a garbage reply degrades to goal-unclear, never crashes", () => {
  const report = parseDriftReport("I would like to say hello there");
  assert.equal(report.status, "goal-unclear");
  assert.equal(report.reason.length > 0, true, "the reason is clipped, not empty");
});

console.log("drift: the recent digest");

await check("the digest keeps only the most recent turns, in order", () => {
  const turns = Array.from({ length: 10 }, (_, i) => ({ text: `t${i}`, tools: [`tool${i}`] }));
  const digest = recentDigest(turns);
  assert.ok(digest.includes("t4"), "the oldest turn in the 6-step window");
  assert.ok(digest.includes("t9"), "the newest turn");
  assert.ok(!digest.includes("t3"), "a turn older than the window is dropped");
  assert.ok(!digest.includes("t0"), "nothing beyond the window");
});

console.log("\nbudget: the remaining-budget line");

await check("with no spend cap set, only the step line is shown", () => {
  const line = budgetLine({ settings: { costPerMTokIn: 0, costPerMTokOut: 0, maxSpendPerRun: 0 }, remainingSteps: 5, spent: 0, maxSteps: 30 });
  assert.equal(line.kind, "steps");
  assert.match(line.line, /5 steps? left of 30/);
});

await check("with a cap and prices, the remaining spend is folded in", () => {
  const line = budgetLine({ settings: { costPerMTokIn: 1, costPerMTokOut: 1, maxSpendPerRun: 0.05 }, remainingSteps: 5, spent: 0.03, maxSteps: 30 });
  assert.equal(line.kind, "steps-spend");
  assert.match(line.line, /0\.02/); // 0.05 cap - 0.03 spent
  assert.match(line.line, /0\.03/); // the spent figure
});

await check("an exhausted step budget yields no line", () => {
  const line = budgetLine({ settings: { costPerMTokIn: 0, costPerMTokOut: 0, maxSpendPerRun: 0 }, remainingSteps: 0, spent: 0, maxSteps: 30 });
  assert.equal(line.kind, "none");
  assert.equal(line.line, "");
});

console.log(`\n${passed} drift-and-budget checks passed${process.exitCode ? " (with failures)" : ""}\n`);
