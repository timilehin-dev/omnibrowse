import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { installIdbShim } from "./idb-shim";
import type { Watch } from "../shared/types";

installIdbShim();

const sent: unknown[] = [];
Object.assign(globalThis, {
  chrome: {
    runtime: { sendMessage: async (message: unknown) => { sent.push(message); } }
  }
});

const {
  saveWatch,
  listWatches,
  setWatchEnabled,
  deleteWatch,
  decideWatch,
  diffText,
  observe
} = await import("../runtime/watches");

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

const T0 = Date.parse("2026-01-01T00:00:00Z");

/** A full Watch literal so the pure decision logic can be tested without the store. */
function baseWatch(overrides: Partial<Watch> = {}): Watch {
  return {
    id: "w-test",
    name: "Price",
    target: "#price",
    prompt: "Note the new price",
    pattern: "",
    cooldownMs: 60_000,
    enabled: true,
    createdAt: T0,
    ...overrides
  };
}

console.log("\ndiff: the changed-region renderer");

await check("the diff shows only the changed lines as -/+ pairs", () => {
  assert.equal(diffText("l1\nl2\nl3\nl4", "l1\nL2\nl3\nl4"), "- l2\n+ L2");
});

await check("an unchanged pair diffs to empty", () => {
  assert.equal(diffText("a\nb", "a\nb"), "");
});

console.log("decision: fire exactly one run per real change");

await check("the first sighting seeds a baseline without firing", () => {
  assert.deepEqual(decideWatch(baseWatch(), "https://x", "hello", T0), { action: "seed" });
});

await check("identical text after the cooldown is a no-op", () => {
  const decision = decideWatch(baseWatch({ lastSeen: "hello", lastFiredAt: T0 }), "https://x", "hello", T0 + 120_000);
  assert.deepEqual(decision, { action: "skip", reason: "unchanged" });
});

await check("a real change fires and carries the diff", () => {
  const decision = decideWatch(baseWatch({ lastSeen: "hello", lastFiredAt: T0 }), "https://x", "hello\nworld", T0 + 120_000);
  assert.equal(decision.action, "fire");
  if (decision.action === "fire") assert.match(decision.diff, /\+ world/);
});

await check("a change inside the cooldown is held, not queued", () => {
  const decision = decideWatch(baseWatch({ lastSeen: "old", lastFiredAt: T0 }), "https://x", "new", T0 + 1_000);
  assert.deepEqual(decision, { action: "skip", reason: "in-cooldown" });
});

await check("a disabled watch never fires, even on a real change", () => {
  const decision = decideWatch(baseWatch({ enabled: false, lastSeen: "old" }), "https://x", "new", T0 + 999_999);
  assert.deepEqual(decision, { action: "skip", reason: "disabled" });
});

await check("a non-matching page is skipped", () => {
  const decision = decideWatch(baseWatch({ pattern: "example.com" }), "https://other", "x", T0 + 999_999);
  assert.deepEqual(decision, { action: "skip", reason: "url-mismatch" });
});

console.log("store: persistence and end-to-end fire-once");

await check("a watch persists, can be paused and removed", async () => {
  const watch = await saveWatch({ name: "Pause me", target: "#qty", prompt: "Report it" });
  assert.equal((await listWatches()).some((entry) => entry.id === watch.id), true);
  await setWatchEnabled(watch.id, false);
  assert.equal((await listWatches()).find((entry) => entry.id === watch.id)?.enabled, false);
  await deleteWatch(watch.id);
  assert.equal((await listWatches()).some((entry) => entry.id === watch.id), false);
});

await check("observe seeds, fires once on a real change, then ignores the same value", async () => {
  sent.length = 0;
  const watch = await saveWatch({ name: "Stock", target: "#stock", prompt: "Flag the restock", cooldownMs: 60_000 });

  // First sighting seeds the baseline; no run.
  assert.equal((await observe(watch, "https://shop", "0 in stock", T0)).action, "seed");
  assert.equal(sent.length, 0);

  // A real change fires one run carrying the diff.
  const fired = await observe({ ...watch, lastSeen: "0 in stock" }, "https://shop", "0 in stock\nBack in 20 min", T0 + 120_000);
  assert.equal(fired.action, "fire");
  assert.equal(fired.started, true);
  assert.equal(sent.length, 1);
  const envelope = sent[0] as { kind?: string; source?: string; text?: string };
  assert.equal(envelope.kind, "run.start");
  assert.equal(envelope.source, "watch");
  assert.match(envelope.text ?? "", /Back in 20 min/);

  // The same value again, once the cooldown has passed, is a no-op - no duplicate run.
  const noop = await observe(
    { ...watch, lastSeen: "0 in stock\nBack in 20 min", lastFiredAt: T0 + 120_000 },
    "https://shop",
    "0 in stock\nBack in 20 min",
    T0 + 240_000
  );
  assert.deepEqual(noop, { action: "skip", reason: "unchanged", started: false });
  assert.equal(sent.length, 1, "no duplicate run for the same value");

  await deleteWatch(watch.id);
});

await check("an in-cooldown change is held (not queued), not a silent run", async () => {
  sent.length = 0;
  const watch = await saveWatch({ name: "Ticker", target: ".ticker", prompt: "Summarise the tick", cooldownMs: 60_000 });
  await observe(watch, "https://t", "v1", T0); // seed
  const held = await observe({ ...watch, lastSeen: "v1", lastFiredAt: T0 }, "https://t", "v2", T0 + 10_000);
  assert.equal(held.action, "skip");
  assert.equal(held.reason, "in-cooldown");
  assert.equal(sent.length, 0, "the change inside the cooldown did not start a run");
  await deleteWatch(watch.id);
});

await check("overlapping observations of one watch fire at most one run", async () => {
  sent.length = 0;
  const watch = await saveWatch({ name: "Race", target: "#race", prompt: "Report the race", cooldownMs: 60_000 });
  await observe(watch, "https://r", "start", T0); // seed the persisted baseline
  const changed = { ...watch, lastSeen: "start" };
  const [first, second] = await Promise.all([
    observe(changed, "https://r", "changed", T0 + 120_000),
    observe(changed, "https://r", "changed", T0 + 120_000)
  ]);
  const started = [first, second].filter((result) => result.started).length;
  assert.equal(started, 1, "only one of the two concurrent observations started a run");
  assert.equal(sent.length, 1, "exactly one run.start was published");
  const skipped = [first, second].find((result) => !result.started);
  assert.equal(skipped?.action, "skip");
  await deleteWatch(watch.id);
});

await check("the observer seeds baselines on load and picks up watches created later", () => {
  const observer = readFileSync("src/content/observer.ts", "utf8");
  assert.match(observer, /if \(watches\.length > 0\) report\(\);/, "baseline is reported right after the first sync");
  assert.match(observer, /setInterval\(/, "an open page re-syncs for watches created after load");
  assert.match(observer, /querySelectorAll\("\*"\)/, "a non-selector target falls back to a visible-text pattern");
  assert.match(observer, /observer\?\.disconnect\(\)/, "the observer is released when no watch applies");
  const sw = readFileSync("src/background/service-worker.ts", "utf8");
  assert.match(sw, /decideWatch\(watch, url, observed, Date\.now\(\)\)\.action === "fire"/, "the host is only booted for a real fire");
  assert.match(sw, /const created = await ensureHost\(\);/, "watch fire ensures the offscreen host exists");
});

console.log(`\n${passed} watch checks passed${process.exitCode ? " (with failures)" : ""}\n`);
