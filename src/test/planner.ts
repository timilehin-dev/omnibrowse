import assert from "node:assert/strict";
import { installIdbShim } from "./idb-shim";
import { DEFAULT_SETTINGS } from "../shared/types";
import {
  loadPlan,
  savePlan,
  clearPlan,
  nextPending,
  planProgress,
  planBlock,
  revisePlan,
  type Plan
} from "../runtime/planner";
import { TOOLS as PLAN_TOOLS } from "../tools/meta/plan";

installIdbShim();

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

const planTool = PLAN_TOOLS.find((tool) => tool.name === "plan")!;
function ctxOf(chatId: string) {
  return {
    rpc: (async () => ({})) as unknown as Parameters<typeof planTool.handler>[1]["rpc"],
    settings: { ...DEFAULT_SETTINGS },
    signal: new AbortController().signal,
    run: { id: "run", chatId, source: "panel" as const },
    toolbox: { load: () => {}, mounted: () => [], catalog: () => [], search: () => [] }
  } as Parameters<typeof planTool.handler>[1];
}

function planOf(chatId: string, goal: string, statuses: Array<string>): Plan {
  return {
    chatId,
    goal,
    items: statuses.map((status, i) => ({
      id: `s${i + 1}`,
      text: `step ${i + 1}`,
      status: status as Plan["items"][number]["status"],
      updatedAt: 0
    })),
    updatedAt: 0
  };
}

console.log("planner core");

await check("nextPending returns the first pending item in order", () => {
  const plan = planOf("c", "goal", ["done", "pending", "pending", "skipped"]);
  const next = nextPending(plan);
  assert.ok(next);
  assert.equal(next!.id, "s2", "the earliest pending item, not the last");
});

await check("nextPending is null when nothing is pending", () => {
  assert.equal(nextPending(planOf("c", "g", ["done", "skipped"])), null);
});

await check("planProgress counts done against the total", () => {
  const { done, total } = planProgress(planOf("c", "g", ["done", "done", "pending", "skipped"]));
  assert.equal(done, 2);
  assert.equal(total, 4);
});

await check("planBlock is empty for a missing or empty plan", () => {
  assert.equal(planBlock(null), "");
  assert.equal(planBlock({ chatId: "c", goal: "g", items: [], updatedAt: 0 }), "");
});

await check("planBlock shows goal, progress, ticks, and the next item", () => {
  const block = planBlock(planOf("c", "check out the cart", ["done", "pending", "pending"]));
  assert.match(block, /check out the cart/);
  assert.match(block, /1\/3/);
  assert.match(block, /\[x\] step 1/);
  assert.match(block, /Next: step 2/);
});

await check("planProgress drops obsolete items from the remaining count", () => {
  const plan: Plan = {
    chatId: "c",
    goal: "g",
    items: [
      { id: "s1", text: "a", status: "done", updatedAt: 0 },
      { id: "s2", text: "b", status: "pending", updatedAt: 0 },
      { id: "s3", text: "c", status: "obsolete", note: "stale", updatedAt: 0 }
    ],
    updatedAt: 0
  };
  const { done, total, obsolete } = planProgress(plan);
  assert.equal(done, 1);
  assert.equal(total, 2, "the obsolete item is not remaining work");
  assert.equal(obsolete, 1);
});

await check("planBlock flags dropped sub-goals so they are not retried", () => {
  const plan: Plan = {
    chatId: "c",
    goal: "g",
    items: [
      { id: "s1", text: "a", status: "done", updatedAt: 0 },
      { id: "s2", text: "b", status: "obsolete", note: "no longer needed", updatedAt: 0 }
    ],
    updatedAt: 0
  };
  const block = planBlock(plan);
  assert.match(block, /obsolete/);
  assert.match(block, /1\/1/, "progress counts only the live items");
});

await check("planBlock clamps to a bounded number of items", () => {
  const many = planOf("c", "g", Array.from({ length: 40 }, () => "pending"));
  const block = planBlock(many);
  // 40 items, 15 injected -> 25 elided.
  assert.match(block, /25 more sub-goals/);
  assert.ok(block.length < 4000, "the injected block stays bounded");
});

console.log("planner persistence");

await check("savePlan/loadPlan round-trips under the chat key", async () => {
  const plan = await savePlan({ chatId: "chat-a", goal: "book a demo", items: [
    { id: "s1", text: "open the site", status: "pending", updatedAt: 0 },
    { id: "s2", text: "click demo", status: "pending", updatedAt: 0 }
  ], updatedAt: 0 });
  const loaded = await loadPlan("chat-a");
  assert.equal(loaded?.items.length, 2);
  assert.equal(loaded?.goal, "book a demo");
  // A different chat has no plan.
  assert.equal(await loadPlan("chat-b"), null);
  await clearPlan("chat-a");
  assert.equal(await loadPlan("chat-a"), null);
});

console.log("plan tool");

await check("set builds a plan; update ticks the next item with evidence and reports progress", async () => {
  const set = await planTool.handler({ action: "set", goal: "compare prices", items: [
    { text: "open site A" }, { text: "open site B" }, { text: "compare" }
  ] }, ctxOf("chat-plan"));
  assert.equal(set.ok, true);

  const update = await planTool.handler(
    { action: "update", ids: ["s1"], status: "done", evidence: "site A showed the $20 price" },
    ctxOf("chat-plan")
  );
  assert.equal(update.ok, true);
  assert.match(String(update.content), /1\/3/);
  assert.match(String(update.content), /Next: open site B/);

  const show = await planTool.handler({ action: "show" }, ctxOf("chat-plan"));
  assert.match(String(show.content), /\[x\] open site A/);
  assert.match(String(show.content), /evidence: site A showed the \$20 price/);
});

await check("update refuses done without evidence and tells the model to verify first", async () => {
  await planTool.handler({ action: "set", goal: "g", items: [{ text: "a" }, { text: "b" }] }, ctxOf("chat-no-evidence"));
  const result = await planTool.handler({ action: "update", ids: ["s1"], status: "done" }, ctxOf("chat-no-evidence"));
  assert.equal(result.ok, false);
  assert.match(String(result.error ?? ""), /evidence/i);
  assert.match(String(result.content ?? ""), /observe|verify/i);
  const plan = await loadPlan("chat-no-evidence");
  assert.equal(plan?.items.find((item) => item.id === "s1")?.status, "pending", "the item is not ticked");
});

await check("a done item keeps its evidence across later updates", async () => {
  await planTool.handler({ action: "set", goal: "g", items: [{ text: "a" }, { text: "b" }] }, ctxOf("chat-evidence-kept"));
  await planTool.handler({ action: "update", ids: ["s1"], status: "done", evidence: "saw it" }, ctxOf("chat-evidence-kept"));
  await planTool.handler({ action: "update", ids: ["s1"], status: "done", note: "confirmed twice" }, ctxOf("chat-evidence-kept"));
  const plan = await loadPlan("chat-evidence-kept");
  const item = plan?.items.find((entry) => entry.id === "s1");
  assert.equal(item?.status, "done");
  assert.equal(item?.evidence, "saw it", "existing evidence satisfies a later done update");
});

await check("skipped requires a blocker or note, and the reason is recorded", async () => {
  await planTool.handler({ action: "set", goal: "g", items: [{ text: "a" }, { text: "b" }] }, ctxOf("chat-skip"));
  const refused = await planTool.handler({ action: "update", ids: ["s1"], status: "skipped" }, ctxOf("chat-skip"));
  assert.equal(refused.ok, false);
  assert.match(String(refused.error ?? ""), /reason/i);

  const skipped = await planTool.handler(
    { action: "update", ids: ["s1"], status: "skipped", blocker: "the site has no guest checkout" },
    ctxOf("chat-skip")
  );
  assert.equal(skipped.ok, true);
  const plan = await loadPlan("chat-skip");
  const item = plan?.items.find((entry) => entry.id === "s1");
  assert.equal(item?.status, "skipped");
  assert.equal(item?.blocker, "the site has no guest checkout");
  assert.match(String(skipped.content ?? ""), /blocker: the site has no guest checkout/);
});

await check("set carries preconditions and refuses a done item with no evidence", async () => {
  const withPrecondition = await planTool.handler({
    action: "set",
    goal: "g",
    items: [{ text: "check out", precondition: "cart has an item" }]
  }, ctxOf("chat-precondition"));
  assert.equal(withPrecondition.ok, true);
  assert.match(String(withPrecondition.content ?? ""), /needs: cart has an item/);

  const refused = await planTool.handler({
    action: "set",
    goal: "g",
    items: [{ text: "already done", status: "done" }]
  }, ctxOf("chat-set-done"));
  assert.equal(refused.ok, false);
  assert.match(String(refused.error ?? ""), /evidence/i);
});

await check("add appends to the existing plan without dropping evidence or blockers", async () => {
  await planTool.handler({ action: "set", goal: "g", items: [{ text: "a" }] }, ctxOf("chat-add"));
  await planTool.handler({ action: "update", ids: ["s1"], status: "done", evidence: "saw a" }, ctxOf("chat-add"));
  const added = await planTool.handler({ action: "add", items: [{ text: "b", precondition: "a is done" }] }, ctxOf("chat-add"));
  assert.equal(added.ok, true);
  const plan = await loadPlan("chat-add");
  assert.equal(plan?.items.length, 2, "the existing item is kept");
  assert.equal(plan?.items[0]?.evidence, "saw a", "existing evidence is kept");
  assert.equal(plan?.items[1]?.precondition, "a is done");
});

await check("a legacy plan item without evidence still renders and can be completed", async () => {
  const legacy: Plan = {
    chatId: "chat-legacy",
    goal: "old plan",
    items: [{ id: "s1", text: "old step", status: "pending", updatedAt: 0 }],
    updatedAt: 0
  };
  await savePlan(legacy);
  const block = planBlock(await loadPlan("chat-legacy"));
  assert.match(block, /old step/);
  const result = await planTool.handler(
    { action: "update", ids: ["s1"], status: "done", evidence: "verified on the page" },
    ctxOf("chat-legacy")
  );
  assert.equal(result.ok, true);
});

await check("update on an empty chat is a clean error, not a crash", async () => {
  const result = await planTool.handler({ action: "update", ids: ["s1"] }, ctxOf("chat-empty"));
  assert.equal(result.ok, false);
  assert.match(result.summary ?? "", /no plan/i);
  assert.match(result.error ?? "", /nothing to update/i);
});

await check("set rejects an empty checklist", async () => {
  const result = await planTool.handler({ action: "set", goal: "x", items: [] }, ctxOf("chat-x"));
  assert.equal(result.ok, false);
});

await check("clear drops the plan", async () => {
  await planTool.handler({ action: "set", goal: "g", items: [{ text: "a" }] }, ctxOf("chat-clr"));
  const cleared = await planTool.handler({ action: "clear" }, ctxOf("chat-clr"));
  assert.equal(cleared.ok, true);
  assert.equal(await loadPlan("chat-clr"), null);
});

console.log("plan revisions (resume-time plan edits)");

await check("revisePlan obsolete marks listed pending items, never reactivates settled ones", () => {
  const plan = planOf("c", "g", ["done", "pending", "pending"]);
  const revised = revisePlan(plan, { op: "obsolete", ids: ["s2", "s1"] });
  const byId = (id: string) => revised.items.find((item) => item.id === id);
  assert.equal(byId("s2")?.status, "obsolete", "a pending item is dropped");
  assert.equal(byId("s1")?.status, "done", "a settled item is not touched");
});

await check("revisePlan split replaces one item with several pending steps in place", () => {
  const plan = planOf("c", "g", ["pending", "pending", "pending"]);
  const revised = revisePlan(plan, { op: "split", id: "s2", into: ["2a", "2b"] });
  assert.equal(revised.items.length, 4, "3 items - 1 split + 2 replacements");
  assert.ok(!revised.items.some((item) => item.id === "s2"), "the original s2 is gone");
  assert.ok(revised.items.some((item) => item.id === "s2.1" && item.text === "2a"));
  assert.ok(revised.items.some((item) => item.id === "s2.2" && item.status === "pending"));
});

await check("revisePlan reorder moves listed ids to the front, others keep relative order", () => {
  const plan = planOf("c", "g", ["pending", "pending", "pending", "pending"]);
  const revised = revisePlan(plan, { op: "reorder", order: ["s3", "s1"] });
  assert.deepEqual(
    revised.items.map((item) => item.id),
    ["s3", "s1", "s2", "s4"],
    "listed ids lead in the requested order, others follow in their original order"
  );
});

await check("revisePlan ignores unknown ids rather than throwing or losing items", () => {
  const plan = planOf("c", "g", ["pending", "pending"]);
  const revised = revisePlan(plan, { op: "obsolete", ids: ["s1", "ghost"] });
  assert.equal(revised.items.length, 2, "no item is invented or dropped");
  assert.equal(revised.items.find((item) => item.id === "s1")?.status, "obsolete");
});

await check("the plan tool's revise action drops a stale item as obsolete", async () => {
  await planTool.handler({ action: "set", goal: "x", items: [{ text: "a" }, { text: "b" }, { text: "c" }] }, ctxOf("chat-revise"));
  const result = await planTool.handler(
    { action: "revise", revision: { op: "obsolete", ids: ["s2"] } },
    ctxOf("chat-revise")
  );
  assert.equal(result.ok, true);
  assert.match(String(result.content), /obsolete/i);
  const plan = await loadPlan("chat-revise");
  assert.equal(plan?.items.find((item) => item.id === "s2")?.status, "obsolete");
});

await check("revise split on the tool expands one sub-goal", async () => {
  await planTool.handler({ action: "set", goal: "x", items: [{ text: "a" }, { text: "b" }] }, ctxOf("chat-split"));
  const result = await planTool.handler(
    { action: "revise", revision: { op: "split", id: "s2", into: ["b-1", "b-2"] } },
    ctxOf("chat-split")
  );
  assert.equal(result.ok, true);
  const plan = await loadPlan("chat-split");
  assert.equal(plan?.items.length, 3, "the split item is replaced by two");
});

await check("revise on an empty chat is a clean error", async () => {
  const result = await planTool.handler(
    { action: "revise", revision: { op: "obsolete", ids: ["s1"] } },
    ctxOf("chat-revise-empty")
  );
  assert.equal(result.ok, false);
});

console.log(`\n${passed} planner checks passed${process.exitCode ? " (with failures)" : ""}\n`);
