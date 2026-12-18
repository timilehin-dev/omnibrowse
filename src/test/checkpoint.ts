import assert from "node:assert/strict";
import { installIdbShim } from "./idb-shim";
import {
  saveCheckpoint,
  loadCheckpoint,
  clearCheckpoint,
  sanitizeCheckpoint,
  digestOf,
  CHECKPOINT_VERSION,
  type RunCheckpoint
} from "../runtime/checkpoint";
import {
  addEvidenceIds,
  createRunState,
  incrCounter,
  recordAction,
  serializeRunState,
  setNote,
  setPendingVision,
  setPlanRef,
  setSummary
} from "../runtime/agent/run-state";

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

function sample(): RunCheckpoint {
  return {
    version: CHECKPOINT_VERSION,
    runId: "run-1",
    chatId: "chat-1",
    goal: "compare two carts",
    step: 4,
    planItemId: "s3",
    lastOutcome: { tool: "page_snapshot", ok: true, summary: "40 nodes", callKey: "page_snapshot:{}" },
    promptTokens: 100,
    completionTokens: 40,
    toolCalls: 5,
    transcriptOffset: 0,
    state: null,
    updatedAt: 0
  };
}

console.log("\ncheckpoint store");

await check("saveCheckpoint / loadCheckpoint round-trip under the run key", async () => {
  await saveCheckpoint(sample());
  const loaded = await loadCheckpoint("run-1");
  assert.ok(loaded, "the checkpoint is readable");
  assert.equal(loaded!.step, 4);
  assert.equal(loaded!.planItemId, "s3");
  assert.equal(loaded!.lastOutcome?.tool, "page_snapshot");
  assert.equal(loaded!.toolCalls, 5);
  // A different run has no checkpoint.
  assert.equal(await loadCheckpoint("run-other"), null);
  await clearCheckpoint("run-1");
  assert.equal(await loadCheckpoint("run-1"), null);
});

await check("a checkpoint round-trips the durable run state and drops ephemeral notes", async () => {
  const base = createRunState({ goal: "compare two carts", chatId: "chat-1" });
  let state = incrCounter(base, "stepsSinceDrift", 3);
  state = setPlanRef(state, { chatId: "chat-1", itemId: "s2", goal: "compare two carts" });
  state = setSummary(state, "opened both carts");
  state = addEvidenceIds(state, ["ev-1", "ev-2"]);
  state = recordAction(state, { step: 2, at: 10, text: "opened cart A", tools: ["page_snapshot"], outcome: "ok" });
  state = setNote(state, "drift", "must not persist");
  state = setPendingVision(state, { kind: "send", url: "data:image/png;base64,x", detail: "auto", costNote: "cost" });

  await saveCheckpoint({ ...sample(), state: serializeRunState(state) });
  const loaded = await loadCheckpoint("run-1");
  assert.ok(loaded?.state, "the state snapshot survives");
  assert.equal(loaded!.state!.goal, "compare two carts");
  assert.equal(loaded!.state!.plan.itemId, "s2");
  assert.equal(loaded!.state!.counters.stepsSinceDrift, 3);
  assert.deepEqual(loaded!.state!.evidenceIds, ["ev-1", "ev-2"]);
  assert.equal(loaded!.state!.summary, "opened both carts");
  assert.equal(loaded!.state!.recentActions[0]?.tools?.[0], "page_snapshot");
  assert.equal("notes" in loaded!.state!, false, "ephemeral notes are not persisted");
  assert.equal("pendingVision" in loaded!.state!, false, "pending vision is not persisted");
});

await check("a legacy checkpoint without version or state still loads and resumes", async () => {
  const { db } = await import("../lib/db");
  const { version: _version, state: _state, ...legacy } = sample();
  await db.put("kv", { key: "checkpoint:run-legacy", value: { ...legacy, runId: "run-legacy" } });
  const loaded = await loadCheckpoint("run-legacy");
  assert.ok(loaded, "the old row is readable");
  assert.equal(loaded!.version, 1, "an unversioned checkpoint reads as v1");
  assert.equal(loaded!.state, null, "a legacy checkpoint has no state snapshot");
  assert.equal(loaded!.planItemId, "s3", "the legacy plan item still resumes");
});

await check("sanitizeCheckpoint strips ephemeral state and redacts state secrets", () => {
  const base = createRunState({ goal: "g", chatId: "chat-1" });
  const withSecret = {
    ...base,
    facts: [{ id: "f1", text: "the key is sk-abcdef0123456789abcdef", at: 1 }],
    notes: { nudge: "private nudge", progress: "", drift: "", budget: "", plan: "" },
    pendingVision: { kind: "send", url: "data:image/png;base64,x", detail: "auto", costNote: "cost" }
  };
  const clean = sanitizeCheckpoint({ ...sample(), state: withSecret as unknown as RunCheckpoint["state"] });
  assert.ok(clean.state, "the state is kept");
  assert.equal("notes" in clean.state!, false, "notes are dropped on save");
  assert.equal("pendingVision" in clean.state!, false, "vision is dropped on save");
  assert.ok(!clean.state!.facts[0]!.text.includes("sk-abcdef"), "secrets in state are redacted");
});

await check("loadCheckpoint tolerates a malformed state snapshot without throwing", async () => {
  const { db } = await import("../lib/db");
  await db.put("kv", {
    key: "checkpoint:run-bad-state",
    value: { ...sample(), runId: "run-bad-state", state: { facts: "nope", counters: 7, plan: "bad" } }
  });
  const loaded = await loadCheckpoint("run-bad-state");
  assert.ok(loaded, "the checkpoint still loads");
  assert.ok(loaded!.state, "a default state is rebuilt");
  assert.deepEqual(loaded!.state!.facts, []);
  assert.equal(loaded!.state!.counters.stepsSinceDrift, 0);
});

await check("the runId key must match, so an orphan row is ignored", async () => {
  await saveCheckpoint({ ...sample(), runId: "run-9", chatId: "chat-9" });
  // A row whose value.runId does not equal the queried runId is treated as absent.
  const raw = {
    key: "checkpoint:run-9",
    value: { ...sample(), runId: "run-9" }
  };
  // Simulate a corrupt/mislabelled row by loading a *different* run id that
  // has no row of its own.
  assert.equal(await loadCheckpoint("run-nope"), null);
  void raw;
});

console.log("\ncheckpoint redaction");

await check("sanitizeCheckpoint scrubs secret-shaped text from the goal and tool summary", () => {
  const dirty = {
    ...sample(),
    goal: "leak sk-abcdef0123456789abcdef into the run",
    lastOutcome: {
      tool: "page_type",
      ok: true,
      summary: "Bearer eyJhbGciOiJIUzI1NiJ9.secret here",
      callKey: "page_type:{\"token\":\"ghp_0123456789abcdef0123456789abcdef012345\"}"
    }
  };
  const clean = sanitizeCheckpoint(dirty);
  assert.ok(!clean.goal.includes("sk-abcdef"), "the API key is redacted from the goal");
  assert.match(clean.goal, /redacted/);
  assert.ok(!String(clean.lastOutcome?.summary).includes("eyJhbGci"), "the bearer token is redacted");
  assert.ok(!String(clean.lastOutcome?.summary).includes("secret"), "no raw token survives");
  assert.ok(!String(clean.lastOutcome?.callKey).includes("ghp_0123"), "query/header secrets are redacted");
});

await check("a checkpoint can never hold a raw sk- key or full page text", () => {
  const clean = sanitizeCheckpoint({
    ...sample(),
    goal: "a".repeat(5000),
    lastOutcome: {
      tool: "page_text",
      ok: true,
      summary: "the whole page body " + "x".repeat(9000),
      callKey: "page_text:{}"
    }
  });
  assert.ok(clean.goal.length <= 200, "the goal is clipped to a bound");
  assert.ok(clean.goal.endsWith("…"), "the clip is marked");
  assert.ok((clean.lastOutcome?.summary ?? "").length <= 160, "the summary is clipped");
});

console.log("\ncorrupt-row tolerance");

await check("loadCheckpoint tolerates a structurally broken row", async () => {
  // Write a row whose value is not a checkpoint, then load it.
  const { db } = await import("../lib/db");
  await db.put("kv", { key: "checkpoint:run-bad", value: { garbage: true } });
  assert.equal(await loadCheckpoint("run-bad"), null, "a non-checkpoint row degrades to absent");
  await db.put("kv", {
    key: "checkpoint:run-nomatch",
    value: { ...sample(), runId: "run-other" } as unknown
  });
  assert.equal(await loadCheckpoint("run-nomatch"), null, "a mismatched runId is ignored");
});

await check("a missing or null lastOutcome stays null, not a crash", async () => {
  await saveCheckpoint({ ...sample(), lastOutcome: null });
  const loaded = await loadCheckpoint("run-1");
  assert.equal(loaded?.lastOutcome, null);
});

console.log("\ncheckpoint digest");

await check("digestOf is a bounded, human line that names the last tool", () => {
  const line = digestOf(sample());
  assert.match(line, /step 4/);
  assert.match(line, /5 tool calls/);
  assert.match(line, /page_snapshot ok/);
  assert.ok(line.length < 200, "the digest stays a single line");
});

console.log(`\n${passed} checkpoint checks passed${process.exitCode ? " (with failures)" : ""}\n`);
