import assert from "node:assert/strict";
import { installIdbShim } from "./idb-shim";
import { DEFAULT_SETTINGS, type Message, type Run, type Settings } from "../shared/types";

installIdbShim();

const {
  LEARNING_PENDING_KEY,
  LEGACY_MEMORY_PENDING_KEY,
  LEGACY_SKILL_PENDING_KEY,
  buildLearningDigest,
  dedupeAgainstPending,
  dismissLearningReview,
  evaluateLearningEligibility,
  extractLearning,
  learningCandidates,
  loadPendingLearningReviews,
  parseLearningCandidates,
  saveLearningReview,
  savePendingLearningReviews
} = await import("../runtime/learning");
const { db } = await import("../lib/db");
const { listMemories, deleteMemory, writeMemory } = await import("../runtime/memory/store");
const { listSkills, deleteSkill, saveSkill } = await import("../runtime/skills/store");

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

function toolPart(callId: string, name: string, options?: { url?: string; status?: "ok" | "error" }) {
  return {
    type: "tool" as const,
    callId,
    name,
    args: options?.url ? { url: options.url } : {},
    status: options?.status ?? "ok",
    approval: "not-required" as const,
    startedAt: 0,
    finishedAt: 10,
    outcome: { ok: options?.status !== "error", summary: "done", content: "done" }
  };
}

function assistantWith(
  tools: Array<{ callId: string; name: string; url?: string; status?: "ok" | "error" }>,
  text?: string
): Message {
  return {
    id: `m_${Math.random().toString(36).slice(2)}`,
    chatId: "chat_learning",
    seq: 1,
    role: "assistant",
    parts: [
      ...tools.map((tool) => toolPart(tool.callId, tool.name, tool)),
      ...(text ? [{ type: "text" as const, text }] : [])
    ],
    createdAt: 0
  };
}

const baseRun = (id = "run_learning"): Run => ({
  id,
  chatId: "chat_learning",
  goal: "find the cheapest flight",
  status: "done",
  model: "test",
  startedAt: 0,
  steps: 4,
  toolCalls: 5,
  promptTokens: 0,
  completionTokens: 0
});

const settings = (patch: Partial<Settings> = {}): Settings => ({
  ...DEFAULT_SETTINGS,
  apiKey: "k",
  model: "m",
  ...patch
});

const tools = [
  { callId: "c1", name: "page_snapshot", url: "https://example.com/search" },
  { callId: "c2", name: "page_click" },
  { callId: "c3", name: "page_type" },
  { callId: "c4", name: "page_snapshot" },
  { callId: "c5", name: "page_click" }
];
const messages = [assistantWith(tools, "The cheapest fare is $120 on the second result.")];
const digest = buildLearningDigest(messages, baseRun());
assert.ok(digest.length >= 200, "the fixture digest is thick enough");

async function resetKv(): Promise<void> {
  await Promise.all([
    db.delete("kv", LEARNING_PENDING_KEY),
    db.delete("kv", LEGACY_MEMORY_PENDING_KEY),
    db.delete("kv", LEGACY_SKILL_PENDING_KEY)
  ]);
}

async function resetStores(): Promise<void> {
  for (const memory of await listMemories(100)) await deleteMemory(memory.id);
  for (const skill of await listSkills()) await deleteSkill(skill.id);
}

console.log("\nlearning eligibility");

await check("a long, configured, finished run is eligible for both kinds", () => {
  const result = evaluateLearningEligibility({ run: baseRun(), messages, status: "done", settings: settings() });
  assert.equal(result.eligible, true);
  assert.equal(result.memories, true);
  assert.equal(result.skills, true);
  assert.deepEqual(result.reasons, ["long-run"]);
});

await check("the two settings gate their own candidate kinds", () => {
  const noMemories = evaluateLearningEligibility({
    run: baseRun(),
    messages,
    status: "done",
    settings: settings({ memoryExtraction: false })
  });
  assert.equal(noMemories.memories, false);
  assert.equal(noMemories.skills, true);
  assert.equal(noMemories.eligible, true);

  const noSkills = evaluateLearningEligibility({
    run: baseRun(),
    messages,
    status: "done",
    settings: settings({ skillProposal: false })
  });
  assert.equal(noSkills.memories, true);
  assert.equal(noSkills.skills, false);
});

console.log("\nparse and sanitise");

await check("parses both candidate kinds from fenced prose JSON", () => {
  const raw = `Here you go:\n\`\`\`json\n${JSON.stringify({
    memories: [
      {
        text: "The user prefers compact answers.",
        kind: "opinion",
        site: "https://Example.COM/pricing",
        tags: ["Formatting", "formatting"],
        confidence: 150,
        sourceUrl: "https://example.com/plans",
        supersedes: ["Old formatting note", "old formatting note"]
      },
      { text: "too short" },
      { text: "Another durable fact about the account." }
    ],
    skills: [
      {
        name: "Open Second Search Result",
        description: "Opens the second result.",
        whenToUse: "When the user asks for the second link.",
        body: "1. page_snapshot\n2. page_click the second match",
        confidence: "0.7",
        supersedes: ["old-second-result"]
      },
      { name: "broken", body: "tiny" }
    ]
  })}\n\`\`\``;

  const parsed = parseLearningCandidates(raw);
  assert.equal(parsed.memories.length, 2);
  assert.equal(parsed.skills.length, 1);

  const memory = parsed.memories[0];
  assert.equal(memory?.kind, "fact", "an unknown kind falls back to fact");
  assert.equal(memory?.scope, "site:example.com");
  assert.deepEqual(memory?.tags, ["formatting"]);
  assert.equal(memory?.confidence, 1, "confidence is clamped to 1");
  assert.equal(memory?.sourceUrl, "https://example.com/plans");
  assert.deepEqual(memory?.supersedes, ["Old formatting note"]);

  const skill = parsed.skills[0];
  assert.equal(skill?.name, "open-second-search-result");
  assert.equal(skill?.confidence, 0.7);
  assert.deepEqual(skill?.supersedes, ["old-second-result"]);
});

await check("defaults provenance from the run's last touched URL", () => {
  const parsed = parseLearningCandidates(
    JSON.stringify({
      memories: [{ text: "A durable statement about this page." }],
      skills: [
        {
          name: "a-skill",
          description: "Does a thing.",
          whenToUse: "Whenever it is needed.",
          body: "1. page_snapshot\n2. page_click"
        }
      ]
    }),
    { sourceUrl: "https://example.com/search" }
  );
  assert.equal(parsed.memories[0]?.sourceUrl, "https://example.com/search");
  assert.equal(parsed.skills[0]?.sourceUrl, "https://example.com/search");
});

await check("rejects unsafe provenance and unusable JSON", () => {
  const parsed = parseLearningCandidates(
    JSON.stringify({ memories: [{ text: "A durable statement here.", sourceUrl: "javascript:alert(1)" }] })
  );
  assert.equal(parsed.memories[0]?.sourceUrl, undefined);
  assert.deepEqual(parseLearningCandidates("not json at all"), { memories: [], skills: [] });
});

await check("dedupes within one response and merges tags and confidence", () => {
  const parsed = parseLearningCandidates(
    JSON.stringify({
      memories: [
        { text: "The user prefers compact answers.", site: "example.com", tags: ["format"], confidence: 0.4 },
        { text: "the user prefers COMPACT answers.", site: "https://example.com/x", tags: ["style"], confidence: 0.9 }
      ],
      skills: [
        { name: "do-the-thing", description: "First.", whenToUse: "Often.", body: "1. page_snapshot\n2. page_click" },
        { name: "Do The Thing", description: "Second.", whenToUse: "Often.", body: "1. page_snapshot\n2. page_click", confidence: 0.8 }
      ]
    })
  );
  assert.equal(parsed.memories.length, 1);
  assert.deepEqual(parsed.memories[0]?.tags, ["format", "style"]);
  assert.equal(parsed.memories[0]?.confidence, 0.9);
  assert.equal(parsed.skills.length, 1);
  assert.equal(parsed.skills[0]?.confidence, 0.8);
});

console.log("\none provider call");

await check("a finished run makes exactly one call and stores one mixed review", async () => {
  await resetKv();
  await resetStores();

  const calls: string[] = [];
  const published: string[] = [];
  const result = await extractLearning({
    run: baseRun(),
    messages,
    settings: settings(),
    status: "done",
    digest,
    provider: async (text) => {
      calls.push(text);
      return JSON.stringify({
        memories: [{ text: "The user prefers compact answers.", kind: "preference", tags: ["formatting"], confidence: 0.8 }],
        skills: [
          {
            name: "open-second-search-result",
            description: "Open the second result.",
            whenToUse: "When the user asks for the second link.",
            body: "1. page_snapshot\n2. page_click the second match",
            confidence: 0.6
          }
        ]
      });
    },
    publish: (review) => {
      published.push(review.id);
    }
  });

  assert.equal(calls.length, 1, "the provider was called exactly once");
  assert.equal(calls[0], digest);
  assert.equal(result.saved, true);
  if (!result.saved) return;

  assert.equal(result.review.memories.length, 1);
  assert.equal(result.review.skills.length, 1);
  assert.equal(result.review.sourceUrl, "https://example.com/search");
  assert.equal(result.review.memories[0]?.sourceUrl, "https://example.com/search");
  assert.equal(result.review.skills[0]?.sourceUrl, "https://example.com/search");
  assert.equal(published.length, 1, "the panel was notified once");

  const pending = await loadPendingLearningReviews();
  const stored = pending.find((review) => review.id === result.review.id);
  assert.ok(stored, "the mixed review is in the unified pending store");
  assert.equal(stored?.memories.length, 1);
  assert.equal(stored?.skills.length, 1);

  // Nothing reaches the curated stores until the user saves.
  assert.equal((await listMemories()).length, 0);
  assert.equal((await listSkills()).length, 0);
});

await check("an ineligible run never calls the provider", async () => {
  await resetKv();
  let calls = 0;
  const result = await extractLearning({
    run: baseRun("run_error"),
    messages,
    settings: settings(),
    status: "error",
    digest,
    provider: async () => {
      calls += 1;
      return "{}";
    }
  });
  assert.equal(result.saved, false);
  assert.equal(result.saved === false && result.reason, "not-eligible");
  assert.equal(calls, 0);
});

await check("a re-run with the same candidates is a duplicate, not a second card", async () => {
  await resetKv();
  const response = JSON.stringify({ memories: [{ text: "The user prefers compact answers." }] });
  const provider = async () => response;

  const first = await extractLearning({ run: baseRun("run_dup_1"), messages, settings: settings(), status: "done", digest, provider });
  assert.equal(first.saved, true);
  const second = await extractLearning({ run: baseRun("run_dup_2"), messages, settings: settings(), status: "done", digest, provider });
  assert.equal(second.saved, false);
  assert.equal(second.saved === false && second.reason, "duplicate");
  assert.equal((await loadPendingLearningReviews()).length, 1);
});

await check("dedupeAgainstPending drops candidates already waiting", async () => {
  const pending = [
    {
      id: "lrev_pending",
      runId: "run_pending",
      chatId: "chat",
      memories: [
        { text: "The user prefers compact answers.", kind: "preference" as const, scope: "global", tags: [] }
      ],
      skills: [
        {
          name: "do-the-thing",
          description: "Does it.",
          whenToUse: "Often.",
          body: "1. page_snapshot\n2. page_click"
        }
      ]
    }
  ];
  const fresh = dedupeAgainstPending(
    {
      memories: [{ text: "the user prefers compact answers.", kind: "preference", scope: "global", tags: [] }],
      skills: [
        {
          name: "Do The Thing",
          description: "Does it.",
          whenToUse: "Often.",
          body: "1. page_snapshot\n2. page_click"
        }
      ]
    },
    pending
  );
  assert.deepEqual(fresh, { memories: [], skills: [] });
});

console.log("\nmigration from the legacy keys");

await check("folds both old pending keys into the unified store and removes them", async () => {
  await resetKv();
  await db.put("kv", {
    key: LEGACY_MEMORY_PENDING_KEY,
    value: [
      {
        id: "mrev_old",
        runId: "run_old_memory",
        chatId: "chat_old",
        sourceUrl: "https://example.com/old",
        candidates: [{ text: "An old durable memory about pricing.", kind: "fact", scope: "site:example.com", tags: [] }]
      }
    ]
  });
  await db.put("kv", {
    key: LEGACY_SKILL_PENDING_KEY,
    value: [
      {
        id: "srev_old",
        runId: "run_old_skill",
        chatId: "chat_old",
        candidates: [
          {
            name: "old-skill",
            description: "An old procedure.",
            whenToUse: "When needed.",
            body: "1. page_snapshot\n2. page_click"
          }
        ]
      }
    ]
  });

  const migrated = await loadPendingLearningReviews();
  assert.equal(migrated.length, 2);
  const memoryReview = migrated.find((review) => review.runId === "run_old_memory");
  const skillReview = migrated.find((review) => review.runId === "run_old_skill");
  assert.equal(memoryReview?.memories.length, 1);
  assert.equal(memoryReview?.skills.length, 0);
  assert.equal(memoryReview?.sourceUrl, "https://example.com/old");
  assert.equal(skillReview?.skills.length, 1);
  assert.equal(skillReview?.memories.length, 0);

  assert.equal(await db.get("kv", LEGACY_MEMORY_PENDING_KEY), undefined);
  assert.equal(await db.get("kv", LEGACY_SKILL_PENDING_KEY), undefined);
  assert.ok(await db.get("kv", LEARNING_PENDING_KEY));
});

await check("merges the two legacy cards that belong to the same run", async () => {
  await resetKv();
  await db.put("kv", {
    key: LEGACY_MEMORY_PENDING_KEY,
    value: [
      {
        id: "mrev_same",
        runId: "run_same",
        chatId: "chat_same",
        candidates: [{ text: "A durable fact from the same run.", kind: "fact", scope: "global", tags: [] }]
      }
    ]
  });
  await db.put("kv", {
    key: LEGACY_SKILL_PENDING_KEY,
    value: [
      {
        id: "srev_same",
        runId: "run_same",
        chatId: "chat_same",
        candidates: [
          {
            name: "same-run-skill",
            description: "A procedure.",
            whenToUse: "When needed.",
            body: "1. page_snapshot\n2. page_click"
          }
        ]
      }
    ]
  });

  const migrated = await loadPendingLearningReviews();
  assert.equal(migrated.length, 1, "one card per run");
  assert.equal(migrated[0]?.memories.length, 1);
  assert.equal(migrated[0]?.skills.length, 1);
  assert.deepEqual(new Set(migrated[0]?.mergedFrom), new Set(["mrev_same", "srev_same"]));
});

console.log("\nsave and dismiss");

await check("saves only the checked candidates across both sections", async () => {
  await resetKv();
  await resetStores();

  const review = {
    id: "lrev_save",
    runId: "run_save",
    chatId: "chat_save",
    sourceUrl: "https://example.com/save",
    memories: [
      { text: "The user is on the Platform team.", kind: "fact" as const, scope: "global", tags: ["team"], confidence: 0.8 },
      { text: "The user dislikes weekly digests.", kind: "preference" as const, scope: "global", tags: ["email"] }
    ],
    skills: [
      {
        name: "save-run-skill",
        description: "A reusable procedure.",
        whenToUse: "When needed.",
        body: "1. page_snapshot\n2. page_click",
        confidence: 0.7
      }
    ]
  };
  await savePendingLearningReviews([review]);
  assert.equal(learningCandidates(review).length, 3);

  const saved = await saveLearningReview(review, ["1", "3"]);
  assert.equal(saved.memories.length, 1);
  assert.equal(saved.skills.length, 1);
  assert.equal(saved.memories[0]?.text, "The user is on the Platform team.");
  assert.equal(saved.memories[0]?.sourceRunId, "run_save");
  assert.equal(saved.memories[0]?.sourceUrl, "https://example.com/save");
  assert.equal(saved.memories[0]?.confidence, 0.8);
  assert.equal(saved.skills[0]?.name, "save-run-skill");
  assert.equal(saved.skills[0]?.confidence, 0.7);

  const memories = await listMemories();
  const skills = await listSkills();
  assert.equal(memories.length, 1);
  assert.equal(skills.length, 1);
  assert.equal((await loadPendingLearningReviews()).length, 0, "the review is removed after saving");
});

await check("saving a superseding candidate marks the older rows superseded", async () => {
  await resetKv();
  await resetStores();

  const oldMemory = await writeMemory({ text: "The legacy plan costs nineteen dollars.", scope: "global" });
  const oldSkill = await saveSkill({
    name: "legacy-checkout-skill",
    description: "An older checkout procedure.",
    whenToUse: "When checking out.",
    body: "1. page_snapshot\n2. page_click checkout"
  });

  const review = {
    id: "lrev_supersede",
    runId: "run_supersede",
    chatId: "chat_supersede",
    memories: [
      {
        text: "The current plan costs twenty-nine dollars.",
        kind: "fact" as const,
        scope: "global",
        tags: [],
        supersedes: [oldMemory.text]
      }
    ],
    skills: [
      {
        name: "current-checkout-skill",
        description: "The current checkout procedure.",
        whenToUse: "When checking out.",
        body: "1. page_snapshot\n2. page_click checkout\n3. page_snapshot",
        supersedes: [oldSkill.name]
      }
    ]
  };

  const saved = await saveLearningReview(review, ["1", "2"]);
  assert.equal(saved.memories.length, 1);
  assert.equal(saved.skills.length, 1);

  const memories = await listMemories();
  const supersededMemory = memories.find((memory) => memory.id === oldMemory.id);
  assert.equal(supersededMemory?.supersededBy, saved.memories[0]?.id);

  const skills = await listSkills();
  const supersededSkill = skills.find((skill) => skill.id === oldSkill.id);
  assert.equal(supersededSkill?.supersededBy, saved.skills[0]?.id);
});

await check("dismiss removes the pending card without touching the stores", async () => {
  await resetKv();
  await resetStores();

  const review = {
    id: "lrev_dismiss",
    runId: "run_dismiss",
    chatId: "chat_dismiss",
    memories: [{ text: "A dismissed durable fact.", kind: "fact" as const, scope: "global", tags: [] }],
    skills: []
  };
  await savePendingLearningReviews([review]);
  assert.equal((await loadPendingLearningReviews()).length, 1);

  await dismissLearningReview(review.id);
  assert.equal((await loadPendingLearningReviews()).length, 0);
  assert.equal((await listMemories()).length, 0);
});

console.log(`\n${passed} learning checks passed${process.exitCode ? " (with failures)" : ""}\n`);
