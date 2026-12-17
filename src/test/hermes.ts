import assert from "node:assert/strict";
import { installIdbShim } from "./idb-shim";

installIdbShim();

const { parseSkillMarkdown, toSkillMarkdown, isSkillActive, saveSkill, skillIndex } = await import(
  "../runtime/skills/store"
);
const { writeDocument, appendDocument, readDocument, documentsBlock, DOCUMENT_BUDGETS, documentStatus } = await import(
  "../runtime/memory/documents"
);
const { searchTranscript } = await import("../runtime/memory/transcript");
const { db } = await import("../lib/db");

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

const SAMPLE = `---
name: export-github-issues
description: Export open issues from a GitHub repo to a table.
when_to_use: When the user asks for the issue list of a repository.
tags: [github, export]
requires_toolsets: [page]
fallback_for_toolsets: [cdp]
params:
  - name: repo
    description: owner/name
    required: true
---

1. Open https://github.com/{{repo}}/issues
2. Take an interactive snapshot
3. Read the table

\`\`\`js
const rows = await call("page_text", {});
return rows.content.length;
\`\`\`
`;

console.log("\nagentskills.io format");

await check("parses conditional activation fields from frontmatter", () => {
  const parsed = parseSkillMarkdown(SAMPLE);
  assert.equal(parsed.name, "export-github-issues");
  assert.deepEqual(parsed.requiresToolsets, ["page"]);
  assert.deepEqual(parsed.fallbackForToolsets, ["cdp"]);
  assert.equal(parsed.params.length, 1);
  assert.equal(parsed.params[0]?.required, true);
  assert.ok(parsed.code?.includes("page_text"));
  assert.ok(!parsed.body.includes("```js"), "the code fence is lifted out of the body");
});

await check("round-trips through toSkillMarkdown", () => {
  const first = parseSkillMarkdown(SAMPLE);
  const markdown = toSkillMarkdown({
    id: "s1",
    name: first.name,
    description: first.description,
    whenToUse: first.whenToUse,
    params: first.params,
    body: first.body,
    code: first.code,
    tags: first.tags,
    requiresToolsets: first.requiresToolsets,
    fallbackForToolsets: first.fallbackForToolsets,
    version: 1,
    createdAt: 0,
    updatedAt: 0,
    uses: 0,
    successes: 0
  });
  const second = parseSkillMarkdown(markdown);
  assert.equal(second.name, first.name);
  assert.equal(second.description, first.description);
  assert.equal(second.whenToUse, first.whenToUse);
  assert.deepEqual(second.tags, first.tags);
  assert.deepEqual(second.requiresToolsets, first.requiresToolsets);
  assert.deepEqual(second.fallbackForToolsets, first.fallbackForToolsets);
  assert.equal(second.params.length, first.params.length);
  assert.equal(second.code, first.code);
});

console.log("\nconditional activation");

await check("requires_toolsets hides the skill until its groups are mounted", () => {
  const skill = {
    requiresToolsets: ["cdp"],
    fallbackForToolsets: [],
    tags: [],
    params: [],
    body: "",
    name: "x",
    description: "",
    whenToUse: "",
    id: "x",
    version: 1,
    createdAt: 0,
    updatedAt: 0,
    uses: 0,
    successes: 0
  };
  assert.equal(isSkillActive(skill, ["page"]), false);
  assert.equal(isSkillActive(skill, ["page", "cdp"]), true);
  assert.equal(isSkillActive(skill), true, "no mounted list means no filtering");
});

await check("fallback_for_toolsets hides the skill once the better tool exists", () => {
  const skill = {
    requiresToolsets: [],
    fallbackForToolsets: ["cdp"],
    tags: [],
    params: [],
    body: "",
    name: "x",
    description: "",
    whenToUse: "",
    id: "x",
    version: 1,
    createdAt: 0,
    updatedAt: 0,
    uses: 0,
    successes: 0
  };
  assert.equal(isSkillActive(skill, ["page"]), true, "shown while the fallback is the only option");
  assert.equal(isSkillActive(skill, ["page", "cdp"]), false, "hidden once cdp is mounted");
});

await check("skillIndex only returns skills that are active for the mounted groups", async () => {
  await saveSkill({
    name: "price-check",
    description: "Extract prices from the current page",
    whenToUse: "When asked to compare prices",
    body: "1. snapshot\n2. read",
    requiresToolsets: ["page"]
  });
  await saveSkill({
    name: "price-check-cdp",
    description: "Extract prices using trusted input",
    whenToUse: "When asked to compare prices",
    body: "1. cdp screenshot\n2. read",
    fallbackForToolsets: ["cdp"]
  });

  const withPage = await skillIndex("compare prices", 10, ["page"]);
  assert.match(withPage, /price-check/);
  assert.match(withPage, /price-check-cdp/, "the fallback is shown while cdp is not mounted");

  const withCdp = await skillIndex("compare prices", 10, ["page", "cdp"]);
  assert.match(withCdp, /price-check/);
  assert.doesNotMatch(withCdp, /price-check-cdp/, "fallback disappears once cdp is available");
});

console.log("\nstanding documents");

await check("write and read round-trip", async () => {
  await writeDocument("user", "- Prefers compact answers\n- Works in TypeScript");
  const doc = await readDocument("user");
  assert.match(doc.text, /compact answers/);
});

await check("append adds a bullet and keeps existing lines", async () => {
  await writeDocument("memory", "# Notes");
  await appendDocument("memory", "GitHub issue lists paginate at 30");
  const doc = await readDocument("memory");
  assert.match(doc.text, /^# Notes/);
  assert.match(doc.text, /- GitHub issue lists paginate at 30/);
});

await check("append evicts the oldest bullets when the budget is exceeded", async () => {
  await writeDocument("memory", "# Notes");
  const line = "x".repeat(120);
  let evictedTotal = 0;
  for (let i = 0; i < 40; i += 1) {
    const result = await appendDocument("memory", `${i} ${line}`);
    evictedTotal += result.evicted.length;
  }
  const doc = await readDocument("memory");
  assert.ok(evictedTotal > 0, "expected eviction once the budget is exceeded");
  assert.ok(doc.text.length <= DOCUMENT_BUDGETS.memory, `stored text ${doc.text.length} exceeds budget`);
  assert.match(doc.text, /39 x/, "newest bullet survives");
  assert.doesNotMatch(doc.text, /^- 0 x/, "oldest bullet was evicted");
});

await check("documentsBlock clamps each document to its budget", async () => {
  await writeDocument("soul", "y".repeat(DOCUMENT_BUDGETS.soul + 500));
  const block = await documentsBlock();
  assert.ok(block.soul.length <= DOCUMENT_BUDGETS.soul);
  assert.match(block.soul, /trimmed to budget/);
});

await check("documentStatus reports all three documents", async () => {
  const status = await documentStatus();
  assert.equal(status.length, 3);
  assert.deepEqual(
    status.map((entry) => entry.file).sort(),
    ["MEMORY.md", "SOUL.md", "USER.md"]
  );
});

console.log("\ntranscript recall");

await check("finds past messages by content", async () => {
  await db.put("messages", {
    id: "m-search-1",
    chatId: "chat-a",
    seq: 1,
    role: "assistant",
    parts: [{ type: "text", text: "The annual plan costs 240 dollars per seat." }],
    createdAt: Date.now() - 1000
  });
  await db.put("messages", {
    id: "m-search-2",
    chatId: "chat-a",
    seq: 2,
    role: "user",
    parts: [{ type: "text", text: "Thanks, book a demo for the annual plan." }],
    createdAt: Date.now()
  });

  const hits = await searchTranscript("annual plan price", 5);
  assert.ok(hits.length >= 1);
  assert.equal(hits[0]?.chatId, "chat-a");
  assert.match(hits[0]?.snippet ?? "", /annual plan/i);
});

await check("returns nothing for a query with only stopwords", async () => {
  assert.deepEqual(await searchTranscript("what did I do", 5), []);
});

await check("a freshly written message is searchable on the next call (index freshness)", async () => {
  // Prime the cache with a query, then write a message only that token matches.
  await searchTranscript("widget inventory", 3);
  await db.put("messages", {
    id: "m-search-3",
    chatId: "chat-b",
    seq: 1,
    role: "user",
    parts: [{ type: "text", text: "Restock the widget inventory next week." }],
    createdAt: Date.now()
  });
  const hits = await searchTranscript("widget inventory", 5);
  const hit = hits.find((h) => h.messageId === "m-search-3");
  assert.ok(hit, "the newly written message is found after the index was invalidated");
  assert.equal(hit!.chatId, "chat-b");
});

await check("score counts distinct query tokens present, with recency tiebreak", async () => {
  await db.put("messages", {
    id: "m-score-a",
    chatId: "chat-c",
    seq: 1,
    role: "assistant",
    parts: [{ type: "text", text: "The report mentions both alpha and beta." }],
    createdAt: Date.now() - 5000
  });
  // This message contains all three query tokens and is more recent.
  await db.put("messages", {
    id: "m-score-b",
    chatId: "chat-c",
    seq: 2,
    role: "assistant",
    parts: [{ type: "text", text: "alpha, beta and gamma all cleared." }],
    createdAt: Date.now() - 1000
  });

  const hits = await searchTranscript("alpha beta gamma", 5);
  const rankById = new Map(hits.map((h) => [h.messageId, h.score] as const));
  // b matches all three distinct tokens; a matches only two.
  assert.equal(rankById.get("m-score-b"), 3, "all three tokens present scores 3");
  assert.equal(rankById.get("m-score-a"), 2, "two of three tokens present scores 2");
  assert.ok(rankById.get("m-score-b")! >= rankById.get("m-score-a")!, "higher token coverage ranks first");
});

await check("no false positives from a stale cache after a token leaves the store", async () => {
  await db.put("messages", {
    id: "m-ghost", chatId: "chat-d", seq: 1, role: "user",
    parts: [{ type: "text", text: "phantom zebra sighting" }], createdAt: Date.now()
  });
  assert.ok((await searchTranscript("phantom zebra", 5)).length >= 1, "token present before delete");
  await db.delete("messages", "m-ghost");
  const after = await searchTranscript("phantom zebra", 5).then((h) => h.filter((x) => x.messageId === "m-ghost"));
  assert.equal(after.length, 0, "a deleted message no longer matches after invalidation");
});

await check("a query token that is a substring of a word still matches (preserved scan semantics)", async () => {
  await db.put("messages", {
    id: "m-sub", chatId: "chat-e", seq: 1, role: "assistant",
    parts: [{ type: "text", text: "The annualized return on the portfolio was positive." }],
    createdAt: Date.now()
  });
  // "annual" is not a whole word in the text but is a substring of "annualized".
  const hits = await searchTranscript("annual", 5);
  const hit = hits.find((h) => h.messageId === "m-sub");
  assert.ok(hit, "a substring query token still recalls the message");
  assert.equal(hit!.score, 1, "the substring token counts once");
});

console.log(`\n${passed} hermes-alignment checks passed${process.exitCode ? " (with failures)" : ""}\n`);
