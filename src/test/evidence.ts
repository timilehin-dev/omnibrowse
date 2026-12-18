import assert from "node:assert/strict";
import { readAgent } from "./panel-css";
import { readFileSync } from "node:fs";
import {
  recordEvidence,
  recordEvidenceText,
  clearEvidence,
  evidenceBlock,
  evidenceFor,
  auditAnswer,
  EXPIRY_MS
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
  assert.doesNotMatch(block, /420|Annual plan/, "the page's own words never reach the system-role block");
  assert.equal(auditAnswer("The annual plan is $420 per year.", "r1").unverified.length, 0, "the ring still backs the claim");
});

await check("the evidence block is empty when nothing was recorded", () => {
  clearEvidence("r-empty");
  assert.equal(evidenceBlock("r-empty"), "");
});

await check("identical page facts are not double-recorded", () => {
  clearEvidence("r2");
  recordEvidence("r2", { sourceUrl: "https://a.example", tool: "page_text", excerpt: "The total is $1,200 for three items." });
  recordEvidence("r2", { sourceUrl: "https://a.example", tool: "page_text", excerpt: "The total is $1,200 for three items." });
  const lines = evidenceBlock("r2").split("\n").filter((line) => line.startsWith("- "));
  assert.equal(lines.length, 1, "one entry, not two");
  assert.equal(lines[0], "- a.example (page_text)", "the entry names the source, not the words");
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

console.log("evidence: expiry - a fact is only citable while fresh");

await check("a fact older than the expiry window no longer backs a claim", () => {
  clearEvidence("rx1");
  // Recorded 20 minutes ago, well past EXPIRY_MS (10).
  recordEvidence("rx1", { sourceUrl: "https://z.example", tool: "page_text", excerpt: "The total is $1,200.", at: Date.now() - 20 * 60_000 });
  const now = Date.now();
  assert.equal(evidenceFor("rx1", now).length, 0, "the stale record is excluded");
  assert.equal(evidenceBlock("rx1", now), "", "nothing fresh reaches the final-answer model");
  const audit = auditAnswer("The total is $1,200.", "rx1", now);
  assert.ok(audit.unverified.some((line) => line.includes("$1,200")), "the stale figure is unverified");
});

await check("a fresh fact is still citable; the same fact re-gathered later refreshes it", () => {
  clearEvidence("rx2");
  const t0 = Date.now();
  // First gather it 15 minutes ago - that is stale on its own.
  recordEvidence("rx2", { sourceUrl: "https://z.example", tool: "page_text", excerpt: "The total is $900.", at: t0 - 15 * 60_000 });
  assert.equal(evidenceBlock("rx2", t0), "", "a 15-minute-old fact is outside the window");
  // The page shows it again now: re-gathering the same fact refreshes its age.
  recordEvidence("rx2", { sourceUrl: "https://z.example", tool: "page_text", excerpt: "The total is $900.", at: t0 });
  assert.ok(evidenceBlock("rx2", t0 + 1_000).includes("z.example"), "after the refresh the source is citable again");
  assert.equal(auditAnswer("The total is $900.", "rx2", t0 + 1_000).unverified.length, 0, "a refreshed fact backs its claim");
});

await check("the expiry window is a real, exported knob (not a hardcoded 0 or Infinity)", () => {
  assert.ok(Number.isFinite(EXPIRY_MS) && EXPIRY_MS > 0, "EXPIRY_MS is a finite positive window");
});

console.log("evidence: paraphrases, numbers and long page text");

await check("a clause or paraphrase of the excerpt is backed; a changed number is not", () => {
  clearEvidence("rp1");
  recordEvidence("rp1", {
    sourceUrl: "https://shop.example/p",
    tool: "page_text",
    excerpt: "Flights from Lagos to Abuja start at $45 each way, departing daily at 07:00 from Terminal 2."
  });
  const clause = auditAnswer("The flight from Lagos to Abuja costs $45 each way.", "rp1");
  assert.equal(clause.unverified.length, 0, "a paraphrase carrying the same figure is grounded");
  const wrong = auditAnswer("Flights from Lagos to Abuja cost $99 each way.", "rp1");
  assert.ok(wrong.unverified.some((line) => line.includes("$99")), "a different figure is never grounded by the excerpt");
  const noNumber = auditAnswer("The fare from Lagos to Abuja is $0 for members.", "rp1");
  assert.ok(noNumber.unverified.length >= 1, "a claim whose figure is absent from the excerpt is unverified");
});

await check("a long page snapshot is chunked so claims about later lines are backed", () => {
  clearEvidence("rp2");
  const navigation =
    "Home | About | Contact | Login | Cart | Categories: Phones, Laptops, Tablets, Audio, Wearables, Accessories, Deals, " +
    "Support, Help Centre, Track Order, Returns, Gift Cards, Store Locator, Careers, Press, Blog, Community, Affiliates, " +
    "Partner With Us, Advertise, Privacy, Terms, Cookies, Sitemap";
  const snapshot = [
    navigation,
    "Welcome to Example Shop",
    "Today's deals",
    "Laptop Pro - $999",
    "Phone X - $499",
    "Free shipping over $50"
  ].join("\n");
  const recorded = recordEvidenceText("rp2", { sourceUrl: "https://shop.example/", tool: "page_snapshot", text: snapshot });
  assert.ok(recorded.length >= 2, "the snapshot produced several excerpts, not one clipped head");
  const block = evidenceBlock("rp2");
  assert.match(block, /shop\.example/, "the host is labelled");
  assert.doesNotMatch(block, /499|Laptop Pro/, "the block cites the source, not the page's lines");
  const claim = auditAnswer("The Phone X costs $499.", "rp2");
  assert.equal(claim.unverified.length, 0, "a figure from the lower half of the page is grounded");
  const wrong = auditAnswer("The Phone X costs $399.", "rp2");
  assert.ok(wrong.unverified.some((line) => line.includes("$399")), "a figure absent from the snapshot stays unverified");
});

await check("recordEvidenceText caps how many chunks one read can add", () => {
  clearEvidence("rp3");
  const long = Array.from({ length: 30 }, (_, i) => `Row ${i} has a value of $${100 + i} in the table.`).join("\n");
  const recorded = recordEvidenceText("rp3", { sourceUrl: "https://a.example/", tool: "page_snapshot", text: long, maxChunks: 4 });
  assert.equal(recorded.length <= 4, true, "maxChunks bounds a single read");
  assert.equal(evidenceFor("rp3").length <= 40, true, "the ring stays bounded");
});

await check("the loop records real URLs for evidence and chunks page text", () => {
  const agent = readAgent();
  assert.match(agent, /recordEvidenceText\(run\.id/, "page reads go through the chunking recorder");
  assert.match(agent, /evidenceUrlFor\(host, targetHost, tab\?\.url\)/, "the active tab URL is used when the tool ran there");
  assert.match(agent, /return `https:\/\/\$\{host\}\/`/, "a resolved host still becomes a URL-shaped source");
});

console.log(`\n${passed} evidence checks passed${process.exitCode ? " (with failures)" : ""}\n`);
