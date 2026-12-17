import assert from "node:assert/strict";
import {
  recordEvidence,
  clearEvidence,
  evidenceBlock,
  auditAnswer
} from "../runtime/evidence";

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

console.log("\nevidence: recording and the evidence block");

await check("a page fact is recorded and shown in a bounded, source-labelled block", () => {
  clearEvidence("r1");
  recordEvidence("r1", { sourceUrl: "https://shop.example/p", tool: "page_text", excerpt: "Annual plan is $420 per year, billed yearly." });
  const block = evidenceBlock("r1");
  assert.match(block, /shop\.example/);
  assert.match(block, /page_text/);
  assert.match(block, /420/);
});

await check("the evidence block is empty when nothing was recorded", () => {
  clearEvidence("r-empty");
  assert.equal(evidenceBlock("r-empty"), "");
});

await check("identical page facts are not double-recorded", () => {
  clearEvidence("r2");
  recordEvidence("r2", { sourceUrl: "https://a.example", tool: "page_text", excerpt: "The total is $1,200 for three items." });
  recordEvidence("r2", { sourceUrl: "https://a.example", tool: "page_text", excerpt: "The total is $1,200 for three items." });
  assert.equal(evidenceBlock("r2").match(/\$/g)?.length, 1, "one occurrence, not two");
});

console.log("evidence: the claim audit");

await check("a claim backed by a recorded fact is verified, not flagged", () => {
  clearEvidence("r3");
  recordEvidence("r3", { sourceUrl: "https://a.example", tool: "page_text", excerpt: "The total is $1,200 for three items." });
  const audit = auditAnswer("The total is $1,200 for three items.", "r3");
  assert.equal(audit.unverified.length, 0, "a matching claim is not unverified");
  assert.equal(audit.backed, 1);
});

await check("a specific factual claim with no evidence is flagged unverified", () => {
  clearEvidence("r4");
  recordEvidence("r4", { sourceUrl: "https://a.example", tool: "page_text", excerpt: "The total is $1,200 for three items." });
  // A price figure that never appeared on the page.
  const audit = auditAnswer("The cheapest fare was $75 on Pacific Air.", "r4");
  assert.ok(audit.unverified.some((line) => line.includes("$75")), "the unsourced price is flagged");
});

await check("with no evidence gathered, factual claims are all unverified", () => {
  clearEvidence("r5");
  const audit = auditAnswer("The annual plan is $420.", "r5");
  assert.match(audit.note, /no page evidence/i);
  assert.ok(audit.unverified.length >= 1, "the factual sentence is reported unverified");
});

await check("non-factual sentences are not counted as claims", () => {
  clearEvidence("r6");
  const audit = auditAnswer("I will now open the pricing page.", "r6");
  assert.equal(audit.factual, 0, "a plain narration is not a checkable claim");
});

await check("clearing a run drops its evidence ring", () => {
  clearEvidence("r7");
  recordEvidence("r7", { sourceUrl: "https://z.example", tool: "page_text", excerpt: "Refundable fare is $600." });
  clearEvidence("r7");
  assert.equal(evidenceBlock("r7"), "", "the ring is gone");
});

console.log(`\n${passed} evidence checks passed${process.exitCode ? " (with failures)" : ""}\n`);
