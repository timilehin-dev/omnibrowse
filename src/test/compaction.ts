import assert from "node:assert/strict";
import type { Message } from "../shared/types";
import { buildSummaryDigest, digestMessage, summarizeDropped, summaryMessage, SUMMARY_SYSTEM_PROMPT, summaryUserPrompt } from "../runtime/compaction";
import { trimHistory } from "../runtime/context";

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

const user = (id: string, text: string, seq: number): Message => ({
  id,
  chatId: "c",
  seq,
  role: "user",
  parts: [{ type: "text", text }],
  createdAt: seq
});

const assistant = (id: string, text: string, seq: number): Message => ({
  id,
  chatId: "c",
  seq,
  role: "assistant",
  parts: [{ type: "text", text }],
  createdAt: seq
});

console.log("\ncompaction");

await check("trimHistory reports what it dropped", () => {
  const messages: Message[] = [];
  for (let i = 0; i < 30; i += 1) {
    messages.push(assistant(`m${i}`, "x".repeat(2000), i));
  }
  const result = trimHistory(messages, 5_000);
  assert.equal(result.trimmed, true);
  assert.ok(result.dropped.length > 0, "expected dropped messages");
  assert.equal(result.dropped.length + result.messages.length, messages.length, "every message is kept or dropped");
  assert.equal(result.messages.at(-1)?.id, "m29");
});

await check("digestMessage renders a tool call with its outcome", () => {
  const message: Message = {
    id: "t1",
    chatId: "c",
    seq: 1,
    role: "assistant",
    parts: [
      { type: "text", text: "Checking the price." },
      {
        type: "tool",
        callId: "c1",
        name: "page_text",
        args: { mode: "full" },
        status: "ok",
        approval: "not-required",
        startedAt: 0,
        finishedAt: 1,
        outcome: { ok: true, summary: "40 chars", content: "₦14,899,999" }
      }
    ],
    createdAt: 0
  };
  const digest = digestMessage(message);
  assert.match(digest, /Assistant: Checking the price\./);
  assert.match(digest, /page_text\(\{"mode":"full"\}\) → 40 chars/);
});

await check("buildSummaryDigest truncates a very long history", () => {
  const dropped = Array.from({ length: 200 }, (_, i) => assistant(`m${i}`, "y".repeat(500), i));
  const digest = buildSummaryDigest(dropped, 1000);
  assert.ok(digest.length <= 1000);
});

await check("summarizeDropped calls the provider and trims the result", async () => {
  let seenDigest = "";
  const result = await summarizeDropped([user("u1", "find the cheapest flight", 0)], async (digest) => {
    seenDigest = digest;
    return "  The user wants the cheapest flight.  ";
  });
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.summary, "The user wants the cheapest flight.");
  assert.match(seenDigest, /find the cheapest flight/);
});

await check("summarizeDropped returns not-ok when the provider throws or returns nothing", async () => {
  const dropped = [user("u1", "find the cheapest flight", 0)];
  const failed = await summarizeDropped(dropped, async () => {
    throw new Error("boom");
  });
  assert.equal(failed.ok, false);
  if (!failed.ok) assert.equal(failed.reason, "provider-error");

  const empty = await summarizeDropped(dropped, async () => "   ");
  assert.equal(empty.ok, false);
});

await check("summarizeDropped skips an empty drop set", async () => {
  const result = await summarizeDropped([], async () => "unused");
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "empty");
});

await check("the summary message carries the summary and the reminder", () => {
  const text = summaryMessage("The user wants the cheapest flight.");
  assert.match(text, /summarised/);
  assert.match(text, /The user wants the cheapest flight\./);
  assert.match(text, /Rely on the page itself/);
});

await check("the summariser prompts are usable text", () => {
  assert.ok(SUMMARY_SYSTEM_PROMPT.length > 40);
  assert.match(summaryUserPrompt("digest here"), /digest here/);
});

console.log(`\n${passed} compaction checks passed${process.exitCode ? " (with failures)" : ""}\n`);
