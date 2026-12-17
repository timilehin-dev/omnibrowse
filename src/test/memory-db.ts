import assert from "node:assert/strict";
import { installIdbShim } from "./idb-shim";

// Install the shim before any module that opens the database is imported, so
// the first `db.get` in this process resolves against the in-memory stores.
installIdbShim();

const { writeMemory, searchMemories } = await import("../runtime/memory/store");
const { saveCandidates, savePendingReviews, loadPendingReviews, newReview, parseCandidates } = await import(
  "../runtime/memory/extraction"
);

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

const run = { id: "run_m1", chatId: "chat_m1" } as never;

console.log("\nmemory persistence (in-memory IndexedDB)");

await check("writeMemory stores a global fact", async () => {
  const memory = await writeMemory({ text: "The user's team is Platform.", kind: "entity", scope: "global", sourceRunId: run.id });
  assert.match(memory.id, /^mem_/);
  assert.equal(memory.scope, "global");

  const found = await searchMemories("platform team");
  assert.ok(found.length > 0, "should be searchable");
  assert.match(found[0].memory.text, /Platform/);
});

await check("an essentially identical memory is reinforced, not duplicated", async () => {
  const first = await writeMemory({ text: "The user prefers compact replies.", kind: "preference", scope: "global" });
  const second = await writeMemory({ text: "The user prefers compact replies.", kind: "preference", scope: "global" });
  assert.equal(first.id, second.id, "should reuse the same row");
  assert.ok(second.strength > first.strength, "reinforcing should increase strength");
});

console.log("\nreview card persistence");

await check("saveCandidates writes only the selected candidates", async () => {
  const candidates = parseCandidates(
    JSON.stringify({
      memories: [
        { text: "The user's name is Amara.", kind: "entity", tags: ["identity"] },
        { text: "GitHub search needs the repo filter on this host.", kind: "procedure", site: "github.com" },
        { text: "The user pays in EUR, not USD.", kind: "preference" }
      ]
    })
  );
  assert.equal(candidates.length, 3);

  const review = newReview(run, candidates);
  const rows = await saveCandidates(review, ["1", "3"]); // keep the 1st and 3rd, skip the 2nd
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.id.startsWith("mem_")));

  // The skipped procedure memory should not be in the store; the two kept ones should be.
  assert.equal((await searchMemories("amara")).length, 1);
  assert.equal((await searchMemories("eur currency")).length, 1);
});

await check("pending reviews round-trip through the kv store", async () => {
  const review = newReview(run, [
    { text: "A durable pending memory statement.", kind: "fact", scope: "global", tags: [] }
  ]);

  await savePendingReviews([review]);
  assert.deepEqual((await loadPendingReviews()).map((item) => item.id), [review.id]);

  // A second review is prepended and capped; ids are stable.
  const other = newReview(run, [{ text: "Another durable pending statement.", kind: "fact", scope: "global", tags: [] }]);
  await savePendingReviews([other, review]);
  assert.deepEqual(
    (await loadPendingReviews()).map((item) => item.id),
    [other.id, review.id]
  );

  // Saving an empty list clears the key.
  await savePendingReviews([]);
  assert.deepEqual(await loadPendingReviews(), []);
});

await check("loadPendingReviews is [] when nothing has ever been saved", async () => {
  // The previous check cleared the key; a fresh load is empty, not undefined.
  assert.deepEqual(await loadPendingReviews(), []);
});

console.log(`\n${passed} memory-persistence checks passed${process.exitCode ? " (with failures)" : ""}\n`);
