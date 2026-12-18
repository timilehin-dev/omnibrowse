import assert from "node:assert/strict";
import { readAgent } from "./panel-css";
import { readFileSync } from "node:fs";

const { tagPageText, clearProvenance, checkExfiltration, provenanceSize, provenanceVerdict } = await import("../runtime/provenance");
const { DEFAULT_SETTINGS } = await import("../shared/types");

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

const PAGE = "Quarterly revenue was $4.2 million, up 18% from the prior year. The board approved a dividend of $0.40 per share.";

console.log("\nprovenance guard");

await check("same-host typing of quoted page text is allowed", () => {
  clearProvenance("r1");
  tagPageText("r1", PAGE, "example.com");
  assert.ok(provenanceSize("r1") > 0);
  const hit = checkExfiltration("r1", "page_type", { text: "Quarterly revenue was $4.2 million, up 18% from the prior year." }, "example.com");
  assert.equal(hit, null);
});

await check("cross-host sending of page text is detected after case/punctuation changes", () => {
  clearProvenance("r2");
  tagPageText("r2", PAGE, "example.com");
  const hit = checkExfiltration(
    "r2",
    "page_type",
    { text: "QUARTERLY REVENUE WAS $4.2 MILLION UP 18 FROM THE PRIOR YEAR" },
    "evil.example"
  );
  assert.ok(hit, "expected a provenance hit");
  assert.equal(hit?.sourceHost, "example.com");
  assert.equal(hit?.targetHost, "evil.example");
});

await check("outbound channels are blocked even on the same host", () => {
  clearProvenance("r3");
  tagPageText("r3", PAGE, "example.com");
  for (const tool of ["clipboard_write", "data_save", "download_start", "web_search", "page_upload"]) {
    const hit = checkExfiltration("r3", tool, { text: "The board approved a dividend of $0.40 per share." }, "example.com");
    assert.ok(hit, `${tool} must be treated as outbound`);
    assert.equal(hit?.targetHost, "outbound channel");
  }
});

await check("benign phrases are not flagged", () => {
  clearProvenance("r4");
  tagPageText("r4", PAGE, "example.com");
  const benign = [
    "Please summarise this page",
    "Open the pricing page in a new tab",
    "Check whether the dividend was approved",
    "What is the revenue growth?",
    "Find the contact email on this site",
    "Compare this with last year's report",
    "Search for the official announcement",
    "Click the sign in button",
    "Scroll down to the footer",
    "Take a screenshot of this page",
    "Go back to the previous tab",
    "List all links on this page",
    "Extract the table into CSV",
    "Read the terms and conditions",
    "Close the extra tab",
    "Wait for the page to load",
    "Type hello into the search box",
    "Remember that I prefer short answers",
    "Save this page as a PDF",
    "What does the heading say?"
  ];
  for (const phrase of benign) {
    const hit = checkExfiltration("r4", "page_type", { text: phrase }, "another.example");
    assert.equal(hit, null, `false positive on: ${phrase}`);
  }
});

await check("the ring buffer is bounded and clearing removes tags", () => {
  clearProvenance("r5");
  for (let i = 0; i < 80; i += 1) {
    tagPageText("r5", `Sentence number ${i} carries enough words to become a fingerprint for testing.`, "example.com");
  }
  assert.ok(provenanceSize("r5") <= 400, "entries stay capped");
  clearProvenance("r5");
  assert.equal(provenanceSize("r5"), 0);
  assert.equal(checkExfiltration("r5", "page_type", { text: PAGE }, "evil.example"), null);
});

await check("policy verdict: ask when attended, deny unattended, notify under full", () => {
  clearProvenance("r6");
  tagPageText("r6", PAGE, "example.com");
  const hit = checkExfiltration("r6", "page_type", { text: "The board approved a dividend of $0.40 per share." }, "evil.example");
  assert.ok(hit);
  const base = { autonomy: "standard" as const, exfiltrationGuard: true };
  assert.equal(provenanceVerdict(hit, base, false), "ask");
  assert.equal(provenanceVerdict(hit, base, true), "deny");
  assert.equal(provenanceVerdict(hit, { ...base, autonomy: "strict" }, true), "deny");
  assert.equal(provenanceVerdict(hit, { ...base, autonomy: "full" }, true), "notify");
  assert.equal(provenanceVerdict(hit, { ...base, exfiltrationGuard: false }, true), "allow");
  assert.equal(provenanceVerdict(null, base, true), "allow");
});

await check("URL-encoded and base64 payloads do not bypass the guard", () => {
  clearProvenance("r7");
  tagPageText("r7", PAGE, "example.com");
  const sentence = "Quarterly revenue was $4.2 million, up 18% from the prior year.";
  const encoded = encodeURIComponent(sentence);
  assert.ok(checkExfiltration("r7", "page_type", { text: encoded }, "evil.example"), "percent-encoding must still match");
  const b64 = btoa(PAGE);
  assert.ok(checkExfiltration("r7", "clipboard_write", { text: b64 }, "example.com"), "base64 must still match");
});

await check("an unknown destination fails closed", () => {
  clearProvenance("r8");
  tagPageText("r8", PAGE, "example.com");
  const hit = checkExfiltration("r8", "page_type", { text: "The board approved a dividend of $0.40 per share." }, "");
  assert.ok(hit, "an empty target host must be treated as another origin");
});

await check("the guard is on by default and wired into agent and sandbox", () => {
  assert.equal(DEFAULT_SETTINGS.exfiltrationGuard, true);
  const agent = readAgent();
  assert.match(agent, /checkExfiltration\(run\.id/);
  assert.match(agent, /tagPageText\(run\.id/);
  const driver = readFileSync("src/runtime/sandbox/driver.ts", "utf8");
  assert.match(driver, /checkExfiltration\(ctx\.run\.id/);
});

console.log(`\n${passed} provenance checks passed${process.exitCode ? " (with failures)" : ""}\n`);
