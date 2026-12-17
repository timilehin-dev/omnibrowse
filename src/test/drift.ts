import assert from "node:assert/strict";
import { driftUserPrompt, parseDriftReport, recentDigest } from "../runtime/drift";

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

await check("keeps the reason when the model answers on a single line", () => {
  const report = parseDriftReport("drifting — the agent started booking hotels instead of flights");
  assert.equal(report.status, "drifting");
  assert.match(report.reason, /booking hotels instead of flights/);
  const ok = parseDriftReport("on-track: still comparing the two carts");
  assert.equal(ok.status, "on-track");
  assert.match(ok.reason, /still comparing the two carts/);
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

console.log(`\n${passed} drift checks passed${process.exitCode ? " (with failures)" : ""}\n`);
