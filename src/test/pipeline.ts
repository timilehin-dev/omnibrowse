/**
 * End-to-end extraction pipeline: digest → (injected provider) → parse →
 * dedupe → persist → notify, driven under Node with a fake provider and the
 * in-memory IndexedDB shim. This is the half of the memory feature that the
 * host's `maybeExtractMemory` now delegates to `extractReview`, so a real
 * provider call and a real kv round-trip are exercised without a service
 * worker or a live model.
 */
import assert from "node:assert/strict";
import { installIdbShim } from "./idb-shim";
import {
  extractReview,
  loadPendingReviews,
  MIN_DIGEST_CHARS,
  type ExtractReviewResult
} from "../runtime/memory/extraction";
import { loadPendingLearningReviews } from "../runtime/learning";
import { DEFAULT_SETTINGS, type Run, type Settings } from "../shared/types";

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

function makeRun(id: string): Run {
  return {
    id,
    chatId: `chat_${id}`,
    goal: "check the pricing page",
    status: "done",
    model: "gpt-4o-mini",
    startedAt: 0,
    endedAt: 0,
    steps: 3,
    toolCalls: 2,
    promptTokens: 100,
    completionTokens: 40
  };
}

const configured: Settings = { ...DEFAULT_SETTINGS, apiKey: "sk-x", model: "gpt-4o-mini" };

// A digest comfortably past the MIN_DIGEST_CHARS threshold.
const THICK_DIGEST = "Goal: check the pricing page\nUser: what is the pro plan price?\n".repeat(20);
assert.ok(THICK_DIGEST.length >= MIN_DIGEST_CHARS, "the fixture digest is thick enough to be eligible");
const THIN_DIGEST = "Goal: hi\nUser: hi";

const VALID_PROVIDER_RESPONSE = JSON.stringify({
  memories: [{ text: "The pro plan costs 29 dollars per month.", kind: "fact", site: "example.com", tags: ["pricing"] }]
});

console.log("\nextractReview pipeline");

await check("a done, configured, thick run saves a review and notifies the panel", async () => {
  const run = makeRun("pipeline-save");
  const published: string[] = [];
  const providerCalls: string[] = [];
  const result: ExtractReviewResult = await extractReview({
    run,
    settings: configured,
    status: "done",
    digest: THICK_DIGEST,
    provider: async (digest) => {
      providerCalls.push(digest);
      return VALID_PROVIDER_RESPONSE;
    },
    publish: (review) => {
      published.push(review.id);
    }
  });

  assert.equal(result.saved, true, "the review was persisted");
  assert.equal(providerCalls.length, 1, "the provider was called exactly once with the digest");
  assert.equal(providerCalls[0], THICK_DIGEST);
  assert.equal(published.length, 1, "the panel was notified once");

  // It actually round-tripped through the kv store under the idb shim.
  const pending = await loadPendingReviews();
  const found = pending.find((review) => review.runId === run.id);
  assert.ok(found, "the review for this run is in the pending store");
  assert.equal(found?.candidates.length, 1);
  assert.equal(found?.candidates[0]?.text, "The pro plan costs 29 dollars per month.");
  assert.equal(found?.candidates[0]?.scope, "site:example.com");

  const unified = (await loadPendingLearningReviews()).find((review) => review.id === result.review.id);
  assert.equal(unified?.memories.length, 1, "the memory wrapper writes to the unified pending store");
  assert.equal(unified?.skills.length, 0);
});

await check("the memory-only wrapper ignores skills in a unified response", async () => {
  const run = makeRun("pipeline-mixed");
  const result = await extractReview({
    run,
    settings: configured,
    status: "done",
    digest: THICK_DIGEST,
    provider: async () =>
      JSON.stringify({
        memories: [{ text: "A durable memory from the mixed response.", kind: "fact" }],
        skills: [
          {
            name: "a-mixed-skill",
            description: "A procedure.",
            whenToUse: "When needed.",
            body: "1. page_snapshot\n2. page_click"
          }
        ]
      })
  });

  assert.equal(result.saved, true);
  if (!result.saved) return;
  assert.equal(result.review.candidates.length, 1);
  assert.equal(result.review.candidates[0]?.text, "A durable memory from the mixed response.");

  const unified = (await loadPendingLearningReviews()).find((review) => review.id === result.review.id);
  assert.equal(unified?.memories.length, 1);
  assert.equal(unified?.skills.length, 0, "memory-only extraction does not persist the skill array");
});

await check("a run that did not finish is not eligible, and the provider is never called", async () => {
  let providerRan = false;
  for (const status of ["error", "cancelled", "budget", "running"] as const) {
    const result = await extractReview({
      run: makeRun(`pipeline-${status}`),
      settings: configured,
      status,
      digest: THICK_DIGEST,
      provider: async () => {
        providerRan = true;
        return VALID_PROVIDER_RESPONSE;
      }
    });
    assert.equal(result.saved, false, `${status} is not eligible`);
    assert.equal(result.saved === false && result.reason === "not-eligible", true, `${status} → not-eligible`);
  }
  assert.equal(providerRan, false, "the provider is never called for an ineligible run");
});

await check("a thin digest is skipped before spending a model call", async () => {
  let providerRan = false;
  const result = await extractReview({
    run: makeRun("pipeline-thin"),
    settings: configured,
    status: "done",
    digest: THIN_DIGEST,
    provider: async () => {
      providerRan = true;
      return VALID_PROVIDER_RESPONSE;
    }
  });
  assert.equal(result.saved, false);
  assert.equal(result.saved === false && result.reason === "digest-too-short", true, "skipped for a thin digest");
  assert.equal(providerRan, false, "the model was not called for a thin digest");
});

await check("no durable candidates means nothing is persisted", async () => {
  const result = await extractReview({
    run: makeRun("pipeline-empty"),
    settings: configured,
    status: "done",
    digest: THICK_DIGEST,
    provider: async () => JSON.stringify({ memories: [] })
  });
  assert.equal(result.saved, false);
  assert.equal(result.saved === false && result.reason === "no-candidates", true, "no candidates, no review");
});

await check("a provider failure is swallowed, never fatal", async () => {
  const result = await extractReview({
    run: makeRun("pipeline-provider-err"),
    settings: configured,
    status: "done",
    digest: THICK_DIGEST,
    provider: async () => {
      throw new Error("provider down");
    }
  });
  assert.equal(result.saved, false);
  assert.equal(result.saved === false && result.reason === "provider-error", true, "recorded as a provider error");
});

console.log(`\n${passed} pipeline checks passed${process.exitCode ? " (with failures)" : ""}\n`);
