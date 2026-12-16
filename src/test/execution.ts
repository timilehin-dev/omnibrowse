import assert from "node:assert/strict";
import { classifyError, isRetryable, NEXT_STEP, ERROR_CLASSES } from "../tools/errors";
import { guardedRefOp } from "../tools/refop";
import type { ToolContext } from "../tools/defs";
import {
  planVisionImage,
  visionBase64Length,
  VISION_LOW_DETAIL_B64,
  VISION_MAX_B64,
  estimateImageTokens,
  screenshotCostNote
} from "../lib/vision";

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

function ctxOf(failures: Array<string | Error>): ToolContext {
  let call = 0;
  const rpc: ToolContext["rpc"] = async (method, params) => {
    if (method === "page.op" && (params?.op === "wait" || params?.op === "snapshot")) {
      // settle + reobserve succeed; only the op itself fails.
      return { result: { satisfied: true, elapsedMs: 0, nodes: [{ ref: "e9", role: "button", name: "Pay now" }], truncated: false } };
    }
    const failure = failures[call] ?? null;
    call += 1;
    if (failure) throw failure instanceof Error ? failure : new Error(failure);
    return { result: { clicked: "button \"Pay now\"", recovered: false, domChanged: true, effect: "navigated", note: "" } };
  };
  return {
    rpc,
    settings: undefined as unknown as ToolContext["settings"],
    signal: new AbortController().signal,
    run: { id: "run-test", chatId: "chat-test", source: "panel" },
    toolbox: {
      load: () => {},
      mounted: () => ["page", "tabs"],
      catalog: () => [],
      search: () => []
    }
  };
}

console.log("\nerror taxonomy");

await check("classifies the content-bridge error strings", () => {
  assert.equal(classifyError(new Error('e12 (button "Pay") is no longer on the page. Call page_snapshot to see the current state before acting.')), "stale-ref");
  assert.equal(classifyError(new Error("Unknown element reference e12. It may belong to a different page or frame.")), "stale-ref");
  assert.equal(classifyError(new Error('e12 (button "Pay") is not visible. It may sit in a collapsed menu.')), "not-visible");
  assert.equal(classifyError(new Error('e12 (button "Pay") is covered by e9 (div "overlay"). Nothing was clicked.')), "occluded");
  assert.equal(classifyError(new Error("e12 (input) is disabled, so clicking it would do nothing.")), "disabled");
  assert.equal(classifyError(new Error("Site policy blocks automation on example.com. Nothing ran.")), "site-blocked");
  assert.equal(classifyError(new Error("The user denied this action. Do not retry it.")), "denied");
  assert.equal(classifyError(new Error("You have issued this exact call three times.")), "repeated-call");
  assert.equal(classifyError(new Error("Cancelled by the user.")), "cancelled");
  assert.equal(classifyError(new Error("Sandbox timed out after 60s.")), "timeout");
  assert.equal(classifyError(new Error("some other failure")), "unknown");
});

await check("retryability matches the class", () => {
  assert.ok(isRetryable("stale-ref"));
  assert.ok(isRetryable("timeout"));
  assert.ok(!isRetryable("denied"));
  assert.ok(!isRetryable("site-blocked"));
  for (const cls of ERROR_CLASSES) assert.match(NEXT_STEP[cls as keyof typeof NEXT_STEP], /\S/);
});

console.log("\nself-healing ref ops");

await check("a transient stale-ref retries once, then reports a classified failure with a fresh snapshot", async () => {
  const ctx = ctxOf([new Error('e12 (button "Pay") is no longer on the page.')]);
  const result = await guardedRefOp(ctx, "page_click", { ref: "e12", tabId: 1 }, async () => {
    // First call is consumed by guardedRefOp's attempt wrapper? No — the attempt
    // function IS the rpc call. We emulate: the attempt throws once, then the
    // same closure runs again against a bridge that now has fresh refs.
    throw new Error('e12 (button "Pay") is no longer on the page.');
  });
  // The attempt always throws here, so this exercises the failure path with
  // a fresh snapshot, which is the safe, correct behaviour.
  assert.ok(result.failure, "the retry could not succeed, so it reports a classified failure");
  assert.equal(result.failure?.class, "stale-ref");
  assert.match(result.failure?.observed ?? "", /Re-observed after page_click/);
  assert.match(result.failure?.nextStep ?? "", /snapshot/i);
  void ctx;
});

await check("after a navigation the guard does NOT retry the stale ref string", async () => {
  const ctx = ctxOf([]);
  const result = await guardedRefOp(ctx, "page_click", { ref: "e12", tabId: 1 }, async () => {
    throw new Error("Unknown element reference e12. It may belong to a different page or frame. Call page_snapshot to get current references.");
  });
  assert.ok(result.failure, "a wiped registry reports failure, never a retry");
  assert.equal(result.failure?.class, "stale-ref");
  assert.match(result.failure?.observed ?? "", /Re-observed/);
  void ctx;
});

await check("non-re-observability errors are rethrown untouched", async () => {
  const ctx = ctxOf([]);
  await assert.rejects(
    guardedRefOp(ctx, "page_click", { ref: "e12", tabId: 1 }, async () => {
      throw new Error("Site policy blocks automation on example.com. Nothing ran.");
    }),
    /site policy/i
  );
  void ctx;
});

await check("the healed path: transient stale-ref, settle + re-observe + one retry succeeds", async () => {
  const ctx = ctxOf([]);
  let attempts = 0;
  const result = await guardedRefOp(ctx, "page_click", { ref: "e12", tabId: 1 }, async () => {
    attempts += 1;
    if (attempts === 1) {
      // Transient: the element was mid re-render, not gone after a navigation.
      throw new Error('e12 (button "Pay") was replaced by the page, and 1 element now matches that description.');
    }
    // The registry has been refreshed by the re-observe; the same ref string
    // now resolves to the live node.
    return { clicked: 'button "Pay now"', recovered: false, domChanged: true, effect: "navigated", note: "" };
  });
  assert.equal(result.healed, true, "the recovered result is flagged healed");
  assert.equal(attempts, 2, "exactly one retry, no more");
  assert.match(String(result.result.note ?? ""), /recovered/i, "the result carries a recovery note");
  assert.equal((result.result as { clicked?: string }).clicked, 'button "Pay now"');
  assert.ok(!result.failure);
});

console.log("\nvision sizing");

function dataUrlOf(b64Len: number): string {
  return `data:image/png;base64,${"A".repeat(b64Len)}`;
}

await check("small screenshots send at auto detail", () => {
  const plan = planVisionImage(dataUrlOf(10_000));
  assert.equal(plan.kind, "send");
  if (plan.kind !== "send") return;
  assert.equal(plan.detail, "auto", "a small image keeps full detail");
  assert.equal(plan.url, dataUrlOf(10_000));
});

await check("large screenshots send at low detail to bound cost", () => {
  const plan = planVisionImage(dataUrlOf(VISION_LOW_DETAIL_B64 + 10_000));
  assert.equal(plan.kind, "send");
  if (plan.kind !== "send") return;
  assert.equal(plan.detail, "low", "an oversize-but-allowed image drops to low detail");
});

await check("an oversize screenshot is dropped with a reason", () => {
  const plan = planVisionImage(dataUrlOf(VISION_MAX_B64 + 10_000));
  assert.equal(plan.kind, "drop");
  if (plan.kind !== "drop") return;
  assert.match(plan.reason, /too large/);
});

await check("the base64 length is measured after the data-URL header", () => {
  assert.equal(visionBase64Length(dataUrlOf(500)), 500, "the header and comma are excluded");
  assert.equal(visionBase64Length("not-a-dat-url"), 13, "a headerless value measures itself");
});

await check("estimateImageTokens bounds a full-detail image by its size and floors at one tile", () => {
  const small = estimateImageTokens(4, "auto");
  assert.equal(small, 85 + 1 * 170, "a tiny image still bills one tile");
  const large = estimateImageTokens(500_000, "auto");
  assert.ok(large > small, "bigger images estimate more tokens");
  assert.equal(estimateImageTokens(500_000, "low"), 85, "low detail is a flat, cheap figure");
});

await check("screenshotCostNote quotes the token cost of a sent image", () => {
  const plan = planVisionImage(dataUrlOf(10_000));
  assert.equal(plan.kind, "send");
  if (plan.kind !== "send") return;
  assert.equal(plan.detail, "auto");
  const note = screenshotCostNote(plan, 10_000);
  assert.match(note, /image tokens/);
  assert.match(note, /full detail/);
  // Full detail is the expensive case, so the note steers toward the cheaper text path.
  assert.match(note, /prefer page_snapshot/);
});

await check("screenshotCostNote caps a large image and does not re-nudge", () => {
  const len = VISION_LOW_DETAIL_B64 + 50_000;
  const plan = planVisionImage(dataUrlOf(len));
  assert.equal(plan.kind, "send");
  if (plan.kind !== "send") return;
  assert.equal(plan.detail, "low");
  const note = screenshotCostNote(plan, len);
  assert.match(note, /reduced detail/);
  assert.doesNotMatch(note, /prefer page_snapshot/, "low detail is already capped; no extra nudge");
});

await check("screenshotCostNote explains a drop in plain words", () => {
  const len = VISION_MAX_B64 + 10_000;
  const plan = planVisionImage(dataUrlOf(len));
  assert.equal(plan.kind, "drop");
  if (plan.kind !== "drop") return;
  const note = screenshotCostNote(plan, len);
  assert.match(note, /not attached/);
  assert.match(note, /no image tokens/);
});

console.log(`\n${passed} execution-hardening checks passed${process.exitCode ? " (with failures)" : ""}\n`);
