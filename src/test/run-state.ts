import assert from "node:assert/strict";
import {
  RUN_STATE_VERSION,
  addEvidenceIds,
  addFact,
  artifactIdsOf,
  consumeNote,
  consumeVision,
  countersOf,
  createRunState,
  evidenceIdsOf,
  factsOf,
  incrCounter,
  noteOf,
  pendingVisionOf,
  planRefOf,
  recentActionsOf,
  recordAction,
  reduce,
  restoreRunState,
  serializeRunState,
  setCounter,
  setNote,
  setPendingVision,
  setPlanRef,
  setSummary,
  summaryOf
} from "../runtime/agent/run-state";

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

const fresh = () => createRunState({ goal: "compare carts", chatId: "chat-1" });

console.log("\nrun state: construction and selectors");

await check("a new state starts empty, versioned, with the goal and plan chat", () => {
  const state = fresh();
  assert.equal(state.version, RUN_STATE_VERSION);
  assert.equal(state.goal, "compare carts");
  assert.deepEqual(planRefOf(state), { chatId: "chat-1", itemId: null });
  assert.deepEqual(state.facts, []);
  assert.deepEqual(state.entities, []);
  assert.deepEqual(state.decisions, []);
  assert.deepEqual(state.openQuestions, []);
  assert.deepEqual(recentActionsOf(state), []);
  assert.deepEqual(evidenceIdsOf(state), []);
  assert.deepEqual(artifactIdsOf(state), []);
  assert.equal(summaryOf(state), null);
  assert.equal(pendingVisionOf(state), null);
  assert.deepEqual(countersOf(state), {
    callsSinceKnowledge: 0,
    stepsSinceProgress: 0,
    stepsSinceDrift: 0,
    driftStreak: 0,
    planNudged: false
  });
});

await check("selectors read the state they are given", () => {
  let state = setSummary(fresh(), "halfway");
  state = recordAction(state, { step: 1, at: 1, text: "opened A" });
  state = addEvidenceIds(state, ["ev-1"]);
  assert.equal(summaryOf(state), "halfway");
  assert.equal(recentActionsOf(state)[0]?.text, "opened A");
  assert.deepEqual(evidenceIdsOf(state), ["ev-1"]);
});

console.log("\nrun state: notes are consumed exactly once");

await check("setNote does not mutate the input state", () => {
  const before = fresh();
  const after = setNote(before, "nudge", "write something down");
  assert.equal(noteOf(before, "nudge"), "", "the original is untouched");
  assert.equal(noteOf(after, "nudge"), "write something down");
});

await check("consuming a nudge clears it and resets the knowledge counter once", () => {
  let state = incrCounter(fresh(), "callsSinceKnowledge", 8);
  state = setNote(state, "nudge", "consolidate");
  state = consumeNote(state, "nudge");
  assert.equal(noteOf(state, "nudge"), "", "the note is cleared");
  assert.equal(countersOf(state).callsSinceKnowledge, 0, "the arming counter is reset");
  const again = consumeNote(state, "nudge");
  assert.equal(again, state, "an empty note is a no-op, not a second reset");
});

await check("progress and drift notes reset their own counters", () => {
  let state = incrCounter(fresh(), "stepsSinceProgress", 6);
  state = incrCounter(state, "stepsSinceDrift", 4);
  state = setNote(state, "progress", "restate the goal");
  state = consumeNote(state, "progress");
  assert.equal(noteOf(state, "progress"), "");
  assert.equal(countersOf(state).stepsSinceProgress, 0);
  assert.equal(countersOf(state).stepsSinceDrift, 4, "an unrelated counter is not touched");

  state = setNote(state, "drift", "re-plan");
  state = consumeNote(state, "drift");
  assert.equal(noteOf(state, "drift"), "");
  assert.equal(countersOf(state).stepsSinceDrift, 0);
});

await check("consuming the plan note marks the plan nudge as spent", () => {
  let state = setNote(fresh(), "plan", "write a plan");
  assert.equal(countersOf(state).planNudged, false);
  state = consumeNote(state, "plan");
  assert.equal(noteOf(state, "plan"), "");
  assert.equal(countersOf(state).planNudged, true);
});

await check("consuming a budget note clears it without touching a counter", () => {
  const before = incrCounter(fresh(), "stepsSinceDrift", 2);
  const state = consumeNote(setNote(before, "budget", "5 steps left"), "budget");
  assert.equal(noteOf(state, "budget"), "");
  assert.equal(countersOf(state).stepsSinceDrift, 2);
});

await check("pending vision is consumed once", () => {
  let state = setPendingVision(fresh(), { kind: "send", url: "data:image/png;base64,x", detail: "low", costNote: "cost" });
  assert.equal(pendingVisionOf(state)?.detail, "low");
  state = consumeVision(state);
  assert.equal(pendingVisionOf(state), null);
  assert.equal(consumeVision(state), state, "consuming an empty vision is a no-op");
});

console.log("\nrun state: reducer and bounds");

await check("the reducer is pure and dispatches every event", () => {
  const before = fresh();
  const after = reduce(before, { type: "counter.incr", key: "driftStreak", by: 2 });
  assert.equal(countersOf(before).driftStreak, 0, "the input is not mutated");
  assert.equal(countersOf(after).driftStreak, 2);

  const noted = reduce(after, { type: "note.set", channel: "drift", text: "off track" });
  assert.equal(noteOf(noted, "drift"), "off track");
  assert.equal(noteOf(reduce(noted, { type: "note.consume", channel: "drift" }), "drift"), "");
});

await check("counters clamp to non-negative integers", () => {
  let state = setCounter(fresh(), "driftStreak", -4);
  assert.equal(countersOf(state).driftStreak, 0);
  state = setCounter(state, "driftStreak", 2.9);
  assert.equal(countersOf(state).driftStreak, 2);
  state = setCounter(state, "driftStreak", Number.NaN);
  assert.equal(countersOf(state).driftStreak, 0);
});

await check("recent actions keep only the newest bounded window", () => {
  let state = fresh();
  for (let step = 1; step <= 20; step += 1) {
    state = recordAction(state, { step, at: step, text: `t${step}` });
  }
  const actions = recentActionsOf(state);
  assert.equal(actions.length, 12);
  assert.equal(actions[0]?.step, 9, "the oldest retained action");
  assert.equal(actions[11]?.step, 20, "the newest action");
});

await check("facts are bounded and ids are de-duplicated in order", () => {
  let state = fresh();
  for (let index = 0; index < 45; index += 1) {
    state = addFact(state, { id: `f${index}`, text: `fact ${index}`, at: index });
  }
  assert.equal(factsOf(state).length, 40);
  assert.equal(factsOf(state)[0]?.id, "f5");

  state = addEvidenceIds(state, ["ev-2", " ev-1 ", "ev-2", ""]);
  state = addEvidenceIds(state, ["ev-1", "ev-3"]);
  assert.deepEqual(evidenceIdsOf(state), ["ev-2", "ev-1", "ev-3"]);
});

await check("setPlanRef preserves the chat id and can clear the item", () => {
  let state = setPlanRef(fresh(), { chatId: "chat-1", itemId: "s2", goal: "compare" });
  assert.deepEqual(planRefOf(state), { chatId: "chat-1", itemId: "s2", goal: "compare" });
  state = setPlanRef(state, { chatId: "chat-2", itemId: null });
  assert.deepEqual(planRefOf(state), { chatId: "chat-2", itemId: null, goal: "compare" });
  state = setPlanRef(state, { chatId: "chat-2", itemId: undefined as unknown as string | null });
  assert.equal(planRefOf(state).itemId, null, "an undefined item id clears the reference");
});

console.log("\nrun state: serialisation and restore");

await check("serializeRunState keeps durable state and drops ephemeral channels", () => {
  let state = fresh();
  state = setPlanRef(state, { chatId: "chat-1", itemId: "s2", goal: "compare" });
  state = setSummary(state, "opened both carts");
  state = addEvidenceIds(state, ["ev-1"]);
  state = addFact(state, { id: "f1", text: "price is $20", sourceUrl: "https://shop", at: 1 });
  state = recordAction(state, { step: 1, at: 1, text: "opened", tools: ["page_snapshot"], outcome: "ok" });
  state = setNote(state, "nudge", "do not persist");
  state = setPendingVision(state, { kind: "send", url: "data:image/png;base64,x", detail: "auto", costNote: "cost" });

  const snapshot = serializeRunState(state);
  assert.equal("notes" in snapshot, false);
  assert.equal("pendingVision" in snapshot, false);
  assert.equal(snapshot.plan.itemId, "s2");
  assert.equal(snapshot.summary, "opened both carts");
  assert.deepEqual(snapshot.evidenceIds, ["ev-1"]);
  // The snapshot is a deep copy: mutating it does not reach the live state.
  snapshot.facts[0]!.text = "changed";
  snapshot.recentActions[0]!.tools!.push("other");
  assert.equal(state.facts[0]?.text, "price is $20");
  assert.deepEqual(state.recentActions[0]?.tools, ["page_snapshot"]);
});

await check("a snapshot round-trips through JSON back into a live state", () => {
  let state = fresh();
  state = incrCounter(state, "stepsSinceDrift", 3);
  state = setSummary(state, "rolling summary");
  state = addEvidenceIds(state, ["ev-1", "ev-2"]);
  state = setPlanRef(state, { chatId: "chat-1", itemId: "s4", goal: "compare" });
  const wire = JSON.parse(JSON.stringify(serializeRunState(state)));
  const restored = restoreRunState(wire, { goal: "fallback", chatId: "fallback" });

  assert.equal(restored.goal, "compare carts");
  assert.equal(restored.plan.itemId, "s4");
  assert.equal(restored.plan.chatId, "chat-1");
  assert.equal(countersOf(restored).stepsSinceDrift, 3);
  assert.deepEqual(evidenceIdsOf(restored), ["ev-1", "ev-2"]);
  assert.equal(summaryOf(restored), "rolling summary");
  assert.equal(noteOf(restored, "nudge"), "", "ephemeral notes restart empty");
  assert.equal(pendingVisionOf(restored), null, "pending vision does not replay");
});

await check("restoreRunState falls back cleanly for a missing or unusable snapshot", () => {
  const freshFallback = restoreRunState(undefined, { goal: "new goal", chatId: "chat-9" });
  assert.equal(freshFallback.goal, "new goal");
  assert.equal(freshFallback.plan.chatId, "chat-9");
  assert.deepEqual(freshFallback.facts, []);
  assert.equal(restoreRunState(null, { goal: "g", chatId: "c" }).goal, "g");
  assert.equal(restoreRunState("nonsense", { goal: "g", chatId: "c" }).goal, "g");
});

await check("restoreRunState tolerates a partial legacy snapshot", () => {
  const restored = restoreRunState(
    { goal: "old", plan: { itemId: "s1" }, facts: [{ text: "a" }], counters: { stepsSinceProgress: 2 } },
    { goal: "fallback", chatId: "chat-1" }
  );
  assert.equal(restored.goal, "old");
  assert.equal(restored.version, RUN_STATE_VERSION, "an old snapshot restores as the current version");
  assert.equal(restored.plan.chatId, "chat-1", "the missing chat id comes from the fallback");
  assert.equal(restored.plan.itemId, "s1");
  assert.equal(restored.facts[0]?.id, "fact1", "a missing id gets a stable default");
  assert.equal(countersOf(restored).stepsSinceProgress, 2);
  assert.equal(countersOf(restored).stepsSinceDrift, 0, "missing counters default to zero");
});

await check("restoreRunState ignores malformed collection entries", () => {
  const restored = restoreRunState(
    {
      facts: [null, "bad", { id: "f1", text: "kept", at: 1 }],
      recentActions: [{ step: 1, at: 1, tools: ["page_snapshot", 2] }],
      evidenceIds: ["ev-1", null, 7]
    },
    { goal: "g", chatId: "c" }
  );
  assert.equal(restored.facts.length, 1);
  assert.equal(restored.facts[0]?.text, "kept");
  assert.deepEqual(restored.recentActions[0]?.tools, ["page_snapshot", "2"]);
  assert.deepEqual(restored.evidenceIds, ["ev-1"], "non-string ids are ignored");
});

console.log(`\n${passed} run-state checks passed${process.exitCode ? " (with failures)" : ""}\n`);
