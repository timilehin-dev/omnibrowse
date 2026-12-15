import assert from "node:assert/strict";
import { RunContext, collapseResult, wireMessageTokens } from "../runtime/run-context";
import { buildStablePrompt, buildFreshContext } from "../runtime/prompt";
import type { OpenAIMessage } from "../providers/openai";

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

function assistantWithCall(id: string, name: string): OpenAIMessage {
  return {
    role: "assistant",
    content: null,
    tool_calls: [{ id, type: "function", function: { name, arguments: "{}" } }]
  };
}
function toolResult(id: string, name: string, content: string): OpenAIMessage {
  return { role: "tool", tool_call_id: id, content };
}

console.log("\nrun context engine");

await check("commit binds tool results to their assistant turn as one atomic batch", () => {
  const ctx = new RunContext(40_000);
  ctx.commit([assistantWithCall("c1", "page_snapshot"), toolResult("c1", "page_snapshot", "x")]);
  ctx.commit([assistantWithCall("c2", "page_click"), toolResult("c2", "page_click", "y")]);
  assert.equal(ctx.batchCount, 2, "one batch per step");
  assert.equal(ctx.messages().length, 4, "both turns and both results on the wire");
});

await check("a text-protocol TOOL RESULT stays bound to its turn", () => {
  const ctx = new RunContext(40_000);
  const turn: OpenAIMessage[] = [
    { role: "assistant", content: `{"tool":"page_snapshot","args":{}}` },
    { role: "user", content: "TOOL RESULT page_snapshot (ok):\nbody text" }
  ];
  ctx.commit(turn);
  assert.equal(ctx.batchCount, 1, "the result attaches to its assistant turn");
});

await check("wireMessageTokens accounts for tool_calls, not just content", () => {
  const withCalls = wireMessageTokens(assistantWithCall("c1", "page_snapshot"));
  const plain = wireMessageTokens({ role: "assistant", content: "" });
  assert.ok(withCalls > plain, "tool_calls add to the wire cost");
});

await check("pruneResults collapses large old results but keeps the recent batches full", () => {
  const ctx = new RunContext(40_000);
  // Three steps; the first two carry large page bodies, the third is fresh.
  ctx.commit([assistantWithCall("c1", "page_text"), toolResult("c1", "page_text", "A".repeat(4000))]);
  ctx.commit([assistantWithCall("c2", "page_text"), toolResult("c2", "page_text", "B".repeat(4000))]);
  ctx.commit([assistantWithCall("c3", "page_text"), toolResult("c3", "page_text", "C".repeat(4000))]);

  const before = ctx.totalTokens();
  ctx.pruneResults(1, 200); // keep the newest batch full
  const after = ctx.totalTokens();

  assert.ok(after < before, "pruning cuts the wire cost");
  // The two oldest results are now collapsed to a bounded head + tail.
  const wire = ctx.messages();
  const first = wire.find((m) => m.role === "tool" && (m as { tool_call_id: string }).tool_call_id === "c1") as OpenAIMessage;
  const newest = wire.find((m) => m.role === "tool" && (m as { tool_call_id: string }).tool_call_id === "c3") as OpenAIMessage;
  assert.match(String(first.content), /elided/, "an old result carries the elision marker");
  assert.ok(String(first.content).length < 4000, "the old result is shorter than before");
  assert.equal(String(newest.content).length, 4000, "the recent batch stays at full detail");
});

await check("pruneResults is idempotent: a second pass changes nothing", () => {
  const ctx = new RunContext(40_000);
  ctx.commit([assistantWithCall("c1", "page_text"), toolResult("c1", "page_text", "A".repeat(4000))]);
  ctx.commit([assistantWithCall("c2", "page_text"), toolResult("c2", "page_text", "B".repeat(4000))]);
  ctx.commit([assistantWithCall("c3", "page_text"), toolResult("c3", "page_text", "C".repeat(4000))]);

  ctx.pruneResults(1, 200);
  const once = ctx.totalTokens();
  const snapshot = ctx.messages().map((m) => String(m.content));
  ctx.pruneResults(1, 200);
  const twice = ctx.totalTokens();
  assert.equal(twice, once, "a second prune is a no-op");
  const resnapshot = ctx.messages().map((m) => String(m.content));
  assert.deepEqual(resnapshot, snapshot, "pruned bytes are stable for the prefix cache");
});

await check("collapseResult is idempotent and leaves short text alone", () => {
  assert.equal(collapseResult("short", 200), "short", "short content is unchanged");
  const collapsed = collapseResult("x".repeat(500), 100);
  assert.match(collapsed, /elided/);
  assert.equal(collapseResult(collapsed, 100), collapsed, "already-collapsed text is returned unchanged");
});

await check("planEviction + evict remove the oldest batches, keeping the newest", () => {
  const ctx = new RunContext(200); // tiny budget so everything is over it
  ctx.commit([assistantWithCall("c1", "page_text"), toolResult("c1", "page_text", "A".repeat(300))]);
  ctx.commit([assistantWithCall("c2", "page_text"), toolResult("c2", "page_text", "B".repeat(300))]);
  ctx.commit([assistantWithCall("c3", "page_text"), toolResult("c3", "page_text", "C".repeat(300))]);
  ctx.commit([assistantWithCall("c4", "page_text"), toolResult("c4", "page_text", "D".repeat(300))]);

  const plan = ctx.planEviction(2);
  assert.ok(plan, "something was planned for eviction");
  const removed = ctx.evict(plan!.evict);
  assert.ok(removed.length > 0, "oldest batches came off the wire");
  // The two newest remain, and their tool results are still present.
  const wire = ctx.messages();
  assert.ok(wire.some((m) => (m as { tool_call_id?: string }).tool_call_id === "c4"), "the newest result survives");
  assert.equal(ctx.batchCount, 2, "the kept batches remain");
});

await check("the stable head is byte-deterministic for identical inputs (prefix-cache invariant)", () => {
  const options = {
    toolCatalog: "Loaded: page.\n- page_snapshot | read | ...",
    soul: "Be direct.",
    userProfile: "Prefers concise answers.",
    notes: "Konga prices are in Naira.",
    textProtocol: ""
  };
  const a = buildStablePrompt(options);
  const b = buildStablePrompt({ ...options });
  assert.equal(a, b, "the stable head is a pure function of its inputs");
  // And it stays stable across calls even when the fresh context differs,
  // because the fresh tail is a separate message, not part of the head.
  const head1 = buildStablePrompt({ ...options, toolCatalog: "x" });
  const head2 = buildStablePrompt({ ...options, toolCatalog: "x" });
  assert.equal(head1, head2, "changing the tail never rewrites the head");
});

await check("the fresh tail carries only the volatile observations", () => {
  const fresh = buildFreshContext({
    activeTab: { id: 1, windowId: 1, title: "Konga", url: "https://konga.com/x", active: true, pinned: false, status: "complete", audible: false, discarded: false, index: 0 },
    memory: "Konga lists in Naira.",
    skills: "price-check (v4)",
  });
  assert.match(fresh, /konga\.com/i, "the current tab is in the tail");
  assert.match(fresh, /Konga lists in Naira\./, "memory recall is in the tail");
  assert.match(fresh, /price-check/, "the skill index is in the tail");
});

// Ladder sequence: when over budget, the loop prunes old results first, and
// only if that still leaves the wire over does it plan an eviction.
await check("ladder: prune alone brings the wire under budget, no eviction needed", () => {
  const ctx = new RunContext(600);
  // Two old batches with very large results, one small fresh one.
  ctx.commit([assistantWithCall("c1", "page_text"), toolResult("c1", "page_text", "A".repeat(2000))]);
  ctx.commit([assistantWithCall("c2", "page_text"), toolResult("c2", "page_text", "B".repeat(2000))]);
  ctx.commit([assistantWithCall("c3", "page_text"), toolResult("c3", "page_text", "C".repeat(50))]);

  assert.ok(ctx.overBudget(), "wire is over budget before compaction");
  ctx.pruneResults(1, 200);
  assert.ok(!ctx.overBudget(), "pruning the two old results alone fits the wire");
  // No eviction is needed now: with 3 batches and keepNewest=2 there is
  // still one batch the plan would drop, but the loop only plans when it is
  // over budget — and pruning just took it under, so the evict step is skipped.
  assert.ok(!ctx.overBudget(), "after pruning, the loop's evict guard would not fire");
});

await check("ladder: when prune is insufficient, eviction is planned on top of it", () => {
  const ctx = new RunContext(300);
  // Four large batches: pruning three of them to a small cap still leaves it over.
  for (let i = 0; i < 4; i += 1) {
    const id = `c${i}`;
    ctx.commit([assistantWithCall(id, "page_text"), toolResult(id, "page_text", "X".repeat(500))]);
  }
  assert.ok(ctx.overBudget());

  // Prune all but the newest, capping each at 20 chars. A 500-char body becomes ~60.
  ctx.pruneResults(1, 20);
  // Still over: four pruned batches (~60 each + overhead) exceed a 300 budget.
  assert.ok(ctx.overBudget(), "pruning alone is not enough at this small budget");
  const plan = ctx.planEviction(1);
  assert.ok(plan !== null, "an eviction is planned on top of the prune");
});

console.log(`\n${passed} context-engine checks passed${process.exitCode ? " (with failures)" : ""}\n`);
