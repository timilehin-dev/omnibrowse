import assert from "node:assert/strict";
import { DEFAULT_SETTINGS, type Message, type Run, type RunStatus, type Settings } from "../shared/types";
import { buildDigest, parseCandidates, settingsAllowExtraction, shouldExtractMemories, MAX_CANDIDATES } from "../runtime/memory/extraction";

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

const run: Run = {
  id: "run_1",
  chatId: "chat_1",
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

const messages: Message[] = [
  {
    id: "m1",
    chatId: "chat_1",
    seq: 0,
    role: "user",
    parts: [{ type: "text", text: "What is the pro plan price?" }],
    createdAt: 0
  },
  {
    id: "m2",
    chatId: "chat_1",
    seq: 1,
    role: "assistant",
    parts: [
      {
        type: "tool",
        callId: "c1",
        name: "page_snapshot",
        args: {},
        status: "ok",
        approval: "not-required",
        startedAt: 0,
        finishedAt: 0,
        outcome: { ok: true, summary: "snapshot taken" }
      },
      { type: "text", text: "The Pro plan costs $19/month. You asked me to keep replies compact, so here it is." }
    ],
    createdAt: 0
  }
];

console.log("\ndigest");

await check("the digest carries the goal, user turns, tool outcomes and final answer", () => {
  const digest = buildDigest(messages, run);
  assert.match(digest, /check the pricing page/);
  assert.match(digest, /What is the pro plan price/);
  assert.match(digest, /page_snapshot → snapshot taken/);
  assert.match(digest, /Pro plan costs \$19/);
});

await check("an empty chat still yields a bounded digest", () => {
  const digest = buildDigest([], run);
  assert.match(digest, /check the pricing page/);
  assert.ok(digest.length < 400);
});

console.log("\ncandidate parsing");

await check("parses a clean JSON response with site scoping", () => {
  const raw = JSON.stringify({
    memories: [
      { text: "The user prefers compact replies.", kind: "preference", tags: ["formatting"], site: "" },
      { text: "GitHub search needs the repo filter.", kind: "procedure", tags: ["workaround"], site: "github.com" }
    ]
  });
  const out = parseCandidates(raw);
  assert.equal(out.length, 2);
  assert.equal(out[0].kind, "preference");
  assert.equal(out[0].scope, "global");
  assert.deepEqual(out[0].tags, ["formatting"]);
  assert.equal(out[1].scope, "site:github.com");
});

await check("recovers JSON wrapped in prose", () => {
  const raw = `Here are the memories I found:\n${JSON.stringify({ memories: [{ text: "The user is on the Platform team." }] })}\nEnd.`;
  const out = parseCandidates(raw);
  assert.equal(out.length, 1);
  assert.match(out[0].text, /Platform team/);
  assert.equal(out[0].kind, "fact");
});

await check("strips an https scheme and path from a site host", () => {
  const out = parseCandidates(JSON.stringify({ memories: [{ text: "An example site quirk statement.", site: "https://example.com/pricing" }] }));
  assert.equal(out[0].scope, "site:example.com");
});

await check("drops short, empty and non-object entries", () => {
  const out = parseCandidates(
    JSON.stringify({
      memories: [
        { text: "too short" },
        "",
        null,
        42,
        { text: "This one is long enough to keep." }
      ]
    })
  );
  assert.equal(out.length, 1);
  assert.match(out[0].text, /long enough/);
});

await check("caps the candidate count", () => {
  const many = Array.from({ length: MAX_CANDIDATES + 4 }, (_, i) => ({ text: `A durable statement number ${i} here.` }));
  const out = parseCandidates(JSON.stringify({ memories: many }));
  assert.equal(out.length, MAX_CANDIDATES);
});

await check("a unified response only yields the memory candidates", () => {
  const out = parseCandidates(
    JSON.stringify({
      memories: [{ text: "The user prefers compact replies." }],
      skills: [
        {
          name: "a-skill",
          description: "Does a thing.",
          whenToUse: "When needed.",
          body: "1. page_snapshot\n2. page_click"
        }
      ]
    })
  );
  assert.equal(out.length, 1);
  assert.match(out[0].text, /compact replies/);
});

await check("returns [] for garbage and an empty list", () => {
  assert.deepEqual(parseCandidates("no json at all"), []);
  assert.deepEqual(parseCandidates(JSON.stringify({ memories: [] })), []);
  assert.deepEqual(parseCandidates(JSON.stringify({ wrongKey: [] })), []);
});

console.log("\ngating");

await check("extraction is on by default and off when disabled", () => {
  assert.equal(settingsAllowExtraction(DEFAULT_SETTINGS), true);
  assert.equal(settingsAllowExtraction({ ...DEFAULT_SETTINGS, memoryExtraction: false } as Settings), false);
});

console.log("\nthe extraction decision gate");

await check("only a finished, configured run is eligible for extraction", () => {
  const eligible = { ...DEFAULT_SETTINGS, apiKey: "sk-x", model: "gpt-4o-mini" } as Settings;
  // The happy case.
  assert.equal(shouldExtractMemories(eligible, "done"), true);
  // Every non-done outcome is ineligible, whatever the settings.
  for (const status of ["error", "cancelled", "budget", "running"] as RunStatus[]) {
    assert.equal(shouldExtractMemories(eligible, status), false, `status ${status} must not extract`);
  }
});

await check("a done run with no credentials is not extracted", () => {
  assert.equal(shouldExtractMemories(DEFAULT_SETTINGS, "done"), false, "empty apiKey blocks it");
  assert.equal(shouldExtractMemories({ ...DEFAULT_SETTINGS, apiKey: "sk-x", model: "" } as Settings, "done"), false, "empty model blocks it");
});

await check("the memoryExtraction toggle overrides a done run", () => {
  const configured = { ...DEFAULT_SETTINGS, apiKey: "sk-x", model: "gpt-4o-mini" } as Settings;
  assert.equal(shouldExtractMemories(configured, "done"), true);
  assert.equal(
    shouldExtractMemories({ ...configured, memoryExtraction: false }, "done"),
    false,
    "the settings toggle wins over the default on"
  );
});

console.log(`\n${passed} memory checks passed${process.exitCode ? " (with failures)" : ""}\n`);
